-- ═══════════════════════════════════════════════════════════════════
-- XCReport.com — SQLite schema
-- Ported from the original Supabase/Postgres design. Same shape, minus
-- UUIDs (SQLite uses INTEGER PRIMARY KEY) and Postgres-only features.
-- Applied by data/seed.mjs and by the scraper before it upserts rows.
-- ═══════════════════════════════════════════════════════════════════

PRAGMA foreign_keys = ON;

-- ── COURSES ────────────────────────────────────────────────────────
-- XC times are course-specific. A PR at Finch != a PR at Sun Willows.
CREATE TABLE IF NOT EXISTS courses (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  name                TEXT NOT NULL,
  location            TEXT,
  city                TEXT,
  state               TEXT DEFAULT 'WA',
  distance_meters     INTEGER DEFAULT 5000,
  terrain_type        TEXT CHECK (terrain_type IN ('grass','golf','trail','mixed','road')),
  is_reference_course INTEGER NOT NULL DEFAULT 0,  -- Sun Willows GC = 1
  notes               TEXT,
  created_at          TEXT DEFAULT (datetime('now'))
);

-- Only one reference course allowed
CREATE UNIQUE INDEX IF NOT EXISTS one_reference_course ON courses (is_reference_course)
  WHERE is_reference_course = 1;

-- ── SCHOOLS ────────────────────────────────────────────────────────
-- Static identity only. Classification/division change every ~2 years
-- (WIAA reclassification) so they live in school_classifications below,
-- keyed per season — never treat a school's division as fixed.
CREATE TABLE IF NOT EXISTS schools (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  name              TEXT NOT NULL,
  slug              TEXT UNIQUE NOT NULL,   -- e.g. 'central-valley', 'mead'
  city              TEXT,
  district          TEXT,                   -- e.g. 'GSL', 'District 8'
  mascot            TEXT,
  state             TEXT NOT NULL DEFAULT 'WA',
  is_wa_school      INTEGER NOT NULL DEFAULT 1,
  is_eligible       INTEGER NOT NULL DEFAULT 1,
  athletic_net_id   TEXT UNIQUE,            -- Athletic.net school ID — primary dedup key
  created_at        TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_schools_state ON schools (state);
CREATE INDEX IF NOT EXISTS idx_schools_is_wa ON schools (is_wa_school);

-- ── SCHOOL CLASSIFICATIONS ─────────────────────────────────────────
-- A school's WIAA classification/division for one season. Populated
-- as a byproduct of scraping classification-scored races (district/
-- regional/state) — see races.classification. Some schools in sparse
-- historical seasons will have no row here; treat as "unknown", not 0.
CREATE TABLE IF NOT EXISTS school_classifications (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  school_id      INTEGER REFERENCES schools(id) ON DELETE CASCADE,
  season_year    INTEGER NOT NULL,
  classification TEXT NOT NULL,             -- '4A','3A','2A','1A','1B', etc.
  division       TEXT,
  district       TEXT,
  UNIQUE (school_id, season_year)
);

CREATE INDEX IF NOT EXISTS idx_school_class_lookup ON school_classifications (school_id, season_year);

-- ── ATHLETES ───────────────────────────────────────────────────────
-- The person — school-agnostic. School tracked in athlete_enrollments.
CREATE TABLE IF NOT EXISTS athletes (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  name            TEXT NOT NULL,
  slug            TEXT UNIQUE NOT NULL,     -- e.g. 'jake-reinholt-2025'
  grad_year       INTEGER,
  gender          TEXT CHECK (gender IN ('M','F')),
  athletic_net_id TEXT UNIQUE,              -- stable across school changes
  created_at      TEXT DEFAULT (datetime('now'))
);

-- Name spelling variants (for deduplication)
CREATE TABLE IF NOT EXISTS athlete_aliases (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  athlete_id  INTEGER REFERENCES athletes(id) ON DELETE CASCADE,
  alias_name  TEXT NOT NULL
);

-- ── ATHLETE ENROLLMENTS ────────────────────────────────────────────
-- Tracks which school an athlete ran for, per season.
CREATE TABLE IF NOT EXISTS athlete_enrollments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  athlete_id  INTEGER REFERENCES athletes(id) ON DELETE CASCADE,
  school_id   INTEGER REFERENCES schools(id) ON DELETE CASCADE,
  season_year INTEGER NOT NULL,
  is_transfer INTEGER NOT NULL DEFAULT 0,
  notes       TEXT,
  UNIQUE (athlete_id, season_year)
);

