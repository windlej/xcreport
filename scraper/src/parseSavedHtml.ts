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
//   1. Capture the meet first: `npm run capture:meet -- --url <meet> --file
//      <out.html>` (or `--manifest 2026-meets/manifest.json`). The current
//      site no longer renders a complete /results/all page, so saving that
//      URL only gets the Angular/Cloudflare shell. An individual race page
//      can still be saved manually as "Webpage, Complete".
//   2. Dry-run, then run for real:
//        cd scraper
//        npm run parse:html -- \
//          --file meet.html \
//          --url "https://www.athletic.net/CrossCountry/meet/999999/results/all" \
//          --meet "Central Valley Invitational" --date 2026-08-09 \
//          --course "Plantes Ferry Sports Complex" --level invitational \
//          --season 2026 --dry-run   # drop --dry-run for the real run
//
// Pass --replace to delete a race's existing results before writing. Use it
// to repair a meet whose earlier capture wrote correct times to the wrong
// athletes (an ID/name mismatch); without it, the new rows would sit
// alongside the bad ones.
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
//
// Scope: every race goes through scraper/src/raceFilters.ts, which reads
// data/race-filters.json. Defaults are 5,000 m only and no middle-school or
// club/open/community/exhibition labels. Pass --include-non-5k,
// --include-club, or --include-middle-school only for intentional exceptions.
// No row-level grade filter is applied: an 8th grader running for a
// high-school team in a high-school race is kept.

import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { writeResults, type Args as WriteArgs, type ParsedRow } from './scrapeMeet.js';
import { parseAthleticNetId, parseTimeToSeconds, distanceMetersFromHeader } from './db.js';
import { describeSkipReason, evaluateRace, formatDistance, type RaceSkipReason } from './raceFilters.js';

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
  classification: string | null;
  rows: ExtractedRow[];
}

interface Extracted {
  races: ExtractedRace[];
}

export interface Args extends Omit<WriteArgs, 'gender' | 'heatLabel'> {
  file: string;
  gender?: 'M' | 'F';
  heatLabel?: string;
  includeMiddleSchool: boolean;
  includeClub: boolean;
  includeNon5k: boolean;
}

export interface ParseHtmlResult {
  file: string;
  keptRaces: number;
  keptRows: number;
  skippedRaces: number;
  skippedRows: number;
  writtenRaces: number;
  writtenRows: number;
  dryRun: boolean;
}

interface RaceBlock {
  gender: 'M' | 'F';
  heatLabel: string;
  distanceMeters: number | null;
  classification?: string | null;
  rows: ParsedRow[];
}

