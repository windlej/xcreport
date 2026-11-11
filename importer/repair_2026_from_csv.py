#!/usr/bin/env python3
"""
repair_2026_from_csv.py — rebuild the CSV-only 2026 meets from the
trustworthy name/school/time columns in importer/examples/2026-*.csv.

The enriched CSVs' athlete_id and school_id columns are not trustworthy: the
Barbero JV file repeats the same athlete_id for pairs of rows (so the second
row overwrote the first), and the Timberlake file points almost every row at
one school. The name, school-name, place, grade, and time columns are correct.
This tool therefore ignores the CSV ID columns, matches athletes/schools by
name, and replaces each race's results.

Usage:
  python repair_2026_from_csv.py --dry-run
  python repair_2026_from_csv.py
  python repair_2026_from_csv.py --file importer/examples/2026-Barbero-Border-Clash.csv
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db
from import_csv import is_wa_school_name
from parse_csv import parse_meet_meta, parse_race_blocks
from race_filters import evaluate_race
from repair_2026_from_html import insert_results

REPO_ROOT = Path(__file__).resolve().parent.parent


def main():
    p = argparse.ArgumentParser(description="Rebuild CSV-only 2026 meets by name.")
    p.add_argument("--file", help="One CSV (default: all importer/examples/2026-*.csv)")
    p.add_argument("--dry-run", action="store_true")
    args = p.parse_args()

    files = [Path(args.file)] if args.file else sorted((REPO_ROOT / "importer" / "examples").glob("2026-*.csv"))
    if not files:
        print("No 2026-*.csv files found.")
        return

    conn = db.connect()
    meets = conn.execute("SELECT id, name, season_year, athletic_net_meet_id FROM meets").fetchall()
    meet_by_name = {(r[1], r[2]): r for r in meets}

    races = conn.execute("SELECT id, meet_id, gender, heat_label FROM races").fetchall()
    race_by_key = {(r[1], r[2], r[3]): r[0] for r in races}

    schools = conn.execute("SELECT id, name, slug, athletic_net_id FROM schools").fetchall()
    school_by_name = {r[1]: r for r in schools}
    school_by_slug = {r[2]: r for r in schools}

    athletes = conn.execute("SELECT id, name, slug, grad_year, athletic_net_id FROM athletes").fetchall()
    athlete_by_slug = {r[2]: r for r in athletes}

    total_rows = 0
    written_rows = 0
    skipped_rows = 0
    for path in files:
        meta = parse_meet_meta(str(path))
        name = meta.get("meet_name")
        if not name:
            print(f"  !! no meet_name in {path.name}")
            continue
        meet = meet_by_name.get((name, 2026))
        if meet is None:
            print(f"  !! no DB meet for {name} (2026)")
            continue
        meet_id, meet_name = meet[0], meet[1]
        print(f"\n=== {meet_name} (meet #{meet_id}) ===")

        for block in parse_race_blocks(str(path)):
            verdict = evaluate_race(block["heat_label"], block.get("distance_meters"))
            if not verdict["keep"]:
                skipped_rows += len(block["rows"])
                continue
            gender = block["gender"]
            heat_label = block["heat_label"]
            race_id = race_by_key.get((meet_id, gender, heat_label))
            if race_id is None:
                if args.dry_run:
                    race_id = -1
                else:
                    conn.execute(
                        "INSERT INTO races (meet_id, gender, classification, heat_label, distance_meters) VALUES (?, ?, ?, ?, ?)",
                        (meet_id, gender, block.get("classification"), heat_label, block.get("distance_meters")),
                    )
                    race_id = conn.execute(
                        "SELECT id FROM races WHERE meet_id = ? AND gender = ? AND heat_label = ?",
                        (meet_id, gender, heat_label),
                    ).fetchone()[0]
                    race_by_key[(meet_id, gender, heat_label)] = race_id
                    print(f"  + created race #{race_id} {gender} {heat_label}")

            result_rows = []
            seen_athletes = set()
            for row in block["rows"]:
                total_rows += 1
                grade = row.get("grade")
                grad_year = 2026 + (12 - grade) if grade and 6 <= grade <= 12 else None
                slug = db.slugify(row["name"]) + (f"-{grad_year}" if grad_year else "")
                athlete = athlete_by_slug.get(slug)
                if athlete is None:
                    if args.dry_run:
                        athlete_id = -(len(athlete_by_slug) + 1)
                    else:
                        conn.execute(
                            "INSERT INTO athletes (name, slug, grad_year, gender, athletic_net_id) VALUES (?, ?, ?, ?, NULL)",
                            (row["name"], slug, grad_year, gender),
                        )
                        athlete_id = conn.execute("SELECT id FROM athletes WHERE slug = ?", (slug,)).fetchone()[0]
                    athlete = (athlete_id, row["name"], slug, grad_year, None)
                    athlete_by_slug[slug] = athlete
                athlete_id = athlete[0]
                if athlete_id in seen_athletes:
                    skipped_rows += 1
                    continue
                seen_athletes.add(athlete_id)

                school = school_by_name.get(row["school"]) or school_by_slug.get(db.slugify(row["school"]))
                if school is None:
                    if args.dry_run:
                        school_id = -(len(school_by_name) + 1)
                    else:
                        state = "WA" if is_wa_school_name(row["school"]) else ""
                        conn.execute(
                            "INSERT INTO schools (name, slug, state, is_wa_school, athletic_net_id) VALUES (?, ?, ?, ?, NULL)",
                            (row["school"], db.slugify(row["school"]), state, 1 if state == "WA" else 0),
                        )
                        school_id = conn.execute("SELECT id FROM schools WHERE slug = ?", (db.slugify(row["school"]),)).fetchone()[0]
                    school = (school_id, row["school"], db.slugify(row["school"]), None)
                    school_by_name[row["school"]] = school
                    school_by_slug[school[2]] = school
                school_id = school[0]

                result_rows.append(
                    (race_id, meet_id, athlete_id, school_id, gender, grade, row["time_seconds"], row["place"])
                )

            if args.dry_run:
                print(f"  {gender} {heat_label}: {len(result_rows)} row(s) (would replace race #{race_id})")
                continue
            conn.execute("DELETE FROM results WHERE race_id = ?", (race_id,))
            insert_results(conn, result_rows)
            conn.commit()
            written_rows += len(result_rows)
            print(f"  {gender} {heat_label}: replaced with {len(result_rows)} row(s)")

    print(f"\nParsed {total_rows} row(s); wrote {written_rows}; skipped {skipped_rows}.")
    if args.dry_run:
        print("--dry-run: no writes.")
    conn.close()


if __name__ == "__main__":
    main()
