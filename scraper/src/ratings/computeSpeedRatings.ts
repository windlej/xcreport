// scraper/src/ratings/computeSpeedRatings.ts
// Orchestrator for the speed rating pipeline. Processes races in strict
// chronological order (date, then meet_id/race_id as a stable tiebreak for
// same-day meets) since method A needs earlier races already rated to
// compare against, and method B needs each runner's most recent PRIOR
// rating — running out of order would make both methods see incomplete or
// wrong history.
//
// Usage:
//   npm run compute:ratings -- --all             (full deterministic rebuild)
//   npm run compute:ratings -- --season 2026      (only that season's races)
//
// --all is the correct choice after backfilling an older season out of
// chronological order — anything newer than it may have been rated without
// that season's races available as comparisons. --season is for the normal
// steady-state case (this season's newest meet just got scraped, nothing
// older changed). At the data volumes this project expects (low hundreds
// of thousands of results, not millions), a full rebuild is a low-single-
// digit-minutes job — not something worth building incremental/dependency-
// graph recompute machinery to avoid.

import { openDb } from '../db.js';
import { computeRaceComparison, type RaceInfo } from './raceComparison.js';
import { computeRunnerHistoryCorrection } from './runnerHistoryCorrection.js';
import { blendCorrections } from './blend.js';
import { distanceScale } from './stats.js';
import type { Client } from '@libsql/client';

interface RaceRow extends RaceInfo {
  meetName: string;
  distanceMeters: number | null;
  heatLabel: string | null;
}

async function racesToProcess(db: Client, season: number | null): Promise<RaceRow[]> {
  const sql = `
    SELECT r.id, r.gender, r.distance_meters AS distanceMeters, r.heat_label AS heatLabel,
           m.date, m.course_id AS courseId, m.season_year AS seasonYear, m.name AS meetName
    FROM races r JOIN meets m ON r.meet_id = m.id
    ${season != null ? 'WHERE m.season_year = ?' : ''}
    ORDER BY m.date ASC, m.id ASC, r.id ASC
  `;
  const result = await db.execute({ sql, args: season != null ? [season] : [] });
  return result.rows.map((row: any) => ({
    id: row.id,
    gender: row.gender,
    distanceMeters: row.distanceMeters != null ? Number(row.distanceMeters) : null,
    heatLabel: row.heatLabel ?? null,
    date: row.date,
    courseId: row.courseId,
    seasonYear: row.seasonYear,
    meetName: row.meetName,
  }));
}

async function courseFallbackFor(db: Client, courseId: number | null, seasonYear: number): Promise<number | null> {
  if (courseId == null) return null;
  const row = await db.execute({
    sql: `SELECT correction_seconds FROM course_corrections WHERE course_id = ? AND season_year = ?`,
    args: [courseId, seasonYear],
  });
  return row.rows[0] ? Number((row.rows[0] as any).correction_seconds) : null;
}

async function isReferenceCourse(db: Client, courseId: number | null): Promise<boolean> {
  if (courseId == null) return false;
  const row = await db.execute({
    sql: `SELECT is_reference_course FROM courses WHERE id = ?`,
    args: [courseId],
  });
  return row.rows[0] ? !!row.rows[0].is_reference_course : false;
}

