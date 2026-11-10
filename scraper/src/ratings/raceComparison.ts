// scraper/src/ratings/raceComparison.ts
// Method A: estimate a race's correction (vs. the 26:00 standard) by
// comparing the runners it shares with earlier, already-rated races.
//
// For each usable comparison race C (one the target race R shares runners
// with, and which already has a known correction — guaranteed available
// when the orchestrator processes races in chronological order): the raw
// time delta for a shared runner (R's time minus C's time) approximates
// how much harder/easier R was than C, assuming the runner's own ability
// didn't meaningfully change between the two races. Averaging that delta
// across shared runners, then adding it to C's own correction, gives an
// implied correction for R. Multiple comparison races are blended,
// weighted by how many runners they share with R.
//
// The per-runner deltas are trimmed before averaging: a single bad timing
// row or blowup day (e.g. one runner +640s between two meets) must not swing
// a whole course's correction. Trimmed mean is the same robust estimator
// method B already uses.

import type { Client } from '@libsql/client';
import { trimmedMean, weightedAverage, distanceScale } from './stats.js';

const MIN_SHARED_ATHLETES = 3;
const MAX_COMPARISON_RACES = 3;
const CANDIDATES_PER_QUERY = 5;

// JV races are more volatile than varsity races, especially in early season:
// athletes are still getting into shape, so a 3-day gap can carry a
// multi-minute fitness change that looks like a course difference. Treat a
// JV race as weaker evidence for a course correction, and an early-season
// JV race (Aug/Sep) as weaker still. Late-season JV still gets full target
// weight but remains a half-weight comparison anchor.
const JV_ANCHOR_WEIGHT = 0.5;
const EARLY_JV_ANCHOR_WEIGHT = 0.25;
const EARLY_JV_TARGET_WEIGHT = 0.5;

export interface RaceInfo {
  id: number;
  gender: 'M' | 'F';
  date: string;
  courseId: number | null;
  seasonYear: number;
  distanceMeters?: number | null;
  heatLabel?: string | null;
}

function isJuniorVarsity(label: string | null | undefined): boolean {
  return /\b(jv|junior varsity)\b/i.test(label ?? '');
}

// Aug/Sep = early cross country season in Washington.
function isEarlySeason(date: string): boolean {
  const month = Number(date.slice(5, 7));
  return Number.isFinite(month) && month <= 9;
}

function anchorWeightFactor(candidate: { heatLabel?: string | null; date: string }): number {
  if (!isJuniorVarsity(candidate.heatLabel)) return 1;
  return isEarlySeason(candidate.date) ? EARLY_JV_ANCHOR_WEIGHT : JV_ANCHOR_WEIGHT;
}

export interface ComparisonUsed {
  comparisonRaceId: number;
  sharedAthleteCount: number;
  avgDeltaSeconds: number;
  weight: number;
}

export interface MethodAResult {
  correction: number | null;
  sampleSize: number;
  comparisons: ComparisonUsed[];
}

interface Candidate {
  raceId: number;
  knownCorrection: number;
  distanceMeters: number | null;
  heatLabel: string | null;
  date: string;
}

async function knownCorrectionFor(db: Client, raceId: number, courseId: number | null, seasonYear: number): Promise<number | null> {
  const rated = await db.execute({
    sql: `SELECT COALESCE(manual_override, final_correction) AS c FROM race_ratings WHERE race_id = ?`,
    args: [raceId],
  });
  if (rated.rows[0]) return Number((rated.rows[0] as any).c);
  if (courseId == null) return null;
  const course = await db.execute({
    sql: `SELECT correction_seconds FROM course_corrections WHERE course_id = ? AND season_year = ?`,
    args: [courseId, seasonYear],
  });
  return course.rows[0] ? Number((course.rows[0] as any).correction_seconds) : null;
}

