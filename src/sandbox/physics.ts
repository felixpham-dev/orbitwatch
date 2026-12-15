// Two-body orbital mechanics for ORBITAL Sandbox (ECI km, km/s, rad, seconds).
// Pure math — no DOM/Three — so scripts/selfcheck.mjs can import it under Node.
import { DEG, EARTH_EQ_RADIUS_KM, EARTH_RADIUS_KM, MU_KM3_S2 } from '../lib/orbitMath.ts';

export const MU_EARTH = MU_KM3_S2;
export const R_EARTH = EARTH_RADIUS_KM;
export const J2_EARTH = 1.08262668e-3;

export const MU_MOON = 4902.800066;
export const R_MOON = 1737.4;
export const MOON_A_KM = 384400;
export const MOON_E = 0.0549;
export const MOON_INC = 5.145 * DEG;
export const MOON_RAAN = 125.08 * DEG;
export const MOON_ARGP = 318.15 * DEG;
export const MOON_M0 = 0.35;
export const MOON_PERIOD_S = 27.321661 * 86400;
export const MOON_SOI_KM = 66100;
export const EARTH_SOI_KM = 924000;

export type BodyId = 'earth' | 'moon';
export interface MoonState {
  r: Vec3;
  v: Vec3;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface State {
  r: Vec3;
  v: Vec3;
}

/** Classical orbital elements; angles in radians. `a` is negative for hyperbolic orbits, Infinity if parabolic. */
export interface Elements {
  a: number;
  e: number;
  i: number;
  raan: number;
  argp: number;
  nu: number;
}

const norm = (v: Vec3): number => Math.hypot(v.x, v.y, v.z);
const dot = (a: Vec3, b: Vec3): number => a.x * b.x + a.y * b.y + a.z * b.z;
const cross = (a: Vec3, b: Vec3): Vec3 => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
});

const TWO_PI = Math.PI * 2;
const wrap2pi = (a: number): number => {
  const t = a % TWO_PI;
  return t < 0 ? t + TWO_PI : t;
};

export function rvFromElements(el: Elements, mu = MU_EARTH): State {
  const { a, e, i, raan, argp, nu } = el;
  const p = a * (1 - e * e);
  if (!(p > 0)) throw new Error('Invalid orbital elements: semi-latus rectum <= 0');
  const cosNu = Math.cos(nu);
  const sinNu = Math.sin(nu);
  const r = p / (1 + e * cosNu);
  const xp = r * cosNu;
  const yp = r * sinNu;
  const h = Math.sqrt(mu * p);
  const vxp = -(mu / h) * sinNu;
  const vyp = (mu / h) * (e + cosNu);

  const cO = Math.cos(raan);
  const sO = Math.sin(raan);
  const ci = Math.cos(i);
  const si = Math.sin(i);
  const cw = Math.cos(argp);
  const sw = Math.sin(argp);

  // Perifocal basis vectors P, Q, W in inertial coordinates.
  const px = cO * cw - sO * sw * ci;
  const py = sO * cw + cO * sw * ci;
  const pz = sw * si;
  const qx = -cO * sw - sO * cw * ci;
  const qy = -sO * sw + cO * cw * ci;
  const qz = cw * si;

  return {
    r: { x: px * xp + qx * yp, y: py * xp + qy * yp, z: pz * xp + qz * yp },
    v: { x: px * vxp + qx * vyp, y: py * vxp + qy * vyp, z: pz * vxp + qz * vyp },
  };
}

