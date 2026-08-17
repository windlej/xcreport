# importer/ — CSV-based results import

A standalone Python tool for importing one meet's results at a time from
a spreadsheet-exported CSV — no Node/TypeScript involved. Built as a
fallback/complement to `scraper/` (the Playwright-based scraper) for
whenever a results page won't cooperate with automated scraping, and as
the simplest path for an agent (human or AI) to run repeatably.

## Workflow

1. Open a meet's results page on Athletic.net (ideally the `/results/all`
   view, which shows every race in the meet on one page).
2. Select and copy the visible results text.
3. Paste into a spreadsheet app (Excel, Numbers, Google Sheets) — pasting
   splits it into columns automatically, since the source is tab-delimited.
4. Export that sheet as a CSV file.
5. Run `import_csv.py` against it (see Usage below).

Athletic.net's own race header rows (e.g. `5,000 Meters Boys Varsity`)
stay in the pasted data and are used to split a multi-race CSV into
separate races automatically — gender and heat label both come from that
header text, not from a flag you have to set per race.

### ⚠️ Known risk: spreadsheet time auto-formatting

Spreadsheet apps sometimes "helpfully" reinterpret a cell that looks like
`15:25.85` as an actual time/duration value, which can come back out of a
CSV export looking different (an extra hours component, a decimal
fraction of a day, etc.) instead of the plain `MM:SS.ff` text. This
hasn't been hit yet in testing (verified against a real Central
Valley/Mead/Gonzaga Prep meet export), but if a real run comes back with
zero rows parsed, check the raw CSV text for the time column first — the
usual fix is setting that column's format to Plain Text/Number *before*
pasting.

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

```bash
python import_csv.py --file results.csv \
  --url "https://www.athletic.net/CrossCountry/meet/265668/results/all" \
  --meet "GSL #1 G-Prep & Mead @ CV" --date 2025-09-24 \
  --course "Plantes Ferry Sports Complex" --level league --season 2025 \
  [--classification 4A] [--dry-run]
```

`--url` is still required even though nothing here touches the network —
it's what supplies the real Athletic.net meet ID for dedup (races within
that meet dedupe by (meet, gender, heat label) instead, since a
`/results/all` URL has no per-race ID in it).

Always run with `--dry-run` first and check the parsed rows before
writing anything.

### New schools

Any school not already in the database gets prompted for interactively —
same-named schools from different states/regions are a real risk
otherwise, especially at big invitationals with schools from outside the
tracked area. Press Enter to skip and create it without an Athletic.net
ID. The 36 tracked Spokane-area schools (`scraper/teams/spokane-area.json`)
won't prompt if they've already been pre-seeded via
`npm run seed:teams` in `scraper/`.

### Turso

Set `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` (same env vars
`scraper/` uses) to write directly to the production database; otherwise
this writes to the local dev file at `../data/xcreport.db`.

## Known limitations

- **Athletes are always matched by name only** — a plain copy-paste has
  no per-athlete ID the way a live DOM scrape does, and prompting per
  athlete (there can be dozens per race) isn't practical the way
  per-school prompting is. Same accepted gap as
  `scraper/src/parsePastedResults.ts`, the TypeScript equivalent.
- Speed ratings are **not** computed here — run
  `npm run compute:ratings -- --season <year>` in `scraper/` afterward,
  same as after any other import.
- A school created here via the interactive prompt gets no
  `school_classifications` row unless `--classification` was passed for
  this meet — same "unknown for this season" gap documented in
  `data/schema.sql`.
