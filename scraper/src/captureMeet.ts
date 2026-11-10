// scraper/src/captureMeet.ts
//
// Captures a meet's results from Athletic.net's own JSON API into a
// saved-HTML file that the normal `parse:html` / import-html workflow can
// read. This exists because the current Athletic.net site no longer renders
// a complete `/results/all` page: saving that URL produces the Angular /
// Cloudflare shell with zero result rows. The per-race API still returns the
// full field, so this tool writes a compact offline snapshot instead.
//
// The generated file uses the same table markup the old saved `/results/all`
// pages used (h4 "Mens/Womens Results" dividers + h5 race headers + a
// td.athlete-name table), so no special importer path is needed.
//
// Usage:
//   npm run capture:meet -- \
//     --url "https://www.athletic.net/CrossCountry/meet/272274" \
//     --file "2026-meets/Fort Steilacoom Invitational 2026 - Results - Cross Country Meet.html"
//
//   npm run capture:manifest -- --manifest 2026-meets/manifest.json
//   npm run capture:manifest -- --manifest 2026-meets/manifest.json --force
//
// Batch mode skips entries whose file already contains result rows unless
// --force is passed. Use --delay-ms to pace the API calls (default 1000).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchContext, gotoWithRetry, sleep } from './browser.js';
import { distanceMetersFromHeader } from './db.js';
import type { Page } from 'playwright';

interface ManifestEntry {
  file: string;
  url: string;
  meet: string;
  date: string;
  course?: string;
  level?: string;
  season?: number;
}

interface XcDivision {
  IDMeetDiv: number;
  Gender: 'M' | 'F' | 'B' | string;
  DivName: string;
  Division: string;
  DistanceDisplay: string;
  Meters: number;
  Result: number;
}

interface MeetData {
  meet: {
    ID: number;
    Name: string;
    MeetDate: string;
  };
  xcDivisions: XcDivision[] | null;
  jwtMeet?: string;
}

interface ApiResultRow {
  Place: number | string;
  AthleteID: number;
  FirstName: string;
  LastName: string;
  Grade: string;
  TeamID: number;
  SchoolName: string;
  Result: string;
  Exhibition: boolean;
  Official?: number;
}

