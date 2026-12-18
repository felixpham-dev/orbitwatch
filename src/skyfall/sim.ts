// Skyfall (hypothetical): a retrograde tangential burn lowers each satellite's perigee to 80 km,
// then two-body Kepler carries it to entry. Pure deterministic math — no DOM/Three, Node-importable.
// Launch masses and survivor fractions are order-of-magnitude estimates (±2–3x); the intervention is hypothetical.
// shortcut: two-body Kepler with an impulsive tangential burn and fixed 80 km target perigee; ignores drag, J2, breakup and thermal ablation. Upgrade to a numerical propagator/reentry model if those matter.
import { categorize } from '../lib/categories.ts';
import type { SatRecord, Cat } from '../types.ts';
import {
  propagate,
  elementsFromRV,
  type State,
  type Vec3,
} from '../sandbox/physics.ts';
import { estimateSatMassKg } from './mass.ts';
import {
  brakeToPerigee,
  timeToPerigeeS,
  speedAtRadiusKmS,
  ecefFromEci,
  latLonFromEcef,
  R_EARTH_KM,
  MU,
  ENTRY_RADIUS_KM,
} from './orbit.ts';

/** Default deterministic PRNG seed for Skyfall scenarios. */
export const SKYFALL_DEFAULT_SEED = 0x5c7f411;

export type SkyfallRegime = 'leo' | 'meo' | 'geo' | 'heo' | 'already-low' | 'invalid';

export interface SkyfallObject {
  index: number;
  name: string;
  category: Cat;
  noradId: number;
  valid: boolean;
  massKg: number;
  initial: State;
  braked: State;
  dvKmS: number;
  perigeeAltKm: number;
  entryDelayS: number;
  entryMs: number;
  entrySpeedKmS: number;
  entryLatDeg: number;
  entryLonDeg: number;
  energyJ: number;
  survivorMassKg: number;
  regime: SkyfallRegime;
  seed: number;
}

export interface SkyfallScenario {
  t0Ms: number;
  seed: number;
  objects: SkyfallObject[];
  objectCount: number;
  validCount: number;
  invalidCount: number;
  /** Sum of `massKg` over valid objects only. */
  totalMassKg: number;
  /** Sum of `energyJ` over valid objects only. */
  totalEnergyJ: number;
  survivorMassKg: number;
  /** totalEnergyJ in kilotons of TNT (1 kt = 4.184e12 J). */
  energyKtTnt: number;
  /** Up to 12 valid objects with survivorMassKg > 0, heaviest survivor first. */
  survivors: SkyfallObject[];
}

export interface SkyfallObjectState {
  index: number;
  r: Vec3;
  v: Vec3;
  altKm: number;
  speedKmS: number;
  status: 'orbiting' | 'falling' | 'reentered';
  frac: number;
}

export interface SkyfallState {
  tMs: number;
  /** Seconds since scenario start, clamped at 0. */
  elapsedS: number;
  total: number;
  validCount: number;
  invalidCount: number;
  orbiting: number;
  falling: number;
  reentered: number;
  active: number;
  energyRemainingJ: number;
  energyReenteredJ: number;
  /** States of valid objects in original index order (invalid objects excluded). */
  objects: SkyfallObjectState[];
}

const ZERO_VEC = (): Vec3 => ({ x: 0, y: 0, z: 0 });
const zeroState = (): State => ({ r: ZERO_VEC(), v: ZERO_VEC() });
const norm = (v: Vec3): number => Math.hypot(v.x, v.y, v.z);
const finiteVec = (v: Vec3 | null | undefined): boolean =>
  !!v && Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
const cloneState = (s: State): State => ({
  r: { x: s.r.x, y: s.r.y, z: s.r.z },
  v: { x: s.v.x, y: s.v.y, z: s.v.z },
});

