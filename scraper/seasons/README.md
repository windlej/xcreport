# Season configs

One file per season (`<year>.json`), fed to `npm run scrape:all -- --season <year>`.
Entry format matches `../meets.example.json` — find real meet URLs with
`npm run discover:meets`, validate selectors with `scrape:meet --dry-run`
first (see `scraper/src/scrapeMeet.ts`'s header), then add entries here.

Every entry must include `"distanceMeters": 5000` (the live scraper cannot
read a distance from the per-race URL before scraping). The shared scope
filter in `data/race-filters.json` skips anything that is not 5,000 m, any
middle-school race, and club/open/community/exhibition/non-high-school
labels. Add `"includeNon5k": true`, `"includeClub": true`, or
`"includeMiddleSchool": true` to an individual entry only when you
intentionally need an out-of-scope race.

## Import order

Start with the most recently **completed** season and work backward —
that's the actual workflow this is built for, not a script that pulls all
history in one shot. Athletic.net has no bulk historical API; each season
needs its own discovery pass.

Note `<year>.json` is keyed by the calendar year the races happened in
(XC is a fall sport, entirely within one calendar year), not the
"YYYY-YYYY school year" label people use in conversation — the 2025-26
school year's XC season is `2025.json`. The current/in-progress season's
file (e.g. `2026.json` once fall 2026 meets start) will usually be empty
or sparse until meets actually happen; don't expect it to be the most
complete file.

## Reliability convention

Only WIAA **state meet** results (`"level": "state"`) are reliable enough
to trust for seasons before roughly **2015** — regional and invitational
coverage on Athletic.net gets sparse and inconsistent that far back.
Seasons older than ~2015 should only contain `state` entries. Newer
seasons can include league/invitational/district/regional entries as
normal.

## After backfilling an older season

Recompute ratings for the full history, not just that season, since a
season inserted out of chronological order can serve as a "prior year"
comparison for races you already rated:

```bash
npm run compute:ratings -- --all
```
