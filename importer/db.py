"""
importer/db.py — Turso/libSQL access for the Python CSV importer.

Standalone: no Node/TypeScript dependency, meant to be simple enough for
an agent to run on its own. Mirrors the upsert semantics in
scraper/src/db.ts (the TypeScript scraper) closely and deliberately, so
both tools produce identical, compatible rows against the same schema —
divergent dedup logic between two importers would be a real bug magnet.

Connects directly to the remote Turso primary when TURSO_DATABASE_URL is
set (the same env vars scraper/src/db.ts uses), or a local file otherwise.
Every upsert here is a read-then-write, same tradeoff scraper/src/db.ts
documents: at this data volume the extra round-trips don't matter, and
it's simpler than hand-rolling batched statements.
"""

import os
import re
from pathlib import Path

import libsql

REPO_ROOT = Path(__file__).resolve().parent.parent
LOCAL_DB_PATH = REPO_ROOT / "data" / "xcreport.db"
SCHEMA_PATH = REPO_ROOT / "data" / "schema.sql"


def connect():
    turso_url = os.environ.get("TURSO_DATABASE_URL")
    if turso_url:
        conn = libsql.connect(database=turso_url, auth_token=os.environ.get("TURSO_AUTH_TOKEN"))
    else:
        conn = libsql.connect(str(LOCAL_DB_PATH))
    _apply_schema(conn)
    return conn


def _apply_schema(conn):
    sql = SCHEMA_PATH.read_text()
    # Migrations first — schema.sql's CREATE TABLE IF NOT EXISTS won't alter
    # an existing table, but some statements (e.g. the partial index on
    # results.athletic_net_result_id) reference columns those migrations add.
    _migrate(conn)
    # Strip "-- ..." line comments before splitting on ";" -- schema.sql's
    # prose comments use semicolons grammatically (e.g. "...no row here;
    # treat as..."), which would otherwise split a statement mid-comment.
    no_comments = re.sub(r"--[^\n]*", "", sql)
    for statement in no_comments.split(";"):
        statement = statement.strip()
        if statement:
            conn.execute(statement)
    conn.commit()


def _column_names(conn, table):
    return [row[1] for row in conn.execute(f"PRAGMA table_info({table})").fetchall()]


def _migrate(conn):
    """Idempotent migrations for databases created before a column was
    added to schema.sql (CREATE TABLE IF NOT EXISTS won't alter an existing
    table) — e.g. results.athletic_net_result_id."""
    if "athletic_net_result_id" not in _column_names(conn, "results"):
        conn.execute("ALTER TABLE results ADD COLUMN athletic_net_result_id TEXT")


def slugify(name: str) -> str:
    s = name.lower().strip()
    s = re.sub(r"[^a-z0-9]+", "-", s)
    return s.strip("-")


_TIME_RE = re.compile(r"^(\d+):(\d{2})(?:\.\d+)?$")


def parse_time_to_seconds(raw: str):
    s = raw.strip()
    m = _TIME_RE.match(s)
    if m:
        return int(m.group(1)) * 60 + int(m.group(2))
    try:
        return round(float(s))
    except ValueError:
        return None


def _one(conn, sql, params=()):
    row = conn.execute(sql, params).fetchone()
    return row


def upsert_course(conn, name, location=None, city=None, terrain_type=None):
    row = _one(conn, "SELECT id FROM courses WHERE name = ?", (name,))
    if row:
        return row[0]
    conn.execute(
        "INSERT INTO courses (name, location, city, terrain_type) VALUES (?, ?, ?, ?)",
        (name, location, city, terrain_type),
    )
    conn.commit()
    return _one(conn, "SELECT id FROM courses WHERE name = ?", (name,))[0]


def find_school_id(conn, name, athletic_net_id=None):
    """Look up an existing school by ID then slug, without creating one."""
    if athletic_net_id:
        row = _one(conn, "SELECT id FROM schools WHERE athletic_net_id = ?", (athletic_net_id,))
        if row:
            return row[0]
    row = _one(conn, "SELECT id FROM schools WHERE slug = ?", (slugify(name),))
    return row[0] if row else None


def upsert_school(conn, name, athletic_net_id=None, state="WA"):
    if athletic_net_id:
        row = _one(conn, "SELECT id FROM schools WHERE athletic_net_id = ?", (athletic_net_id,))
        if row:
            return row[0]
    slug = slugify(name)
    existing = _one(conn, "SELECT id FROM schools WHERE slug = ?", (slug,))
    if existing:
        if athletic_net_id:
            conn.execute(
                "UPDATE schools SET athletic_net_id = COALESCE(athletic_net_id, ?) WHERE id = ?",
                (athletic_net_id, existing[0]),
            )
            conn.commit()
        return existing[0]
    is_wa = 1 if state == "WA" else 0
    conn.execute(
        "INSERT INTO schools (name, slug, state, is_wa_school, athletic_net_id) VALUES (?, ?, ?, ?, ?)",
        (name, slug, state, is_wa, athletic_net_id),
    )
    conn.commit()
    return _one(conn, "SELECT id FROM schools WHERE slug = ?", (slug,))[0]


