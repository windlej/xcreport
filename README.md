# XCReport

Cross country stats for Washington State high schools, starting with the
Spokane region — meet results, season rankings, course-adjusted speed
ratings, and team/athlete history going back multiple seasons.

**[xcreport.com](https://xcreport.com)**

## Stack

- **[Astro](https://astro.build)** — static site, deployed to Cloudflare Pages
- **[Turso](https://turso.tech)** (libSQL) — hosted database
- **Node + Playwright** — a scraper that keeps results up to date, run on a
  schedule via GitHub Actions
- **[Apache ECharts](https://echarts.apache.org)** — team score / rating charts

## Structure

```
src/            Astro site (pages, components, data access layer)
data/           schema + a local seed script for development
scraper/        result importer (separate package, own dependencies)
importer/       CSV-based results import (Python, standalone)
docs/           runbooks (see docs/manual-import-runbook.md for importing results)
.github/        scheduled scraping + CI
```

## Local development

```bash
npm install
npm run db:seed    # local SQLite fixture data, no account needed
npm run dev
```

By default the site reads/writes a local database file so you can develop
without any external accounts. Set `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN`
to point at a real (hosted) database instead.

## Data

Results are sourced from publicly available meet postings on Athletic.net.
Every meet page on the site links back to its source. If you spot an error
in a result, time, or course correction, corrections are always welcome —
see the About page on the site.

## Status

Actively being built out. Coverage, historical depth, and features are
expanding season by season.
