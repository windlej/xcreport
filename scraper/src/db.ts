// scraper/src/db.ts
// Shared libSQL access for the scraper. Writes straight to the Turso
// primary (TURSO_DATABASE_URL/TURSO_AUTH_TOKEN) when set — this is the
// single source of truth read by the Astro build. Falls back to a local
// file at data/xcreport.db when those env vars are unset, so the scraper
// can be exercised locally without a Turso account.
//
// Each upsert does a read-then-write (check for an existing row via
// Athletic.net ID or slug, then insert/update) rather than a single
// batched statement — libSQL's batch API doesn't fit that pattern well,
// and scrape volume (a handful of meets per run) makes the extra
// round-trips a non-issue. A future optimization could batch the final
// INSERTs once IDs are resolved, but isn't needed at this scale.

import { createClient, type Client } from '@libsql/client';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dirname, '../../');
const LOCAL_DB_PATH = path.join(REPO_ROOT, 'data/xcreport.db');
const SCHEMA_PATH = path.join(REPO_ROOT, 'data/schema.sql');

let _targetLogged = false;

// Printed once per process, before the first write, so a forgotten
// `source .env` (which silently falls back to the local dev file) is obvious.
function logDatabaseTarget(): void {
  if (_targetLogged) return;
  _targetLogged = true;
  if (process.env.TURSO_DATABASE_URL) {
    console.log('[db] target: Turso (remote)');
  } else {
    console.warn(`[db] target: LOCAL FILE ONLY — ${LOCAL_DB_PATH} (TURSO_DATABASE_URL is not set)`);
  }
}

export async function openDb(): Promise<Client> {
  logDatabaseTarget();
  const db = process.env.TURSO_DATABASE_URL
    ? createClient({
        url: process.env.TURSO_DATABASE_URL,
        authToken: process.env.TURSO_AUTH_TOKEN,
        intMode: 'number',
      })
    : createClient({ url: `file:${LOCAL_DB_PATH}`, intMode: 'number' });
  await migrate(db);
  await db.executeMultiple(readFileSync(SCHEMA_PATH, 'utf-8'));
  return db;
}

// Idempotent migrations for databases created before a column was added to
// schema.sql (CREATE TABLE IF NOT EXISTS won't alter an existing table) —
// must run BEFORE schema.sql, since some statements reference the columns
// (e.g. the partial index on results.athletic_net_result_id).
async function migrate(db: Client): Promise<void> {
  const results = await db.execute(`PRAGMA table_info(results)`);
  const cols = new Set(results.rows.map((x: any) => x.name));
  if (!cols.has('athletic_net_result_id')) {
    await db.execute(`ALTER TABLE results ADD COLUMN athletic_net_result_id TEXT`);
  }
  const races = await db.execute(`PRAGMA table_info(races)`);
  const raceCols = new Set(races.rows.map((x: any) => x.name));
  if (!raceCols.has('distance_meters')) {
    await db.execute(`ALTER TABLE races ADD COLUMN distance_meters INTEGER`);
  }
}

async function run(db: Client, sql: string, args: unknown[] | Record<string, unknown> = []) {
  const r = await db.execute({ sql, args: args as any });
  return { lastInsertRowid: Number(r.lastInsertRowid) };
}
async function get(db: Client, sql: string, args: unknown[] | Record<string, unknown> = []) {
  const r = await db.execute({ sql, args: args as any });
  return r.rows[0] as any | undefined;
}

export const slugify = (s: string) =>
  s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');

const DISTANCE_PATTERN = /^\s*([\d,]+(?:\.\d+)?)\s*(Meters?|Miles?|K|KM)\b/i;
const METERS_PER_MILE = 1609.344;

// Parses a race header's leading distance token, matching the Python
// importer's parse_csv._distance_meters_from_header: "5,000 Meters" -> 5000,
// "3 Miles" -> 4828 (3-mile course, NOT ranking-eligible until corrected),
// "3.1 Miles" -> 5000, "2.5 Miles" -> 4023, "2.1 Miles" -> 3379. Returns
// null when there's no leading distance.
export function distanceMetersFromHeader(raw: string): number | null {
  const m = raw.match(DISTANCE_PATTERN);
  if (!m) return null;
  const n = parseFloat(m[1].replace(/,/g, ''));
  const unit = m[2].toLowerCase();
  if (unit.startsWith('meter')) return Math.round(n);
  if (unit === 'k' || unit === 'km') return Math.round(n * 1000);
  const meters = n * METERS_PER_MILE;
  if (Math.abs(meters - 5000) < 12) return 5000; // 3.1 mi == the 5K standard
  return Math.floor(meters); // truncate, matching Athletic.net (2.1->3379)
}

