// src/lib/db.ts
// Build-time data access layer, backed by Turso/libSQL. Runs inside Astro's
// Node build step. Function names and return shapes mirror the original
// Supabase-backed lib/supabase.js this file replaced.
//
// Reader mode: if TURSO_DATABASE_URL is set, uses an embedded replica
// (local file synced from the Turso primary once, then read locally) so a
// build with many getStaticPaths pages (meets, athletes, teams) doesn't pay
// a network round trip per query. If unset, falls back to a plain local
// file at data/xcreport.db — same file `npm run db:seed` produces — so
// `astro dev`/`build` keep working with zero Turso setup.
//
// A school's classification/division is season-scoped (WIAA reclassifies
// every ~2 years) and lives in school_classifications, not on the schools
// row itself — every query below that returns a school's classification
// joins school_classifications for the *relevant* season_year (the race's
// meet, the ranking row, etc.), never a school-wide static value.

import { createClient, type Client } from '@libsql/client';
import path from 'node:path';

// Resolved from the working directory Astro is invoked from (project root),
// not import.meta.url — the build step bundles/moves this module under
// dist/chunks, which would otherwise break a path relative to this file.
const LOCAL_DB_PATH = path.join(process.cwd(), 'data/xcreport.db');
const TURSO_URL = process.env.TURSO_DATABASE_URL;
const TURSO_TOKEN = process.env.TURSO_AUTH_TOKEN;
// Set TURSO_DIRECT=1 to build against the Turso primary directly instead of
// an embedded replica. The replica is faster per query, but its one-time
// sync is brittle on some networks (connection reset / long hang); the
// direct path is the reliable fallback for a one-off production build.
const TURSO_DIRECT = process.env.TURSO_DIRECT === '1';

let _client: Client | null = null;
let _synced = false;

async function getClient(): Promise<Client> {
  if (_client) return _client;
  if (TURSO_URL && TURSO_DIRECT) {
    _client = createClient({ url: TURSO_URL, authToken: TURSO_TOKEN, intMode: 'number' });
    return _client;
  }
  _client = TURSO_URL
    ? createClient({ url: `file:${LOCAL_DB_PATH}`, syncUrl: TURSO_URL, authToken: TURSO_TOKEN, intMode: 'number' })
    : createClient({ url: `file:${LOCAL_DB_PATH}`, intMode: 'number' });
  if (TURSO_URL && !_synced) {
    await _client.sync();
    _synced = true;
  }
  return _client;
}

async function all(sql: string, args: unknown[] = []): Promise<any[]> {
  const client = await getClient();
  const result = await client.execute({ sql, args: args as any[] });
  return result.rows as unknown as any[];
}

async function get(sql: string, args: unknown[] = []): Promise<any | undefined> {
  const rows = await all(sql, args);
  return rows[0];
}

export async function latestSeasonYear(): Promise<number> {
  const row = await get(`SELECT MAX(season_year) AS y FROM meets`);
  return (row?.y as number | null) ?? new Date().getFullYear();
}

