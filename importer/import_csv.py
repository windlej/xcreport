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

Scope defaults come from data/race-filters.json: only 5,000 m high-school
races are kept; middle-school and club/open/community/exhibition labels are
skipped. Use --distance 5000 for a no-header single race, and the
--include-non-5k / --include-club / --include-middle-school flags only for
intentional exceptions.

Meet metadata (name/date/course_id/url) is normally read from the enriched CSV's
header rows (see parse_csv.py) — the --meet/--date/--course flags are then
optional overrides. A meet with no header rows in the file falls back to the
flags exactly as before. A meet_url metadata cell seeds the Athletic.net meet
ID for dedup, same as --url.

Gender/heat label are normally read straight from each race's header row
in the CSV (e.g. "5,000 Meters Boys Varsity"); pass --gender/--heat-label
only as a fallback for a CSV with no header row at all (see parse_csv.py).

ID columns: an enriched sheet carries athlete_id / result_id / school_id
per row (extracted in the sheet from the Athletic.net hyperlinks — see
parse_csv.py / README.md for the formulas). These give ID-based dedup for
athletes and schools (like the live scraper) and stash the Athletic.net
result ID on each row instead of the old name-only matching. Rows without
IDs fall back to name-based dedup; unrecognized schools are still prompted
for if they have no school_id.
"""

import argparse
import datetime
import json
import re
import sys
from pathlib import Path

import db
from parse_csv import parse_race_blocks, parse_meet_meta
from race_filters import describe_skip_reason, evaluate_race, format_distance


# ─── WA school registry ────────────────────────────────────────────────
# The importer now knows how to flag out-of-state schools when it creates
# them: a school name that matches wa-schools.json is a WA school; any other
# name gets created as out-of-state (is_wa_school=0, no speed ratings or
# rankings) instead of silently defaulting to WA. Nearly every WA school is
# expected to already be in the DB, so this only truly decides for the few
# brands-new schools a CSV introduces (out-of-state attendees at open
# invitationals are the classic case).

_REGISTRY = None


def _defluff(name):
    """Normalize a school name for registry matching: lowercase, drop
    location qualifiers ("High School", "(Spokane)", punctuation, the bare
    article "The") and unify common abbreviations ("St." -> "Saint",
    "Mt." -> "Mount") so 'West Valley (Spokane)' matches
    'West Valley High School' and 'St. George's School' matches
    'Saint George's School'."""
    s = (name or "").lower()
    s = re.sub(r"\([^)]*\)", " ", s)
    s = re.sub(r"[^a-z0-9]+", " ", s)
    for word in ("high school", "senior high", "junior senior", "middle", "secondary"):
        s = s.replace(word, " ")
    tokens = []
    for tok in s.split():
        if tok == "st":
            tok = "saint"
        elif tok == "mt":
            tok = "mount"
        if tok in ("school", "the", "a", "an", "and", "academy", "grade", "schools"):
            continue
        tokens.append(tok)
    return " ".join(tokens)


def _load_wa_registry():
    global _REGISTRY
    if _REGISTRY is None:
        path = Path(__file__).resolve().parent / "statistics" / "wa-schools.json"
        data = json.loads(path.read_text())
        _REGISTRY = {_defluff(n) for n in data["schools"]}
    return _REGISTRY


def is_wa_school_name(name):
    return _defluff(name) in _load_wa_registry()


