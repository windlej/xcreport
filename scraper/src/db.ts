// scraper/src/db.ts
// Shared SQLite access for the scraper. Opens (and creates, applying
// data/schema.sql if needed) the same data/xcreport.db that the Astro site
// reads at build time — this is the single source of truth checked into
// the repo and committed by the scrape.yml GitHub Action.

import Database from 'better-sqlite3';
import { existsSync, readFileSync } from 'node:fs';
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
  school: { name: string; city?: string; classification?: string; state?: string; athletic_net_id?: string }
): number {
  const slug = slugify(school.name);
  const existing = db.prepare(`SELECT id FROM schools WHERE slug = ?`).get(slug) as { id: number } | undefined;
  if (existing) return existing.id;
  const isWa = (school.state ?? 'WA') === 'WA';
  const info = db
    .prepare(
      `INSERT INTO schools (name, slug, city, classification, division, state, is_wa_school, athletic_net_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(school.name, slug, school.city ?? null, school.classification ?? null, school.classification ?? null, school.state ?? 'WA', isWa ? 1 : 0, school.athletic_net_id ?? null);
  return info.lastInsertRowid as number;
}

export function upsertAthlete(
  db: Database.Database,
  athlete: { name: string; gender: 'M' | 'F'; gradYear?: number; athleticNetId?: string }
): number {
  if (athlete.athleticNetId) {
    const byAnId = db.prepare(`SELECT id FROM athletes WHERE athletic_net_id = ?`).get(athlete.athleticNetId) as { id: number } | undefined;
    if (byAnId) return byAnId.id;
  }
  const slug = `${slugify(athlete.name)}${athlete.gradYear ? `-${athlete.gradYear}` : ''}`;
  const existing = db.prepare(`SELECT id FROM athletes WHERE slug = ?`).get(slug) as { id: number } | undefined;
  if (existing) return existing.id;
  const info = db
    .prepare(`INSERT INTO athletes (name, slug, grad_year, gender, athletic_net_id) VALUES (?, ?, ?, ?, ?)`)
    .run(athlete.name, slug, athlete.gradYear ?? null, athlete.gender, athlete.athleticNetId ?? null);
  return info.lastInsertRowid as number;
}

export function upsertMeet(
  db: Database.Database,
  meet: {
    name: string;
    date: string; // ISO yyyy-mm-dd
    location?: string;
    courseId?: number | null;
    level?: string;
    athleticNetUrl?: string;
    seasonYear: number;
  }
): number {
  const slug = `${slugify(meet.name)}-${meet.seasonYear}`;
  const existing = db.prepare(`SELECT id FROM meets WHERE slug = ?`).get(slug) as { id: number } | undefined;
  if (existing) {
    db.prepare(
      `UPDATE meets SET name=?, date=?, location=?, course_id=?, level=?, athletic_net_url=?, published=1 WHERE id=?`
    ).run(meet.name, meet.date, meet.location ?? null, meet.courseId ?? null, meet.level ?? 'other', meet.athleticNetUrl ?? null, existing.id);
    return existing.id;
  }
  const info = db
    .prepare(
      `INSERT INTO meets (name, slug, date, location, course_id, level, ranking_eligible, published, athletic_net_url, season_year)
       VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?)`
    )
    .run(meet.name, slug, meet.date, meet.location ?? null, meet.courseId ?? null, meet.level ?? 'other', meet.athleticNetUrl ?? null, meet.seasonYear);
  return info.lastInsertRowid as number;
}

export function upsertResult(
  db: Database.Database,
  result: {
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
    `INSERT INTO results (meet_id, athlete_id, school_id, gender, grade, time_seconds, place)
     VALUES (@meetId, @athleteId, @schoolId, @gender, @grade, @timeSeconds, @place)
     ON CONFLICT (meet_id, athlete_id) DO UPDATE SET
       school_id=excluded.school_id, gender=excluded.gender, grade=excluded.grade,
       time_seconds=excluded.time_seconds, place=excluded.place`
  ).run({ grade: result.grade ?? null, ...result });
}