// Parses "16:42.3", "16:42", or a raw seconds string into whole seconds.
export function parseTimeToSeconds(raw: string): number | null {
  const s = raw.trim();
  const match = s.match(/^(\d+):(\d{2})(?:\.\d+)?$/);
  if (match) return parseInt(match[1], 10) * 60 + parseInt(match[2], 10);
  const asNumber = Number(s);
  return Number.isFinite(asNumber) ? Math.round(asNumber) : null;
}

// Athletic.net IDs are the numeric segment immediately after a known path
// keyword — e.g. /Athletes/Index/12345 or /team/6789/cross-country/2025.
// Anchoring on the keyword (rather than just grabbing "the last number in
// the URL") matters: a team link's trailing segment is often a season year,
// not the team ID, so blindly taking the last digits would silently
// misidentify schools. Used as the primary dedup key for athletes/schools
// instead of fuzzy name matching.
export function parseAthleticNetId(hrefOrUrl: string | null | undefined, kind: 'athlete' | 'team'): string | null {
  if (!hrefOrUrl) return null;
  const pattern = kind === 'athlete' ? /athletes?\/(?:index\/)?(\d+)/i : /team\/(\d+)/i;
  return hrefOrUrl.match(pattern)?.[1] ?? null;
}

export function parseMeetAndRaceId(url: string): { meetId: string | null; raceId: string | null } {
  const m = url.match(/\/meet\/(\d+)(?:\/results\/(\d+))?/);
  return { meetId: m?.[1] ?? null, raceId: m?.[2] ?? null };
}

export async function upsertCourse(
  db: Client,
  course: { name: string; location?: string; city?: string; terrain_type?: string }
): Promise<number> {
  const existing = await get(db, `SELECT id FROM courses WHERE name = ?`, [course.name]);
  if (existing) return existing.id;
  const info = await run(db, `INSERT INTO courses (name, location, city, terrain_type) VALUES (?, ?, ?, ?)`, [
    course.name,
    course.location ?? null,
    course.city ?? null,
    course.terrain_type ?? null,
  ]);
  return info.lastInsertRowid;
}

export async function upsertSchool(
  db: Client,
  school: { name: string; city?: string; state?: string; athleticNetId?: string }
): Promise<number> {
  // Self-heal a real WA school that was created before the registry check
  // (e.g. a new Spokane/Tri-Cities school scraped while flagged OOS). Only
  // promote — never demote here. A name missing from the registry is not
  // proof it's out-of-state (the registry can lag new schools), so the
  // periodic audit reports those for human review instead.
  async function promoteToWa(existing: { id: number; is_wa_school: number }) {
    if (school.state === 'WA' && existing.is_wa_school === 0) {
      await run(db, `UPDATE schools SET is_wa_school = 1, state = 'WA' WHERE id = ?`, [existing.id]);
    }
  }

  // Name is the identity; the team ID is only a hint. Saved captures have
  // shipped team hrefs shifted one row from the school-name text (e.g.
  // "Olympia" with Eastmont's /team/510/), so an ID-first lookup writes the
  // wrong school. Prefer the slug, and only attach an ID when it is unused.
  const slug = slugify(school.name);
  const existing = await get(db, `SELECT id, is_wa_school, athletic_net_id FROM schools WHERE slug = ?`, [slug]);
  if (existing) {
    if (school.athleticNetId && !existing.athletic_net_id) {
      const owner = await get(db, `SELECT id FROM schools WHERE athletic_net_id = ?`, [school.athleticNetId]);
      if (!owner) {
        await run(db, `UPDATE schools SET athletic_net_id = ? WHERE id = ?`, [school.athleticNetId, existing.id]);
      }
    }
    await promoteToWa(existing);
    return existing.id;
  }

  let idToInsert = school.athleticNetId ?? null;
  if (school.athleticNetId) {
    const byAnId = await get(db, `SELECT id, name, is_wa_school FROM schools WHERE athletic_net_id = ?`, [
      school.athleticNetId,
    ]);
    if (byAnId) {
      if (byAnId.name === school.name) {
        await promoteToWa(byAnId);
        return byAnId.id;
      }
      console.warn(
        `Athletic.net team ID ${school.athleticNetId} belongs to ${byAnId.name}, not ${school.name}; creating/looking up by name instead.`
      );
      idToInsert = null;
    }
  }

  // Default to out-of-state/unknown. Callers that actually know the school is
  // WA (the seed registry, a registry name match) must say so explicitly;
  // defaulting to WA is what let invitational OOS teams pollute WA boards.
  const state = school.state ?? '';
  const isWa = state === 'WA';
  const info = await run(
    db,
    `INSERT INTO schools (name, slug, city, state, is_wa_school, athletic_net_id) VALUES (?, ?, ?, ?, ?, ?)`,
    [school.name, slug, school.city ?? null, state, isWa ? 1 : 0, idToInsert]
  );
  return info.lastInsertRowid;
}

