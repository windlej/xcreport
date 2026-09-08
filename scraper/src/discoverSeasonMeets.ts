// scraper/src/discoverSeasonMeets.ts
//
// Batch version of discoverMeets.ts: instead of one team URL at a time,
// loops every team in a teams/<registry>.json file (see
// teams/spokane-area.json) and visits each team's Athletic.net
// results-grid page for the given season — confirmed to link to every
// meet that team ran that season — collecting the combined, deduped set
// of meet links across all teams. Many teams in a registry share the same
// league/invitational meets, so this collapses a lot of overlap versus
// running discover:meets by hand for each one.
//
// This is a discovery/listing tool only — it does not write to the
// database. Runs through a real, headed Chrome (see browser.ts) rather
// than headless Chromium, with a long polite delay between each of the
// (potentially 30+) team pages this hits in one run — Athletic.net's
// Cloudflare bot-management responds to request burst patterns, and a
// batch tool like this one is exactly the shape of traffic that trips it
// if run too fast. Like discoverMeets.ts, MEET_LINK_SELECTOR is a
// best-effort starting point; verify against a live page before relying
// on the output.
//
// Usage:
//   npm run discover:season-meets -- --file teams/spokane-area.json --season 2025

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { launchContext, gotoWithRetry, sleep, POLITE_DELAY_MS } from './browser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MEET_LINK_SELECTOR = 'a[href*="/CrossCountry/meet/"]';
const RENDER_WAIT_MS = 5000;

interface RegistryEntry {
  athleticNetId: string;
  name: string;
  classification: string;
  league?: string;
}

function parseArgs(argv: string[]) {
  const get = (flag: string) => {
    const i = argv.indexOf(`--${flag}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const file = get('file');
  const season = Number(get('season'));
  if (!file || !Number.isFinite(season)) {
    console.error('Required: --file <path relative to scraper/> --season <year>, e.g. npm run discover:season-meets -- --file teams/spokane-area.json --season 2025');
    process.exit(1);
  }
  const cdp = argv.includes('--cdp');
  return { file: file!, season, cdp };
}

async function main() {
  const { file, season, cdp } = parseArgs(process.argv.slice(2));
  const teams: RegistryEntry[] = JSON.parse(readFileSync(path.join(__dirname, '..', file), 'utf-8'));

  const meets = new Map<string, { name: string; teams: Set<string> }>();
  const failures: Array<{ team: string; error: string }> = [];

  let context: BrowserContext;
  if (cdp) {
    console.log('Connecting to existing Chrome via CDP (port 9222)...');
    console.log('Make sure you launched Chrome with:');
    console.log('  /Applications/Google\\ Chrome.app/Contents/MacOS/Google\\ Chrome --remote-debugging-port=9222');
    console.log('And are logged in to Athletic.net.\n');
    const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
    const contexts = browser.contexts();
    if (!contexts.length) {
      console.error('No browser context found — make sure Chrome is open and has a tab.');
      process.exit(1);
    }
    context = contexts[0];
  } else {
    context = await launchContext();
  }
  const page = await context.newPage();

  try {
    for (const [i, team] of teams.entries()) {
      const url = `https://www.athletic.net/team/${team.athleticNetId}/cross-country/${season}/results-grid`;
      console.log(`[${i + 1}/${teams.length}] ${team.name} → ${url}`);
      try {
        await gotoWithRetry(page, url);
        await sleep(RENDER_WAIT_MS);
        const links = await page.$$eval(MEET_LINK_SELECTOR, (as) =>
          as.map((a) => ({ name: a.textContent?.trim() ?? '', href: (a as HTMLAnchorElement).href }))
        );
        for (const l of links) {
          if (!l.href) continue;
          const existing = meets.get(l.href);
          if (existing) existing.teams.add(team.name);
          else meets.set(l.href, { name: l.name, teams: new Set([team.name]) });
        }
        console.log(`  found ${links.length} meet link(s)`);
      } catch (err) {
        failures.push({ team: team.name, error: (err as Error).message });
        console.warn(`  failed: ${(err as Error).message}`);
      }
      if (i < teams.length - 1) {
        console.log(`  waiting ${Math.round(POLITE_DELAY_MS / 1000)}s before the next team...`);
        await sleep(POLITE_DELAY_MS);
      }
    }
  } finally {
    if (cdp) {
      // Connected over CDP — closing would shut down the user's own Chrome.
      // On script exit Playwright detaches automatically, so do nothing.
    } else {
      await context.close();
    }
  }

  const rows = [...meets.entries()]
    .map(([href, v]) => ({ meet: v.name, teamCount: v.teams.size, teams: [...v.teams].join(', '), href }))
    .sort((a, b) => b.teamCount - a.teamCount);

  console.log(`\nFound ${rows.length} distinct meet(s) across ${teams.length} team(s), ${failures.length} team page failure(s).`);
  console.table(rows.map(({ meet, teamCount, href }) => ({ meet, teamCount, href })));
  if (failures.length) {
    console.log('\nFailures:');
    console.table(failures);
  }
  console.log('\nFull team lists per meet (for cross-checking):');
  for (const r of rows) console.log(`- ${r.meet} (${r.teamCount}): ${r.teams}\n  ${r.href}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