def parse_args():
    p = argparse.ArgumentParser(description="Import one meet's results from a CSV export.")
    p.add_argument("--file", required=True)
    p.add_argument("--url", help="Athletic.net meet URL (for meet/race ID dedup)")
    p.add_argument("--meet", default=None, help="Override the meet name from the CSV's metadata row")
    p.add_argument("--date", default=None, help="YYYY-MM-DD (override the CSV's meet_date row)")
    p.add_argument("--course")
    p.add_argument("--level", default="invitational")
    p.add_argument("--season", type=int)
    p.add_argument("--classification", help="Fallback WIAA classification only for races whose header has none (e.g. invitational heats); multi-division meets get each race's division from its own header")
    p.add_argument("--gender", choices=["M", "F"])
    p.add_argument("--heat-label")
    p.add_argument(
        "--distance",
        type=int,
        help="Distance in meters for races whose header has none (e.g. a no-header single-race file)",
    )
    p.add_argument(
        "--include-middle-school",
        action="store_true",
        help="Keep middle-school races (skipped by default — this is a high-school site)",
    )
    p.add_argument(
        "--include-club",
        action="store_true",
        help="Keep club/open/community/exhibition/college/etc. races (skipped by default)",
    )
    p.add_argument(
        "--include-non-5k",
        action="store_true",
        help="Keep races that are not 5,000 m (skipped by default)",
    )
    p.add_argument("--dry-run", action="store_true")
    args = p.parse_args()

    meta = parse_meet_meta(args.file)
    args.meet = args.meet or meta.get("meet_name")
    csv_date = meta.get("meet_date")
    if args.date:
        pass
    elif csv_date:
        # CSV dates come back as human-readable strings ("Sat, Nov 8, 2025");
        # normalize to ISO.
        args.date = _iso_date(csv_date)
    args.course_id = meta.get("course_id") or None
    if args.url is None and meta.get("meet_url"):
        # The enriched CSV can carry the meet URL in its metadata rows,
        # seeding the Athletic.net meet ID for dedup like --url would.
        args.url = meta.get("meet_url")

    if not args.meet:
        p.error("--meet is required when the CSV has no meet_name metadata row")
    if not args.date:
        p.error("--date is required when the CSV has no meet_date metadata row")
    if not args.season:
        args.season = int(args.date[:4])
    return args


def _iso_date(raw):
    parsed = None
    s = raw.strip()
    for fmt in ("%a, %b %d, %Y", "%b %d, %Y", "%m/%d/%Y", "%m-%d-%Y", "%m/%d/%y"):
        try:
            parsed = datetime.datetime.strptime(s, fmt).date().isoformat()
            break
        except ValueError:
            continue
    return parsed or raw


def parse_meet_id(url):
    m = re.search(r"/meet/(\d+)", url)
    return m.group(1) if m else None


_school_cache = {}


def resolve_school_id(conn, name, athletic_net_id=None):
    """Looks up an existing school; if none exists, prompts for its
    Athletic.net ID (same-named schools in different states/regions are a
    real collision risk otherwise) before creating it. Pass the CSV's
    school_id column as athletic_net_id to skip the prompt when the sheet
    carried it.

    ID/name agreement guard: the enriched sheet's school_id column is
    formula-extracted from Athletic.net hyperlinks and has proven
    unreliable at scale (misaligned/mis-dragged rows, see the 2023-2025
    WIAA state imports where ~90% of rows carried another school's ID).
    The school *name* column is the pasted display text and survives
    cleanly, so when an ID resolves to a DIFFERENT school than the row's
    own name, the name wins and the mismatch is logged instead of silently
    writing results to the wrong school."""
    key = (name, athletic_net_id)
    if key in _school_cache:
        return _school_cache[key]

    by_name = db.find_school_id_by_name(conn, name)
    by_id = db.find_school_id(conn, name, athletic_net_id=athletic_net_id) if athletic_net_id else None

    if by_id is not None and by_name is not None and by_id != by_name:
        print(
            f"  WARN: school_id {athletic_net_id} for '{name}' resolves to a "
            f"different school (id {by_id}) — trusting the row's name instead (school #{by_name})."
        )
        by_id = None
    elif by_id is not None and by_name is None:
        # The ID points at some school whose name doesn't match the row —
        # unverifiable, so don't bake a possibly-corrupt ID into a new row.
        print(
            f"  WARN: school_id {athletic_net_id} for '{name}' matches no existing "
            f"school by that name; creating by name without the ID."
        )
        by_id = None

    existing = by_id or by_name
    if existing:
        from_state = db._one(conn, "SELECT is_wa_school FROM schools WHERE id = ?", (existing,))
        if from_state and from_state[0] == 1 and not is_wa_school_name(name):
            print(
                f"  NOTE: existing school '{name}' is flagged WA but matches no name in the WA "
                f"registry — possibly out-of-state. Verify with importer/audit_schools.py."
            )
        elif from_state and from_state[0] == 0 and is_wa_school_name(name):
            # Self-heal a WA school that was created before the registry knew
            # it (e.g. a new Spokane/Tri-Cities school scraped at an invite).
            print(f"  NOTE: '{name}' is flagged out-of-state but matches the WA registry — promoting to WA.")
            db._promote_school_to_wa(conn, existing, from_state[0], "WA")
        _school_cache[key] = existing
        return existing

    print(f"  New school: '{name}' isn't in the database yet.")
    if is_wa_school_name(name):
        print("    Name matches the WA registry — creating as a Washington school.")
        state = "WA"
    else:
        print("    No WA-registry match — creating as an out-of-state school (no speed ratings / rankings).")
        try:
            state = input(
                f"    State for '{name}'? (2-letter code like ID/OR/CA — Enter to leave unknown): "
            ).strip().upper()
        except EOFError:
            # Non-interactive runs (CI, scripted import) can't answer.
            print("    No terminal available; leaving state unknown.")
            state = ""
    if athletic_net_id:
        print(f"    Using Athletic.net team ID from spreadsheet: {athletic_net_id}")
        prompt = None
    else:
        try:
            prompt = input(
                f"    Athletic.net team ID for '{name}'? (from its /team/<ID>/cross-country URL — Enter to skip): "
            ).strip()
        except EOFError:
            # Non-interactive runs (CI, scripted import) can't answer — treat
            # as Enter/skip rather than crashing the whole import.
            print("    No terminal available; skipping team ID.")
            prompt = None
    school_id = db.upsert_school(conn, name, athletic_net_id=athletic_net_id or prompt or None, state=state)
    _school_cache[key] = school_id
    return school_id


