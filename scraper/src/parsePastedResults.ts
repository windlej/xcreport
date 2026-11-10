// scraper/src/parsePastedResults.ts
//
// Tier-2 fallback for when a results page won't render for the automated
// scraper: a human copies the visible results text straight out of their
// own browser and pastes it into a plain text file; this parses that text
// into the same ParsedRow[] shape scrapeMeet.ts produces from live DOM
// scraping, then writes it through the exact same upsert pipeline
// (writeResults, in scrapeMeet.ts) — zero bot-protection risk, since
// nothing here touches Athletic.net at all.
//
// Verified against a real "/results/all" copy-paste (GSL #1 G-Prep & Mead
// @ CV, meet 265668) — that view dumps every race in the meet as one blob,
// e.g.:
//   5,000 Meters Boys Varsity
//   Official Team Scores
//   1.	Mead	28
//   2.	Gonzaga Prep	37
//   1.	9	Miro Parr-Coffin		15:25.85		Gonzaga Prep
//   2.	12	Zach Frazier		15:50.98		Gonzaga Prep
//   ...
//   5,000 Meters Boys Junior Varsity
//   ...
// Rows are tab-separated (place, grade, name, [blank], time, [blank],
// school, [blank]) — the blank tab-separated slots are just empty columns
// on the real page and get filtered out. This parser splits on the
// distance-prefixed race header lines ("5,000 Meters Boys Varsity") to
// handle a whole meet's worth of races in one paste, deriving gender +
// heat label from each header; "Official Team Scores" lines and the team
// total rows above each individual-result section have no time field and
// are ignored automatically.
//
// IMPORTANT LIMITATION: copy-pasted text has no href attributes, so every
// row from this path has athleticNetAthleteId/athleticNetSchoolId = null.
// upsertSchool/upsertAthlete fall back to name/slug matching for these
// rows — for the 36 schools already pre-seeded via seedTeams.ts this still
// resolves correctly (they already exist with a real athletic_net_id, and
// slugify(name) matches the existing row), but athletes have no such
// pre-seeded registry, so every pasted-in athlete is matched by name only.
// That's exactly the transfer/reclassification ambiguity the ID-based
// design was meant to avoid — use this as a fallback for pages that won't
// load any other way, not a routine primary import path.
//
// Also: a "/results/all" URL has no per-race ID in it (parseMeetAndRaceId
// only extracts the meet ID from that URL shape), so races parsed here
// dedupe via upsertRace's (meet_id, gender, heat_label) fallback instead
// of a race-specific Athletic.net ID — which is fine, and exactly what
// that fallback path is for.
//
// Usage:
//   npm run parse:pasted -- --file results.txt \
//     --url "https://www.athletic.net/CrossCountry/meet/265668/results/all" \
//     --meet "GSL #1 G-Prep & Mead @ CV" --date 2025-09-24 \
//     --course "Plantes Ferry Sports Complex" --level league --season 2025 \
//     [--classification 4A] [--dry-run]
//
// --gender/--heat-label are optional overrides, only used as a fallback
// when no race header line is found anywhere in the file (e.g. someone
// pastes a single race's rows without Athletic.net's own header text) —
// normally gender, heat label, and classification (4A, 1B/2B) come from
// each race's header line.
//
// Scope: races go through scraper/src/raceFilters.ts (data/race-filters.json).
// Defaults are 5,000 m only and no middle-school or club/open/community/
// exhibition labels; pass --distance 5000 for a no-header single race, or
// the --include-* flags for an intentional exception.

import { readFileSync } from 'node:fs';
import { writeResults, type Args as WriteArgs, type ParsedRow } from './scrapeMeet.js';
import { parseTimeToSeconds, distanceMetersFromHeader } from './db.js';
import { describeSkipReason, evaluateRace, formatDistance, type RaceSkipReason } from './raceFilters.js';

interface Args extends Omit<WriteArgs, 'gender' | 'heatLabel'> {
  file: string;
  gender?: 'M' | 'F';
  heatLabel?: string;
  includeMiddleSchool: boolean;
  includeClub: boolean;
  includeNon5k: boolean;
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
    dryRun: argv.includes('--dry-run'),
  };
}

