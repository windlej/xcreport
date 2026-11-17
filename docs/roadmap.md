# Feature Roadmap (running log)

Future features/ideas, captured as they come up. Not commitments — a
scratchpad. Current-season work lives in `docs/2026-venues.md` and the
backfill runbooks; this file is for things beyond the current season.

Current audit: [`docs/status-2026-11-16.md`](status-2026-11-16.md). Actionable queue: [`docs/todo.md`](todo.md).

## Team rankings rebuild

`/rankings` is hidden from the primary nav until this ships. The page reads the
`rankings` table, but no import or rating step writes to it, so production is
empty. The rebuild replaces the raw top-five time sort with course-adjusted
team speed ratings, a minimum meet count, and a provisional label for thin
boards. Spec: [`docs/specs/team-rankings.md`](specs/team-rankings.md).

## Statewide automation (when the time comes)

Goal: expand from Spokane-area coverage to statewide WA, largely
self-service. Feasibility notes (from Sep 2026 review):

- **Schedule side is automatable today.** `scraper/discoverSeasonMeets.ts`
  hits Athletic.net's open iCal feed (`ical.ashx?SchoolID=&S=`) over plain
  HTTP — no Cloudflare wall — and already unions + dedupes by meet URL. At
  ~350 statewide schools × 1s delay that's a ~6 min job, CI-safe. Weekly
  cron could auto-import meet *metadata* into Turso as "scheduled".
- **Results side is the blocker.** Athletic.net sits behind *adaptive*
  Cloudflare bot-management (see `scraper/src/browser.ts`); the scraper
  deliberately uses the user's own headed Chrome at 90s pacing. A datacenter
  headless bot in GH Actions (a) trips the challenge and (b) has no user
  profile to reuse. Saved HTML from the user's browser remains the reliable
  results path through `parse:html` / `import-html-batch.yml` until either:
  - Athletic.net grants API/data access (sanctioned), or
  - a more open feed is adopted (e.g. MileSplit / RunnerSpace) for results.

### Sub-pieces for the statewide build

1. **Statewide school registry** (`scraper/teams/wa-state.json`, ~350
   Athletic.net school IDs + classification + league). The real upfront
   lift; IDs must be sourced from a normal browser (Athletic.net directory
   pages are bot-walled too). Then run `seed:teams` for the whole state.
2. **Auto meet-type classification.** Filter the discovered schedule to
   quality meets (invitationals / league-district-regional champs / state)
   and drop duals/tris — by name patterns + tracked-team counts. Today the
   `type` column is filled by hand after results land.
3. **Weekly schedule-discovery workflow.** GH cron can't express an
   Aug 15–Dec 15 window (Vixie OR semantics when day-of-month and
   day-of-week are both set), so: run weekly year-round, bail inside the
   workflow unless the date is in the window (same pattern as `scrape.yml`).
4. **Semesterly registry refresh** for new/renamed schools each fall.

## Backlog (kept here for later seasons, already designed)

- **State-meet backfill 2018–2022** — see `docs/state-meet-backfill.md`;
  needs user-provided pasted CSVs (note 2020 ⇢ spring-2021 date quirk,
  2B/1B combined fields).
- **Historical invitationals at known venues** — see
  `docs/invitational-backfill.md` for selection criteria.
- **Historical state archive (2022 WA XC statistical analysis doc)** — see
  `importer/parse_historical.py` + `importer/import_historical.py`; team-title
  champions (1919 arch → 412 rows) are already loaded into
  `state_championships`. The source doc (`importer/statistics/2022 WASHINGTON
  CROSS COUNTRY STATE CHAM`, ~9,380 lines) has far more to mine:
  - **Permission check:** the doc is <i>c/o Will Woodward & Rod Wilcox /
    King's XC</i>; confirm we can republish derived stats on XCReport before
    building pages.
  - Appearance streaks/gaps per school (MOST STATE APPEARANCES).
  - All-time program points ("HISTORY OF THE NUMBER ONE PROGRAMS") per decade.
  - Individual state titles / podium counts, both eras.
  - Best team + individual performances, modern era (1997–2022) and
    3-mile era (1988–1996).
  - Decade teams & decade individuals (top 57 teams / top individuals).
  - Team titles by coach; title streaks & "progression of titles".
  - Runners: split head girls' streaks into the correct classifications
    (archive prose mixes eras and divisions).

## Future product ideas

- **State titles pages.** Render `state_championships` (loaded) + the mined
  streak/podium stats into a "History" section per school; needs the
  permission check above first.