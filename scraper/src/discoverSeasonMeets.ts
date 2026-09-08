// scraper/src/discoverSeasonMeets.ts
//
// Lists every season ahead of time for a roster of teams via Athletic.net's
// open iCal calendar feed instead of scraping rendered pages:
//
//   https://www.athletic.net/CrossCountry/Print/ical.ashx?SchoolID={id}&S={season}
//
// Unlike the team results-grid pages (and their backing API, which 403s
// without Angular's internal request interceptor), the iCal endpoint is
// open to plain HTTP with no browser needed, and it returns every meet the
// team has on its calendar with a date and a meet URL. Because the season
// calendar is per team, the loop below covers each team in a registry file
// (see teams/spokane-area.json) and unions the results by meet URL — a team
// that runs the same meet appears once with all its attending schools.
//
// Events whose summary contains "CANCELED:" are skipped.
//
// This is a discovery/listing tool only — it does not write to the
// database. Distances aren't known until results exist, so the optional
// --csv output leaves `type` blank; fill it in after results land.
//
// Usage:
//   npm run discover:season-meets -- --file teams/spokane-area.json --season 2026
//   # + --csv importer/examples/spokane-2026-meets.csv to also write the list

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { URL, pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ICAL_URL = 'https://www.athletic.net/CrossCountry/Print/ical.ashx';
const REQUEST_DELAY_MS = 1000;
const REQUEST_TIMEOUT_MS = 20000;

interface RegistryEntry {
  athleticNetId: string;
  name: string;
  classification: string;
  league?: string;
}

interface MeetRow {
  date: string;
  meet: string;
  url: string;
  teams: Set<string>;
}

function parseArgs(argv: string[]) {
  const get = (flag: string) => {
    const i = argv.indexOf(`--${flag}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const file = get('file');
  const season = Number(get('season'));
  if (!file || !Number.isFinite(season)) {
    console.error('Required: --file <path relative to scraper/> --season <year>, e.g. npm run discover:season-meets -- --file teams/spokane-area.json --season 2026');
    process.exit(1);
  }
  return { file: file!, season, csv: get('csv') };
}

// .ics files fold long lines: a line starting with a space/tab continues
// the previous line. Unfold them before the BEGIN:VEVENT/END:VEVENT split.
export function unfoldIcal(text: string): string {
  const lines = text.split(/\r?\n/);
  const unfolded: string[] = [];
  for (const line of lines) {
    if (/^[ \t]/.test(line) && unfolded.length > 0) {
      unfolded[unfolded.length - 1] += line.slice(1);
    } else {
      unfolded.push(line);
    }
  }
  return unfolded.join('\n');
}

async function fetchIcal(schoolId: string, season: number): Promise<string> {
  const url = new URL(ICAL_URL);
  url.searchParams.set('SchoolID', schoolId);
  url.searchParams.set('S', String(season));
  const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

interface IcalEvent {
  date: string;
  summary: string;
  description: string;
}

// Parses the unfolded calendar text into VEVENTs, extracting date/name/URL
// and dropping canceled events.
export function parseCalendarEvents(text: string): IcalEvent[] {
  const events: IcalEvent[] = [];
  let inEvent = false;
  let current: Record<string, string> = {};

  const flush = () => {
    if (!inEvent) return;
    const summary = (current.SUMMARY ?? '').trim();
    if (summary && /cancelled|canceled/i.test(summary)) {
      current = {};
      inEvent = false;
      return;
    }
    const date = (current.DTSTART ?? '').slice(0, 10); // 20260912 -> 2026-09-12
    const description = (current.DESCRIPTION ?? '').trim();
    // Keep only race events — the school's calendar also carries banquets,
    // notes ("Time TBD", "In Yakima"), etc., which lack a meet URL.
    const meetUrlMatch = description.match(/^https:\/\/www\.athletic\.net\/CrossCountry\/meet\/(\d+)$/);
    if (date && meetUrlMatch) {
      events.push({
        date: `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`,
        summary,
        description: `https://www.athletic.net/CrossCountry/meet/${meetUrlMatch[1]}`,
      });
    }
    current = {};
    inEvent = false;
  };

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed === 'BEGIN:VEVENT') {
      inEvent = true;
      current = {};
      continue;
    }
    if (trimmed === 'END:VEVENT') {
      flush();
      continue;
    }
    if (!inEvent) continue;
    const colon = trimmed.indexOf(':');
    if (colon === -1) continue;
    const key = trimmed.slice(0, colon).split(';')[0].toUpperCase();
    const value = trimmed.slice(colon + 1).replace(/\\/g, '');
    current[key] = (current[key] ? current[key] + '\n' : '') + value;
  }
  flush();
  return events;
}

function csvCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

async function main() {
  const { file, season, csv } = parseArgs(process.argv.slice(2));
  const teams: RegistryEntry[] = JSON.parse(readFileSync(path.join(__dirname, '..', file), 'utf-8'));

  const meets = new Map<string, MeetRow>();
  const failures: Array<{ team: string; error: string }> = [];

  for (const [i, team] of teams.entries()) {
    const url = `${ICAL_URL}?SchoolID=${team.athleticNetId}&S=${season}`;
    console.log(`[${i + 1}/${teams.length}] ${team.name} → ${url}`);
    try {
      const ical = await fetchIcal(team.athleticNetId, season);
      const events = parseCalendarEvents(unfoldIcal(ical));
      let added = 0;
      for (const ev of events) {
        const existing = meets.get(ev.description);
        if (existing) existing.teams.add(team.name);
        else {
          const name = ev.summary.replace(/^CANCELED:\s*/i, '');
          meets.set(ev.description, { date: ev.date, meet: name, url: ev.description, teams: new Set([team.name]) });
          added++;
        }
      }
      console.log(`  ${added} new meet(s) (${events.length} event(s) on calendar)`);
    } catch (err) {
      failures.push({ team: team.name, error: (err as Error).message });
      console.warn(`  failed: ${(err as Error).message}`);
    }
    if (i < teams.length - 1) {
      await new Promise((r) => setTimeout(r, REQUEST_DELAY_MS));
    }
  }

  const rows = [...meets.values()]
    .map((m) => ({ date: m.date, meet: m.meet, teamCount: m.teams.size, teams: [...m.teams].join(', '), url: m.url }))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.meet.localeCompare(b.meet)));

  console.log(`\nFound ${rows.length} distinct meet(s) across ${teams.length} team(s), ${failures.length} team failure(s).`);
  console.table(rows.map(({ date, meet, teamCount, url }) => ({ date, meet, teamCount, url })));
  if (failures.length) {
    console.log('\nFailures:');
    console.table(failures);
  }
  console.log('\nFull team lists per meet (for cross-checking):');
  for (const r of rows) console.log(`- ${r.date} ${r.meet} (${r.teamCount}): ${r.teams}\n  ${r.url}`);

  if (csv) {
    const header = 'date,meet_name,meet_url,type,teams\n';
    const body = rows
      .map((r) => [csvCell(r.date), csvCell(r.meet), csvCell(r.url), '', csvCell(r.teams)].join(','))
      .join('\n');
    writeFileSync(path.join(__dirname, '..', '..', csv), header + body + '\n');
    console.log(`\nWrote ${rows.length} meet(s) to ${csv} (with rows sorted by date).`);
  }
}

if (process.argv[1] != null && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}