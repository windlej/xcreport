// scraper/src/parseSavedHtml.ts
//
// Imports a meet's results from a SAVED Athletic.net HTML page (File → Save As
// → "Webpage, Complete" in Chrome/Safari) instead of from a Google Sheets CSV
// or a plain-text paste. Because the saved file keeps every result row's
// hyperlink (athlete name → /athlete/<id>/, school → /team/<id>/), the
// Athletic.net IDs survive intact — no spreadsheet, no FORMULATEXT formulas,
// no time auto-reformatting, and none of the per-row ID misalignment that
// the enriched-CSV path has historically suffered.
//
// Workflow:
//   1. Open the meet's /results/all page in your normal browser, wait for it
//      to fully render, then Save As → "Webpage, Complete" (e.g. meet.html).
//   2. Dry-run, then run for real:
//        cd scraper
//        npm run parse:html -- \
//          --file meet.html \
//          --url "https://www.athletic.net/CrossCountry/meet/999999/results/all" \
//          --meet "Central Valley Invitational" --date 2026-08-09 \
//          --course "Plantes Ferry Sports Complex" --level invitational \
//          --season 2026 --dry-run   # drop --dry-run for the real run
//
// The saved page's rendered DOM is parsed with the same selectors as
// scrapeMeet.ts (tr:has(td.athlete-name), td.athlete-name a, td.td-truncate a,
// place/grade/time by nth-child). Race boundaries come from the same
// distance-prefixed header lines the plain-text parser uses ("5,000 Meters
// Boys Varsity"), so a whole /results/all dump splits into per-race blocks
// automatically. Gender comes from each header (or a "Mens Results"/"Womens
// Results" section divider); pass --gender/--heat-label only if the file has
// no headers at all.
//
// IDs are parsed with parseAthleticNetId from db.ts, exactly like the live
// scraper — so this path produces the same ID-quality rows as scrapeMeet,
// just from a saved snapshot instead of a live (Cloudflare-gated) request.

import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { writeResults, type Args as WriteArgs, type ParsedRow } from './scrapeMeet.js';
import { parseAthleticNetId, parseTimeToSeconds, distanceMetersFromHeader } from './db.js';

interface ExtractedRow {
  placeText: string;
  gradeText: string;
  name: string;
  nameHref: string | null;
  school: string;
  schoolHref: string | null;
  timeText: string;
}

interface ExtractedRace {
  gender: 'M' | 'F';
  heatLabel: string;
  headerText: string;
  rows: ExtractedRow[];
}

interface Extracted {
  races: ExtractedRace[];
}

interface Args extends Omit<WriteArgs, 'gender' | 'heatLabel'> {
  file: string;
  gender?: 'M' | 'F';
  heatLabel?: string;
  includeMiddleSchool: boolean;
}

