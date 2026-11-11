# Manual Import Runbook

> **Current method: saved Athletic.net HTML (`parse:html`).**
>
> Use this for every manual meet import. The old plain-text paste and Google
> Sheets → CSV paths are **legacy fallbacks**. Do not use them for new imports
> unless the saved-HTML path fails. The Google Sheets `FORMULATEXT`/`REGEXEXTRACT`
> ID columns caused per-row ID misalignment and wrote results to the wrong
> schools; the saved-HTML path reads IDs directly from the page's hyperlinks and
> avoids that failure mode entirely.
>
> **Do this every meet.** No meet is complete for the site until results are
> imported **and** ratings are recomputed.

This runbook covers two pieces that don't need a live scraper run:

- **Discovery:** `discover:season-meets` builds the season's meet list from
  every tracked school's Athletic.net schedule.
- **Import:** one meet at a time from a saved `/results/all` page, or a whole
  season at once from `scraper/2026-meets/manifest.json`.

---

## 0. Scope filters (every import path)

The saved-HTML importer (`parse:html`), the pasted-text fallback
(`parse:pasted`), the CSV importer (`importer/import_csv.py`), and the live
scraper all read the same rules from **`data/race-filters.json`**. Defaults:

- **Only 5,000 m races.** `5,000 Meters` and `3.1 Miles` both normalize to
  5000. `3 Miles` (4,828 m), 3,200 m, 2.5 mi, and other distances are
  skipped. If a race has no distance header, pass `--distance 5000`, or the
  race is skipped as “unknown distance.”
- **No middle-school races.** Labels matching `Middle School`,
  `Junior High`, `Jr. High`, `MS`, `6th–8th`, or `8th Grade` are skipped.
- **No club/open/community/exhibition/non-high-school races.** Labels
  matching `Open`, `Community`, `Alumni`, `Coaches`, `Masters`, `Club`,
  `Unattached`, `Exhibition`, `Unified`, `Relay`, `Time Trial`,
  `Intrasquad`, `Jamboree`, `Elementary`, `Youth`, `College`, `NCAA`,
  `Adaptive`, `Wheelchair`, `Coed`, etc. are skipped.
- **No row-level grade filter.** If an 8th grader runs for a high-school
  team in a high-school race, that result is kept. The race label is the
  gate, not the athlete's grade.

Overrides, only when you intentionally need an out-of-scope race:

| Flag | Effect |
| --- | --- |
| `--include-non-5k` | Keep 3-mile/other/unknown distances |
| `--include-club` | Keep club/open/community/exhibition/college labels |
| `--include-middle-school` | Keep middle-school races (and their short distances) |
| `--distance 5000` | Supply a distance for a file/race with no distance header |

Manifest entries can set the same overrides for one meet only:
`"includeNon5k": true`, `"includeClub": true`, or
`"includeMiddleSchool": true`. Big Cross and Bellevue use
`"includeClub": true` because their legitimate high-school 5K divisions are
labeled “High School Open”, “Open - All Grades”, and “Open - Junior /
Senior”. Their non-5K JV/middle-school/Open races are still skipped.

> **3-mile caveat:** after capture, both **NE2B League Championship** and
> **NEA 1A District Championship** have 5K Varsity/JV races, so the original
> 3-mile warning in `docs/2026-venues.md` does not apply to their 2026
> results. If a future edition is 3-mile, it will import zero races unless
> you use `--include-non-5k`.

---

## 1. Discover the season's meets (coverage record)

Optional, but this is how you know which meets are on the schedule and who
attended each one.

```bash
cd scraper
npm run discover:season-meets -- --file teams/spokane-area.json --season 2026
```

It pulls each tracked school's Athletic.net calendar through the open iCal feed,
unions events by meet URL, and reports the deduped set: date, name, tracked-team
count, and per-meet team list. Duplicate schedule entries collapse to one row.

Pass `--csv <path>` to write the list as
`date,meet_name,meet_url,type,teams` (e.g.
`importer/examples/spokane-2026-meets.csv`). This tool is discovery only. It
does not write to the database.

---

## 2. Import one meet (saved HTML, the only current method)

### 2.1 Capture the Athletic.net results

> **The current Athletic.net site no longer renders a complete
> `/results/all` page.** Visiting it redirects to `/info`, and saving it
> produces the Angular/Cloudflare shell with **zero result rows**. Use the
> capture tool instead of manually saving that URL.

The capture tool launches the same headed Chrome profile the scraper uses,
reads Athletic.net's own results API, and writes a compact offline HTML
snapshot that `parse:html` can read:

```bash
cd scraper
npm run capture:manifest -- --manifest 2026-meets/manifest.json
```

Or capture one meet:

```bash
npm run capture:meet -- \
  --url "https://www.athletic.net/CrossCountry/meet/272274" \
  --file "2026-meets/Fort Steilacoom Invitational 2026 - Results - Cross Country Meet.html"
```

- Batch mode skips a file that already has rendered result rows. Pass
  `--force` to overwrite it.
