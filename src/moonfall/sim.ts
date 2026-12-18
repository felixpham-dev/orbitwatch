// Hypothetical Moonfall scenario: real current lunar state + two-body transfer into Earth.
// Pure math + ephemeris — safe to import in Node self-checks.
import * as Astronomy from 'astronomy-engine';
import { propagate, type State, type Vec3 } from '../sandbox/physics.ts';

// DE440 GM values (km^3/s^2) and IUGG mean radii; kept local so LIVE/Sandbox constants are untouched.
const GM_EARTH = 398600.435507;
const GM_MOON = 4902.800118;
export const MU_EM = GM_EARTH + GM_MOON;
export const R_EARTH_KM = 6371.0088;
export const R_MOON_KM = 1737.4;
export const R_CONTACT_KM = R_EARTH_KM + R_MOON_KM;

// Fluid Roche limit for the Moon around Earth; a rigid Moon's idealization is much closer (~9,500 km).
export const ROCHE_LIMIT_KM = 18400;
export const ROCHE_RIGID_KM = 9500;
// Classical canonical giant-impact incidence (~45 deg from local vertical); grazing is ~85 deg.
export const DEFAULT_IMPACT_ANGLE_DEG = 45;
// Equilibrium tide response uses the solid-Earth Love number h2; ocean response is similar (~0.69).
export const TIDE_LOVE_H2 = 0.61;
// Illustrative bulge gain: visibly exaggerated (x10 on h2*H), capped at 10% of Earth's radius.
export const TIDE_VISUAL_GAIN = 10;
export const TIDE_VISUAL_MAX = 0.1;
const OMEGA_EARTH_RAD_S = 7.292115e-5;

const norm = (v: Vec3): number => Math.hypot(v.x, v.y, v.z);
const dot = (a: Vec3, b: Vec3): number => a.x * b.x + a.y * b.y + a.z * b.z;
const cross = (a: Vec3, b: Vec3): Vec3 => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
});
const sub = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });

// Real geocentric lunar state in the true equator/equinox of date (matches Earth GMST/GAST frame).
export function realMoonState(tMs: number): State {
  const date = new Date(tMs);
  const geo = Astronomy.GeoMoonState(date);
  const rot = Astronomy.Rotation_EQJ_EQD(date);
  const p = Astronomy.RotateVector(rot, new Astronomy.Vector(geo.x, geo.y, geo.z, new Astronomy.AstroTime(date)));
  const v = Astronomy.RotateVector(rot, new Astronomy.Vector(geo.vx, geo.vy, geo.vz, new Astronomy.AstroTime(date)));
  const auToKm = Astronomy.KM_PER_AU;
  const auPerDayToKmS = auToKm / 86400;
  return {
    r: { x: p.x * auToKm, y: p.y * auToKm, z: p.z * auToKm },
    v: { x: v.x * auPerDayToKmS, y: v.y * auPerDayToKmS, z: v.z * auPerDayToKmS },
  };
}

// Equilibrium tide potential amplitude H at the sublunar point (metres); not yet multiplied by Love h2.
export function equilibriumTideM(distKm: number): number {
  const tideKm = ((GM_MOON / GM_EARTH) * Math.pow(R_EARTH_KM, 4)) / Math.pow(distKm, 3);
  return tideKm * 1000;
}

// Equilibrium radial tide response h2*H (metres). Linear theory is order-of-magnitude only close in.
export function tideResponseM(distKm: number): number {
  return equilibriumTideM(distKm) * TIDE_LOVE_H2;
}

// Visual deformation of the Earth mesh (Earth radii); exaggerated x10 on h2*H so the rise reads on screen.
export function visualTideAmp(distKm: number): number {
  const raw = (tideResponseM(distKm) / 1000 / R_EARTH_KM) * TIDE_VISUAL_GAIN;
  return Math.max(0, Math.min(TIDE_VISUAL_MAX, raw));
}

// Greenwich Apparent Sidereal Time in radians (Astronomy Engine returns sidereal hours in [0, 24)).
export function gastRad(tMs: number): number {
  return Astronomy.SiderealTime(new Date(tMs)) * (Math.PI / 12);
}