export function elementsFromRV(state: State, mu = MU_EARTH): Elements {
  const { r, v } = state;
  const rmag = norm(r);
  const v2 = dot(v, v);
  const h = cross(r, v);
  const hmag = norm(h);
  const rv = dot(r, v);
  const evec = {
    x: ((v2 - mu / rmag) * r.x - rv * v.x) / mu,
    y: ((v2 - mu / rmag) * r.y - rv * v.y) / mu,
    z: ((v2 - mu / rmag) * r.z - rv * v.z) / mu,
  };
  const e = norm(evec);
  const p = (hmag * hmag) / mu;
  const a = Math.abs(e - 1) < 1e-10 ? Infinity : p / (1 - e * e);
  const i = Math.acos(Math.max(-1, Math.min(1, h.z / hmag)));

  const n = { x: -h.y, y: h.x, z: 0 };
  const nmag = Math.hypot(n.x, n.y);
  const raan = nmag > 1e-9 ? wrap2pi(Math.atan2(n.y, n.x)) : 0;
  let argp = 0;
  let nu = 0;

  if (e > 1e-9) {
    if (nmag > 1e-9) {
      const cosArgp = dot(n, evec) / (nmag * e);
      const sinArgp = dot(cross(n, evec), h) / (nmag * e * hmag);
      argp = wrap2pi(Math.atan2(sinArgp, cosArgp));
    } else {
      argp = wrap2pi(h.z >= 0 ? Math.atan2(evec.y, evec.x) : Math.atan2(-evec.y, evec.x));
    }
    const cosNu = dot(evec, r) / (e * rmag);
    const sinNu = dot(cross(evec, r), h) / (e * rmag * hmag);
    nu = wrap2pi(Math.atan2(sinNu, cosNu));
  } else if (nmag > 1e-9) {
    // Circular: argument of latitude measured from the ascending node.
    const cosU = dot(n, r) / (nmag * rmag);
    const sinU = dot(cross(n, r), h) / (nmag * rmag * hmag);
    nu = wrap2pi(Math.atan2(sinU, cosU));
  } else {
    // Circular equatorial.
    nu = wrap2pi(h.z >= 0 ? Math.atan2(r.y, r.x) : Math.atan2(-r.y, r.x));
  }
  return { a, e, i, raan, argp, nu };
}

/** Orbit editor helper: perigee/apogee altitudes (km) + angles (rad) → elliptical elements. */
export function elementsFromAltitudes(
  perigeeAltKm: number,
  apogeeAltKm: number,
  incRad: number,
  raanRad: number,
  argpRad: number,
  nuRad: number,
): Elements {
  const hp = Math.max(0, perigeeAltKm);
  const ha = Math.max(hp, apogeeAltKm);
  const rp = R_EARTH + hp;
  const ra = R_EARTH + ha;
  return {
    a: (rp + ra) / 2,
    e: (ra - rp) / (ra + rp),
    i: incRad,
    raan: raanRad,
    argp: argpRad,
    nu: nuRad,
  };
}

function stumpff(z: number): { C: number; S: number } {
  if (z > 1e-6) {
    const sz = Math.sqrt(z);
    return { C: (1 - Math.cos(sz)) / z, S: (sz - Math.sin(sz)) / (sz * sz * sz) };
  }
  if (z < -1e-6) {
    const sz = Math.sqrt(-z);
    return { C: (Math.cosh(sz) - 1) / -z, S: (Math.sinh(sz) - sz) / (sz * sz * sz) };
  }
  return { C: 0.5 - z / 24 + (z * z) / 720, S: 1 / 6 - z / 120 + (z * z) / 5040 };
}

