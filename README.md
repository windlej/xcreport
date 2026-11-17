# XCReport

Washington high school cross country results, rankings, and course-adjusted speed ratings. The project started in Spokane and adds schools across the state each season.

**[xcreport.com](https://xcreport.com)** · **[About & methods](https://xcreport.com/about/)**

## Goals

XCReport exists to make Washington cross country results comparable. A 16:00 on one course and a 16:00 on another are different performances, and raw time hides that. The site corrects for course and race-day conditions, then publishes rankings and athlete history around the corrected numbers.

The project works toward four things:

- **Comparable performances.** Speed ratings adjust each race for course and conditions, so times from different meets sit on one scale.
- **Statewide coverage.** Coverage started in Spokane. The project adds more schools, districts, and qualifying meets each season.
- **Reproducible data.** Every meet links to its Athletic.net source. Imports keep Athletic.net athlete and school IDs, so re-runs update existing rows instead of duplicating them.
- **Independent coverage.** XCReport runs independently of WIAA, the GSL, and school districts. Corrections from coaches, athletes, and parents are welcome.

## Coverage

The site tracks high school varsity and JV races at invitationals, league and district championships, regional meets, and the WIAA state championships. Regular-season duals and tris, jamborees, time trials, middle-school races, and club/open/adaptive races fall outside the default scope. The shared rules are in `data/race-filters.json`; section 0 of [the import runbook](docs/manual-import-runbook.md) explains them.

By default, only 5,000 m races enter the main database. The importer skips 3-mile, 3,200 m, and other distances unless you pass an explicit override. Washington schools receive speed ratings. Out-of-state teams at open invitationals appear on meet pages but stay off the rating board.

## Speed ratings

Course conditions and weather change raw times. XCReport estimates a correction for each race, then calculates:

```
Speed Rating = (1560 − time in seconds − race correction) ÷ 3
```

The pipeline estimates the correction two ways. It compares runners a race shares with earlier races, then blends that result with each runner's established rating. A race with little shared history gets a wider confidence band. The pipeline masks low-confidence races until later imports add enough history.

Sun Willows Golf Course, the WIAA state venue, is the reference course with a correction of zero. The `courses` and `course_corrections` tables store the current values, and the About page lists them.

## Stack

- **Astro** static site, deployed to Cloudflare Pages; the build reads Turso at build time
- **Turso** (libSQL) for the hosted database
- **Node + TypeScript** import and rating pipeline in `scraper/`
- **Playwright** for reading saved Athletic.net pages and the local capture tool
- **Apache ECharts** for team score and rating charts
- **GitHub Actions** for imports, rating recomputes, and deploy hooks

## Repository layout

```
src/            Astro pages, components, and data access
data/           schema, seed data, race scope filters
scraper/        saved-HTML importer, capture tool, ratings, meet manifests
importer/       legacy CSV importer and historical backfill tools
docs/           runbooks, venue notes, roadmap
meets/          drop folder for legacy per-meet result CSVs
.github/        CI workflows for imports, scraping, ratings, and deploys
```

## Local development

Requires Node 20 or newer.

```bash
npm install
npm run db:seed    # fixture data in data/xcreport.db
npm run dev
```

The site reads `data/xcreport.db` by default, so you can work without external accounts. To use the hosted database, export `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`. Keep those values in the gitignored `.env`; never commit them.

```bash
set -a; source .env; set +a
npm run build
```

## Importing results

Saved Athletic.net HTML is the reliable import path. Athletic.net sits behind Cloudflare, and the current `/results/all` page saves as an Angular shell with no result rows. Use the capture tool, or save an individual race page after the results render.

```bash
cd scraper

# Capture one meet into the importer's HTML format
npm run capture:meet -- \
  --url "https://www.athletic.net/CrossCountry/meet/275514" \
  --file "2026-meets/2026 WIAA State XC Championships - Results - Cross Country Meet.html"

# Validate the capture
npm run check:html -- --file "2026-meets/2026 WIAA State XC Championships - Results - Cross Country Meet.html"

# One meet: dry-run, then remove --dry-run to write
npm run parse:html -- \
  --file "2026-meets/2026 WIAA State XC Championships - Results - Cross Country Meet.html" \
  --url "https://www.athletic.net/CrossCountry/meet/275514/results/all" \
  --meet "2026 WIAA State XC Championships" --date 2026-11-07 \
  --course "Sun Willows Golf Course" --level state --season 2026 \
  --dry-run

# Whole manifest: dry-run, then write
npm run import:manifest -- --dry-run
npm run import:manifest

# Recompute ratings after the import
npm run compute:ratings -- --season 2026
```

Batch imports read `scraper/2026-meets/manifest.json`. Each entry carries the saved HTML path, Athletic.net URL, meet name, date, course, level, and season. GitHub Actions runs the same validation and import through `import-html-batch.yml`, then recomputes ratings and triggers a Cloudflare rebuild.

Live scraping needs a headed Chrome session and paced requests. The iCal-based schedule discovery tool is CI-safe, but results imports come from saved HTML committed to the repo. See [the import runbook](docs/manual-import-runbook.md) for the full procedure, scope overrides, and troubleshooting. The CSV drop folder in `meets/` remains for historical files; new imports should use saved HTML.

## Data quality

- Imports keep Athletic.net athlete, school, and meet IDs from the saved page's links.
- Athlete and school matching treats the name as authoritative when an ID and a name disagree.
- Re-running an import updates the existing meet, races, and results through unique constraints.
- The rating pipeline downweights early-season JV races and masks races with no calibrated course.
- `data/xcreport.db` is a local development file. Turso remains the source of truth.

## Status and roadmap

The 2026 season is imported, including the WIAA state championships. State meets from 2023 through 2025 are backfilled. Next work is statewide expansion: a full school registry, automatic meet classification, and schedule discovery outside Spokane. Historical state meets from 2018 through 2022 and selected past invitationals remain in the backlog.

Team rankings are hidden from the primary nav while the rebuild in [`docs/specs/team-rankings.md`](docs/specs/team-rankings.md) is pending. See the [current status audit](docs/status-2026-11-16.md) for evidence, the [TODO plan](docs/todo.md) for the prioritized queue, and [the roadmap](docs/roadmap.md) for the running list.

## Specs

Feature work starts as a spec in [`docs/specs/`](docs/specs/). A spec covers the problem, intended behavior, data rules, acceptance criteria, and rollout, including the deployment step. See [`docs/specs/README.md`](docs/specs/README.md) for the lifecycle and template.

## Corrections

Send the meet, athlete or school, and the corrected value to [corrections@xcreport.com](mailto:corrections@xcreport.com?subject=XCReport%20correction). Include a link to the source when you have one.
