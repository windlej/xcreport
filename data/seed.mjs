// data/seed.mjs
// Loads realistic Spokane-region fixture data, so the Astro site has
// something to render before the scraper has run against real Athletic.net
// meets. Targets a local libSQL file by default (no Turso account needed) —
// set TURSO_DATABASE_URL/TURSO_AUTH_TOKEN to seed a real Turso database
// instead (e.g. to bootstrap a fresh one before any real scrape has run).
//
// Usage: npm run db:seed
//        TURSO_DATABASE_URL=... TURSO_AUTH_TOKEN=... npm run db:seed
//
// Assumes an empty database — inserts aren't idempotent (by design, so a
// second accidental run fails loudly on a UNIQUE constraint instead of
// silently duplicating rows). Re-running against local data/xcreport.db is
// fine since the file is deleted first; re-running against Turso is not.

import { createClient } from '@libsql/client';
import { readFileSync, existsSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = path.join(__dirname, 'xcreport.db');
const TURSO_URL = process.env.TURSO_DATABASE_URL;

let db;
if (TURSO_URL) {
  console.log(`Seeding Turso database at ${TURSO_URL} ...`);
  db = createClient({ url: TURSO_URL, authToken: process.env.TURSO_AUTH_TOKEN, intMode: 'number' });
} else {
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(DB_PATH + suffix)) unlinkSync(DB_PATH + suffix);
  }
  db = createClient({ url: `file:${DB_PATH}`, intMode: 'number' });
}
await db.executeMultiple(readFileSync(path.join(__dirname, 'schema.sql'), 'utf-8'));

// Thin helpers around libSQL's execute() — args as an object matches the
// @name placeholders used throughout below (same style the original
// better-sqlite3 version used, so the SQL itself barely changed).
async function run(sql, args = {}) {
  const r = await db.execute({ sql, args });
  return { lastInsertRowid: Number(r.lastInsertRowid) };
}
async function get(sql, args = {}) {
  const r = await db.execute({ sql, args });
  return r.rows[0];
}

const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
const timeStr = (m, s) => m * 60 + s;
const SEASON = 2026;

// ── Courses ──────────────────────────────────────────────────────────────
const insCourse = (c) =>
  run(
    `INSERT INTO courses (name, location, city, state, distance_meters, terrain_type, is_reference_course, notes)
     VALUES (@name, @location, @city, 'WA', 5000, @terrain_type, @is_reference_course, @notes)`,
    c
  );
const sunWillows = (
  await insCourse({
    name: 'Sun Willows Golf Course', location: 'Sun Willows Golf Course, Pasco, WA', city: 'Pasco',
    terrain_type: 'golf', is_reference_course: 1,
    notes: 'WIAA State XC Championship venue. Reference course — all speed ratings anchored here.',
  })
).lastInsertRowid;
const plantesFerry = (
  await insCourse({
    name: "Plantes Ferry Sports Complex", location: 'Plantes Ferry Park, Spokane Valley, WA', city: 'Spokane Valley',
    terrain_type: 'grass', is_reference_course: 0, notes: 'Home course for GSL league meets.',
  })
).lastInsertRowid;
const finchArboretum = (
  await insCourse({
    name: 'Finch Arboretum', location: 'John A. Finch Arboretum, Spokane, WA', city: 'Spokane',
    terrain_type: 'trail', is_reference_course: 0, notes: 'Hilly, technical course used for early-season invitationals.',
  })
).lastInsertRowid;

// Course corrections are terrain-only now — every race's time is first
// distance-normalized to a 5K basis by the ratings engine (5000/distance),
// so these values are seconds-off-the-flat-golf-reference for difficulty
// alone. Positive = course runs FAST (advantage, penalized); negative =
// course runs SLOW (hilly/technical, credited). Values are rough priors.
await run(
  `INSERT INTO course_corrections (course_id, reference_course_id, correction_seconds, sample_size, confidence, season_year)
   VALUES (@course_id, @reference_course_id, @correction_seconds, @sample_size, @confidence, @season_year)`,
  { course_id: plantesFerry, reference_course_id: sunWillows, correction_seconds: 5.0, sample_size: 0, confidence: 'low', season_year: SEASON }
);
await run(
  `INSERT INTO course_corrections (course_id, reference_course_id, correction_seconds, sample_size, confidence, season_year)
   VALUES (@course_id, @reference_course_id, @correction_seconds, @sample_size, @confidence, @season_year)`,
  { course_id: finchArboretum, reference_course_id: sunWillows, correction_seconds: -15.0, sample_size: 0, confidence: 'low', season_year: SEASON }
);

