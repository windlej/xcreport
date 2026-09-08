#!/usr/bin/env python3
"""
importer/upsert_courses.py — bulk-load courses + course-correction priors
from a CSV into the database (local file by default, or Turso when
TURSO_DATABASE_URL/TURSO_AUTH_TOKEN are set). Idempotent: re-running the
same CSV updates matching rows instead of duplicating them.

Input CSV (header row required, one course per row):

    course_name,location,city,distance_meters,terrain_type,notes,
    reference_course,correction_seconds,confidence,season_year,is_reference

- course_name:        required. Matched against existing courses by name
                      (case-insensitive).
- location:           facility (park / HS), free text. Empty = leave alone.
- city:               free text. Empty = leave alone.
- distance_meters:    race length (4828 for a 3-mile, 5000 for a 5K).
                      Empty = existing value or default 5000.
- terrain_type:       one of grass|golf|trail|mixed|road (schema CHECK).
- notes:              one-line descriptor, e.g. "hilly, two loops".
- reference_course:   name of the reference course this correction is
                      relative to (default "Sun Willows GC", created if it
                      doesn't exist yet).
- correction_seconds: off-reference prior for the season. Positive = course
                      runs FAST (advantage, subtracted from time); negative
                      = runs SLOW (credit). Leave blank to create only the
                      course with no correction.
- confidence:         low|medium|high. Manual priors from venue review are
                      'low' — the ratings engine replaces them with measured
                      values as shared-athlete data lands.
- season_year:        season the correction applies to (default --season).
- is_reference:       1 to mark this course as THE single reference (clears
                      any other course's reference flag first). Creates the
                      course; no correction row is written for it.

Usage:
  python upsert_courses.py --file docs/course-priors.csv --season 2026
  python upsert_courses.py --file docs/course-priors.csv --season 2026 --dry-run
"""

import argparse
import csv
import sys
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db

TERRAIN = {"grass", "golf", "trail", "mixed", "road"}
CONFIDENCE = {"low", "medium", "high"}
DEFAULT_REFERENCE = "Sun Willows GC"


def _cell(row, key):
    return (row.get(key) or "").strip()


def course_id_by_name(conn, name):
    row = db._one(conn, "SELECT id FROM courses WHERE LOWER(name) = LOWER(?)", (name,))
    return row[0] if row else None


def upsert_course(conn, row, dry_run=False):
    """Returns (course_id_or_None, created_bool, action_str). In --dry-run
    a course that would be created has no id yet, so course_id is None and
    the caller keys off `created`/`action` instead."""
    name = _cell(row, "course_name")
    if not name:
        return None, False, "skip (no course_name)"

    existing = course_id_by_name(conn, name)
    updates = {}
    for col in ("location", "city", "terrain_type", "notes"):
        v = _cell(row, col)
        if col == "terrain_type" and v and v not in TERRAIN:
            raise SystemExit(f"  terrain_type {v!r} for {name!r} — must be one of {sorted(TERRAIN)}")
        if v:
            updates[col] = v
    if _cell(row, "distance_meters"):
        updates["distance_meters"] = int(_cell(row, "distance_meters"))

    flag = _cell(row, "is_reference") == "1"
    if current := db._one(conn, "SELECT id FROM courses WHERE is_reference_course = 1"):
        if flag and current[0] != existing:
            if dry_run:
                print(f"  [plan] clear reference flag on course #{current[0]}")
            else:
                conn.execute("UPDATE courses SET is_reference_course = 0 WHERE id = ?", (current[0],))

    if existing is None:
        insert = {
            "name": name,
            "location": updates.pop("location", None),
            "city": updates.pop("city", None),
            "distance_meters": updates.pop("distance_meters", 5000),
            "terrain_type": updates.pop("terrain_type", None),
            "notes": updates.pop("notes", None),
        }
        cols = ", ".join(insert)
        qmarks = ", ".join("?" for _ in insert)
        if not dry_run:
            conn.execute(f"INSERT INTO courses ({cols}) VALUES ({qmarks})", list(insert.values()))
            existing = course_id_by_name(conn, name)
        action = f"create course ({name})"
        created = True
    else:
        if updates and not dry_run:
            sets = ", ".join(f"{c} = ?" for c in updates)
            conn.execute(f"UPDATE courses SET {sets} WHERE id = ?", [*updates.values(), existing])
        action = f"update course #{existing} ({name})"
        created = False

    if flag and existing is not None and not dry_run:
        conn.execute("UPDATE courses SET is_reference_course = 1 WHERE id = ?", (existing,))
        action += " + reference"
    elif flag and existing is None:
        action += " + mark as reference"

    return existing, created, action


def upsert_correction(conn, course_id, name, row, season, dry_run=False):
    if _cell(row, "is_reference") == "1":
        return None
    correction = _cell(row, "correction_seconds")
    if not correction:
        return None
    try:
        correction = float(correction)
    except ValueError:
        raise SystemExit(f"  bad correction_seconds {correction!r} for {name!r}")
    confidence = _cell(row, "confidence") or "low"
    if confidence not in CONFIDENCE:
        raise SystemExit(f"  bad confidence {confidence!r} — must be one of {sorted(CONFIDENCE)}")
    season_year = int(_cell(row, "season_year") or season)
    ref_name = _cell(row, "reference_course") or DEFAULT_REFERENCE

    label = f"correction {correction:+.1f}s ({confidence}) for season {season_year} vs {ref_name}"
    if dry_run:
        return label

    ref_id, _, _ = upsert_course(conn, {"course_name": ref_name}, dry_run=False)
    if ref_id is None:
        raise SystemExit(f"  could not resolve reference course {ref_name!r}")
    conn.execute(
        """
        INSERT INTO course_corrections (course_id, reference_course_id, correction_seconds, sample_size, confidence, season_year)
        VALUES (?, ?, ?, 0, ?, ?)
        ON CONFLICT (course_id, reference_course_id, season_year) DO UPDATE SET
          correction_seconds = excluded.correction_seconds,
          confidence = excluded.confidence,
          sample_size = excluded.sample_size,
          last_updated = datetime('now')
        """,
        (course_id, ref_id, correction, confidence, season_year),
    )
    return label


def main():
    p = argparse.ArgumentParser(description="Bulk-load courses + correction priors from a CSV.")
    p.add_argument("--file", required=True)
    p.add_argument("--season", type=int, default=date.today().year)
    p.add_argument("--dry-run", action="store_true")
    args = p.parse_args()

    with open(args.file, newline="", encoding="utf-8-sig") as f:
        rows = list(csv.DictReader(f))
    if not rows:
        raise SystemExit("No rows found — check the CSV header.")

    conn = db.connect()
    created = updated = corrections = 0
    idmap = []

    for row in rows:
        course_id, was_created, action = upsert_course(conn, row, dry_run=args.dry_run)
        kind = "create" if was_created else "update"
        print(f"  [{kind}] {action}")
        if was_created:
            created += 1
        else:
            updated += 1

        correction_action = upsert_correction(conn, course_id, _cell(row, "course_name"), row, args.season, dry_run=args.dry_run)
        if correction_action:
            corrections += 1
            print(f"    -> {correction_action}")
        if course_id is not None:
            idmap.append((_cell(row, "course_name"), course_id))

    if not args.dry_run:
        conn.commit()
    conn.close()

    print(f"\n{len(rows)} row(s): {created} created, {updated} updated, {corrections} correction(s) written.")
    if not args.dry_run:
        print("Course IDs (for the meet_csv course_id column):")
        for name, cid in idmap:
            print(f"  {cid}\t{name}")


if __name__ == "__main__":
    main()