// scraper/src/scrapeMeet.ts
//
// Scrapes one Athletic.net cross country results page (one race at a time —
// Athletic.net splits each gender, and often each classification/heat, into
// separate result pages/URLs) and upserts schools/athletes/races/results
// into data/xcreport.db.
//
// Athletic.net's DOM is not versioned or documented, so the selectors below
// (RESULT_ROW_SELECTOR etc.) are a best-effort starting point and WILL need
// adjusting after inspecting a real results page in a browser — run with
// --dry-run first and diff the parsed output against the page before writing
// to the DB. This is the expected first-run workflow, not a bug.
//
// The meet ID and race ID are parsed directly from the URL
// (.../meet/<meetId>/results/<raceId>) and used as the primary dedup keys —
// far more reliable than guessing from name+date. Athlete and school IDs are
// parsed from each result row's link hrefs the same way.
//
// Usage:
//   npm run scrape:meet -- \
//     --url "https://www.athletic.net/CrossCountry/meet/12345/results/678901" \
//     --meet "Central Valley Invitational" --date 2025-09-13 --gender M \
//     --heat-label "Varsity Boys" \
//     --course "Plantes Ferry Sports Complex" --level invitational --season 2025 \
//     [--classification 4A] [--dry-run]

import { chromium } from 'playwright';
import {
  openDb,
  upsertAthlete,
  upsertAthleteEnrollment,
  upsertCourse,
  upsertMeet,
  upsertRace,
  upsertResult,
  upsertSchool,
  upsertSchoolClassification,
  parseAthleticNetId,
  parseMeetAndRaceId,
  parseTimeToSeconds,
} from './db.js';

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
  heatLabel?: string;
  classification?: string;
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
    heatLabel: get('heat-label'),
    classification: get('classification'),
    course: get('course'),
    level: get('level') ?? 'invitational',
    season: Number(get('season') ?? new Date(date).getFullYear()),
    dryRun: argv.includes('--dry-run'),
  };
}

interface ParsedRow {
  place: number;
  name: string;
  athleticNetAthleteId: string | null;
  school: string;
  athleticNetSchoolId: string | null;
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
            const href = (sel: string) => tr.querySelector<HTMLAnchorElement>(sel)?.getAttribute('href') ?? null;
            return {
              place: text(cellSelectors.place),
              name: text(cellSelectors.name),
              nameHref: href(cellSelectors.name),
              school: text(cellSelectors.school),
              schoolHref: href(cellSelectors.school),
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
        return {
          place,
          name: r.name,
          athleticNetAthleteId: parseAthleticNetId(r.nameHref, 'athlete'),
          school: r.school,
          athleticNetSchoolId: parseAthleticNetId(r.schoolHref, 'team'),
          grade: Number.isFinite(grade) ? grade : null,
          timeSeconds,
        };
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

  const missingIds = rows.filter((r) => !r.athleticNetAthleteId).length;
  if (missingIds > 0) {
    console.warn(
      `${missingIds}/${rows.length} rows had no parseable Athletic.net athlete ID — those athletes will fall back to name-based dedup, which risks merging same-named athletes from different schools. Check CELL.name's selector actually targets the athlete's profile link.`
    );
  }

  if (args.dryRun) {
    console.log('--dry-run set, not writing to database.');
    return;
  }
  if (rows.length === 0) {
    console.error('No rows parsed — check RESULT_ROW_SELECTOR/CELL selectors against the live page before re-running.');
    process.exit(1);
  }

  const { meetId: athleticNetMeetId, raceId: athleticNetRaceId } = parseMeetAndRaceId(args.url);
  const heatLabel = args.heatLabel ?? `${args.gender === 'M' ? 'Boys' : 'Girls'}${args.classification ? ` ${args.classification}` : ''}`;

  const db = await openDb();
  try {
    const courseId = args.course ? await upsertCourse(db, { name: args.course }) : null;
    const meetId = await upsertMeet(db, {
      name: args.meet,
      athleticNetMeetId: athleticNetMeetId ?? undefined,
      date: args.date,
      courseId,
      level: args.level,
      athleticNetUrl: args.url,
      seasonYear: args.season,
    });
    const raceId = await upsertRace(db, {
      meetId,
      athleticNetRaceId: athleticNetRaceId ?? undefined,
      gender: args.gender,
      classification: args.classification,
      heatLabel,
    });

    // Sequential (not batched) — each row is a handful of read-then-write
    // upserts, and scrape volume (one race's field) is small enough that
    // the extra round-trips don't matter. See db.ts's file header.
    for (const r of rows) {
      const schoolId = await upsertSchool(db, { name: r.school, athleticNetId: r.athleticNetSchoolId ?? undefined });
      if (args.classification) {
        await upsertSchoolClassification(db, { schoolId, seasonYear: args.season, classification: args.classification });
      }
      const athleteId = await upsertAthlete(db, {
        name: r.name,
        gender: args.gender,
        gradYear: r.grade ? args.season + (12 - r.grade) : undefined,
        athleticNetId: r.athleticNetAthleteId ?? undefined,
      });
      await upsertAthleteEnrollment(db, { athleteId, seasonYear: args.season, schoolId });
      await upsertResult(db, {
        raceId,
        meetId,
        athleteId,
        schoolId,
        gender: args.gender,
        grade: r.grade,
        timeSeconds: r.timeSeconds,
        place: r.place,
      });
    }
    console.log(`Wrote ${rows.length} results to race #${raceId} ("${heatLabel}") at meet #${meetId}.`);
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
