#!/usr/bin/env python3
"""
importer/import_csv.py — imports one meet's results from a
spreadsheet-exported CSV into the database (a local file by default, or
Turso directly when TURSO_DATABASE_URL/TURSO_AUTH_TOKEN are set — same env
vars the TypeScript scraper uses). See importer/README.md for the full
workflow this is built for.

Usage:
  python import_csv.py --file results.csv \
    --url "https://www.athletic.net/CrossCountry/meet/265668/results/all" \
    --meet "GSL #1 G-Prep & Mead @ CV" --date 2025-09-24 \
    --course "Plantes Ferry Sports Complex" --level league --season 2025 \
    [--classification 4A] [--dry-run]

Gender/heat label are normally read straight from each race's header row
in the CSV (e.g. "5,000 Meters Boys Varsity"); pass --gender/--heat-label
only as a fallback for a CSV with no header row at all (see parse_csv.py).

New schools not already in the database get prompted for interactively —
same-named schools from different states/regions are a real risk
otherwise (a meet CSV can include far more than the tracked Spokane-area
schools), so every unrecognized school is asked about, not just tracked
ones. Press Enter to skip and create it without an Athletic.net ID.

Athletes are always matched by name only — there's no per-athlete ID in a
plain copy-paste, and prompting per-athlete (there can be dozens per race)
isn't practical the way per-school prompting is. This is a known,
accepted gap in the paste-based import path (also true of
scraper/src/parsePastedResults.ts, the TypeScript equivalent).
"""

import argparse
import re
import sys

import db
from parse_csv import parse_race_blocks


def parse_args():
    p = argparse.ArgumentParser(description="Import one meet's results from a CSV export.")
    p.add_argument("--file", required=True)
    p.add_argument("--url", required=True, help="Athletic.net meet URL (for meet/race ID dedup)")
    p.add_argument("--meet", required=True)
    p.add_argument("--date", required=True, help="YYYY-MM-DD")
    p.add_argument("--course")
    p.add_argument("--level", default="invitational")
    p.add_argument("--season", type=int)
    p.add_argument("--classification")
    p.add_argument("--gender", choices=["M", "F"])
    p.add_argument("--heat-label")
    p.add_argument("--dry-run", action="store_true")
    args = p.parse_args()
    if not args.season:
        args.season = int(args.date[:4])
    return args


def parse_meet_id(url):
    m = re.search(r"/meet/(\d+)", url)
    return m.group(1) if m else None


_school_cache = {}


def resolve_school_id(conn, name):
    """Looks up an existing school; if none exists, prompts for its
    Athletic.net ID (same-named schools in different states/regions are a
    real collision risk otherwise) before creating it."""
    if name in _school_cache:
        return _school_cache[name]

    existing = db.find_school_id(conn, name)
    if existing:
        _school_cache[name] = existing
        return existing

    print(f"  New school: '{name}' isn't in the database yet.")
    athletic_net_id = input(
        f"    Athletic.net team ID for '{name}'? (from its /team/<ID>/cross-country URL — Enter to skip): "
    ).strip()
    school_id = db.upsert_school(conn, name, athletic_net_id=athletic_net_id or None)
    _school_cache[name] = school_id
    return school_id


def main():
    args = parse_args()
    athletic_net_meet_id = parse_meet_id(args.url)

    blocks = parse_race_blocks(args.file, fallback_gender=args.gender, fallback_heat_label=args.heat_label)
    if not blocks:
        print(
            f'No race data recognized in {args.file}. If it has no Athletic.net-style race header row '
            f'(e.g. "5,000 Meters Boys Varsity"), pass --gender M|F (and optionally --heat-label).',
            file=sys.stderr,
        )
        sys.exit(1)

    print(f"Found {len(blocks)} race(s) in {args.file}:")
    for b in blocks:
        print(f"  {b['heat_label']} ({b['gender']}) — {len(b['rows'])} row(s)")

    if args.dry_run:
        for b in blocks:
            print(f"\n{b['heat_label']} ({b['gender']}):")
            for row in b["rows"][:5]:
                print(f"    {row}")
        print("\n--dry-run set, not writing to database.")
        return

    conn = db.connect()
    course_id = db.upsert_course(conn, args.course) if args.course else None
    meet_id = db.upsert_meet(
        conn,
        name=args.meet,
        athletic_net_meet_id=athletic_net_meet_id,
        date=args.date,
        course_id=course_id,
        level=args.level,
        athletic_net_url=args.url,
        season_year=args.season,
    )

    for block in blocks:
        # A "/results/all"-style CSV has no per-race ID (only the meet URL
        # does) — upsert_race's (meet_id, gender, heat_label) fallback
        # dedupes races within this meet instead.
        race_id = db.upsert_race(
            conn,
            meet_id=meet_id,
            athletic_net_race_id=None,
            gender=block["gender"],
            heat_label=block["heat_label"],
            classification=args.classification,
        )
        print(f"\n{block['heat_label']} ({block['gender']}) → race #{race_id}")

        for row in block["rows"]:
            school_id = resolve_school_id(conn, row["school"])
            if args.classification:
                db.upsert_school_classification(conn, school_id, args.season, args.classification)

            grad_year = args.season + (12 - row["grade"]) if row["grade"] else None
            athlete_id = db.upsert_athlete(conn, row["name"], block["gender"], grad_year=grad_year)
            db.upsert_athlete_enrollment(conn, athlete_id, args.season, school_id)
            db.upsert_result(
                conn,
                race_id=race_id,
                meet_id=meet_id,
                athlete_id=athlete_id,
                school_id=school_id,
                gender=block["gender"],
                grade=row["grade"],
                time_seconds=row["time_seconds"],
                place=row["place"],
            )
        print(f"  wrote {len(block['rows'])} result(s)")

    print(f"\nDone — meet #{meet_id}.")


if __name__ == "__main__":
    main()
