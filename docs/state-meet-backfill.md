# Backfilling past WIAA State meets (2018 → 2025)

> **Current import path is saved HTML.** See `docs/manual-import-runbook.md`.
> The Google Sheets → CSV steps below are legacy and should be converted to
> saved-HTML imports when you pick this backfill back up.

Purpose: import every classification's WIAA State XC Championships results as
background data so athlete career pages, PRs, and the reference-course speed
ratings cover a full history, not just 2025.

How it works: the state meet is the reference course (Sun Willows GC,
`course_id = 1`, correction 0 by definition), so its races rate & publish at
full confidence with no correction guessing. Historical state races give the
site a proper benchmark the same way the race-comparison method uses real
shared-athlete/history data for the 2026 season.

Data is acquired the same manual way as everything else (Athletic.net blocks
automated scraping — no API backdoor): copy the results table from each race
into a Google Sheet, let the hyperlinks carry the IDs, export as CSV, drop
into `meets/`, and let `import-meets.yml` do the rest.

## TL;DR per year

One CSV **per season** (not per race/classification). A single file can hold
all ~10 races: the import parser splits on each race's header row
(`"5,000 Meters 4A Boys"`, `"5,000 Meters 1B/2B Girls"`, ...).

1. Open a meet's `/CrossCountry/results/all` page on Athletic.net (see roster).
2. Select all → copy → paste into a Google Sheet cell A1 (tab-delimited, stays column-aligned).
3. Repeat for the other classifications of that year, pasting below.
4. Add the three ID columns and meet-metadata rows (below), export `.csv`, name it `meets/state-<year>.csv`, commit + push.
5. Run the import with a full ratings recompute.

That's 8 files (2018–2025) and ~40 min of copying total.

## Enriched-sheet format (same as the normal flow)

Top of the CSV + two special rows (see `importer/README.md`):

```
meet_name,meet_date,course_id,meet_url,,,,,athlete_id,result_id,school_id
"2018 WIAA State XC Championships",Sat, Nov 3, 2018,1,,,,,,,
```

- `meet_name` **must be year-prefixed** (`"2018 WIAA State XC Championships"`)
  so different years get distinct slugs. No `1B/2B`-style duplicates; a new
  name per year means no slug collision with the 2025 row already imported.
- `meet_date`: real meet date. Season is derived from it (`2018-11-03` → 2018).
- `course_id`: `1` = Sun Willows GC. **Verify**: if the 2025 state meet shows
  a different number, use that (it's the same row).
- `meet_url`: leave blank — each classification is a *separate* meet on
  Athletic.net, so a combined yearly file has no single URL. Re-imports dedupe
  on the year-prefixed name/season slug instead.

Result rows (columns after the paste) plus, at the far right, the ID formulas:

```
place, grade, name, (empty), time, (empty), school, athlete_id, result_id, school_id
```

ID formulas (paste over the trailing columns, then Paste special → Values only):

- `athlete_id`: `=IFERROR(REGEXEXTRACT(FORMULATEXT(<name cell>), "/athlete/(\d+)/"), "")`
- `result_id`:  `=IFERROR(REGEXEXTRACT(FORMULATEXT(<time cell>), "/result/([^/]+)/"), "")`
- `school_id`:  `=IFERROR(REGEXEXTRACT(FORMULATEXT(<school cell>), "/team/(\d+)/"), "")`

IDs are important here: state fields have two to four hundred runners and many
schools, and without `athlete_id`/`school_id` a re-import or the same runner
across two years can silently merge with a same-named stranger. (WA-only data
is genuinely OK for schools; the runner IDs still matter.)

## Meet roster

Athletic.net splits WIAA State by classification — one meet page per
classification per year: 4A, 3A, 2A, 1A, and a combined 2B/1B. Example
search: `athletic.net WIAA 4A State XC meet <year>`. Verified 2018 anchors
(2B/1B and 3A need a fetch from a live search):

| Class | 2018 meet |
|---|---|
| 4A | `athletic.net/CrossCountry/meet/147100` |
| 2A | `athletic.net/CrossCountry/meet/147102` |
| 1A | `athletic.net/CrossCountry/meet/147103` |
| 3A | (2018 = `147101` on the same block — verify) |
| 2B/1B | (verify) |

Each year the classified meets sit in one contiguous Athletic.net ID range, so
once you find one year's, the siblings are `meet/<neighbor IDs>`.

Season quirks:
- **2020 (COVID)**: the fall 2020 season was pushed to spring 2021 — Athletic.net
  carries it as a May 2021 meet. Import it with that real date if you want it
  (season derives as 2021). The `2B/1B` boys/girls and other fields for that
  "season" may be split differently than other years — eyeball the page.
- Race headers from older seasons occasionally lack a gender token right after
  the distance (e.g. an all-boys file frank as `"5,000 Meters 2A"`). The parser
  still needs *some* Boys/Girls token; if a header is ambiguous, split that race
  into its own file and pass `--gender`.
- Grades: imported as-is; `grad_year` is derived from `season + 12 − grade`.

## Running it

1. Push the CSVs — the push-triggered run imports them and recomputes
   **current-season** ratings (idempotent; it also imports *all* files currently
   in `meets/`, so a pushed-for-2026 league CSV is fine to have in there too).
2. Then recompute everything so history is fully rated:
   `gh workflow run import-meets.yml --input ratings=all`
   (or Actions → Run workflow → `ratings` = `all`). This rebuilds years in
   date order (~a couple minutes), then re-triggers the Cloudflare rebuild.

   > `--all` is deterministic, so re-running it is harmless/optional. Only the
   > last `ratings=all` state matters.

3. Verify after it finishes:
   - `meets/*.csv` files you’ve imported can be deleted (imports are
     idempotent, but each file is one meet — delete to avoid a double-import
     smell).
   - Spot-check a career page: e.g. `/athletes/<slug>` for a known 2018 champ
     shows their state race with an `SR`.
   - `/speed-ratings` should now include state races from past years (reference
     course = published).