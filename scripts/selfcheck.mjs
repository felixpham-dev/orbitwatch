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
  isEciSunlit,
  solarElevationDeg,
  earthLocalToLatLon,
} from '../src/lib/orbitMath.ts';
import { categorize, CATS } from '../src/lib/categories.ts';
import { parseShareParams, buildShareQuery } from '../src/lib/shareState.ts';
import {
  MU_EARTH,
  R_EARTH,
  rvFromElements,
  elementsFromRV,
  elementsFromAltitudes,
  propagate,
  j2Rates,
  sampleConic,
  applyBurn,
  offsetAlongOrbit,
  moonStateAt,
  stateToMoonFrame,
  moonStateToEarthFrame,
  propagateSegment,
  MU_MOON,
  MOON_SOI_KM,
  MOON_PERIOD_S,
} from '../src/sandbox/physics.ts';
import { CHALLENGES, evaluateChallenge } from '../src/sandbox/challenges.ts';
import {
  DEFAULT_IMPACT_ANGLE_DEG,
  MU_EM,
  R_CONTACT_KM,
  ROCHE_LIMIT_KM,
  ROCHE_RIGID_KM,
  TIDE_LOVE_H2,
  TIDE_VISUAL_MAX,
  createMoonfallScenario,
  equilibriumTideM,
  formatMassTnt,
  gastRad,
  moonfallStateAt,
  realMoonState,
  tideResponseM,
  visualTideAmp,
} from '../src/moonfall/sim.ts';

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

  for (const [la, lo] of [[0, 0], [21, 105], [-33.9, 151.2], [89, -179]]) {
    const p = latLonToEarthLocal(la, lo, 1);
    const q = earthLocalToLatLon(p[0], p[1], p[2]);
    ok(Math.abs(q.lat - la) < 1e-9, `earthLocalToLatLon lat round-trips (${la})`);
    const dLon = (((q.lon - lo + 540) % 360) - 180);
    ok(Math.abs(dLon) < 1e-9, `earthLocalToLatLon lon round-trips (${lo})`);
  }
}

// 3. Sun direction helper
{
  const june = satellite.sunPos(satellite.jday(new Date('2026-06-21T12:00:00Z')));
  ok(june.decl / DEG > 22 && june.decl / DEG < 25, 'June solstice declination ~+23.4 deg');
  const sd = sunEciDirection(june.rtasc, june.decl);
  ok(Math.abs(Math.hypot(sd[0], sd[1], sd[2]) - 1) < 1e-9, 'sun direction is unit length');
}