/** Deterministic 32-bit PRNG returning floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Order-of-magnitude mass fraction surviving reentry, monotonic in launch mass; capped at 0.4. */
export function estimateSurvivalFraction(massKg: number): number {
  if (!(massKg > 0)) return 0;
  if (massKg >= 100000) return 0.25;
  if (massKg >= 4000) return 0.2;
  if (massKg >= 1500) return 0.12;
  if (massKg >= 300) return 0.04;
  return 0.01;
}

function classifyRegime(initial: State, alreadyLow: boolean): SkyfallRegime {
  if (alreadyLow) return 'already-low';
  const el = elementsFromRV(initial, MU);
  const e = el.e;
  const a = el.a;
  if (e > 0.25) return 'heo';
  if (!(e >= 0) || !(e < 1) || !Number.isFinite(a) || !(a > 0)) return 'heo';
  const p = a * (1 - e * e);
  const perigeeAlt = p / (1 + e) - R_EARTH_KM;
  const apogeeAlt = p / (1 - e) - R_EARTH_KM;
  if (!Number.isFinite(perigeeAlt) || !Number.isFinite(apogeeAlt)) return 'heo';
  if (apogeeAlt < 2000) return 'leo';
  if (e < 0.1 && Math.abs((perigeeAlt + apogeeAlt) / 2 - 35786) <= 2000) return 'geo';
  if (perigeeAlt >= 2000 && apogeeAlt < 35000) return 'meo';
  return 'heo';
}

/**
 * Build a deterministic Skyfall scenario from catalog records and their ECI states.
 * Invalid or missing states, and states with no feasible braking solution, become invalid objects
 * (safe zeros, excluded from totals, survivors and per-frame objects).
 */
