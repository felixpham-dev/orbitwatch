// Hypothetical Moonfall scenario: real current lunar state + two-body transfer into Earth.
// Pure math + ephemeris — safe to import in Node self-checks.
import * as Astronomy from 'astronomy-engine';
import * as satellite from 'satellite.js';
import { MU_EARTH, MU_MOON, R_EARTH, R_MOON, propagate, type State, type Vec3 } from '../sandbox/physics.ts';

export const MU_EM = MU_EARTH + MU_MOON;
export const R_CONTACT_KM = R_EARTH + R_MOON;
// Fluid Roche limit for the Moon around Earth; a rigid Moon's limit is much closer (~9,500 km).
export const ROCHE_LIMIT_KM = 18400;
export const ROCHE_RIGID_KM = 9500;
export const TIDE_VISUAL_GAIN = 120;
export const TIDE_VISUAL_MAX = 0.2;

const norm = (v: Vec3): number => Math.hypot(v.x, v.y, v.z);
const cross = (a: Vec3, b: Vec3): Vec3 => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
});
const sub = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });

// Real geocentric lunar state in the true equator/equinox of date (matches Earth GMST frame).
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

// Equilibrium tide amplitude at the sublunar point (metres), no coastal amplification / resonance.
export function equilibriumTideM(distKm: number): number {
  const tideKm = ((MU_MOON / MU_EARTH) * Math.pow(R_EARTH, 4)) / Math.pow(distKm, 3);
  return tideKm * 1000;
}

// Visual deformation of the Earth mesh (Earth radii); exaggerated so a sub-metre tide is visible late in the fall.
export function visualTideAmp(distKm: number): number {
  const raw = (equilibriumTideM(distKm) / 1000 / R_EARTH) * TIDE_VISUAL_GAIN;
  return Math.max(0, Math.min(TIDE_VISUAL_MAX, raw));
}

export function impactLatLon(r: Vec3, gmstRad: number): { latDeg: number; lonDeg: number } {
  const dist = norm(r) || 1;
  const latDeg = (Math.asin(Math.max(-1, Math.min(1, r.z / dist))) * 180) / Math.PI;
  const c = Math.cos(gmstRad);
  const s = Math.sin(gmstRad);
  const lonDeg = (Math.atan2(r.y * c - r.x * s, r.x * c + r.y * s) * 180) / Math.PI;
  return { latDeg, lonDeg };
}

export interface MoonfallScenario {
  t0Ms: number;
  realState: State;
  realDistanceKm: number;
  realSpeedKmS: number;
  brakedState: State;
  brakeDvKmS: number;
  targetPerigeeKm: number;
  impactMs: number;
  impactEtaMs: number;
  impactR: Vec3;
  impactSpeedKmS: number;
  impactLatDeg: number;
  impactLonDeg: number;
  impactWorldDir: Vec3;
}

export function createMoonfallScenario(tMs = Date.now()): MoonfallScenario {
  const realState = realMoonState(tMs);
  const r0 = norm(realState.r);
  const rhat = { x: realState.r.x / r0, y: realState.r.y / r0, z: realState.r.z / r0 };
  const h = cross(realState.r, realState.v);
  const hhat = { x: h.x / norm(h), y: h.y / norm(h), z: h.z / norm(h) };
  // Prograde tangential unit vector in the Moon's real instantaneous orbital plane.
  const that = cross(hhat, rhat);

  // Park the Moon at the current distance as apogee and aim perigee just inside contact.
  const targetPerigeeKm = R_CONTACT_KM - 50;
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
  const gmst = satellite.gstime(new Date(impactMs));
  const { latDeg: impactLatDeg, lonDeg: impactLonDeg } = impactLatLon(impactState.r, gmst);
  const ri = norm(impactState.r);

  return {
    t0Ms: tMs,
    realState,
    realDistanceKm: r0,
    realSpeedKmS: norm(realState.v),
    brakedState,
    brakeDvKmS,
    targetPerigeeKm,
    impactMs,
    impactEtaMs: impactMs - tMs,
    impactR: impactState.r,
    impactSpeedKmS: norm(impactState.v),
    impactLatDeg,
    impactLonDeg,
    impactWorldDir: { x: impactState.r.x / ri, y: impactState.r.y / ri, z: impactState.r.z / ri },
  };
}

export interface MoonfallState {
  r: Vec3;
  distKm: number;
  speedKmS: number;
  tideM: number;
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
    visualTideAmp: visualTideAmp(distKm),
    roche: distKm <= ROCHE_LIMIT_KM,
    atImpact: t >= sc.impactMs - 0.5,
  };
}

export function formatMassTnt(speedKmS: number): number {
  const energyJ = 0.5 * (MU_MOON / 6.6743e-20) * Math.pow(speedKmS * 1000, 2); // kg via G in SI
  return energyJ / 4.184e15; // megatons TNT equivalent
}