// Rankings lag the meet calendar: a new season can have meets before enough
// scored races exist for a board. Use the most recent published rankings
// season for rankings surfaces so /rankings and the team directory never
// link to an empty division page.
export async function latestRankingsSeason(): Promise<number> {
  const row = await get(`SELECT MAX(season_year) AS y FROM rankings`);
  return (row?.y as number | null) ?? (await latestSeasonYear());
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

export async function getLatestMeet() {
  const row = await get(`${MEET_SELECT} WHERE m.published = 1 ORDER BY m.date DESC LIMIT 1`);
  return mapMeet(row);
}

export async function getAllMeets() {
  // Guard against dirty rows (blank/NULL slug) — they'd crash Astro's
  // getStaticPaths with an empty [slug] param and fail the whole build.
  const rows = await all(
    `${MEET_SELECT} WHERE m.published = 1 AND m.slug IS NOT NULL AND m.slug != '' ORDER BY m.date DESC`
  );
  return rows.map(mapMeet);
}

export async function getMeetBySlug(slug: string) {
  const row = await get(`${MEET_SELECT} WHERE m.slug = ? AND m.published = 1`, [slug]);
  return mapMeet(row);
}

export async function getUpcomingMeets(limit = 5) {
  const today = new Date().toISOString().split('T')[0];
  const rows = await all(`${MEET_SELECT} WHERE m.date >= ? ORDER BY m.date ASC LIMIT ?`, [today, limit]);
  return rows.map(mapMeet);
}

// ─── Races ──────────────────────────────────────────────────────────────────
// A meet can host multiple scored races (state/district classification
// splits, or talent-seeded heats at large invitationals) — these let a page
// render "one results block per race" instead of assuming exactly one race
// per gender.

export async function getRacesForMeet(meetId: number) {
  const rows = await all(
    `SELECT id, gender, classification, heat_label FROM races
     WHERE meet_id = ? ORDER BY gender, classification, heat_label`,
    [meetId]
  );
  return rows as Array<{ id: number; gender: 'M' | 'F'; classification: string | null; heat_label: string }>;
}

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

const RESULT_SELECT = `
  SELECT r.*, a.name AS athlete_name, a.slug AS athlete_slug,
         s.name AS school_name, s.slug AS school_slug, s.city AS school_city,
         s.state AS school_state, s.is_wa_school,
         sc.classification, sc.division
  FROM results r
  JOIN athletes a ON r.athlete_id = a.id
  JOIN schools  s ON r.school_id  = s.id
  JOIN meets    m ON r.meet_id    = m.id
  LEFT JOIN school_classifications sc ON sc.school_id = s.id AND sc.season_year = m.season_year
`;

// All results for a gender across every race at a meet (union, ordered by
// time) — good enough for "top N" summaries like the homepage's featured
// meet. Use getResultsForRace for a page that needs to respect race
// boundaries (e.g. a state meet's separate classification fields).
export async function getResultsForMeet(
  meetId: number,
  gender: 'M' | 'F' | null = null,
  limit = 10,
  waOnly = false
) {
  let sql = `${RESULT_SELECT} WHERE r.meet_id = ?`;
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

  const rows = await all(sql, params);
  return rows.map(mapResult);
}

export async function getResultsForRace(raceId: number, limit = 50, waOnly = false) {
  let sql = `${RESULT_SELECT} WHERE r.race_id = ?`;
  const params: any[] = [raceId];
  if (waOnly) sql += ' AND s.is_wa_school = 1';
  sql += ' ORDER BY r.time_seconds ASC LIMIT ?';
  params.push(limit);

  const rows = await all(sql, params);
  return rows.map(mapResult);
}

// Official team-score summary for a scored race — the authoritative totals
// imported from the meet CSV's "Official Team Scores" section, not a recompute
// from a partial finisher list. Empty for races that were never scored.
export async function getTeamScoresForRace(raceId: number) {
  const rows = await all(
    `SELECT ts.place, ts.score, s.id AS school_id, s.name AS school_name, s.slug AS school_slug
     FROM team_scores ts
     JOIN schools s ON ts.school_id = s.id
     WHERE ts.race_id = ?
     ORDER BY ts.place ASC`,
    [raceId]
  );
  return rows.map((row: any) => ({
    place: row.place,
    score: row.score,
    schools: { id: row.school_id, name: row.school_name, slug: row.school_slug },
  }));
}

// Out-of-state schools that appear in any results at this meet, with how many
// finishers each had — drives the "Participating out-of-state teams" footer
// block on meet pages. OOS rows are hidden by default in the tables, so this
// is the discoverable list of who traveled in.
export async function getOosSchoolsForMeet(meetId: number) {
  const rows = await all(
    `SELECT s.name, s.slug, s.state, COUNT(*) AS finishers
     FROM results r
     JOIN schools s ON r.school_id = s.id
     WHERE r.meet_id = ? AND s.is_wa_school = 0
     GROUP BY s.id
     ORDER BY s.name`,
    [meetId]
  );
  return rows.map((row: any) => ({
    name: row.name,
    slug: row.slug,
    state: row.state || '',
    finishers: row.finishers,
  }));
}

// ─── Rankings ───────────────────────────────────────────────────────────────

export async function getRankings(division: string, gender: 'M' | 'F', season: number, limit = 10) {
  const rows = await all(
    `
    SELECT rk.*, s.name AS school_name, s.slug AS school_slug, s.city AS school_city
    FROM rankings rk
    JOIN schools s ON rk.school_id = s.id
    WHERE rk.division = ? AND rk.gender = ? AND rk.season_year = ?
    ORDER BY rk.top5_avg_seconds ASC
    LIMIT ?
    `,
    [division, gender, season, limit]
  );

  // rankings.division is already the season-specific classification for
  // this row — no need to join school_classifications separately here.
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
      classification: row.division,
      division: row.division,
    },
  }));
}

