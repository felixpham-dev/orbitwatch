// Skyfall orbital mechanics around Earth: pure math, no DOM, Node-importable.
import { DEG, EARTH_RADIUS_KM, MU_KM3_S2 } from '../lib/orbitMath.ts';
import { elementsFromRV, type State, type Vec3 } from '../sandbox/physics.ts';

export const R_EARTH_KM = EARTH_RADIUS_KM;
export const MU = MU_KM3_S2;
export const TARGET_PERIGEE_ALT_KM = 80;
export const TARGET_PERIGEE_RADIUS_KM = R_EARTH_KM + TARGET_PERIGEE_ALT_KM;
export const ENTRY_ALT_KM = 80;
export const ENTRY_RADIUS_KM = R_EARTH_KM + ENTRY_ALT_KM;

const TWO_PI = Math.PI * 2;
const J2000_MS = 946728000000;

const norm = (v: Vec3): number => Math.hypot(v.x, v.y, v.z);
const dot = (a: Vec3, b: Vec3): number => a.x * b.x + a.y * b.y + a.z * b.z;
const cross = (a: Vec3, b: Vec3): Vec3 => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
});
const wrap2pi = (a: number): number => {
  const t = a % TWO_PI;
  return t < 0 ? t + TWO_PI : t;
};
const finiteVec = (v: Vec3): boolean =>
  Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
const cloneState = (s: State): State => ({
  r: { x: s.r.x, y: s.r.y, z: s.r.z },
  v: { x: s.v.x, y: s.v.y, z: s.v.z },
});

export interface BrakeResult {
  state: State;
  dvKmS: number;
  perigeeAltKm: number;
  apogeeAltKm: number;
  semiMajorAxisKm: number;
  eccentricity: number;
  feasible: boolean;
  alreadyLow: boolean;
  reason: string;
}

const infeasible = (state: State, reason: string, extra: Partial<BrakeResult> = {}): BrakeResult => ({
  state: state && state.r && state.v ? cloneState(state) : { r: { x: 0, y: 0, z: 0 }, v: { x: 0, y: 0, z: 0 } },
  dvKmS: 0,
  perigeeAltKm: Number.NaN,
  apogeeAltKm: Number.NaN,
  semiMajorAxisKm: Number.NaN,
  eccentricity: Number.NaN,
  feasible: false,
  alreadyLow: false,
  reason,
  ...extra,
});

// shortcut: two-body Kepler, retrograde tangential burn only, ignores drag/J2/attitude; target perigee 80 km is a reentry proxy (glow starts ~100-120 km). Upgrade to a numerical propagator if drag or attitude coupling matters.
/**
 * Retrograde tangential burn that lowers the osculating perigee to `targetPerigeeAltKm`
 * while preserving the current radius and radial velocity. `dvKmS` is positive for braking.
 */
export function brakeToPerigee(
  state: State,
  targetPerigeeAltKm = TARGET_PERIGEE_ALT_KM,
  mu = MU,
): BrakeResult {
  if (
    !state || !state.r || !state.v ||
    !finiteVec(state.r) || !finiteVec(state.v) ||
    !Number.isFinite(mu) || !(mu > 0)
  ) {
    return infeasible(state, 'invalid state');
  }
  const rMag = norm(state.r);
  if (!(rMag > 0) || !Number.isFinite(rMag)) return infeasible(state, 'invalid state');

  const targetRadius = R_EARTH_KM + targetPerigeeAltKm;
  if (
    !Number.isFinite(targetPerigeeAltKm) || targetPerigeeAltKm <= 0 ||
    !Number.isFinite(targetRadius)
  ) {
    return infeasible(state, 'target at/above current radius');
  }

  const r = { x: state.r.x, y: state.r.y, z: state.r.z };
  const v = { x: state.v.x, y: state.v.y, z: state.v.z };
  const rh = { x: r.x / rMag, y: r.y / rMag, z: r.z / rMag };
  const vr = dot(r, v) / rMag;
  const h = cross(r, v);
  const hMag = norm(h);
  const vt = hMag / rMag;
  if (!(vt > 1e-12)) return infeasible(state, 'no transverse velocity');
  const hhat = { x: h.x / hMag, y: h.y / hMag, z: h.z / hMag };
  const T = cross(hhat, rh);

  const el0 = elementsFromRV({ r, v }, mu);
  const p0 = (hMag * hMag) / mu;
  const rp0 = p0 / (1 + el0.e);
  if (Number.isFinite(el0.e) && el0.e < 1 && rp0 <= targetRadius + 1e-9) {
    return infeasible(state, 'already at/below target perigee', {
      perigeeAltKm: rp0 - R_EARTH_KM,
      apogeeAltKm: p0 / (1 - el0.e) - R_EARTH_KM,
      semiMajorAxisKm: el0.a,
      eccentricity: el0.e,
      alreadyLow: true,
    });
  }
  if (targetRadius >= rMag) return infeasible(state, 'target at/above current radius');
  if (!(el0.e < 1) || !Number.isFinite(el0.a)) return infeasible(state, 'unbound orbit');

  const perigeeRadiusAt = (u: number): number => {
    const vTry = {
      x: vr * rh.x + u * T.x,
      y: vr * rh.y + u * T.y,
      z: vr * rh.z + u * T.z,
    };
    const e = elementsFromRV({ r, v: vTry }, mu).e;
    const p = (rMag * u) * (rMag * u) / mu;
    return p / (1 + e);
  };

  if (perigeeRadiusAt(vt) < targetRadius) return infeasible(state, 'no braking solution');

  // rp(u) increases with transverse speed u; bisect on [0, vt] for rp = targetRadius.
  let lo = 0;
  let hi = vt;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (perigeeRadiusAt(mid) < targetRadius) lo = mid;
    else hi = mid;
  }
  const u = (lo + hi) / 2;
  const postState: State = {
    r,
    v: {
      x: vr * rh.x + u * T.x,
      y: vr * rh.y + u * T.y,
      z: vr * rh.z + u * T.z,
    },
  };
  const el = elementsFromRV(postState, mu);
  const hPost = cross(postState.r, postState.v);
  const hPostMag = norm(hPost);
  const p = (hPostMag * hPostMag) / mu;
  const perigeeAltKm = p / (1 + el.e) - R_EARTH_KM;
  const apogeeAltKm = el.e < 1 ? p / (1 - el.e) - R_EARTH_KM : Number.NaN;
  const dvKmS = vt - u;
  if (![dvKmS, perigeeAltKm, apogeeAltKm, el.a, el.e].every(Number.isFinite)) {
    return infeasible(state, 'no braking solution');
  }
  return {
    state: postState,
    dvKmS,
    perigeeAltKm,
    apogeeAltKm,
    semiMajorAxisKm: el.a,
    eccentricity: el.e,
    feasible: true,
    alreadyLow: false,
    reason: 'ok',
  };
}

