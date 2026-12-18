import * as satellite from 'satellite.js';
import type { SatRecord, WorkerRequest, WorkerResponse, SatInfo, VisibleItem, PassItem, EciState } from './types.ts';
import {
  DEG,
  EARTH_RADIUS_KM,
  eciToScene,
  latLonToEarthLocal,
  periodMinutes,
  apogeePerigeeKm,
  observerFromLatLon,
  sunEciDirection,
  isEciSunlit,
  solarElevationDeg,
} from './lib/orbitMath.ts';

type SatRec = ReturnType<typeof satellite.json2satrec>;
type Ctx = {
  postMessage: (msg: WorkerResponse, transfer?: Transferable[]) => void;
  onmessage: ((ev: MessageEvent<WorkerRequest>) => void) | null;
};
const ctx = self as unknown as Ctx;

const ORBIT_SAMPLES = 240;
const PASS_STEP_MS = 15_000;
const MIN_PASS_ELEVATION = 5;
const MAX_VISIBLE = 30;
const MAX_PASSES = 24;
const MAX_SUN_ELEVATION = -6; // civil twilight: sky dark enough to spot a sunlit satellite

let satrecs: Array<SatRec | null> = [];
let records: SatRecord[] = [];

function propagateSafe(sr: SatRec | null, date: Date) {
  if (!sr) return null;
  const pv = satellite.propagate(sr, date);
  return pv && pv.position ? pv : null;
}

function init(sats: SatRecord[]): number {
  records = sats;
  satrecs = new Array<SatRec | null>(sats.length).fill(null);
  for (let i = 0; i < sats.length; i++) {
    try {
      satrecs[i] = satellite.json2satrec(sats[i] as unknown as Parameters<typeof satellite.json2satrec>[0]);
    } catch {
      satrecs[i] = null;
    }
  }
  return sats.length;
}

function positions(t: number): Float32Array {
  const date = new Date(t);
  const n = satrecs.length;
  const out = new Float32Array(n * 3);
  const S = 1 / EARTH_RADIUS_KM;
  for (let i = 0; i < n; i++) {
    const pv = propagateSafe(satrecs[i], date);
    if (!pv) continue;
    const p = pv.position;
    const o = i * 3;
    const x = p.x * S;
    const y = p.z * S;
    const z = -p.y * S;
    // Drop absurd SGP4 outliers (bad elements); real active orbits stay below GEO (~6.6 Earth radii).
    if (x * x + y * y + z * z > 100) continue;
    out[o] = x;
    out[o + 1] = y;
    out[o + 2] = z;
  }
  return out;
}

