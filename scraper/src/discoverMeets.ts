// scraper/src/discoverMeets.ts
//
// Given a school's Athletic.net cross country results-history URL, lists the
// meets that school has run this season (name, date, meet URL) so they can
// be fed into scrapeMeet.ts. This is a discovery/listing tool only — it does
// not write to the database.
//
// Runs through a real, headed Chrome (see browser.ts) rather than headless
// Chromium — Athletic.net's Cloudflare bot-management treats the two very
// differently. Like scrapeMeet.ts, MEET_LINK_SELECTOR is a best-effort
// starting point; verify against a live page before relying on the output.
//
// Usage:
//   npm run discover:meets -- --url "https://www.athletic.net/team/XXXXX/cross-country/2025"

import { launchContext, gotoWithRetry, sleep } from './browser.js';

const MEET_LINK_SELECTOR = 'a[href*="/CrossCountry/meet/"]';
const RENDER_WAIT_MS = 5000;

function parseArgs(argv: string[]) {
  const i = argv.indexOf('--url');
  const url = i >= 0 ? argv[i + 1] : undefined;
  if (!url) {
    console.error('Required: --url <athletic.net team/season results url>');
    process.exit(1);
  }
  return { url };
}

async function main() {
  const { url } = parseArgs(process.argv.slice(2));
  const context = await launchContext();
  const page = await context.newPage();

  try {
    await gotoWithRetry(page, url!);
    await sleep(RENDER_WAIT_MS); // Angular SPA content renders client-side after navigation
    const links = await page.$$eval(MEET_LINK_SELECTOR, (as) =>
      as.map((a) => ({ name: a.textContent?.trim() ?? '', href: (a as HTMLAnchorElement).href }))
    );

    const unique = [...new Map(links.map((l) => [l.href, l])).values()];
    console.log(`Found ${unique.length} meet link(s):`);
    console.table(unique);
    if (unique.length === 0) {
      console.warn(
        `No links matched ${MEET_LINK_SELECTOR} — either the page's markup differs from what this script assumes, or content hasn't finished rendering. Inspect the live page (it should be visible in the Chrome window that opened) before relying on this.`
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
