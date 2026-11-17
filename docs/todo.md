# TODO plan

Actionable queue for site and data work. Priority reflects impact on trust and the core product, not effort. Check items off as they ship.

Evidence and measurements live in [`docs/status-2026-11-16.md`](status-2026-11-16.md). Feature designs live in [`docs/specs/`](specs/).

## P0: trust and correctness

- [ ] **T01. Fix out-of-state school flags.** Seven schools are flagged `is_wa_school = 1` with out-of-state names: Cleveland (OR), Roosevelt (OR), Mountain View (ID), Jackson (WY), Mountain View (OR), Liberty (NV), and Meridian (ID). They account for 150 results and 32 rated results. Done when the flags and `state` values are corrected, ratings are recomputed, and the Washington school count and individual leaderboard exclude them.

- [ ] **T02. Backfill missing Athletic.net meet IDs.** Seaport, Melon Fest, Timberlake, and Barbero have an `athletic_net_url` but no `athletic_net_meet_id`. Done when all four have IDs and a re-import dry-run matches the existing meet rows.

- [ ] **T03. Audit 2026 athlete identity collisions.** 131 athletes appear at more than one school in 2026, and 305 of the 15,441 athletes with 2026 results have no Athletic.net ID. Split same-name collisions, keep real transfers, and backfill IDs where the source pages have them. Done when a repeat audit shows only real transfers and each remaining exception has a note.

- [ ] **T04. Backfill 2026 classifications.** 80 Washington schools have no 2026 classification, and 65 of them have 2026 results. Only 25 have a 2025 classification to copy forward. Use race headers, prior seasons, or the school registry. Done when every Washington school with 2026 results has a 2026 classification or an explicit unknown flag.

- [ ] **T05. Reconcile team score coverage.** Official team scores exist for 4 of 27 meets: Seaport, Melon Fest, Timberlake, and Barbero. Decide whether to import team scores for the rest or show a clear unavailable state. Done when every meet page has an accurate team-score state.

- [ ] **T06. Add a ratings coverage report.** Add a report to `compute:ratings` and the import workflow: races by confidence, meets with zero rated results, and Washington varsity results missing a speed rating. Done when every run prints the report and warns or fails on a regression.

- [ ] **T07. Calibrate 2026 courses.** 14 of the 25 courses used in 2026 have no correction row, and all 10 existing corrections are low confidence with sample size 0. Replace priors with measured corrections and manual overrides where the data supports them. Done when every 2026 course has a measured or explicitly provisional correction with a sample size.

- [ ] **T08. Raise varsity ratings coverage.** 59 of 114 varsity races are low confidence, and 4,922 Washington varsity results have no speed rating. Target medium or high confidence for every 2026 varsity race, with documented exceptions. Done when the coverage report shows the target met.

## P1: product

- [ ] **T09. Rebuild team rankings.** Implement [`docs/specs/team-rankings.md`](specs/team-rankings.md). Done when the acceptance criteria pass and the primary nav link is restored.

- [ ] **T10. Decide the compare page.** Rebuild `/compare` on the same team ratings, or hide it from the nav and footer. Done when the page and navigation agree.

- [ ] **T11. Import the missing in-scope meets.** `docs/2026-venues.md` lists Apple Ridge, Wenatchee, King's, and the D5/D6 regional as in scope. Import them or mark them out of scope in the venue doc. Done when each is imported or explicitly dropped.

- [ ] **T12. Fill or hide the postseason calendar.** NXR (Nov 20) and Brooks West (Dec 5) are not imported, so the upcoming meets section is empty. Add the events or remove the section until there is data. Done when the calendar shows real events or is removed.

- [ ] **T13. Replace the blog stub.** One of two posts says "Details coming soon," and the latest real post is from September 15. Write the course-corrections explainer, add a season recap, or remove the stub. Done when the blog index has no placeholder.

- [ ] **T14. Backfill state meets 2018 through 2022.** Follow [`docs/state-meet-backfill.md`](state-meet-backfill.md). Done when those state meets are imported and ratings are recomputed.

- [ ] **T15. Backfill historical invitationals.** Use the selection criteria in [`docs/invitational-backfill.md`](invitational-backfill.md). Done when the first batch is imported and rated.

- [ ] **T16. Render the state championships archive.** 412 `state_championships` rows are loaded but no page uses them. Confirm permission for the source document and build the history page, or remove the archive from scope. Done when the page ships or the data is retired.

- [ ] **T17. Align the copy with the visible site.** The hero says "Results. Rankings. Analysis." and the description mentions division rankings. The footer says "Spokane region" while coverage is statewide. Done when the copy matches the features that are live and the coverage that exists.

## P2: cleanup and process

- [ ] **T18. Fix or disable the weekly scrape workflow.** `scrape.yml` runs every Sunday, but `scraper/seasons/2026.json` is `[]`, so it installs Playwright and exits. Remove the schedule or populate the season file. Done when the workflow does real work or is disabled.

- [ ] **T19. Retire or guard the legacy CSV workflows.** `import-csv.yml` and `import-meets.yml` can still write to production, and the runbook documents the old ID misalignment bug. Disable them or add a hard guard. Done when no workflow can write through the legacy path without an explicit override.

- [ ] **T20. Hide the rankings routes from search.** `/rankings/` and the division pages still build at public URLs. Add `noindex` or remove the routes until the spec ships. Done when the routes are not indexable or return a deliberate placeholder.

- [ ] **T21. Clean up the rankings table and seed.** The schema comment says the scraper pipeline recomputes the table. No code does. `data/seed.mjs` inserts fake rows. Correct the comment and remove or label the fixture rows. Done when local development no longer implies production rankings exist.

- [ ] **T22. Add a sitemap and a real 404.** Unknown URLs return the homepage with a 200. `public/robots.txt` has no sitemap. Add `@astrojs/sitemap`, a real 404 page, and a canonical policy. Done when unknown URLs return 404 and the sitemap is live.

- [ ] **T23. Add tests and typecheck.** The only check is `npm run build`. Add `astro check`, a query smoke test for the main pages, and a dry-run import test. Done when one command covers the key surfaces.

- [ ] **T24. Add a staging or dry-run gate.** Imports write to production, and dry-run is manual. Add a staging Turso database or a CI dry-run gate. Done when a bad import can be caught without touching production.

- [ ] **T25. Clean the course directory.** 10 courses have no meets, 14 used courses have no correction, and the "courses calibrated" stat counts 10 low-confidence priors. Remove unused rows, annotate provisional corrections, and correct the stat. Done when the page and stat tell the truth.

- [ ] **T26. Reconcile the 2026 venue doc.** `docs/2026-venues.md` lists meets and URLs that differ from the imported set. Update it against the database or archive it as a historical planning doc. Done when the doc matches the season record.

- [ ] **T27. Add a pull request template.** Ask for a spec link, the acceptance criteria, and the verification step. Done when the template exists and the next PR uses it.

## Work order

1. **Data trust:** T01 through T05. Low risk, fixes public data.
2. **Ratings calibration:** T06 through T08. Restores the core speed-rating promise.
3. **Rankings and compare:** T09 and T10. Ships the hidden feature or removes it.
4. **Coverage and content:** T11 through T17. Fills the season, blog, history, and copy gaps.
5. **Cleanup and tooling:** T18 through T27. Removes dead paths and adds safety.

## Decisions needed

- Is ratings coverage the top priority, or does coverage expansion come first?
- Rebuild rankings and compare, or remove compare?
- Retire the legacy CSV import path completely?
- Historical backfill or current-season polish first?
- Keep the `rankings` table after the rebuild, or compute the board at build time and drop the table?
