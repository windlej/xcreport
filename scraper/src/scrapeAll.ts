// scraper/src/scrapeAll.ts
//
// Runs scrapeMeet against every entry in scraper/meets.json (see
// meets.example.json for the format — find real meet URLs with
// discoverMeets.ts). Used by .github/workflows/scrape.yml. Entries are
// scraped sequentially with a fixed delay between requests to stay polite
// to Athletic.net.

import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runScrapeMeet, type Args } from './scrapeMeet.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(__dirname, '../meets.json');
const DELAY_MS = 3000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  if (!existsSync(CONFIG_PATH)) {
    console.log(`No ${CONFIG_PATH} found — nothing to scrape.`);
    return;
  }
  const entries: Array<Omit<Args, 'dryRun'>> = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'));
  if (entries.length === 0) {
    console.log('meets.json is empty — nothing to scrape yet. See meets.example.json for the format.');
    return;
  }

  for (const [i, entry] of entries.entries()) {
    await runScrapeMeet({ ...entry, dryRun: false });
    if (i < entries.length - 1) await sleep(DELAY_MS);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