const TIME_PATTERN = /^\d{1,2}:\d{2}(?:\.\d{1,2})?$/;
const GRADE_PATTERN = /^(6|7|8|9|10|11|12)$/;
const PLACE_PATTERN = /^\d{1,4}(?:st|nd|rd|th)?\.?$/;
// e.g. "5,000 Meters Boys Varsity", "3 Miles Girls Junior Varsity"
const RACE_HEADER_PATTERN = /^[\d,.]+\s*(?:Meters?|Miles?|K|km)\s+(.+)$/i;

function splitFields(line: string): string[] {
  return line
    .split(/\t| {2,}/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// Best-effort: finds the time field (unambiguous pattern), then the place
// and grade fields (small, distinctively-shaped numbers), and treats
// whatever's left as [name, ...school words] in that order — Athletic.net's
// usual column order. Doesn't try to be clever beyond that; a line that
// doesn't fit (team-score rows, section headers, blank lines) is skipped
// rather than guessed at.
function parseRow(fields: string[]): ParsedRow | null {
  if (fields.length < 3) return null;

  const timeIdx = fields.findIndex((f) => TIME_PATTERN.test(f));
  if (timeIdx === -1) return null;
  const timeSeconds = parseTimeToSeconds(fields[timeIdx]);
  if (!timeSeconds) return null;

  const remaining = fields.filter((_, i) => i !== timeIdx);

  const placeIdx = remaining.findIndex((f) => PLACE_PATTERN.test(f));
  if (placeIdx === -1) return null;
  const place = parseInt(remaining[placeIdx], 10);
  remaining.splice(placeIdx, 1);

  const gradeIdx = remaining.findIndex((f) => GRADE_PATTERN.test(f));
  const grade = gradeIdx >= 0 ? parseInt(remaining[gradeIdx], 10) : null;
  if (gradeIdx >= 0) remaining.splice(gradeIdx, 1);

  if (remaining.length < 2) return null;
  const [name, ...schoolParts] = remaining;
  const school = schoolParts.join(' ');
  if (!name || !school) return null;

  return {
    place,
    name,
    athleticNetAthleteId: null,
    school,
    athleticNetSchoolId: null,
    grade,
    timeSeconds,
  };
}

interface RaceBlock {
  gender: 'M' | 'F';
  heatLabel: string;
  distanceMeters?: number;
  classification?: string | null;
  rows: ParsedRow[];
}

const CLASSIFICATION_PATTERN = /^\d[AB](?:\/\d[AB])?$/i;

function classificationFromHeaderPhrase(phrase: string): string | null {
  for (const token of phrase.split(/[^A-Za-z0-9/]+/)) {
    if (CLASSIFICATION_PATTERN.test(token)) return token.toUpperCase();
  }
  return null;
}

function genderFromHeaderPhrase(phrase: string): 'M' | 'F' | null {
  // Real race headers don't always START with the gender — state/district
  // races prefix it with a classification, e.g. "5,000 Meters 1B Boys",
  // "5,000 Meters 1B/2B Girls". Scan for a gender token anywhere (the
  // classification digit/letter groups never contain one). "2.1 Miles
  // Unified Exhibition - Coed" has no gender token and returns null.
  const tokens = phrase.split(/[^A-Za-z]+/);
  for (const t of tokens) {
    if (/^(Boys|Men)$/i.test(t)) return 'M';
    if (/^(Girls|Women)$/i.test(t)) return 'F';
  }
  return null;
}

// Athletic.net groups each gendered half of a "/results/all" page under a
// section divider ("Mens Results"/"Womens Results"); the race headers that
// follow ("5,000 Meters Varsity") carry no Boys/Girls token of their own.
// Also accepts the possessive/apostrophe variants and Boys/Girls. Returns
// null for anything else.
function genderFromSectionHeader(joined: string): 'M' | 'F' | null {
  const s = joined.trim().toLowerCase().replace(/[’']/g, "'");
  if (!/^(?:men(?:'s|s)?|women(?:'s|s)?|boy(?:'s|s)?|girl(?:'s|s)?)\s+results$/.test(s)) {
    return null;
  }
  return s.startsWith('men') || s.startsWith('boy') ? 'M' : 'F';
}

// Splits a pasted multi-race dump (e.g. a "/results/all" page) into one
// block per race, using Athletic.net's own distance-prefixed header lines
// to detect race boundaries and derive gender/heat label. Falls back to
// treating the whole file as a single block (using --gender/--heat-label)
// when no header line is recognized.
function splitIntoRaceBlocks(
  text: string,
  fallback: { gender?: 'M' | 'F'; heatLabel?: string; distanceMeters?: number }
): RaceBlock[] {
  const lines = text.split('\n');
  const blocks: RaceBlock[] = [];
  let current: RaceBlock | null = null;
  let usedFallback = false;
  let sectionGender: 'M' | 'F' | null = null;

  for (const line of lines) {
    const joined = line.trim();
    const section = genderFromSectionHeader(joined);
    if (section) {
      // Athletic.net section divider between gendered halves of the meet.
      sectionGender = section;
      current = null;
      usedFallback = false;
      continue;
    }
    const headerMatch = joined.match(RACE_HEADER_PATTERN);
    if (headerMatch) {
      const phrase = headerMatch[1].trim();
      const gender = genderFromHeaderPhrase(phrase) ?? sectionGender;
      if (gender) {
        current = {
          gender,
          heatLabel: phrase,
          classification: classificationFromHeaderPhrase(phrase),
          rows: [],
        };
        const distance = distanceMetersFromHeader(joined);
        if (distance != null) current.distanceMeters = distance;
        blocks.push(current);
        continue;
      }
    }

    const row = parseRow(splitFields(line));
    if (!row) continue;

    // No header seen yet (or ever) but we already have a data row — bucket
    // it into one fallback block using the CLI-supplied gender/heat label
    // (or the current section's gender when a divider set it), created once
    // on first use.
    if (!current && (sectionGender ?? fallback.gender) && !usedFallback) {
      current = {
        gender: sectionGender ?? fallback.gender!,
        heatLabel: fallback.heatLabel ?? 'Unlabeled',
        distanceMeters: fallback.distanceMeters,
        classification: null,
        rows: [],
      };
      blocks.push(current);
      usedFallback = true;
    }
    current?.rows.push(row);
  }

  return blocks.filter((b) => b.rows.length > 0);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const text = readFileSync(args.file, 'utf-8');
  const parsedBlocks = splitIntoRaceBlocks(text, {
    gender: args.gender,
    heatLabel: args.heatLabel,
    distanceMeters: args.distanceMeters,
  });

  if (parsedBlocks.length === 0) {
    console.error(
      `No race data recognized in ${args.file}. If it doesn't contain an Athletic.net-style race header line (e.g. "5,000 Meters Boys Varsity"), pass --gender M|F (and optionally --heat-label) so every row is treated as one race.`
    );
    process.exit(1);
  }

  const kept: RaceBlock[] = [];
  const skipped: { block: RaceBlock; reason: RaceSkipReason }[] = [];
  for (const block of parsedBlocks) {
    const verdict = evaluateRace(
      { heatLabel: block.heatLabel, distanceMeters: block.distanceMeters ?? null },
      {
        includeMiddleSchool: args.includeMiddleSchool,
        includeClub: args.includeClub,
        includeNon5k: args.includeNon5k,
        fallbackDistanceMeters: args.distanceMeters,
      }
    );
    if (verdict.keep) kept.push({ ...block, distanceMeters: verdict.distanceMeters ?? undefined });
    else skipped.push({ block, reason: verdict.reason! });
  }

  if (skipped.length > 0) {
    const skippedRows = skipped.reduce((n, s) => n + s.block.rows.length, 0);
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
    return;
  }

  console.log(`Found ${kept.length} eligible race(s) in ${args.file}:`);
  console.table(
    kept.map((b) => ({ gender: b.gender, heatLabel: b.heatLabel, distanceMeters: b.distanceMeters ?? '', rows: b.rows.length }))
  );
  console.warn(
    'Pasted rows carry no Athletic.net athlete/school IDs — athletes are matched by name only for this import, which risks merging same-named athletes from different schools. Prefer the live scraper when it works; use this as a fallback.'
  );

  for (const block of kept) {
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
      classification: block.classification ?? args.classification,
      distanceMeters: block.distanceMeters,
    });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
