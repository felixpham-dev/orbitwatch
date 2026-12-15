// Refresh the static satellite catalog snapshot from CelesTrak GP (OMM JSON).
// Usage: npm run fetch:sats
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { categorize, CATS } from '../src/lib/categories.ts';

const GROUPS = ['active', 'stations'];
const KEEP = [
  'OBJECT_NAME',
  'OBJECT_ID',
  'EPOCH',
  'MEAN_MOTION',
  'ECCENTRICITY',
  'INCLINATION',
  'RA_OF_ASC_NODE',
  'ARG_OF_PERICENTER',
  'MEAN_ANOMALY',
  'EPHEMERIS_TYPE',
  'CLASSIFICATION_TYPE',
  'NORAD_CAT_ID',
  'ELEMENT_SET_NO',
  'REV_AT_EPOCH',
  'BSTAR',
  'MEAN_MOTION_DOT',
  'MEAN_MOTION_DDOT',
];
const UA = 'Orbitwatch/0.1';
const FALLBACK_UA = 'curl/8.5.0'; // CelesTrak sometimes 403s unfamiliar clients; a plain UA works.
const FIELDS = { Accept: 'application/json,text/plain,*/*' };

const outDir = fileURLToPath(new URL('../public/data/', import.meta.url));
const outPath = fileURLToPath(new URL('../public/data/satellites.json', import.meta.url));

async function fetchGroup(group) {
  const url = `https://celestrak.org/NORAD/elements/gp.php?GROUP=${group}&FORMAT=json`;
  let res = await fetch(url, { headers: { ...FIELDS, 'User-Agent': UA } });
  if (!res.ok) res = await fetch(url, { headers: { ...FIELDS, 'User-Agent': FALLBACK_UA } });
  if (!res.ok) throw new Error(`CelesTrak ${group}: HTTP ${res.status}`);
  const list = await res.json();
  if (!Array.isArray(list)) throw new Error(`CelesTrak ${group}: unexpected payload`);
  return list;
}

// Seed with the existing snapshot so a partial refresh (e.g. one group rate-limited) never drops satellites.
const seen = new Map();
try {
  const prev = JSON.parse(await readFile(outPath, 'utf8'));
  for (const rec of prev.sats ?? []) seen.set(rec.NORAD_CAT_ID, rec);
  console.log(`existing snapshot: ${seen.size} records`);
} catch {
  /* no previous snapshot */
}

let fetched = 0;
for (const group of GROUPS) {
  let list;
  try {
    list = await fetchGroup(group);
  } catch (err) {
    // CelesTrak answers 403 ("GP data has not updated since your last successful download") when polled again too soon.
    console.warn(String(err instanceof Error ? err.message : err));
    continue;
  }
  fetched++;
  for (const raw of list) {
    if (typeof raw.MEAN_MOTION !== 'number' || !raw.EPOCH) continue;
    const rec = {};
    for (const k of KEEP) rec[k] = raw[k];
    seen.set(rec.NORAD_CAT_ID, rec);
  }
  console.log(`${group}: ${list.length} records`);
}

if (fetched === 0) {
  const hasExisting = seen.size > 0;
  if (hasExisting) console.warn(`No group fetched; keeping existing snapshot at ${outPath}`);
  else throw new Error('No group fetched and no existing snapshot exists');
  process.exit(0);
}

const sats = [...seen.values()].sort((a, b) => String(a.OBJECT_NAME).localeCompare(String(b.OBJECT_NAME)));
const counts = Object.fromEntries(CATS.map((c) => [c, 0]));
for (const s of sats) counts[categorize(s.OBJECT_NAME)]++;

const snapshot = {
  generatedAt: new Date().toISOString(),
  source: `CelesTrak GP (${GROUPS.join(',')})`,
  count: sats.length,
  categories: counts,
  sats,
};
await mkdir(outDir, { recursive: true });
const json = JSON.stringify(snapshot);
await writeFile(outPath, json);
console.log(`wrote ${outPath}: ${(json.length / 1e6).toFixed(2)} MB, ${sats.length} satellites`);
console.log('categories', JSON.stringify(counts));
