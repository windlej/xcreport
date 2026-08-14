// scraper/src/discoverMeets.ts
//
// Given a school's Athletic.net cross country results-history URL, lists the
// meets that school has run this season (name, date, meet URL) so they can
// be fed into scrapeMeet.ts. This is a discovery/listing tool only — it does
// not write to the database.
//
// Like scrapeMeet.ts, MEET_LINK_SELECTOR is a best-effort starting point;
// verify against a live page before relying on the output.
//
// Usage:
//   npm run discover:meets -- --url "https://www.athletic.net/team/XXXXX/cross-country/2025"

import { chromium } from 'playwright';

const MEET_LINK_SELECTOR = 'a[href*="/CrossCountry/meet/"]';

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
  const browser = await chromium.launch();
  const page = await browser.newPage({ userAgent: 'XCReportBot/1.0 (+https://xcreport.com/about)' });

  try {
    await page.goto(url!, { waitUntil: 'networkidle', timeout: 30_000 });
    const links = await page.$$eval(MEET_LINK_SELECTOR, (as) =>
      as.map((a) => ({ name: a.textContent?.trim() ?? '', href: (a as HTMLAnchorElement).href }))
    );

    const unique = [...new Map(links.map((l) => [l.href, l])).values()];
    console.log(`Found ${unique.length} meet link(s):`);
    console.table(unique);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
