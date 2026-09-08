#!/usr/bin/env python3
"""
importer/purge_data.py — deletes one season's data so a clean season can
start. Targeted removal, not a wipe: it only touches matches in the given
season, so other seasons (e.g. the real 2025 WIAA import) are untouched.
Connects to Turso when TURSO_DATABASE_URL/TURSO_AUTH_TOKEN are set, or the
local data/xcreport.db otherwise — same as import_csv.py.

What gets deleted for the season:
  - meets, races, results, race_ratings, race_comparisons (that season)
  - rankings, school_classifications, athlete_enrollments (that season)
  - blog_posts attached to a deleted meet (evergreen posts with no meet_id
    survive)
  - courses that end up unreferenced by any remaining meet (their
    course_corrections go too)
  - athletes left with no enrollments and no results (aliases cascade via
    the explicit delete below)

Deletes are issued child-first in dependency order so it works whether or
not the connection enforces ON DELETE CASCADE.

Usage:
  python purge_data.py --season 2026 --dry-run        # preview only
  python purge_data.py --season 2026 --confirm PURGE  # actually delete
"""

import argparse
import sys

import db


def purge_plan(conn, season):
    """Returns the SQL statements (with params) that purge the season, in
    dependency (child-first) order."""
    meet_ids = "SELECT id FROM meets WHERE season_year = ?"
    race_ids = f"SELECT id FROM races WHERE meet_id IN ({meet_ids})"
    # Orphan definitions evaluated at execution time via subqueries.
    statements = [
        ("DELETE FROM rankings WHERE season_year = ?", (season,)),
        (f"DELETE FROM race_comparisons WHERE race_id IN ({race_ids}) OR comparison_race_id IN ({race_ids})", (season, season)),
        (f"DELETE FROM race_ratings WHERE race_id IN ({race_ids})", (season,)),
        (f"DELETE FROM results WHERE meet_id IN ({meet_ids})", (season,)),
        (f"DELETE FROM races WHERE meet_id IN ({meet_ids})", (season,)),
        ("DELETE FROM athlete_enrollments WHERE season_year = ?", (season,)),
        ("DELETE FROM school_classifications WHERE season_year = ?", (season,)),
        (f"DELETE FROM blog_posts WHERE meet_id IN ({meet_ids})", (season,)),
        (f"DELETE FROM meets WHERE season_year = ?", (season,)),
        (
            "DELETE FROM course_corrections WHERE course_id IN ("
            "  SELECT id FROM courses WHERE id NOT IN (SELECT DISTINCT course_id FROM meets WHERE course_id IS NOT NULL)"
            ") OR reference_course_id IN ("
            "  SELECT id FROM courses WHERE id NOT IN (SELECT DISTINCT course_id FROM meets WHERE course_id IS NOT NULL)"
            ")",
            (),
        ),
        (
            "DELETE FROM courses WHERE id NOT IN (SELECT DISTINCT course_id FROM meets WHERE course_id IS NOT NULL)",
            (),
        ),
        (
            "DELETE FROM athlete_aliases WHERE athlete_id IN ("
            "  SELECT id FROM athletes WHERE id NOT IN (SELECT DISTINCT athlete_id FROM athlete_enrollments)"
            "  AND id NOT IN (SELECT DISTINCT athlete_id FROM results)"
            ")",
            (),
        ),
        (
            "DELETE FROM athletes WHERE id NOT IN (SELECT DISTINCT athlete_id FROM athlete_enrollments)"
            " AND id NOT IN (SELECT DISTINCT athlete_id FROM results)",
            (),
        ),
    ]
    return statements


def rowcount(conn, sql, params=()):
    _check_params(sql, params)
    row = conn.execute(sql, params).fetchone()
    return row[0] if row else 0


def _check_params(sql, params):
    # Local bundled libsql tolerates a placeholder/arg mismatch by binding
    # missing args as NULL; remote Turso (Hrana) rejects it. Fail loudly
    # everywhere so a count or delete can't silently run against the wrong
    # data. `?` never appears inside a string literal in this file's SQL.
    placeholders = sql.count("?")
    if placeholders != len(params):
        raise ValueError(f"parameter mismatch: {placeholders} placeholder(s), {len(params)} arg(s) for: {sql[:80]}...")


