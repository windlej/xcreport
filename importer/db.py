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
documents. At the enriched-import scale (1000+ rows/meet) the extra
round-trips DO matter, so the importer wraps each race's writes in
db.bulk() (a commit deferral) and batches the result rows with
upsert_results_batch() — see import_csv.py.
"""

import os
import re
from pathlib import Path

import libsql

REPO_ROOT = Path(__file__).resolve().parent.parent
LOCAL_DB_PATH = REPO_ROOT / "data" / "xcreport.db"
SCHEMA_PATH = REPO_ROOT / "data" / "schema.sql"

# Set by db.bulk() to defer _commit(conn) inside every helper until the
# block exits — cuts remote round-trips from ~2 per statement to 1 per race.
_defer_commit = False


def _commit(conn):
    if not _defer_commit:
        conn.commit()


def bulk(conn):
    """Context manager that defers every db helper's _commit(conn) for the
    duration of the block (all writes land in one transaction), then commits
    once on the way out. Usage:

        with db.bulk(conn):
            ...  # per-race row loop: upserts accumulate, no per-statement commits
            db.upsert_results_batch(conn, result_rows)
    """
    return _Bulk(conn)


class _Bulk:
    def __init__(self, conn):
        self.conn = conn

    def __enter__(self):
        global _defer_commit
        _defer_commit = True

    def __exit__(self, exc_type, exc, tb):
        global _defer_commit
        _defer_commit = False
        # Commit regardless of exception — matches the pre-bulk behavior of
        # committing each statement, so a failed race keeps the rows written
        # so far (a re-run is idempotent anyway).
        self.conn.commit()


def connect():
    turso_url = os.environ.get("TURSO_DATABASE_URL")
    if turso_url:
        print("[db] target: Turso (remote)")
        conn = libsql.connect(database=turso_url, auth_token=os.environ.get("TURSO_AUTH_TOKEN"))
    else:
        print(f"[db] target: LOCAL FILE ONLY — {LOCAL_DB_PATH} (TURSO_DATABASE_URL is not set)")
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
    if "distance_meters" not in _column_names(conn, "races"):
        conn.execute("ALTER TABLE races ADD COLUMN distance_meters INTEGER")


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
    _commit(conn)
    return _one(conn, "SELECT id FROM courses WHERE name = ?", (name,))[0]


def find_school_id(conn, name, athletic_net_id=None):
    """Look up an existing school by ID then slug, without creating one."""
    if athletic_net_id:
        row = _one(conn, "SELECT id FROM schools WHERE athletic_net_id = ?", (athletic_net_id,))
        if row:
            return row[0]
    row = _one(conn, "SELECT id FROM schools WHERE slug = ?", (slugify(name),))
    return row[0] if row else None


def find_school_id_by_name(conn, name):
    """Look up an existing school by slug/name only (no Athletic.net ID).
    Used to verify that an ID that resolves to a different school name is
    overridden by the name match — an ID column that collides with a
    different school must not silently hijack the athlete's school (see
    import_csv.resolve_school_id's ID/name agreement check)."""
    row = _one(conn, "SELECT id FROM schools WHERE slug = ?", (slugify(name),))
    return row[0] if row else None


def find_athlete_id(conn, name, grad_year=None, athletic_net_id=None):
    """Look up an existing athlete by ID then slug, without creating one.
    Mirrors upsert_athlete's read path exactly (the no-ID slug is
    slugify(name) + grad_year), so import_csv can cache IDs and only upsert
    the athletes it truly needs to create."""
    if athletic_net_id:
        row = _one(conn, "SELECT id FROM athletes WHERE athletic_net_id = ?", (athletic_net_id,))
        if row:
            return row[0]
    if not name:
        return None
    slug = slugify(name) + (f"-{grad_year}" if grad_year else "")
    row = _one(conn, "SELECT id FROM athletes WHERE slug = ?", (slug,))
    return row[0] if row else None


def _promote_school_to_wa(conn, school_id, is_wa_school, state):
    """Promote — never demote — an existing school whose caller now says it
    is WA. The registry can lag a brand-new school, so a name missing from it
    is not proof the school is out-of-state; audit_schools.py reports those
    for human review instead of flipping them here."""
    if state == "WA" and is_wa_school == 0:
        conn.execute("UPDATE schools SET is_wa_school = 1, state = 'WA' WHERE id = ?", (school_id,))
        _commit(conn)


