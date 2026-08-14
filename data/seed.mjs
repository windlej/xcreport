// data/seed.mjs
// Builds data/xcreport.db from data/schema.sql and loads it with realistic
// Spokane-region fixture data, so the Astro site has something to render
// before the scraper has run against real Athletic.net meets.
//
// Usage: npm run db:seed

import Database from 'better-sqlite3';
import { readFileSync, existsSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = path.join(__dirname, 'xcreport.db');

if (existsSync(DB_PATH)) unlinkSync(DB_PATH);
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.exec(readFileSync(path.join(__dirname, 'schema.sql'), 'utf-8'));

const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
const timeStr = (m, s) => m * 60 + s;

// ── Courses ──────────────────────────────────────────────────────────────
const insCourse = db.prepare(`
  INSERT INTO courses (name, location, city, state, distance_meters, terrain_type, is_reference_course, notes)
  VALUES (@name, @location, @city, 'WA', 5000, @terrain_type, @is_reference_course, @notes)
`);
const sunWillows = insCourse.run({
  name: 'Sun Willows Golf Course', location: 'Sun Willows Golf Course, Pasco, WA', city: 'Pasco',
  terrain_type: 'golf', is_reference_course: 1,
  notes: 'WIAA State XC Championship venue. Reference course — all speed ratings anchored here.',
}).lastInsertRowid;
const plantesFerry = insCourse.run({
  name: "Plantes Ferry Sports Complex", location: 'Plantes Ferry Park, Spokane Valley, WA', city: 'Spokane Valley',
  terrain_type: 'grass', is_reference_course: 0, notes: 'Home course for GSL league meets.',
}).lastInsertRowid;
const finchArboretum = insCourse.run({
  name: 'Finch Arboretum', location: 'John A. Finch Arboretum, Spokane, WA', city: 'Spokane',
  terrain_type: 'trail', is_reference_course: 0, notes: 'Hilly, technical course used for early-season invitationals.',
}).lastInsertRowid;

db.prepare(`
  INSERT INTO course_corrections (course_id, reference_course_id, correction_seconds, sample_size, confidence, season_year)
  VALUES (?, ?, ?, ?, ?, ?)
`).run(plantesFerry, sunWillows, -8.5, 24, 'medium', 2026);
db.prepare(`
  INSERT INTO course_corrections (course_id, reference_course_id, correction_seconds, sample_size, confidence, season_year)
  VALUES (?, ?, ?, ?, ?, ?)
`).run(finchArboretum, sunWillows, 22.0, 15, 'medium', 2026);

// ── Schools ──────────────────────────────────────────────────────────────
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
const insSchool = db.prepare(`
  INSERT INTO schools (name, slug, city, district, classification, division, mascot, state, is_wa_school)
  VALUES (@name, @slug, @city, @district, @classification, @classification, @mascot, 'WA', 1)
`);
const schoolIds = {};
for (const s of schoolDefs) {
  const id = insSchool.run({ ...s, slug: slugify(s.name) }).lastInsertRowid;
  schoolIds[s.name] = id;
}
// one out-of-state school, for the "Open Invite" / OOS-row UI path
const oosId = insSchool.run({
  name: 'Coeur d\'Alene', slug: 'coeur-dalene', city: "Coeur d'Alene", district: 'Inland Empire',
  classification: '5A', mascot: 'Vikings',
}).lastInsertRowid;
db.prepare(`UPDATE schools SET state = 'ID', is_wa_school = 0 WHERE id = ?`).run(oosId);

// ── Meets ────────────────────────────────────────────────────────────────
const insMeet = db.prepare(`
  INSERT INTO meets (name, slug, date, location, course_id, level, is_open_invitational, ranking_eligible, published, athletic_net_url, season_year)
  VALUES (@name, @slug, @date, @location, @course_id, @level, @is_open_invitational, @ranking_eligible, 1, @athletic_net_url, 2026)
`);
const meet1 = insMeet.run({
  name: 'Central Valley Invitational', slug: 'central-valley-invitational-2026',
  date: '2026-08-09', location: 'Plantes Ferry Park, Spokane Valley, WA', course_id: plantesFerry,
  level: 'invitational', is_open_invitational: 1, ranking_eligible: 1,
  athletic_net_url: 'https://www.athletic.net/CrossCountry/meet/central-valley-invitational',
}).lastInsertRowid;
const meet2 = insMeet.run({
  name: 'Finch Arboretum Early Bird', slug: 'finch-arboretum-early-bird-2026',
  date: '2026-08-02', location: 'John A. Finch Arboretum, Spokane, WA', course_id: finchArboretum,
  level: 'invitational', is_open_invitational: 0, ranking_eligible: 1,
  athletic_net_url: 'https://www.athletic.net/CrossCountry/meet/finch-arboretum-early-bird',
}).lastInsertRowid;
// upcoming meets
const insUpcoming = db.prepare(`
  INSERT INTO meets (name, slug, date, location, course_id, level, ranking_eligible, published, season_year)
  VALUES (@name, @slug, @date, @location, @course_id, @level, 1, 1, 2026)
`);
insUpcoming.run({ name: 'GSL League Meet #2', slug: 'gsl-league-meet-2-2026', date: '2026-08-27', location: 'Plantes Ferry Park, Spokane Valley, WA', course_id: plantesFerry, level: 'league' });
insUpcoming.run({ name: 'District 8 Championships', slug: 'district-8-championships-2026', date: '2026-10-25', location: 'Plantes Ferry Park, Spokane Valley, WA', course_id: plantesFerry, level: 'district' });
insUpcoming.run({ name: 'WIAA State Championships', slug: 'wiaa-state-championships-2026', date: '2026-11-08', location: 'Sun Willows Golf Course, Pasco, WA', course_id: sunWillows, level: 'state' });

// ── Athletes + Results ───────────────────────────────────────────────────
const insAthleteRaw = db.prepare(`INSERT OR IGNORE INTO athletes (name, slug, grad_year, gender) VALUES (?, ?, ?, ?)`);
const getAthleteBySlug = db.prepare(`SELECT id FROM athletes WHERE slug = ?`);
const insAthlete = {
  run(name, slug, gradYear, gender) {
    insAthleteRaw.run(name, slug, gradYear, gender);
    return getAthleteBySlug.get(slug);
  },
};
const insResult = db.prepare(`
  INSERT INTO results (meet_id, athlete_id, school_id, gender, grade, time_seconds, place, team_place, is_pr, is_distance_pr, speed_rating)
  VALUES (@meet_id, @athlete_id, @school_id, @gender, @grade, @time_seconds, @place, @team_place, @is_pr, @is_distance_pr, @speed_rating)
`);

const boysNames = ['Jake Reinholt','Owen Marsh','Caleb Voss','Dominic Reyes','Elias Thorne','Nolan Prescott','Micah Sawyer','Beckett Larue','Wyatt Chandler','Rowan Ashby','Silas Duncan','Grant Whitfield','Theo Bramblett','Finn Castellan','Judah Merritt','Asher Kowalski','Bryce Halloran','Colt Meservey','Desmond Yates','Ezra Talbot'];
const girlsNames = ['Ava Chen','Sophie Marchetti','Ella Nakamura','Ruby Sandoval','Nora Whitfield','Claire Delacroix','Maya Osei','Lucy Berglund','Piper Aldrich','Iris Kowalczyk','Sadie Trumbull','June Falconer','Wren Ostrander','Vivian Roque','Freya Lindqvist','Talia Brandvold','Josie Pemberton','Cora Vandermeer','Nadia Ostrom','Willa Kirchner'];

// correction from Plantes Ferry -> Sun Willows reference is -8.5s (course runs fast),
// speed rating formula per site copy: (1560 - time_seconds - course_correction) / 3
function speedRating(timeSeconds, correction) {
  return Math.round(((1560 - timeSeconds - correction) / 3) * 10) / 10;
}

function seedMeetResults(meetId, courseCorrection, baseBoysSeconds, baseGirlsSeconds) {
  for (const [gender, names, base] of [['M', boysNames, baseBoysSeconds], ['F', girlsNames, baseGirlsSeconds]]) {
    let place = 1;
    const teamPlaceCounters = {};
    // shuffle a deterministic spread of times across schools — concentrate
    // runners on 4 schools (5 each) so team scoring (5+ WA finishers) works,
    // with 2 runners for a 5th school (below scoring threshold) and 1 OOS
    // athlete to exercise the out-of-state row/badge path.
    const scoringSchools = schoolDefs.slice(0, 4).map((s) => s.name);
    const nonScoringSchool = schoolDefs[4].name;
    const entries = names.map((name, i) => {
      let school;
      if (i === names.length - 1) school = "Coeur d'Alene";
      else if (i >= names.length - 3) school = nonScoringSchool;
      else school = scoringSchools[i % scoringSchools.length];
      const timeSeconds = base + i * 4 + (i % 3 === 0 ? 2 : 0);
      const grade = 9 + (i % 4);
      return { name, school, timeSeconds, grade };
    }).sort((a, b) => a.timeSeconds - b.timeSeconds);

    for (const e of entries) {
      const athleteId = insAthlete.run(e.name, `${slugify(e.name)}-${2029 - (e.grade - 9)}`, 2029 - (e.grade - 9), gender).id;
      const schoolId = schoolIds[e.school] ?? oosId;
      const isWa = e.school !== "Coeur d'Alene";
      teamPlaceCounters[e.school] = (teamPlaceCounters[e.school] ?? 0) + 1;
      insResult.run({
        meet_id: meetId, athlete_id: athleteId, school_id: schoolId, gender, grade: e.grade,
        time_seconds: e.timeSeconds, place, team_place: teamPlaceCounters[e.school],
        is_pr: place <= 5 ? 1 : 0, is_distance_pr: 0,
        speed_rating: isWa ? speedRating(e.timeSeconds, courseCorrection) : null,
      });
      place++;
    }
  }
}

seedMeetResults(meet1, -8.5, timeStr(16, 10), timeStr(19, 20));
seedMeetResults(meet2, 22.0, timeStr(16, 45), timeStr(19, 55));

// ── Rankings (season snapshot) ───────────────────────────────────────────
const insRanking = db.prepare(`
  INSERT INTO rankings (season_year, gender, division, school_id, top5_avg_seconds, avg_speed_rating, meet_count)
  VALUES (2026, @gender, @division, @school_id, @top5_avg_seconds, @avg_speed_rating, @meet_count)
`);
let i = 0;
for (const s of schoolDefs) {
  for (const gender of ['M', 'F']) {
    const base = gender === 'M' ? timeStr(16, 20) : timeStr(19, 30);
    insRanking.run({
      gender, division: s.classification, school_id: schoolIds[s.name],
      top5_avg_seconds: base + i * 7, avg_speed_rating: speedRating(base + i * 7, 0),
      meet_count: 2,
    });
  }
  i++;
}

// ── Blog posts ───────────────────────────────────────────────────────────
const insBlog = db.prepare(`
  INSERT INTO blog_posts (slug, title, excerpt, body_md, published_at, tags, featured, meet_id)
  VALUES (@slug, @title, @excerpt, @body_md, @published_at, @tags, @featured, @meet_id)
`);
insBlog.run({
  slug: 'central-valley-invite-recap', title: 'Central Valley Invitational: Bears and Panthers Set the Pace',
  excerpt: 'A fast morning at Plantes Ferry as GSL contenders open the season with statement performances.',
  body_md: '# Recap\n\nFull recap coming soon.', published_at: '2026-08-10', tags: JSON.stringify(['meet-recap', '4A']),
  featured: 1, meet_id: meet1,
});
insBlog.run({
  slug: 'course-corrections-explained', title: 'How XCReport Course Corrections Work',
  excerpt: 'Why a 16:45 at Finch Arboretum isn’t the same as a 16:45 at Sun Willows — and how we adjust for it.',
  body_md: '# Course Corrections\n\nDetails coming soon.', published_at: '2026-07-28', tags: JSON.stringify(['explainer']),
  featured: 0, meet_id: null,
});

db.close();
console.log(`Seeded ${DB_PATH}`);