def upsert_athlete(conn, name, gender, grad_year=None, athletic_net_id=None):
    if athletic_net_id:
        row = _one(conn, "SELECT id FROM athletes WHERE athletic_net_id = ?", (athletic_net_id,))
        if row:
            return row[0]
    slug = slugify(name) + (f"-{grad_year}" if grad_year else "")
    existing = _one(conn, "SELECT id FROM athletes WHERE slug = ?", (slug,))
    if existing:
        if athletic_net_id:
            conn.execute(
                "UPDATE athletes SET athletic_net_id = COALESCE(athletic_net_id, ?) WHERE id = ?",
                (athletic_net_id, existing[0]),
            )
            conn.commit()
        return existing[0]
    conn.execute(
        "INSERT INTO athletes (name, slug, grad_year, gender, athletic_net_id) VALUES (?, ?, ?, ?, ?)",
        (name, slug, grad_year, gender, athletic_net_id),
    )
    conn.commit()
    return _one(conn, "SELECT id FROM athletes WHERE slug = ?", (slug,))[0]


def upsert_athlete_enrollment(conn, athlete_id, season_year, school_id):
    existing = _one(
        conn,
        "SELECT school_id FROM athlete_enrollments WHERE athlete_id = ? AND season_year = ?",
        (athlete_id, season_year),
    )
    if existing:
        return  # first school seen this season wins; results.school_id has per-race truth

    prior = _one(
        conn,
        """SELECT school_id FROM athlete_enrollments
           WHERE athlete_id = ? AND season_year < ?
           ORDER BY season_year DESC LIMIT 1""",
        (athlete_id, season_year),
    )
    is_transfer = 1 if prior and prior[0] != school_id else 0
    conn.execute(
        "INSERT INTO athlete_enrollments (athlete_id, school_id, season_year, is_transfer) VALUES (?, ?, ?, ?)",
        (athlete_id, school_id, season_year, is_transfer),
    )
    conn.commit()


def upsert_meet(conn, name, athletic_net_meet_id, date, course_id, level, athletic_net_url, season_year, location=None):
    level = level or "other"
    if athletic_net_meet_id:
        row = _one(conn, "SELECT id FROM meets WHERE athletic_net_meet_id = ?", (athletic_net_meet_id,))
        if row:
            conn.execute(
                "UPDATE meets SET name=?, date=?, location=?, course_id=?, level=?, athletic_net_url=?, published=1 WHERE id=?",
                (name, date, location, course_id, level, athletic_net_url, row[0]),
            )
            conn.commit()
            return row[0]

    slug = f"{slugify(name)}-{season_year}"
    existing = _one(conn, "SELECT id FROM meets WHERE slug = ?", (slug,))
    if existing:
        conn.execute(
            """UPDATE meets SET name=?, date=?, location=?, course_id=?, level=?, athletic_net_url=?,
               athletic_net_meet_id=COALESCE(athletic_net_meet_id, ?), published=1 WHERE id=?""",
            (name, date, location, course_id, level, athletic_net_url, athletic_net_meet_id, existing[0]),
        )
        conn.commit()
        return existing[0]

    conn.execute(
        """INSERT INTO meets (name, slug, athletic_net_meet_id, date, location, course_id, level,
           ranking_eligible, published, athletic_net_url, season_year)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)""",
        (name, slug, athletic_net_meet_id, date, location, course_id, level, athletic_net_url, season_year),
    )
    conn.commit()
    return _one(conn, "SELECT id FROM meets WHERE slug = ?", (slug,))[0]


def upsert_race(conn, meet_id, athletic_net_race_id, gender, heat_label, classification=None):
    if athletic_net_race_id:
        row = _one(conn, "SELECT id FROM races WHERE athletic_net_race_id = ?", (athletic_net_race_id,))
        if row:
            return row[0]

    existing = _one(
        conn, "SELECT id FROM races WHERE meet_id = ? AND gender = ? AND heat_label = ?", (meet_id, gender, heat_label)
    )
    if existing:
        if athletic_net_race_id:
            conn.execute(
                "UPDATE races SET athletic_net_race_id = COALESCE(athletic_net_race_id, ?) WHERE id = ?",
                (athletic_net_race_id, existing[0]),
            )
            conn.commit()
        return existing[0]

    conn.execute(
        "INSERT INTO races (meet_id, athletic_net_race_id, gender, classification, heat_label) VALUES (?, ?, ?, ?, ?)",
        (meet_id, athletic_net_race_id, gender, classification, heat_label),
    )
    conn.commit()
    return _one(
        conn, "SELECT id FROM races WHERE meet_id = ? AND gender = ? AND heat_label = ?", (meet_id, gender, heat_label)
    )[0]


def upsert_school_classification(conn, school_id, season_year, classification, division=None, district=None):
    conn.execute(
        """INSERT INTO school_classifications (school_id, season_year, classification, division, district)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (school_id, season_year) DO UPDATE SET
             classification=excluded.classification, division=excluded.division, district=excluded.district""",
        (school_id, season_year, classification, division, district),
    )
    conn.commit()


def upsert_result(conn, race_id, meet_id, athlete_id, school_id, gender, grade, time_seconds, place, athletic_net_result_id=None):
    conn.execute(
        """INSERT INTO results (race_id, meet_id, athlete_id, school_id, gender, grade, time_seconds, place, athletic_net_result_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (race_id, athlete_id) DO UPDATE SET
             school_id=excluded.school_id, gender=excluded.gender, grade=excluded.grade,
             time_seconds=excluded.time_seconds, place=excluded.place,
             athletic_net_result_id=COALESCE(excluded.athletic_net_result_id, results.athletic_net_result_id)""",
        (race_id, meet_id, athlete_id, school_id, gender, grade, time_seconds, place, athletic_net_result_id),
    )
    conn.commit()
