// scraper/src/scrapeAll.ts
//
// Runs scrapeMeet against every entry in scraper/seasons/<year>.json (see
// meets.example.json for the entry format — find real meet URLs with
// discoverMeets.ts). One file per season keeps config reviewable as the
// import goes back further in history, and matches the actual workflow:
// current season now, then backfilling one prior season at a time. Used by
// .github/workflows/scrape.yml (current season, on a schedule) and by hand
// for historical backfills. Entries are scraped sequentially with a fixed
// delay between requests to stay polite to Athletic.net.
//
// Usage: npm run scrape:all -- --season 2026

import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runScrapeMeet, type Args } from './scrapeMeet.js';
import { sleep, POLITE_DELAY_MS } from './browser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEASONS_DIR = path.join(__dirname, '../seasons');

function parseSeason(argv: string[]): number {
  const i = argv.indexOf('--season');
  const season = i >= 0 ? Number(argv[i + 1]) : NaN;
  if (!Number.isFinite(season)) {
    console.error('Required: --season <year>, e.g. npm run scrape:all -- --season 2026');
    process.exit(1);
  }
  return season;
}

async function main() {
  const season = parseSeason(process.argv.slice(2));
  const configPath = path.join(SEASONS_DIR, `${season}.json`);

  if (!existsSync(configPath)) {
    console.log(`No ${configPath} found — nothing to scrape for ${season}.`);
    return;
  }
  const entries: Array<Omit<Args, 'dryRun'>> = JSON.parse(readFileSync(configPath, 'utf-8'));
  if (entries.length === 0) {
    console.log(`scraper/seasons/${season}.json is empty — nothing to scrape yet. See meets.example.json for the format.`);
    return;
  }

  console.log(`Scraping ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} for ${season}...`);
  let written = 0;
  let skipped = 0;
  let failed = 0;

  for (const [i, entry] of entries.entries()) {
    try {
      const result = await runScrapeMeet({ ...entry, dryRun: false });
      if (result.skipped) skipped += 1;
      else written += 1;
    } catch (err) {
      failed += 1;
      console.error(`Failed to scrape ${entry.url}:`, err instanceof Error ? err.message : err);
    }
    if (i < entries.length - 1) {
      console.log(`Waiting ${Math.round(POLITE_DELAY_MS / 1000)}s before the next meet...`);
      await sleep(POLITE_DELAY_MS);
    }
  }

  console.log(`\nScrape summary: ${written} written, ${skipped} skipped by scope filters, ${failed} failed.`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