_athlete_cache = {}


def resolve_athlete_id(conn, name, gender, grad_year, athletic_net_id=None):
    """Resolve/create an athlete, caching by Athletic.net ID (when present),
    then by name+gender, so re-imports of the same file — or an athlete who
    reappears across blocks — don't re-query the DB per row. The enriched CSV
    always carries each runner's athlete_id, so within a single file the
    cache is a pure win; without IDs many blocks share names (e.g. "8th
    grade" placeholders) which would otherwise multiply reads.

    Same ID/name agreement guard as resolve_school_id: the athlete_id column
    has shown the same spreadsheet-corruption (an athlete row carrying a
    different athlete's ID — e.g. the WIAA state CSVs), so an ID that
    resolves to a different athlete's name loses to the row's own name."""
    key = (athletic_net_id, name, gender, grad_year)
    if key in _athlete_cache:
        return _athlete_cache[key]

    slug = f"{db.slugify(name)}-{grad_year}" if grad_year else db.slugify(name)
    by_slug_row = db._one(conn, "SELECT id FROM athletes WHERE slug = ?", (slug,))
    by_slug = by_slug_row[0] if by_slug_row else None
    by_id = None
    if athletic_net_id:
        id_row = db._one(conn, "SELECT id FROM athletes WHERE athletic_net_id = ?", (athletic_net_id,))
        by_id = id_row[0] if id_row else None

    if by_id is not None and by_slug is not None and by_id != by_slug:
        owner = db._one(conn, "SELECT name FROM athletes WHERE id = ?", (by_id,))
        print(
            f"  WARN: athlete_id {athletic_net_id} for '{name}' resolves to a different "
            f"athlete ({owner[0] if owner else '?'}) — trusting the row's name instead (athlete #{by_slug})."
        )
        by_id = None
    elif by_id is not None and by_slug is None:
        print(
            f"  WARN: athlete_id {athletic_net_id} for '{name}' matches no athlete by that "
            f"name; creating by name without the ID."
        )
        by_id = None

    existing = by_id or by_slug
    if existing is None:
        athlete_id = db.upsert_athlete(conn, name, gender, grad_year=grad_year, athletic_net_id=athletic_net_id)
    else:
        athlete_id = existing
    _athlete_cache[key] = athlete_id
    return athlete_id


