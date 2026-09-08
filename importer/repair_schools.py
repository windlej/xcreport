#!/usr/bin/env python3
"""
importer/repair_schools.py — repair athlete→school mapping corrupted by the
ID-column bug in the enriched WIAA state CSVs.

Background (2026-09): the Google Sheets ID columns (athlete_id / result_id /
school_id) extracted from Athletic.net hyperlinks were systematically
mis-dragged in the 2023/2024/2025 state exports — each row's school_id often
belonged to a *different* school, and the pre-guard importer prioritized ID
over name, silently writing ~4300 results to the wrong schools (Regan Thomas
→ Tonasket/NW Christian instead of Saint George's; Taegen Hart → Overlake
instead of Riverside).

The school *name* column is the pasted display text and is reliable. This
tool re-derives each result's school from the CSV's school name and repairs
results.school_id, athlete_enrollments, and the season's orphaned
school_classifications.

Planning is fully in-memory (four batched reads: schools, ALL enrollments,
and per-race results). A CSV row is matched to a DB result in order: the
CSV's result_id (column I — the only ID column that consistently survived
alignment), then the athlete name slug (name + grad year), then the finish
place (places can shift when same-name athletes merged into one result row).

Writes are batched to survive Turso's per-statement latency: results are
rewritten as one UPDATE ... IN (...) per school group (100 rows/statement),
enrollments as multi-VALUES upserts, classifications in bulk ON CONFLICT
upserts. Schools not already in the DB are created by name only (never by a
suspect ID); names that fuzzy-match a single existing school (ignoring
" (City)" disambiguators and HS/MS suffixes) reuse it, and genuinely new ones
are created exactly as spelled in the CSV.

Only safe for files whose school-name column is trustworthy (state/district
uploads). Idempotent: re-running after a partial fix converges.

Usage:
  python repair_schools.py --file importer/examples/2023-WIAA-XC.csv --season 2023 --dry-run
  python repair_schools.py --file importer/examples/2023-WIAA-XC.csv --season 2023
  # runs against Turso when TURSO_DATABASE_URL/TURSO_AUTH_TOKEN are set, else local
"""

import argparse
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db
from parse_csv import parse_race_blocks

_BATCH = 100

_KEY_SUFFIXES = {
    "hs", "high-school", "senior-high", "jr-sr-high", "jr-high", "jhs",
    "middle-school", "ms", "jh", "elementary", "elementary-school", "elem",
}


def school_name_key(name):
    """Normalize a school name for fuzzy matching: drop parenthetical city
    disambiguators (Bellevue/Seattle/Vancouver) and common suffix words.
    'Newport (Bellevue)' and 'Newport' both key to 'newport'."""
    s = name.lower()
    s = re.sub(r"\([^)]*\)", " ", s)
    s = re.sub(r"[^a-z0-9]+", "-", s).strip("-")
    toks = [t for t in s.split("-") if t and t not in _KEY_SUFFIXES]
    return "-".join(toks)


def chunks(seq, n):
    for i in range(0, len(seq), n):
        yield seq[i : i + n]


