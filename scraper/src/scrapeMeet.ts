// scraper/src/scrapeMeet.ts
//
// Scrapes one Athletic.net cross country results page (one race at a time —
// Athletic.net splits each gender, and often each classification/heat, into
// separate result pages/URLs) and upserts schools/athletes/races/results
// into data/xcreport.db.
//
// Athletic.net's DOM is not versioned or documented, so the selectors below
// (RESULT_ROW_SELECTOR etc.) are a best-effort starting point and WILL need
// adjusting if the markup changes — run with --dry-run first and diff the
// parsed output against the page before writing to the DB. Verified against
// a real rendered results row (meet 265668, "GSL #1 G-Prep & Mead @ CV",
// 2025-09-24): it IS a real <tr>, one per Angular-rendered result, e.g.:
//   <tr class="ng-star-inserted">
//     <td id="63482475"> 1. </td>                          <!-- place -->
//     <td class="small text-muted ..."> 9 </td>             <!-- grade -->
//     <td class="athlete-name">
//       <a href="/athlete/21340404/cross-country">Miro Parr-Coffin</a>
//     </td>
//     <td class="media-icon ...">...</td>                   <!-- unused -->
//     <td><a href="https://www.athletic.net/result/...">15:25.85</a></td>
//     <td class="text-nowrap"></td>                          <!-- unused -->
//     <td class="td-truncate">
//       <a href="/team/555/cross-country">Gonzaga Prep</a>
//     </td>
//     ...
//   </tr>
// td.athlete-name and td.td-truncate are the stable anchors (place/grade/
// time have no distinguishing class, hence the nth-child selectors below).
// The athlete/team href shapes (/athlete/<id>/..., /team/<id>/...) already
// match parseAthleticNetId in db.ts — confirmed against real IDs (555 =
// Gonzaga Prep, matching scraper/teams/spokane-area.json).
//
// Also runs through a real, headed Chrome (see browser.ts) rather than
// headless Chromium — Athletic.net's Cloudflare bot-management responded
// very differently to the two during testing.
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
//     --distance 5000 [--classification 4A] [--dry-run]
//
// Every race is checked against scraper/src/raceFilters.ts
// (data/race-filters.json). The live path cannot read a distance from the
// per-race URL, so `--distance 5000` (or `"distanceMeters": 5000` in the
// season JSON) is required; without it the race is skipped as unknown
// distance. --include-non-5k / --include-club / --include-middle-school are
// intentional escape hatches.

import { launchContext, gotoWithRetry, sleep } from './browser.js';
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
import { describeSkipReason, evaluateRace, type RaceSkipReason } from './raceFilters.js';
import { isWaSchoolName } from './waSchools.js';

// ── CONFIG: verified against a real results page, see header comment ──
const RESULT_ROW_SELECTOR = 'tr:has(td.athlete-name)';
const CELL = {
  place: 'td:nth-child(1)',
  grade: 'td:nth-child(2)',
  name: 'td.athlete-name a',
  time: 'td:nth-child(5)',
  school: 'td.td-truncate a',
};
// ──────────────────────────────────────────────────────────────────────────

export interface Args {
  url: string;
  meet: string;
  date: string;
  gender: 'M' | 'F';
  heatLabel?: string;
  classification?: string;
  distanceMeters?: number;
  course?: string;
  level?: string;
  season: number;
  dryRun: boolean;
  includeMiddleSchool?: boolean;
  includeClub?: boolean;
  includeNon5k?: boolean;
  // Delete the race's existing results before writing. Used by the saved-HTML
  // repair path: a bad capture may have written the right times to the wrong
  // athletes, and re-importing must replace those rows rather than add to them.
  replaceExistingResults?: boolean;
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
    distanceMeters: get('distance') ? Number(get('distance')) : undefined,
    course: get('course'),
    level: get('level') ?? 'invitational',
    season: Number(get('season') ?? new Date(date).getFullYear()),
    dryRun: argv.includes('--dry-run'),
    includeMiddleSchool: argv.includes('--include-middle-school'),
    includeClub: argv.includes('--include-club'),
    includeNon5k: argv.includes('--include-non-5k'),
  };
}

export interface ParsedRow {
  place: number;
  name: string;
  athleticNetAthleteId: string | null;
  school: string;
  athleticNetSchoolId: string | null;
  grade: number | null;
  timeSeconds: number;
}

async function scrapeRows(url: string): Promise<ParsedRow[]> {
  const context = await launchContext();
  const page = await context.newPage();

  try {
    await gotoWithRetry(page, url);
    await sleep(5000); // Angular SPA content renders client-side after navigation

    const rowCount = await page.locator(RESULT_ROW_SELECTOR).count();
    if (rowCount === 0) {
      console.warn(
        `RESULT_ROW_SELECTOR ("${RESULT_ROW_SELECTOR}") matched 0 rows — inspect the live page (visible in the Chrome window that opened) and update the selectors at the top of this file before relying on this.`
      );
    }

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
          // results.grade is CHECK (6..12); keep out-of-range as unknown.
          grade: Number.isFinite(grade) && grade >= 6 && grade <= 12 ? grade : null,
          timeSeconds,
        };
      })
      .filter((r): r is ParsedRow => r !== null);
  } finally {
    await context.close();
  }
}

