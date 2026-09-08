// scraper/src/ratings/runnerHistoryCorrection.ts
// Method B: estimate a race's correction from each runner's own established
// speed rating, independent of method A's race-to-race comparison.
//
// Speed Rating = (1560 - distance_normalized_time - correction) / 3, so a
// runner with a known prior rating implies a correction for THIS race:
//   correction_implied = 1560 - scaled_time_here - 3 * prior_rating
// where scaled_time_here = actual_time × (5000 / distance_meters) — every
// race's times are normalized to a 5K basis before comparison, so a 3-mile
// field and a 5K field imply corrections on the same scale.
// (if they ran to their established ability). Averaging that across every
// runner in the field with a known prior rating — trimmed, so one runner
// having a breakout or blowup day doesn't skew the race's number — gives
// method B's estimate.

import type { Client } from '@libsql/client';
import { trimmedMean, distanceScale } from './stats.js';

export interface MethodBResult {
  correction: number | null;
  sampleSize: number;
}

export async function computeRunnerHistoryCorrection(
  db: Client,
  race: { id: number; date: string; distanceMeters?: number | null }
): Promise<MethodBResult> {
  const rows = await db.execute({
    sql: `
      SELECT r.time_seconds,
        (SELECT rp.speed_rating FROM results rp
         JOIN races rc2 ON rp.race_id = rc2.id
         JOIN meets m2 ON rc2.meet_id = m2.id
         WHERE rp.athlete_id = r.athlete_id AND rp.speed_rating IS NOT NULL AND m2.date < ?
         ORDER BY m2.date DESC LIMIT 1) AS prior_rating
      FROM results r
      WHERE r.race_id = ?
    `,
    args: [race.date, race.id],
  });

  const scale = distanceScale(race.distanceMeters ?? null);
  const implied = rows.rows
    .filter((row: any) => row.prior_rating != null)
    .map((row: any) => 1560 - Number(row.time_seconds) * scale - 3 * Number(row.prior_rating));

  return { correction: trimmedMean(implied), sampleSize: implied.length };
}