// Upserts a school's classification for one season — the primary source is
// classification-scored races (district/regional/state), see upsertRace.
export async function upsertSchoolClassification(
  db: Client,
  entry: { schoolId: number; seasonYear: number; classification: string; division?: string; district?: string }
): Promise<void> {
  await run(
    db,
    `INSERT INTO school_classifications (school_id, season_year, classification, division, district)
     VALUES (@schoolId, @seasonYear, @classification, @division, @district)
     ON CONFLICT (school_id, season_year) DO UPDATE SET
       classification=excluded.classification, division=excluded.division, district=excluded.district`,
    { division: entry.division ?? null, district: entry.district ?? null, ...entry }
  );
}

export async function upsertAthlete(
  db: Client,
  athlete: { name: string; gender: 'M' | 'F'; gradYear?: number; athleticNetId?: string }
): Promise<number> {
  // Name + grad year (the slug) is the athlete's identity. The Athletic.net ID
  // is only a dedup hint: the enriched WIAA CSVs and some saved-HTML captures
  // have shipped ID columns that are shifted relative to the name column
  // (Miro Parr-Coffin → Quenton Lanese's ID, etc.). Trusting the ID first made
  // a bad capture rewrite a different athlete's results. So look up by slug
  // first, and only attach an ID when it is unused or clearly belongs here.
  const slug = `${slugify(athlete.name)}${athlete.gradYear ? `-${athlete.gradYear}` : ''}`;
  const bySlug = await get(db, `SELECT id, athletic_net_id FROM athletes WHERE slug = ?`, [slug]);
  if (bySlug) {
    if (athlete.athleticNetId && !bySlug.athletic_net_id) {
      const owner = await get(db, `SELECT id FROM athletes WHERE athletic_net_id = ?`, [athlete.athleticNetId]);
      if (!owner) {
        await run(db, `UPDATE athletes SET athletic_net_id = ? WHERE id = ?`, [athlete.athleticNetId, bySlug.id]);
      }
    }
    return bySlug.id;
  }

  let idToInsert = athlete.athleticNetId ?? null;
  if (athlete.athleticNetId) {
    const byAnId = await get(db, `SELECT id, name FROM athletes WHERE athletic_net_id = ?`, [athlete.athleticNetId]);
    if (byAnId) {
      if (byAnId.name === athlete.name) return byAnId.id;
      // The ID points at a different person. That is the signature of a
      // misaligned ID column, not a reason to merge the two athletes.
      console.warn(
        `Athletic.net athlete ID ${athlete.athleticNetId} belongs to ${byAnId.name}, not ${athlete.name}; creating/looking up by name instead.`
      );
      idToInsert = null;
    }
  }

  const info = await run(
    db,
    `INSERT INTO athletes (name, slug, grad_year, gender, athletic_net_id) VALUES (?, ?, ?, ?, ?)`,
    [athlete.name, slug, athlete.gradYear ?? null, athlete.gender, idToInsert]
  );
  return info.lastInsertRowid;
}

// On each scraped result, records which school this athlete ran for this
// season, flagging a transfer if it differs from their prior season's
// enrollment. results.school_id remains the per-race source of truth (this
// is a season-level summary for display, e.g. "transferred from X in Y").
export async function upsertAthleteEnrollment(
  db: Client,
  entry: { athleteId: number; seasonYear: number; schoolId: number }
): Promise<void> {
  const existing = await get(db, `SELECT school_id FROM athlete_enrollments WHERE athlete_id = ? AND season_year = ?`, [
    entry.athleteId,
    entry.seasonYear,
  ]);
  if (existing) return; // first school seen this season wins; results.school_id has per-race truth

  const prior = await get(
    db,
    `SELECT school_id FROM athlete_enrollments
     WHERE athlete_id = ? AND season_year < ?
     ORDER BY season_year DESC LIMIT 1`,
    [entry.athleteId, entry.seasonYear]
  );
  const isTransfer = prior != null && prior.school_id !== entry.schoolId;

  await run(db, `INSERT INTO athlete_enrollments (athlete_id, school_id, season_year, is_transfer) VALUES (?, ?, ?, ?)`, [
    entry.athleteId,
    entry.schoolId,
    entry.seasonYear,
    isTransfer ? 1 : 0,
  ]);
}

