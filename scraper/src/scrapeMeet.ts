// scraper/src/scrapeMeet.ts
//
// Scrapes one Athletic.net cross country results page (one gender/race at a
// time — Athletic.net splits boys/girls into separate result pages) and
// upserts schools/athletes/results into data/xcreport.db.
//
// Athletic.net's DOM is not versioned or documented, so the selectors below
// (RESULT_ROW_SELECTOR etc.) are a best-effort starting point and WILL need
// adjusting after inspecting a real results page in a browser — run with
// --dry-run first and diff the parsed output against the page before writing
// to the DB. This is the expected first-run workflow, not a bug.
//
// Usage:
//   npm run scrape:meet -- \
//     --url "https://www.athletic.net/CrossCountry/meet/12345/results/678901" \
//     --meet "Central Valley Invitational" --date 2025-09-13 --gender M \
//     --course "Plantes Ferry Sports Complex" --level invitational --season 2025 \
//     [--dry-run]

import { chromium } from 'playwright';
import { openDb, upsertAthlete, upsertCourse, upsertMeet, upsertResult, upsertSchool, parseTimeToSeconds } from './db.js';

// ── CONFIG: adjust these after inspecting a live Athletic.net results page ──
const RESULT_ROW_SELECTOR = 'table.list-table tbody tr, table.results tbody tr';
const CELL = {
  place: '.place, td:nth-child(1)',
  name: '.athlete-name, .name a, td:nth-child(2) a',
  school: '.team-name, .school a, td:nth-child(3) a',
  grade: '.grade, td:nth-child(4)',
  time: '.time, .result-time, td:last-child',
};
// ──────────────────────────────────────────────────────────────────────────

export interface Args {
  url: string;
  meet: string;
  date: string;
  gender: 'M' | 'F';
  course?: string;
  level?: string;
  season: number;
  dryRun: boolean;
}

function parseArgs(argv: string[]): Args {
  const get = (flag: string) => {
    const i = argv.indexOf(`--${flag}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const url = get('url');
  const meet = get('meet');
  const date = get('date');
  const gender = get('gender') as 'M' | 'F' | undefined;
  if (!url || !meet || !date || !gender) {
    console.error('Required: --url <url> --meet "<name>" --date YYYY-MM-DD --gender M|F');
    process.exit(1);
  }
  return {
    url,
    meet,
    date,
    gender,
    course: get('course'),
    level: get('level') ?? 'invitational',
    season: Number(get('season') ?? new Date(date).getFullYear()),
    dryRun: argv.includes('--dry-run'),
  };
}

interface ParsedRow {
  place: number;
  name: string;
  school: string;
  grade: number | null;
  timeSeconds: number;
}

async function scrapeRows(url: string): Promise<ParsedRow[]> {
  const browser = await chromium.launch();
  const page = await browser.newPage({ userAgent: 'XCReportBot/1.0 (+https://xcreport.com/about)' });

  try {
    await page.goto(url, { waitUntil: 'networkidle', timeout: 30_000 });
    await page.waitForSelector(RESULT_ROW_SELECTOR, { timeout: 15_000 });

    const rows = await page.$$eval(
      RESULT_ROW_SELECTOR,
      (trs, cellSelectors) =>
        trs
          .map((tr) => {
            const text = (sel: string) => tr.querySelector(sel)?.textContent?.trim() ?? '';
            return {
              place: text(cellSelectors.place),
              name: text(cellSelectors.name),
              school: text(cellSelectors.school),
              grade: text(cellSelectors.grade),
              time: text(cellSelectors.time),
            };
          })
          .filter((r) => r.name && r.time),
      CELL
    );

    return rows
      .map((r) => {
        const timeSeconds = parseTimeToSeconds(r.time);
        const place = parseInt(r.place.replace(/\D/g, ''), 10);
        if (!timeSeconds || !Number.isFinite(place)) return null;
        const grade = parseInt(r.grade, 10);
        return { place, name: r.name, school: r.school, grade: Number.isFinite(grade) ? grade : null, timeSeconds };
      })
      .filter((r): r is ParsedRow => r !== null);
  } finally {
    await browser.close();
  }
}

export async function runScrapeMeet(args: Args) {
  console.log(`Scraping ${args.gender === 'M' ? 'boys' : 'girls'} results from ${args.url}`);

  const rows = await scrapeRows(args.url);
  console.log(`Parsed ${rows.length} results.`);
  console.table(rows.slice(0, 10));

  if (args.dryRun) {
    console.log('--dry-run set, not writing to database.');
    return;
  }
  if (rows.length === 0) {
    console.error('No rows parsed — check RESULT_ROW_SELECTOR/CELL selectors against the live page before re-running.');
    process.exit(1);
  }

  const db = openDb();
  try {
    const courseId = args.course ? upsertCourse(db, { name: args.course }) : null;
    const meetId = upsertMeet(db, {
      name: args.meet,
      date: args.date,
      courseId,
      level: args.level,
      athleticNetUrl: args.url,
      seasonYear: args.season,
    });

    const insertAll = db.transaction((parsed: ParsedRow[]) => {
      for (const r of parsed) {
        const schoolId = upsertSchool(db, { name: r.school });
        const athleteId = upsertAthlete(db, { name: r.name, gender: args.gender, gradYear: r.grade ? args.season + (12 - r.grade) : undefined });
        upsertResult(db, {
          meetId,
          athleteId,
          schoolId,
          gender: args.gender,
          grade: r.grade,
          timeSeconds: r.timeSeconds,
          place: r.place,
        });
      }
    });
    insertAll(rows);
    console.log(`Wrote ${rows.length} results to meet #${meetId}.`);
  } finally {
    db.close();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  await runScrapeMeet(args);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