async function processRace(db: Client, race: RaceRow): Promise<void> {
  const [methodA, methodB, courseFallback, existing, referenceCourse] = await Promise.all([
    computeRaceComparison(db, race),
    computeRunnerHistoryCorrection(db, race),
    courseFallbackFor(db, race.courseId, race.seasonYear),
    db.execute({ sql: `SELECT manual_override FROM race_ratings WHERE race_id = ?`, args: [race.id] }),
    isReferenceCourse(db, race.courseId),
  ]);

  const blended = blendCorrections(methodA, methodB, courseFallback);
  const manualOverride = existing.rows[0] ? ((existing.rows[0] as any).manual_override as number | null) : null;
  const effectiveCorrection = manualOverride ?? blended.finalCorrection;

  // Publish a rating only when it means something: a manual override, a
  // correction derived from real shared-athlete/history data (medium/high
  // confidence), or the reference course where 0 is definitionally correct.
  // Everything else is a low-confidence estimate (course prior or a bare
  // default) — those results get NULL ratings and the site shows them as
  // "not yet calibrated" instead of a misleading number.
  const publishable = manualOverride != null || blended.confidence !== 'low' || referenceCourse;

  await db.execute({
    sql: `
      INSERT INTO race_ratings (race_id, method_a_correction, method_a_sample_size, method_b_correction, method_b_sample_size, final_correction, manual_override, confidence, notes, computed_at)
      VALUES (@raceId, @methodACorrection, @methodASampleSize, @methodBCorrection, @methodBSampleSize, @finalCorrection, @manualOverride, @confidence, @notes, datetime('now'))
      ON CONFLICT (race_id) DO UPDATE SET
        method_a_correction=excluded.method_a_correction, method_a_sample_size=excluded.method_a_sample_size,
        method_b_correction=excluded.method_b_correction, method_b_sample_size=excluded.method_b_sample_size,
        final_correction=excluded.final_correction, confidence=excluded.confidence, notes=excluded.notes,
        computed_at=excluded.computed_at
    `,
    args: {
      raceId: race.id,
      methodACorrection: methodA.correction,
      methodASampleSize: methodA.sampleSize,
      methodBCorrection: methodB.correction,
      methodBSampleSize: methodB.sampleSize,
      finalCorrection: blended.finalCorrection,
      manualOverride,
      confidence: blended.confidence,
      notes: blended.notes,
    },
  });

  await db.execute({ sql: `DELETE FROM race_comparisons WHERE race_id = ?`, args: [race.id] });
  for (const c of methodA.comparisons) {
    await db.execute({
      sql: `INSERT INTO race_comparisons (race_id, comparison_race_id, shared_athlete_count, avg_delta_seconds, weight) VALUES (?, ?, ?, ?, ?)`,
      args: [race.id, c.comparisonRaceId, c.sharedAthleteCount, c.avgDeltaSeconds, c.weight],
    });
  }

  const scale = distanceScale(race.distanceMeters);
  if (publishable) {
    // Washington-only: out-of-state teams are stored (and shown with an OOS
    // badge on meet pages) but never receive a published speed rating. This
    // is a second line of defense behind the school WA/OOS flag — a school
    // mislabeled as WA can still be caught here once the registry/audit
    // corrects it, and a future recompute won't resurrect OOS ratings.
    await db.execute({
      sql: `
        UPDATE results
        SET speed_rating = CASE
          WHEN school_id IN (SELECT id FROM schools WHERE is_wa_school = 1)
          THEN ROUND((1560.0 - time_seconds * ? - ?) / 3, 1)
          ELSE NULL
        END
        WHERE race_id = ?
      `,
      args: [scale, effectiveCorrection, race.id],
    });
  } else {
    await db.execute({ sql: `UPDATE results SET speed_rating = NULL WHERE race_id = ?`, args: [race.id] });
  }

  console.log(
    `  race #${race.id} (${race.meetName}, ${race.date}, ${race.gender}): correction=${effectiveCorrection.toFixed(1)}s` +
      `${scale !== 1 ? ` [distance-scaled ×${scale.toFixed(4)} — ${race.distanceMeters}m]` : ''}` +
      `${manualOverride != null ? ' [manual override]' : ` [${blended.confidence}, ${blended.notes}]`}` +
      ` [${publishable ? 'published' : 'MASKED — low confidence, not published'}]`
  );
}

async function main() {
  const argv = process.argv.slice(2);
  const seasonFlagIndex = argv.indexOf('--season');
  const season = seasonFlagIndex >= 0 ? Number(argv[seasonFlagIndex + 1]) : null;
  if (!argv.includes('--all') && season == null) {
    console.error('Required: --all, or --season <year>');
    process.exit(1);
  }

  const db = await openDb();
  try {
    const races = await racesToProcess(db, season);
    console.log(`Computing ratings for ${races.length} race(s)${season != null ? ` in ${season}` : ' (all seasons)'}...`);
    for (const race of races) {
      await processRace(db, race);
    }
    console.log(`Done — ${races.length} race(s) rated.`);
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
