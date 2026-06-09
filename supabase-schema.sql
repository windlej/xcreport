-- ═══════════════════════════════════════════════════════════════════
-- XCReport.com — Supabase / Postgres Schema
-- Paste this into Supabase → SQL Editor → Run
-- ═══════════════════════════════════════════════════════════════════

-- ── Enable UUID extension ──────────────────────────────────────────
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ── COURSES ────────────────────────────────────────────────────────
-- XC times are course-specific. A PR at Finch ≠ a PR at Sun Willows.
CREATE TABLE courses (
  id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  name                TEXT NOT NULL,
  location            TEXT,
  city                TEXT,
  state               TEXT DEFAULT 'WA',
  distance_meters     INT  DEFAULT 5000,
  terrain_type        TEXT CHECK (terrain_type IN ('grass','golf','trail','mixed','road')),
  is_reference_course BOOLEAN DEFAULT FALSE,  -- Sun Willows GC = true
  notes               TEXT,
  created_at          TIMESTAMPTZ DEFAULT NOW()
);

-- Only one reference course allowed
CREATE UNIQUE INDEX one_reference_course ON courses (is_reference_course)
  WHERE is_reference_course = TRUE;

-- ── SCHOOLS ────────────────────────────────────────────────────────
CREATE TABLE schools (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  name              TEXT NOT NULL,
  slug              TEXT UNIQUE NOT NULL,  -- e.g. 'central-valley', 'mead'
  city              TEXT,
  district          TEXT,                  -- e.g. 'GSL', 'District 8'
  classification    TEXT,                  -- '4A','3A','2A','1A','MS'
  division          TEXT,                  -- same as classification for WA
  mascot            TEXT,
  state             TEXT NOT NULL DEFAULT 'WA',
  is_wa_school      BOOLEAN NOT NULL DEFAULT TRUE,
  is_eligible       BOOLEAN NOT NULL DEFAULT TRUE, -- override flag
  athletic_net_id   TEXT UNIQUE,           -- Athletic.net school ID
  created_at        TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_schools_state       ON schools (state);
CREATE INDEX idx_schools_division    ON schools (division);
CREATE INDEX idx_schools_is_wa       ON schools (is_wa_school);

-- ── ATHLETES ───────────────────────────────────────────────────────
-- The person — school-agnostic. School tracked in athlete_enrollments.
CREATE TABLE athletes (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  name            TEXT NOT NULL,
  slug            TEXT UNIQUE NOT NULL,   -- e.g. 'jake-reinholt-2025'
  grad_year       INT,
  gender          CHAR(1) CHECK (gender IN ('M','F')),
  athletic_net_id TEXT UNIQUE,            -- stable across school changes
  created_at      TIMESTAMPTZ DEFAULT NOW()
);

-- Name spelling variants (for deduplication)
CREATE TABLE athlete_aliases (
  id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  athlete_id  UUID REFERENCES athletes(id) ON DELETE CASCADE,
  alias_name  TEXT NOT NULL
);

-- ── ATHLETE ENROLLMENTS ────────────────────────────────────────────
-- Tracks which school an athlete ran for, per season.
CREATE TABLE athlete_enrollments (
  id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  athlete_id  UUID REFERENCES athletes(id) ON DELETE CASCADE,
  school_id   UUID REFERENCES schools(id) ON DELETE CASCADE,
  season_year INT NOT NULL,
  is_transfer BOOLEAN DEFAULT FALSE,
  notes       TEXT,                       -- e.g. 'Fairchild AFB relocation'
  UNIQUE (athlete_id, season_year)        -- one school per season
);

-- ── MEETS ──────────────────────────────────────────────────────────
CREATE TABLE meets (
  id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  name                TEXT NOT NULL,
  slug                TEXT UNIQUE NOT NULL,
  date                DATE NOT NULL,
  location            TEXT,
  course_id           UUID REFERENCES courses(id),
  level               TEXT CHECK (level IN ('league','invitational','district','regional','state','other')),
  is_open_invitational BOOLEAN DEFAULT FALSE,  -- out-of-state athletes expected
  ranking_eligible    BOOLEAN DEFAULT TRUE,    -- counts toward season rankings
  published           BOOLEAN DEFAULT FALSE,   -- flip to true after manual review
  athletic_net_url    TEXT,
  season_year         INT NOT NULL,
  notes               TEXT,
  created_at          TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_meets_date           ON meets (date DESC);
CREATE INDEX idx_meets_season         ON meets (season_year);
CREATE INDEX idx_meets_published      ON meets (published);
CREATE INDEX idx_meets_ranking_elig   ON meets (ranking_eligible);

-- ── RESULTS ────────────────────────────────────────────────────────
CREATE TABLE results (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  meet_id         UUID REFERENCES meets(id)    ON DELETE CASCADE,
  athlete_id      UUID REFERENCES athletes(id) ON DELETE CASCADE,
  school_id       UUID REFERENCES schools(id),
  gender          CHAR(1) CHECK (gender IN ('M','F')),
  grade           INT CHECK (grade BETWEEN 6 AND 12),
  time_seconds    INT NOT NULL,             -- e.g. 15*60+2 = 902
  place           INT,                      -- overall finish
  team_place      INT,                      -- place within their team's scoring
  is_pr           BOOLEAN DEFAULT FALSE,    -- course PR
  is_distance_pr  BOOLEAN DEFAULT FALSE,    -- distance PR (DPR)
  speed_rating    NUMERIC(6,2),             -- computed by pipeline
  notes           TEXT,
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (meet_id, athlete_id)              -- one result per athlete per meet
);

CREATE INDEX idx_results_meet         ON results (meet_id);
CREATE INDEX idx_results_athlete      ON results (athlete_id);
CREATE INDEX idx_results_school       ON results (school_id);
CREATE INDEX idx_results_gender       ON results (gender);
CREATE INDEX idx_results_time         ON results (time_seconds);
CREATE INDEX idx_results_speed_rating ON results (speed_rating DESC NULLS LAST);

-- ── COURSE CORRECTIONS ─────────────────────────────────────────────
-- Stores how many seconds faster/slower each course is vs the reference.
-- Computed by Python pipeline using paired comparison of athletes
-- who race at multiple venues within the same season.
CREATE TABLE course_corrections (
  id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  course_id           UUID REFERENCES courses(id) ON DELETE CASCADE,
  reference_course_id UUID REFERENCES courses(id),
  correction_seconds  NUMERIC(6,1) NOT NULL,   -- negative = faster than reference
  sample_size         INT DEFAULT 0,
  confidence          TEXT CHECK (confidence IN ('low','medium','high')),
  season_year         INT NOT NULL,
  last_updated        TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (course_id, reference_course_id, season_year)
);

-- ── SEASON RANKINGS ────────────────────────────────────────────────
-- Materialized cache — recomputed by pipeline after each new meet.
CREATE TABLE rankings (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  season_year       INT NOT NULL,
  gender            CHAR(1) CHECK (gender IN ('M','F')),
  division          TEXT,
  school_id         UUID REFERENCES schools(id) ON DELETE CASCADE,
  top5_avg_seconds  INT,                    -- average of top 5 runners
  avg_speed_rating  NUMERIC(6,2),
  meet_count        INT DEFAULT 0,
  last_updated      TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (season_year, gender, division, school_id)
);

CREATE INDEX idx_rankings_lookup ON rankings (season_year, gender, division, top5_avg_seconds);

-- ── BLOG POSTS ─────────────────────────────────────────────────────
-- Written via Decap CMS (Git-based), but mirrored here for joins/search.
CREATE TABLE blog_posts (
  id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  slug          TEXT UNIQUE NOT NULL,
  title         TEXT NOT NULL,
  excerpt       TEXT,
  body_md       TEXT,                       -- full markdown content
  author        TEXT DEFAULT 'XCReport',
  published_at  TIMESTAMPTZ,
  tags          TEXT[],                     -- e.g. {'meet-recap','4A','boys'}
  featured      BOOLEAN DEFAULT FALSE,
  meet_id       UUID REFERENCES meets(id),  -- optional link to a specific meet
  created_at    TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_blog_published ON blog_posts (published_at DESC);
CREATE INDEX idx_blog_featured  ON blog_posts (featured);

-- ═══════════════════════════════════════════════════════════════════
-- SEED: Reference course (Sun Willows GC — WIAA State venue)
-- ═══════════════════════════════════════════════════════════════════
INSERT INTO courses (name, location, city, state, distance_meters, terrain_type, is_reference_course, notes)
VALUES (
  'Sun Willows Golf Course',
  'Sun Willows Golf Course, Pasco, WA',
  'Pasco', 'WA', 5000, 'golf', TRUE,
  'WIAA State XC Championship venue. Reference course — all speed ratings anchored here.'
);

-- ═══════════════════════════════════════════════════════════════════
-- HELPFUL VIEWS
-- ═══════════════════════════════════════════════════════════════════

-- Latest results with all joined data (used by the site's API calls)
CREATE VIEW v_results_full AS
SELECT
  r.id,
  r.place,
  r.team_place,
  r.time_seconds,
  r.grade,
  r.gender,
  r.is_pr,
  r.is_distance_pr,
  r.speed_rating,
  a.name         AS athlete_name,
  a.slug         AS athlete_slug,
  a.grad_year,
  s.name         AS school_name,
  s.slug         AS school_slug,
  s.city         AS school_city,
  s.classification,
  s.division,
  s.state        AS school_state,
  s.is_wa_school,
  m.name         AS meet_name,
  m.slug         AS meet_slug,
  m.date         AS meet_date,
  m.season_year,
  m.ranking_eligible,
  c.name         AS course_name
FROM results r
JOIN athletes a ON r.athlete_id = a.id
JOIN schools  s ON r.school_id  = s.id
JOIN meets    m ON r.meet_id    = m.id
LEFT JOIN courses c ON m.course_id = c.id
WHERE m.published = TRUE;

-- Speed rating leaderboard (WA only, published meets)
CREATE VIEW v_speed_rating_leaderboard AS
SELECT
  r.speed_rating,
  r.time_seconds,
  r.gender,
  r.grade,
  r.is_pr,
  a.name       AS athlete_name,
  a.slug       AS athlete_slug,
  s.name       AS school_name,
  s.classification,
  s.division,
  m.name       AS meet_name,
  m.date       AS meet_date,
  c.name       AS course_name
FROM results r
JOIN athletes a ON r.athlete_id = a.id
JOIN schools  s ON r.school_id  = s.id
JOIN meets    m ON r.meet_id    = m.id
LEFT JOIN courses c ON m.course_id = c.id
WHERE
  r.speed_rating IS NOT NULL
  AND s.is_wa_school = TRUE
  AND m.published    = TRUE
  AND m.ranking_eligible = TRUE
ORDER BY r.speed_rating DESC;