export function impactLatLon(r: Vec3, gmstRad: number): { latDeg: number; lonDeg: number } {
  const dist = norm(r) || 1;
  const latDeg = (Math.asin(Math.max(-1, Math.min(1, r.z / dist))) * 180) / Math.PI;
  const c = Math.cos(gmstRad);
  const s = Math.sin(gmstRad);
  const lonDeg = (Math.atan2(r.y * c - r.x * s, r.x * c + r.y * s) * 180) / Math.PI;
  return { latDeg, lonDeg };
}

// Solve the transfer perigee that yields a requested contact incidence angle (from local vertical).
// 0 deg = head-on (radial), 90 deg = grazing (tangent). Monotonic in perigee, so bisection works.
function perigeeForIncidence(r0: number, incidenceDeg: number): number {
  const target = (Math.max(0.1, Math.min(89.9, incidenceDeg)) * Math.PI) / 180;
  const incidenceAt = (rp: number): number => {
    const vt0 = Math.sqrt((2 * MU_EM * rp) / (r0 * (r0 + rp)));
    const a = (r0 + rp) / 2;
    const vc2 = MU_EM * (2 / R_CONTACT_KM - 1 / a);
    const vtc = (vt0 * r0) / R_CONTACT_KM;
    const vr = Math.sqrt(Math.max(0, vc2 - vtc * vtc));
    return Math.atan2(vtc, vr);
  };
  let lo = 1;
  let hi = R_CONTACT_KM - 1;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (incidenceAt(mid) > target) hi = mid;
    else lo = mid;
  }
  return (lo + hi) / 2;
}

export interface MoonfallOptions {
  // Contact incidence from local vertical: 0 head-on, 90 grazing. Default 45 (canonical giant impact).
  impactAngleDeg?: number;
}

export interface MoonfallScenario {
  t0Ms: number;
  realState: State;
  realDistanceKm: number;
  realSpeedKmS: number;
  brakedState: State;
  brakeDvKmS: number;
  targetPerigeeKm: number;
  targetImpactAngleDeg: number;
  impactMs: number;
  impactEtaMs: number;
  impactR: Vec3;
  impactSpeedKmS: number;
  impactAngleDeg: number; // incidence from local inward vertical (deg)
  flightPathAngleDeg: number; // above local horizontal (deg)
  impactTangentKmS: number;
  impactRadialKmS: number;
  groundSpeedKmS: number; // relative to rotating Earth surface
  impactLatDeg: number;
  impactLonDeg: number;
  impactWorldDir: Vec3;
}

