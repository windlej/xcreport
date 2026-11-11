# importer/ — CSV-based results import

> **Legacy path. Do not use for new imports.** The current manual workflow is
> saved Athletic.net HTML: `scraper/` `npm run parse:html`, documented in
> **`docs/manual-import-runbook.md`**. This CSV tool is retained for existing
> spreadsheets and historical backfills; its Google Sheets ID-extraction
> formulas are the known source of the 2023–2025 school-misalignment bug.

A standalone Python tool for importing one meet's results at a time from
a spreadsheet-exported CSV — no Node/TypeScript involved. Built as a
fallback/complement to `scraper/` (the Playwright-based scraper) for
whenever a results page won't cooperate with automated scraping, and as
the simplest path for an agent (human or AI) to run repeatably.

The CSV importer now reads the same scope rules as the saved-HTML/live
scraper from `data/race-filters.json`. By default it keeps only **5,000 m**
high-school races and skips middle-school and club/open/community/
exhibition labels. Use `--include-non-5k`, `--include-club`,
`--include-middle-school`, and `--distance` only for intentional
exceptions; see `docs/manual-import-runbook.md` section 0.

## Workflow

> For the full end-to-end flow (season discovery → per-meet import →
> speed ratings → verification against Turso), see
> **`docs/manual-import-runbook.md`**. This README is the tool reference;
> the runbook is the procedure.

1. Open a meet's results page on Athletic.net (ideally the `/results/all`
   view, which shows every race in the meet on one page).
2. Select and copy the visible results text.
3. Paste into Google Sheets — pasting splits it into columns automatically
   (the source is tab-delimited) and the **hyperlinks survive** on the
   athlete name, time, and school cells.