/** Propagate a two-body state by `dtSeconds` using universal variables (elliptic, parabolic and hyperbolic). */
export function propagate(state: State, dtSeconds: number, mu = MU_EARTH): State {
  if (dtSeconds === 0) return { r: { ...state.r }, v: { ...state.v } };
  const r0 = state.r;
  const v0 = state.v;
  const r0m = norm(r0);
  const v02 = dot(v0, v0);
  const rv0 = dot(r0, v0);
  const sqrtMu = Math.sqrt(mu);
  const alpha = 2 / r0m - v02 / mu;
  const target = sqrtMu * dtSeconds;

  const F = (chi: number): number => {
    const z = alpha * chi * chi;
    const { C, S } = stumpff(z);
    return (rv0 / sqrtMu) * chi * chi * C + (1 - alpha * r0m) * chi * chi * chi * S + r0m * chi - target;
  };
  const dF = (chi: number): number => {
    const z = alpha * chi * chi;
    const { C, S } = stumpff(z);
    return (rv0 / sqrtMu) * chi * (1 - z * S) + (1 - alpha * r0m) * chi * chi * C + r0m;
  };

  let chi: number;
  if (alpha > 1e-9) {
    chi = sqrtMu * dtSeconds * alpha;
  } else if (alpha < -1e-9) {
    const a = 1 / alpha;
    const s = dtSeconds >= 0 ? 1 : -1;
    const denom = rv0 + s * Math.sqrt(-mu * a) * (1 - r0m * alpha);
    const arg = (-2 * mu * alpha * dtSeconds) / denom;
    chi = denom > 0 && Number.isFinite(arg) && arg > 0 ? s * Math.sqrt(-a) * Math.log(arg) : sqrtMu * dtSeconds / r0m;
  } else {
    chi = sqrtMu * dtSeconds / r0m;
  }
  if (!Number.isFinite(chi)) chi = sqrtMu * dtSeconds / r0m;

  const tol = 1e-10 * Math.max(1, Math.abs(target));
  let converged = false;
  for (let iter = 0; iter < 60; iter++) {
    const f = F(chi);
    const df = dF(chi);
    if (Math.abs(f) < tol) {
      converged = true;
      break;
    }
    if (!Number.isFinite(f) || !Number.isFinite(df) || Math.abs(df) < 1e-14) break;
    const step = f / df;
    chi -= step;
    if (Math.abs(step) <= 1e-11 * Math.max(1, Math.abs(chi))) {
      converged = true;
      break;
    }
  }
  if (!converged) {
    // F(chi) is monotonic increasing (dF/dchi = current radius > 0); bracket from 0 and bisect.
    const f0 = F(0);
    const dir = dtSeconds >= 0 ? 1 : -1;
    let end = dir * Math.max(1, Math.abs(chi));
    for (let k = 0; k < 100 && F(end) * f0 > 0; k++) end *= 2;
    if (F(end) * f0 <= 0) {
      let lo = Math.min(0, end);
      let hi = Math.max(0, end);
      for (let k = 0; k < 100; k++) {
        const mid = (lo + hi) / 2;
        const fm = F(mid);
        if (Math.abs(fm) < tol || Math.abs(hi - lo) < 1e-12 * Math.max(1, Math.abs(mid))) {
          chi = mid;
          break;
        }
        if (fm * f0 > 0) lo = mid;
        else hi = mid;
        chi = mid;
      }
    }
  }

  const z = alpha * chi * chi;
  const { C, S } = stumpff(z);
  const f = 1 - (chi * chi / r0m) * C;
  const g = dtSeconds - (chi * chi * chi / sqrtMu) * S;
  const r = {
    x: f * r0.x + g * v0.x,
    y: f * r0.y + g * v0.y,
    z: f * r0.z + g * v0.z,
  };
  const rm = norm(r);
  const fdot = (sqrtMu / (rm * r0m)) * chi * (z * S - 1);
  const gdot = 1 - (chi * chi / rm) * C;
  const v = {
    x: fdot * r0.x + gdot * v0.x,
    y: fdot * r0.y + gdot * v0.y,
    z: fdot * r0.z + gdot * v0.z,
  };
  return { r, v };
}

export interface DeltaV {
  progradeMps: number;
  normalMps: number;
  radialMps?: number;
}

/** Apply an impulsive manoeuvre in the RTN/LVLH frame (prograde T, orbit normal N, radial R). */
export function applyBurn(state: State, dv: DeltaV, _mu = MU_EARTH): State {
  const { r, v } = state;
  const rm = norm(r);
  const h = cross(r, v);
  const hm = norm(h);
  if (!(rm > 0) || !(hm > 0)) return { r: { ...r }, v: { ...v } };
  const R = { x: r.x / rm, y: r.y / rm, z: r.z / rm };
  const N = { x: h.x / hm, y: h.y / hm, z: h.z / hm };
  const T = cross(N, R);
  const dp = dv.progradeMps / 1000;
  const dn = dv.normalMps / 1000;
  const dr = (dv.radialMps ?? 0) / 1000;
  return {
    r: { ...r },
    v: {
      x: v.x + dp * T.x + dn * N.x + dr * R.x,
      y: v.y + dp * T.y + dn * N.y + dr * R.y,
      z: v.z + dp * T.z + dn * N.z + dr * R.z,
    },
  };
}

