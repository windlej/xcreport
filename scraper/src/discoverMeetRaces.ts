// scraper/src/discoverMeetRaces.ts
//
// Given one Athletic.net meet landing-page URL (.../CrossCountry/meet/<id>),
// lists that meet's actual per-gender/heat results pages
// (.../CrossCountry/meet/<id>/results/<raceId>) — the specific URL shape
// scrapeMeet.ts needs. discoverSeasonMeets.ts surfaces meet-level links;
// this resolves one of those down to the real race(s) to feed into
// scraper/seasons/<year>.json.
//
// This is a discovery/listing tool only — it does not write to the
// database. Runs through a real, headed Chrome (see browser.ts) rather
// than headless Chromium. RACE_LINK_SELECTOR is a best-effort starting
// point; verify against a live page before relying on the output.
//
// Usage:
//   npm run discover:meet-races -- --url "https://www.athletic.net/CrossCountry/meet/12345"

import { launchContext, gotoWithRetry, sleep } from './browser.js';

const RENDER_WAIT_MS = 5000;

function parseArgs(argv: string[]) {
  const i = argv.indexOf('--url');
  const url = i >= 0 ? argv[i + 1] : undefined;
  if (!url) {
    console.error('Required: --url <athletic.net meet landing page url>');
    process.exit(1);
  }
  return { url: url! };
}

async function main() {
  const { url } = parseArgs(process.argv.slice(2));
  const meetId = url.match(/\/meet\/(\d+)/)?.[1];
  if (!meetId) {
    console.error(`Couldn't find a meet ID in ${url} — expected a path like /CrossCountry/meet/<id>.`);
    process.exit(1);
  }
  const RACE_LINK_SELECTOR = `a[href*="/meet/${meetId}/results/"]`;

  const context = await launchContext();
  const page = await context.newPage();

  try {
    await gotoWithRetry(page, url);
    await sleep(RENDER_WAIT_MS);
    const links = await page.$$eval(RACE_LINK_SELECTOR, (as) =>
      as.map((a) => ({ label: a.textContent?.trim() ?? '', href: (a as HTMLAnchorElement).href }))
    );
    const unique = [...new Map(links.map((l) => [l.href, l])).values()];
    console.log(`Found ${unique.length} race link(s) for meet #${meetId}:`);
    console.table(unique);
    if (unique.length === 0) {
      console.warn(
        `No links matched ${RACE_LINK_SELECTOR} — the meet page's race-link markup may differ from what this script assumes. Inspect the live page (visible in the Chrome window that opened) and adjust RACE_LINK_SELECTOR.`
      );
    }
  } finally {
    await context.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
