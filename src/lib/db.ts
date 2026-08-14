// src/lib/db.ts
// Build-time data access layer, backed by the SQLite file at data/xcreport.db
// (produced by `npm run db:seed` or by the scraper). Runs inside Astro's
// Node build step, so plain synchronous better-sqlite3 calls are fine —
// callers still `await` these for drop-in compatibility with the previous
// Supabase-backed lib/supabase.js, whose function names and return shapes
// this file mirrors exactly.

import Database from 'better-sqlite3';
import path from 'node:path';

// Resolved from the working directory Astro is invoked from (project root),
// not import.meta.url — the build step bundles/moves this module under
// dist/chunks, which would otherwise break a path relative to this file.
const DB_PATH = path.join(process.cwd(), 'data/xcreport.db');

// Cached for the life of the process. If you re-run `npm run db:seed` (which
// replaces data/xcreport.db) while `astro dev` is running, restart dev too —
// otherwise this keeps serving from the old file handle.
let _db: Database.Database | null = null;
function getDb() {
  if (!_db) _db = new Database(DB_PATH, { readonly: true, fileMustExist: true });
  return _db;
}

// ─── Shape helpers ──────────────────────────────────────────────────────────

function mapMeet(row: any) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    date: row.date,
    location: row.location,
    level: row.level,
    is_open_invitational: !!row.is_open_invitational,
    ranking_eligible: !!row.ranking_eligible,
    athletic_net_url: row.athletic_net_url,
    season_year: row.season_year,
    courses: row.course_id
      ? {
          id: row.course_id,
          name: row.course_name,
          correction_seconds: row.correction_seconds ?? null,
        }
      : null,
  };
}

const MEET_SELECT = `
  SELECT m.*, c.name AS course_name, cc.correction_seconds AS correction_seconds
  FROM meets m
  LEFT JOIN courses c ON m.course_id = c.id
  LEFT JOIN course_corrections cc ON cc.course_id = m.course_id AND cc.season_year = m.season_year
`;

// ─── Meets ──────────────────────────────────────────────────────────────────

export function getLatestMeet() {
  const row = getDb()
    .prepare(`${MEET_SELECT} WHERE m.published = 1 ORDER BY m.date DESC LIMIT 1`)
    .get();
  return mapMeet(row);
}

export function getAllMeets() {
  const rows = getDb()
    .prepare(`${MEET_SELECT} WHERE m.published = 1 ORDER BY m.date DESC`)
    .all();
  return rows.map(mapMeet);
}

export function getMeetBySlug(slug: string) {
  const row = getDb()
    .prepare(`${MEET_SELECT} WHERE m.slug = ? AND m.published = 1`)
    .get(slug);
  return mapMeet(row);
}

export function getUpcomingMeets(limit = 5) {
  const today = new Date().toISOString().split('T')[0];
  const rows = getDb()
    .prepare(`${MEET_SELECT} WHERE m.date >= ? ORDER BY m.date ASC LIMIT ?`)
    .all(today, limit);
  return rows.map(mapMeet);
}

// ─── Results ────────────────────────────────────────────────────────────────

function mapResult(row: any) {
  return {
    id: row.id,
    place: row.place,
    team_place: row.team_place,
    time_seconds: row.time_seconds,
    grade: row.grade,
    gender: row.gender,
    is_pr: !!row.is_pr,
    is_distance_pr: !!row.is_distance_pr,
    speed_rating: row.speed_rating,
    athletes: { id: row.athlete_id, name: row.athlete_name, slug: row.athlete_slug },
    schools: {
      id: row.school_id,
      name: row.school_name,
      slug: row.school_slug,
      city: row.school_city,
      classification: row.classification,
      division: row.division,
      is_wa_school: !!row.is_wa_school,
      state: row.school_state,
    },
  };
}

export function getResultsForMeet(
  meetId: number,
  gender: 'M' | 'F' | null = null,
  limit = 10,
  waOnly = false
) {
  let sql = `
    SELECT r.*, a.name AS athlete_name, a.slug AS athlete_slug,
           s.name AS school_name, s.slug AS school_slug, s.city AS school_city,
           s.classification, s.division, s.state AS school_state, s.is_wa_school
    FROM results r
    JOIN athletes a ON r.athlete_id = a.id
    JOIN schools  s ON r.school_id  = s.id
    WHERE r.meet_id = ?
  `;
  const params: any[] = [meetId];
  if (gender) {
    sql += ' AND r.gender = ?';
    params.push(gender);
  }
  if (waOnly) {
    sql += ' AND s.is_wa_school = 1';
  }
  sql += ' ORDER BY r.time_seconds ASC LIMIT ?';
  params.push(limit);

  const rows = getDb().prepare(sql).all(...params);
  return rows.map(mapResult);
}

// ─── Rankings ───────────────────────────────────────────────────────────────

export function getRankings(division: string, gender: 'M' | 'F', season: number, limit = 10) {
  const rows = getDb()
    .prepare(
      `
      SELECT rk.*, s.name AS school_name, s.slug AS school_slug, s.city AS school_city,
             s.classification, s.division
      FROM rankings rk
      JOIN schools s ON rk.school_id = s.id
      WHERE rk.division = ? AND rk.gender = ? AND rk.season_year = ?
      ORDER BY rk.top5_avg_seconds ASC
      LIMIT ?
      `
    )
    .all(division, gender, season, limit);

  return rows.map((row: any) => ({
    id: row.id,
    school_id: row.school_id,
    top5_avg_seconds: row.top5_avg_seconds,
    avg_speed_rating: row.avg_speed_rating,
    meet_count: row.meet_count,
    schools: {
      id: row.school_id,
      name: row.school_name,
      slug: row.school_slug,
      city: row.school_city,
      classification: row.classification,
      division: row.division,
    },
  }));
}