export function createMoonfallScenario(tMs = Date.now(), opts: MoonfallOptions = {}): MoonfallScenario {
  const realState = realMoonState(tMs);
  const r0 = norm(realState.r);
  const rhat = { x: realState.r.x / r0, y: realState.r.y / r0, z: realState.r.z / r0 };
  const h = cross(realState.r, realState.v);
  const hhat = { x: h.x / norm(h), y: h.y / norm(h), z: h.z / norm(h) };
  // Prograde tangential unit vector in the Moon's real instantaneous orbital plane.
  const that = cross(hhat, rhat);

  const targetImpactAngleDeg = Math.max(5, Math.min(88, opts.impactAngleDeg ?? DEFAULT_IMPACT_ANGLE_DEG));
  // Aim perigee inside Earth so contact occurs near-vertical enough for a canonical ~45 deg impact.
  const targetPerigeeKm = perigeeForIncidence(r0, targetImpactAngleDeg);
  const vTarget = Math.sqrt((2 * MU_EM * targetPerigeeKm) / (r0 * (r0 + targetPerigeeKm)));
  const brakedState: State = {
    r: { ...realState.r },
    v: { x: that.x * vTarget, y: that.y * vTarget, z: that.z * vTarget },
  };
  const brakeDvKmS = norm(sub(realState.v, brakedState.v));

  const a = (r0 + targetPerigeeKm) / 2;
  const halfPeriodS = Math.PI * Math.sqrt(Math.pow(a, 3) / MU_EM);
  const radiusAt = (dtS: number): number => norm(propagate(brakedState, dtS, MU_EM).r);
  let lo = 0;
  let hi = halfPeriodS;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (radiusAt(mid) > R_CONTACT_KM) lo = mid;
    else hi = mid;
  }
  const impactDtS = (lo + hi) / 2;
  const impactState = propagate(brakedState, impactDtS, MU_EM);
  const impactMs = tMs + impactDtS * 1000;
  const gast = gastRad(impactMs);
  const { latDeg: impactLatDeg, lonDeg: impactLonDeg } = impactLatLon(impactState.r, gast);
  const ri = norm(impactState.r);
  const rhatI = { x: impactState.r.x / ri, y: impactState.r.y / ri, z: impactState.r.z / ri };
  const vrOut = dot(impactState.v, rhatI);
  const vtVec = sub(impactState.v, { x: rhatI.x * vrOut, y: rhatI.y * vrOut, z: rhatI.z * vrOut });
  const impactTangentKmS = norm(vtVec);
  const impactRadialKmS = Math.max(0, -vrOut);
  const impactAngleDeg = (Math.atan2(impactTangentKmS, impactRadialKmS) * 180) / Math.PI;
  const flightPathAngleDeg = 90 - impactAngleDeg;
  // Earth surface eastward velocity at the impact point (EQD z is the rotation pole).
  const surfVel = { x: -OMEGA_EARTH_RAD_S * impactState.r.y, y: OMEGA_EARTH_RAD_S * impactState.r.x, z: 0 };
  const groundSpeedKmS = norm(sub(impactState.v, surfVel));

  return {
    t0Ms: tMs,
    realState,
    realDistanceKm: r0,
    realSpeedKmS: norm(realState.v),
    brakedState,
    brakeDvKmS,
    targetPerigeeKm,
    targetImpactAngleDeg,
    impactMs,
    impactEtaMs: impactMs - tMs,
    impactR: impactState.r,
    impactSpeedKmS: norm(impactState.v),
    impactAngleDeg,
    flightPathAngleDeg,
    impactTangentKmS,
    impactRadialKmS,
    groundSpeedKmS,
    impactLatDeg,
    impactLonDeg,
    impactWorldDir: { x: impactState.r.x / ri, y: impactState.r.y / ri, z: impactState.r.z / ri },
  };
}

export interface MoonfallState {
  r: Vec3;
  distKm: number;
  speedKmS: number;
  tideM: number; // equilibrium potential amplitude H (metres)
  tideResponseM: number; // Love-number response h2*H (metres)
  visualTideAmp: number;
  roche: boolean;
  atImpact: boolean;
}

export function moonfallStateAt(sc: MoonfallScenario, tMs: number, braked: boolean): MoonfallState {
  if (!braked) {
    const r = sc.realState.r;
    const distKm = norm(r);
    return {
      r: { ...r },
      distKm,
      speedKmS: norm(sc.realState.v),
      tideM: equilibriumTideM(distKm),
      tideResponseM: tideResponseM(distKm),
      visualTideAmp: visualTideAmp(distKm),
      roche: false,
      atImpact: false,
    };
  }
  const t = Math.max(sc.t0Ms, Math.min(sc.impactMs, tMs));
  const st = propagate(sc.brakedState, (t - sc.t0Ms) / 1000, MU_EM);
  const distKm = norm(st.r);
  return {
    r: st.r,
    distKm,
    speedKmS: norm(st.v),
    tideM: equilibriumTideM(distKm),
    tideResponseM: tideResponseM(distKm),
    visualTideAmp: visualTideAmp(distKm),
    roche: distKm <= ROCHE_LIMIT_KM,
    atImpact: t >= sc.impactMs - 0.5,
  };
}

export function formatMassTnt(speedKmS: number): number {
  const energyJ = 0.5 * (GM_MOON / 6.6743e-20) * Math.pow(speedKmS * 1000, 2); // kg via G in SI
  return energyJ / 4.184e15; // megatons TNT equivalent
}