interface ResultsData {
  resultsXC: ApiResultRow[] | null;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRAPER_DIR = path.join(__dirname, '..');
const DEFAULT_MANIFEST = path.join(SCRAPER_DIR, '2026-meets/manifest.json');

function parseArgs(argv: string[]) {
  const get = (flag: string) => {
    const i = argv.indexOf(`--${flag}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const url = get('url');
  const file = get('file');
  const manifest = get('manifest');
  if (!manifest && (!url || !file)) {
    console.error(
      'Required: --url <athletic.net meet url> --file <output html>, or --manifest <path>'
    );
    process.exit(1);
  }
  return {
    url,
    file,
    manifest,
    force: argv.includes('--force'),
    delayMs: Number(get('delay-ms') ?? 1000),
  };
}

function resolvePath(p: string): string {
  return path.isAbsolute(p) ? p : path.resolve(SCRAPER_DIR, p);
}

function meetIdFromUrl(url: string): string {
  const m = url.match(/\/meet\/(\d+)/);
  if (!m) throw new Error(`Couldn't find a meet ID in ${url}`);
  return m[1];
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function heatLabelFor(division: XcDivision): string {
  if (division.Division) return division.Division.trim();
  return division.DivName.replace(/^[\d,.]+\s*(?:Meters?|Miles?|K|km)\s+/i, '').trim() || 'Varsity';
}

function headerTextFor(division: XcDivision): string {
  const distance = division.DistanceDisplay || `${division.Meters} Meters`;
  return `${distance} ${heatLabelFor(division)}`.trim();
}

async function getMeetData(page: Page, meetId: string): Promise<MeetData> {
  return page.evaluate(async (id) => {
    const res = await fetch(`/api/v1/Meet/GetMeetData?meetId=${id}&sport=xc`, {
      headers: { accept: 'application/json, text/plain, */*' },
    });
    if (!res.ok) throw new Error(`GetMeetData HTTP ${res.status}`);
    return res.json();
  }, meetId);
}

async function getResults(page: Page, divId: number, jwt: string | undefined): Promise<ResultsData> {
  return page.evaluate(
    async ({ divId, jwt }) => {
      const res = await fetch('/api/v1/Meet/GetResultsData3', {
        method: 'POST',
        headers: {
          accept: 'application/json, text/plain, */*',
          'content-type': 'application/json',
          'anet-appinfo': 'web:web:0:480',
          ...(jwt ? { anettokens: jwt } : {}),
        },
        body: JSON.stringify({ divId }),
      });
      if (!res.ok) throw new Error(`GetResultsData3 HTTP ${res.status}`);
      return res.json();
    },
    { divId, jwt }
  );
}

function fileAlreadyHasResults(file: string): boolean {
  if (!existsSync(file)) return false;
  const html = readFileSync(file, 'utf-8');
  return /class="[^"]*\bathlete-name\b[^"]*"/.test(html) || /class="[^"]*\bresult-row\b[^"]*"/.test(html);
}

async function captureMeet(
  page: Page,
  meetUrl: string,
  outputFile: string,
  delayMs: number
): Promise<{ divisions: number; rows: number; skippedDivisions: number }> {
  const meetId = meetIdFromUrl(meetUrl);

  // The API is same-origin only, so the tab must already be on athletic.net.
  // One navigation at startup is enough; per-meet page loads are slow and
  // more likely to trip Cloudflare.
  let meetData: MeetData;
  try {
    meetData = await getMeetData(page, meetId);
  } catch (err) {
    if (!/HTTP 403/.test(String(err))) throw err;
    await gotoWithRetry(page, `https://www.athletic.net/CrossCountry/meet/${meetId}/info`);
    await sleep(1500);
    meetData = await getMeetData(page, meetId);
  }
  const divisions = meetData.xcDivisions ?? [];
  if (divisions.length === 0) throw new Error(`No xcDivisions returned for meet ${meetId}`);

  const blocks: string[] = [];
  let capturedDivisions = 0;
  let capturedRows = 0;
  let skippedDivisions = 0;

  for (const division of divisions) {
    if (division.Gender !== 'M' && division.Gender !== 'F') {
      skippedDivisions += 1;
      continue;
    }
    if (!division.Result) {
      skippedDivisions += 1;
      continue;
    }

    const data = await getResults(page, division.IDMeetDiv, meetData.jwtMeet);
    const rows = (data.resultsXC ?? []).filter(
      (r) =>
        !r.Exhibition &&
        r.Official !== 0 &&
        r.FirstName?.trim() &&
        r.LastName?.trim() &&
        r.Result?.trim() &&
        r.SchoolName?.trim() &&
        r.TeamID
    );
    if (rows.length === 0) {
      skippedDivisions += 1;
      continue;
    }

    const headerText = headerTextFor(division);
    // Keep the parser's distance detection happy even if Athletic.net's
    // DistanceDisplay is missing and we had to synthesize it.
    const distance = distanceMetersFromHeader(headerText);
    if (distance == null) {
      console.warn(`  WARN: no distance token in header ${JSON.stringify(headerText)} for div ${division.IDMeetDiv}`);
    }

    const raceUrl = `https://www.athletic.net/CrossCountry/meet/${meetId}/results/${division.IDMeetDiv}`;
    const tableRows = rows
      .map((r) => {
        const name = `${r.FirstName} ${r.LastName}`.trim();
        return [
          '      <tr>',
          `        <td>${escapeHtml(r.Place)}</td>`,
          `        <td>${escapeHtml(r.Grade || '')}</td>`,
          `        <td class="athlete-name"><a href="/athlete/${escapeHtml(r.AthleteID)}/cross-country">${escapeHtml(name)}</a></td>`,
          '        <td></td>',
          `        <td>${escapeHtml(r.Result)}</td>`,
          '        <td></td>',
          `        <td class="td-truncate"><a href="/team/${escapeHtml(r.TeamID)}/cross-country">${escapeHtml(r.SchoolName)}</a></td>`,
          '      </tr>',
        ].join('\n');
      })
      .join('\n');

    blocks.push(
      [
        `<h4>${division.Gender === 'M' ? 'Mens' : 'Womens'} Results</h4>`,
        `<h5><a href="${escapeHtml(raceUrl)}">${escapeHtml(headerText)}</a></h5>`,
        '<table>',
        '  <tbody>',
        tableRows,
        '  </tbody>',
        '</table>',
      ].join('\n')
    );

    capturedDivisions += 1;
    capturedRows += rows.length;
    console.log(
      `  captured ${division.Gender} ${headerText} — ${rows.length} row(s)` +
        (distance != null && distance !== 5000 ? ` [non-5K: ${distance}m]` : '')
    );

    if (delayMs > 0) await sleep(delayMs);
  }

  const html = [
    '<!DOCTYPE html>',
    '<html>',
    '<head><meta charset="utf-8"><title>' + escapeHtml(meetData.meet.Name.trim()) + ' - Results</title></head>',
    '<body>',
    ...blocks,
    '</body>',
    '</html>',
    '',
  ].join('\n');

  mkdirSync(path.dirname(outputFile), { recursive: true });
  writeFileSync(outputFile, html, 'utf-8');
  console.log(
    `Wrote ${outputFile} — ${capturedDivisions} division(s), ${capturedRows} row(s)` +
      (skippedDivisions ? `, skipped ${skippedDivisions} division(s)` : '')
  );
  return { divisions: capturedDivisions, rows: capturedRows, skippedDivisions };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const entries: ManifestEntry[] = args.manifest
    ? JSON.parse(readFileSync(resolvePath(args.manifest), 'utf-8'))
    : [{ file: args.file!, url: args.url!, meet: '', date: '' }];

  const context = await launchContext();
  const page = await context.newPage();
  // Establish an athletic.net origin/cookie context for same-origin API calls.
  await gotoWithRetry(page, 'https://www.athletic.net/CrossCountry/');
  let captured = 0;
  let skipped = 0;
  let failed = 0;

  try {
    for (const [index, entry] of entries.entries()) {
      const outputFile = resolvePath(entry.file);
      console.log(`\n[${index + 1}/${entries.length}] ${entry.meet || entry.url}`);
      if (!args.force && fileAlreadyHasResults(outputFile)) {
        console.log(`[skip] ${entry.file} already has rendered result rows (use --force to overwrite)`);
        skipped += 1;
        continue;
      }
      try {
        await captureMeet(page, entry.url, outputFile, args.delayMs);
        captured += 1;
      } catch (err) {
        failed += 1;
        console.error(`[FAILED] ${entry.file}: ${err instanceof Error ? err.message : err}`);
      }
    }
  } finally {
    await context.close();
  }

  console.log(`\nCapture summary: ${captured} captured, ${skipped} skipped, ${failed} failed.`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
