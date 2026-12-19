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
  R_EARTH_KM,
  R_MOON_KM,
  ROCHE_LIMIT_KM,
  ROCHE_RIGID_KM,
  TIDE_LOVE_H2,
  TIDE_VISUAL_MAX,
  createMoonfallScenario,
  equilibriumTideM,
  formatMassTnt,
  gastRad,
  impactLatLon,
  moonfallStateAt,
  realMoonState,
  tideResponseM,
  visualTideAmp,
} from '../src/moonfall/sim.ts';
import {
  isLandAt,
  latLonToEciDir,
  moonAngularDiameterDeg,
  pickMoonfallPovObserver,
  pickMoonfallPovTerrain,
} from '../src/moonfall/pov.ts';
import { estimateSatMassKg } from '../src/skyfall/mass.ts';
import {
  brakeToPerigee,
  ecefFromEci,
  gmstRad,
  horizonRadiusKm,
  latLonFromEcef,
  speedAtRadiusKmS,
  timeToPerigeeS,
} from '../src/skyfall/orbit.ts';
import {
  createSkyfallScenario,
  estimateSurvivalFraction,
  skyfallObjectStateAt,
  skyfallStateAt,
} from '../src/skyfall/sim.ts';
import {
  selectHeroes,
  selectSurvivorMarkers,
  SKYFALL_MAX_HEROES,
  SKYFALL_MAX_SURVIVOR_MARKERS,
} from '../src/skyfall/hero.ts';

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

  // Ground-POV observer: fixed land vantage (impact point on land, else nearest 1° land cell) + Moon angular size.
  const landPov = pickMoonfallPovObserver(21.03, 105.85);
  const seaPov = pickMoonfallPovObserver(0, -150);
  const seaPov2 = pickMoonfallPovObserver(0, 210);
  ok(
    landPov.snapped === false && landPov.offsetKm === 0 &&
    Math.abs(landPov.latDeg - 21.03) < 1e-9 && isLandAt(landPov.latDeg, landPov.lonDeg) &&
    isLandAt(35.68, 139.69) && isLandAt(-33.87, 151.21) && isLandAt(40.71, -74) &&
    !isLandAt(0, -150) && !isLandAt(0, -30) && !isLandAt(-60, 0),
    'POV land mask: land point stays exact; known land/water cells classified',
  );
  ok(
    seaPov.snapped === true && seaPov.offsetKm > 0 && Number.isFinite(seaPov.offsetKm) &&
    isLandAt(seaPov.latDeg, seaPov.lonDeg) &&
    seaPov.latDeg >= -90 && seaPov.latDeg <= 90 && seaPov.lonDeg >= -180 && seaPov.lonDeg <= 180 &&
    JSON.stringify(seaPov) === JSON.stringify(seaPov2),
    `POV ocean snap: nearest land cell deterministic and on land (${seaPov.latDeg.toFixed(1)}, ${seaPov.lonDeg.toFixed(1)} · ${Math.round(seaPov.offsetKm)} km)`,
  );
  {
    let threw = false;
    try { pickMoonfallPovObserver(Number.NaN, 0); } catch { threw = true; }
    ok(threw, 'POV observer picker rejects non-finite impact coordinates');
  }
  {
    const povObs = pickMoonfallPovObserver(sc.impactLatDeg, sc.impactLonDeg);
    const onLand = isLandAt(sc.impactLatDeg, sc.impactLonDeg);
    const gast = gastRad(sc.impactMs);
    const odir = latLonToEciDir(povObs.latDeg, povObs.lonDeg, gast);
    const obsPos = { x: odir.x * R_EARTH_KM, y: odir.y * R_EARTH_KM, z: odir.z * R_EARTH_KM };
    const ll = impactLatLon(obsPos, gast);
    const lonDiff = Math.abs((((ll.lonDeg - povObs.lonDeg + 540) % 360) - 180));
    const d0 = Math.hypot(sc.realState.r.x - obsPos.x, sc.realState.r.y - obsPos.y, sc.realState.r.z - obsPos.z);
    const dc = Math.hypot(sc.impactR.x - obsPos.x, sc.impactR.y - obsPos.y, sc.impactR.z - obsPos.z);
    const a0 = moonAngularDiameterDeg(d0);
    const ac = moonAngularDiameterDeg(dc);
    ok(
      (onLand ? !povObs.snapped && povObs.offsetKm === 0 : povObs.snapped && povObs.offsetKm > 0) &&
      isLandAt(povObs.latDeg, povObs.lonDeg) &&
      Math.abs(ll.latDeg - povObs.latDeg) < 1e-6 && lonDiff < 1e-6 &&
      Math.abs(a0 - (2 * Math.asin(R_MOON_KM / d0) * 180) / Math.PI) < 1e-9 &&
      a0 > 0.45 && a0 < 0.6 && dc >= R_MOON_KM - 1e-6 && ac > 20 && ac <= 180 && ac > a0 * 20,
      `POV scenario vantage on land + Moon angular growth (${a0.toFixed(2)}° → ${ac.toFixed(1)}°, ${Math.round(povObs.offsetKm)} km offset)`,
    );
  }
  ok(
    moonAngularDiameterDeg(384400) > 0.5 && moonAngularDiameterDeg(384400) < 0.54 &&
    moonAngularDiameterDeg(200000) < moonAngularDiameterDeg(20000) &&
    moonAngularDiameterDeg(10000) < 180 && moonAngularDiameterDeg(R_MOON_KM) === 180 &&
    Number.isNaN(moonAngularDiameterDeg(Number.NaN)) && Number.isNaN(moonAngularDiameterDeg(-1)),
    'POV Moon angular diameter monotonic in distance with 180° contact cap',
  );
  {
    const terrA = pickMoonfallPovTerrain(24.4738, 13.0456);
    const terrB = pickMoonfallPovTerrain(24.4738, 13.0456);
    const kindByCode = ['plain', 'mountain', 'city'];
    ok(
      JSON.stringify(terrA) === JSON.stringify(terrB) &&
      (terrA.code === 0 || terrA.code === 1 || terrA.code === 2) &&
      terrA.kind === kindByCode[terrA.code] && Number.isFinite(terrA.seed),
      `POV terrain picker deterministic from observer coords (${terrA.kind}, seed ${terrA.seed.toFixed(2)})`,
    );
    const kinds = new Set();
    for (let lat = -75; lat <= 75; lat += 7) {
      for (let lon = -180; lon < 180; lon += 11) kinds.add(pickMoonfallPovTerrain(lat, lon).kind);
    }
    ok(kinds.size === 3, `POV terrain picker reaches all three biomes (${[...kinds].join(', ')})`);
    let threw = false;
    try { pickMoonfallPovTerrain(91, 0); } catch { threw = true; }
    ok(threw, 'POV terrain picker rejects out-of-range latitude');
  }
}