// 3b. Earth shadow (sunlit test) and sun elevation for visible-pass detection
{
  ok(isEciSunlit(7000, 0, 0, 1, 0, 0), 'sunward satellite is sunlit');
  ok(!isEciSunlit(-7000, 0, 0, 1, 0, 0), 'satellite behind Earth is in shadow');
  ok(isEciSunlit(-7000, 0, 7000, 1, 0, 0), 'satellite outside shadow cylinder is sunlit');
  ok(isEciSunlit(0, 0, 7000, 1, 0, 0), 'terminator satellite is sunlit');

  const date = new Date('2026-06-21T12:00:00Z');
  const gmst = satellite.gstime(date);
  const sun = satellite.sunPos(satellite.jday(date));
  const sd = sunEciDirection(sun.rtasc, sun.decl);
  const AU = 149597870.7;
  const gd = satellite.eciToGeodetic({ x: sd[0] * AU, y: sd[1] * AU, z: sd[2] * AU }, gmst);
  const sub = observerFromLatLon(satellite.degreesLat(gd.latitude), satellite.degreesLong(gd.longitude));
  const elSub = solarElevationDeg(sub, sd, gmst);
  ok(elSub > 89 && elSub <= 90.0001, `sun near zenith at subsolar point (${elSub.toFixed(2)} deg)`);
  const anti = observerFromLatLon(-satellite.degreesLat(gd.latitude), satellite.degreesLong(gd.longitude) + 180);
  ok(solarElevationDeg(anti, sd, gmst) < -89, 'sun below horizon at antipode');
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

// 7. Share URL state parsing/building
{
  const q = buildShareQuery({ satNorad: 25544, lat: 21.0285, lon: 105.8542, tMs: 1765795200123, speed: 60 });
  const parsed = parseShareParams(`?${q}`);
  ok(parsed.satNorad === 25544, 'share sat round-trips');
  ok(Math.abs(parsed.lat - 21.0285) < 1e-9 && Math.abs(parsed.lon - 105.8542) < 1e-9, 'share lat/lon round-trip');
  ok(parsed.tMs === 1765795200000, 'share t round-trips to whole seconds');
  ok(parsed.speed === 60, 'share speed round-trips');

  const iso = parseShareParams('?t=2026-12-15T12:00:00Z&sat=42');
  ok(iso.tMs === Date.UTC(2026, 11, 15, 12) && iso.satNorad === 42, 'ISO t and sat parse');

  const bad = parseShareParams('?sat=-5&lat=999&lon=abc&t=not-a-date&speed=-1');
  ok(
    bad.satNorad === null && bad.lat === null && bad.lon === null && bad.tMs === null && bad.speed === null,
    'invalid share params ignored',
  );
  ok(parseShareParams('?lat=10').lat === null, 'half lat/lon pair ignored');
  ok(parseShareParams('?t=17000000000000').tMs === null, 'out-of-range t ignored');
  ok(
    buildShareQuery({ satNorad: null, lat: 1.23456, lon: -2.5, tMs: null, speed: null }) === 'lat=1.2346&lon=-2.5',
    'build trims params and rounds lat/lon',
  );
}

// 8. ORBITAL Sandbox physics: elements <-> state, Kepler propagation, J2 rates, conic sampling
{
  const len3 = (p) => Math.hypot(p.x, p.y, p.z);
  const close = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b));
  const energy = (st) => (st.v.x ** 2 + st.v.y ** 2 + st.v.z ** 2) / 2 - MU_EARTH / len3(st.r);
  const angMom = (st) => {
    const { r, v } = st;
    return Math.hypot(r.y * v.z - r.z * v.y, r.z * v.x - r.x * v.z, r.x * v.y - r.y * v.x);
  };
  const vecClose = (st1, st2, tol = 1e-6) =>
    close(st1.r.x, st2.r.x, tol) && close(st1.r.y, st2.r.y, tol) && close(st1.r.z, st2.r.z, tol) &&
    close(st1.v.x, st2.v.x, tol) && close(st1.v.y, st2.v.y, tol) && close(st1.v.z, st2.v.z, tol);

  const cases = [
    { a: 7000, e: 0.001, i: 51.6 * DEG, raan: 40 * DEG, argp: 120 * DEG, nu: 30 * DEG },
    { a: 12000, e: 0.3, i: 98 * DEG, raan: 200 * DEG, argp: 45 * DEG, nu: 300 * DEG },
    { a: 24464, e: 0.72, i: 28.5 * DEG, raan: 10 * DEG, argp: 270 * DEG, nu: 170 * DEG },
    { a: 10000, e: 0.1, i: 135 * DEG, raan: 300 * DEG, argp: 10 * DEG, nu: 250 * DEG },
    { a: 7000, e: 0, i: 0, raan: 0, argp: 0, nu: 123 * DEG },
  ];
  for (const el of cases) {
    const st = rvFromElements(el);
    const back = elementsFromRV(st);
    ok(close(back.e, el.e, 1e-6), `elements round-trip e (i=${(el.i / DEG).toFixed(0)})`);
    ok(close(back.i, el.i, 1e-7), 'elements round-trip inclination');
    ok(close(back.a, el.a, 1e-6), 'elements round-trip semi-major axis');
    ok(vecClose(rvFromElements(back), st, 1e-6), 'elements -> state round-trip');
  }

  const circ = { r: { x: 7000, y: 0, z: 0 }, v: { x: 0, y: Math.sqrt(MU_EARTH / 7000), z: 0 } };
  const period = 2 * Math.PI * Math.sqrt(7000 ** 3 / MU_EARTH);
  const circE0 = energy(circ);
  const circH0 = angMom(circ);
  const circFull = propagate(circ, period);
  ok(vecClose(circFull, circ, 1e-6), 'circular orbit returns after one period');
  const circQ = propagate(circ, period / 4);
  ok(close(energy(circQ), circE0, 1e-9), 'circular energy conserved');
  ok(close(angMom(circQ), circH0, 1e-9), 'circular angular momentum conserved');
  ok(circQ.r.x < 100 && circQ.r.y > 6000, 'quarter period moves 90 degrees along velocity');
  ok(vecClose(propagate(circQ, -period / 4), circ, 1e-6), 'negative dt propagates backwards');

  const ell = { a: 10000, e: 0.3, i: 0.7, raan: 1.1, argp: 2.2, nu: 0.4 };
  const ellState = rvFromElements(ell);
  const ellPeriod = 2 * Math.PI * Math.sqrt(ell.a ** 3 / MU_EARTH);
  const ellT = propagate(ellState, ellPeriod * 0.37);
  ok(close(energy(ellT), energy(ellState), 1e-8), 'elliptic energy conserved');
  ok(close(angMom(ellT), angMom(ellState), 1e-8), 'elliptic angular momentum conserved');
  ok(vecClose(propagate(ellState, ellPeriod), ellState, 1e-6), 'elliptic orbit returns after one period');
  const ellNear = propagate(ellState, 10);
  const dr = { x: ellNear.r.x - ellState.r.x, y: ellNear.r.y - ellState.r.y, z: ellNear.r.z - ellState.r.z };
  ok(dr.x * ellState.v.x + dr.y * ellState.v.y + dr.z * ellState.v.z > 0, 'small dt moves along velocity');

  const hyper = { r: { x: 7000, y: 0, z: 0 }, v: { x: 0, y: 12, z: 0 } };
  const hyper1 = propagate(hyper, 3600);
  ok(energy(hyper1) > 0 && close(energy(hyper1), energy(hyper), 1e-8), 'hyperbolic energy conserved');
  ok(len3(hyper1.r) > 20000 && Number.isFinite(hyper1.r.x), 'hyperbolic orbit recedes');
  const hyper2 = propagate(hyper1, 3600);
  const hyperDirect = propagate(hyper, 7200);
  ok(vecClose(hyper2, hyperDirect, 1e-5), 'hyperbolic propagation composes');
  const hyperEl = elementsFromRV(hyper);
  ok(hyperEl.e > 1 && hyperEl.a < 0, 'hyperbolic elements have e > 1 and a < 0');

  const parabol = { r: { x: 7000, y: 0, z: 0 }, v: { x: 0, y: Math.sqrt((2 * MU_EARTH) / 7000), z: 0 } };
  const parabT = propagate(parabol, 900);
  ok(Number.isFinite(parabT.r.y) && len3(parabT.r) > 7000, 'parabolic propagation stays finite and recedes');

  const altCirc = elementsFromAltitudes(400, 400, 51.6 * DEG, 0, 0, 0);
  ok(close(altCirc.a, R_EARTH + 400, 1e-12) && altCirc.e === 0, 'elementsFromAltitudes circular');
  const altEll = elementsFromAltitudes(400, 35786, 28.5 * DEG, 1, 2, 3);
  const rp = altEll.a * (1 - altEll.e) - R_EARTH;
  const ra = altEll.a * (1 + altEll.e) - R_EARTH;
  ok(close(rp, 400, 1e-9) && close(ra, 35786, 1e-9), 'elementsFromAltitudes perigee/apogee');
  ok(elementsFromAltitudes(500, 300, 0, 0, 0, 0).e === 0, 'apogee below perigee clamps to circular');

  const sso = j2Rates(7078, 0, 98 * DEG);
  const ssoDegDay = (sso.raanDot * 86400) / DEG;
  ok(ssoDegDay > 0.8 && ssoDegDay < 1.15, `SSO J2 RAAN drift ~+0.99 deg/day (${ssoDegDay.toFixed(3)})`);
  ok(j2Rates(6771, 0, 51.6 * DEG).raanDot < 0, 'prograde J2 RAAN drifts west');
  ok(j2Rates(7000, 0, 0).argpDot > 0 && j2Rates(7000, 0, 90 * DEG).argpDot < 0, 'J2 argp drift flips across critical inclination');
  const crit = Math.acos(Math.sqrt(0.2));
  ok(Math.abs(j2Rates(7000, 0, crit).argpDot) < 1e-12, 'J2 argp rate vanishes at 63.4 deg');
  ok(j2Rates(7000, 0, 51.6 * DEG).meanAnomalyDot > 0, 'J2 mean motion positive');

  const conicPts = sampleConic(ellState, 240);
  ok(conicPts.length === 720, 'conic sample length');
  let minR = Infinity;
  let maxR = -Infinity;
  for (let k = 0; k < 240; k++) {
    const rr = Math.hypot(conicPts[k * 3], conicPts[k * 3 + 1], conicPts[k * 3 + 2]);
    if (rr < minR) minR = rr;
    if (rr > maxR) maxR = rr;
  }
  ok(close(minR, 7000, 0.01), `conic sample reaches perigee (${minR.toFixed(1)})`);
  ok(close(maxR, 13000, 0.01), `conic sample reaches apogee (${maxR.toFixed(1)})`);
  ok(
    Math.abs(conicPts[0] - conicPts[717]) < 0.05 && Math.abs(conicPts[1] - conicPts[718]) < 0.05,
    'elliptic conic sample closes',
  );
  const circPts = sampleConic(circ, 120);
  let circMin = Infinity;
  let circMax = 0;
  for (let k = 0; k < 120; k++) {
    const rr = Math.hypot(circPts[k * 3], circPts[k * 3 + 1], circPts[k * 3 + 2]);
    circMin = Math.min(circMin, rr);
    circMax = Math.max(circMax, rr);
  }
  ok(close(circMin, 7000, 1e-4) && close(circMax, 7000, 1e-4), 'circular conic sample stays on circle');
}