interface SkippedRace {
  block: RaceBlock;
  reason: RaceSkipReason;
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
    distanceMeters: get('distance') ? Number(get('distance')) : undefined,
    includeMiddleSchool: argv.includes('--include-middle-school'),
    includeClub: argv.includes('--include-club'),
    includeNon5k: argv.includes('--include-non-5k'),
    replaceExistingResults: argv.includes('--replace'),
    dryRun: argv.includes('--dry-run'),
  };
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
      const RACE_HEADER_RE = /^((?:Men|Women|Boy|Girl)['’]?s?\\s+)?[\\d,.]+\\s*(?:Meters?|Miles?|K|km)\\s+(.+)$/i;
      const genderFromHeaderPhrase = (phrase) => {
        for (const t of phrase.split(/[^A-Za-z]+/)) {
          if (/^(Boys|Boy|Mens|Men)$/i.test(t)) return 'M';
          if (/^(Girls|Girl|Womens|Women)$/i.test(t)) return 'F';
        }
        return null;
      };
      const genderFromSectionHeader = (joined) => {
        const s = joined.trim().toLowerCase().replace(/[’']/g, "'");
        if (!/^(?:men(?:'s|s)?|women(?:'s|s)?|boy(?:'s|s)?|girl(?:'s|s)?)\\s+results\\b/.test(s)) return null;
        return s.startsWith('men') || s.startsWith('boy') ? 'M' : 'F';
      };
      const CLASSIFICATION_RE = /^\\d[AB](?:\\/\\d[AB])?$/i;
      const classificationFromHeaderPhrase = (phrase) => {
        for (const t of phrase.split(/[^A-Za-z0-9/]+/)) {
          if (CLASSIFICATION_RE.test(t)) return t.toUpperCase();
        }
        return null;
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
        if (el.getClientRects && el.getClientRects().length === 0) continue;

        const section = genderFromSectionHeader(text);
        if (section) {
          sectionGender = section;
          current = null;
          usedFallback = false;
          continue;
        }

        // Race headers are short headings/links. Restricting to those avoids
        // matching an ancestor container whose text happens to start with the
        // same distance (the old Angular pages repeated the header text in
        // wrappers and footer video strips).
        const isHeading = el.matches && el.matches('h1,h2,h3,h4,h5,h6');
        const isShortLink = el.matches && el.matches('a') && text.length <= 80;
        if ((isHeading || isShortLink) && text.length <= 160) {
          const headerMatch = text.match(RACE_HEADER_RE);
          if (headerMatch) {
            const genderPrefix = (headerMatch[1] || '').trim();
            const phrase = headerMatch[2].trim();
            const gender = genderFromHeaderPhrase(genderPrefix) || genderFromHeaderPhrase(phrase) || sectionGender || fallback.gender;
            if (gender) {
              races.push({
                gender: gender,
                heatLabel: phrase,
                headerText: text,
                classification: classificationFromHeaderPhrase(phrase),
                rows: [],
              });
              current = races.length - 1;
              continue;
            }
            continue;
          }
        }

        const isLegacyRow = el.matches && el.matches('tr') && el.querySelector('td.athlete-name');
        const isCurrentRow = el.matches && el.matches('div.result-row');
        if (isLegacyRow || isCurrentRow) {
          let placeText = '';
          let gradeText = '';
          let nameA = null;
          let schoolA = null;
          let timeText = '';
          let name = '';
          let school = '';

          if (isLegacyRow) {
            placeText = (el.querySelector('td:nth-child(1)')?.textContent || '').trim();
            gradeText = (el.querySelector('td:nth-child(2)')?.textContent || '').trim();
            nameA = el.querySelector('td.athlete-name a');
            schoolA = el.querySelector('td.td-truncate a');
            timeText = (el.querySelector('td:nth-child(5)')?.textContent || '').trim();
            name = (nameA?.textContent || '').trim();
            school = (schoolA?.textContent || '').trim();
          } else {
            placeText = (el.querySelector('.place-column')?.textContent || '').trim();
            const gradeSpan = [...el.querySelectorAll('.tertiary-content span')]
              .map((s) => (s.textContent || '').trim())
              .find((t) => /^Yr:\\s*\\d+/i.test(t));
            gradeText = gradeSpan ? gradeSpan.replace(/^Yr:\\s*/i, '') : '';
            nameA = el.querySelector('.title a[href*="/athlete/"]') || el.querySelector('.title a');
            schoolA = el.querySelector('.subtitle.team a[href*="/team/"]') || el.querySelector('.subtitle.team a');
            const timeLink = el.querySelector('.secondary .title a[href*="/result/"]');
            timeText = (timeLink?.textContent || el.querySelector('.secondary .title')?.textContent || '').trim();
            name = (nameA?.textContent || el.querySelector('.title')?.textContent || '').trim();
            school = (schoolA?.textContent || el.querySelector('.subtitle.team')?.textContent || '').trim();
          }

          if (!name || !timeText) continue;

          if (current === null && (sectionGender || fallback.gender) && !usedFallback) {
            races.push({
              gender: sectionGender || fallback.gender,
              heatLabel: fallback.heatLabel || 'Unlabeled',
              headerText: '',
              classification: null,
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
  const gradeDigits = row.gradeText.match(/\d+/)?.[0];
  const grade = gradeDigits ? parseInt(gradeDigits, 10) : NaN;
  // results.grade has a CHECK (6..12); an open/college/post-grad entry in
  // an otherwise high-school race must store NULL rather than abort the import.
  const highSchoolGrade = Number.isFinite(grade) && grade >= 6 && grade <= 12 ? grade : null;
  return {
    place,
    name: row.name,
    athleticNetAthleteId: parseAthleticNetId(row.nameHref, 'athlete'),
    school: row.school,
    athleticNetSchoolId: parseAthleticNetId(row.schoolHref, 'team'),
    grade: highSchoolGrade,
    timeSeconds,
  };
}

export async function runParseSavedHtml(args: Args): Promise<ParseHtmlResult> {
  const html = readFileSync(args.file, 'utf-8');
  const extracted = await extractFromHtml(html, { gender: args.gender, heatLabel: args.heatLabel });

  const candidates: RaceBlock[] = [];
  for (const race of extracted.races) {
    const rows = race.rows.map(parseExtractedRow).filter((r): r is ParsedRow => r !== null);
    if (rows.length === 0) continue;
    const headerForDistance = (race.headerText || race.heatLabel).replace(/^(?:Men|Women|Boy|Girl)['’]?s?\s+/i, '');
    const parsedDistance = distanceMetersFromHeader(headerForDistance);
    candidates.push({
      gender: race.gender,
      heatLabel: race.heatLabel,
      distanceMeters: parsedDistance ?? args.distanceMeters ?? null,
      classification: race.classification,
      rows,
    });
  }

  if (candidates.length === 0) {
    throw new Error(
      `No race data recognized in ${args.file}. If it doesn't contain Athletic.net-style race header lines (e.g. "5,000 Meters Boys Varsity"), pass --gender M|F (and optionally --heat-label) so every row is treated as one race. If it is a saved page, re-save it after the results table has fully rendered.`
    );
  }

  const kept: RaceBlock[] = [];
  const skipped: SkippedRace[] = [];
  for (const block of candidates) {
    const verdict = evaluateRace(
      { heatLabel: block.heatLabel, distanceMeters: block.distanceMeters },
      {
        includeMiddleSchool: args.includeMiddleSchool,
        includeClub: args.includeClub,
        includeNon5k: args.includeNon5k,
        fallbackDistanceMeters: args.distanceMeters,
      }
    );
    if (verdict.keep) {
      kept.push({ ...block, distanceMeters: verdict.distanceMeters });
    } else {
      skipped.push({ block, reason: verdict.reason! });
    }
  }

  const skippedRows = skipped.reduce((n, s) => n + s.block.rows.length, 0);
  if (skipped.length > 0) {
    console.log(`Skipped ${skipped.length} race(s) / ${skippedRows} row(s) as out of scope:`);
    console.table(
      skipped.map(({ block, reason }) => ({
        gender: block.gender,
        heatLabel: block.heatLabel,
        distance: formatDistance(block.distanceMeters),
        rows: block.rows.length,
        reason: describeSkipReason(reason),
      }))
    );
  }

  if (kept.length === 0) {
    console.warn(
      `No eligible 5,000 m high-school races left in ${args.file}. Pass --include-non-5k to keep other distances, or --include-club for open/club/exhibition races.`
    );
    return {
      file: args.file,
      keptRaces: 0,
      keptRows: 0,
      skippedRaces: skipped.length,
      skippedRows,
      writtenRaces: 0,
      writtenRows: 0,
      dryRun: args.dryRun,
    };
  }

  console.log(`Found ${kept.length} eligible race(s) in ${args.file}:`);
  console.table(
    kept.map((b) => ({
      gender: b.gender,
      heatLabel: b.heatLabel,
      distanceMeters: b.distanceMeters ?? '',
      rows: b.rows.length,
    }))
  );

  const missingIds = kept.reduce((n, b) => n + b.rows.filter((r) => !r.athleticNetAthleteId).length, 0);
  const totalRows = kept.reduce((n, b) => n + b.rows.length, 0);
  if (missingIds > 0) {
    console.warn(
      `${missingIds}/${totalRows} rows had no parseable Athletic.net athlete ID — those athletes will fall back to name-based dedup. Check that the saved file was a fully-rendered "Webpage, Complete" capture.`
    );
  } else {
    console.log(`All ${totalRows} rows carried Athletic.net athlete IDs — ID-based dedup will be used.`);
  }

  let writtenRaces = 0;
  let writtenRows = 0;
  for (const block of kept) {
    console.log(`\n${block.heatLabel} (${block.gender}) — ${block.rows.length} row(s):`);
    console.table(block.rows.slice(0, 5));

    if (args.dryRun) {
      console.log('--dry-run set, not writing to database.');
      continue;
    }
    const outcome = await writeResults(block.rows, {
      ...args,
      gender: block.gender,
      heatLabel: block.heatLabel,
      classification: block.classification ?? args.classification,
      distanceMeters: block.distanceMeters ?? undefined,
    });
    if (outcome.written > 0) {
      writtenRaces += 1;
      writtenRows += outcome.written;
    }
  }

  return {
    file: args.file,
    keptRaces: kept.length,
    keptRows: totalRows,
    skippedRaces: skipped.length,
    skippedRows,
    writtenRaces,
    writtenRows,
    dryRun: args.dryRun,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  await runParseSavedHtml(args);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}