// ── Schools ──────────────────────────────────────────────────────────────
// classification lives in school_classifications (season-scoped), not on
// the school row itself — schools are static identity only now.
const schoolDefs = [
  { name: 'Central Valley',  city: 'Spokane Valley', district: 'GSL', classification: '4A', mascot: 'Bears' },
  { name: 'Mead',            city: 'Mead',            district: 'GSL', classification: '4A', mascot: 'Panthers' },
  { name: 'Mt. Spokane',     city: 'Mead',            district: 'GSL', classification: '3A', mascot: 'Wildcats' },
  { name: 'University',      city: 'Spokane Valley',  district: 'GSL', classification: '3A', mascot: 'Titans' },
  { name: 'Ferris',          city: 'Spokane',         district: 'GSL', classification: '4A', mascot: 'Saxons' },
  { name: 'Lewis and Clark', city: 'Spokane',         district: 'GSL', classification: '4A', mascot: 'Tigers' },
  { name: 'Gonzaga Prep',    city: 'Spokane',         district: 'GSL', classification: '3A', mascot: 'Bullpups' },
  { name: 'East Valley',     city: 'Spokane Valley',  district: 'GSL', classification: '2A', mascot: 'Knights' },
];
async function insSchool(s) {
  // Turso's remote endpoint (unlike the local libSQL file) errors if the
  // args object has keys beyond what the SQL's named placeholders use —
  // pick only what's needed so callers can pass extra fields (e.g. a
  // schoolDefs entry's `classification`) without tripping that.
  const { name, slug, city, district, mascot } = s;
  return run(`INSERT INTO schools (name, slug, city, district, mascot, state, is_wa_school) VALUES (@name, @slug, @city, @district, @mascot, 'WA', 1)`, {
    name, slug, city, district, mascot,
  });
}
async function insClassification(c) {
  return run(
    `INSERT INTO school_classifications (school_id, season_year, classification, division, district)
     VALUES (@school_id, @season_year, @classification, @classification, @district)`,
    c
  );
}
const schoolIds = {};
for (const s of schoolDefs) {
  const { lastInsertRowid: id } = await insSchool({ ...s, slug: slugify(s.name) });
  schoolIds[s.name] = id;
  await insClassification({ school_id: id, season_year: SEASON, classification: s.classification, district: s.district });
  // one prior-season row too, so classification-change display has something to show
  await insClassification({ school_id: id, season_year: SEASON - 1, classification: s.classification, district: s.district });
}
// one out-of-state school, for the "Open Invite" / OOS-row UI path
const oosId = (
  await insSchool({ name: "Coeur d'Alene", slug: 'coeur-dalene', city: "Coeur d'Alene", district: 'Inland Empire', mascot: 'Vikings' })
).lastInsertRowid;
await run(`UPDATE schools SET state = 'ID', is_wa_school = 0 WHERE id = @id`, { id: oosId });

