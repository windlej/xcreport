# Per-meet result CSVs for auto-import

Drop one results CSV per meet in this folder and push — the
`import-meets.yml` workflow imports every `.csv` here into the Turso
production database automatically (triggered on any push that touches this
folder, and re-runnable by hand via Actions → "Import meet result CSVs").

Delete the CSV when its results have been imported; the workflow re-run of
the same file is harmless (upserts are idempotent), but each line in the
list is one meet and keeping them serverless risks a meet being imported
twice.

Each CSV uses the enriched spreadsheet-export format — two metadata rows at
the top, then one row per result, with the optional ID columns from the
sheet's Athletic.net hyperlink formulas:

```
meet_name,meet_date,course_id,meet_url,,,,,athlete_id,result_id,school_id
"GSL #1 G-Prep & Mead @ CV",2025-09-24,,https://www.athletic.net/CrossCountry/meet/281904,,, , , , , ,

"5,000 Meters Boys Varsity"
1,12,Jake Reinholt,,16:10.20,,Central Valley,278899,abcXYZ123,471
2,11,Owen Marsh,,16:14.50,,Mead,278800,defKLM456,517
```

- `meet_name` and `meet_date` are the only required metadata cells;
  `meet_url` (column 4) is optional but recommended — it seeds the
  Athletic.net meet ID so re-imports and future scrapes dedupe on the real
  meet.
- Race header rows like `"5,000 Meters Boys Varsity"` split the file into
  one race per block and carry gender/heat/classification/distance.
- The importer applies the shared scope rules in `data/race-filters.json`:
  only **5,000 m** high-school races are kept by default. 3-mile/other
  distances, middle-school races, and club/open/community/exhibition
  labels are skipped. See `docs/manual-import-runbook.md` section 0 for the
  overrides (`--include-non-5k`, `--include-club`,
  `--include-middle-school`, `--distance`).
- `athlete_id`/`result_id`/`school_id` are optional, from the enriched
  sheet; rows without them fall back to name-based dedup.
- A school that isn't in the database yet and has no `school_id` cell is
  created without a team ID in CI (there's no terminal to answer the
  prompt) — fix that by adding the `school_id` column value.

See `importer/README.md` for the Google Sheets workflow that produces these
files, and `docs/manual-import-runbook.md` for how a meet fits into the
pipeline overall.