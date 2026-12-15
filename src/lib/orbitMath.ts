import * as satellite from 'satellite.js';

export const DEG = Math.PI / 180;
export const EARTH_RADIUS_KM = 6371;
export const EARTH_EQ_RADIUS_KM = 6378.137;
export const MU_KM3_S2 = 398600.4418;

const SUN_DISTANCE_KM = 149597870.7;

/** ECI kilometres -> scene units (Earth radius = 1). ECI z (north) becomes +Y. */
export function eciToScene(x: number, y: number, z: number): [number, number, number] {
  const s = 1 / EARTH_RADIUS_KM;
  return [x * s, z * s, -y * s];
}

/**
 * Geodetic lat/lon (deg) -> Earth-mesh-local coords on a sphere of `radius` Earth radii.
 * Matches three.js SphereGeometry equirectangular UVs once earthGroup.rotation.y = GMST.
 */
export function latLonToEarthLocal(latDeg: number, lonDeg: number, radius = 1): [number, number, number] {
  const lat = latDeg * DEG;
  const lon = lonDeg * DEG;
  const c = Math.cos(lat);
  return [c * Math.cos(lon) * radius, Math.sin(lat) * radius, -c * Math.sin(lon) * radius];
}

/** Inverse of latLonToEarthLocal (any radius). */
export function earthLocalToLatLon(x: number, y: number, z: number): { lat: number; lon: number } {
  const r = Math.hypot(x, y, z) || 1;
  return {
    lat: Math.asin(Math.max(-1, Math.min(1, y / r))) / DEG,
    lon: Math.atan2(-z, x) / DEG,
  };
}

export function sunEciDirection(rtasc: number, decl: number): [number, number, number] {
  const cd = Math.cos(decl);
  return [cd * Math.cos(rtasc), cd * Math.sin(rtasc), Math.sin(decl)];
}

/** Cylindrical Earth-shadow test (umbra only, penumbra skipped). Sun direction must be unit length. */
export function isEciSunlit(rx: number, ry: number, rz: number, sx: number, sy: number, sz: number): boolean {
  const along = rx * sx + ry * sy + rz * sz;
  if (along >= 0) return true;
  const perp2 = rx * rx + ry * ry + rz * rz - along * along;
  return perp2 >= EARTH_RADIUS_KM * EARTH_RADIUS_KM;
}

/** Sun elevation above the horizon (deg) for a ground observer. `sunDir` is a unit ECI vector. */
export function solarElevationDeg(obs: ObserverGd, sunDir: [number, number, number], gmst: number): number {
  const sunEcf = satellite.eciToEcf(
    { x: sunDir[0] * SUN_DISTANCE_KM, y: sunDir[1] * SUN_DISTANCE_KM, z: sunDir[2] * SUN_DISTANCE_KM },
    gmst,
  );
  return satellite.ecfToLookAngles(obs, sunEcf).elevation / DEG;
}

export function periodMinutes(meanMotionRevPerDay: number): number {
  return 1440 / meanMotionRevPerDay;
}

/** Two-body estimate from mean motion + eccentricity; good enough for a HUD readout. */
export function apogeePerigeeKm(meanMotionRevPerDay: number, ecc: number): { apogeeKm: number; perigeeKm: number } {
  const n = (meanMotionRevPerDay * 2 * Math.PI) / 86400;
  const a = Math.cbrt(MU_KM3_S2 / (n * n));
  return { apogeeKm: a * (1 + ecc) - EARTH_EQ_RADIUS_KM, perigeeKm: a * (1 - ecc) - EARTH_EQ_RADIUS_KM };
}

const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'] as const;

export function compass16(azDeg: number): string {
  const i = Math.round((((azDeg % 360) + 360) % 360) / 22.5) % 16;
  return COMPASS[i];
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m ${String(sec).padStart(2, '0')}s`;
  return `${sec}s`;
}

export interface ObserverGd {
  longitude: number;
  latitude: number;
  height: number;
}

export function observerFromLatLon(latDeg: number, lonDeg: number): ObserverGd {
  return { longitude: lonDeg * DEG, latitude: latDeg * DEG, height: 0 };
}