async function findCandidates(db: Client, race: RaceInfo): Promise<Candidate[]> {
  const seen = new Set<number>();
  const candidates: Candidate[] = [];

  async function add(rows: any[]) {
    for (const row of rows) {
      const id = Number(row.id);
      if (seen.has(id) || id === race.id) continue;
      seen.add(id);
      const known = await knownCorrectionFor(db, id, race.courseId, race.seasonYear);
      if (known != null) {
        candidates.push({
          raceId: id,
          knownCorrection: known,
          distanceMeters: row.distance_meters != null ? Number(row.distance_meters) : null,
          heatLabel: row.heat_label ?? null,
          date: row.date,
        });
      }
    }
  }

  if (race.courseId != null) {
    const sameCourse = await db.execute({
      sql: `
        SELECT r.id, r.distance_meters, r.heat_label, m.date FROM races r JOIN meets m ON r.meet_id = m.id
        WHERE r.gender = ? AND m.course_id = ? AND m.date < ?
        ORDER BY m.date DESC LIMIT ?
      `,
      args: [race.gender, race.courseId, race.date, CANDIDATES_PER_QUERY],
    });
    await add(sameCourse.rows);
  }

  if (candidates.length < 2) {
    const sameSeason = await db.execute({
      sql: `
        SELECT r.id, r.distance_meters, r.heat_label, m.date FROM races r JOIN meets m ON r.meet_id = m.id
        WHERE r.gender = ? AND m.season_year = ? AND m.date < ?
        ORDER BY m.date DESC LIMIT ?
      `,
      args: [race.gender, race.seasonYear, race.date, CANDIDATES_PER_QUERY],
    });
    await add(sameSeason.rows);
  }

  return candidates;
}

export async function computeRaceComparison(db: Client, race: RaceInfo): Promise<MethodAResult> {
  const candidates = await findCandidates(db, race);
  const scored: ComparisonUsed[] = [];
  const targetScale = distanceScale(race.distanceMeters ?? null);

  for (const candidate of candidates) {
    // Fetch each shared runner's delta so it can be trimmed. An aggregate
    // AVG() here let one +640s timing anomaly move the correction by ~50s.
    const overlap = await db.execute({
      sql: `
        SELECT r1.time_seconds * ? - r2.time_seconds * ? AS delta
        FROM results r1
        JOIN results r2 ON r1.athlete_id = r2.athlete_id AND r2.race_id = ?
        WHERE r1.race_id = ?
      `,
      args: [targetScale, distanceScale(candidate.distanceMeters), candidate.raceId, race.id],
    });
    const deltas = overlap.rows
      .map((row: any) => Number(row.delta))
      .filter((delta) => Number.isFinite(delta));
    const shared = deltas.length;
    if (shared < MIN_SHARED_ATHLETES) continue;
    const avgDelta = trimmedMean(deltas);
    if (avgDelta == null) continue;
    scored.push({
      comparisonRaceId: candidate.raceId,
      sharedAthleteCount: shared,
      avgDeltaSeconds: avgDelta,
      weight: shared * anchorWeightFactor(candidate),
    });
  }

  scored.sort((a, b) => b.sharedAthleteCount - a.sharedAthleteCount);
  const chosen = scored.slice(0, MAX_COMPARISON_RACES);

  if (chosen.length === 0) {
    return { correction: null, sampleSize: 0, comparisons: [] };
  }

  const impliedByComparison = chosen.map((c) => {
    const candidate = candidates.find((cand) => cand.raceId === c.comparisonRaceId)!;
    return { value: candidate.knownCorrection + c.avgDeltaSeconds, weight: c.weight };
  });

  // sampleSize is used for confidence and for weighting method A against
  // method B in blend.ts, so it must reflect the JV-discounted evidence —
  // not the raw number of shared runners. That's what keeps an early-season
  // JV race from being published with false confidence.
  const targetFactor = isJuniorVarsity(race.heatLabel) && isEarlySeason(race.date) ? EARLY_JV_TARGET_WEIGHT : 1;
  const effectiveSampleSize = chosen.reduce((sum, c) => sum + c.weight, 0) * targetFactor;

  return {
    correction: weightedAverage(impliedByComparison),
    sampleSize: effectiveSampleSize,
    comparisons: chosen,
  };
}
