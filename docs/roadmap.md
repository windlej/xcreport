# Feature Roadmap (running log)

Future features/ideas, captured as they come up. Not commitments — a
scratchpad. Current-season work lives in `docs/2026-venues.md` and the
backfill runbooks; this file is for things beyond the current season.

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
  profile to reuse. Copy/paste → CSV → `import-meets.yml` remains the only
  reliable results path until either:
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