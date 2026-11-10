# Manual Import Runbook

The end-to-end, repeatable workflow for getting a meet's results into
XCReport **by hand** — the path of least resistance when an Athletic.net
results page won't cooperate with `scraper/`'s automated scraping. It pairs
the two pieces of the pipeline that don't need a live scraper run:

- **Discovery** — `scraper/`'s `discover:season-meets` builds the season's
  meet list from every tracked school's Athletic.net schedule
  (the "which meets happened" / "duplicates on schedules" record).
- **Import** — one meet at a time, via either of two paste pipelines:
  1. **`scraper/`'s `parse:pasted`** (plain-text, *recommended*) —
     `npm run parse:pasted -- --file results.txt ...`
  2. **`importer/import_csv.py`** (spreadsheet-exported CSV) — a fallback
     for when the data is already in spreadsheet form.

  Which one to use is decided in §2 by *how* you copied the results.

Per-meet speed ratings are computed afterward with `compute:ratings`.

> **Do this every meet.** No meet is complete for the site until results
> are imported **and** ratings are computed. Neither step happens
> automatically.

---

## 1. Discover the season's meets (coverage record)

```bash
cd scraper
npm run discover:season-meets -- --file teams/spokane-area.json --season 2026
```

This pulls each of the 36 tracked Spokane-area schools' Athletic.net team
calendar through its **open iCal feed**
(`…/Print/ical.ashx?SchoolID={id}&S={season}`), unions the events by meet
URL, and reports the deduped set — each meet's date, name, the count of
tracked teams on the schedule, and the per-meet team list. **That output
is the coverage record**: school attendance isn't stored anywhere in the
schema (it's implied by results), so this is how you know which meets are
on the schedule and which teams attended each one.
Duplicate/overlapping schedule entries (the same league meet listed by a
dozen schools) collapse to one row here.

Pass `--csv <path>` to also write the list as
`date,meet_name,meet_url,type,teams` (e.g. the checked-in
`importer/examples/spokane-2026-meets.csv`). `type` is left blank until
results land — it's filled in as 5k/3mi when a meet is imported.

Prerequisites & caveats:

- No browser and no Cloudflare dance: the iCal feed returns 200 to plain
  HTTP (try `curl "…/ical.ashx?SchoolID=621&S=2026"`), so this runs fine
  in CI too and takes ~1s per school with a polite 1s delay between
  requests.
- Calendars also carry non-race events (time trials, banquets, "Time
  TBD" notes); events without a real `/CrossCountry/meet/{id}` URL are
  dropped, and summary lines containing `CANCELED:` are skipped.
- This tool is **discovery only** — it does not write to the database.

Pick the real, verified meet URLs from its output to use as import
fixtures in the next step.

---

## 2. Import one meet (per meet)

> **How you copy matters.** On Athletic.net the athletes and results are
> rendered as **hyperlinks**. If you paste hyperlinked rows into a
> *spreadsheet*, the URL often leaks through as an extra column, which the
> CSV parser isn't built to disentangle. Two clean options, ordered by how
> robust they are against the hyperlinked source:

| # | Copy into | Tool | Best for |
|---|-----------|------|----------|
| **A** | a **plain text file** (`results.txt`) | `scraper/` `parse:pasted` | **Most cases — preferred.** Copying hyperlinked rows into plain text keeps the *display text* (name, time, school) and drops the URLs, so the tab-separated rows are clean. |
| **B** | a **spreadsheet → CSV** | `importer/import_csv.py` | When the data already lives in a spreadsheet, or you need to edit it before importing. |

### Path A — plain-text paste (`parse:pasted`, preferred)

1. Open the meet's `results/all` page on Athletic.net (shows every race in
   the meet on one page).
2. Select and copy the visible results.
3. Paste into a plain text file (e.g. `results.txt`). The display text and
   the tab-separated layout come through cleanly — hyperlink URLs do **not**
   survive a plain-text paste, which is exactly what you want.

   The Athletic.net race header lines (e.g. `5,000 Meters Boys Varsity`,
   `3 Miles Girls Junior Varsity`) stay in the paste and split it into
   per-race blocks automatically — gender and heat label come from each
   header, so you don't set them per race.

4. Dry-run first, then run for real:

```bash
cd scraper
npm run parse:pasted -- \
  --file results.txt \
  --url "https://www.athletic.net/CrossCountry/meet/999999/results/all" \
  --meet "Central Valley Invitational" --date 2026-08-09 \
  --course "Plantes Ferry Sports Complex" --level invitational \
  --season 2026 --dry-run        # drop --dry-run for the real run
```

`--url` is still required (it supplies the meet ID used for dedup; races
dedupe by `(meet, gender, heat label)` since a `/results/all` URL has no
per-race ID). Add `--classification 4A` for classification-scored races.

If the dry-run finds **no race blocks** and the file has no Athletic.net
race-header lines (e.g. you pasted just one race's rows), pass
`--gender M|F` (and optionally `--heat-label`) to treat the whole file as
one race.

### Path B — Google Sheets → CSV (`importer/import_csv.py`) — enriched IDs

Use this when the data is already in a spreadsheet, or you want the
Athletic.net **IDs** (athlete/school/result) captured so the import dedups
by ID instead of by name.

1. Open the meet's `results/all` page on Athletic.net.
2. Select and copy the visible results.
3. Paste into **Google Sheets** — pasting splits it into columns and the
   **hyperlinks survive** on the athlete name, time, and school cells.
4. **⚠️ Before pasting, set the time column's cell format to Plain Text /
   Number.** Sheets "helpfully" reinterprets a cell like `15:25.85` as an
   actual time/duration value, which can come back out of a CSV export
   mangled instead of the plain `MM:SS.ff` text the importer needs.
5. Add three ID-extraction columns at the far right of the sheet
   (A=place, B=grade, C=name, D=empty, E=time, F=empty, G=school):

   ```
   H2: =IFERROR(REGEXEXTRACT(FORMULATEXT(C2), "/athlete/(\d+)/"), "")
   I2: =IFERROR(REGEXEXTRACT(FORMULATEXT(E2), "/result/([^/]+)/"), "")
   J2: =IFERROR(REGEXEXTRACT(FORMULATEXT(G2), "/team/(\d+)/"), "")
   ```

   `FORMULATEXT()` surfaces the cell's `=HYPERLINK("https://…/athlete/1234/…",…)`
   formula (the URL only lives there, not in the visible text), and
   `REGEXEXTRACT` pulls the ID out of the URL path.
6. Add the meet metadata at the top: a header row starting with
   `meet_name` (followed by `meet_date`, `course_id`, then the paste's own
   column headers), a value row with the meet's name / date / course id,
   and a blank row. Example:

   ```
   meet_name,meet_date,course_id,,,,,athlete_id,result_id,school_id
   2025 WIAA State XC Championships,"Sat, Nov 8, 2025",1,,,,,,,
   ```

7. **Select the three formula columns → Copy → Paste special → Values
   only** (CSV export drops formulas; the values must be frozen first).
8. Export the sheet as a **CSV**.

```bash
cd importer
source .venv/bin/activate        # or use .venv/bin/python directly

python import_csv.py \
  --file examples/2025-WIAA-XC.csv \
  [--url "https://www.athletic.net/CrossCountry/meet/999999/results/all"] \
  --level state \
  --dry-run
```

The meet name/date/course come from the CSV's metadata rows; `--url` is
optional and just seeds the meet's Athletic.net meet ID for dedup. **No
`--classification` flag needed on a multi-division meet** — each race's
division is read from its own header (`1B Boys` → 1B, `4A Girls` → 4A), and
combined fields (`1B/2B Girls`) set the race classification without guessing
a school-level division. `--classification` only serves as a fallback for
invitational heats whose header has no division. A full
real **WIAA State Championships** export in this format is at
`importer/examples/2025-WIAA-XC.csv` (11 classification-prefixed races —
the parser was verified against it).

If the dry-run shows **zero race blocks**, the spreadsheet almost certainly
reformatted the time column (step 4) — check the raw CSV's text for the
time column before debugging anything else. A reusable plain (no-ID) example
CSV is at `importer/examples/central-valley-invitational-2026.csv`.

What the parser handles:

- **Race header formats**: both plain (`5,000 Meters Boys Varsity`) and
  **classification-prefixed** (`"5,000 Meters 1B Boys"`,
  `"5,000 Meters 1B/2B Girls"`) headers split into per-race blocks.
  `heat_label` keeps the classification prefix for state/district races.
- **No-gender headers** (e.g. `2.1 Miles Unified Exhibition - Coed`) are
  **skipped with a warning** — a race needs an M/F gender to be stored.
- **ID columns** (`athlete_id`, `result_id`, `school_id`) enable ID-based
  dedup for athletes/schools and store the Athletic.net result ID per row.
  Rows with a missing/empty ID fall back to name-only matching.

### Path C — saved Athletic.net HTML (`parse:html`, recommended when you want IDs without Google Sheets)

Use this when you want the Athletic.net athlete/school/result IDs (ID-based dedup,
same as the live scraper) but don't want to fight Google Sheets' formula
extraction, time auto-reformatting, or per-row ID misalignment.

1. Open the meet's `results/all` page in your normal browser and wait for it to
   fully render.
2. Save the page: **File → Save As → "Webpage, Complete"** (e.g. `meet.html`).
   The saved file keeps every result row's hyperlink, so the IDs survive intact.
   Only the `.html` file is needed — the companion `_files/` folder is just
   page assets and can be ignored by the importer.
3. Dry-run first, then run for real:

```bash
cd scraper
npm run parse:html -- \
  --file meet.html \
  --url "https://www.athletic.net/CrossCountry/meet/999999/results/all" \
  --meet "Central Valley Invitational" --date 2026-08-09 \
  --course "Plantes Ferry Sports Complex" --level invitational \
  --season 2026 --dry-run        # drop --dry-run for the real run
```

`--url` supplies the meet ID used for dedup; races dedupe by
`(meet, gender, heat label)` since a `/results/all` URL has no per-race ID.
Add `--classification 4A` for classification-scored races. If the dry-run finds
**no race blocks** and the file has no Athletic.net race-header lines, pass
`--gender M|F` (and optionally `--heat-label`) to treat the whole file as one
race.

**Middle-school races are skipped by default** (`"1.5 Miles Middle School"`,
`"Junior High"`, etc.) — pass `--include-middle-school` if you ever need them.
The same default applies to `parse:pasted` and `importer/import_csv.py`.

What this avoids vs. Path B:
- No spreadsheet paste, no `FORMULATEXT`/`REGEXEXTRACT` formulas, no
  "Paste special → Values only" step.
- Times stay as plain `MM:SS.ff` text in the saved HTML — no spreadsheet
  duration reformatting.
- IDs come straight from the saved DOM's `href` attributes, so there is no
  per-row drag/alignment failure mode.

### Either path — shared notes

- `--dry-run` prints the parsed race blocks and writes **nothing**. Always
  run it first and eyeball it — correct gender, correct heat labels,
  sensible time/place/school parsing — before the real run.
- **Confirm the target**: with `TURSO_DATABASE_URL`/`TURSO_AUTH_TOKEN`
  unset, both tools write to the local dev file `data/xcreport.db`; set
  them and they write straight to the hosted Turso primary. Always confirm
  which target you're on before a real write.
- **New schools**: 
  - The 36 tracked Spokane-area schools (`scraper/teams/spokane-area.json`,
    pre-seeded via `npm run seed:teams`) are matched by slug and used
    silently.
  - An **unrecognized school** is created automatically with the Athletic.net
    ID from the CSV's `school_id` column (Path B enriched) — no prompt.
  - Without a `school_id` column it instead **prompts interactively** for
    the team ID (from its `/team/<ID>/cross-country/...` URL — disambiguates
    same-named schools in other regions). **Enter** skips it and creates the
    school without a network ID. A school created this way gets a
    classification row only if you passed `--classification` for this meet.
- Both imports are **idempotent**: re-running the same file reuses the
  existing meet/race/result rows via the unique constraints instead of
  duplicating — safe to re-run if something was edited.

### Compute speed ratings (after every meet)

```bash
cd scraper
npm run compute:ratings -- --season 2026
```

Runs the speed-rating pipeline in chronological order against the same DB
target (Turso env vars, or local). Run it after **every** imported meet —
neither importer computes ratings itself.

---

## 3. Verify (against Turso)

Sentinel/read-only checks before trusting a write:

```bash
# after a real import, confirm the rows landed (meet/race/result counts)
node -e '
const { createClient } = require("@libsql/client");
const db = createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN });
;(async () => {
  for (const t of ["meets","races","results","athletes","schools"])
    console.log(t, (await db.execute(`SELECT COUNT(*) c FROM ${t}`)).rows[0].c);
})();
'
```

Then re-run the *same* CSV import and confirm the meet/race/result row IDs
don't change (no duplication) — the idempotent-dedup proof.

---

## Known limitations (accepted, documented)

- **Athletes are matched by name only on the plain-paste/`parse:pasted`
  path** — a plain copy-paste has no per-athlete ID the way a live DOM
  scrape does. The enriched Google Sheets CSV (Path B) captures the IDs, but
  rows with empty ID columns still fall back to name-only matching live in
  `importer/parse_csv.py`. Same-named athletes at different schools can
  merge when IDs are absent.
- **Repeated ID cells at a race's tail**: the sheet's per-row ID formulas
  sometimes don't recalc (or get copy-pasted) so the last few rows of a
  race carry one repeated athlete ID. Because a runner can only have one
  result per race, those rows collapse into one row in the DB (last wins) —
  verify row counts in `--dry-run`. See `importer/README.md`.
- **No speed ratings are computed by the importer** — always run
  `compute:ratings` afterward (step 2d).
- **New schools have no season classification** unless you passed
  `--classification` for a meet they raced in — treated as "unknown" for
  that season, not 0 (see `data/schema.sql`).
- A `5,000 Meters`-style header relies on the CSV exporter **quoting** the
  comma-bearing header field (Excel/Numbers/Sheets do). A naive exporter
  that splits on the comma can drop that race silently — see the
  spreadsheet-formatting warning.

---

## Targets in one place

| Env var            | Effect when set                                  |
| ------------------ | ------------------------------------------------ |
| `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` | `importer/` and `scraper/` both write to hosted Turso |
| (unset)            | Both write to local `data/xcreport.db` for dev   |

Both tools read the same two env vars, so the target is consistent across
import and ratings.