// 9. Sandbox manoeuvre burns, catch-up offset, challenge rules
{
  const close = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b));
  const len = (p) => Math.hypot(p.x, p.y, p.z);
  const vecClose = (st1, st2, tol = 1e-6) =>
    close(st1.r.x, st2.r.x, tol) && close(st1.r.y, st2.r.y, tol) && close(st1.r.z, st2.r.z, tol) &&
    close(st1.v.x, st2.v.x, tol) && close(st1.v.y, st2.v.y, tol) && close(st1.v.z, st2.v.z, tol);
  const energy = (st) => (st.v.x ** 2 + st.v.y ** 2 + st.v.z ** 2) / 2 - MU_EARTH / len(st.r);
  const hMag = (st) => {
    const { r, v } = st;
    return Math.hypot(r.y * v.z - r.z * v.y, r.z * v.x - r.x * v.z, r.x * v.y - r.y * v.x);
  };

  const circ = rvFromElements(elementsFromAltitudes(400, 400, 51.6 * DEG, 0, 0, 0));
  const v0 = len(circ.v);
  ok(vecClose(applyBurn(circ, { progradeMps: 0, normalMps: 0 }), circ, 1e-12), 'zero burn leaves state unchanged');

  const pro = applyBurn(circ, { progradeMps: 100, normalMps: 0 });
  ok(close(len(pro.v), v0 + 0.1, 1e-6), 'prograde burn adds 100 m/s along velocity');
  ok(energy(pro) > energy(circ), 'prograde burn raises orbital energy');
  const proEl = elementsFromRV(pro);
  ok(proEl.e > 0.005 && close(proEl.a * (1 - proEl.e) - R_EARTH, 400, 0.01), 'prograde burn at circular point sets perigee there');
  ok(proEl.a * (1 + proEl.e) - R_EARTH > 500, 'prograde burn raises apogee');

  const nor = applyBurn(circ, { progradeMps: 0, normalMps: 500 });
  ok(close(len(nor.v), Math.hypot(v0, 0.5), 1e-6), 'normal burn adds orthogonal 500 m/s');
  ok(close(hMag(nor), hMag(circ) * (Math.hypot(v0, 0.5) / v0), 1e-6), 'normal burn tilts orbital plane');
  ok(elementsFromRV(nor).e > 0, 'normal burn yields valid elements');

  const rad = applyBurn(circ, { progradeMps: 0, normalMps: 0, radialMps: 100 });
  ok(close(len(rad.v), Math.hypot(v0, 0.1), 1e-6), 'radial burn adds orthogonal 100 m/s');
  ok(close(hMag(rad), hMag(circ), 1e-9), 'radial burn leaves angular momentum unchanged');
  ok(elementsFromRV(rad).e > 1e-4, 'radial burn induces eccentricity');

  const behind = offsetAlongOrbit(circ, 100);
  ok(close(len(behind.r), len(circ.r), 1e-9), 'offsetAlongOrbit keeps radius');
  ok(close(len(behind.v), v0, 1e-9), 'offsetAlongOrbit keeps speed');
  const hHat = { x: 0, y: 0, z: 1 }; // circular 51.6° orbit is not equatorial; compute real unit h instead
  {
    const { r, v } = circ;
    const h = { x: r.y * v.z - r.z * v.y, y: r.z * v.x - r.x * v.z, z: r.x * v.y - r.y * v.x };
    const hm = len(h);
    hHat.x = h.x / hm;
    hHat.y = h.y / hm;
    hHat.z = h.z / hm;
  }
  const cr = {
    x: behind.r.y * circ.r.z - behind.r.z * circ.r.y,
    y: behind.r.z * circ.r.x - behind.r.x * circ.r.z,
    z: behind.r.x * circ.r.y - behind.r.y * circ.r.x,
  };
  ok((cr.x * hHat.x + cr.y * hHat.y + cr.z * hHat.z) > 0, 'offsetAlongOrbit places state behind along velocity');
  const cosAng = (behind.r.x * circ.r.x + behind.r.y * circ.r.y + behind.r.z * circ.r.z) / (len(behind.r) * len(circ.r));
  ok(close(Math.acos(cosAng), 100 / len(circ.r), 0.01), 'offsetAlongOrbit angle matches arc length');
  const beEl = elementsFromRV(behind);
  const ciEl = elementsFromRV(circ);
  ok(close(beEl.a, ciEl.a, 1e-6) && close(beEl.i, ciEl.i, 1e-7), 'offsetAlongOrbit preserves orbit shape and plane');

  const alt = (hp, ha, incDeg = 51.6) => elementsFromAltitudes(hp, ha, incDeg * DEG, 0, 0, 0);
  ok(!evaluateChallenge('orbit-101', alt(150, 350), null), 'orbit-101 rejects start orbit');
  ok(evaluateChallenge('orbit-101', alt(300, 500), null), 'orbit-101 accepts circularized orbit');
  ok(!evaluateChallenge('orbit-101', alt(400, 700), null), 'orbit-101 rejects apogee above 600 km');
  ok(!evaluateChallenge('polar', alt(400, 400, 51.6), null), 'polar rejects default inclination');
  ok(evaluateChallenge('polar', alt(400, 400, 88.5), null), 'polar accepts inclination 88.5 deg');
  ok(!evaluateChallenge('polar', alt(400, 400, 87.9), null), 'polar rejects inclination 87.9 deg');
  const geoEl = { a: 42164, e: 0.01, i: 1 * DEG, raan: 0, argp: 0, nu: 0 };
  ok(evaluateChallenge('geo', geoEl, null), 'geo accepts near-GEO orbit');
  ok(!evaluateChallenge('geo', { ...geoEl, e: 0.03 }, null), 'geo rejects eccentricity above 0.02');
  ok(!evaluateChallenge('geo', { ...geoEl, i: 3 * DEG }, null), 'geo rejects inclination above 2 deg');
  ok(!evaluateChallenge('geo', { ...geoEl, a: 41500 }, null), 'geo rejects wrong semi-major axis');
  ok(!evaluateChallenge('deorbit', alt(400, 400), null), 'deorbit rejects 400 km circular');
  ok(evaluateChallenge('deorbit', alt(50, 400), null), 'deorbit accepts perigee 50 km');
  ok(!evaluateChallenge('deorbit', alt(100, 400), null), 'deorbit rejects perigee 100 km');
  ok(evaluateChallenge('catch-iss', geoEl, { distKm: 10, relSpeedKmS: 0.05 }), 'catch-iss accepts close slow approach');
  ok(!evaluateChallenge('catch-iss', geoEl, { distKm: 60, relSpeedKmS: 0.05 }), 'catch-iss rejects 60 km range');
  ok(!evaluateChallenge('catch-iss', geoEl, { distKm: 10, relSpeedKmS: 0.2 }), 'catch-iss rejects 0.2 km/s relative speed');
  ok(!evaluateChallenge('catch-iss', geoEl, null), 'catch-iss needs target data');
  ok(CHALLENGES.length === 6 && new Set(CHALLENGES.map((c) => c.id)).size === 6, 'six unique challenges defined');
  ok(!evaluateChallenge('moon', geoEl, null, 'earth'), 'moon rejects Earth-frame craft');
  ok(evaluateChallenge('moon', geoEl, null, 'moon'), 'moon accepts Moon-frame craft');
}