/**
 * Analytic time (seconds) along the current two-body ellipse from `state` to the next perigee.
 * Returns 0 when already at perigee; for a near-circular orbit (e < 1e-8) nu is
 * undefined, so it returns half the orbital period to a reference perigee.
 * Returns null for non-finite, degenerate, parabolic or hyperbolic states.
 */
export function timeToPerigeeS(state: State, mu = MU): number | null {
  if (
    !state || !state.r || !state.v ||
    !finiteVec(state.r) || !finiteVec(state.v) ||
    !Number.isFinite(mu) || !(mu > 0)
  ) {
    return null;
  }
  if (!(norm(state.r) > 0)) return null;
  const h = cross(state.r, state.v);
  const hMag = norm(h);
  if (!(hMag > 0) || !Number.isFinite(hMag)) return null;
  const el = elementsFromRV(state, mu);
  if (!(el.e >= 0) || !(el.e < 1) || !Number.isFinite(el.a) || !(el.a > 0) || !Number.isFinite(el.nu)) {
    return null;
  }
  if (el.e < 1e-8) {
    const halfPeriod = Math.PI * Math.sqrt((el.a * el.a * el.a) / mu);
    return Number.isFinite(halfPeriod) ? halfPeriod : null;
  }
  const { a, e, nu } = el;
  const E = wrap2pi(
    2 * Math.atan2(Math.sqrt(1 - e) * Math.sin(nu / 2), Math.sqrt(1 + e) * Math.cos(nu / 2)),
  );
  const M = wrap2pi(E - e * Math.sin(E));
  if (M < 1e-12) return 0;
  const n = Math.sqrt(mu / (a * a * a));
  const T = TWO_PI / n;
  const remaining = T - M / n;
  return Number.isFinite(remaining) ? remaining : null;
}

/**
 * Vis-viva speed (km/s) on the same two-body conic at distance `radiusKm` from the central body.
 * Independent of direction; returns NaN for invalid or non-positive radius/state.
 */
export function speedAtRadiusKmS(state: State, radiusKm: number, mu = MU): number {
  if (
    !state || !state.r || !state.v ||
    !finiteVec(state.r) || !finiteVec(state.v) ||
    !Number.isFinite(radiusKm) || !(radiusKm > 0) ||
    !Number.isFinite(mu) || !(mu > 0)
  ) {
    return Number.NaN;
  }
  const r0 = norm(state.r);
  if (!(r0 > 0) || !Number.isFinite(r0)) return Number.NaN;
  const v2 = dot(state.v, state.v);
  return Math.sqrt(Math.max(0, v2 + 2 * mu * (1 / radiusKm - 1 / r0)));
}

/** Greenwich Mean Sidereal Time (radians, [0, 2pi)) from the J2000 epoch formula. */
export function gmstRad(tMs: number): number {
  const d = (tMs - J2000_MS) / 86400000;
  const T = d / 36525;
  const deg = 280.46061837 + 360.98564736629 * d + 0.000387933 * T * T - (T * T * T) / 38710000;
  return wrap2pi(deg * DEG);
}

/** Rotate an ECI position (km) into ECEF (km) about the z axis by GMST at `tMs`. */
export function ecefFromEci(r: Vec3, tMs: number): Vec3 {
  const theta = gmstRad(tMs);
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  return {
    x: c * r.x + s * r.y,
    y: -s * r.x + c * r.y,
    z: r.z,
  };
}

/** Geocentric spherical latitude/longitude (deg) from an ECEF position; the origin maps to (0, 0). */
export function latLonFromEcef(r: Vec3): { latDeg: number; lonDeg: number } {
  if (r.x === 0 && r.y === 0 && r.z === 0) return { latDeg: 0, lonDeg: 0 };
  return {
    latDeg: Math.atan2(r.z, Math.hypot(r.x, r.y)) / DEG,
    lonDeg: Math.atan2(r.y, r.x) / DEG,
  };
}

/**
 * Earth-surface arc radius (km) of the horizon footprint visible from altitude `altKm`.
 * A ground point at surface range `radiusKm * acos(radiusKm / (radiusKm + altKm))` sees the observer on the horizon.
 */
export function horizonRadiusKm(altKm: number, radiusKm = R_EARTH_KM): number {
  if (!Number.isFinite(altKm) || altKm <= 0 || !Number.isFinite(radiusKm) || !(radiusKm > 0)) {
    return 0;
  }
  const ratio = radiusKm / (radiusKm + altKm);
  return radiusKm * Math.acos(Math.max(-1, Math.min(1, ratio)));
}