// Every WA team's current-season summary (both genders' rankings merged) —
// baked into a static JSON asset at build time for the /compare page's
// client-side team picker (see src/pages/compare-data.json.ts).
export async function getTeamSummaries(seasonYear: number) {
  const rows = await all(
    `
    SELECT s.slug, s.name, s.city, sc.classification,
           rk.gender, rk.top5_avg_seconds, rk.avg_speed_rating, rk.meet_count
    FROM schools s
    LEFT JOIN school_classifications sc ON sc.id = (
      SELECT sc2.id FROM school_classifications sc2
      WHERE sc2.school_id = s.id AND sc2.season_year <= ?
      ORDER BY sc2.season_year DESC LIMIT 1
    )
    LEFT JOIN rankings rk ON rk.school_id = s.id AND rk.season_year = ?
    WHERE s.is_wa_school = 1
    ORDER BY s.name ASC
    `,
    [seasonYear, seasonYear]
  );

  const bySlug = new Map<string, any>();
  for (const row of rows as any[]) {
    if (!bySlug.has(row.slug)) {
      bySlug.set(row.slug, { slug: row.slug, name: row.name, city: row.city, classification: row.classification, boys: null, girls: null });
    }
    if (row.gender) {
      const entry = { top5AvgSeconds: row.top5_avg_seconds, avgSpeedRating: row.avg_speed_rating, meetCount: row.meet_count };
      bySlug.get(row.slug)[row.gender === 'M' ? 'boys' : 'girls'] = entry;
    }
  }
  return [...bySlug.values()];
}

// ─── Speed ratings ────────────────────────────────────────────────────────

