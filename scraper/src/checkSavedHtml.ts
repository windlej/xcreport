// scraper/src/checkSavedHtml.ts
//
// Preflight for the saved-HTML import path. A "Webpage, Complete" capture
// taken before the Angular results table renders looks like a normal page but
// contains zero result rows; importing it fails with "No race data
// recognized". This catches that before a production workflow run.
//
// Usage (from scraper/):
//   npm run check:html
//   npm run check:html -- --manifest 2026-meets/manifest.json
//   npm run check:html -- --file "2026-meets/Some Meet.html"
//
// Exit code is 1 if any listed file is missing or contains no result rows.

import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

interface ManifestEntry {
  file: string;
  url?: string;
  meet?: string;
  date?: string;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRAPER_DIR = path.join(__dirname, '..');
const DEFAULT_MANIFEST = path.join(SCRAPER_DIR, '2026-meets/manifest.json');

const ROW_PATTERN = /class="[^"]*\bathlete-name\b[^"]*"/g;
const HEADER_PATTERN = />\s*[\d,.]+\s*(?:Meters?|Miles?|K|km)\s+[^<]{1,120}</gi;

function parseArgs(argv: string[]) {
  const get = (flag: string) => {
    const i = argv.indexOf(`--${flag}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const manifest = get('manifest');
  const file = get('file');
  return { manifest, file };
}

function readManifest(manifestPath: string): ManifestEntry[] {
  const raw = JSON.parse(readFileSync(manifestPath, 'utf-8'));
  if (!Array.isArray(raw)) throw new Error(`${manifestPath} must contain a JSON array of meet entries.`);
  return raw as ManifestEntry[];
}

function checkFile(file: string) {
  if (!existsSync(file)) {
    return { file, status: 'FAIL', sizeKb: 0, rows: 0, headers: 0, note: 'file not found' };
  }
  const html = readFileSync(file, 'utf-8');
  const rows = (html.match(ROW_PATTERN) || []).length;
  const headers = (html.match(HEADER_PATTERN) || []).length;
  const sizeKb = Math.round(statSync(file).size / 1024);
  const ok = rows > 0;
  let note = '';
  if (!ok) {
    note = 'no rendered result rows — re-capture with npm run capture:manifest';
  } else if (headers === 0) {
    note = 'rows present but no race headers — pass --gender/--heat-label/--distance';
  }
  return {
    file,
    status: ok ? 'PASS' : 'FAIL',
    sizeKb,
    rows,
    headers,
    note,
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const manifestPath = args.manifest
    ? path.isAbsolute(args.manifest)
      ? args.manifest
      : path.resolve(SCRAPER_DIR, args.manifest)
    : DEFAULT_MANIFEST;
  const resolveFile = (file: string) => (path.isAbsolute(file) ? file : path.resolve(SCRAPER_DIR, file));
  const files = args.file
    ? [resolveFile(args.file)]
    : readManifest(manifestPath).map((entry) => resolveFile(entry.file));

  if (files.length === 0) {
    console.error(`${manifestPath} has no entries.`);
    process.exit(1);
  }

  console.log(`Checking ${files.length} saved HTML file(s)...`);
  const results = files.map(checkFile);
  console.table(
    results.map((r) => ({
      status: r.status,
      file: path.basename(r.file),
      sizeKb: r.sizeKb,
      rows: r.rows,
      headers: r.headers,
      note: r.note,
    }))
  );

  const failures = results.filter((r) => r.status === 'FAIL');
  if (failures.length > 0) {
    console.error(
      `\n${failures.length}/${results.length} file(s) are not importable. Re-capture with ` +
        `npm run capture:manifest -- --manifest 2026-meets/manifest.json ` +
        `(or re-save an individual race page as "Webpage, Complete").`
    );
    process.exit(1);
  }
  console.log(`\nAll ${results.length} file(s) look importable.`);
}

main();
