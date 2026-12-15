// Assert-based sanity checks for the orbit math, catalog and time/observer conventions.
// Run: npm run check   (needs public/data/satellites.json — run `npm run fetch:sats` if missing)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as satellite from 'satellite.js';
import {
  EARTH_RADIUS_KM,
  DEG,
  eciToScene,
  latLonToEarthLocal,
  sunEciDirection,
  compass16,
  formatDuration,
  apogeePerigeeKm,
  periodMinutes,
  observerFromLatLon,
} from '../src/lib/orbitMath.ts';
import { categorize, CATS } from '../src/lib/categories.ts';

let checks = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  checks++;
};

// 1. ECI -> scene axis convention (north +z ECI -> +Y; length preserving)
{
  const s = eciToScene(0, 0, EARTH_RADIUS_KM);
  ok(Math.abs(s[0]) < 1e-9 && Math.abs(s[1] - 1) < 1e-9 && Math.abs(s[2]) < 1e-9, 'ECI north maps to +Y');
  const e = eciToScene(EARTH_RADIUS_KM, 0, 0);
  ok(Math.abs(e[0] - 1) < 1e-9, 'ECI x maps to +X');
  const y = eciToScene(0, EARTH_RADIUS_KM, 0);
  ok(Math.abs(y[2] + 1) < 1e-9, 'ECI y maps to -Z');
}

// 2. Lat/lon mapping + Earth rotation (rotation.y = GMST) matches satellite.js geodetic convention
{
  const a = latLonToEarthLocal(0, 0, 1);
  ok(Math.abs(a[0] - 1) < 1e-9 && Math.abs(a[1]) < 1e-9 && Math.abs(a[2]) < 1e-9, 'lat/lon (0,0) -> +X');
  const b = latLonToEarthLocal(90, 0, 1);
  ok(Math.abs(b[1] - 1) < 1e-9, 'north pole -> +Y');
  const c = latLonToEarthLocal(0, 90, 1);
  ok(Math.abs(c[2] + 1) < 1e-9, 'lon 90E -> -Z');

  const lat = 21;
  const lon = 105;
  const theta = 0.7;
  const p = latLonToEarthLocal(lat, lon, 1);
  // three.js rotation.y = theta maps (x, z) -> (x cos + z sin, -x sin + z cos)
  const rx = p[0] * Math.cos(theta) + p[2] * Math.sin(theta);
  const rz = -p[0] * Math.sin(theta) + p[2] * Math.cos(theta);
  // scene -> ECI inverse of eciToScene: (sx, sy, sz) = (ex, ez, -ey) / R
  const eci = { x: rx * EARTH_RADIUS_KM, y: -rz * EARTH_RADIUS_KM, z: p[1] * EARTH_RADIUS_KM };
  const gd = satellite.eciToGeodetic(eci, theta);
  // The globe is a sphere, so geocentric lat differs from WGS84 geodetic lat by ~0.13° at 21°N — fine visually.
  ok(Math.abs(satellite.degreesLat(gd.latitude) - lat) < 0.25, 'rotated Earth point lat consistent within sphere approximation');
  ok(Math.abs(satellite.degreesLong(gd.longitude) - lon) < 1e-6, 'rotated Earth point lon round-trips');
}

// 3. Sun direction helper
{
  const june = satellite.sunPos(satellite.jday(new Date('2026-06-21T12:00:00Z')));
  ok(june.decl / DEG > 22 && june.decl / DEG < 25, 'June solstice declination ~+23.4 deg');
  const sd = sunEciDirection(june.rtasc, june.decl);
  ok(Math.abs(Math.hypot(sd[0], sd[1], sd[2]) - 1) < 1e-9, 'sun direction is unit length');
}

// 4. Formatting helpers
{
  ok(compass16(0) === 'N' && compass16(90) === 'E' && compass16(180) === 'S' && compass16(270) === 'W', 'compass16 cardinal points');
  ok(compass16(-45) === 'NW', 'compass16 wraps negative azimuth');
  ok(formatDuration(90_000) === '1m 30s', 'formatDuration minutes');
  ok(formatDuration(3_723_000) === '1h 02m', 'formatDuration hours');
}