// ── Meets ────────────────────────────────────────────────────────────────
async function insMeet(m) {
  return run(
    `INSERT INTO meets (name, slug, date, location, course_id, level, is_open_invitational, ranking_eligible, published, athletic_net_url, season_year)
     VALUES (@name, @slug, @date, @location, @course_id, @level, @is_open_invitational, @ranking_eligible, 1, @athletic_net_url, ${SEASON})`,
    m
  );
}
const meet1 = (
  await insMeet({
    name: 'Central Valley Invitational', slug: 'central-valley-invitational-2026',
    date: '2026-08-09', location: 'Plantes Ferry Park, Spokane Valley, WA', course_id: plantesFerry,
    level: 'invitational', is_open_invitational: 1, ranking_eligible: 1,
    athletic_net_url: 'https://www.athletic.net/CrossCountry/meet/central-valley-invitational',
  })
).lastInsertRowid;
const meet2 = (
  await insMeet({
    name: 'Finch Arboretum Early Bird', slug: 'finch-arboretum-early-bird-2026',
    date: '2026-08-02', location: 'John A. Finch Arboretum, Spokane, WA', course_id: finchArboretum,
    level: 'invitational', is_open_invitational: 0, ranking_eligible: 1,
    athletic_net_url: 'https://www.athletic.net/CrossCountry/meet/finch-arboretum-early-bird',
  })
).lastInsertRowid;
// a multi-heat invitational — exercises the meets/[slug].astro per-race loop
// (talent-seeded heats, not classification-scored, so races.classification stays NULL)
const meet3 = (
  await insMeet({
    name: 'River City Invitational', slug: 'river-city-invitational-2026',
    date: '2026-08-16', location: 'John A. Finch Arboretum, Spokane, WA', course_id: finchArboretum,
    level: 'invitational', is_open_invitational: 0, ranking_eligible: 1,
    athletic_net_url: 'https://www.athletic.net/CrossCountry/meet/river-city-invitational',
  })
).lastInsertRowid;
// upcoming meets
async function insUpcoming(m) {
  return run(
    `INSERT INTO meets (name, slug, date, location, course_id, level, ranking_eligible, published, season_year)
     VALUES (@name, @slug, @date, @location, @course_id, @level, 1, 1, ${SEASON})`,
    m
  );
}
await insUpcoming({ name: 'GSL League Meet #2', slug: 'gsl-league-meet-2-2026', date: '2026-08-27', location: 'Plantes Ferry Park, Spokane Valley, WA', course_id: plantesFerry, level: 'league' });
await insUpcoming({ name: 'District 8 Championships', slug: 'district-8-championships-2026', date: '2026-10-25', location: 'Plantes Ferry Park, Spokane Valley, WA', course_id: plantesFerry, level: 'district' });
await insUpcoming({ name: 'WIAA State Championships', slug: 'wiaa-state-championships-2026', date: '2026-11-08', location: 'Sun Willows Golf Course, Pasco, WA', course_id: sunWillows, level: 'state' });

// ── Races ────────────────────────────────────────────────────────────────
async function insRace(meet_id, gender, classification, heat_label) {
  return run(
    `INSERT INTO races (meet_id, gender, classification, heat_label) VALUES (@meet_id, @gender, @classification, @heat_label)`,
    { meet_id, gender, classification, heat_label }
  );
}
const boysRace1 = (await insRace(meet1, 'M', null, 'Boys')).lastInsertRowid;
const girlsRace1 = (await insRace(meet1, 'F', null, 'Girls')).lastInsertRowid;
const boysRace2 = (await insRace(meet2, 'M', null, 'Boys')).lastInsertRowid;
const girlsRace2 = (await insRace(meet2, 'F', null, 'Girls')).lastInsertRowid;
const boysRace3a = (await insRace(meet3, 'M', null, 'Varsity Boys Race 1')).lastInsertRowid;
const boysRace3b = (await insRace(meet3, 'M', null, 'Varsity Boys Race 2')).lastInsertRowid;
const girlsRace3 = (await insRace(meet3, 'F', null, 'Varsity Girls')).lastInsertRowid;

// ── Athletes + Results ───────────────────────────────────────────────────
async function insAthlete(name, slug, grad_year, gender) {
  await run(`INSERT OR IGNORE INTO athletes (name, slug, grad_year, gender) VALUES (@name, @slug, @grad_year, @gender)`, { name, slug, grad_year, gender });
  return get(`SELECT id FROM athletes WHERE slug = @slug`, { slug });
}
async function insResult(r) {
  return run(
    `INSERT INTO results (race_id, meet_id, athlete_id, school_id, gender, grade, time_seconds, place, team_place, is_pr, is_distance_pr, speed_rating)
     VALUES (@race_id, @meet_id, @athlete_id, @school_id, @gender, @grade, @time_seconds, @place, @team_place, @is_pr, @is_distance_pr, @speed_rating)`,
    r
  );
}
async function insEnrollment(e) {
  return run(
    `INSERT OR IGNORE INTO athlete_enrollments (athlete_id, school_id, season_year, is_transfer)
     VALUES (@athlete_id, @school_id, @season_year, @is_transfer)`,
    e
  );
}