function details(index: number, t: number) {
  const rec = records[index];
  const sr = satrecs[index] ?? null;
  const orbit = new Float32Array(ORBIT_SAMPLES * 3);
  const groundTrack = new Float32Array(ORBIT_SAMPLES * 3);
  if (!rec || !sr) {
    const info: SatInfo = {
      index, name: rec?.OBJECT_NAME ?? 'Unknown', norad: rec?.NORAD_CAT_ID ?? 0, intl: rec?.OBJECT_ID ?? '',
      altitudeKm: 0, speedKmS: 0, lat: 0, lon: 0, periodMin: 0, inclinationDeg: 0, eccentricity: 0, apogeeKm: 0, perigeeKm: 0,
    };
    return { info, orbit, groundTrack };
  }

  const period = periodMinutes(rec.MEAN_MOTION);
  const { apogeeKm, perigeeKm } = apogeePerigeeKm(rec.MEAN_MOTION, rec.ECCENTRICITY);
  const date = new Date(t);
  const gmst = satellite.gstime(date);
  const pv = propagateSafe(sr, date);

  let info: SatInfo;
  if (pv) {
    const gd = satellite.eciToGeodetic(pv.position, gmst);
    const v = pv.velocity;
    info = {
      index,
      name: rec.OBJECT_NAME,
      norad: rec.NORAD_CAT_ID,
      intl: rec.OBJECT_ID,
      altitudeKm: gd.height,
      speedKmS: Math.hypot(v.x, v.y, v.z),
      lat: satellite.degreesLat(gd.latitude),
      lon: satellite.degreesLong(gd.longitude),
      periodMin: period,
      inclinationDeg: rec.INCLINATION,
      eccentricity: rec.ECCENTRICITY,
      apogeeKm,
      perigeeKm,
    };
  } else {
    info = {
      index, name: rec.OBJECT_NAME, norad: rec.NORAD_CAT_ID, intl: rec.OBJECT_ID,
      altitudeKm: 0, speedKmS: 0, lat: 0, lon: 0, periodMin: period,
      inclinationDeg: rec.INCLINATION, eccentricity: rec.ECCENTRICITY, apogeeKm, perigeeKm,
    };
  }

  // One full revolution centred on t: real ECI trace + ground track in Earth-local coords.
  const periodMs = period * 60_000;
  let lastOrbit: [number, number, number] = [0, 0, 0];
  let lastGround: [number, number, number] = [0, 0, 0];
  for (let k = 0; k < ORBIT_SAMPLES; k++) {
    const tk = t - periodMs / 2 + (k / (ORBIT_SAMPLES - 1)) * periodMs;
    const d = new Date(tk);
    const p2 = propagateSafe(sr, d);
    if (p2) {
      const p = p2.position;
      lastOrbit = eciToScene(p.x, p.y, p.z);
      const g2 = satellite.eciToGeodetic(p, satellite.gstime(d));
      lastGround = latLonToEarthLocal(satellite.degreesLat(g2.latitude), satellite.degreesLong(g2.longitude), 1.004);
    }
    const o = k * 3;
    orbit[o] = lastOrbit[0];
    orbit[o + 1] = lastOrbit[1];
    orbit[o + 2] = lastOrbit[2];
    groundTrack[o] = lastGround[0];
    groundTrack[o + 1] = lastGround[1];
    groundTrack[o + 2] = lastGround[2];
  }
  return { info, orbit, groundTrack };
}

function visibleNow(t: number, lat: number, lon: number): VisibleItem[] {
  const date = new Date(t);
  const gmst = satellite.gstime(date);
  const obs = observerFromLatLon(lat, lon);
  const items: VisibleItem[] = [];
  for (let i = 0; i < satrecs.length; i++) {
    const pv = propagateSafe(satrecs[i], date);
    if (!pv) continue;
    const ecf = satellite.eciToEcf(pv.position, gmst);
    const la = satellite.ecfToLookAngles(obs, ecf);
    const el = la.elevation / DEG;
    if (el <= 0) continue;
    const az = (((la.azimuth / DEG) % 360) + 360) % 360;
    items.push({ index: i, el, az, rangeKm: la.rangeSat });
  }
  items.sort((a, b) => b.el - a.el);
  return items.slice(0, MAX_VISIBLE);
}

function satState(index: number, t: number): EciState | null {
  const pv = propagateSafe(satrecs[index] ?? null, new Date(t));
  if (!pv) return null;
  return {
    r: { x: pv.position.x, y: pv.position.y, z: pv.position.z },
    v: { x: pv.velocity.x, y: pv.velocity.y, z: pv.velocity.z },
  };
}

function skyfallInit(t: number): { states: Float32Array; valid: Uint8Array } {
  const date = new Date(t);
  const n = satrecs.length;
  const states = new Float32Array(n * 6);
  const valid = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const pv = propagateSafe(satrecs[i], date);
    if (!pv || !pv.position || !pv.velocity) continue;
    const p = pv.position;
    const v = pv.velocity;
    if (!(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)
      && Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z))) continue;
    const r = Math.hypot(p.x, p.y, p.z);
    // HEO/MMS reach >10 Earth radii; reject only implausible radii here.
    if (!(r > EARTH_RADIUS_KM * 0.9 && r < 1_000_000)) continue;
    const o = i * 6;
    states[o] = p.x;
    states[o + 1] = p.y;
    states[o + 2] = p.z;
    states[o + 3] = v.x;
    states[o + 4] = v.y;
    states[o + 5] = v.z;
    valid[i] = 1;
  }
  return { states, valid };
}

interface OpenPass {
  riseT: number;
  riseAz: number;
  peakT: number;
  peakEl: number;
  peakAz: number;
  lastT: number;
  lastEl: number;
  lastAz: number;
  visible: boolean;
}

