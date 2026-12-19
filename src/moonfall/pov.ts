// Moonfall ground-POV geometry: pick a land vantage for a fixed observer and compute Moon angular size.
// Pure helpers — safe to import in Node self-checks.
import { R_EARTH_KM, R_MOON_KM } from './sim.ts';
import type { Vec3 } from '../sandbox/physics.ts';
import { LAND_MASK_B64, LAND_MASK_COLS, LAND_MASK_ROWS } from './landMask.ts';

const DEG = Math.PI / 180;

export interface MoonfallPovObserver {
  latDeg: number;
  lonDeg: number;
  /** True when the computed impact point was water and the vantage snapped to the nearest 1° land cell. */
  snapped: boolean;
  /** Great-circle distance from the impact point to the observer (km); 0 when the impact point is on land. */
  offsetKm: number;
}

let maskBytes: Uint8Array | null = null;
let landCells: { indices: Uint16Array; vecs: Float32Array } | null = null;

function decodeMask(): Uint8Array {
  if (maskBytes) return maskBytes;
  const bin = atob(LAND_MASK_B64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  maskBytes = out;
  return out;
}

function normalizeLon(lonDeg: number): number {
  return ((lonDeg + 180) % 360 + 360) % 360 - 180;
}

function cellCenter(ix: number, iy: number): { latDeg: number; lonDeg: number } {
  return { latDeg: 90 - (iy + 0.5), lonDeg: -180 + (ix + 0.5) };
}

function unitVec(latDeg: number, lonDeg: number): Vec3 {
  const lat = latDeg * DEG;
  const lon = lonDeg * DEG;
  const c = Math.cos(lat);
  return { x: c * Math.cos(lon), y: c * Math.sin(lon), z: Math.sin(lat) };
}

function getLandCells(): { indices: Uint16Array; vecs: Float32Array } {
  if (landCells) return landCells;
  const bytes = decodeMask();
  const idx: number[] = [];
  const vec: number[] = [];
  for (let iy = 0; iy < LAND_MASK_ROWS; iy++) {
    for (let ix = 0; ix < LAND_MASK_COLS; ix++) {
      const i = iy * LAND_MASK_COLS + ix;
      if ((bytes[i >> 3] >> (i & 7)) & 1) {
        const c = cellCenter(ix, iy);
        const v = unitVec(c.latDeg, c.lonDeg);
        idx.push(i);
        vec.push(v.x, v.y, v.z);
      }
    }
  }
  landCells = { indices: Uint16Array.from(idx), vecs: Float32Array.from(vec) };
  return landCells;
}

/** True when the 1° grid cell containing (lat, lon) was rasterised as land. */
export function isLandAt(latDeg: number, lonDeg: number): boolean {
  if (!Number.isFinite(latDeg) || !Number.isFinite(lonDeg) || latDeg < -90 || latDeg > 90) return false;
  const lon = normalizeLon(lonDeg);
  const ix = Math.min(LAND_MASK_COLS - 1, Math.max(0, Math.floor(lon + 180)));
  const iy = Math.min(LAND_MASK_ROWS - 1, Math.max(0, Math.floor(90 - latDeg)));
  const i = iy * LAND_MASK_COLS + ix;
  const bytes = decodeMask();
  return ((bytes[i >> 3] >> (i & 7)) & 1) === 1;
}

/**
 * Fixed Moonfall ground-POV observer: exact impact point when it lies on land, otherwise the
 * nearest 1° land cell centre. Never user-selectable.
 */
export function pickMoonfallPovObserver(impactLatDeg: number, impactLonDeg: number): MoonfallPovObserver {
  if (!Number.isFinite(impactLatDeg) || !Number.isFinite(impactLonDeg) ||
      impactLatDeg < -90 || impactLatDeg > 90) {
    throw new RangeError('invalid impact coordinates for Moonfall POV observer');
  }
  const lon = normalizeLon(impactLonDeg);
  if (isLandAt(impactLatDeg, lon)) {
    return { latDeg: impactLatDeg, lonDeg: lon, snapped: false, offsetKm: 0 };
  }
  const { indices, vecs } = getLandCells();
  const q = unitVec(impactLatDeg, lon);
  let best = 0;
  let bestDot = -2;
  for (let k = 0; k < indices.length; k++) {
    const o = k * 3;
    const d = q.x * vecs[o] + q.y * vecs[o + 1] + q.z * vecs[o + 2];
    if (d > bestDot) {
      bestDot = d;
      best = k;
    }
  }
  const idx = indices[best];
  const ix = idx % LAND_MASK_COLS;
  const iy = Math.floor(idx / LAND_MASK_COLS);
  const c = cellCenter(ix, iy);
  const dot = Math.max(-1, Math.min(1, bestDot));
  return {
    latDeg: c.latDeg,
    lonDeg: c.lonDeg,
    snapped: true,
    offsetKm: Math.acos(dot) * R_EARTH_KM,
  };
}

export type MoonfallPovTerrainKind = 'plain' | 'mountain' | 'city';

export interface MoonfallPovTerrain {
  kind: MoonfallPovTerrainKind;
  /** 0 plain, 1 mountain, 2 city — matches the POV shader uniform. */
  code: 0 | 1 | 2;
  seed: number;
}

/**
 * Stylised procedural horizon biome for the fixed observer. Deterministic from the observer's
 * coordinates only (not real land cover/elevation/skyline); never user-selectable.
 */
export function pickMoonfallPovTerrain(latDeg: number, lonDeg: number): MoonfallPovTerrain {
  if (!Number.isFinite(latDeg) || !Number.isFinite(lonDeg) || latDeg < -90 || latDeg > 90) {
    throw new RangeError('invalid observer coordinates for Moonfall POV terrain');
  }
  const lon = normalizeLon(lonDeg);
  const raw = Math.sin(latDeg * 12.9898 + lon * 78.233) * 43758.5453;
  const f = raw - Math.floor(raw);
  const code: 0 | 1 | 2 = f < 1 / 3 ? 0 : f < 2 / 3 ? 1 : 2;
  const kind = (['plain', 'mountain', 'city'] as const)[code];
  return { kind, code, seed: ((Math.floor(f * 1000) % 97) + 24) / 13 };
}

/** Apparent Moon diameter (deg) seen from `distKm` to the Moon's centre; 180° at/inside contact. */
export function moonAngularDiameterDeg(distKm: number): number {
  if (!Number.isFinite(distKm) || distKm <= 0) return Number.NaN;
  if (distKm <= R_MOON_KM) return 180;
  return (2 * Math.asin(R_MOON_KM / distKm)) / DEG;
}

/**
 * Geocentric unit ECI direction for a surface point at apparent sidereal time `gastRad`.
 * Inverse of `impactLatLon` (ECEF rotates by +gast about the +z pole).
 */
export function latLonToEciDir(latDeg: number, lonDeg: number, gastRad: number): Vec3 {
  if (!Number.isFinite(latDeg) || !Number.isFinite(lonDeg) || !Number.isFinite(gastRad) ||
      latDeg < -90 || latDeg > 90) {
    throw new RangeError('invalid geodetic coordinates');
  }
  const lat = latDeg * DEG;
  const lon = lonDeg * DEG;
  const c = Math.cos(lat);
  const xe = c * Math.cos(lon);
  const ye = c * Math.sin(lon);
  const ze = Math.sin(lat);
  const cg = Math.cos(gastRad);
  const sg = Math.sin(gastRad);
  return { x: xe * cg - ye * sg, y: xe * sg + ye * cg, z: ze };
}