// ─── Speed ratings ────────────────────────────────────────────────────────

export function getTopSpeedRatings(
  gender: 'M' | 'F' | null = null,
  division: string | null = null,
  limit = 20
) {
  let sql = `
    SELECT r.speed_rating, r.time_seconds, r.gender, r.grade, r.is_pr,
           a.name AS athlete_name,
           s.name AS school_name, s.classification, s.division, s.is_wa_school,
           m.name AS meet_name, m.date AS meet_date,
           c.name AS course_name
    FROM results r
    JOIN athletes a ON r.athlete_id = a.id
    JOIN schools  s ON r.school_id  = s.id
    JOIN meets    m ON r.meet_id    = m.id
    LEFT JOIN courses c ON m.course_id = c.id
    WHERE r.speed_rating IS NOT NULL
      AND s.is_wa_school = 1
      AND m.published = 1
      AND m.ranking_eligible = 1
  `;
  const params: any[] = [];
  if (gender) {
    sql += ' AND r.gender = ?';
    params.push(gender);
  }
  if (division) {
    sql += ' AND s.division = ?';
    params.push(division);
  }
  sql += ' ORDER BY r.speed_rating DESC LIMIT ?';
  params.push(limit);

  const rows = getDb().prepare(sql).all(...params);
  return rows.map((row: any) => ({
    speed_rating: row.speed_rating,
    time_seconds: row.time_seconds,
    gender: row.gender,
    grade: row.grade,
    is_pr: !!row.is_pr,
    athletes: { name: row.athlete_name },
    schools: { name: row.school_name, classification: row.classification, division: row.division, is_wa_school: !!row.is_wa_school },
    meets: { name: row.meet_name, date: row.meet_date, courses: row.course_name ? { name: row.course_name } : null },
  }));
}

// ─── Teams ──────────────────────────────────────────────────────────────────

export function getAllTeams(division: string | null = null) {
  let sql = `SELECT * FROM schools WHERE is_wa_school = 1`;
  const params: any[] = [];
  if (division) {
    sql += ' AND division = ?';
    params.push(division);
  }
  sql += ' ORDER BY name ASC';
  return getDb().prepare(sql).all(...params);
}

export function getTeamBySlug(slug: string) {
  return getDb().prepare(`SELECT * FROM schools WHERE slug = ?`).get(slug) ?? null;
}

// ─── Athletes ───────────────────────────────────────────────────────────────

export function getAthleteResults(athleteId: number) {
  const rows = getDb()
    .prepare(
      `
      SELECT r.*, m.id AS meet_id, m.name AS meet_name, m.date AS meet_date, m.slug AS meet_slug,
             c.name AS course_name,
             s.name AS school_name, s.classification
      FROM results r
      JOIN meets   m ON r.meet_id   = m.id
      JOIN schools s ON r.school_id = s.id
      LEFT JOIN courses c ON m.course_id = c.id
      WHERE r.athlete_id = ?
      ORDER BY m.date DESC
      `
    )
    .all(athleteId);

  return rows.map((row: any) => ({
    ...mapResultBase(row),
    meets: { id: row.meet_id, name: row.meet_name, date: row.meet_date, slug: row.meet_slug, courses: row.course_name ? { name: row.course_name } : null },
    schools: { name: row.school_name, classification: row.classification },
  }));
}

function mapResultBase(row: any) {
  return {
    id: row.id,
    place: row.place,
    team_place: row.team_place,
    time_seconds: row.time_seconds,
    grade: row.grade,
    gender: row.gender,
    is_pr: !!row.is_pr,
    is_distance_pr: !!row.is_distance_pr,
    speed_rating: row.speed_rating,
  };
}

// ─── Blog ───────────────────────────────────────────────────────────────────

function mapBlogPost(row: any) {
  if (!row) return null;
  return { ...row, tags: row.tags ? JSON.parse(row.tags) : [], featured: !!row.featured };
}

export function getBlogPosts(limit = 20) {
  const rows = getDb()
    .prepare(`SELECT * FROM blog_posts ORDER BY published_at DESC LIMIT ?`)
    .all(limit);
  return rows.map(mapBlogPost);
}

export function getBlogPostBySlug(slug: string) {
  const row = getDb().prepare(`SELECT * FROM blog_posts WHERE slug = ?`).get(slug);
  return mapBlogPost(row);
}

// ─── Course corrections ──────────────────────────────────────────────────

export function getCourseCorrections() {
  const rows = getDb()
    .prepare(
      `
      SELECT cc.*, c.name AS course_name, c.location AS course_location,
             rc.name AS reference_course_name
      FROM course_corrections cc
      JOIN courses c ON cc.course_id = c.id
      LEFT JOIN courses rc ON cc.reference_course_id = rc.id
      ORDER BY cc.correction_seconds ASC
      `
    )
    .all();

  return rows.map((row: any) => ({
    id: row.id,
    correction_seconds: row.correction_seconds,
    sample_size: row.sample_size,
    confidence: row.confidence,
    courses: { name: row.course_name, location: row.course_location },
    reference_course: row.reference_course_name ? { name: row.reference_course_name } : null,
  }));
}