4. Add three ID-extraction columns at the far right of the sheet and pull
   the Athletic.net IDs straight out of the hyperlink formulas (see
   [Enriched CSV format](#enriched-csv-format) below).
5. Add the meet metadata at the top: a header row starting with
   `meet_name`, then a value row with the meet's name, date, and course id.
6. Copy the three formula columns → **Paste special → Values only** (CSV
   export drops formulas), then export the sheet as a CSV file.
7. Run `import_csv.py` against it (see Usage below).

Athletic.net's own race header rows (e.g. `5,000 Meters Boys Varsity`,
`"5,000 Meters 1B Boys"`, `"5,000 Meters 1B/2B Girls"`) stay in the pasted
data and are used to split a multi-race CSV into separate races
automatically — gender and heat label both come from that header text, not
from a flag you have to set per race. Verified against a real **WIAA State
Championships** export (`examples/2025-WIAA-XC.csv`): all 11
classification-prefixed races (1B→4A) parse into correct blocks.

### Why the extra columns (and the "values" step)

A spreadsheet paste preserves the hyperlinks as `HYPERLINK()` formulas, but
**CSV export only writes the display text** — the URLs (and thus the
Athletic.net IDs) are lost. Extracting the IDs in the sheet first, then
freezing the formula results as plain values, is what lets the importer do
**ID-based** dedup for athletes and schools (same as the live scraper)
instead of the old name-only matching. It also records each result's
Athletic.net result ID for a link back to the source row. Rows without IDs
still work — they fall back to name-based matching, and unknown schools are
still prompted for.

### ⚠️ Known risk: spreadsheet time auto-formatting

Spreadsheet apps sometimes "helpfully" reinterpret a cell that looks like
`15:25.85` as an actual time/duration value, which can come back out of a
CSV export looking different (an extra hours component, a decimal fraction
of a day, etc.) instead of the plain `MM:SS.ff` text. This hasn't been hit
yet on a real export, but if a run comes back with zero rows parsed, check
the raw CSV text for the time column first — the usual fix is setting that
column's format to Plain Text/Number *before* pasting.

## Enriched CSV format

After the metadata and ID columns are in place, the exported CSV looks like
this (see `examples/2025-WIAA-XC.csv` for a full real example):

```csv
meet_name,meet_date,course_id,,,,,athlete_id,result_id,school_id
2025 WIAA State XC Championships,"Sat, Nov 8, 2025",1,,,,,,,

"5,000 Meters 1B Boys",,,,,,,,,
Official Team Scores,,,,,,,,,
1,Pope John Paul II,33,,,,,,,
...
1,11,Kevin Hu,,16:38.7,,Pope John Paul II,27705688,LnFqqLmimrAB3,80483
```

**Metadata rows** (top of file):
- Header row whose first cell is `meet_name` followed by `meet_date` and
  `course_id` (then the paste's column headers, then `athlete_id`,
  `result_id`, `school_id`).
- A value row with the meet's actual data in those same columns.
  `meet_date` is any human-readable date (e.g. `"Sat, Nov 8, 2025"`); the
  importer normalizes it to ISO. `course_id` is the `courses` table row's
  id (it's `1` = Sun Willows for the WIAA state meet); leave blank to
  fall back to `--course`.
- Then a blank separator row.

**Result rows** — the original paste columns followed by the three
ID columns:
`place, grade, name, (empty), time, (empty), school, athlete_id, result_id, school_id`

**The ID-extraction formulas** (column G/H/I in a sheet where A=place,
B=grade, C=name, D=(empty), E=time, F=(empty), G=school):

```
G2: =IFERROR(REGEXEXTRACT(FORMULATEXT(C2), "/athlete/(\d+)/"), "")
H2: =IFERROR(REGEXEXTRACT(FORMULATEXT(E2), "/result/([^/]+)/"), "")
I2: =IFERROR(REGEXEXTRACT(FORMULATEXT(G2), "/team/(\d+)/"), "")
```

`FORMULATEXT()` returns the cell's full `=HYPERLINK("https://…/athlete/1234/…", "Name")`
formula, and `REGEXEXTRACT` pulls the ID out of the URL path. After the
columns fill, **select G:I → Copy → Paste special → Values only** so the
IDs survive the CSV export.

## Setup

```bash
cd importer
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

(The `libsql` package didn't have a prebuilt wheel for the very latest
Python at time of writing — if install fails with a Rust/maturin/Cargo
build error, use a slightly older Python, e.g. `python3.13 -m venv .venv`.)

## Usage

Enriched CSV (meet metadata in the header rows — the recommended path):

```bash
python import_csv.py --file "examples/2025-WIAA-XC.csv" \
  [--url "https://www.athletic.net/CrossCountry/meet/12345/results/all"] \
  [--meet "Overrides the CSV's meet_name"] [--date 2025-09-24] \
  [--course "Plantes Ferry Sports Complex"] \
  [--level state] [--season 2025] [--dry-run]
```

Meet name/date/course come from the CSV's metadata rows, so the flags are
only needed to override them. `--url` is optional but recommended — it
supplies the real Athletic.net meet ID for dedup when given; without it
the meet is matched by its name+season slug.

**Classification comes from each race's header**, not from a flag. For a
state/district meet the headers carry the division (`"5,000 Meters 4A
Boys"` → `races.classification = '4A'`), and every school in a
single-division race gets a `school_classifications` row for the season.
Combined fields (e.g. `"5,000 Meters 1B/2B Girls"`) set the race's
classification but don't guess a school-level division (schools stay
"unknown" for that season). `--classification 4A` is a fallback that only
stamps races whose header has *no* division — e.g. invitational heats like
`"Boys Varsity"` where you know the whole meet is one division.

Plain display-text CSV (no metadata rows, no ID columns) — exactly as
before:

```bash
python import_csv.py --file results.csv \
  --url "https://www.athletic.net/CrossCountry/meet/265668/results/all" \
  --meet "GSL #1 G-Prep & Mead @ CV" --date 2025-09-24 \
  --course "Plantes Ferry Sports Complex" --level league --season 2025 \
  [--classification 4A] [--dry-run]
```

Always run with `--dry-run` first and check the parsed rows before
writing anything.

### New schools

Any school not already in the database gets created automatically when the
CSV carries a `school_id` column, or prompted for interactively otherwise.
Same-named schools from different states/regions are flagged against the
canonical WA registry (`importer/statistics/wa-schools.json`, ~470 schools):
a name that matches is created as a Washington school (`is_wa_school=1`,
eligible for rankings/speed ratings), while any other name is created
**out-of-state** (`is_wa_school=0`, excluded from rankings/speed ratings) and
prompts for its 2-letter state — exactly what you want for the out-of-state
teams that travel into an open invitational. Existing schools are never
demoted automatically; a school flagged WA that doesn't match the registry
prints a warning to check with `audit_schools.py`, and an out-of-state row
that the registry now recognizes is promoted to WA. The scraper
(`scraper/src/waSchools.ts`) uses the same registry and normalization, so a
school's WA/OOS status doesn't depend on which import path saw it first. To
see the whole picture, run:

```bash
python audit_schools.py          # report only
python audit_schools.py --fix    # apply safe WA/OOS corrections from the registry
```

`scraper/teams/spokane-area.json` from the retired scraper is no longer
consulted; the registry in `importer/statistics/` is the source of truth.

### Athlete identity and ID columns

The enriched WIAA CSVs have the same problem with the `athlete_id` column
that they have with `school_id`: the values can be shifted relative to the
name column (a 2025 row for Miro Parr-Coffin carried Quenton Lanese's ID).
Athlete identity is therefore **name + grad year** (the slug), not the
Athletic.net ID. The importer uses the ID only when it agrees with the name,
and only fills an empty ID on an existing athlete. If an ID points at a
different person, it is ignored with a warning. The scraper's
`upsertAthlete`/`upsertSchool` use the same rule, so a shifted saved-HTML
capture can't silently move results to another athlete or school.

If a bad capture already landed, rebuild the affected season from the saved
snapshots:

```bash
python repair_2026_from_html.py --dry-run
python repair_2026_from_html.py
```

This replaces each race's results from `scraper/2026-meets/*.html`, matches
athletes/schools by name, and rebuilds the 2026 Athletic.net ID map from the
snapshots. It is idempotent — re-running it converges on the snapshot data.

### Turso

Set `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` (same env vars
`scraper/` uses) to write directly to the production database; otherwise
this writes to the local dev file at `../data/xcreport.db`.

## Removing a season's data

To drop one season's placeholder/seed data (and leave other seasons
alone), use `purge_data.py`:

```bash
python purge_data.py --season 2026 --dry-run        # preview what would go
python purge_data.py --season 2026 --confirm PURGE  # actually delete
```

It deletes that season's meets, races, results, ratings, rankings,
enrollments and classifications, plus blog posts attached to those meets
and any courses/athletes left unreferenced. Use this through the
`purge-data.yml` GitHub workflow to target production (the workflow's
`confirm` input must literally be `PURGE`).

## Known limitations

- **ID columns are trusted as-is** — the athlete/school IDs (and the 
  school/slug fallback) come straight from the spreadsheet. At the tail of
  each race the source's last few rows sometimes carry a *repeated* ID
  (a copied formula that didn't recalc per-row); since a runner can only
  have one result per race, those duplicate-ID rows collapse into one in
  the DB (the last one wins). Check `--dry-run` output against the page if
  a race's row count comes up short.
- Rows without athlete/school IDs still fall back to **name-only matching**
  (the old accepted gap — same as `scraper/src/parsePastedResults.ts`).
- Speed ratings are **not** computed here — run
  `npm run compute:ratings -- --season <year>` in `scraper/` afterward,
  same as after any other import.
