#!/usr/bin/env python3
"""
importer/backfill_team_scores.py — backfill official team scores for meets
that were already imported before the team_scores table existed (the state
meets). Reads the same enriched state CSVs, matches each race block to its
race row by (meet, gender, heat_label), and upserts the CSV's
"Official Team Scores" into team_scores.

The CSV's team names are reliable display text (the school column that also
names the result rows), resolved by name the same way repair_schools.py
does — exact slug first, then a parenthetical/suffix-insensitive key when it
collapses to exactly one existing school, else a fresh school created by
name. Safe to re-run; upserts are idempotent (UNIQUE(race_id, school_id)).

Usage:
  python backfill_team_scores.py --dry-run
  python backfill_team_scores.py                   # all three state seasons
  python backfill_team_scores.py --season 2024
"""

import argparse
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db
from parse_csv import parse_race_blocks

from repair_schools import school_name_key

_BATCH = 100
_SEASONS = (2023, 2024, 2025)


def chunks(seq, n):
    for i in range(0, len(seq), n):
        yield seq[i : i + n]


def main():
    p = argparse.ArgumentParser(description="Backfill official team scores from state meet CSVs.")
    p.add_argument("--season", type=int, choices=list(_SEASONS), help="one season; default: all")
    p.add_argument("--dry-run", action="store_true")
    args = p.parse_args()
    seasons = [args.season] if args.season else list(_SEASONS)

    conn = db.connect()
    school_id_by_slug, school_key_to_ids = {}, {}
    for _sid, _slug, _name in conn.execute("SELECT id, slug, name FROM schools").fetchall():
        school_id_by_slug[_slug] = _sid
        school_key_to_ids.setdefault(school_name_key(_name or ""), []).append(_sid)

    new_school = {}  # name -> placeholder (created at apply time)
    rows = []        # (race_id, school_id_token, place, score)
    placed = 0

    for season in seasons:
        path = Path(__file__).resolve().parent / "examples" / f"{season}-WIAA-XC.csv"
        if not path.exists():
            print(f"Missing {path.name} — skipping season {season}.")
            continue
        meet = db._one(
            conn, "SELECT id FROM meets WHERE season_year = ? AND name LIKE '%State%' ORDER BY id", (season,)
        )
        if meet is None:
            print(f"No state meet for {season} in DB — skipping.")
            continue
        meet_id = meet[0]
        print(f"=== {season} (meet #{meet_id}) ===")
        blocks = parse_race_blocks(str(path))
        for b in blocks:
            if not b.get("team_scores"):
                continue
            race = db._one(
                conn,
                "SELECT id FROM races WHERE meet_id = ? AND gender = ? AND heat_label = ?",
                (meet_id, b["gender"], b["heat_label"]),
            )
            if race is None:
                print(f"  !! no race row for {b['heat_label']} ({b['gender']}) — skip {len(b['team_scores'])} team score(s)")
                continue
            race_id = race[0]
            for ts in b["team_scores"]:
                sid = school_id_by_slug.get(db.slugify(ts["school"]))
                if sid is None:
                    cands = school_key_to_ids.get(school_name_key(ts["school"]), [])
                    if len(cands) == 1:
                        sid = cands[0]
                if sid is None and ts["school"] not in new_school:
                    new_school[ts["school"]] = len(new_school) + 1
                    print(f"  [new] school (by name, no ID): {ts['school']}")
                rows.append((race_id, new_school.get(ts["school"], sid), ts["place"], ts["score"]))
                placed += 1

    print(f"\nPlanned: {placed} team score row(s) across the state meets; {len(new_school)} new school(s).")
    if args.dry_run:
        conn.close()
        return

    if not rows:
        conn.close()
        return

    created = {}
    for name, token in new_school.items():
        created[token] = db.upsert_school(conn, name, state="WA")
    real = lambda sid: created.get(sid, sid)

    for chunk in chunks(rows, _BATCH):
        sql = (
            """INSERT INTO team_scores (race_id, school_id, place, score)
               VALUES %s
               ON CONFLICT (race_id, school_id) DO UPDATE
                 SET place = excluded.place, score = excluded.score"""
            % ",".join("(?,?,?,?)" for _ in chunk)
        )
        conn.execute(sql, [v for race_id, sid, place, score in chunk for v in (race_id, real(sid), place, score)])
    conn.commit()

    kept = {r[0] for r in conn.execute("SELECT DISTINCT race_id FROM team_scores").fetchall()}
    print(f"Upserted {len(rows)} official team score row(s); {len(kept)} scored race(s).")
    conn.close()
    print("Done.")


if __name__ == "__main__":
    main()