def snapshot(conn, season):
    meet_ids = "SELECT id FROM meets WHERE season_year = ?"
    race_ids = f"SELECT id FROM races WHERE meet_id IN ({meet_ids})"
    # Orphan eligibility is evaluated against the state that remains AFTER the
    # season's rows are gone — i.e. references from other seasons only.
    orphan_courses = (
        "SELECT id FROM courses WHERE id NOT IN ("
        "  SELECT DISTINCT course_id FROM meets WHERE course_id IS NOT NULL AND season_year != ?"
        ")"
    )
    orphan_athletes = (
        "SELECT id FROM athletes WHERE id NOT IN (SELECT athlete_id FROM athlete_enrollments WHERE season_year != ?)"
        " AND id NOT IN ("
        "  SELECT DISTINCT r.athlete_id FROM results r JOIN meets m ON r.meet_id = m.id WHERE m.season_year != ?"
        ")"
    )
    return {
        "rankings": rowcount(conn, "SELECT COUNT(*) FROM rankings WHERE season_year = ?", (season,)),
        "race_comparisons": rowcount(
            conn, f"SELECT COUNT(*) FROM race_comparisons WHERE race_id IN ({race_ids}) OR comparison_race_id IN ({race_ids})", (season, season)
        ),
        "race_ratings": rowcount(conn, f"SELECT COUNT(*) FROM race_ratings WHERE race_id IN ({race_ids})", (season,)),
        "results": rowcount(conn, f"SELECT COUNT(*) FROM results WHERE meet_id IN ({meet_ids})", (season,)),
        "races": rowcount(conn, f"SELECT COUNT(*) FROM races WHERE meet_id IN ({meet_ids})", (season,)),
        "athlete_enrollments": rowcount(conn, "SELECT COUNT(*) FROM athlete_enrollments WHERE season_year = ?", (season,)),
        "school_classifications": rowcount(conn, "SELECT COUNT(*) FROM school_classifications WHERE season_year = ?", (season,)),
        "blog_posts": rowcount(conn, f"SELECT COUNT(*) FROM blog_posts WHERE meet_id IN ({meet_ids})", (season,)),
        "meets": rowcount(conn, f"SELECT COUNT(*) FROM meets WHERE season_year = ?", (season,)),
        "courses (orphaned)": rowcount(conn, f"SELECT COUNT(*) FROM courses WHERE id IN ({orphan_courses})", (season,)),
        "course_corrections (orphaned)": rowcount(
            conn,
            f"SELECT COUNT(*) FROM course_corrections WHERE course_id IN ({orphan_courses}) OR reference_course_id IN ({orphan_courses})",
            (season, season),
        ),
        "athletes (orphaned)": rowcount(conn, f"SELECT COUNT(*) FROM athletes WHERE id IN ({orphan_athletes})", (season, season)),
        "athlete_aliases (orphaned)": rowcount(
            conn, f"SELECT COUNT(*) FROM athlete_aliases WHERE athlete_id IN ({orphan_athletes})", (season, season)
        ),
    }


def main():
    p = argparse.ArgumentParser(description="Delete one season's data from the XCReport database.")
    p.add_argument("--season", type=int, default=2026, help="Season year to purge (default 2026)")
    p.add_argument("--dry-run", action="store_true", help="Print what would be deleted without deleting")
    p.add_argument("--confirm", help="Type 'PURGE' to actually delete rows")
    args = p.parse_args()

    conn = db.connect()
    s = snapshot(conn, args.season)
    total = sum(s.values())
    print(f"Season {args.season}: {total} row(s) would be deleted:")
    for table, n in s.items():
        print(f"  {table:<30} {n}")

    if args.dry_run:
        print("\n--dry-run set, nothing deleted.")
        return
    if args.confirm != "PURGE":
        print("\nAborted — pass --confirm PURGE to delete. (Re-run with --dry-run to preview.)")
        sys.exit(2)

    if total == 0:
        print(f"Nothing to purge for season {args.season}.")
        return

    for sql, params in purge_plan(conn, args.season):
        _check_params(sql, params)
        conn.execute(sql, params)
    conn.commit()

    after = snapshot(conn, args.season)
    print(f"\nDone. Remaining season-{args.season} rows: {sum(after.values())}")
    print("Meet/race/result counts by season after purge:")
    for row in conn.execute("SELECT season_year, COUNT(*) FROM meets GROUP BY season_year ORDER BY season_year").fetchall():
        print(f"  season {row[0]}: {row[1]} meet(s)")


if __name__ == "__main__":
    main()