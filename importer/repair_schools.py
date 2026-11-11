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

The meet is found by season + "name LIKE '%State%'" unless --meet names one
explicitly — invitationals have no state meet to anchor to, and silently
repairing nothing is worse than failing loudly (that fallback is what let the
2026 Barbero corruption sit unnoticed).

CSV rows are matched to DB results by result_id, then athlete-name slug, then
place. A result_id that the spreadsheet fill-downed onto several rows is not
trustworthy, so it is dropped from matching for that race and the row falls
through to slug/place; when a match still can't be resolved the row is
reported rather than guessed at.

Usage:
  python repair_schools.py --file importer/examples/2023-WIAA-XC.csv --season 2023 --dry-run
  python repair_schools.py --file importer/examples/2023-WIAA-XC.csv --season 2023
  python repair_schools.py --file importer/examples/2026-Barbero-Border-Clash.csv \
      --season 2026 --meet "Barbero Border Clash"
  # runs against Turso when TURSO_DATABASE_URL/TURSO_AUTH_TOKEN are set, else local
"""

import argparse
import re
import sys
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db
from import_csv import is_wa_school_name
from parse_csv import parse_race_blocks

_BATCH = 100

# Placeholder/garbled values that appear in the name column when a spreadsheet
# row has shifted; never a real athlete.
_JUNK_NAMES = {"-", "--", "n/a", "na", "unknown", "xxx", "tbd"}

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


def resolve_meet(conn, season, name=None):
    """Find the meet to repair. Without --meet we keep the original
    state-meet default, but an explicit name also accepts a numeric id so the
    caller can paste either. A miss lists the season's meets instead of
    exiting on a bare 'nothing to repair'."""
    if name:
        row = db._one(conn, "SELECT id, name FROM meets WHERE season_year = ? AND name = ?", (season, name))
        if row is None and str(name).isdigit():
            row = db._one(conn, "SELECT id, name FROM meets WHERE id = ?", (int(name),))
        if row is None:
            print(f"No meet named {name!r} in season {season}.")
            _list_meets(conn, season)
        return row

    row = db._one(
        conn, "SELECT id, name FROM meets WHERE season_year = ? AND name LIKE '%State%' ORDER BY id", (season,)
    )
    if row is None:
        print(f"No state meet found for season {season} — pass --meet to name the meet to repair.")
        _list_meets(conn, season)
    return row


def _list_meets(conn, season):
    rows = conn.execute("SELECT id, name FROM meets WHERE season_year = ? ORDER BY date, id", (season,)).fetchall()
    if not rows:
        print(f"  (no meets imported for season {season})")
        return
    print(f"  meets in season {season}:")
    for mid, mname in rows:
        print(f"    {mid}\t{mname}")


def main():
    p = argparse.ArgumentParser(description="Repair school mappings from a trustworthy-name CSV.")
    p.add_argument("--file", required=True)
    p.add_argument("--season", type=int, required=True)
    p.add_argument(
        "--meet",
        help="Meet name (or numeric id) within --season. Defaults to the season's state meet.",
    )
    p.add_argument(
        "--allow-new-schools",
        action="store_true",
        help="Create schools the CSV names that aren't in the DB yet. Off by default: a "
        "corrupt school cell (a real name bled into the school column) would otherwise "
        "become a permanent junk school.",
    )
    p.add_argument("--dry-run", action="store_true")
    args = p.parse_args()

    conn = db.connect()
    meet = resolve_meet(conn, args.season, args.meet)
    if meet is None:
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
    unknown_school = {}    # school_name -> True, when we may not create it
    _next_token = [-1]

    def school_id_for(school_name):
        if school_name in new_school_token:
            return new_school_token[school_name]
        if school_name in unknown_school:
            return None
        sid = school_id_by_slug.get(db.slugify(school_name))
        if sid is None:
            cands = school_key_to_ids.get(school_name_key(school_name), [])
            if len(cands) == 1:
                sid = cands[0]
            # len(cands) > 1 is ambiguous (e.g. Evergreen Seattle vs Vancouver) — create exact row.
        if sid is not None:
            return sid
        if not args.allow_new_schools:
            unknown_school[school_name] = True
            return None
        token = _next_token[0]
        _next_token[0] -= 1
        new_school_token[school_name] = token
        print(f"  [new] school (by name, no ID): {school_name}")
        return token

    result_fixes = []       # (race_id, athlete_id, correct_school_id)  — one per result row
    enroll_by_athlete = {}  # athlete_id -> correct_school_id           — one per athlete
    unmatched = 0
    dropped_ids = 0
    conflicts = 0
    pending = {}            # (race_id, athlete_id) -> correct_school_id, to catch double-matches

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

        # A result_id the spreadsheet fill-downed across several rows can't
        # identify a result — matching on it would send every row in the block
        # to whichever athlete happens to hold it.
        id_counts = Counter(r["result_id"] for r in b["rows"] if r.get("result_id"))
        untrusted = {rid for rid, n in id_counts.items() if n > 1}
        if untrusted:
            dropped_ids += sum(id_counts[rid] for rid in untrusted)
            print(f"  !! race #{race_id}: {len(untrusted)} fill-down result_id(s) ignored for matching")

        for row in b["rows"]:
            # A row whose own name is blank is a shifted/garbled spreadsheet
            # row — its school cell is part of the athlete name, so trusting it
            # would invent a school.
            if not row["name"].strip() or row["name"].strip() in _JUNK_NAMES:
                print(f"  !! race #{race_id}: CSV row {row['place']} has unusable name {row['name']!r} — skip")
                unmatched += 1
                continue
            db_row = None
            rid = row.get("result_id")
            if rid and rid not in untrusted:
                db_row = by_result_id.get(rid)
            if db_row is None:
                grad_year = args.season + (12 - row["grade"]) if row["grade"] else None
                slug = f"{db.slugify(row['name'])}-{grad_year}" if grad_year else db.slugify(row['name'])
                db_row = by_slug.get(slug)
            if db_row is None:
                db_row = by_place.get(row["place"])
            if db_row is None:
                print(f"  !! could not match CSV row {row['place']} {row['name']} in race #{race_id} — skip")
                unmatched += 1
                continue
            athlete_id, cur_school_id = db_row[0], db_row[1]
            correct_school = school_id_for(row["school"])
            if correct_school is None:
                print(
                    f"  !! race #{race_id}: row {row['place']} {row['name']} names unknown school "
                    f"{row['school']!r} — pass --allow-new-schools to create it"
                )
                unmatched += 1
                continue

            # Two CSV rows landing on one DB result is a bad match, not two
            # facts — emitting both would make the applied value depend on
            # dict order, so report it and leave the row alone.
            key = (race_id, athlete_id)
            if key in pending:
                if pending[key] != correct_school:
                    print(
                        f"  !! race #{race_id}: rows disagree on school for athlete #{athlete_id} "
                        f"(#{pending[key]} vs #{correct_school}) — leaving both unchanged"
                    )
                    conflicts += 1
                continue
            pending[key] = correct_school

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
        f"{len(new_school_token)} new school(s), {len(unknown_school)} unknown school(s), "
        f"{unmatched} unmatched row(s), {dropped_ids} row(s) on fill-down result_ids, "
        f"{conflicts} conflict(s)."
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
        # A rename repair can introduce a school the DB didn't have yet; use
        # the same WA-registry test as import_csv so an out-of-state name at
        # an open invitational is never created as a WA school.
        sid = db.upsert_school(conn, school_name, state="WA" if is_wa_school_name(school_name) else "")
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
    # that season (post-corruption orphans). Scoped to meets that actually
    # score by classification: an invitational has no classification to
    # reconcile, and its orphan sweep would delete preseason rows for schools
    # that simply haven't raced yet.
    fixed_by_race = {}
    for race_id, _, school_id in result_fixes:
        fixed_by_race.setdefault(race_id, set()).add(real(school_id))
    scored_races = 0
    for race_id, race_schools in fixed_by_race.items():
        race = db._one(conn, "SELECT classification FROM races WHERE id = ?", (race_id,))
        if race and race[0] and "/" not in race[0]:
            scored_races += 1
            for chunk in chunks(sorted(race_schools), _BATCH):
                sql = (
                    """INSERT INTO school_classifications (school_id, season_year, classification)
                       VALUES %s
                       ON CONFLICT (school_id, season_year) DO UPDATE SET classification = excluded.classification"""
                    % ",".join("(?,?,?)" for _ in chunk)
                )
                conn.execute(sql, [v for sid in chunk for v in (sid, args.season, race[0])])
    if scored_races:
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
        print(f"Classifications reconciled ({scored_races} classification-scored race(s)).")
    else:
        print("Classifications untouched (no classification-scored races in this meet).")
    conn.commit()
    conn.close()
    print("Done.")


if __name__ == "__main__":
    main()