export interface WriteResultsOutcome {
  written: number;
  skipped?: RaceSkipReason;
}

export interface RunScrapeMeetResult {
  skipped: boolean;
  reason?: RaceSkipReason;
  written: number;
}

function defaultHeatLabel(args: Pick<Args, 'gender' | 'classification'>): string {
  return `${args.gender === 'M' ? 'Boys' : 'Girls'}${args.classification ? ` ${args.classification}` : ''}`;
}

// Shared by scrapeMeet.ts (live-scraped rows), parseSavedHtml.ts, and
// parsePastedResults.ts — all produce the same ParsedRow[] shape and write it
// the same way. args.url is still used even for pasted results when supplied:
// it's what parseMeetAndRaceId reads to get the real Athletic.net meet/race
// IDs for dedup, since a human copying visible results text still has the page
// URL in their address bar.
export async function writeResults(rows: ParsedRow[], args: Omit<Args, 'dryRun'>): Promise<WriteResultsOutcome> {
  const heatLabel = args.heatLabel ?? defaultHeatLabel(args);
  const verdict = evaluateRace(
    { heatLabel, distanceMeters: args.distanceMeters ?? null },
    {
      includeMiddleSchool: args.includeMiddleSchool,
      includeClub: args.includeClub,
      includeNon5k: args.includeNon5k,
    }
  );
  if (!verdict.keep) {
    console.log(`Skipping "${heatLabel}" — ${describeSkipReason(verdict.reason)}.`);
    return { written: 0, skipped: verdict.reason };
  }
  if (rows.length === 0) {
    console.warn('No rows to write for this race — skipping.');
    return { written: 0 };
  }

  const missingIds = rows.filter((r) => !r.athleticNetAthleteId).length;
  if (missingIds > 0) {
    console.warn(
      `${missingIds}/${rows.length} rows had no parseable Athletic.net athlete ID — those athletes will fall back to name-based dedup, which risks merging same-named athletes from different schools.`
    );
  }

  const { meetId: athleticNetMeetId, raceId: athleticNetRaceId } = parseMeetAndRaceId(args.url ?? '');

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
      distanceMeters: verdict.distanceMeters ?? undefined,
    });

    if (args.replaceExistingResults) {
      await db.execute({ sql: `DELETE FROM results WHERE race_id = ?`, args: [raceId] });
      console.log(`Replaced existing results for race #${raceId} (${heatLabel}).`);
    }

    // Sequential (not batched) — each row is a handful of read-then-write
    // upserts, and scrape volume (one race's field) is small enough that
    // the extra round-trips don't matter. See db.ts's file header.
    for (const r of rows) {
      // Registry match decides WA vs. out-of-state. Without this the scraper
      // used to default every school to WA — open invitationals then leaked
      // Oregon/Idaho/Montana teams into WA speed ratings. OOS schools are
      // still stored (meet pages show them with an OOS badge) but never get
      // WA classifications or ratings.
      const isWa = isWaSchoolName(r.school);
      const schoolId = await upsertSchool(db, {
        name: r.school,
        state: isWa ? 'WA' : '',
        athleticNetId: r.athleticNetSchoolId ?? undefined,
      });
      // A combined header like "1B/2B" tells us the schools raced together
      // but not which school is which — keep it on the race, not the school.
      if (isWa && args.classification && !args.classification.includes('/')) {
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
  return { written: rows.length };
}

export async function runScrapeMeet(args: Args): Promise<RunScrapeMeetResult> {
  const heatLabel = args.heatLabel ?? defaultHeatLabel(args);
  const verdict = evaluateRace(
    { heatLabel, distanceMeters: args.distanceMeters ?? null },
    {
      includeMiddleSchool: args.includeMiddleSchool,
      includeClub: args.includeClub,
      includeNon5k: args.includeNon5k,
    }
  );
  if (!verdict.keep) {
    console.log(`Skipping ${args.url} — ${describeSkipReason(verdict.reason)}.`);
    return { skipped: true, reason: verdict.reason, written: 0 };
  }

  console.log(`Scraping ${args.gender === 'M' ? 'boys' : 'girls'} results from ${args.url}`);

  const rows = await scrapeRows(args.url);
  console.log(`Parsed ${rows.length} results.`);
  console.table(rows.slice(0, 10));

  if (args.dryRun) {
    console.log('--dry-run set, not writing to database.');
    return { skipped: false, written: 0 };
  }
  if (rows.length === 0) {
    throw new Error('No rows parsed — check RESULT_ROW_SELECTOR/CELL selectors against the live page before re-running.');
  }

  const outcome = await writeResults(rows, args);
  return { skipped: Boolean(outcome.skipped), reason: outcome.skipped, written: outcome.written };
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