const boysNames = ['Jake Reinholt','Owen Marsh','Caleb Voss','Dominic Reyes','Elias Thorne','Nolan Prescott','Micah Sawyer','Beckett Larue','Wyatt Chandler','Rowan Ashby','Silas Duncan','Grant Whitfield','Theo Bramblett','Finn Castellan','Judah Merritt','Asher Kowalski','Bryce Halloran','Colt Meservey','Desmond Yates','Ezra Talbot'];
const girlsNames = ['Ava Chen','Sophie Marchetti','Ella Nakamura','Ruby Sandoval','Nora Whitfield','Claire Delacroix','Maya Osei','Lucy Berglund','Piper Aldrich','Iris Kowalczyk','Sadie Trumbull','June Falconer','Wren Ostrander','Vivian Roque','Freya Lindqvist','Talia Brandvold','Josie Pemberton','Cora Vandermeer','Nadia Ostrom','Willa Kirchner'];

// Stable per-name grade/school, computed once from the FULL name lists —
// several meets below pass a *slice* of these names (e.g. River City's
// split boys heats). Deriving grade/school from a slice-local index would
// silently assign the same fake runner a different grade (and therefore a
// different slug/identity) depending on which slice they appear in, which
// breaks cross-meet athlete matching. Keying by name instead keeps one
// runner one identity everywhere, same as it would be scraped from a real
// Athletic.net athlete ID.
const scoringSchools = schoolDefs.slice(0, 4).map((s) => s.name);
const nonScoringSchool = schoolDefs[4].name;
function buildProfiles(names) {
  const profiles = new Map();
  names.forEach((name, i) => {
    let school;
    if (i === names.length - 1) school = "Coeur d'Alene";
    else if (i >= names.length - 3) school = nonScoringSchool;
    else school = scoringSchools[i % scoringSchools.length];
    profiles.set(name, { school, grade: 9 + (i % 4) });
  });
  return profiles;
}
const athleteProfiles = new Map([...buildProfiles(boysNames), ...buildProfiles(girlsNames)]);

// correction from Plantes Ferry -> Sun Willows reference is -8.5s (course runs fast),
// speed rating formula per site copy: (1560 - time_seconds - course_correction) / 3
function speedRating(timeSeconds, correction) {
  return Math.round(((1560 - timeSeconds - correction) / 3) * 10) / 10;
}

// Also records a season enrollment (and transfer flag) for each athlete as
// results are seeded, same as the scraper does.
async function seedRaceResults(raceId, meetId, courseCorrection, gender, names, base) {
  let place = 1;
  const teamPlaceCounters = {};
  const entries = names.map((name, i) => {
    const { school, grade } = athleteProfiles.get(name);
    const timeSeconds = base + i * 4 + (i % 3 === 0 ? 2 : 0);
    return { name, school, timeSeconds, grade };
  }).sort((a, b) => a.timeSeconds - b.timeSeconds);

  for (const e of entries) {
    const gradYear = 2029 - (e.grade - 9);
    const { id: athleteId } = await insAthlete(e.name, `${slugify(e.name)}-${gradYear}`, gradYear, gender);
    const schoolId = schoolIds[e.school] ?? oosId;
    const isWa = e.school !== "Coeur d'Alene";
    teamPlaceCounters[e.school] = (teamPlaceCounters[e.school] ?? 0) + 1;
    await insResult({
      race_id: raceId, meet_id: meetId, athlete_id: athleteId, school_id: schoolId, gender, grade: e.grade,
      time_seconds: e.timeSeconds, place, team_place: teamPlaceCounters[e.school],
      is_pr: place <= 5 ? 1 : 0, is_distance_pr: 0,
      speed_rating: isWa ? speedRating(e.timeSeconds, courseCorrection) : null,
    });
    await insEnrollment({ athlete_id: athleteId, school_id: schoolId, season_year: SEASON, is_transfer: 0 });
    place++;
  }
}