def main():
    args = parse_args()
    athletic_net_meet_id = parse_meet_id(args.url) if args.url else None
    if args.url is None:
        print("  Warning: no --url given; the meet will be matched by name/season slug only.", file=sys.stderr)

    blocks = parse_race_blocks(args.file, fallback_gender=args.gender, fallback_heat_label=args.heat_label)
    if not blocks:
        print(
            f'No race data recognized in {args.file}. If it has no Athletic.net-style race header row '
            f'(e.g. "5,000 Meters Boys Varsity"), pass --gender M|F (and optionally --heat-label).',
            file=sys.stderr,
        )
        sys.exit(1)

    kept = []
    skipped = []
    for b in blocks:
        verdict = evaluate_race(
            b.get("heat_label", ""),
            b.get("distance_meters"),
            include_middle_school=args.include_middle_school,
            include_club=args.include_club,
            include_non_5k=args.include_non_5k,
            fallback_distance=args.distance,
        )
        if verdict["keep"]:
            if b.get("distance_meters") is None and verdict["distance_meters"] is not None:
                b["distance_meters"] = verdict["distance_meters"]
            kept.append(b)
        else:
            skipped.append((b, verdict["reason"]))

    if skipped:
        skipped_rows = sum(len(b.get("rows", [])) for b, _ in skipped)
        print(f"Skipped {len(skipped)} race(s) / {skipped_rows} row(s) as out of scope:")
        for b, reason in skipped:
            print(
                f"  {b.get('heat_label', '')} ({b['gender']}) — "
                f"{len(b.get('rows', []))} row(s) — {describe_skip_reason(reason)}"
            )

    blocks = kept
    if not blocks:
        print(
            "No eligible 5,000 m high-school races left to import. "
            "Pass --include-non-5k to keep other distances, or --include-club for open/club/exhibition races.",
            file=sys.stderr,
        )
        return

    print(f"Meet: {args.meet} ({args.date})")
    print(f"Found {len(blocks)} eligible race(s) in {args.file}:")
    for b in blocks:
        print(
            f"  {b['heat_label']} ({b['gender']}) — {len(b['rows'])} row(s)"
            + (f" — {format_distance(b.get('distance_meters'))}" if b.get("distance_meters") is not None else "")
        )

    if args.dry_run:
        for b in blocks:
            print(f"\n{b['heat_label']} ({b['gender']})" + (f" [{b['classification']}]" if b.get("classification") else "") + (f" {b.get('distance_meters')}m" if b.get("distance_meters") else ""))
            for row in b["rows"][:5]:
                print(f"    {row}")
        print("\n--dry-run set, not writing to database.")
        return

    conn = db.connect()
    course_id = args.course_id or (db.upsert_course(conn, args.course) if args.course else None)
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
        # Classification comes from each race's header when the header has
        # one (state/district: "5,000 Meters 4A Boys" -> 4A) — a single
        # --classification flag only fills in races without a header
        # classification (plain invitational heats). This keeps a
        # multi-division meet's per-race divisions correct.
        classification = block.get("classification") or args.classification
        # A combined "1B/2B" header tells us the schools raced together but
        # not which 1B which 2B — don't record an ambiguous school-level
        # classification; it stays "unknown" for that season.
        combined = "/" in (block.get("classification") or "")

        # A "/results/all"-style CSV has no per-race ID (only the meet URL
        # does) — upsert_race's (meet_id, gender, heat_label) fallback
        # dedupes races within this meet instead.
        race_id = db.upsert_race(
            conn,
            meet_id=meet_id,
            athletic_net_race_id=None,
            gender=block["gender"],
            heat_label=block["heat_label"],
            classification=classification,
            distance_meters=block.get("distance_meters"),
        )
        print(f"\n{block['heat_label']} ({block['gender']}) → race #{race_id}")

        # Applies all this race's writes as one transaction: db.bulk() defers
        # every per-statement commit inside db.* helpers, and executemany on
        # the results is itself one round-trip — vs. ~2 remote round-trips per
        # row before. Read-then-write athlete/school upserts are unchanged.
        with db.bulk(conn):
            result_rows = []
            for row in block["rows"]:
                school_id = resolve_school_id(conn, row["school"], athletic_net_id=row.get("school_id"))
                if classification and not combined:
                    db.upsert_school_classification(conn, school_id, args.season, classification)

                grad_year = args.season + (12 - row["grade"]) if row["grade"] else None
                athlete_id = resolve_athlete_id(
                    conn, row["name"], block["gender"], grad_year, athletic_net_id=row.get("athlete_id")
                )
                db.upsert_athlete_enrollment(conn, athlete_id, args.season, school_id)
                result_rows.append(
                    (
                        race_id,
                        meet_id,
                        athlete_id,
                        school_id,
                        block["gender"],
                        row["grade"],
                        row["time_seconds"],
                        row["place"],
                        row.get("result_id"),
                    )
                )
            db.upsert_results_batch(conn, result_rows)
            for team_score in block.get("team_scores", []):
                team_school_id = resolve_school_id(conn, team_score["school"])
                db.upsert_team_score(conn, race_id, team_school_id, team_score["place"], team_score["score"])
        print(f"  wrote {len(block['rows'])} result(s)")
        print(f"  wrote {len(block.get('team_scores', []))} official team score(s)")

    print(f"\nDone — meet #{meet_id}.")


if __name__ == "__main__":
    main()
