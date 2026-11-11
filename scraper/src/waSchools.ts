// scraper/src/waSchools.ts
// Washington school membership check, shared by every scraper write path
// (live scrape, saved HTML, pasted results). Mirrors importer/import_csv.py's
// _defluff so both importers agree on which names are WA schools.
//
// Why this exists: the scraper used to create every new school as
// state='WA'/is_wa_school=1. Open invitationals bring in Oregon, Idaho,
// Montana, and BC teams, so that default silently polluted WA rankings and
// speed ratings with out-of-state athletes (e.g. South Eugene at #1). Names
// that don't match this registry are now created out-of-state.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REGISTRY_PATH = path.join(__dirname, '../../importer/statistics/wa-schools.json');

// Kept byte-for-byte equivalent to importer/import_csv.py:_defluff. If one
// side changes, change both — a name that normalizes differently in the two
// importers would flip a school's WA/OOS status depending on import path.
export function defluffSchoolName(name: string | null | undefined): string {
  let s = (name ?? '').toLowerCase();
  s = s.replace(/\([^)]*\)/g, ' ');
  s = s.replace(/[^a-z0-9]+/g, ' ');
  for (const word of ['high school', 'senior high', 'junior senior', 'middle', 'secondary']) {
    s = s.split(word).join(' ');
  }
  const tokens: string[] = [];
  for (let tok of s.split(/\s+/)) {
    if (!tok) continue;
    if (tok === 'st') tok = 'saint';
    else if (tok === 'mt') tok = 'mount';
    if (['school', 'the', 'a', 'an', 'and', 'academy', 'grade', 'schools'].includes(tok)) continue;
    tokens.push(tok);
  }
  return tokens.join(' ');
}

let _registry: Set<string> | null = null;

function loadRegistry(): Set<string> {
  if (_registry) return _registry;
  const data = JSON.parse(readFileSync(REGISTRY_PATH, 'utf-8')) as { schools: string[] };
  _registry = new Set(data.schools.map(defluffSchoolName));
  return _registry;
}

export function isWaSchoolName(name: string | null | undefined): boolean {
  return loadRegistry().has(defluffSchoolName(name));
}