def main():
    p = argparse.ArgumentParser(description="Repair school mappings from a trustworthy-name CSV.")
    p.add_argument("--file", required=True)
    p.add_argument("--season", type=int, required=True)
    p.add_argument("--dry-run", action="store_true")
    args = p.parse_args()

    conn = db.connect()
    meet = db._one(
        conn, "SELECT id, name FROM meets WHERE season_year = ? AND name LIKE '%State%' ORDER BY id", (args.season,)
    )
    if meet is None:
        print(f"No state meet found for season {args.season} — nothing to repair.")
        conn.close()
        sys.exit(1)
    meet_id, meet_name = meet
    print(f"Meet: #{meet_id} {meet_name} ({args.season})")

    blocks = parse_race_blocks(args.file)
    if not blocks:
        print("No race data recognized in the CSV.")
        conn.close()
        sys.exit(1)

    # Batched in-memory lookups — no per-row round trips.
    school_id_by_slug, school_key_to_ids = {}, {}
    for _sid, _slug, _name in conn.execute("SELECT id, slug, name FROM schools").fetchall():
        school_id_by_slug[_slug] = _sid
        school_key_to_ids.setdefault(school_name_key(_name or ""), []).append(_sid)
    # All enrollments ever: athlete_id -> {season_year: school_id}  (for is_transfer).
    enroll_history = {}
    for _aid, _sid, _seas in conn.execute(
        "SELECT athlete_id, school_id, season_year FROM athlete_enrollments"
    ).fetchall():
        enroll_history.setdefault(_aid, {})[_seas] = _sid

    # New schools discovered in the CSV get a negative token during planning;
    # tokens are replaced with real ids at apply time (distinct per school).
    new_school_token = {}  # school_name -> token (negative int)
    _next_token = [-1]

    def school_id_for(school_name):
        if school_name in new_school_token:
            return new_school_token[school_name]
        sid = school_id_by_slug.get(db.slugify(school_name))
        if sid is None:
            cands = school_key_to_ids.get(school_name_key(school_name), [])
            if len(cands) == 1:
                sid = cands[0]
            # len(cands) > 1 is ambiguous (e.g. Evergreen Seattle vs Vancouver) — create exact row.
        if sid is not None:
            return sid
        token = _next_token[0]
        _next_token[0] -= 1
        new_school_token[school_name] = token
        print(f"  [new] school (by name, no ID): {school_name}")
        return token

    result_fixes = []       # (race_id, athlete_id, correct_school_id)  — one per result row
    enroll_by_athlete = {}  # athlete_id -> correct_school_id           — one per athlete
    unmatched = 0

    for b in blocks:
        race = db._one(
            conn,
            "SELECT id FROM races WHERE meet_id = ? AND gender = ? AND heat_label = ?",
            (meet_id, b["gender"], b["heat_label"]),
        )
        if race is None:
            print(f"  !! no race row for {b['heat_label']} ({b['gender']}) — skipping {len(b['rows'])} row(s)")
            continue
        race_id = race[0]

        db_rows = conn.execute(
            """SELECT r.athlete_id, r.school_id, r.place, r.athletic_net_result_id,
                      a.name AS athlete_name, a.slug AS athlete_slug
               FROM results r JOIN athletes a ON a.id = r.athlete_id
               WHERE r.race_id = ?""",
            (race_id,),
        ).fetchall()
        by_result_id = {r[3]: r for r in db_rows if r[3]}
        by_slug = {r[5]: r for r in db_rows if r[5]}
        by_place = {r[2]: r for r in db_rows if r[2] is not None}

        for row in b["rows"]:
            db_row = None
            if row.get("result_id"):
                db_row = by_result_id.get(row["result_id"])
            if db_row is None:
                grad_year = args.season + (12 - row["grade"]) if row["grade"] else None
                slug = f"{db.slugify(row['name'])}-{grad_year}" if grad_year else db.slugify(row["name"])
                db_row = by_slug.get(slug)
            if db_row is None:
                db_row = by_place.get(row["place"])
            if db_row is None:
                print(f"  !! could not match CSV row {row['place']} {row['name']} in race #{race_id} — skip")
                unmatched += 1
                continue
            athlete_id, cur_school_id = db_row[0], db_row[1]
            correct_school = school_id_for(row["school"])
            if cur_school_id != correct_school:
                result_fixes.append((race_id, athlete_id, correct_school))
            enroll_by_athlete[athlete_id] = correct_school

    enroll_fixes = []
    for athlete_id, correct_school in enroll_by_athlete.items():
        cur = enroll_history.get(athlete_id, {}).get(args.season)
        if cur is not None and cur == correct_school:
            continue
        enroll_fixes.append((athlete_id, correct_school))

    print(
        f"\nPlanned: {len(result_fixes)} result remaps, {len(enroll_fixes)} enrollment fixes, "
        f"{len(new_school_token)} new school(s), {unmatched} unmatched row(s)."
    )
    if args.dry_run:
        for race_id, athlete_id, school_id in result_fixes[:8]:
            print(f"  [result] race #{race_id} athlete #{athlete_id} -> school #{school_id}")
        for athlete_id, school_id in enroll_fixes[:8]:
            print(f"  [enroll] athlete #{athlete_id} -> school #{school_id}")
        conn.close()
        return

    if not (result_fixes or enroll_fixes):
        conn.close()
        print("Nothing to change.")
        return

    # Materialize new schools (by name only), then map tokens to real ids.
    token_to_id = {}
    for school_name in new_school_token:
        sid = db.upsert_school(conn, school_name)
        token_to_id[new_school_token[school_name]] = sid
    real = lambda sid: token_to_id.get(sid, sid)

    # Results: one batched UPDATE ... IN (...) per distinct school.
    by_school = {}
    for race_id, athlete_id, school_id in result_fixes:
        by_school.setdefault(real(school_id), []).append((race_id, athlete_id))
    for school_id, pairs in by_school.items():
        for chunk in chunks(pairs, _BATCH):
            sql = (
                "UPDATE results SET school_id = ? WHERE (race_id, athlete_id) IN (%s)"
                % ",".join("(?,?)" for _ in chunk)
            )
            conn.execute(sql, [school_id] + [v for pr in chunk for v in pr])
    print(f"Results: {len(result_fixes)} remap(s) in {sum(1 for s in by_school.values() for _ in chunks(s, _BATCH))} statements.")

    # Enrollments: single multi-VALUES upsert handles insert+update; a same-day
    # repeated athlete_id would collide, so dedupe first (already deduped by dict).
    enroll_rows = []  # (athlete_id, school_id, season_year, is_transfer)
    for athlete_id, school_id in enroll_fixes:
        history = enroll_history.get(athlete_id, {})
        prior = max((s for s in history if s < args.season), default=None)
        is_transfer = 1 if prior is not None and history[prior] != school_id else 0
        enroll_rows.append((athlete_id, real(school_id), args.season, is_transfer))
    for chunk in chunks(enroll_rows, _BATCH):
        sql = (
            """INSERT INTO athlete_enrollments (athlete_id, school_id, season_year, is_transfer)
               VALUES %s
               ON CONFLICT (athlete_id, season_year) DO UPDATE
                 SET school_id = excluded.school_id, is_transfer = excluded.is_transfer"""
            % ",".join("(?,?,?,?)" for _ in chunk)
        )
        conn.execute(sql, [v for row in chunk for v in row])
    print(f"Enrollments: {len(enroll_fixes)} fix(es) upserted.")

    # Re-write classifications the corrupted import mis-assigned, and drop
    # season classification rows for schools with no results/enrollments left
    # that season (post-corruption orphans).
    fixed_by_race = {}
    for race_id, _, school_id in result_fixes:
        fixed_by_race.setdefault(race_id, set()).add(real(school_id))
    for race_id, race_schools in fixed_by_race.items():
        race = db._one(conn, "SELECT classification FROM races WHERE id = ?", (race_id,))
        if race and race[0] and "/" not in race[0]:
            for chunk in chunks(sorted(race_schools), _BATCH):
                sql = (
                    """INSERT INTO school_classifications (school_id, season_year, classification)
                       VALUES %s
                       ON CONFLICT (school_id, season_year) DO UPDATE SET classification = excluded.classification"""
                    % ",".join("(?,?,?)" for _ in chunk)
                )
                conn.execute(sql, [v for sid in chunk for v in (sid, args.season, race[0])])
    conn.execute(
        """DELETE FROM school_classifications
           WHERE season_year = ?
             AND school_id NOT IN (
               SELECT DISTINCT school_id FROM results r JOIN meets m ON r.meet_id = m.id WHERE m.season_year = ?
               UNION
               SELECT DISTINCT school_id FROM athlete_enrollments WHERE season_year = ?
             )""",
        (args.season, args.season, args.season),
    )
    print("Classifications reconciled.")
    conn.commit()
    conn.close()
    print("Done.")


if __name__ == "__main__":
    main()