function computePasses(index: number, lat: number, lon: number, startMs: number, hours: number): PassItem[] {
  const sr = satrecs[index] ?? null;
  if (!sr) return [];
  const obs = observerFromLatLon(lat, lon);
  const endMs = startMs + hours * 3_600_000;
  const passes: PassItem[] = [];
  let above = false;
  let cur: OpenPass | null = null;
  let prevT = startMs;
  let prevEl = -90;

  for (let t = startMs; t <= endMs; t += PASS_STEP_MS) {
    const d = new Date(t);
    const pv = propagateSafe(sr, d);
    let el = -90;
    let az = 0;
    let canSee = false;
    if (pv) {
      const gmst = satellite.gstime(d);
      const ecf = satellite.eciToEcf(pv.position, gmst);
      const la = satellite.ecfToLookAngles(obs, ecf);
      el = la.elevation / DEG;
      az = (((la.azimuth / DEG) % 360) + 360) % 360;
      if (el > 0) {
        const sp = satellite.sunPos(satellite.jday(d));
        const sunDir = sunEciDirection(sp.rtasc, sp.decl);
        canSee =
          isEciSunlit(pv.position.x, pv.position.y, pv.position.z, sunDir[0], sunDir[1], sunDir[2]) &&
          solarElevationDeg(obs, sunDir, gmst) < MAX_SUN_ELEVATION;
      }
    }
    const isAbove = el > 0;

    if (isAbove && !above) {
      const f = prevEl < 0 && el > prevEl ? Math.min(1, Math.max(0, -prevEl / (el - prevEl))) : 0;
      cur = { riseT: prevT + f * (t - prevT), riseAz: az, peakT: t, peakEl: el, peakAz: az, lastT: t, lastEl: el, lastAz: az, visible: canSee };
    } else if (isAbove && cur) {
      if (el > cur.peakEl) {
        cur.peakEl = el;
        cur.peakT = t;
        cur.peakAz = az;
      }
      if (canSee) cur.visible = true;
      cur.lastT = t;
      cur.lastEl = el;
      cur.lastAz = az;
    } else if (!isAbove && above && cur) {
      const denom = cur.lastEl - el;
      const f = denom > 0 ? Math.min(1, Math.max(0, cur.lastEl / denom)) : 0;
      const setT = cur.lastT + f * (t - cur.lastT);
      if (cur.peakEl >= MIN_PASS_ELEVATION) {
        passes.push({
          rise: cur.riseT,
          peak: cur.peakT,
          set: setT,
          maxEl: cur.peakEl,
          riseAz: cur.riseAz,
          peakAz: cur.peakAz,
          setAz: cur.lastAz,
          visible: cur.visible,
        });
        if (passes.length >= MAX_PASSES) break;
      }
      cur = null;
    }
    above = isAbove;
    prevT = t;
    prevEl = el;
  }
  return passes;
}

ctx.onmessage = (ev) => {
  const msg = ev.data;
  switch (msg.type) {
    case 'init': {
      ctx.postMessage({ type: 'ready', count: init(msg.sats) });
      break;
    }
    case 'positions': {
      const out = positions(msg.t);
      ctx.postMessage({ type: 'positions', t: msg.t, seq: msg.seq, positions: out }, [out.buffer]);
      break;
    }
    case 'details': {
      const { info, orbit, groundTrack } = details(msg.index, msg.t);
      ctx.postMessage({ type: 'details', t: msg.t, seq: msg.seq, info, orbit, groundTrack }, [orbit.buffer, groundTrack.buffer]);
      break;
    }
    case 'visibleNow': {
      const items = visibleNow(msg.t, msg.lat, msg.lon);
      ctx.postMessage({ type: 'visibleNow', t: msg.t, seq: msg.seq, items });
      break;
    }
    case 'passes': {
      const list = computePasses(msg.index, msg.lat, msg.lon, msg.t, msg.hours);
      ctx.postMessage({ type: 'passes', t: msg.t, seq: msg.seq, index: msg.index, passes: list });
      break;
    }
    case 'satState': {
      ctx.postMessage({ type: 'satState', t: msg.t, seq: msg.seq, index: msg.index, state: satState(msg.index, msg.t) });
      break;
    }
    case 'skyfallInit': {
      const { states, valid } = skyfallInit(msg.t);
      ctx.postMessage({ type: 'skyfallInit', t: msg.t, seq: msg.seq, states, valid }, [states.buffer, valid.buffer]);
      break;
    }
  }
};
