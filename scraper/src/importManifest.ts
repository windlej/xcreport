// scraper/src/importManifest.ts
//
// Batch-imports every saved Athletic.net HTML page listed in a manifest.
// Used by .github/workflows/import-html-batch.yml so a season's meets can be
// imported in one run instead of one workflow dispatch per file.
//
// Manifest shape (see 2026-meets/manifest.json):
//   [
//     {
//       "file": "2026-meets/Okanogan Invite 2026 - ... .html",
//       "url": "https://www.athletic.net/CrossCountry/meet/277823/results/all",
//       "meet": "Okanogan Invite",
//       "date": "2026-09-15",
//       "course": "Okanogan Valley Golf Course",
//       "level": "invitational",
//       "season": 2026
//     }
//   ]
//
// `file` is relative to the scraper/ directory. dry-run mode parses and
// filters everything but writes nothing.
//
// Resume/partial runs:
//   npm run import:manifest -- --start 6             # skip the first 6 entries
//   npm run import:manifest -- --start 6 --limit 3   # import three, then stop
//   npm run import:manifest -- --only "District 6"   # one matching meet

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runParseSavedHtml, type Args as ParseHtmlArgs } from './parseSavedHtml.js';

interface ManifestEntry {
  file: string;
  url: string;
  meet: string;
  date: string;
  course?: string;
  level?: string;
  season?: number;
  classification?: string;
  includeNon5k?: boolean;
  includeClub?: boolean;
  includeMiddleSchool?: boolean;
  notes?: string;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRAPER_DIR = path.join(__dirname, '..');
const DEFAULT_MANIFEST = path.join(SCRAPER_DIR, '2026-meets/manifest.json');

function parseArgs(argv: string[]) {
  const get = (flag: string) => {
    const i = argv.indexOf(`--${flag}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const manifest = get('manifest');
  const start = get('start');
  const limit = get('limit');
  return {
    manifest: manifest
      ? path.isAbsolute(manifest)
        ? manifest
        : path.resolve(SCRAPER_DIR, manifest)
      : DEFAULT_MANIFEST,
    start: start != null ? Number(start) : undefined,
    limit: limit != null ? Number(limit) : undefined,
    only: get('only'),
    dryRun: argv.includes('--dry-run'),
    includeMiddleSchool: argv.includes('--include-middle-school'),
    includeClub: argv.includes('--include-club'),
    includeNon5k: argv.includes('--include-non-5k'),
  };
}

function readManifest(manifestPath: string): ManifestEntry[] {
  const raw = JSON.parse(readFileSync(manifestPath, 'utf-8'));
  if (!Array.isArray(raw)) throw new Error(`${manifestPath} must contain a JSON array of meet entries.`);
  return raw as ManifestEntry[];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!existsSync(args.manifest)) {
    throw new Error(`Manifest not found: ${args.manifest}`);
  }
  let entries = readManifest(args.manifest);
  if (args.only) {
    const needle = args.only.toLowerCase();
    entries = entries.filter((entry) => `${entry.meet} ${entry.file}`.toLowerCase().includes(needle));
  }
  if (args.start != null) entries = entries.slice(Math.max(0, args.start));
  if (args.limit != null) entries = entries.slice(0, Math.max(0, args.limit));
  if (entries.length === 0) {
    console.log(`${args.manifest} has no matching entries — nothing to import.`);
    return;
  }

  console.log(
    `Importing ${entries.length} saved HTML file(s) from ${args.manifest}${args.dryRun ? ' (dry run)' : ''}...`
  );

  let importedFiles = 0;
  let skippedFiles = 0;
  let failedFiles = 0;
  let importedRaces = 0;
  let importedRows = 0;

  for (const [index, entry] of entries.entries()) {
    console.log(`\n${'='.repeat(70)}`);
    console.log(`[${index + 1}/${entries.length}] ${entry.meet}`);
    console.log(`${'='.repeat(70)}`);

    const htmlArgs: ParseHtmlArgs = {
      file: path.isAbsolute(entry.file) ? entry.file : path.resolve(SCRAPER_DIR, entry.file),
      url: entry.url,
      meet: entry.meet,
      date: entry.date,
      course: entry.course,
      level: entry.level ?? 'invitational',
      season: entry.season ?? new Date(entry.date).getFullYear(),
      classification: entry.classification,
      includeMiddleSchool: args.includeMiddleSchool || Boolean(entry.includeMiddleSchool),
      includeClub: args.includeClub || Boolean(entry.includeClub),
      includeNon5k: args.includeNon5k || Boolean(entry.includeNon5k),
      dryRun: args.dryRun,
    };

    try {
      const result = await runParseSavedHtml(htmlArgs);
      if (result.keptRaces === 0) {
        skippedFiles += 1;
        console.log(`[skip] ${entry.file} — no eligible races.`);
      } else {
        importedFiles += 1;
        importedRaces += result.dryRun ? result.keptRaces : result.writtenRaces;
        importedRows += result.dryRun ? result.keptRows : result.writtenRows;
        console.log(
          `[ok] ${entry.file} — ${result.keptRaces} race(s), ${result.keptRows} row(s)` +
            (result.dryRun ? ' (dry run)' : '')
        );
      }
    } catch (err) {
      failedFiles += 1;
      console.error(`[FAILED] ${entry.file}: ${err instanceof Error ? err.message : err}`);
    }
  }

  const action = args.dryRun ? 'processed' : 'imported';
  console.log(`\n${'='.repeat(70)}`);
  console.log(
    `Manifest summary: ${importedFiles} file(s) ${action}, ${skippedFiles} skipped (no eligible races), ` +
      `${failedFiles} failed, ${importedRaces} race(s), ${importedRows} row(s).`
  );
  if (failedFiles > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