export function createSkyfallScenario(
  sats: SatRecord[],
  states: (State | null)[],
  t0Ms: number,
  seed = SKYFALL_DEFAULT_SEED,
): SkyfallScenario {
  const objects: SkyfallObject[] = [];
  let validCount = 0;
  let totalMassKg = 0;
  let totalEnergyJ = 0;
  let survivorMassKg = 0;

  for (let i = 0; i < sats.length; i++) {
    const sat = sats[i];
    const name = typeof sat?.OBJECT_NAME === 'string' ? sat.OBJECT_NAME : '';
    const category = categorize(name);
    const noradId =
      typeof sat?.NORAD_CAT_ID === 'number' && Number.isFinite(sat.NORAD_CAT_ID)
        ? sat.NORAD_CAT_ID
        : 0;
    const massKg = estimateSatMassKg(name, category);
    const objSeed = (seed ^ Math.imul(i + 1, 0x9e3779b1)) >>> 0;

    const invalidObj = (): SkyfallObject => ({
      index: i,
      name,
      category,
      noradId,
      valid: false,
      massKg,
      initial: zeroState(),
      braked: zeroState(),
      dvKmS: 0,
      perigeeAltKm: 0,
      entryDelayS: 0,
      entryMs: t0Ms,
      entrySpeedKmS: 0,
      entryLatDeg: 0,
      entryLonDeg: 0,
      energyJ: 0,
      survivorMassKg: 0,
      regime: 'invalid',
      seed: objSeed,
    });

    const state = states?.[i] ?? null;
    if (
      !state || !state.r || !state.v ||
      !finiteVec(state.r) || !finiteVec(state.v) ||
      !(norm(state.r) > 0)
    ) {
      objects.push(invalidObj());
      continue;
    }

    const initial = cloneState(state);
    const brake = brakeToPerigee(initial);
    let braked: State;
    let dvKmS: number;
    let perigeeAltKm: number;
    let entryDelayS: number;
    let regime: SkyfallRegime;

    if (brake.alreadyLow) {
      braked = cloneState(initial);
      dvKmS = 0;
      perigeeAltKm = Number.isFinite(brake.perigeeAltKm) ? brake.perigeeAltKm : 0;
      regime = 'already-low';
      if (norm(initial.r) <= ENTRY_RADIUS_KM + 1e-9) {
        entryDelayS = 0;
      } else {
        // shortcut: for already-low perigee slightly below 80 km we use time to perigee as entry-time proxy.
        const t = timeToPerigeeS(braked, MU);
        if (t === null || !Number.isFinite(t) || t < 0) {
          objects.push(invalidObj());
          continue;
        }
        entryDelayS = t;
      }
    } else if (brake.feasible) {
      if (!Number.isFinite(brake.dvKmS) || !Number.isFinite(brake.perigeeAltKm)) {
        objects.push(invalidObj());
        continue;
      }
      braked = cloneState(brake.state);
      dvKmS = brake.dvKmS;
      perigeeAltKm = brake.perigeeAltKm;
      const t = timeToPerigeeS(braked, MU);
      if (t === null || !Number.isFinite(t) || t < 0) {
        objects.push(invalidObj());
        continue;
      }
      entryDelayS = t;
      regime = classifyRegime(initial, false);
    } else {
      objects.push(invalidObj());
      continue;
    }

    const entryMs = t0Ms + entryDelayS * 1000;
    let entryState = entryDelayS > 0 ? propagate(braked, entryDelayS, MU) : braked;
    if (!finiteVec(entryState.r) || !finiteVec(entryState.v)) {
      entryState = cloneState(braked);
    }
    const ecef = ecefFromEci(entryState.r, entryMs);
    const { latDeg, lonDeg } = latLonFromEcef(ecef);
    const entryLatDeg = Number.isFinite(latDeg) ? Math.max(-90, Math.min(90, latDeg)) : 0;
    const entryLonDeg = Number.isFinite(lonDeg) ? Math.max(-180, Math.min(180, lonDeg)) : 0;
    let entrySpeedKmS = norm(entryState.v);
    if (!Number.isFinite(entrySpeedKmS) || !(entrySpeedKmS > 0)) {
      entrySpeedKmS = speedAtRadiusKmS(braked, ENTRY_RADIUS_KM, MU);
    }
    if (!Number.isFinite(entrySpeedKmS) || !(entrySpeedKmS > 0)) {
      entrySpeedKmS = norm(entryState.v);
    }
    if (!Number.isFinite(entrySpeedKmS) || !(entrySpeedKmS > 0)) {
      entrySpeedKmS = norm(braked.v);
    }
    if (!Number.isFinite(entrySpeedKmS) || !(entrySpeedKmS > 0)) {
      objects.push(invalidObj());
      continue;
    }

    let energyJ = Number.NaN;
    const a = elementsFromRV(braked, MU).a;
    if (Number.isFinite(a) && a > 0) {
      const eJ = massKg * MU * (1 / R_EARTH_KM - 1 / (2 * a)) * 1e6;
      if (Number.isFinite(eJ) && eJ > 0) energyJ = eJ;
    }
    if (!Number.isFinite(energyJ) || energyJ <= 0) {
      const vMs = norm(braked.v) * 1000;
      const fallbackJ = 0.5 * massKg * vMs * vMs;
      energyJ = Number.isFinite(fallbackJ) && fallbackJ > 0 ? fallbackJ : Number.NaN;
    }
    if (!Number.isFinite(energyJ) || energyJ <= 0) {
      objects.push(invalidObj());
      continue;
    }

    const rnd = mulberry32(objSeed);
    const survivorRaw = massKg * estimateSurvivalFraction(massKg) * (0.8 + 0.4 * rnd());
    const survivor = Math.max(
      0,
      Math.min(massKg, Number.isFinite(survivorRaw) ? survivorRaw : 0),
    );

    objects.push({
      index: i,
      name,
      category,
      noradId,
      valid: true,
      massKg,
      initial,
      braked,
      dvKmS,
      perigeeAltKm,
      entryDelayS,
      entryMs,
      entrySpeedKmS,
      entryLatDeg,
      entryLonDeg,
      energyJ,
      survivorMassKg: survivor,
      regime,
      seed: objSeed,
    });
    validCount++;
    totalMassKg += massKg;
    totalEnergyJ += energyJ;
    survivorMassKg += survivor;
  }

  const survivors = objects
    .filter((o) => o.valid && o.survivorMassKg > 0)
    .sort((a, b) => b.survivorMassKg - a.survivorMassKg || a.index - b.index)
    .slice(0, 12);

  return {
    t0Ms,
    seed,
    objects,
    objectCount: sats.length,
    validCount,
    invalidCount: sats.length - validCount,
    totalMassKg,
    totalEnergyJ,
    survivorMassKg,
    energyKtTnt: totalEnergyJ / 4.184e12,
    survivors,
  };
}

