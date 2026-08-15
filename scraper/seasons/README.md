# Season configs

One file per season (`<year>.json`), fed to `npm run scrape:all -- --season <year>`.
Entry format matches `../meets.example.json` — find real meet URLs with
`npm run discover:meets`, validate selectors with `scrape:meet --dry-run`
first (see `scraper/src/scrapeMeet.ts`'s header), then add entries here.

## Import order

Start with the current season and work backward — that's the actual
workflow this is built for, not a script that pulls all history in one
shot. Athletic.net has no bulk historical API; each season needs its own
discovery pass.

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