// 5. Categorization
{
  ok(categorize('STARLINK-3210') === 'starlink', 'starlink');
  ok(categorize('ONEWEB-0101') === 'oneweb', 'oneweb');
  ok(categorize('ISS (ZARYA)') === 'stations', 'stations');
  ok(categorize('NAVSTAR 80 (USA 266)') === 'navigation', 'navigation');
  ok(categorize('NOAA 20 (JPSS-1)') === 'weather', 'weather');
  ok(categorize('HUBBLE SPACE TELESCOPE') === 'science', 'science');
  ok(categorize('INTELSAT 39') === 'other', 'other');
}

// 6. Catalog + SGP4 propagation + look angles (uses the committed snapshot)
const snap = JSON.parse(readFileSync(new URL('../public/data/satellites.json', import.meta.url), 'utf8'));
ok(snap.sats.length > 5_000, `catalog has satellites (${snap.sats.length})`);
{
  const seenCats = new Set(snap.sats.map((s) => categorize(s.OBJECT_NAME)));
  ok([...seenCats].every((c) => CATS.includes(c)), 'all categories valid');
  const iss = snap.sats.find((s) => /^ISS \(ZARYA\)/.test(s.OBJECT_NAME));
  ok(Boolean(iss), 'ISS (ZARYA) present in snapshot');
  const rec = satellite.json2satrec(iss);
  const date = new Date(snap.generatedAt);
  const pv = satellite.propagate(rec, date);
  ok(Boolean(pv && pv.position), 'ISS propagates');
  const gmst = satellite.gstime(date);
  const gd = satellite.eciToGeodetic(pv.position, gmst);
  ok(gd.height > 300 && gd.height < 500, `ISS altitude plausible (${gd.height.toFixed(1)} km)`);
  const speed = Math.hypot(pv.velocity.x, pv.velocity.y, pv.velocity.z);
  ok(speed > 7.3 && speed < 7.9, `ISS speed plausible (${speed.toFixed(2)} km/s)`);
  const { apogeeKm, perigeeKm } = apogeePerigeeKm(iss.MEAN_MOTION, iss.ECCENTRICITY);
  ok(apogeeKm > perigeeKm && perigeeKm > 250 && apogeeKm < 500, `ISS apogee/perigee plausible (${perigeeKm.toFixed(0)}-${apogeeKm.toFixed(0)})`);
  const period = periodMinutes(iss.MEAN_MOTION);
  ok(period > 90 && period < 95, `ISS period plausible (${period.toFixed(1)} min)`);

  // Observer straight under the ISS sees it at the zenith.
  const obs = observerFromLatLon(satellite.degreesLat(gd.latitude), satellite.degreesLong(gd.longitude));
  const ecf = satellite.eciToEcf(pv.position, gmst);
  const la = satellite.ecfToLookAngles(obs, ecf);
  ok(la.elevation / DEG > 85, `zenith elevation when directly under the satellite (${(la.elevation / DEG).toFixed(1)} deg)`);

  // And the antipode sees it well below the horizon.
  const anti = observerFromLatLon(-satellite.degreesLat(gd.latitude), satellite.degreesLong(gd.longitude) - 180);
  const la2 = satellite.ecfToLookAngles(anti, ecf);
  ok(la2.elevation / DEG < -60, `antipodal elevation below horizon (${(la2.elevation / DEG).toFixed(1)} deg)`);

  // ISS completes ~15-16 revolutions/day, so some horizon crossing exists in 24 h.
  ok(iss.MEAN_MOTION > 15 && iss.MEAN_MOTION < 16.5, 'ISS mean motion plausible');
}

console.log(`selfcheck passed: ${checks} assertions, ${snap.sats.length} satellites, snapshot ${snap.generatedAt}`);