-- ── MEETS ──────────────────────────────────────────────────────────
-- The event/day/venue. A meet can host multiple scored races — see
-- races below. athletic_net_meet_id is the primary dedup key (parsed
-- from the results URL), not the name/season slug guess.
CREATE TABLE IF NOT EXISTS meets (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  name                  TEXT NOT NULL,
  slug                  TEXT UNIQUE NOT NULL,
  athletic_net_meet_id  TEXT UNIQUE,
  date                  TEXT NOT NULL,       -- ISO date
  location              TEXT,
  course_id             INTEGER REFERENCES courses(id),
  level                 TEXT CHECK (level IN ('league','invitational','district','regional','state','other')),
  is_open_invitational  INTEGER NOT NULL DEFAULT 0,
  ranking_eligible      INTEGER NOT NULL DEFAULT 1,
  published             INTEGER NOT NULL DEFAULT 0,
  athletic_net_url      TEXT,
  season_year           INTEGER NOT NULL,
  notes                 TEXT,
  created_at            TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_meets_date         ON meets (date DESC);
CREATE INDEX IF NOT EXISTS idx_meets_season       ON meets (season_year);
CREATE INDEX IF NOT EXISTS idx_meets_published    ON meets (published);
CREATE INDEX IF NOT EXISTS idx_meets_ranking_elig ON meets (ranking_eligible);

-- ── RACES ──────────────────────────────────────────────────────────
-- One scored field within a meet. State/district races are
-- classification-scored (classification set); large invitationals
-- often split into talent/seed-based heats instead (classification
-- NULL, heat_label carries whatever Athletic.net calls it, e.g.
-- 'Varsity Boys Race 2'). athletic_net_race_id (parsed from the
-- results URL) is the primary dedup key.
CREATE TABLE IF NOT EXISTS races (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  meet_id               INTEGER REFERENCES meets(id) ON DELETE CASCADE,
  athletic_net_race_id  TEXT UNIQUE,
  gender                TEXT CHECK (gender IN ('M','F')),
  classification        TEXT,                -- NULL unless classification-scored
  heat_label            TEXT NOT NULL,        -- e.g. 'Varsity Boys', '4A Girls'
  distance_meters       INTEGER,              -- length of this race's course (5000 standard; 4828 = 3 mi — NOT ranking-eligible until course-corrected)
  created_at            TEXT DEFAULT (datetime('now')),
  UNIQUE (meet_id, gender, heat_label)
);

CREATE INDEX IF NOT EXISTS idx_races_meet ON races (meet_id);

-- ── RESULTS ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS results (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  race_id                 INTEGER REFERENCES races(id)    ON DELETE CASCADE,
  meet_id                 INTEGER REFERENCES meets(id)    ON DELETE CASCADE,  -- denormalized for simple "all results at this meet" queries
  athlete_id              INTEGER REFERENCES athletes(id) ON DELETE CASCADE,
  school_id               INTEGER REFERENCES schools(id),
  gender                  TEXT CHECK (gender IN ('M','F')),
  grade                   INTEGER CHECK (grade BETWEEN 6 AND 12),
  time_seconds            INTEGER NOT NULL,          -- e.g. 15*60+2 = 902
  place                   INTEGER,                   -- overall finish (within its race)
  team_place              INTEGER,                   -- place within their team's scoring
  is_pr                   INTEGER NOT NULL DEFAULT 0,
  is_distance_pr          INTEGER NOT NULL DEFAULT 0,
  speed_rating            REAL,                      -- computed by the ratings pipeline
  athletic_net_result_id  TEXT,                      -- Athletic.net result ID (the /result/<id>/ link)
  notes                   TEXT,
  created_at              TEXT DEFAULT (datetime('now')),
  UNIQUE (race_id, athlete_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_results_an_result ON results (athletic_net_result_id)
  WHERE athletic_net_result_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_results_race         ON results (race_id);
CREATE INDEX IF NOT EXISTS idx_results_meet         ON results (meet_id);
CREATE INDEX IF NOT EXISTS idx_results_athlete      ON results (athlete_id);
CREATE INDEX IF NOT EXISTS idx_results_school       ON results (school_id);
CREATE INDEX IF NOT EXISTS idx_results_gender       ON results (gender);
CREATE INDEX IF NOT EXISTS idx_results_time         ON results (time_seconds);
CREATE INDEX IF NOT EXISTS idx_results_speed_rating ON results (speed_rating DESC);

-- ── TEAM SCORES ──────────────────────────────────────────────────────
-- The official "Official Team Scores" totals Athletic.net publishes per
-- scored race (sum of a team's top-5 scoring positions among the races'
-- scoring field). Imported straight from the meet CSV — the authoritative
-- number, unlike a client-side recompute from a partial finisher list.
CREATE TABLE IF NOT EXISTS team_scores (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  race_id     INTEGER REFERENCES races(id)    ON DELETE CASCADE,
  school_id   INTEGER REFERENCES schools(id)  ON DELETE CASCADE,
  place       INTEGER NOT NULL,               -- official team place in that race
  score       INTEGER NOT NULL,               -- official point total
  notes       TEXT,
  UNIQUE (race_id, school_id)
);

CREATE INDEX IF NOT EXISTS idx_team_scores_race ON team_scores (race_id);

-- ── COURSE CORRECTIONS ─────────────────────────────────────────────
-- How many seconds fast/slow each course runs vs the reference course,
-- applied to distance-normalized (5K-basis) times. Positive = the course
-- runs FAST (an advantage, so the rating subtracts it); negative = it runs
-- SLOW (hilly/technical, credited). Sun Willows GC = 0.
CREATE TABLE IF NOT EXISTS course_corrections (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  course_id           INTEGER REFERENCES courses(id) ON DELETE CASCADE,
  reference_course_id INTEGER REFERENCES courses(id),
  correction_seconds  REAL NOT NULL,          -- positive = runs fast; negative = runs slow
  sample_size         INTEGER DEFAULT 0,
  confidence          TEXT CHECK (confidence IN ('low','medium','high')),
  season_year         INTEGER NOT NULL,
  last_updated        TEXT DEFAULT (datetime('now')),
  UNIQUE (course_id, reference_course_id, season_year)
);

-- ── RACE RATINGS ───────────────────────────────────────────────────
-- course_corrections above is the slow-moving "this course/season runs N
-- seconds off the reference" prior. This table is the fast-moving per-race
-- deviation from that prior (weather, field quality, a muddy Saturday) —
-- computed by scraper/src/ratings/. method_a is a common-runner comparison
-- against earlier-rated races; method_b is derived from each runner's own
-- rating history. effective correction = manual_override if set, else
-- final_correction — manual_override is how a human overrides/corrects the
-- pipeline's number (never overwritten by a recompute).
CREATE TABLE IF NOT EXISTS race_ratings (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  race_id               INTEGER REFERENCES races(id) ON DELETE CASCADE,
  method_a_correction   REAL,
  method_a_sample_size  INTEGER,
  method_b_correction   REAL,
  method_b_sample_size  INTEGER,
  final_correction      REAL NOT NULL,
  manual_override       REAL,
  confidence            TEXT CHECK (confidence IN ('low','medium','high')),
  notes                 TEXT,
  computed_at           TEXT DEFAULT (datetime('now')),
  UNIQUE (race_id)
);

-- Audit trail: which earlier races fed a given race's method_a correction,
-- and how (shared runners, average time delta, weight in the blend).
CREATE TABLE IF NOT EXISTS race_comparisons (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  race_id               INTEGER REFERENCES races(id) ON DELETE CASCADE,
  comparison_race_id    INTEGER REFERENCES races(id),
  shared_athlete_count  INTEGER,
  avg_delta_seconds     REAL,
  weight                REAL
);

CREATE INDEX IF NOT EXISTS idx_race_comparisons_race ON race_comparisons (race_id);

-- ── SEASON RANKINGS ────────────────────────────────────────────────
-- Materialized cache — recomputed by the scraper pipeline after each new meet.
CREATE TABLE IF NOT EXISTS rankings (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  season_year       INTEGER NOT NULL,
  gender            TEXT CHECK (gender IN ('M','F')),
  division          TEXT,
  school_id         INTEGER REFERENCES schools(id) ON DELETE CASCADE,
  top5_avg_seconds  INTEGER,
  avg_speed_rating  REAL,
  meet_count        INTEGER DEFAULT 0,
  last_updated      TEXT DEFAULT (datetime('now')),
  UNIQUE (season_year, gender, division, school_id)
);

CREATE INDEX IF NOT EXISTS idx_rankings_lookup ON rankings (season_year, gender, division, top5_avg_seconds);

-- ── STATE CHAMPIONSHIPS (historical archive) ───────────────────────
-- One row per historical WIAA state team title, sourced from the 2022
-- Washington Cross Country State Championships statistical analysis
-- document ("TEAM STATE TITLES BY DIVISION" section; c/o Will Woodward
-- & Rod Wilcox / King's XC). These are championship facts that predate
-- Athletic.net — there is no race/results record for them, so they don't
-- live in meets/races/results. school_id links the archive to live school
-- rows (shared athletes/school profiles); school_name is kept denormalized
-- as source truth so records survive renames/closures. classification keeps
-- the archive's literal division ('B' is the pre-1B/2B split division —
-- not an anachronism).
CREATE TABLE IF NOT EXISTS state_championships (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  season_year    INTEGER NOT NULL,
  gender         TEXT CHECK (gender IN ('M','F')),
  classification TEXT NOT NULL,             -- literal from archive: '4A','3A','2A','1A','B'
  school_id      INTEGER REFERENCES schools(id) ON DELETE SET NULL,
  school_name    TEXT NOT NULL,             -- denormalized source truth
  place          INTEGER NOT NULL DEFAULT 1, -- archive records champions (1); reserved for future full podiums
  source_file    TEXT,
  notes          TEXT,
  created_at     TEXT DEFAULT (datetime('now')),
  --   UNIQUE allows multiple winners per (season_year, gender, classification):
-- pre-1993 the top division was split into classes (e.g. Richland + Curtis
-- both won 1971-74) that the archive buckets into one modern place, so a
-- (school, year, division, gender) is the unique unit the archive keeps.
  UNIQUE (season_year, gender, classification, school_id)
);

CREATE INDEX IF NOT EXISTS idx_state_champs_school ON state_championships (school_id);
CREATE INDEX IF NOT EXISTS idx_state_champs_year   ON state_championships (season_year);

-- ── BLOG POSTS ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS blog_posts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  slug          TEXT UNIQUE NOT NULL,
  title         TEXT NOT NULL,
  excerpt       TEXT,
  body_md       TEXT,
  author        TEXT DEFAULT 'XCReport',
  published_at  TEXT,
  tags          TEXT,                        -- JSON array, e.g. '["meet-recap","4A"]'
  featured      INTEGER NOT NULL DEFAULT 0,
  meet_id       INTEGER REFERENCES meets(id),
  created_at    TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_blog_published ON blog_posts (published_at DESC);
CREATE INDEX IF NOT EXISTS idx_blog_featured  ON blog_posts (featured);
