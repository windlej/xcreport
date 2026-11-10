// scraper/src/raceFilters.ts
//
// Shared ingestion scope for every result path (live scraper, saved HTML,
// pasted text). The actual rules live in data/race-filters.json so the
// Python importer applies exactly the same policy.
//
// Default policy (see docs/manual-import-runbook.md):
//   - only races that normalize to 5,000 m (5,000 Meters or 3.1 Miles)
//   - no middle-school races
//   - no club/open/community/exhibition/college/relay/etc. races
//
// There is deliberately no row-level grade filter: an 8th grader running for
// a high-school team in a high-school race is still part of that race. The
// race label is the gate.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface RaceFilterRules {
  standardDistanceMeters: number;
  middleSchoolLabelPatterns: string[];
  excludedRaceLabelPatterns: string[];
  notes?: string;
}

const rulesPath = fileURLToPath(new URL('../../data/race-filters.json', import.meta.url));

export const RACE_FILTER_RULES: RaceFilterRules = JSON.parse(readFileSync(rulesPath, 'utf-8'));

const middleSchoolLabelRes = RACE_FILTER_RULES.middleSchoolLabelPatterns.map((pattern) => new RegExp(pattern, 'i'));
const excludedRaceLabelRes = RACE_FILTER_RULES.excludedRaceLabelPatterns.map((pattern) => new RegExp(pattern, 'i'));

export type RaceSkipReason = 'middle-school' | 'non-high-school-label' | 'non-5k' | 'unknown-distance';

export interface RaceFilterInput {
  heatLabel: string;
  distanceMeters?: number | null;
}

export interface RaceFilterOptions {
  /** Keep middle-school races (and their short distances). */
  includeMiddleSchool?: boolean;
  /** Keep club/open/community/exhibition/college/etc. labels. */
  includeClub?: boolean;
  /** Bypass the distance gate entirely (including unknown distances). */
  includeNon5k?: boolean;
  /** Distance to use when the race header has no distance token. */
  fallbackDistanceMeters?: number | null;
}

export interface RaceFilterResult {
  keep: boolean;
  reason?: RaceSkipReason;
  distanceMeters: number | null;
}

export function isMiddleSchoolLabel(label: string): boolean {
  return middleSchoolLabelRes.some((re) => re.test(label));
}

export function isExcludedRaceLabel(label: string): boolean {
  return excludedRaceLabelRes.some((re) => re.test(label));
}

export function evaluateRace(input: RaceFilterInput, options: RaceFilterOptions = {}): RaceFilterResult {
  const label = (input.heatLabel || '').trim();
  const distanceMeters = input.distanceMeters ?? options.fallbackDistanceMeters ?? null;

  if (isMiddleSchoolLabel(label)) {
    return options.includeMiddleSchool
      ? { keep: true, distanceMeters }
      : { keep: false, reason: 'middle-school', distanceMeters };
  }

  if (!options.includeClub && isExcludedRaceLabel(label)) {
    return { keep: false, reason: 'non-high-school-label', distanceMeters };
  }

  if (!options.includeNon5k) {
    if (distanceMeters == null) {
      return { keep: false, reason: 'unknown-distance', distanceMeters };
    }
    if (distanceMeters !== RACE_FILTER_RULES.standardDistanceMeters) {
      return { keep: false, reason: 'non-5k', distanceMeters };
    }
  }

  return { keep: true, distanceMeters };
}

export function describeSkipReason(reason?: RaceSkipReason): string {
  switch (reason) {
    case 'middle-school':
      return 'middle-school race';
    case 'non-high-school-label':
      return 'club/open/community/exhibition/non-high-school label';
    case 'non-5k':
      return 'non-5,000 m distance';
    case 'unknown-distance':
      return 'unknown race distance';
    default:
      return 'out of scope';
  }
}

export function formatDistance(distanceMeters: number | null | undefined): string {
  return distanceMeters == null ? 'unknown' : `${distanceMeters} m`;
}
