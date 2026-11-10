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
- **Import:** one meet at a time from a saved `/results/all` page.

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

### 2.1 Save the Athletic.net page

1. Open the meet's **`/results/all`** page in your normal browser (not the
   scraper's Chrome).
2. Wait until every race and result row has fully rendered.
3. **File → Save As → "Webpage, Complete"** (e.g. `meet.html`).

Only the **`.html` file** is needed. The companion `_files/` folder is page
assets (JS/CSS/images) and can be ignored by the importer.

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
- Add `--classification 4A` only as a fallback for races whose header has no
  division (e.g. invitational heats).
- If the dry-run finds **no race blocks** and the file has no Athletic.net
  race-header lines, pass `--gender M|F` (and optionally `--heat-label`) to
  treat the whole file as one race.

### 2.3 Run it in GitHub Actions (production)

Commit the `.html` file first (do **not** commit the `_files/` folder), push,
then:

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

`file` is relative to `scraper/`. The workflow uses the repo's
`TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` secrets, recomputes ratings, and
triggers the Cloudflare rebuild.

### 2.4 What to check in the dry-run

- Correct number of races, genders, and heat labels.
- Sensible row counts per race (compare against the page).
- `All N rows carried Athletic.net athlete IDs — ID-based dedup will be used.`
- Middle-school races are **skipped by default**. The default matches
  `Middle School`, `Junior High`, `Jr. High`, and `MS` race headers. Pass
  `--include-middle-school` only if you intentionally want them.
- The real run prints `[db] target: Turso (remote)` before writing. If it says
  `LOCAL FILE ONLY`, stop and source `.env`.

### 2.5 Idempotency and new schools

- Re-running the same `.html` is safe: meet/race/result rows are reused via
  the unique constraints instead of duplicated.
- New schools are created automatically from the saved page's
  `/team/<id>/cross-country` link, so there is no interactive team-ID prompt.
- New athletes are matched by Athletic.net athlete ID first, then by
  name + grad-year slug.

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