// 10. Moon ephemeris, frame transforms, patched-conic SOI handoff
{
  const close = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b));
  const len = (p) => Math.hypot(p.x, p.y, p.z);
  const vecClose = (st1, st2, tol = 1e-6) =>
    close(st1.r.x, st2.r.x, tol) && close(st1.r.y, st2.r.y, tol) && close(st1.r.z, st2.r.z, tol) &&
    close(st1.v.x, st2.v.x, tol) && close(st1.v.y, st2.v.y, tol) && close(st1.v.z, st2.v.z, tol);
  const t0 = Date.UTC(2026, 11, 15, 12, 0, 0);
  const m0 = moonStateAt(t0);
  const dm = len(m0.r);
  ok(dm > 356000 && dm < 406000, `Moon distance in range (${dm.toFixed(0)} km)`);
  const vm = len(m0.v);
  ok(vm > 0.9 && vm < 1.1, `Moon orbital speed plausible (${vm.toFixed(3)} km/s)`);
  const mOrbit = moonStateAt(t0 + MOON_PERIOD_S * 1000);
  ok(vecClose(mOrbit, m0, 1e-4), 'Moon ephemeris repeats after one sidereal period');

  const circ = rvFromElements(elementsFromAltitudes(400, 400, 51.6 * DEG, 0, 0, 0));
  const moonRel = stateToMoonFrame(circ, m0);
  ok(vecClose(moonStateToEarthFrame(moonRel, m0), circ, 1e-12), 'Earth <-> Moon frame transform round-trips');

  const leo = propagateSegment(circ, 'earth', t0, t0 + 3_600_000);
  ok(leo.event === null, 'LEO segment has no SOI event');
  ok(vecClose(leo.state, propagate(circ, 3600, MU_EARTH), 1e-7), 'segment propagation matches plain propagation');

  const mr = m0.r;
  const mrLen = len(mr);
  const dir = { x: mr.x / mrLen, y: mr.y / mrLen, z: mr.z / mrLen };
  const approach = {
    r: { x: mr.x + dir.x * 90000, y: mr.y + dir.y * 90000, z: mr.z + dir.z * 90000 },
    v: { x: m0.v.x - dir.x * 0.6, y: m0.v.y - dir.y * 0.6, z: m0.v.z - dir.z * 0.6 },
  };
  const entered = propagateSegment(approach, 'earth', t0, t0 + 3 * 86400 * 1000);
  ok(entered.event !== null && entered.event.type === 'enter-moon' && entered.event.primary === 'moon', 'approach enters Moon SOI');
  if (entered.event) {
    ok(Math.abs(len(entered.event.state.r) - MOON_SOI_KM) < 5, 'handoff state sits on the SOI boundary');
    ok(entered.event.tMs > t0 && entered.event.tMs < t0 + 3 * 86400 * 1000, 'SOI entry time inside interval');
    const earthAtEv = propagate(approach, (entered.event.tMs - t0) / 1000, MU_EARTH);
    const moonAtEv = moonStateAt(entered.event.tMs);
    const backEarth = moonStateToEarthFrame(entered.event.state, moonAtEv);
    ok(vecClose(backEarth, earthAtEv, 2e-3), 'SOI handoff is continuous in Earth frame');
  }

  const escaping = { r: { x: 0, y: 30000, z: 0 }, v: { x: 0, y: 2.5, z: 0 } };
  const exited = propagateSegment(escaping, 'moon', t0, t0 + 12 * 3_600_000);
  ok(exited.event !== null && exited.event.type === 'exit-moon' && exited.event.primary === 'earth', 'lunar escape exits Moon SOI');
  if (exited.event) {
    const moonAtExit = moonStateAt(exited.event.tMs);
    const dist = Math.hypot(
      exited.event.state.r.x - moonAtExit.r.x,
      exited.event.state.r.y - moonAtExit.r.y,
      exited.event.state.r.z - moonAtExit.r.z,
    );
    ok(Math.abs(dist - MOON_SOI_KM) < 5, 'exit handoff sits on the SOI boundary');
  }
  ok(MU_MOON > 4000 && MU_MOON < 5000, 'Moon gravitational parameter set');
}

