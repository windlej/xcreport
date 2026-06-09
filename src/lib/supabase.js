import { createClient } from '@supabase/supabase-js';

// ─── Client ───────────────────────────────────────────────────────────────────
// These values come from your Supabase project settings → API.
// Store them in a .env file at the project root (never commit .env to GitHub).
//
// .env file should contain:
//   PUBLIC_SUPABASE_URL=https://your-project.supabase.co
//   PUBLIC_SUPABASE_ANON_KEY=your-anon-key

const supabaseUrl  = import.meta.env.PUBLIC_SUPABASE_URL;
const supabaseKey  = import.meta.env.PUBLIC_SUPABASE_ANON_KEY;

export const supabase = createClient(supabaseUrl, supabaseKey);

// ─── Meets ────────────────────────────────────────────────────────────────────

/** Fetch the most recent published meet with its course info */
export async function getLatestMeet() {
  const { data, error } = await supabase
    .from('meets')
    .select('*, courses(*)')
    .eq('published', true)
    .order('date', { ascending: false })
    .limit(1)
    .single();
  if (error) console.error('getLatestMeet:', error);
  return data;
}

/** Fetch all published meets ordered by date descending */
export async function getAllMeets() {
  const { data, error } = await supabase
    .from('meets')
    .select('*, courses(*)')
    .eq('published', true)
    .order('date', { ascending: false });
  if (error) console.error('getAllMeets:', error);
  return data ?? [];
}

/** Fetch a single meet by slug, with course info */
export async function getMeetBySlug(slug) {
  const { data, error } = await supabase
    .from('meets')
    .select('*, courses(*)')
    .eq('slug', slug)
    .eq('published', true)
    .single();
  if (error) console.error('getMeetBySlug:', error);
  return data;
}

/** Fetch upcoming meets (date in the future), limit 5 */
export async function getUpcomingMeets(limit = 5) {
  const today = new Date().toISOString().split('T')[0];
  const { data, error } = await supabase
    .from('meets')
    .select('*')
    .gte('date', today)
    .order('date', { ascending: true })
    .limit(limit);
  if (error) console.error('getUpcomingMeets:', error);
  return data ?? [];
}

// ─── Results ──────────────────────────────────────────────────────────────────

/**
 * Fetch top N results for a meet, optionally filtered by gender.
 * Joins athlete and school info. WA schools only by default.
 * @param {string} meetId
 * @param {'M'|'F'|null} gender  - null returns both
 * @param {number} limit
 * @param {boolean} waOnly       - if true, exclude out-of-state schools
 */
export async function getResultsForMeet(meetId, gender = null, limit = 10, waOnly = false) {
  let query = supabase
    .from('results')
    .select(`
      *,
      athletes(id, name, grad_year, athletic_net_id),
      schools(id, name, city, classification, division, state, is_wa_school)
    `)
    .eq('meet_id', meetId)
    .order('time_seconds', { ascending: true })
    .limit(limit);

  if (gender)  query = query.eq('gender', gender);
  if (waOnly)  query = query.eq('schools.is_wa_school', true);

  const { data, error } = await query;
  if (error) console.error('getResultsForMeet:', error);
  return data ?? [];
}

// ─── Rankings ─────────────────────────────────────────────────────────────────

/**
 * Fetch season team rankings by division and gender.
 * @param {string} division  - '4A' | '3A' | '2A' | '1A' | 'MS'
 * @param {'M'|'F'} gender
 * @param {number} season    - e.g. 2024
 * @param {number} limit
 */
export async function getRankings(division, gender, season, limit = 10) {
  const { data, error } = await supabase
    .from('rankings')
    .select('*, schools(id, name, city, classification, division)')
    .eq('division', division)
    .eq('gender', gender)
    .eq('season_year', season)
    .order('top5_avg_seconds', { ascending: true })
    .limit(limit);
  if (error) console.error('getRankings:', error);
  return data ?? [];
}

// ─── Speed Ratings ────────────────────────────────────────────────────────────

/**
 * Fetch top speed ratings for the current season.
 * @param {'M'|'F'|null} gender
 * @param {string|null} division
 * @param {number} limit
 */
export async function getTopSpeedRatings(gender = null, division = null, limit = 20) {
  let query = supabase
    .from('results')
    .select(`
      speed_rating, time_seconds, gender, grade, is_pr,
      athletes(id, name),
      schools(id, name, classification, division, is_wa_school),
      meets(id, name, date, courses(id, name))
    `)
    .not('speed_rating', 'is', null)
    .eq('schools.is_wa_school', true)
    .order('speed_rating', { ascending: false })
    .limit(limit);

  if (gender)   query = query.eq('gender', gender);
  if (division) query = query.eq('schools.division', division);

  const { data, error } = await query;
  if (error) console.error('getTopSpeedRatings:', error);
  return data ?? [];
}

// ─── Teams ────────────────────────────────────────────────────────────────────

/** Fetch all WA schools, optionally filtered by division */
export async function getAllTeams(division = null) {
  let query = supabase
    .from('schools')
    .select('*')
    .eq('is_wa_school', true)
    .order('name', { ascending: true });

  if (division) query = query.eq('division', division);

  const { data, error } = await query;
  if (error) console.error('getAllTeams:', error);
  return data ?? [];
}

/** Fetch a single school by slug */
export async function getTeamBySlug(slug) {
  const { data, error } = await supabase
    .from('schools')
    .select('*')
    .eq('slug', slug)
    .single();
  if (error) console.error('getTeamBySlug:', error);
  return data;
}

// ─── Athletes ─────────────────────────────────────────────────────────────────

/** Fetch an athlete's full career results across all meets */
export async function getAthleteResults(athleteId) {
  const { data, error } = await supabase
    .from('results')
    .select(`
      *,
      meets(id, name, date, slug, courses(id, name)),
      schools(id, name, classification)
    `)
    .eq('athlete_id', athleteId)
    .order('meets(date)', { ascending: false });
  if (error) console.error('getAthleteResults:', error);
  return data ?? [];
}

// ─── Blog ─────────────────────────────────────────────────────────────────────

/** Fetch published blog posts, newest first */
export async function getBlogPosts(limit = 20) {
  const { data, error } = await supabase
    .from('blog_posts')
    .select('*')
    .order('published_at', { ascending: false })
    .limit(limit);
  if (error) console.error('getBlogPosts:', error);
  return data ?? [];
}

/** Fetch a single blog post by slug */
export async function getBlogPostBySlug(slug) {
  const { data, error } = await supabase
    .from('blog_posts')
    .select('*')
    .eq('slug', slug)
    .single();
  if (error) console.error('getBlogPostBySlug:', error);
  return data;
}

// ─── Course Corrections ───────────────────────────────────────────────────────

/** Fetch all course corrections for display in sidebar/course directory */
export async function getCourseCorrections() {
  const { data, error } = await supabase
    .from('course_corrections')
    .select('*, courses(id, name, location), reference_course:courses!reference_course_id(id, name)')
    .order('correction_seconds', { ascending: true });
  if (error) console.error('getCourseCorrections:', error);
  return data ?? [];
}
