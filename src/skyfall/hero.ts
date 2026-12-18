// Deterministic hero selection for highlighted Skyfall re-entries (generic labels only) and survivor markers.
import type { SkyfallObject, SkyfallScenario } from './sim.ts';

type SkyfallHeroRole =
  | 'station'
  | 'telescope'
  | 'cargo'
  | 'capsule'
  | 'geo'
  | 'meo'
  | 'heo'
  | 'rocket-body'
  | 'large';

export interface SkyfallHeroEntry {
  obj: SkyfallObject;
  label: string;
  role: SkyfallHeroRole;
  fragments: number;
}

export const SKYFALL_MAX_HEROES = 10;
export const SKYFALL_MAX_SURVIVOR_MARKERS = 10;

interface PriorityPattern {
  label: string;
  role: SkyfallHeroRole;
  primary: RegExp;
  fallback?: RegExp;
}

// Ordered: index 0 wins ties/order in hero list.
const PRIORITY_PATTERNS: readonly PriorityPattern[] = [
  { label: 'Large station', role: 'station', primary: /^ISS \(ZARYA\)/i },
  { label: 'Space telescope', role: 'telescope', primary: /^HST\b/i },
  { label: 'Station module', role: 'station', primary: /^CSS \(TIANHE\)/i, fallback: /^CSS\b/i },
  { label: 'Cargo spacecraft', role: 'cargo', primary: /^TIANZHOU/i },
  { label: 'Crew capsule', role: 'capsule', primary: /^CREW DRAGON/i },
  { label: 'Large GEO satellite', role: 'geo', primary: /^GOES 16\b/i, fallback: /^GOES\b/i },
  { label: 'Rocket stage', role: 'rocket-body', primary: /R\/B\b/i },
];

const REGIME_FILL: readonly { regime: 'heo' | 'meo' | 'geo'; label: string; role: SkyfallHeroRole }[] = [
  { regime: 'heo', label: 'High-orbit satellite', role: 'heo' },
  { regime: 'meo', label: 'MEO satellite', role: 'meo' },
  { regime: 'geo', label: 'GEO satellite', role: 'geo' },
];

// Heaviest first; deterministic tie-break on name then index regardless of input order.
function byWeight(a: SkyfallObject, b: SkyfallObject): number {
  if (b.massKg !== a.massKg) return b.massKg - a.massKg;
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return a.index - b.index;
}

function fragmentsFor(obj: SkyfallObject): number {
  const seed = Number.isFinite(obj.seed) ? Math.trunc(obj.seed) : 0;
  // Positive modulo so negative seeds still land in 3..7.
  return 3 + (((seed % 5) + 5) % 5);
}

export function selectHeroes(validObjs: readonly SkyfallObject[]): SkyfallHeroEntry[] {
  if (!Array.isArray(validObjs)) return [];
  const candidates: SkyfallObject[] = [];
  const seen = new Set<number>();
  for (const obj of validObjs) {
    if (!obj || obj.valid !== true) continue;
    if (!Number.isFinite(obj.massKg) || seen.has(obj.index)) continue;
    seen.add(obj.index);
    candidates.push(obj);
  }

  const picked = new Set<number>();
  const heroes: SkyfallHeroEntry[] = [];
  const push = (obj: SkyfallObject, label: string, role: SkyfallHeroRole): void => {
    if (picked.has(obj.index) || heroes.length >= SKYFALL_MAX_HEROES) return;
    picked.add(obj.index);
    heroes.push({ obj, label, role, fragments: fragmentsFor(obj) });
  };

  // 1. Known priority objects in pattern order.
  for (const p of PRIORITY_PATTERNS) {
    if (heroes.length >= SKYFALL_MAX_HEROES) break;
    let hit = candidates.find((o) => p.primary.test(o.name));
    if (!hit && p.fallback) hit = candidates.find((o) => p.fallback!.test(o.name));
    if (hit) push(hit, p.label, p.role);
  }

  // 2. Uncovered regimes, heaviest valid object in each.
  for (const r of REGIME_FILL) {
    if (heroes.length >= SKYFALL_MAX_HEROES) break;
    const pool = candidates
      .filter((o) => o.regime === r.regime && !picked.has(o.index))
      .sort(byWeight);
    if (pool.length > 0) push(pool[0], r.label, r.role);
  }

  // 3. Remaining slots by mass.
  if (heroes.length < SKYFALL_MAX_HEROES) {
    const rest = candidates.filter((o) => !picked.has(o.index)).sort(byWeight);
    for (const o of rest) {
      if (heroes.length >= SKYFALL_MAX_HEROES) break;
      push(o, 'Large satellite', 'large');
    }
  }

  return heroes;
}

export function selectSurvivorMarkers(scenario: SkyfallScenario): SkyfallObject[] {
  if (!scenario || !Array.isArray(scenario.survivors)) return [];
  return scenario.survivors.slice(0, SKYFALL_MAX_SURVIVOR_MARKERS);
}