function makeObjectState(
  index: number,
  st: State,
  status: SkyfallObjectState['status'],
  frac: number,
): SkyfallObjectState {
  const r = { x: st.r.x, y: st.r.y, z: st.r.z };
  const v = { x: st.v.x, y: st.v.y, z: st.v.z };
  const altKm = norm(r) - R_EARTH_KM;
  const speedKmS = norm(v);
  return {
    index,
    r,
    v,
    altKm: Number.isFinite(altKm) ? altKm : 0,
    speedKmS: Number.isFinite(speedKmS) ? speedKmS : 0,
    status,
    frac,
  };
}

/**
 * State of one Skyfall object at absolute time `tMs`.
 * Invalid objects return a zeroed state with status 'reentered' (callers should skip them).
 */
export function skyfallObjectStateAt(
  obj: SkyfallObject,
  tMs: number,
  mu = MU,
): SkyfallObjectState {
  if (!obj.valid) {
    return {
      index: obj.index,
      r: ZERO_VEC(),
      v: ZERO_VEC(),
      altKm: 0,
      speedKmS: 0,
      status: 'reentered',
      frac: 1,
    };
  }
  const t0Ms = obj.entryMs - obj.entryDelayS * 1000;
  const fallback = (s: State): State =>
    finiteVec(s.r) && finiteVec(s.v) ? s : obj.braked;

  if (tMs >= obj.entryMs) {
    const st = fallback(
      obj.entryDelayS > 0 ? propagate(obj.braked, obj.entryDelayS, mu) : obj.braked,
    );
    return makeObjectState(obj.index, st, 'reentered', 1);
  }
  if (tMs <= t0Ms) {
    return makeObjectState(obj.index, obj.initial, 'orbiting', 0);
  }
  const dt = Math.max(0, Math.min(obj.entryDelayS, (tMs - t0Ms) / 1000));
  const st = fallback(propagate(obj.braked, dt, mu));
  const frac = Math.max(0, Math.min(1, (tMs - t0Ms) / (obj.entryMs - t0Ms)));
  return makeObjectState(obj.index, st, 'falling', frac);
}

/** Aggregate scenario state at `tMs`, iterating only valid objects in original order. */
export function skyfallStateAt(
  sc: SkyfallScenario,
  tMs: number,
  mu = MU,
): SkyfallState {
  const objects: SkyfallObjectState[] = [];
  let orbiting = 0;
  let falling = 0;
  let reentered = 0;
  let energyReenteredJ = 0;

  for (const obj of sc.objects) {
    if (!obj.valid) continue;
    const st = skyfallObjectStateAt(obj, tMs, mu);
    objects.push(st);
    if (st.status === 'orbiting') orbiting++;
    else if (st.status === 'falling') falling++;
    else {
      reentered++;
      energyReenteredJ += obj.energyJ;
    }
  }

  return {
    tMs,
    elapsedS: Math.max(0, (tMs - sc.t0Ms) / 1000),
    total: sc.objectCount,
    validCount: sc.validCount,
    invalidCount: sc.invalidCount,
    orbiting,
    falling,
    reentered,
    active: sc.validCount - reentered,
    energyRemainingJ: Math.max(0, sc.totalEnergyJ - energyReenteredJ),
    energyReenteredJ,
    objects,
  };
}