def upsert_school(conn, name, athletic_net_id=None, state=""):
    """Create a school if missing. `state` must be passed explicitly for WA
    schools: the default is unknown/out-of-state, because defaulting to WA
    is what silently pulled Oregon/Idaho/Montana invitational teams into WA
    rankings and speed ratings."""
    # Name is the identity; the team ID is only a hint. The enriched WIAA CSVs
    # shipped team-ID columns that were shifted relative to the name column, so
    # an ID-first lookup silently moved results to another school. Prefer the
    # slug, and only attach an ID when it is unused.
    slug = slugify(name)
    existing = _one(conn, "SELECT id, is_wa_school, athletic_net_id FROM schools WHERE slug = ?", (slug,))
    if existing:
        if athletic_net_id and not existing[2]:
            owner = _one(conn, "SELECT id FROM schools WHERE athletic_net_id = ?", (athletic_net_id,))
            if not owner:
                conn.execute("UPDATE schools SET athletic_net_id = ? WHERE id = ?", (athletic_net_id, existing[0]))
                _commit(conn)
        _promote_school_to_wa(conn, existing[0], existing[1], state)
        return existing[0]

    id_to_insert = athletic_net_id or None
    if athletic_net_id:
        by_id = _one(conn, "SELECT id, name, is_wa_school FROM schools WHERE athletic_net_id = ?", (athletic_net_id,))
        if by_id:
            if by_id[1] == name:
                _promote_school_to_wa(conn, by_id[0], by_id[2], state)
                return by_id[0]
            print(
                f"  WARN: team ID {athletic_net_id} belongs to {by_id[1]!r}, not {name!r}; "
                f"creating/looking up by name instead."
            )
            id_to_insert = None

    is_wa = 1 if state == "WA" else 0
    # Out-of-state schools whose state isn't known yet are stored as '' (the
    # column is NOT NULL); the site shows 'OOS' for them and audit_schools.py
    # flags them so the state can be filled in later.
    conn.execute(
        "INSERT INTO schools (name, slug, state, is_wa_school, athletic_net_id) VALUES (?, ?, ?, ?, ?)",
        (name, slug, state or "", is_wa, id_to_insert),
    )
    _commit(conn)
    return _one(conn, "SELECT id FROM schools WHERE slug = ?", (slug,))[0]


def upsert_athlete(conn, name, gender, grad_year=None, athletic_net_id=None):
    """Name + grad year (the slug) is the athlete identity. The Athletic.net
    ID is a dedup hint only: the enriched CSVs shipped athlete-ID columns that
    were shifted relative to the name column (a row for Miro Parr-Coffin
    carried Quenton Lanese's ID), so an ID-first lookup redirected results to
    a different athlete. Look up by slug first and never overwrite its ID."""
    slug = slugify(name) + (f"-{grad_year}" if grad_year else "")
    existing = _one(conn, "SELECT id, athletic_net_id FROM athletes WHERE slug = ?", (slug,))
    if existing:
        if athletic_net_id and not existing[1]:
            owner = _one(conn, "SELECT id FROM athletes WHERE athletic_net_id = ?", (athletic_net_id,))
            if not owner:
                conn.execute("UPDATE athletes SET athletic_net_id = ? WHERE id = ?", (athletic_net_id, existing[0]))
                _commit(conn)
        return existing[0]

    id_to_insert = athletic_net_id or None
    if athletic_net_id:
        by_id = _one(conn, "SELECT id, name FROM athletes WHERE athletic_net_id = ?", (athletic_net_id,))
        if by_id:
            if by_id[1] == name:
                return by_id[0]
            print(
                f"  WARN: athlete ID {athletic_net_id} belongs to {by_id[1]!r}, not {name!r}; "
                f"creating/looking up by name instead."
            )
            id_to_insert = None

    conn.execute(
        "INSERT INTO athletes (name, slug, grad_year, gender, athletic_net_id) VALUES (?, ?, ?, ?, ?)",
        (name, slug, grad_year, gender, id_to_insert),
    )
    _commit(conn)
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
    _commit(conn)