/** Move a state backwards along its orbit by `backKm` of arc length (used for catch-up starts). */
export function offsetAlongOrbit(state: State, backKm: number): State {
  const rm = norm(state.r);
  const h = cross(state.r, state.v);
  const hm = norm(h);
  if (!(rm > 0) || !(hm > 0)) return { r: { ...state.r }, v: { ...state.v } };
  const k = { x: h.x / hm, y: h.y / hm, z: h.z / hm };
  const angle = -backKm / rm;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const rot = (w: Vec3): Vec3 => {
    const kv = dot(k, w);
    const kxv = cross(k, w);
    return {
      x: w.x * c + kxv.x * s + k.x * kv * (1 - c),
      y: w.y * c + kxv.y * s + k.y * kv * (1 - c),
      z: w.z * c + kxv.z * s + k.z * kv * (1 - c),
    };
  };
  return { r: rot(state.r), v: rot(state.v) };
}

const J2000_MS = Date.UTC(2000, 0, 1, 12, 0, 0);

// shortcut: low-precision Keplerian Moon (fixed mean elements + linear mean anomaly, no perturbations); upgrade to Meeus/ELP if precision matters.
export function moonStateAt(tMs: number): MoonState {
  const n = TWO_PI / MOON_PERIOD_S;
  let M = (MOON_M0 + n * ((tMs - J2000_MS) / 1000)) % TWO_PI;
  if (M < 0) M += TWO_PI;
  let E = M;
  for (let i = 0; i < 12; i++) {
    const d = (E - MOON_E * Math.sin(E) - M) / (1 - MOON_E * Math.cos(E));
    E -= d;
    if (Math.abs(d) < 1e-12) break;
  }
  const cosE = Math.cos(E);
  const sinE = Math.sin(E);
  const nu = Math.atan2(Math.sqrt(1 - MOON_E * MOON_E) * sinE, cosE - MOON_E);
  const muEM = MU_EARTH + MU_MOON;
  return rvFromElements({ a: MOON_A_KM, e: MOON_E, i: MOON_INC, raan: MOON_RAAN, argp: MOON_ARGP, nu }, muEM);
}

export function stateToMoonFrame(earth: State, moon: MoonState): State {
  return {
    r: { x: earth.r.x - moon.r.x, y: earth.r.y - moon.r.y, z: earth.r.z - moon.r.z },
    v: { x: earth.v.x - moon.v.x, y: earth.v.y - moon.v.y, z: earth.v.z - moon.v.z },
  };
}

export function moonStateToEarthFrame(state: State, moon: MoonState): State {
  return {
    r: { x: state.r.x + moon.r.x, y: state.r.y + moon.r.y, z: state.r.z + moon.r.z },
    v: { x: state.v.x + moon.v.x, y: state.v.y + moon.v.y, z: state.v.z + moon.v.z },
  };
}

export interface SoiEvent {
  type: 'enter-moon' | 'exit-moon';
  tMs: number;
  primary: BodyId;
  state: State;
}

/**
 * Propagate one primary-frame segment from fromMs to toMs and detect the earliest Moon SOI crossing.
 * Returns the crossing (handed off to the new primary frame) when one happens before toMs.
 */