// 12. Skyfall (hypothetical brake-to-80km reentry): synthetic fixture, deterministic scenario math
{
  const t0 = Date.UTC(2026, 11, 18, 12, 0, 0);
  const stateAtAlt = (altKm, incDeg) =>
    rvFromElements({ a: EARTH_RADIUS_KM + altKm, e: 0, i: incDeg * DEG, raan: 0, argp: 0, nu: 0 });
  const sats = [
    { OBJECT_NAME: 'ISS (ZARYA)', NORAD_CAT_ID: 25544 },
    { OBJECT_NAME: 'STARLINK-5000', NORAD_CAT_ID: 50000 },
    { OBJECT_NAME: 'ONEWEB-0006', NORAD_CAT_ID: 60006 },
    { OBJECT_NAME: 'GPS BIIR-2 (PRN 13)', NORAD_CAT_ID: 24876 },
    { OBJECT_NAME: 'GOES 16', NORAD_CAT_ID: 41866 },
    { OBJECT_NAME: 'HST', NORAD_CAT_ID: 20580 },
    { OBJECT_NAME: 'NO STATE SAT', NORAD_CAT_ID: 90000 },
  ];
  const states = [
    stateAtAlt(400, 51.6),   // 0 ISS
    stateAtAlt(550, 53),     // 1 Starlink
    stateAtAlt(1200, 87.9),  // 2 OneWeb
    stateAtAlt(20200, 55),   // 3 GPS (MEO)
    stateAtAlt(35786, 0.05), // 4 GEO
    stateAtAlt(468, 28.5),   // 5 Hubble
    null,                    // 6 invalid
  ];
  const scA = createSkyfallScenario(sats, states, t0);
  const scB = createSkyfallScenario(sats, states, t0);
  const close = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b));
  const finiteVec = (v) => Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
  const byIdx = (sc, i) => sc.objects[i];

  // Determinstic for fixed inputs
  ok(JSON.stringify(scA) === JSON.stringify(scB), 'skyfall scenario deterministic for fixed fixture/epoch');

  // Counts and contiguous indices
  ok(
    scA.objectCount === 7 && scA.validCount === 6 && scA.invalidCount === 1 &&
    scA.objects.length === 7 && scA.objects.every((o, i) => o.index === i) &&
    scA.objects.map((o) => o.valid).join(',') === 'true,true,true,true,true,true,false',
    'skyfall counts and indices (6 valid, 1 invalid, contiguous)',
  );

  // Launch-mass table
  {
    const expected = [420000, 306, 150, 2000, 5000, 11100];
    ok(
      expected.every((m, i) => {
        const o = byIdx(scA, i);
        return estimateSatMassKg(sats[i].OBJECT_NAME) === m && o.massKg === m &&
          o.massKg === estimateSatMassKg(o.name, o.category);
      }),
      'skyfall mass estimates (ISS 420t, Starlink 306, OneWeb 150, GPS 2000, GOES 5000, HST 11100)',
    );
  }

  // Retrograde brake: positive dv and perigee lands at 80 km
  ok(
    scA.objects.slice(0, 6).every((o) => {
      const el = elementsFromRV(o.braked);
      const rpPerigeeAlt = el.a * (1 - el.e) - EARTH_RADIUS_KM;
      return o.valid && Number.isFinite(o.dvKmS) && o.dvKmS > 0 &&
        Number.isFinite(o.perigeeAltKm) && Math.abs(o.perigeeAltKm - 80) < 1e-6 &&
        Math.abs(rpPerigeeAlt - 80) < 1e-6;
    }),
    'skyfall brake dv > 0 and perigee ~80 km for every valid object',
  );

  // Regime classification
  {
    const expected = ['leo', 'leo', 'leo', 'meo', 'geo', 'leo'];
    ok(
      expected.every((r, i) => byIdx(scA, i).regime === r),
      'skyfall regimes: LEO/LEO/LEO/MEO/GEO/LEO',
    );
  }

  // Delta-v ordering and research ranges
  {
    const leoIdx = [0, 1, 2, 5];
    const dv = (i) => byIdx(scA, i).dvKmS;
    const leoOk = leoIdx.every((i) => dv(i) >= 0.09 && dv(i) <= 0.31);
    const meo = dv(3);
    const geo = dv(4);
    ok(
      leoOk && meo >= 1.3 && meo <= 1.6 && geo >= 1.45 && geo <= 1.55 &&
      geo > meo && meo > Math.max(...leoIdx.map(dv)),
      `skyfall dv ranges/order (LEO ${leoIdx.map((i) => dv(i).toFixed(3)).join('/')}, MEO ${meo.toFixed(3)}, GEO ${geo.toFixed(3)})`,
    );
  }

  // Entry speed: finite, LEO ~7.8-8.5, MEO/GEO higher, GEO > MEO > LEO
  {
    const v = (i) => byIdx(scA, i).entrySpeedKmS;
    const leoIdx = [0, 1, 2, 5];
    ok(
      [0, 1, 2, 3, 4, 5].every((i) => Number.isFinite(v(i)) && v(i) > 0) &&
      leoIdx.every((i) => v(i) >= 7.8 && v(i) <= 8.6) &&
      v(3) > 9.5 && v(4) > 9.5 &&
      v(4) > v(3) && v(3) > Math.max(...leoIdx.map(v)),
      `skyfall entry speeds: LEO ~8.0-8.4, MEO ${v(3).toFixed(2)}, GEO ${v(4).toFixed(2)} km/s`,
    );
  }

  // Entry timing: LEO ~40-52 min, MEO ~2.9 h, GEO ~5.2 h; entryMs = t0 + delay
  {
    const o = (i) => byIdx(scA, i);
    const leoIdx = [0, 1, 2, 5];
    ok(
      [0, 1, 2, 3, 4, 5].every((i) =>
        Number.isFinite(o(i).entryDelayS) && o(i).entryDelayS > 0 &&
        Number.isFinite(o(i).entryMs) &&
        Math.abs((o(i).entryMs - t0) - o(i).entryDelayS * 1000) < 1e-3) &&
      leoIdx.every((i) => o(i).entryDelayS >= 2400 && o(i).entryDelayS <= 3100) &&
      o(3).entryDelayS >= 2.5 * 3600 && o(3).entryDelayS <= 3.3 * 3600 &&
      o(4).entryDelayS >= 4.8 * 3600 && o(4).entryDelayS <= 5.6 * 3600,
      `skyfall entry delays: LEO ${leoIdx.map((i) => (o(i).entryDelayS / 60).toFixed(1)).join('/')} min, MEO ${(o(3).entryDelayS / 3600).toFixed(2)} h, GEO ${(o(4).entryDelayS / 3600).toFixed(2)} h`,
    );
  }

  // Per-object state before/after entry boundary
  ok(
    scA.objects.slice(0, 6).every((obj) => {
      const before = skyfallObjectStateAt(obj, obj.entryMs - 1000);
      const after = skyfallObjectStateAt(obj, obj.entryMs + 1);
      return before.status === 'falling' && Number.isFinite(before.altKm) && before.altKm > 80 &&
        finiteVec(before.r) && finiteVec(before.v) &&
        after.status === 'reentered' && after.frac === 1 && finiteVec(after.r);
    }),
    'skyfall state is falling 1 s before entry and reentered 1 s after',
  );

  // Aggregate terminal state: all valid reentered, zero remaining energy
  {
    const tEnd = Math.max(...scA.objects.filter((o) => o.valid).map((o) => o.entryMs)) + 5000;
    const st = skyfallStateAt(scA, tEnd);
    ok(
      st.reentered === scA.validCount && st.active === 0 && st.orbiting === 0 && st.falling === 0 &&
      st.objects.length === scA.validCount &&
      Number.isFinite(st.energyRemainingJ) &&
      st.energyRemainingJ <= 1e-6 * Math.max(1, scA.totalEnergyJ) &&
      Math.abs(st.energyReenteredJ - scA.totalEnergyJ) <= 1e-6 * Math.max(1, scA.totalEnergyJ),
      `skyfall terminal state: reentered=${st.reentered}, remaining=${st.energyRemainingJ} J`,
    );
  }

  // Energy: positive, sums, kt TNT conversion, per-kg bounds (LEO ~30-36, MEO/GEO ~48-62 MJ/kg)
  {
    const validObjs = scA.objects.filter((o) => o.valid);
    const sumJ = validObjs.reduce((a, o) => a + o.energyJ, 0);
    const perKgMJ = (o) => o.energyJ / o.massKg / 1e6;
    const leoIdx = [0, 1, 2, 5];
    ok(
      validObjs.every((o) => Number.isFinite(o.energyJ) && o.energyJ > 0) &&
      Number.isFinite(scA.totalEnergyJ) && scA.totalEnergyJ > 0 &&
      close(scA.totalEnergyJ, sumJ) &&
      close(scA.energyKtTnt, scA.totalEnergyJ / 4.184e12, 1e-9) &&
      leoIdx.every((i) => perKgMJ(byIdx(scA, i)) >= 30 && perKgMJ(byIdx(scA, i)) <= 36) &&
      perKgMJ(byIdx(scA, 3)) >= 48 && perKgMJ(byIdx(scA, 3)) <= 62 &&
      perKgMJ(byIdx(scA, 4)) >= 48 && perKgMJ(byIdx(scA, 4)) <= 62,
      `skyfall energy totals and per-kg bounds (total ${scA.energyKtTnt.toExponential(2)} kt TNT)`,
    );
  }

  // Entry geodetic coordinates (spherical lat/lon) from braked propagation + ECEF conversion
  ok(
    scA.objects.slice(0, 6).every((obj) => {
      const entryState = propagate(obj.braked, obj.entryDelayS, MU_EARTH);
      const ecef = ecefFromEci(entryState.r, obj.entryMs);
      const { latDeg, lonDeg } = latLonFromEcef(ecef);
      return Number.isFinite(latDeg) && Number.isFinite(lonDeg) &&
        Math.abs(latDeg - obj.entryLatDeg) < 1e-6 &&
        Math.abs(lonDeg - obj.entryLonDeg) < 1e-6 &&
        obj.entryLatDeg >= -90 && obj.entryLatDeg <= 90 &&
        obj.entryLonDeg >= -180 && obj.entryLonDeg <= 180;
    }),
    'skyfall entry lat/lon matches independent propagate + ECEF conversion within 1e-6 deg',
  );

  // Survivors: bounds, totals, sorted descending, length <= 12
  {
    const validObjs = scA.objects.filter((o) => o.valid);
    const sumSurv = validObjs.reduce((a, o) => a + o.survivorMassKg, 0);
    const sortedDesc = scA.survivors.every((o, i, arr) =>
      o.valid && o.survivorMassKg > 0 &&
      (i === 0 || arr[i - 1].survivorMassKg >= o.survivorMassKg));
    ok(
      validObjs.every((o) => o.survivorMassKg >= 0 && o.survivorMassKg <= o.massKg) &&
      close(scA.survivorMassKg, sumSurv) &&
      scA.survivors.length <= 12 && scA.survivors.length === validObjs.length &&
      sortedDesc,
      `skyfall survivors bounded, summed and sorted (${scA.survivors.length} entries)`,
    );
  }

  // Survivor fraction: monotonic, bounded, with 0.8-1.2 jitter around estimate
  ok(
    estimateSurvivalFraction(420000) === 0.25 &&
    estimateSurvivalFraction(3) === 0.01 &&
    estimateSurvivalFraction(420000) > estimateSurvivalFraction(306) &&
    estimateSurvivalFraction(306) > estimateSurvivalFraction(3) &&
    scA.objects.filter((o) => o.valid).every((o) => {
      const f = estimateSurvivalFraction(o.massKg);
      const lo = o.massKg * f * 0.8;
      const hi = o.massKg * f * 1.2;
      return f > 0 && f <= 0.4 && o.survivorMassKg >= lo - 1e-9 && o.survivorMassKg <= hi + 1e-9;
    }),
    'skyfall survival fraction monotonic (ISS 0.25 > smallsat 0.01) and jitter in 0.8-1.2x',
  );

  // Seed affects survivors (deterministic jitter) but not energy or entry data
  {
    const sc1 = createSkyfallScenario(sats, states, t0, 1);
    const sc1b = createSkyfallScenario(sats, states, t0, 1);
    const sc2 = createSkyfallScenario(sats, states, t0, 2);
    const entryKey = (sc) => JSON.stringify(sc.objects.filter((o) => o.valid)
      .map((o) => [o.entryMs, o.entryDelayS, o.entryLatDeg, o.entryLonDeg, o.entrySpeedKmS, o.energyJ]));
    const survivors1 = sc1.objects.filter((o) => o.valid).map((o) => o.survivorMassKg);
    const survivors2 = sc2.objects.filter((o) => o.valid).map((o) => o.survivorMassKg);
    ok(
      JSON.stringify(sc1) === JSON.stringify(sc1b) && sc1.seed === 1 && sc2.seed === 2 &&
      entryKey(sc1) === entryKey(sc2) && close(sc1.totalEnergyJ, sc2.totalEnergyJ) &&
      survivors1.some((s, i) => s !== survivors2[i]),
      'skyfall seed changes only survivor jitter, deterministically',
    );
  }

  // Invalid object: safe zeros, estimated mass, excluded from totals
  {
    const inv = byIdx(scA, 6);
    const invState = skyfallObjectStateAt(inv, t0);
    const validObjs = scA.objects.filter((o) => o.valid);
    ok(
      inv.valid === false && inv.regime === 'invalid' && inv.energyJ === 0 &&
      inv.survivorMassKg === 0 && inv.dvKmS === 0 && inv.entryDelayS === 0 &&
      inv.massKg === 500 && inv.massKg === estimateSatMassKg(inv.name, inv.category) &&
      invState.status === 'reentered' && invState.frac === 1 &&
      invState.r.x === 0 && invState.r.y === 0 && invState.r.z === 0 &&
      close(scA.totalMassKg, validObjs.reduce((a, o) => a + o.massKg, 0)) &&
      close(scA.totalEnergyJ, validObjs.reduce((a, o) => a + o.energyJ, 0)) &&
      close(scA.survivorMassKg, validObjs.reduce((a, o) => a + o.survivorMassKg, 0)),
      'skyfall invalid object has zeroed outputs and is excluded from totals',
    );
  }

  // No NaN/Infinity/null anywhere in serialized scenario
  {
    const finiteDeep = (v) =>
      typeof v === 'number' ? Number.isFinite(v) :
      typeof v === 'string' ? !/(NaN|Infinity)/.test(v) :
      typeof v === 'boolean' ? true :
      v && typeof v === 'object' ?
        (Array.isArray(v) ? v.every(finiteDeep) : Object.values(v).every(finiteDeep)) :
        false;
    const json = JSON.stringify(scA);
    ok(finiteDeep(scA) && finiteDeep(JSON.parse(json)) && !json.includes('null'), 'skyfall scenario has no NaN/Infinity/null anywhere');
  }

  // Epoch sweep: shifting t0 by one day shifts entry times, keeps coords finite/valid
  {
    const dayMs = 86400000;
    const shifted = createSkyfallScenario(sats, states, t0 + dayMs);
    ok(
      shifted.validCount === scA.validCount &&
      scA.objects.filter((o) => o.valid).every((o, i) => {
        const o2 = shifted.objects[i];
        const st2 = skyfallObjectStateAt(o2, o2.entryMs + 1);
        return o2.valid && Math.abs((o2.entryMs - o.entryMs) - dayMs) < 1e-3 &&
          o2.entryDelayS === o.entryDelayS && close(o2.energyJ, o.energyJ) &&
          Number.isFinite(o2.entryLatDeg) && Number.isFinite(o2.entryLonDeg) &&
          o2.entryLatDeg >= -90 && o2.entryLatDeg <= 90 &&
          o2.entryLonDeg >= -180 && o2.entryLonDeg <= 180 &&
          st2.status === 'reentered' && finiteVec(st2.r);
      }),
      'skyfall epoch sweep shifts entryMs by exactly 86400000 ms with finite coordinates',
    );
  }

  // Already-low orbit: osculating perigee ~70 km, below the 80 km target.
  // At apogee (alt ~748 km) sim.ts coasts the unchanged orbit to perigee (one ~85 min half-orbit).
  // At perigee (alt ~70 km, below entry radius) entry is immediate; brakeToPerigee reports alreadyLow, not target-at-radius.
  {
    const lowElements = { a: 6780, e: 0.05, i: 51.6 * DEG, raan: 0, argp: 0 };
    const lowSat = { OBJECT_NAME: 'LOW ORBIT SAT', NORAD_CAT_ID: 90001 };
    const lowState = rvFromElements({ ...lowElements, nu: Math.PI });
    const atPerigee = rvFromElements({ ...lowElements, nu: 0 });
    const brake = brakeToPerigee(lowState);
    const brakeAtPerigee = brakeToPerigee(atPerigee);
    const scLow = createSkyfallScenario([lowSat], [lowState], t0);
    const o = scLow.objects[0];
    const stStart = skyfallStateAt(scLow, t0);
    const stEnd = skyfallStateAt(scLow, o.entryMs + 1);
    ok(
      brake.alreadyLow === true && brake.feasible === false &&
      Math.abs(brake.perigeeAltKm - 70) < 1e-6 &&
      o.valid === true && o.regime === 'already-low' && o.dvKmS === 0 &&
      Math.abs(o.perigeeAltKm - 70) < 1e-6 &&
      o.entryDelayS >= 2400 && o.entryDelayS <= 3400 &&
      o.entryMs > t0 &&
      Number.isFinite(o.entrySpeedKmS) && o.entrySpeedKmS > 0 &&
      Number.isFinite(o.energyJ) && o.energyJ > 0 &&
      stStart.orbiting === 1 && stStart.reentered === 0 && stStart.active === 1 &&
      stEnd.reentered === 1 && stEnd.active === 0 &&
      Math.abs(stEnd.energyRemainingJ) <= 1e-6 * Math.max(1, scLow.totalEnergyJ) &&
      JSON.stringify(scLow).indexOf('null') === -1,
      `skyfall already-low at apogee (perigee 70 km, alt 748 km): coast ${o.entryDelayS.toFixed(0)} s to perigee, dv 0, entry ${o.entrySpeedKmS.toFixed(2)} km/s`,
    );

    const scLow2 = createSkyfallScenario([lowSat], [atPerigee], t0);
    const o2 = scLow2.objects[0];
    const st2 = skyfallStateAt(scLow2, t0);
    ok(
      brakeAtPerigee.alreadyLow === true && brakeAtPerigee.feasible === false &&
      brakeAtPerigee.reason === 'already at/below target perigee' &&
      Math.abs(brakeAtPerigee.perigeeAltKm - 70) < 1e-6 &&
      o2.valid === true && o2.regime === 'already-low' && o2.dvKmS === 0 &&
      o2.entryDelayS === 0 && o2.entryMs === t0 &&
      Number.isFinite(o2.entrySpeedKmS) && o2.entrySpeedKmS > 0 &&
      st2.reentered === 1 && st2.active === 0 &&
      JSON.stringify(scLow2).indexOf('null') === -1,
      `skyfall already-low at perigee (alt 70 km): alreadyLow true, immediate entry, dv 0, entry ${o2.entrySpeedKmS.toFixed(2)} km/s`,
    );
  }

  // Standalone helpers: horizon radius, GMST/ECEF, time-to-perigee edge cases
  {
    const h100 = horizonRadiusKm(100);
    const h400 = horizonRadiusKm(400);
    const g = gmstRad(t0);
    const ecef = ecefFromEci({ x: 7000, y: 0, z: 0 }, t0);
    const ll = latLonFromEcef(ecef);
    const zeroVel = { r: { x: 7000, y: 0, z: 0 }, v: { x: 0, y: 0, z: 0 } };
    const hyper = { r: { x: 7000, y: 0, z: 0 }, v: { x: 0, y: 12, z: 0 } };
    ok(
      h100 >= 1100 && h100 <= 1150 && h100 > 0 &&
      horizonRadiusKm(0) === 0 && horizonRadiusKm(-5) === 0 &&
      h400 > h100 &&
      Number.isFinite(g) && g >= 0 && g < 2 * Math.PI &&
      finiteVec(ecef) && Number.isFinite(ll.latDeg) && Number.isFinite(ll.lonDeg) &&
      timeToPerigeeS(zeroVel) === null && timeToPerigeeS(hyper) === null,
      `skyfall helpers: horizon(100km)=${h100.toFixed(1)} km, horizon(400)=${h400.toFixed(0)} km, GMST/ECEF finite, edge cases null`,
    );
  }

  // Hero selection and survivor markers (deterministic, generic labels only)
  {
    const validObjs = scA.objects.filter((o) => o.valid);
    const heroA = selectHeroes(validObjs);
    const heroB = selectHeroes([...validObjs].reverse());
    const sig = (list) => JSON.stringify(list.map((e) => [e.obj.index, e.label, e.role, e.fragments]));
    const allowedLabels = new Set([
      'Large station', 'Space telescope', 'Station module', 'Cargo spacecraft', 'Crew capsule',
      'Large GEO satellite', 'Rocket stage', 'High-orbit satellite', 'MEO satellite',
      'GEO satellite', 'Large satellite',
    ]);
    const allowedRoles = new Set([
      'station', 'telescope', 'cargo', 'capsule', 'geo', 'meo', 'heo', 'rocket-body', 'large',
    ]);

    ok(
      sig(heroA) === sig(selectHeroes(validObjs)) && sig(heroA) === sig(heroB),
      'skyfall heroes deterministic and order-independent',
    );
    ok(
      heroA.length === Math.min(validObjs.length, SKYFALL_MAX_HEROES) &&
      new Set(heroA.map((e) => e.obj.index)).size === heroA.length &&
      heroA.every((e) => e.obj.valid === true && e.obj.index !== 6) &&
      heroA.every((e) => Number.isInteger(e.fragments) && e.fragments >= 3 && e.fragments <= 7) &&
      heroA.every((e) => allowedLabels.has(e.label) && allowedRoles.has(e.role)),
      'skyfall heroes unique, valid-only, count <= min(valid,10), fragments 3..7, generic labels/roles',
    );
    ok(
      heroA[0].obj.index === 0 && heroA[0].label === 'Large station' && heroA[0].role === 'station' &&
      heroA[1].obj.index === 5 && heroA[1].label === 'Space telescope' && heroA[1].role === 'telescope' &&
      heroA[2].obj.index === 4 && heroA[2].label === 'Large GEO satellite' && heroA[2].role === 'geo',
      'skyfall hero priority picks ISS, HST, GOES first in order',
    );
    ok(
      heroA[3].obj.index === 3 && heroA[3].label === 'MEO satellite' && heroA[3].role === 'meo' &&
      heroA[4].obj.index === 1 && heroA[4].label === 'Large satellite' && heroA[4].role === 'large' &&
      heroA[5].obj.index === 2 && heroA[5].label === 'Large satellite' && heroA[5].role === 'large',
      'skyfall hero regime fill (MEO GPS) then heaviest remaining (Starlink, OneWeb)',
    );

    const proto = scA.objects[0];
    const mk = (index, name, massKg, regime, seed) => ({
      ...proto, index, name, massKg, regime, seed, valid: true,
    });
    const built = selectHeroes([
      mk(10, 'CSS (TIANHE)', 22000, 'leo', 7),
      mk(11, 'TZ-1', 13000, 'leo', 8),
      mk(12, 'GOES-U', 5000, 'geo', 12),
      mk(13, 'SL-16 R/B', 9000, 'leo', 6),
      mk(14, 'FENGYUN 3G', 3600, 'meo', 10),
    ]);
    ok(
      selectHeroes([]).length === 0 &&
      selectHeroes(validObjs.slice(0, 2)).length === 2 &&
      built.length === 5 && new Set(built.map((e) => e.obj.index)).size === 5 &&
      built[0].label === 'Station module' && built[0].role === 'station' && built[0].fragments === 5 &&
      built[1].label === 'Large GEO satellite' && built[1].role === 'geo' &&
      built[2].label === 'Rocket stage' && built[2].role === 'rocket-body' && built[2].fragments === 4 &&
      built[3].label === 'MEO satellite' && built[3].role === 'meo' &&
      built[4].label === 'Large satellite' && built[4].role === 'large',
      'skyfall heroes constructed priority/fallback, fragments, empty and short inputs',
    );

    const markers = selectSurvivorMarkers(scA);
    const sortedSurvivors = markers.every((m, i) => i === 0 || markers[i - 1].survivorMassKg >= m.survivorMassKg);
    ok(
      markers.length === Math.min(scA.survivors.length, SKYFALL_MAX_SURVIVOR_MARKERS) &&
      markers.length <= SKYFALL_MAX_SURVIVOR_MARKERS &&
      markers.every((m, i) => m === scA.survivors[i] && m.valid === true && m.survivorMassKg > 0) &&
      sortedSurvivors,
      `skyfall survivor markers sample valid and sorted (${markers.length} of ${scA.survivors.length})`,
    );

    const manySurvivors = Array.from({ length: 15 }, (_, i) => ({
      ...validObjs[i % validObjs.length], index: 200 + i, survivorMassKg: 1000 - i * 10,
    }));
    const capped = selectSurvivorMarkers({ ...scA, survivors: manySurvivors });
    const tenHeroes = selectHeroes(
      Array.from({ length: 14 }, (_, i) => mk(300 + i, `PLAIN SAT ${i}`, 100 + i * 10, 'leo', i)),
    );
    ok(
      capped.length === 10 && capped[0].index === 200 && capped[9].index === 209 &&
      selectSurvivorMarkers({ ...scA, survivors: null }).length === 0 &&
      selectSurvivorMarkers(undefined).length === 0 &&
      tenHeroes.length === SKYFALL_MAX_HEROES &&
      tenHeroes.every((e) => e.role === 'large' && e.label === 'Large satellite') &&
      tenHeroes[0].obj.massKg >= tenHeroes[1].obj.massKg,
      'skyfall marker cap 10/missing -> [], hero cap 10 heaviest fill',
    );
  }

  // D4 extra invariants: seed/epoch extremes, mass ordering, vis-viva, ±1 s entry bracket,
  // monotonic fall, ECEF round-trip, horizon footprint and accounting (GEO included).
  {
    const allFinite = (v) =>
      typeof v === 'number' ? Number.isFinite(v) :
      typeof v === 'string' || typeof v === 'boolean' ? true :
      Array.isArray(v) ? v.every(allFinite) :
      v && typeof v === 'object' ? Object.values(v).every(allFinite) : false;
    const inLatLonRange = (o) =>
      Number.isFinite(o.entryLatDeg) && o.entryLatDeg >= -90 && o.entryLatDeg <= 90 &&
      Number.isFinite(o.entryLonDeg) && o.entryLonDeg >= -180 && o.entryLonDeg <= 180;

    const extremes = [
      createSkyfallScenario(sats, states, t0, 0),
      createSkyfallScenario(sats, states, t0, Number.MAX_SAFE_INTEGER),
      createSkyfallScenario(sats, states, 0),
      createSkyfallScenario(sats, states, Number.MAX_SAFE_INTEGER),
    ];
    ok(
      extremes.every((sc) => sc.validCount === 6 && sc.invalidCount === 1 &&
        allFinite(sc) && sc.objects.filter((o) => o.valid).every(inLatLonRange)),
      'skyfall seed/epoch sweep (0, MAX_SAFE_INTEGER) finite with valid coords',
    );

    const massChain = [
      estimateSatMassKg('CUBESAT-1'),
      estimateSatMassKg('ONEWEB-0006'),
      estimateSatMassKg('STARLINK-5000'),
      estimateSatMassKg('UNKNOWN SAT'),
      estimateSatMassKg('UNKNOWN SAT', 'navigation'),
      estimateSatMassKg('UNKNOWN SAT', 'weather'),
      estimateSatMassKg('UNKNOWN SAT', 'science'),
      estimateSatMassKg('CREW DRAGON'),
      estimateSatMassKg('ISS (ZARYA)'),
    ];
    ok(
      massChain.every((m, i) => Number.isFinite(m) && m > 0 && (i === 0 || m > massChain[i - 1])) &&
      snap.sats.every((s) => {
        const m = estimateSatMassKg(s.OBJECT_NAME, categorize(s.OBJECT_NAME));
        return Number.isFinite(m) && m > 0;
      }),
      `skyfall mass > 0 for full snapshot and grows by class (${massChain.join('/')} kg)`,
    );

    const validObjs = scA.objects.filter((o) => o.valid);
    const visViva = validObjs.every((o) => {
      const r0 = Math.hypot(o.braked.r.x, o.braked.r.y, o.braked.r.z);
      const v0 = Math.hypot(o.braked.v.x, o.braked.v.y, o.braked.v.z);
      const a = elementsFromRV(o.braked).a;
      const vVis = Math.sqrt(MU_EARTH * (2 / r0 - 1 / a));
      const vPerigee = Math.sqrt(MU_EARTH * (2 / (EARTH_RADIUS_KM + 80) - 1 / a));
      return Math.abs(v0 - vVis) < 1e-9 * vVis &&
        Math.abs(speedAtRadiusKmS(o.braked, r0) - vVis) < 1e-9 * vVis &&
        Math.abs(o.entrySpeedKmS - vPerigee) < 1e-6 * vPerigee;
    });
    ok(visViva, 'skyfall braked state satisfies vis-viva at burn radius and 80 km perigee');

    const bracketOk = validObjs.every((o) => {
      const entryR = EARTH_RADIUS_KM + 80;
      const atEntry = propagate(o.braked, o.entryDelayS, MU_EARTH);
      const rEntry = Math.hypot(atEntry.r.x, atEntry.r.y, atEntry.r.z);
      const before = skyfallObjectStateAt(o, o.entryMs - 1000);
      const after = skyfallObjectStateAt(o, o.entryMs + 1000);
      const rEdge = skyfallObjectStateAt(o, o.entryMs - 1);
      return Math.abs(rEntry - entryR) < 0.01 &&
        before.status === 'falling' && before.altKm > 80 &&
        rEdge.status === 'falling' &&
        after.status === 'reentered' &&
        Math.hypot(after.r.x, after.r.y, after.r.z) <= entryR + 1e-6;
    });
    ok(bracketOk, 'skyfall entry bracketed within ±1 s at the 80 km threshold');

    const monotonic = validObjs.every((o) => {
      let prev = Infinity;
      for (const f of [0.05, 0.2, 0.35, 0.5, 0.65, 0.8, 0.95]) {
        const alt = skyfallObjectStateAt(o, t0 + o.entryDelayS * 1000 * f).altKm;
        if (!(alt < prev && alt > 80)) return false;
        prev = alt;
      }
      return true;
    });
    ok(monotonic, 'skyfall altitude decreases monotonically through each fall');

    const ecefRoundTrip = validObjs.every((o) => {
      const atEntry = propagate(o.braked, o.entryDelayS, MU_EARTH);
      const ecef = ecefFromEci(atEntry.r, o.entryMs);
      const theta = gmstRad(o.entryMs);
      const c = Math.cos(theta);
      const s = Math.sin(theta);
      const back = { x: c * ecef.x - s * ecef.y, y: s * ecef.x + c * ecef.y, z: ecef.z };
      const rMag = Math.hypot(atEntry.r.x, atEntry.r.y, atEntry.r.z);
      const ll = latLonFromEcef(ecef);
      return Math.hypot(back.x - atEntry.r.x, back.y - atEntry.r.y, back.z - atEntry.r.z) < 1e-9 * rMag &&
        Math.abs(ll.latDeg) <= 90 && Math.abs(ll.lonDeg) <= 180 &&
        Number.isFinite(ll.latDeg) && Number.isFinite(ll.lonDeg) &&
        Math.abs(ll.latDeg - o.entryLatDeg) < 1e-6 &&
        Math.abs(ll.lonDeg - o.entryLonDeg) < 1e-6;
    });
    ok(ecefRoundTrip, 'skyfall ECEF rotates back to ECI and entry lat/lon round-trips');

    // The horizon footprint is finite and grows with altitude (so it shrinks on descent).
    const altSweep = [35786, 20200, 400, 100, 80];
    const footprints = altSweep.map((a) => horizonRadiusKm(a));
    ok(
      footprints.every((h) => Number.isFinite(h) && h > 0) &&
      footprints.every((h, i) => i === 0 || h < footprints[i - 1]) &&
      horizonRadiusKm(80) > 1000 && horizonRadiusKm(35786) > 8000,
      `skyfall horizon footprint finite and shrinks on descent (${footprints.map((h) => h.toFixed(0)).join(' -> ')} km)`,
    );

    const geo = scA.objects.find((o) => o.name === 'GOES 16');
    const terminal = skyfallStateAt(scA, Math.max(...validObjs.map((o) => o.entryMs)) + 1000);
    ok(
      Boolean(geo) && geo.valid && geo.regime === 'geo' && geo.energyJ > 0 && inLatLonRange(geo) &&
      scA.validCount + scA.invalidCount === scA.objectCount &&
      terminal.reentered + terminal.active === scA.validCount &&
      terminal.falling === 0 && terminal.orbiting === 0 &&
      validObjs.every((o) => o.survivorMassKg >= 0 && o.survivorMassKg <= o.massKg),
      'skyfall accounting: GEO included, valid+invalid=total, reentered+active=valid, survivor mass bounded',
    );
  }
}

console.log(`selfcheck passed: ${checks} assertions, ${snap.sats.length} satellites, snapshot ${snap.generatedAt}`);