- `--delay-ms` paces the API calls (default 1000; `0` is fastest).
- The generated file includes every division (varsity, JV, middle school,
  club, open, etc.); the normal import scope filters in section 0 decide what
  actually gets written to the database.

The old manual Save As method still works if you save an **individual race
page** (`/meet/<id>/results/<raceId>`), not `/results/all`. Only the
**`.html` file** is needed; the companion `_files/` folder is page assets.

Validate before committing:

```bash
cd scraper
npm run check:html -- --file "2026-meets/Meet Name 2026 - Results - Cross Country Meet.html"
```

`check:html` prints the file size, rendered result-row count, and race-header
count, and fails if the file is not importable. With no `--file` it checks
every entry in `2026-meets/manifest.json`.

### 2.2 Run it locally

Dry-run first, then drop `--dry-run` for the real write:

```bash
cd scraper
set -a; source ../.env; set +a

# confirm the target before writing
echo "${TURSO_DATABASE_URL:-LOCAL FILE ONLY}"

npm run parse:html -- \
  --file "2026-meets/Okanogan Invite 2026 - Results - Cross Country Meet.html" \
  --url "https://www.athletic.net/CrossCountry/meet/277823/results/all" \
  --meet "Okanogan Invite" --date 2026-09-15 \
  --course "Okanogan Valley Golf Course" --level invitational \
  --season 2026 --dry-run
```

Arguments:

- `--url` is required. It supplies the Athletic.net meet ID for dedup. Races
  dedupe by `(meet, gender, heat label)` because a `/results/all` URL has no
  per-race ID.
- `--course` is the course name. It reuses an existing `courses` row or creates
  one.
- Classification is read from each race header when present
  (`"5,000 Meters 4A Boys"` → `4A`, `"5,000 Meters 1B/2B Girls"` → `1B/2B`).
  Use `--classification 4A` only as a fallback for races whose header has no
  division (e.g. invitational heats). Combined `1B/2B` is kept on the race
  but not written to `school_classifications`, since it can't identify which
  school is 1B vs 2B.
- If the dry-run finds **no race blocks** and the file has no Athletic.net
  race-header lines, pass `--gender M|F` (and optionally `--heat-label`) to
  treat the whole file as one race. Add `--distance 5000` unless the race is
  intentionally not 5K.
- `--include-non-5k`, `--include-club`, and `--include-middle-school` are
  escape hatches for the scope filters in section 0. Leave them off for
  normal imports.

### 2.3 Run it in GitHub Actions (production)

**Preferred: batch import from the manifest.** Commit the `.html` files and
`scraper/2026-meets/manifest.json` first (do **not** commit the `_files/`
folders), push, then:

```bash
# validate + import every manifest entry, recompute ratings once
gh workflow run import-html-batch.yml

# parse/filter only, write nothing
gh workflow run import-html-batch.yml -f dry_run=true

# one-off override for a meet that is intentionally not 5K
gh workflow run import-html-batch.yml -f include_non_5k=true
```

The workflow runs `check:html` first, then imports every manifest entry and
recomputes ratings once. `check:html` is a hard gate: if any manifest entry
is still a pre-render shell (zero result rows), the batch stops before
writing anything. Re-save the invalid files, or use `import-html.yml` for
one valid file. The workflow uses the repo's `TURSO_DATABASE_URL` /
`TURSO_AUTH_TOKEN` secrets and triggers the Cloudflare rebuild.

**Single file:** `import-html.yml` still exists for a one-meet run:

```bash
gh workflow run import-html.yml \
  -f file="2026-meets/Okanogan Invite 2026 - Results - Cross Country Meet.html" \
  -f url="https://www.athletic.net/CrossCountry/meet/277823/results/all" \
  -f meet="Okanogan Invite" \
  -f date="2026-09-15" \
  -f course="Okanogan Valley Golf Course" \
  -f level="invitational" \
  -f season="2026" \
  -f ratings="current-season"
```

`file` is relative to `scraper/`. The single-file workflow also recomputes
ratings and triggers the Cloudflare rebuild.

### 2.4 What to check in the dry-run

- Correct number of races, genders, and heat labels.
- Sensible row counts per race (compare against the page).
- `All N rows carried Athletic.net athlete IDs — ID-based dedup will be used.`
- The dry-run prints a **“Skipped N race(s) / M row(s) as out of scope”**
  table. Confirm the skips are expected: non-5K, middle-school, and
  club/open/exhibition races. If a meet is entirely 3-mile, it will show
  zero eligible races — that is the strict default, not a parser failure.
- Two manifest entries intentionally set `"includeClub": true`:
  - **Big Cross** — its main high-school races are labeled
    “5,000 Meters High School Open”. The 2-mile JV/middle-school races are
    still skipped.
  - **Bellevue** — “GIRLS Open - All Grades” and
    “BOYS Open - Junior / Senior” are legitimate high-school 5K divisions.
    The 4,200 m Frosh/Soph Open race is still skipped as non-5K.

  The Mook’s “5k Open Race 8:30 AM” and the explicit Community/Open races
  at Fort Steilacoom and HOKA remain excluded.