export function propagateSegment(
  state: State,
  primary: BodyId,
  fromMs: number,
  toMs: number,
): { state: State; event: SoiEvent | null } {
  const dt = toMs - fromMs;
  if (dt <= 0) {
    return { state: propagate(state, dt / 1000, primary === 'moon' ? MU_MOON : MU_EARTH), event: null };
  }
  if (primary === 'earth') {
    const end = propagate(state, dt / 1000, MU_EARTH);
    const moonFrom = moonStateAt(fromMs);
    const moonTo = moonStateAt(toMs);
    const dFrom = Math.hypot(state.r.x - moonFrom.r.x, state.r.y - moonFrom.r.y, state.r.z - moonFrom.r.z);
    const dTo = Math.hypot(end.r.x - moonTo.r.x, end.r.y - moonTo.r.y, end.r.z - moonTo.r.z);
    if (dFrom > MOON_SOI_KM && dTo < MOON_SOI_KM) {
      let lo = 0;
      let hi = dt;
      const distMinusSoi = (dtMs: number): number => {
        const st = propagate(state, dtMs / 1000, MU_EARTH);
        const m = moonStateAt(fromMs + dtMs);
        return Math.hypot(st.r.x - m.r.x, st.r.y - m.r.y, st.r.z - m.r.z) - MOON_SOI_KM;
      };
      for (let i = 0; i < 48; i++) {
        const mid = (lo + hi) / 2;
        if (distMinusSoi(mid) > 0) lo = mid;
        else hi = mid;
        if (hi - lo < 100) break;
      }
      const tEv = fromMs + (lo + hi) / 2;
      const earthAt = propagate(state, (tEv - fromMs) / 1000, MU_EARTH);
      const moonAt = moonStateAt(tEv);
      return {
        state: end,
        event: { type: 'enter-moon', tMs: tEv, primary: 'moon', state: stateToMoonFrame(earthAt, moonAt) },
      };
    }
    return { state: end, event: null };
  }

  const end = propagate(state, dt / 1000, MU_MOON);
  const dFrom = norm(state.r);
  const dTo = norm(end.r);
  if (dFrom < MOON_SOI_KM && dTo > MOON_SOI_KM) {
    let lo = 0;
    let hi = dt;
    const distMinusSoi = (dtMs: number): number => norm(propagate(state, dtMs / 1000, MU_MOON).r) - MOON_SOI_KM;
    for (let i = 0; i < 48; i++) {
      const mid = (lo + hi) / 2;
      if (distMinusSoi(mid) < 0) lo = mid;
      else hi = mid;
      if (hi - lo < 100) break;
    }
    const tEv = fromMs + (lo + hi) / 2;
    const moonAt = moonStateAt(tEv);
    const moonFrameAt = propagate(state, (tEv - fromMs) / 1000, MU_MOON);
    return {
      state: end,
      event: { type: 'exit-moon', tMs: tEv, primary: 'earth', state: moonStateToEarthFrame(moonFrameAt, moonAt) },
    };
  }
  return { state: end, event: null };
}

export interface J2Rates {
  raanDot: number;
  argpDot: number;
  meanAnomalyDot: number;
}

/** Secular J2 perturbation rates (rad/s) for an elliptic orbit around Earth; first-order, averaged. */
export function j2Rates(aKm: number, e: number, iRad: number, mu = MU_EARTH): J2Rates {
  if (!(aKm > 0) || !(e >= 0 && e < 1)) return { raanDot: 0, argpDot: 0, meanAnomalyDot: 0 };
  const n = Math.sqrt(mu / (aKm * aKm * aKm));
  const p = aKm * (1 - e * e);
  const k = 1.5 * J2_EARTH * n * (EARTH_EQ_RADIUS_KM / p) ** 2;
  const cosI = Math.cos(iRad);
  const cos2 = cosI * cosI;
  return {
    raanDot: -k * cosI,
    argpDot: 0.5 * k * (5 * cos2 - 1),
    meanAnomalyDot: n + 0.5 * k * Math.sqrt(1 - e * e) * (3 * cos2 - 1),
  };
}

/** Sample the current orbit conic as ECI km [x,y,z]*samples; closed for ellipses, clipped for open orbits. */
export function sampleConic(state: State, samples = 240, mu = MU_EARTH, maxRadiusKm = 250_000): Float32Array {
  const el = elementsFromRV(state, mu);
  const p = el.a * (1 - el.e * el.e);
  let nu0 = 0;
  let nu1 = TWO_PI;
  if (el.e >= 1 - 1e-9) {
    const bound = Math.max(-1, Math.min(1, (p / maxRadiusKm - 1) / el.e));
    const nuMax = el.e > 1 ? Math.min(Math.acos(-1 / el.e) - 1e-4, Math.acos(bound)) : Math.acos(bound);
    const lim = Math.max(0.001, Math.min(nuMax, Math.PI - 1e-4));
    nu0 = -lim;
    nu1 = lim;
  }
  const out = new Float32Array(samples * 3);
  const denom = Math.max(1, samples - 1);
  for (let k = 0; k < samples; k++) {
    const nu = nu0 + ((nu1 - nu0) * k) / denom;
    const st = rvFromElements({ ...el, nu }, mu);
    out[k * 3] = st.r.x;
    out[k * 3 + 1] = st.r.y;
    out[k * 3 + 2] = st.r.z;
  }
  return out;
}

export { DEG };
