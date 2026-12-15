import { DEG } from '../lib/orbitMath.ts';
import { R_EARTH, type Elements } from './physics.ts';

export type ChallengeId = 'orbit-101' | 'polar' | 'geo' | 'deorbit' | 'catch-iss' | 'moon';

export interface ChallengeStartOrbit {
  hp: number;
  ha: number;
  incDeg: number;
  raanDeg: number;
  argpDeg: number;
  nuDeg: number;
}

export interface ChallengeDef {
  id: ChallengeId;
  name: string;
  blurb: string;
  budgetMps: number;
  start:
    | { kind: 'orbit'; orbit: ChallengeStartOrbit }
    | { kind: 'catch-iss'; target: 'iss'; backKm: number }
    | { kind: 'moon-approach'; offsetKm: number; relSpeedKmS: number };
}

export interface TargetRel {
  distKm: number;
  relSpeedKmS: number;
}

export const FREE_FLIGHT_BUDGET_MPS = 9600;

export const CHALLENGES: ChallengeDef[] = [
  {
    id: 'orbit-101',
    name: 'Orbit 101',
    blurb: 'Raise perigee of this 150 × 350 km orbit: perigee ≥ 180 km and apogee ≤ 600 km.',
    budgetMps: 800,
    start: { kind: 'orbit', orbit: { hp: 150, ha: 350, incDeg: 51.6, raanDeg: 20, argpDeg: 0, nuDeg: 180 } },
  },
  {
    id: 'polar',
    name: 'Polar orbit',
    blurb: 'Plane change: reach inclination ≥ 88° while keeping perigee ≥ 150 km.',
    budgetMps: 7500,
    start: { kind: 'orbit', orbit: { hp: 400, ha: 400, incDeg: 51.6, raanDeg: 0, argpDeg: 0, nuDeg: 0 } },
  },
  {
    id: 'geo',
    name: 'Geostationary',
    blurb: 'Hohmann transfer from 400 km equatorial: finish near GEO (a ≈ 42,164 km, e ≤ 0.02, i ≤ 2°).',
    budgetMps: 4300,
    start: { kind: 'orbit', orbit: { hp: 400, ha: 400, incDeg: 0, raanDeg: 0, argpDeg: 0, nuDeg: 0 } },
  },
  {
    id: 'deorbit',
    name: 'Deorbit burn',
    blurb: 'Retrograde burn from 400 km circular: bring perigee down to 80 km or below.',
    budgetMps: 300,
    start: { kind: 'orbit', orbit: { hp: 400, ha: 400, incDeg: 51.6, raanDeg: 0, argpDeg: 0, nuDeg: 0 } },
  },
  {
    id: 'catch-iss',
    name: 'Catch the ISS',
    blurb: 'Rendezvous with the real ISS (you start 100 km behind): within 50 km and 0.1 km/s relative speed.',
    budgetMps: 500,
    start: { kind: 'catch-iss', target: 'iss', backKm: 100 },
  },
  {
    id: 'moon',
    name: 'Lunar encounter',
    blurb: 'Approach the Moon at 0.6 km/s for a flyby: enter its sphere of influence (66,100 km). Warp and enjoy the handoff.',
    budgetMps: 300,
    start: { kind: 'moon-approach', offsetKm: 90000, relSpeedKmS: 0.6 },
  },
];

export const CHALLENGE_MAP: Record<ChallengeId, ChallengeDef> = Object.fromEntries(
  CHALLENGES.map((c) => [c.id, c]),
) as Record<ChallengeId, ChallengeDef>;

export function evaluateChallenge(
  id: ChallengeId,
  el: Elements,
  rel: TargetRel | null,
  primary: 'earth' | 'moon' = 'earth',
): boolean {
  const bound = el.e >= 0 && el.e < 1 && el.a > 0;
  const rp = bound ? el.a * (1 - el.e) - R_EARTH : -Infinity;
  const ra = bound ? el.a * (1 + el.e) - R_EARTH : Infinity;
  switch (id) {
    case 'orbit-101':
      return bound && primary === 'earth' && rp >= 180 && ra <= 600;
    case 'polar':
      return bound && primary === 'earth' && el.i / DEG >= 88 && rp >= 150;
    case 'geo':
      return bound && primary === 'earth' && Math.abs(el.a - 42164) <= 250 && el.e <= 0.02 && el.i / DEG <= 2;
    case 'deorbit':
      return bound && primary === 'earth' && rp <= 80;
    case 'catch-iss':
      return primary === 'earth' && rel !== null && rel.distKm <= 50 && rel.relSpeedKmS <= 0.1;
    case 'moon':
      return primary === 'moon';
  }
}