export async function upsertMeet(
  db: Client,
  meet: {
    name: string;
    athleticNetMeetId?: string;
    date: string; // ISO yyyy-mm-dd
    location?: string;
    courseId?: number | null;
    level?: string;
    athleticNetUrl?: string;
    seasonYear: number;
  }
): Promise<number> {
  if (meet.athleticNetMeetId) {
    const byAnId = await get(db, `SELECT id FROM meets WHERE athletic_net_meet_id = ?`, [meet.athleticNetMeetId]);
    if (byAnId) {
      await run(
        db,
        `UPDATE meets SET name=?, date=?, location=?, course_id=?, level=?, athletic_net_url=?, published=1 WHERE id=?`,
        [meet.name, meet.date, meet.location ?? null, meet.courseId ?? null, meet.level ?? 'other', meet.athleticNetUrl ?? null, byAnId.id]
      );
      return byAnId.id;
    }
  }

  const slug = `${slugify(meet.name)}-${meet.seasonYear}`;
  const existing = await get(db, `SELECT id FROM meets WHERE slug = ?`, [slug]);
  if (existing) {
    await run(
      db,
      `UPDATE meets SET name=?, date=?, location=?, course_id=?, level=?, athletic_net_url=?, athletic_net_meet_id=COALESCE(athletic_net_meet_id, ?), published=1 WHERE id=?`,
      [
        meet.name,
        meet.date,
        meet.location ?? null,
        meet.courseId ?? null,
        meet.level ?? 'other',
        meet.athleticNetUrl ?? null,
        meet.athleticNetMeetId ?? null,
        existing.id,
      ]
    );
    return existing.id;
  }
  const info = await run(
    db,
    `INSERT INTO meets (name, slug, athletic_net_meet_id, date, location, course_id, level, ranking_eligible, published, athletic_net_url, season_year)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)`,
    [
      meet.name,
      slug,
      meet.athleticNetMeetId ?? null,
      meet.date,
      meet.location ?? null,
      meet.courseId ?? null,
      meet.level ?? 'other',
      meet.athleticNetUrl ?? null,
      meet.seasonYear,
    ]
  );
  return info.lastInsertRowid;
}

// One scored field within a meet. classification is set only for WIAA
// classification-scored races (state/district); heatLabel always carries
// whatever Athletic.net calls the race (also covers talent-seeded heats
// at large invitationals, e.g. 'Varsity Boys Race 2').
export async function upsertRace(
  db: Client,
  race: { meetId: number; athleticNetRaceId?: string; gender: 'M' | 'F'; classification?: string; heatLabel: string; distanceMeters?: number }
): Promise<number> {
  if (race.athleticNetRaceId) {
    const byAnId = await get(db, `SELECT id FROM races WHERE athletic_net_race_id = ?`, [race.athleticNetRaceId]);
    if (byAnId) return byAnId.id;
  }

  const existing = await get(db, `SELECT id FROM races WHERE meet_id = ? AND gender = ? AND heat_label = ?`, [
    race.meetId,
    race.gender,
    race.heatLabel,
  ]);
  if (existing) {
    await run(
      db,
      `UPDATE races SET athletic_net_race_id = COALESCE(athletic_net_race_id, ?), distance_meters = COALESCE(?, distance_meters) WHERE id = ?`,
      [race.athleticNetRaceId ?? null, race.distanceMeters ?? null, existing.id]
    );
    return existing.id;
  }

  const info = await run(
    db,
    `INSERT INTO races (meet_id, athletic_net_race_id, gender, classification, heat_label, distance_meters) VALUES (?, ?, ?, ?, ?, ?)`,
    [race.meetId, race.athleticNetRaceId ?? null, race.gender, race.classification ?? null, race.heatLabel, race.distanceMeters ?? null]
  );
  return info.lastInsertRowid;
}

export async function upsertResult(
  db: Client,
  result: {
    raceId: number;
    meetId: number;
    athleteId: number;
    schoolId: number;
    gender: 'M' | 'F';
    grade?: number | null;
    timeSeconds: number;
    place: number;
  }
): Promise<void> {
  await run(
    db,
    `INSERT INTO results (race_id, meet_id, athlete_id, school_id, gender, grade, time_seconds, place)
     VALUES (@raceId, @meetId, @athleteId, @schoolId, @gender, @grade, @timeSeconds, @place)
     ON CONFLICT (race_id, athlete_id) DO UPDATE SET
       school_id=excluded.school_id, gender=excluded.gender, grade=excluded.grade,
       time_seconds=excluded.time_seconds, place=excluded.place`,
    { grade: result.grade ?? null, ...result }
  );
}