// 11. Moonfall hypothetical scenario (real ephemeris + canonical-angle transfer + Love-number tide)
{
  const t0 = Date.UTC(2026, 11, 15, 12, 0, 0);
  const real = realMoonState(t0);
  const len = (p) => Math.hypot(p.x, p.y, p.z);
  const realDist = len(real.r);
  const realSpeed = len(real.v);
  ok(realDist > 356000 && realDist < 407000, `real Moon distance in range (${realDist.toFixed(0)} km)`);
  ok(realSpeed > 0.9 && realSpeed < 1.1, `real Moon speed in range (${realSpeed.toFixed(3)} km/s)`);

  const sc = createMoonfallScenario(t0);
  ok(sc.targetImpactAngleDeg === DEFAULT_IMPACT_ANGLE_DEG, 'default target is canonical giant-impact angle');
  ok(sc.impactEtaMs > 4.5 * 86400000 && sc.impactEtaMs < 6 * 86400000, `impact in ~5 days (${(sc.impactEtaMs / 86400000).toFixed(2)} d)`);
  ok(sc.impactSpeedKmS > 9.7 && sc.impactSpeedKmS < 10.05, `impact speed near 9.9 km/s (${sc.impactSpeedKmS.toFixed(2)})`);
  ok(sc.brakeDvKmS > 0.78 && sc.brakeDvKmS < 0.95, `canonical-angle brake ~0.84 km/s (${sc.brakeDvKmS.toFixed(3)})`);
  ok(Math.abs(sc.impactAngleDeg - DEFAULT_IMPACT_ANGLE_DEG) < 1.5, `contact incidence ~45° (${sc.impactAngleDeg.toFixed(1)}°)`);
  ok(Math.abs(sc.flightPathAngleDeg + sc.impactAngleDeg - 90) < 1e-6, 'flight-path and incidence angles are complementary');
  ok(sc.impactAngleDeg > 35 && sc.impactAngleDeg < 55, 'contact is not grazing');
  ok(sc.impactTangentKmS > 2 && sc.impactRadialKmS > 2, 'both tangential and radial contact velocity components present');
  ok(sc.groundSpeedKmS > 9.3 && sc.groundSpeedKmS < 10.4, `ground-relative impact speed plausible (${sc.groundSpeedKmS.toFixed(2)} km/s)`);
  ok(sc.targetPerigeeKm > 1000 && sc.targetPerigeeKm < R_CONTACT_KM - 1000, `perigee well inside Earth (${sc.targetPerigeeKm.toFixed(0)} km)`);
  ok(Math.abs(len(sc.impactR) - R_CONTACT_KM) < 0.5, 'impact state lies at Earth-Moon contact radius');
  ok(sc.impactLatDeg >= -29 && sc.impactLatDeg <= 29, `impact latitude within lunar inclination range (${sc.impactLatDeg.toFixed(1)})`);
  ok(sc.impactLonDeg >= -180 && sc.impactLonDeg <= 180, 'impact longitude valid');
  const rvDot = sc.brakedState.r.x * sc.brakedState.v.x + sc.brakedState.r.y * sc.brakedState.v.y + sc.brakedState.r.z * sc.brakedState.v.z;
  ok(Math.abs(rvDot) < 1e-6 * realDist, 'braked state starts at apoapsis (radial velocity zero)');
  ok(sc.realState.r.x === real.r.x && sc.realState.r.z === real.r.z, 'scenario starts from the real lunar state');
  ok(Number.isFinite(gastRad(t0)) && gastRad(t0) >= 0 && gastRad(t0) < 2 * Math.PI, 'GAST in radians [0, 2π)');

  // Vis-viva and angular momentum invariants of the braked transfer ellipse.
  const b = sc.brakedState;
  const r0 = len(b.r);
  const v0sq = b.v.x * b.v.x + b.v.y * b.v.y + b.v.z * b.v.z;
  const aVis = 1 / (2 / r0 - v0sq / MU_EM);
  const aTarget = (r0 + sc.targetPerigeeKm) / 2;
  ok(Math.abs(aVis - aTarget) / aTarget < 1e-6, 'braked state satisfies vis-viva for the target ellipse');
  const h0 = { x: b.r.y * b.v.z - b.r.z * b.v.y, y: b.r.z * b.v.x - b.r.x * b.v.z, z: b.r.x * b.v.y - b.r.y * b.v.x };
  const midS = moonfallStateAt(sc, t0 + sc.impactEtaMs / 2, true);
  const midR = midS.r;
  // Recover v at midpoint from finite difference of the fall state (rel speed approximations).
  const sm = moonfallStateAt(sc, t0 + sc.impactEtaMs / 2 - 1000, true);
  const sp = moonfallStateAt(sc, t0 + sc.impactEtaMs / 2 + 1000, true);
  const vm = {
    x: (sp.r.x - sm.r.x) / 2,
    y: (sp.r.y - sm.r.y) / 2,
    z: (sp.r.z - sm.r.z) / 2,
  };
  const hMid = { x: midR.y * vm.z - midR.z * vm.y, y: midR.z * vm.x - midR.x * vm.z, z: midR.x * vm.y - midR.y * vm.x };
  ok(Math.abs(len(hMid) - len(h0)) / len(h0) < 2e-3, 'specific angular momentum approximately conserved along fall');

  // Monotonic fall and exact contact bracketing.
  const fracs = [0.1, 0.3, 0.5, 0.7, 0.9];
  let prevDist = Infinity;
  for (const f of fracs) {
    const s = moonfallStateAt(sc, t0 + sc.impactEtaMs * f, true);
    ok(s.distKm < prevDist && s.distKm > R_CONTACT_KM, `fall distance strictly decreases (${(f * 100).toFixed(0)}%)`);
    prevDist = s.distKm;
  }
  const beforeHit = moonfallStateAt(sc, sc.impactMs - 500, true);
  const atHit = moonfallStateAt(sc, sc.impactMs + 500, true);
  ok(beforeHit.distKm > R_CONTACT_KM && atHit.distKm <= R_CONTACT_KM + 1e-6, 'contact bracketed within ±0.5 s of impact time');
  ok(atHit.atImpact && Math.abs(atHit.distKm - R_CONTACT_KM) < 0.5, 'post-impact state clamps to contact');
  ok(Math.abs(sc.impactEtaMs - (sc.impactMs - sc.t0Ms)) < 1e-6, 'impact ETA matches impact epoch');
  ok(moonfallStateAt(sc, t0 - 1e9, true).distKm === sc.realDistanceKm, 'time before start clamps to real distance');

  // Tide: H, Love-number response h2*H, and illustrative visual amplitude (x10, capped).
  ok(Math.abs(tideResponseM(384400) - equilibriumTideM(384400) * TIDE_LOVE_H2) < 1e-12, 'tide response scales H by h2');
  ok(equilibriumTideM(384400) > 0.34 && equilibriumTideM(384400) < 0.38, 'equilibrium lunar tide ~0.36 m at mean distance');
  ok(tideResponseM(384400) > 0.2 && tideResponseM(384400) < 0.24, `solid-Earth h2 tide ~0.22 m now (${tideResponseM(384400).toFixed(3)} m)`);
  ok(equilibriumTideM(10000) > 15000, 'tide reaches kilometre scale near approach');
  ok(visualTideAmp(sc.realDistanceKm) < 0.001, 'visual tide bulge negligible at real lunar distance');
  ok(visualTideAmp(R_CONTACT_KM) > 0.02 && visualTideAmp(R_CONTACT_KM) <= TIDE_VISUAL_MAX, `visual tide is x10 h2*H capped (${visualTideAmp(R_CONTACT_KM).toFixed(3)} R)`);
  ok(visualTideAmp(15000) > visualTideAmp(50000) && visualTideAmp(50000) > visualTideAmp(150000), 'visual tide bulge grows monotonically closer in');
  const midTide = moonfallStateAt(sc, t0 + sc.impactEtaMs * 0.9, true);
  ok(midTide.tideResponseM > tideResponseM(sc.realDistanceKm) * 2, 'tide response grows strongly late in fall');
  ok(ROCHE_LIMIT_KM > R_CONTACT_KM && ROCHE_LIMIT_KM < 25000, 'Roche limit sits between contact and 25,000 km');
  ok(ROCHE_RIGID_KM > R_CONTACT_KM && ROCHE_RIGID_KM < ROCHE_LIMIT_KM, 'rigid-body Roche limit is much closer than the fluid limit');
  ok(ROCHE_LIMIT_KM / ROCHE_RIGID_KM > 1.85 && ROCHE_LIMIT_KM / ROCHE_RIGID_KM < 2.0, 'fluid/rigid Roche ratio ~1.94');
  const nearRoche = moonfallStateAt(sc, t0 + sc.impactEtaMs * 0.5, true);
  ok(nearRoche.roche === (nearRoche.distKm <= ROCHE_LIMIT_KM), 'Roche flag matches distance threshold');

  // Grazing option remains available for comparison.
  const grazing = createMoonfallScenario(t0, { impactAngleDeg: 85 });
  ok(grazing.impactAngleDeg > 80 && grazing.impactAngleDeg < 89.5, `grazing preset yields ~85° incidence (${grazing.impactAngleDeg.toFixed(1)}°)`);
  ok(grazing.targetPerigeeKm > sc.targetPerigeeKm, 'grazing target perigee is closer to contact than canonical');
  ok(grazing.brakeDvKmS < sc.brakeDvKmS, 'grazing brake is smaller than canonical');

  // Determinism and ephemeris sweep within the lunar inclination envelope.
  const scAgain = createMoonfallScenario(t0);
  ok(JSON.stringify(scAgain) === JSON.stringify(sc), 'scenario is deterministic for a fixed epoch');
  ok(createMoonfallScenario(t0 + 3600000).impactMs !== sc.impactMs, 'different epoch changes scenario');
  for (let m = 0; m < 12; m += 2) {
    const e = createMoonfallScenario(t0 + m * 30.44 * 86400000);
    const rr = Math.abs(e.impactLatDeg) <= 28.7;
    const finite = [e.impactMs, e.impactSpeedKmS, e.brakeDvKmS, e.targetPerigeeKm, e.impactAngleDeg, e.groundSpeedKmS, e.impactLatDeg, e.impactLonDeg].every(Number.isFinite);
    ok(e.realDistanceKm > 350000 && e.realDistanceKm < 410000 && e.realSpeedKmS > 0.85 && e.realSpeedKmS < 1.15, `epoch sweep month ${m}: distance/speed in range`);
    ok(rr && finite && e.impactAngleDeg > 40 && e.impactAngleDeg < 50 && e.impactSpeedKmS > 9.6 && e.impactSpeedKmS < 10.1, `epoch sweep month ${m}: finite canonical impact & lat band`);
  }
  const mt = formatMassTnt(sc.impactSpeedKmS);
  ok(mt > 1e12 && mt < 1e16, `impact energy is catastrophic scale (${mt.toExponential(1)} Mt TNT)`);
}

console.log(`selfcheck passed: ${checks} assertions, ${snap.sats.length} satellites, snapshot ${snap.generatedAt}`);
