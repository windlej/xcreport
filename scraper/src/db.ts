// scraper/src/db.ts
// Shared SQLite access for the scraper. Opens (and creates, applying
// data/schema.sql if needed) the same data/xcreport.db that the Astro site
// reads at build time — this is the single source of truth checked into
// the repo and committed by the scrape.yml GitHub Action.

import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dirname, '../../');
const DB_PATH = path.join(REPO_ROOT, 'data/xcreport.db');
const SCHEMA_PATH = path.join(REPO_ROOT, 'data/schema.sql');

export function openDb() {
  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(readFileSync(SCHEMA_PATH, 'utf-8'));
  return db;
}

export const slugify = (s: string) =>
  s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');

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

export function upsertCourse(
  db: Database.Database,
  course: { name: string; location?: string; city?: string; terrain_type?: string }
): number {
  const existing = db.prepare(`SELECT id FROM courses WHERE name = ?`).get(course.name) as { id: number } | undefined;
  if (existing) return existing.id;
  const info = db
    .prepare(`INSERT INTO courses (name, location, city, terrain_type) VALUES (?, ?, ?, ?)`)
    .run(course.name, course.location ?? null, course.city ?? null, course.terrain_type ?? null);
  return info.lastInsertRowid as number;
}

export function upsertSchool(
  db: Database.Database,
  school: { name: string; city?: string; state?: string; athleticNetId?: string }
): number {
  if (school.athleticNetId) {
    const byAnId = db.prepare(`SELECT id FROM schools WHERE athletic_net_id = ?`).get(school.athleticNetId) as
      | { id: number }
      | undefined;
    if (byAnId) return byAnId.id;
  }
  const slug = slugify(school.name);
  const existing = db.prepare(`SELECT id FROM schools WHERE slug = ?`).get(slug) as { id: number } | undefined;
  if (existing) {
    // Backfill the Athletic.net ID if we have one now and didn't before.
    if (school.athleticNetId) {
      db.prepare(`UPDATE schools SET athletic_net_id = COALESCE(athletic_net_id, ?) WHERE id = ?`).run(
        school.athleticNetId,
        existing.id
      );
    }
    return existing.id;
  }
  const isWa = (school.state ?? 'WA') === 'WA';
  const info = db
    .prepare(
      `INSERT INTO schools (name, slug, city, state, is_wa_school, athletic_net_id)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(school.name, slug, school.city ?? null, school.state ?? 'WA', isWa ? 1 : 0, school.athleticNetId ?? null);
  return info.lastInsertRowid as number;
}

// Upserts a school's classification for one season — the primary source is
// classification-scored races (district/regional/state), see upsertRace.
export function upsertSchoolClassification(
  db: Database.Database,
  entry: { schoolId: number; seasonYear: number; classification: string; division?: string; district?: string }
): void {
  db.prepare(
    `INSERT INTO school_classifications (school_id, season_year, classification, division, district)
     VALUES (@schoolId, @seasonYear, @classification, @division, @district)
     ON CONFLICT (school_id, season_year) DO UPDATE SET
       classification=excluded.classification, division=excluded.division, district=excluded.district`
  ).run({ division: entry.division ?? null, district: entry.district ?? null, ...entry });
}

export function upsertAthlete(
  db: Database.Database,
  athlete: { name: string; gender: 'M' | 'F'; gradYear?: number; athleticNetId?: string }
): number {
  if (athlete.athleticNetId) {
    const byAnId = db.prepare(`SELECT id FROM athletes WHERE athletic_net_id = ?`).get(athlete.athleticNetId) as
      | { id: number }
      | undefined;
    if (byAnId) return byAnId.id;
  }
  const slug = `${slugify(athlete.name)}${athlete.gradYear ? `-${athlete.gradYear}` : ''}`;
  const existing = db.prepare(`SELECT id FROM athletes WHERE slug = ?`).get(slug) as { id: number } | undefined;
  if (existing) {
    if (athlete.athleticNetId) {
      db.prepare(`UPDATE athletes SET athletic_net_id = COALESCE(athletic_net_id, ?) WHERE id = ?`).run(
        athlete.athleticNetId,
        existing.id
      );
    }
    return existing.id;
  }
  const info = db
    .prepare(`INSERT INTO athletes (name, slug, grad_year, gender, athletic_net_id) VALUES (?, ?, ?, ?, ?)`)
    .run(athlete.name, slug, athlete.gradYear ?? null, athlete.gender, athlete.athleticNetId ?? null);
  return info.lastInsertRowid as number;
}

// On each scraped result, records which school this athlete ran for this
// season, flagging a transfer if it differs from their prior season's
// enrollment. results.school_id remains the per-race source of truth (this
// is a season-level summary for display, e.g. "transferred from X in Y").
export function upsertAthleteEnrollment(
  db: Database.Database,
  entry: { athleteId: number; seasonYear: number; schoolId: number }
): void {
  const existing = db
    .prepare(`SELECT school_id FROM athlete_enrollments WHERE athlete_id = ? AND season_year = ?`)
    .get(entry.athleteId, entry.seasonYear) as { school_id: number } | undefined;
  if (existing) return; // first school seen this season wins; results.school_id has per-race truth

  const prior = db
    .prepare(
      `SELECT school_id FROM athlete_enrollments
       WHERE athlete_id = ? AND season_year < ?
       ORDER BY season_year DESC LIMIT 1`
    )
    .get(entry.athleteId, entry.seasonYear) as { school_id: number } | undefined;
  const isTransfer = prior != null && prior.school_id !== entry.schoolId;

  db.prepare(
    `INSERT INTO athlete_enrollments (athlete_id, school_id, season_year, is_transfer) VALUES (?, ?, ?, ?)`
  ).run(entry.athleteId, entry.schoolId, entry.seasonYear, isTransfer ? 1 : 0);
}

export function upsertMeet(
  db: Database.Database,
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
): number {
  if (meet.athleticNetMeetId) {
    const byAnId = db
      .prepare(`SELECT id FROM meets WHERE athletic_net_meet_id = ?`)
      .get(meet.athleticNetMeetId) as { id: number } | undefined;
    if (byAnId) {
      db.prepare(
        `UPDATE meets SET name=?, date=?, location=?, course_id=?, level=?, athletic_net_url=?, published=1 WHERE id=?`
      ).run(meet.name, meet.date, meet.location ?? null, meet.courseId ?? null, meet.level ?? 'other', meet.athleticNetUrl ?? null, byAnId.id);
      return byAnId.id;
    }
  }

  const slug = `${slugify(meet.name)}-${meet.seasonYear}`;
  const existing = db.prepare(`SELECT id FROM meets WHERE slug = ?`).get(slug) as { id: number } | undefined;
  if (existing) {
    db.prepare(
      `UPDATE meets SET name=?, date=?, location=?, course_id=?, level=?, athletic_net_url=?, athletic_net_meet_id=COALESCE(athletic_net_meet_id, ?), published=1 WHERE id=?`
    ).run(meet.name, meet.date, meet.location ?? null, meet.courseId ?? null, meet.level ?? 'other', meet.athleticNetUrl ?? null, meet.athleticNetMeetId ?? null, existing.id);
    return existing.id;
  }
  const info = db
    .prepare(
      `INSERT INTO meets (name, slug, athletic_net_meet_id, date, location, course_id, level, ranking_eligible, published, athletic_net_url, season_year)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)`
    )
    .run(meet.name, slug, meet.athleticNetMeetId ?? null, meet.date, meet.location ?? null, meet.courseId ?? null, meet.level ?? 'other', meet.athleticNetUrl ?? null, meet.seasonYear);
  return info.lastInsertRowid as number;
}

// One scored field within a meet. classification is set only for WIAA
// classification-scored races (state/district); heatLabel always carries
// whatever Athletic.net calls the race (also covers talent-seeded heats
// at large invitationals, e.g. 'Varsity Boys Race 2').
export function upsertRace(
  db: Database.Database,
  race: { meetId: number; athleticNetRaceId?: string; gender: 'M' | 'F'; classification?: string; heatLabel: string }
): number {
  if (race.athleticNetRaceId) {
    const byAnId = db
      .prepare(`SELECT id FROM races WHERE athletic_net_race_id = ?`)
      .get(race.athleticNetRaceId) as { id: number } | undefined;
    if (byAnId) return byAnId.id;
  }

  const existing = db
    .prepare(`SELECT id FROM races WHERE meet_id = ? AND gender = ? AND heat_label = ?`)
    .get(race.meetId, race.gender, race.heatLabel) as { id: number } | undefined;
  if (existing) {
    if (race.athleticNetRaceId) {
      db.prepare(`UPDATE races SET athletic_net_race_id = COALESCE(athletic_net_race_id, ?) WHERE id = ?`).run(
        race.athleticNetRaceId,
        existing.id
      );
    }
    return existing.id;
  }

  const info = db
    .prepare(
      `INSERT INTO races (meet_id, athletic_net_race_id, gender, classification, heat_label)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(race.meetId, race.athleticNetRaceId ?? null, race.gender, race.classification ?? null, race.heatLabel);
  return info.lastInsertRowid as number;
}

export function upsertResult(
  db: Database.Database,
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
): void {
  db.prepare(
    `INSERT INTO results (race_id, meet_id, athlete_id, school_id, gender, grade, time_seconds, place)
     VALUES (@raceId, @meetId, @athleteId, @schoolId, @gender, @grade, @timeSeconds, @place)
     ON CONFLICT (race_id, athlete_id) DO UPDATE SET
       school_id=excluded.school_id, gender=excluded.gender, grade=excluded.grade,
       time_seconds=excluded.time_seconds, place=excluded.place`
  ).run({ grade: result.grade ?? null, ...result });
}