- The real run prints `[db] target: Turso (remote)` before writing. If it says
  `LOCAL FILE ONLY`, stop and source `.env`.

### 2.5 Idempotency and new schools

- Re-running the same `.html` is safe: meet/race/result rows are reused via
  the unique constraints instead of duplicated.
- New schools are created automatically from the saved page's
  `/team/<id>/cross-country` link, so there is no interactive team-ID prompt.
- New athletes are matched by Athletic.net athlete ID first, then by
  name + grad-year slug.

### 2.6 Batch import from the manifest

`scraper/2026-meets/manifest.json` is a JSON array. One object per saved
page:

```json
{
  "file": "2026-meets/Okanogan Invite 2026 - Results - Cross Country Meet.html",
  "url": "https://www.athletic.net/CrossCountry/meet/277823/results/all",
  "meet": "Okanogan Invite",
  "date": "2026-09-15",
  "course": "Okanogan Valley Golf Course",
  "level": "invitational",
  "season": 2026
}
```

- `file` is relative to `scraper/`.
- `url` supplies the Athletic.net meet ID for dedup.
- `course` should match an existing `courses.name` when possible (see
  `docs/course-priors.csv`); a new course is created otherwise.
- `level` is one of `league`, `invitational`, `district`, `regional`,
  `state`, `other`.
- `season` defaults to the year in `date`.

Run it locally:

```bash
cd scraper
npm run capture:manifest -- --manifest 2026-meets/manifest.json
npm run check:html -- --manifest 2026-meets/manifest.json
npm run import:manifest -- --manifest 2026-meets/manifest.json --dry-run
npm run import:manifest -- --manifest 2026-meets/manifest.json
```

`capture:meet` skips files that already have result rows, so re-running it
is cheap. Add `--force` to re-capture everything, and
`--include-non-5k`, `--include-club`, or `--include-middle-school` to the
import command for an intentional exception.

Resume a partial or hung batch run without re-importing earlier meets:

```bash
npm run import:manifest -- --start 12 --limit 4
npm run import:manifest -- --only "District 6"
```

The GitHub Actions workflow supports the same controls:

```bash
gh workflow run import-html-batch.yml -f start=12 -f limit=4
gh workflow run import-html-batch.yml -f only="District 6"
```

The batch job has a 120-minute timeout and a concurrency group, so a hung
database call fails the run instead of occupying the six-hour job limit,
and two imports cannot write to Turso at the same time.

The batch script continues past a failed file, prints a per-file and final
summary, and exits non-zero if any file was missing, unreadable, or had no
race data at all. A meet whose races are all filtered out (for example, an
all-3-mile meet) is reported as **skipped**, not failed.

Current 2026 manifest check: `check:html` passes all **22 files**, and the
batch dry-run reports **171 races / 25,268 rows**, with **0 failed** and
**0 meets with no eligible races**.

---

## 3. Compute speed ratings (after every meet)

Local:

```bash
cd scraper
npm run compute:ratings -- --season 2026
```

GitHub Actions:

```bash
gh workflow run compute-ratings.yml -f scope=current-season -f season=2026
```

Use `scope=all` after a historical backfill or after changing rating logic.

Notes:

- The importer never computes ratings itself.
- Early-season JV races are downweighted/masked; that is intentional.
- A race on a course with no `course_corrections` row stays masked until the
  course is calibrated (or you add a manual prior).

---

## 4. Verify (against Turso)

```bash
cd /Users/jeremiahwindle/Documents/web/xcreport/xcreport
set -a; source .env; set +a
importer/.venv/bin/python - <<'PY'
import os, libsql
conn = libsql.connect(database=os.environ["TURSO_DATABASE_URL"],
                      auth_token=os.environ["TURSO_AUTH_TOKEN"])
for table in ["meets", "races", "results", "athletes", "schools"]:
    print(table, conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0])
PY
```

Then re-run the same import and confirm the meet/race/result IDs don't change
(no duplication).

---

## Legacy methods (do not use for new imports)

These remain in the repo for old prepared files and historical backfills, but
they are not the current workflow:

- **`parse:pasted`** (`scraper/src/parsePastedResults.ts`): plain-text paste.
  It has no hyperlinks, so athletes fall back to name-only matching.
- **`importer/import_csv.py`**: Google Sheets → CSV. The ID-extraction
  formulas are the known source of the 2023–2025 school-misalignment bug.
  See `importer/README.md` if you must work with an existing CSV.
- Historical backfill docs (`docs/state-meet-backfill.md`,
  `docs/invitational-backfill.md`) still describe the CSV flow; convert those
  imports to saved HTML when you pick them back up.

---

## Targets in one place

| Env var | Effect when set |
| --- | --- |
| `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` | Writes to hosted Turso |
| (unset) | Writes to local `data/xcreport.db` for dev |

Both the importer and the rating pipeline read the same env vars, so the target
is consistent across import and ratings.
