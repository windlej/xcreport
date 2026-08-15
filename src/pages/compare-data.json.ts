// src/pages/compare-data.json.ts
// Static JSON asset (baked at build time from the DB) that powers the
// /compare page's client-side team picker. Keeps /compare a plain static
// page — no server needed to answer "compare any two teams," since every
// team's current-season summary is small enough to ship as one file.

import { getTeamSummaries, latestSeasonYear } from '../lib/db';

export const prerender = true;

export async function GET() {
  const season = await latestSeasonYear();
  const teams = await getTeamSummaries(season);
  return new Response(JSON.stringify({ season, teams }), {
    headers: { 'Content-Type': 'application/json' },
  });
}