def upsert_meet(conn, name, athletic_net_meet_id, date, course_id, level, athletic_net_url, season_year, location=None):
    level = level or "other"
    if athletic_net_meet_id:
        row = _one(conn, "SELECT id FROM meets WHERE athletic_net_meet_id = ?", (athletic_net_meet_id,))
        if row:
            conn.execute(
                "UPDATE meets SET name=?, date=?, location=?, course_id=?, level=?, athletic_net_url=?, published=1 WHERE id=?",
                (name, date, location, course_id, level, athletic_net_url, row[0]),
            )
            _commit(conn)
            return row[0]

    slug = f"{slugify(name)}-{season_year}"
    existing = _one(conn, "SELECT id FROM meets WHERE slug = ?", (slug,))
    if existing:
        conn.execute(
            """UPDATE meets SET name=?, date=?, location=?, course_id=?, level=?, athletic_net_url=?,
               athletic_net_meet_id=COALESCE(athletic_net_meet_id, ?), published=1 WHERE id=?""",
            (name, date, location, course_id, level, athletic_net_url, athletic_net_meet_id, existing[0]),
        )
        _commit(conn)
        return existing[0]

    conn.execute(
        """INSERT INTO meets (name, slug, athletic_net_meet_id, date, location, course_id, level,
           ranking_eligible, published, athletic_net_url, season_year)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)""",
        (name, slug, athletic_net_meet_id, date, location, course_id, level, athletic_net_url, season_year),
    )
    _commit(conn)
    return _one(conn, "SELECT id FROM meets WHERE slug = ?", (slug,))[0]


def upsert_team_score(conn, race_id, school_id, place, score):
    """Upsert one official team-score row for a race. place/score come straight
    from the CSV's 'Official Team Scores' section — the authoritative points,
    not a client-side recompute."""
    existing = _one(conn, "SELECT id FROM team_scores WHERE race_id = ? AND school_id = ?", (race_id, school_id))
    if existing:
        conn.execute(
            "UPDATE team_scores SET place = ?, score = ? WHERE id = ?", (place, score, existing[0])
        )
    else:
        conn.execute(
            "INSERT INTO team_scores (race_id, school_id, place, score) VALUES (?, ?, ?, ?)",
            (race_id, school_id, place, score),
        )
    _commit(conn)


def upsert_race(conn, meet_id, athletic_net_race_id, gender, heat_label, classification=None, distance_meters=None):
    if athletic_net_race_id:
        row = _one(conn, "SELECT id FROM races WHERE athletic_net_race_id = ?", (athletic_net_race_id,))
        if row:
            return row[0]

    existing = _one(
        conn, "SELECT id FROM races WHERE meet_id = ? AND gender = ? AND heat_label = ?", (meet_id, gender, heat_label)
    )
    if existing:
        conn.execute(
            "UPDATE races SET athletic_net_race_id = COALESCE(athletic_net_race_id, ?), distance_meters = COALESCE(?, distance_meters) WHERE id = ?",
            (athletic_net_race_id, distance_meters, existing[0]),
        )
        _commit(conn)
        return existing[0]

    conn.execute(
        "INSERT INTO races (meet_id, athletic_net_race_id, gender, classification, heat_label, distance_meters) VALUES (?, ?, ?, ?, ?, ?)",
        (meet_id, athletic_net_race_id, gender, classification, heat_label, distance_meters),
    )
    _commit(conn)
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
    _commit(conn)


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
    _commit(conn)


def upsert_state_championship(conn, season_year, gender, classification, school_id, school_name, source_file=None, notes=None):
    """Upsert one historical state team championship row. Idempotent on
    (season_year, gender, classification, school_id). The archive can record
    more than one winner per (year, division, gender) — before 1993 the top
    division was split into classes both bucketed into today's 4A/3A (e.g.
    Richland and Curtis each won 1971-74) — so a single UNIQUE on year/div/
    gender would silently drop one of them.
    school_name is the denormalized archive name (source truth); school_id is
    the FK to schools where the name reconciled (None for a school not yet in
    the registry)."""
    conn.execute(
        """INSERT INTO state_championships
             (season_year, gender, classification, school_id, school_name, place, source_file, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (season_year, gender, classification, school_id) DO UPDATE SET
             school_name=excluded.school_name, notes=COALESCE(excluded.notes, state_championships.notes)""",
        (season_year, gender, classification, school_id, school_name, 1, source_file, notes),
    )
    _commit(conn)


def upsert_results_batch(conn, rows):
    """Batch upsert many result rows in one executemany — one round-trip for
    the whole race instead of one per row. rows is an iterable of (race_id,
    meet_id, athlete_id, school_id, gender, grade, time_seconds, place,
    athletic_net_result_id) tuples. Keep the read-then-write athlete/school
    upserts inside the same db.bulk() block so the whole race is one commit."""
    conn.executemany(
        """INSERT INTO results (race_id, meet_id, athlete_id, school_id, gender, grade, time_seconds, place, athletic_net_result_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (race_id, athlete_id) DO UPDATE SET
             school_id=excluded.school_id, gender=excluded.gender, grade=excluded.grade,
             time_seconds=excluded.time_seconds, place=excluded.place,
             athletic_net_result_id=COALESCE(excluded.athletic_net_result_id, results.athletic_net_result_id)""",
        rows,
    )
    _commit(conn)
