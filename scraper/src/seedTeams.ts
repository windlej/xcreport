// scraper/src/seedTeams.ts
//
// One-time pre-seed: upserts schools/school_classifications directly from
// scraper/teams/<registry>.json instead of waiting to infer classification
// from a scraped district/state race. The registry's athletic_net_id is
// authoritative (supplied by a human who confirmed it against Athletic.net
// directly), so this makes school identity correct from the start rather
// than depending on scrape order.
//
// Usage:
//   npm run seed:teams -- --file teams/spokane-area.json --season 2025

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, upsertSchool, upsertSchoolClassification } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

interface RegistryEntry {
  athleticNetId: string;
  name: string;
  classification: string;
  league?: string;
}

function parseArgs(argv: string[]) {
  const get = (flag: string) => {
    const i = argv.indexOf(`--${flag}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const file = get('file');
  const season = Number(get('season'));
  if (!file || !Number.isFinite(season)) {
    console.error('Required: --file <path relative to scraper/> --season <year>, e.g. npm run seed:teams -- --file teams/spokane-area.json --season 2025');
    process.exit(1);
  }
  return { file: file!, season };
}

async function main() {
  const { file, season } = parseArgs(process.argv.slice(2));
  const entries: RegistryEntry[] = JSON.parse(readFileSync(path.join(__dirname, '..', file), 'utf-8'));

  const db = await openDb();
  try {
    for (const entry of entries) {
      const schoolId = await upsertSchool(db, { name: entry.name, state: 'WA', athleticNetId: entry.athleticNetId });
      await upsertSchoolClassification(db, {
        schoolId,
        seasonYear: season,
        classification: entry.classification,
        district: entry.league,
      });
      console.log(`${entry.name} (#${entry.athleticNetId}) → school #${schoolId}, ${entry.classification} / ${entry.league ?? 'no league'} for ${season}`);
    }
    console.log(`Seeded ${entries.length} school(s)/classification(s) for season ${season}.`);
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
