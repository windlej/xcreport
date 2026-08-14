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
CREATE TABLE IF NOT EXISTS schools (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  name              TEXT NOT NULL,
  slug              TEXT UNIQUE NOT NULL,   -- e.g. 'central-valley', 'mead'
  city              TEXT,
  district          TEXT,                   -- e.g. 'GSL', 'District 8'
  classification    TEXT,                   -- '4A','3A','2A','1A','MS'
  division          TEXT,                   -- same as classification for WA
  mascot            TEXT,
  state             TEXT NOT NULL DEFAULT 'WA',
  is_wa_school      INTEGER NOT NULL DEFAULT 1,
  is_eligible       INTEGER NOT NULL DEFAULT 1,
  athletic_net_id   TEXT UNIQUE,            -- Athletic.net school ID
  created_at        TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_schools_state    ON schools (state);
CREATE INDEX IF NOT EXISTS idx_schools_division ON schools (division);
CREATE INDEX IF NOT EXISTS idx_schools_is_wa    ON schools (is_wa_school);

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
CREATE TABLE IF NOT EXISTS meets (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  name                  TEXT NOT NULL,
  slug                  TEXT UNIQUE NOT NULL,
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

-- ── RESULTS ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS results (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  meet_id         INTEGER REFERENCES meets(id)    ON DELETE CASCADE,
  athlete_id      INTEGER REFERENCES athletes(id) ON DELETE CASCADE,
  school_id       INTEGER REFERENCES schools(id),
  gender          TEXT CHECK (gender IN ('M','F')),
  grade           INTEGER CHECK (grade BETWEEN 6 AND 12),
  time_seconds    INTEGER NOT NULL,          -- e.g. 15*60+2 = 902
  place           INTEGER,                   -- overall finish
  team_place      INTEGER,                   -- place within their team's scoring
  is_pr           INTEGER NOT NULL DEFAULT 0,
  is_distance_pr  INTEGER NOT NULL DEFAULT 0,
  speed_rating    REAL,                      -- computed by pipeline
  notes           TEXT,
  created_at      TEXT DEFAULT (datetime('now')),
  UNIQUE (meet_id, athlete_id)
);

CREATE INDEX IF NOT EXISTS idx_results_meet         ON results (meet_id);
CREATE INDEX IF NOT EXISTS idx_results_athlete      ON results (athlete_id);
CREATE INDEX IF NOT EXISTS idx_results_school       ON results (school_id);
CREATE INDEX IF NOT EXISTS idx_results_gender       ON results (gender);
CREATE INDEX IF NOT EXISTS idx_results_time         ON results (time_seconds);
CREATE INDEX IF NOT EXISTS idx_results_speed_rating ON results (speed_rating DESC);

-- ── COURSE CORRECTIONS ─────────────────────────────────────────────
-- How many seconds faster/slower each course is vs the reference course.
CREATE TABLE IF NOT EXISTS course_corrections (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  course_id           INTEGER REFERENCES courses(id) ON DELETE CASCADE,
  reference_course_id INTEGER REFERENCES courses(id),
  correction_seconds  REAL NOT NULL,          -- negative = faster than reference
  sample_size         INTEGER DEFAULT 0,
  confidence          TEXT CHECK (confidence IN ('low','medium','high')),
  season_year         INTEGER NOT NULL,
  last_updated        TEXT DEFAULT (datetime('now')),
  UNIQUE (course_id, reference_course_id, season_year)
);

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