export async function getTopSpeedRatings(
  gender: 'M' | 'F' | null = null,
  division: string | null = null,
  limit = 20
) {
  let sql = `
    SELECT r.speed_rating, r.time_seconds, r.gender, r.grade, r.is_pr,
           a.name AS athlete_name, a.slug AS athlete_slug,
           s.name AS school_name, s.is_wa_school,
           sc.classification, sc.division,
           m.name AS meet_name, m.date AS meet_date,
           c.name AS course_name
    FROM results r
    JOIN athletes a ON r.athlete_id = a.id
    JOIN schools  s ON r.school_id  = s.id
    JOIN meets    m ON r.meet_id    = m.id
    LEFT JOIN courses c ON m.course_id = c.id
    LEFT JOIN school_classifications sc ON sc.school_id = s.id AND sc.season_year = m.season_year
    WHERE r.speed_rating IS NOT NULL
      -- Washington-only board. Out-of-state teams that appear at open
      -- invitationals are stored for meet-page context but never ranked or
      -- shown here; see importer/audit_schools.py for the WA/OOS audit.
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
    sql += ' AND sc.division = ?';
    params.push(division);
  }
  sql += ' ORDER BY r.speed_rating DESC LIMIT ?';
  params.push(limit);

  const rows = await all(sql, params);
  return rows.map((row: any) => ({
    speed_rating: row.speed_rating,
    time_seconds: row.time_seconds,
    gender: row.gender,
    grade: row.grade,
    is_pr: !!row.is_pr,
    athletes: { name: row.athlete_name, slug: row.athlete_slug },
    schools: { name: row.school_name, classification: row.classification, division: row.division, is_wa_school: !!row.is_wa_school },
    meets: { name: row.meet_name, date: row.meet_date, courses: row.course_name ? { name: row.course_name } : null },
  }));
}

// ─── Teams ──────────────────────────────────────────────────────────────────

// Display order for WIAA classifications: 4A, 3A, 2A, 1A, 2B, 1B.
export function sortDivisions(divisions: string[]) {
  return [...divisions].sort((a, b) => {
    const pa = a.match(/^(\d)([AB])$/i);
    const pb = b.match(/^(\d)([AB])$/i);
    if (pa && pb) {
      return Number(pb[1]) - Number(pa[1]) || (pa[2].toUpperCase() === 'A' ? -1 : 1);
    }
    if (pa) return -1;
    if (pb) return 1;
    return b.localeCompare(a);
  });
}

// Distinct classifications with a ranking for the given season, e.g.
// ['1A','2A','3A','4A'] — drives /rankings' division tabs/links. When a
// season has no published rankings yet, fall back to the latest
// classification snapshot so the division pages still exist (with honest
// empty states) instead of 404ing from footer links.
export async function getDivisions(seasonYear?: number) {
  const season = seasonYear ?? (await latestSeasonYear());
  const rows = await all(
    `SELECT DISTINCT division FROM rankings
     WHERE season_year = ? AND division IS NOT NULL AND division <> ''
     ORDER BY division ASC`,
    [season]
  );
  if (rows.length > 0) return sortDivisions(rows.map((row: any) => row.division as string));

  const fallback = await all(
    `SELECT DISTINCT classification AS division FROM school_classifications
     WHERE season_year = (SELECT MAX(season_year) FROM school_classifications WHERE season_year <= ?)
       AND classification IS NOT NULL AND classification <> ''
     ORDER BY classification ASC`,
    [season]
  );
  return sortDivisions(fallback.map((row: any) => row.division as string));
}

// `seasonYear` defaults to the most recent season in the DB — pass one
// explicitly for a historical view. Classification comes back null for a
// school with no recorded classification that season (sparse pre-2015
// coverage, or a school that never ran a classification-scored race).
export async function getAllTeams(division: string | null = null, seasonYear?: number) {
  const season = seasonYear ?? (await latestSeasonYear());
  let sql = `
    SELECT s.*, sc.classification, sc.division
    FROM schools s
    LEFT JOIN school_classifications sc ON sc.id = (
      SELECT sc2.id
      FROM school_classifications sc2
      WHERE sc2.school_id = s.id AND sc2.season_year <= ?
      ORDER BY sc2.season_year DESC
      LIMIT 1
    )
    WHERE s.is_wa_school = 1
  `;
  const params: any[] = [season];
  if (division) {
    sql += ' AND sc.division = ?';
    params.push(division);
  }
  sql += ' ORDER BY s.name ASC';
  const rows = await all(sql, params);
  // Guard against dirty rows (blank/NULL slug) — they'd crash Astro's
  // getStaticPaths with an empty [slug] param and fail the whole build.
  return (rows as any[]).filter((r: any) => r.slug && String(r.slug).trim());
}

export async function getTeamBySlug(slug: string) {
  const school = await get(`SELECT * FROM schools WHERE slug = ?`, [slug]);
  if (!school) return null;
  const currentClass = await get(
    `SELECT classification, division, season_year FROM school_classifications
     WHERE school_id = ? ORDER BY season_year DESC LIMIT 1`,
    [school.id]
  );
  return {
    ...school,
    classification: currentClass?.classification ?? null,
    division: currentClass?.division ?? null,
    classification_season: currentClass?.season_year ?? null,
  };
}

// Full classification-by-season history for a team page — oldest schools'
// worth of reclassifications first, since that's how the page presents it.
export async function getSchoolClassificationHistory(schoolId: number) {
  return all(
    `SELECT season_year, classification, division, district FROM school_classifications
     WHERE school_id = ? ORDER BY season_year DESC`,
    [schoolId]
  );
}

// This team's rankings across every season on record — for a "how has this
// program trended over the years" chart/list on the team page.
export async function getTeamRankingHistory(schoolId: number) {
  return all(
    `SELECT season_year, gender, division, top5_avg_seconds, avg_speed_rating, meet_count
     FROM rankings WHERE school_id = ? ORDER BY season_year DESC, gender ASC`,
    [schoolId]
  );
}

// A team's individual results for one season — the "top runners" list on a
// team page. WA teams only makes sense here (this is always a WA school).
export async function getTeamResults(schoolId: number, seasonYear: number, limit = 20) {
  const rows = await all(
    `
    SELECT r.*, a.name AS athlete_name, a.slug AS athlete_slug, m.name AS meet_name, m.date AS meet_date
    FROM results r
    JOIN athletes a ON r.athlete_id = a.id
    JOIN meets m ON r.meet_id = m.id
    WHERE r.school_id = ? AND m.season_year = ?
    ORDER BY r.time_seconds ASC LIMIT ?
    `,
    [schoolId, seasonYear, limit]
  );
  return rows.map((row: any) => ({
    ...mapResultBase(row),
    athletes: { name: row.athlete_name, slug: row.athlete_slug },
    meets: { name: row.meet_name, date: row.meet_date },
  }));
}

// ─── Athletes ───────────────────────────────────────────────────────────────

export async function getAthleteBySlug(slug: string) {
  return (await get(`SELECT * FROM athletes WHERE slug = ?`, [slug])) ?? null;
}

// Only athletes with at least one result get a page — avoids generating
// dead pages for any stray athlete row without race history.
export async function getAllAthleteSlugs() {
  const rows = await all(
    `SELECT DISTINCT a.slug FROM athletes a JOIN results r ON r.athlete_id = a.id
     WHERE a.slug IS NOT NULL AND a.slug != ''`
  );
  return rows.map((row: any) => row.slug as string);
}

export async function getAthleteResults(athleteId: number) {
  const rows = await all(
    `
    SELECT r.*, m.id AS meet_id, m.name AS meet_name, m.date AS meet_date, m.slug AS meet_slug,
           c.name AS course_name,
           s.name AS school_name, sc.classification
    FROM results r
    JOIN meets   m ON r.meet_id   = m.id
    JOIN schools s ON r.school_id = s.id
    LEFT JOIN courses c ON m.course_id = c.id
    LEFT JOIN school_classifications sc ON sc.school_id = s.id AND sc.season_year = m.season_year
    WHERE r.athlete_id = ?
    ORDER BY m.date DESC
    `,
    [athleteId]
  );

  return rows.map((row: any) => ({
    ...mapResultBase(row),
    meets: { id: row.meet_id, name: row.meet_name, date: row.meet_date, slug: row.meet_slug, courses: row.course_name ? { name: row.course_name } : null },
    schools: { name: row.school_name, classification: row.classification },
  }));
}

// Season-by-season enrollment history for an athlete, most recent first —
// used to show "ran for X, transferred to Y in <year>" on the athlete page.
export async function getAthleteEnrollments(athleteId: number) {
  const rows = await all(
    `
    SELECT ae.season_year, ae.is_transfer, s.name AS school_name, s.slug AS school_slug
    FROM athlete_enrollments ae
    JOIN schools s ON ae.school_id = s.id
    WHERE ae.athlete_id = ?
    ORDER BY ae.season_year DESC
    `,
    [athleteId]
  );
  return rows as Array<{ season_year: number; is_transfer: number; school_name: string; school_slug: string }>;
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

// ─── Site-wide stats ────────────────────────────────────────────────────

// Powers /state's overview counts — same shape of numbers as the homepage
// hero stat row, but with a district-level breakdown alongside them.
export async function getSiteStats(seasonYear?: number) {
  const season = seasonYear ?? (await latestSeasonYear());
  const [schools, meets, athletes, divisions, courses, districts, results] = await Promise.all([
    get(`SELECT COUNT(*) AS n FROM schools WHERE is_wa_school = 1`),
    get(`SELECT COUNT(*) AS n FROM meets WHERE season_year = ? AND published = 1`, [season]),
    get(
      `SELECT COUNT(DISTINCT r.athlete_id) AS n FROM results r JOIN meets m ON r.meet_id = m.id WHERE m.season_year = ?`,
      [season]
    ),
    get(`SELECT COUNT(DISTINCT division) AS n FROM rankings WHERE season_year = ?`, [season]),
    get(`SELECT COUNT(*) AS n FROM course_corrections`),
    get(`SELECT COUNT(DISTINCT COALESCE(district, 'Unknown')) AS n FROM schools WHERE is_wa_school = 1`),
    get(`SELECT COUNT(*) AS n FROM results`),
  ]);
  return {
    season,
    schoolsCovered: schools?.n ?? 0,
    meetsThisSeason: meets?.n ?? 0,
    athletesTracked: athletes?.n ?? 0,
    divisionsRanked: divisions?.n ?? 0,
    coursesCalibrated: courses?.n ?? 0,
    districtsCovered: districts?.n ?? 0,
    resultsRecorded: results?.n ?? 0,
  };
}

export async function getDistrictBreakdown() {
  const rows = await all(
    `SELECT COALESCE(district, 'Unknown') AS district, COUNT(*) AS school_count
     FROM schools WHERE is_wa_school = 1 GROUP BY district ORDER BY school_count DESC`
  );
  return rows as Array<{ district: string; school_count: number }>;
}

// ─── Courses ──────────────────────────────────────────────────────────────

export async function getAllCourses() {
  const rows = await all(
    `
    SELECT c.*, cc.correction_seconds, cc.confidence, cc.sample_size
    FROM courses c
    LEFT JOIN course_corrections cc ON cc.course_id = c.id
    ORDER BY c.is_reference_course DESC, c.name ASC
    `
  );
  return rows.map((row: any) => ({
    id: row.id,
    name: row.name,
    location: row.location,
    city: row.city,
    distance_meters: row.distance_meters,
    terrain_type: row.terrain_type,
    is_reference_course: !!row.is_reference_course,
    notes: row.notes,
    correction_seconds: row.correction_seconds ?? null,
    confidence: row.confidence ?? null,
  }));
}

export async function getCourseCorrections() {
  const rows = await all(
    `
    SELECT cc.*, c.name AS course_name, c.location AS course_location,
           rc.name AS reference_course_name
    FROM course_corrections cc
    JOIN courses c ON cc.course_id = c.id
    LEFT JOIN courses rc ON cc.reference_course_id = rc.id
    ORDER BY cc.correction_seconds ASC
    `
  );

  return rows.map((row: any) => ({
    id: row.id,
    correction_seconds: row.correction_seconds,
    sample_size: row.sample_size,
    confidence: row.confidence,
    courses: { name: row.course_name, location: row.course_location },
    reference_course: row.reference_course_name ? { name: row.reference_course_name } : null,
  }));
}
