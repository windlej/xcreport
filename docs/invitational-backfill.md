# Backfilling old invitationals (the 2026 season's venues, historically)

> **Current import path is saved HTML.** See `docs/manual-import-runbook.md`.
> The Google Sheets → CSV steps below are legacy; use saved HTML for new
> backfill work.

Same machinery as `docs/state-meet-backfill.md` — paste → enriched CSV →
`meets/` → push → `ratings=all` — with one extra step: **the venue has to
exist in `courses` before its results are useful**, or ratings stay masked.

## Why these matter

Big invitationals span more schools than any league dual, so a single import
gives the race-comparison method (and your sabermetrics / head-to-head work)
the widest shared-athlete net. Imported repeatedly across years, a stable
field anchors its course's correction over time instead of one meeting's
weather deciding it.

## Selection criteria (evaluate in this order)

1. **Field overlap.** Prefer meets where several tracked teams race — shared
   athletes are what calibrate a course and power cross-meet comparisons.
2. **Recurring venues you already know.** The `docs/course-priors.csv`
   starter covers the venues you reviewed for 2026. Pick historical editions
   of meets at those courses so `course_id` is a one-liner.
3. **Annual giants the same schools hit every year.** Their fields are
   semi-stable year-over-year → the best course anchors:
   Nike Portland, Bob Firman (Boise), Mountain West (Missoula), Sunfair
   (Yakima), Fort Steilacoom, John Payne / HOKA (Tacoma), Hole in the Wall
   (Bellingham), Sehome (Bellingham), Pasco Invite, Apple Ridge (Yakima),
   Woodbridge (CA), Bellevue.
4. **Local season-openers/invites at Spokane-area venues** in
   `course-priors.csv` — Plantes Ferry, Franklin Park/Rogers, Millwood
   Meadows, Mt. Spokane (Mountain Side), Shadle, Deer Park, Clarkston. These
   chain straight into 2026 calibration.

Practical order: your own `docs/2026-venues.md` is the shopping list — search
each meet's name + prior years on Athletic.net. One file per meet, named
`meets/invite-<year>-<meet-slug>.csv`.

## Course setup first

```
# dry-run, safe — prints what would happen
python importer/upsert_courses.py --file docs/course-priors.csv --season 2026 --dry-run

# for real (against Turso when TURSO_DATABASE_URL/TURSO_AUTH_TOKEN are set,
# local data/xcreport.db otherwise — the course-priors-configured env .env)
set -a; source .env 2>/dev/null; set +a
python importer/upsert_courses.py --file docs/course-priors.csv --season 2026
```

It prints every course's **database id** — put that id in each meet CSV's
`course_id` metadata cell. Add any venue not already in the CSV (same columns)
before importing meets at it.

## Import order per batch

1. Ensure the venue rows exist (the step above).
2. Paste each meet's `/results/all` page → Google Sheet → enriched columns →
   export → `meets/`. `meet_name` year-prefixed, e.g.
   `"2021 Festival at Mt. Spokane"`.
3. Commit + push (imports all CSVs in `meets/` + recomputes current-season
   ratings).
4. `gh workflow run import-meets.yml --input ratings=all` (or Actions →
   Run workflow → `ratings: all`) to rate the whole history in date order and
   rebuild the site.
5. Delete the imported CSVs (imports are idempotent; keep the folder tidy).

## Historical corrections: less guessing than you think

You do NOT need a correction for every old invitational. A course with a
`course_corrections` prior gets rated immediately (masked until medium/high
confidence). A course with no prior gets masked until shared-athlete data
derives a real correction — which the big annual fields will do. For history,
leave corrections blank when unsure: the import still lands every career page,
PR, and head-to-head datapoint; the rating fills in on its own.

## Verification

After a `ratings=all` run:

- `python importer/masked_races_report.py` (if added) or a quick query for
  `race_ratings.confidence = 'low'` vs `'high'` per season — expect low on
  soupy early/historical leagues, high once fields overlap.
- Spot-check `/athletes/<slug>` for a tracked athlete who ran both an invite
  and a league meet the same fall — both rows should show an SR if either
  race was rated.