await seedRaceResults(boysRace1, meet1, -8.5, 'M', boysNames, timeStr(16, 10));
await seedRaceResults(girlsRace1, meet1, -8.5, 'F', girlsNames, timeStr(19, 20));
await seedRaceResults(boysRace2, meet2, 22.0, 'M', boysNames, timeStr(16, 45));
await seedRaceResults(girlsRace2, meet2, 22.0, 'F', girlsNames, timeStr(19, 55));
// River City: split boys into two heats (talent-seeded, not by school), one girls heat
await seedRaceResults(boysRace3a, meet3, 22.0, 'M', boysNames.slice(0, 10), timeStr(16, 30));
await seedRaceResults(boysRace3b, meet3, 22.0, 'M', boysNames.slice(10), timeStr(17, 30));
await seedRaceResults(girlsRace3, meet3, 22.0, 'F', girlsNames, timeStr(20, 10));

// ── Transfer example ──────────────────────────────────────────────────────
// Give one athlete a prior-season enrollment at a different school, so the
// athlete page's transfer history has something real to show.
const transferAthlete = await get(`SELECT id FROM athletes WHERE slug = @slug`, { slug: `${slugify('Jake Reinholt')}-2029` });
if (transferAthlete) {
  await insEnrollment({ athlete_id: transferAthlete.id, school_id: schoolIds['Mead'], season_year: SEASON - 1, is_transfer: 0 });
  await run(`UPDATE athlete_enrollments SET is_transfer = 1 WHERE athlete_id = @athlete_id AND season_year = @season_year`, {
    athlete_id: transferAthlete.id, season_year: SEASON,
  });
}

// ── Rankings (season snapshot) ───────────────────────────────────────────
async function insRanking(r) {
  return run(
    `INSERT INTO rankings (season_year, gender, division, school_id, top5_avg_seconds, avg_speed_rating, meet_count)
     VALUES (${SEASON}, @gender, @division, @school_id, @top5_avg_seconds, @avg_speed_rating, @meet_count)`,
    r
  );
}
let i = 0;
for (const s of schoolDefs) {
  for (const gender of ['M', 'F']) {
    const base = gender === 'M' ? timeStr(16, 20) : timeStr(19, 30);
    await insRanking({
      gender, division: s.classification, school_id: schoolIds[s.name],
      top5_avg_seconds: base + i * 7, avg_speed_rating: speedRating(base + i * 7, 0),
      meet_count: 2,
    });
  }
  i++;
}

// ── Blog posts ───────────────────────────────────────────────────────────
async function insBlog(b) {
  return run(
    `INSERT INTO blog_posts (slug, title, excerpt, body_md, published_at, tags, featured, meet_id)
     VALUES (@slug, @title, @excerpt, @body_md, @published_at, @tags, @featured, @meet_id)`,
    b
  );
}
await insBlog({
  slug: 'central-valley-invite-recap', title: 'Central Valley Invitational: Bears and Panthers Set the Pace',
  excerpt: 'A fast morning at Plantes Ferry as GSL contenders open the season with statement performances.',
  body_md: '# Recap\n\nFull recap coming soon.', published_at: '2026-08-10', tags: JSON.stringify(['meet-recap', '4A']),
  featured: 1, meet_id: meet1,
});
await insBlog({
  slug: 'course-corrections-explained', title: 'How XCReport Course Corrections Work',
  excerpt: 'Why a 16:45 at Finch Arboretum isn’t the same as a 16:45 at Sun Willows — and how we adjust for it.',
  body_md: '# Course Corrections\n\nDetails coming soon.', published_at: '2026-07-28', tags: JSON.stringify(['explainer']),
  featured: 0, meet_id: null,
});

db.close();
console.log(`Seeded ${TURSO_URL ?? DB_PATH}`);
