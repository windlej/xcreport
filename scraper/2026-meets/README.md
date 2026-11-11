# 2026 saved meet pages

One saved Athletic.net **`/results/all`** page per meet, plus
`manifest.json` for the batch importer. The full procedure is in
[`docs/manual-import-runbook.md`](../../docs/manual-import-runbook.md).

## Capturing a page

The live site no longer renders a complete `/results/all` page; saving that
URL gives you a shell with zero result rows. Use the capture tool instead:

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

It launches the scraper's headed Chrome profile, reads Athletic.net's own
results API, and writes a compact offline HTML snapshot. Batch mode skips
files that already have rendered rows; `--force` overwrites them.

The old manual method still works for an individual race page
(`/meet/<id>/results/<raceId>`): wait for results, then
**File → Save As → "Webpage, Complete"**. Commit only the `.html` file;
the companion `_files/` folder is not needed.

A capture taken before the results render is only the Cloudflare/Angular
shell: it has the meet title but zero `td.athlete-name` rows. Validate
before committing:

```bash
cd scraper
npm run check:html -- --file "2026-meets/Meet Name 2026 - Results - Cross Country Meet.html"
```

## Manifest

`manifest.json` is a JSON array consumed by `npm run import:manifest` and
`.github/workflows/import-html-batch.yml`. Each entry looks like:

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
- `course` should match an existing `courses.name` where possible.
- `level` is `league`, `invitational`, `district`, `regional`, `state`, or
  `other`.
- Optional per-meet scope overrides: `"includeNon5k": true`,
  `"includeClub": true`, `"includeMiddleSchool": true`. Big Cross uses
  `includeClub` because its main high-school races are labeled
  “5,000 Meters High School Open”; Bellevue uses it for
  “GIRLS Open - All Grades” and “BOYS Open - Junior / Senior”.

## Scope filters

Every import keeps only **5,000 m** high-school races by default and skips
middle-school and club/open/community/exhibition labels. The rules live in
[`data/race-filters.json`](../../data/race-filters.json). Use
`--include-non-5k`, `--include-club`, or `--include-middle-school` only for
an intentional exception. See section 0 of the runbook for details,
including the 3-mile caveat for NE2B/NEA.

## Batch run

```bash
cd scraper
npm run capture:manifest -- --manifest 2026-meets/manifest.json
npm run check:html
npm run import:manifest -- --dry-run
npm run import:manifest
```

Or in GitHub Actions:

```bash
gh workflow run import-html-batch.yml
gh workflow run import-html-batch.yml -f dry_run=true
```

The workflow runs `check:html` first and stops if any manifest entry is a
pre-render shell. Use the single-file `import-html.yml` workflow for a
partial run while the rest are being re-saved.

To resume after a partial run or a hung connection:

```bash
gh workflow run import-html-batch.yml -f start=12 -f limit=4
gh workflow run import-html-batch.yml -f only="District 6"
```