function parseArgs(argv: string[]): Args {
  const get = (flag: string) => {
    const i = argv.indexOf(`--${flag}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const file = get('file');
  const url = get('url');
  const meet = get('meet');
  const date = get('date');
  if (!file || !url || !meet || !date) {
    console.error('Required: --file <path> --url <url> --meet "<name>" --date YYYY-MM-DD');
    process.exit(1);
  }
  return {
    file,
    url,
    meet,
    date,
    gender: get('gender') as 'M' | 'F' | undefined,
    heatLabel: get('heat-label'),
    classification: get('classification'),
    course: get('course'),
    level: get('level') ?? 'invitational',
    season: Number(get('season') ?? new Date(date).getFullYear()),
    includeMiddleSchool: argv.includes('--include-middle-school'),
    dryRun: argv.includes('--dry-run'),
  };
}

// XCReport is a high-school site — middle-school races are excluded by
// default. They share meet pages with varsity/JV at some invites (e.g.
// Okanogan's "1.5 Miles Middle School") and otherwise inflate athlete
// counts, enrollment history, and rankings with 6th–8th graders.
function isMiddleSchoolRace(label: string): boolean {
  return /\b(middle school|junior high|jr\.? high|ms)\b/i.test(label);
}

const RACE_HEADER_PATTERN = /^[\d,.]+\s*(?:Meters?|Miles?|K|km)\s+(.+)$/i;

function genderFromHeaderPhrase(phrase: string): 'M' | 'F' | null {
  const tokens = phrase.split(/[^A-Za-z]+/);
  for (const t of tokens) {
    if (/^(Boys|Men)$/i.test(t)) return 'M';
    if (/^(Girls|Women)$/i.test(t)) return 'F';
  }
  return null;
}

function genderFromSectionHeader(joined: string): 'M' | 'F' | null {
  const s = joined.trim().toLowerCase().replace(/[’']/g, "'");
  if (!/^(?:men(?:'s|s)?|women(?:'s|s)?|boy(?:'s|s)?|girl(?:'s|s)?)\s+results$/.test(s)) {
    return null;
  }
  return s.startsWith('men') || s.startsWith('boy') ? 'M' : 'F';
}

async function extractFromHtml(html: string, fallback: { gender?: 'M' | 'F'; heatLabel?: string }): Promise<Extracted> {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  try {
    await page.setContent(html, { waitUntil: 'domcontentloaded' });
    const codeBody = `
      const RACE_HEADER_RE = /^[\\d,.]+\\s*(?:Meters?|Miles?|K|km)\\s+(.+)$/i;
      const genderFromHeaderPhrase = (phrase) => {
        for (const t of phrase.split(/[^A-Za-z]+/)) {
          if (/^(Boys|Men)$/i.test(t)) return 'M';
          if (/^(Girls|Women)$/i.test(t)) return 'F';
        }
        return null;
      };
      const genderFromSectionHeader = (joined) => {
        const s = joined.trim().toLowerCase().replace(/[’']/g, "'");
        if (!/^(?:men(?:'s|s)?|women(?:'s|s)?|boy(?:'s|s)?|girl(?:'s|s)?)\\s+results\\b/.test(s)) return null;
        return s.startsWith('men') || s.startsWith('boy') ? 'M' : 'F';
      };

      const races = [];
      let current = null;
      let sectionGender = null;
      let usedFallback = false;

      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
      while (walker.nextNode()) {
        const el = walker.currentNode;
        const text = (el.textContent || '').trim();
        if (!text) continue;

        const section = genderFromSectionHeader(text);
        if (section) {
          sectionGender = section;
          current = null;
          usedFallback = false;
          continue;
        }

        const headerMatch = text.match(RACE_HEADER_RE);
        if (headerMatch) {
          const phrase = headerMatch[1].trim();
          const gender = genderFromHeaderPhrase(phrase) || sectionGender || fallback.gender;
          if (gender) {
            races.push({ gender: gender, heatLabel: phrase, headerText: text, rows: [] });
            current = races.length - 1;
            continue;
          }
          continue;
        }

        if (el.matches && el.matches('tr') && el.querySelector('td.athlete-name')) {
          const placeText = (el.querySelector('td:nth-child(1)')?.textContent || '').trim();
          const gradeText = (el.querySelector('td:nth-child(2)')?.textContent || '').trim();
          const nameA = el.querySelector('td.athlete-name a');
          const schoolA = el.querySelector('td.td-truncate a');
          const timeText = (el.querySelector('td:nth-child(5)')?.textContent || '').trim();
          const name = (nameA?.textContent || '').trim();
          const school = (schoolA?.textContent || '').trim();
          if (!name || !timeText) continue;

          if (current === null && (sectionGender || fallback.gender) && !usedFallback) {
            races.push({
              gender: sectionGender || fallback.gender,
              heatLabel: fallback.heatLabel || 'Unlabeled',
              headerText: '',
              rows: [],
            });
            current = races.length - 1;
            usedFallback = true;
          }
          if (current !== null) {
            races[current].rows.push({
              placeText: placeText,
              gradeText: gradeText,
              name: name,
              nameHref: nameA ? nameA.getAttribute('href') : null,
              school: school,
              schoolHref: schoolA ? schoolA.getAttribute('href') : null,
              timeText: timeText,
            });
          }
        }
      }

      return { races: races };
    `;
    const fn = new Function('fallback', codeBody);
    const extracted = (await page.evaluate(fn as any, { gender: fallback.gender, heatLabel: fallback.heatLabel })) as Extracted;
    return extracted;
  } finally {
    await browser.close();
  }
}

function parseExtractedRow(row: ExtractedRow): ParsedRow | null {
  const timeSeconds = parseTimeToSeconds(row.timeText);
  if (!timeSeconds) return null;
  const place = parseInt(row.placeText.replace(/\D/g, ''), 10);
  if (!Number.isFinite(place)) return null;
  const grade = parseInt(row.gradeText, 10);
  return {
    place,
    name: row.name,
    athleticNetAthleteId: parseAthleticNetId(row.nameHref, 'athlete'),
    school: row.school,
    athleticNetSchoolId: parseAthleticNetId(row.schoolHref, 'team'),
    grade: Number.isFinite(grade) ? grade : null,
    timeSeconds,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const html = readFileSync(args.file, 'utf-8');
  const extracted = await extractFromHtml(html, { gender: args.gender, heatLabel: args.heatLabel });

  const blocks: { gender: 'M' | 'F'; heatLabel: string; distanceMeters?: number; rows: ParsedRow[] }[] = [];
  let skippedMiddleSchool = 0;
  for (const race of extracted.races) {
    if (!args.includeMiddleSchool && isMiddleSchoolRace(race.heatLabel)) {
      skippedMiddleSchool += race.rows.length;
      continue;
    }
    const rows = race.rows.map(parseExtractedRow).filter((r): r is ParsedRow => r !== null);
    if (rows.length === 0) continue;
    const distance = distanceMetersFromHeader(race.headerText || race.heatLabel);
    blocks.push({
      gender: race.gender,
      heatLabel: race.heatLabel,
      distanceMeters: distance ?? undefined,
      rows,
    });
  }

  if (skippedMiddleSchool > 0) {
    console.log(
      `Skipped ${skippedMiddleSchool} middle-school result(s) (default). Pass --include-middle-school to keep them.`
    );
  }

  if (blocks.length === 0) {
    console.error(
      `No race data recognized in ${args.file}. If it doesn't contain Athletic.net-style race header lines (e.g. "5,000 Meters Boys Varsity"), pass --gender M|F (and optionally --heat-label) so every row is treated as one race.`
    );
    process.exit(1);
  }

  console.log(`Found ${blocks.length} race(s) in ${args.file}:`);
  console.table(blocks.map((b) => ({ gender: b.gender, heatLabel: b.heatLabel, distanceMeters: b.distanceMeters ?? '', rows: b.rows.length })));

  const missingIds = blocks.reduce((n, b) => n + b.rows.filter((r) => !r.athleticNetAthleteId).length, 0);
  const totalRows = blocks.reduce((n, b) => n + b.rows.length, 0);
  if (missingIds > 0) {
    console.warn(
      `${missingIds}/${totalRows} rows had no parseable Athletic.net athlete ID — those athletes will fall back to name-based dedup. Check that the saved file was a fully-rendered "Webpage, Complete" capture.`
    );
  } else {
    console.log(`All ${totalRows} rows carried Athletic.net athlete IDs — ID-based dedup will be used.`);
  }

  for (const block of blocks) {
    console.log(`\n${block.heatLabel} (${block.gender}) — ${block.rows.length} row(s):`);
    console.table(block.rows.slice(0, 5));

    if (args.dryRun) {
      console.log('--dry-run set, not writing to database.');
      continue;
    }
    await writeResults(block.rows, {
      ...args,
      gender: block.gender,
      heatLabel: block.heatLabel,
      distanceMeters: block.distanceMeters,
    });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});