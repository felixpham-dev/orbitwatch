import './styles.css';
import { Color } from 'three';
import * as satellite from 'satellite.js';
import { OrbitwatchScene } from './scene.ts';
import { CATS, CAT_META, categorize } from './lib/categories.ts';
import { DEG, compass16, eciToScene, formatDuration, sunEciDirection } from './lib/orbitMath.ts';
import { buildShareQuery, parseShareParams } from './lib/shareState.ts';
import {
  MU_EARTH,
  R_EARTH,
  elementsFromAltitudes,
  elementsFromRV,
  propagate,
  rvFromElements,
  sampleConic,
  type Elements,
  type State,
} from './sandbox/physics.ts';
import type { Cat, PassItem, SatInfo, SatRecord, Snapshot, VisibleItem, WorkerRequest, WorkerResponse } from './types.ts';

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] as string);

const SPEEDS = [
  { v: 1, label: '1×' },
  { v: 10, label: '10×' },
  { v: 60, label: '1 min/s' },
  { v: 600, label: '10 min/s' },
  { v: 3600, label: '1 h/s' },
  { v: 86400, label: '1 d/s' },
];
const DEFAULT_OBS = { lat: 21.0285, lon: 105.8542 };
const OBS_KEY = 'orbitwatch.obs.v1';
const ISS_MATCH = /^ISS \(ZARYA\)/;

interface AppState {
  sats: SatRecord[];
  namesLower: string[];
  cats: Cat[];
  counts: Record<Cat, number>;
  alpha: Float32Array;
  total: number;
  selected: number;
  simTime: number;
  playing: boolean;
  speed: number;
  filter: Cat | 'all';
  query: string;
  observer: { lat: number; lon: number };
  ready: boolean;
}

const state: AppState = {
  sats: [],
  namesLower: [],
  cats: [],
  counts: {} as Record<Cat, number>,
  alpha: new Float32Array(0),
  total: 0,
  selected: -1,
  simTime: Date.now(),
  playing: true,
  speed: 10,
  filter: 'all',
  query: '',
  observer: { ...DEFAULT_OBS },
  ready: false,
};

// --- DOM ---
const canvas = $<HTMLCanvasElement>('scene');
const loadingEl = $('loading');
const loadingFill = $('loading-fill');
const loadingText = $('loading-text');
const modeLiveBtn = $<HTMLButtonElement>('mode-live');
const modeSandboxBtn = $<HTMLButtonElement>('mode-sandbox');
const brandSub = $('brand-sub');
const sbLeft = $('sb-left');
const sbPanel = $('sb-panel');
const sbSite = $<HTMLSelectElement>('sb-site');
const sbLaunchBtn = $<HTMLButtonElement>('sb-launch');
const sbStats = $('sb-stats');
const sbSliders = {
  hp: $<HTMLInputElement>('sb-hp'),
  ha: $<HTMLInputElement>('sb-ha'),
  inc: $<HTMLInputElement>('sb-inc'),
  raan: $<HTMLInputElement>('sb-raan'),
  argp: $<HTMLInputElement>('sb-argp'),
  nu: $<HTMLInputElement>('sb-nu'),
} as const;
const sbOutputs = {
  hp: $<HTMLOutputElement>('sb-hp-out'),
  ha: $<HTMLOutputElement>('sb-ha-out'),
  inc: $<HTMLOutputElement>('sb-inc-out'),
  raan: $<HTMLOutputElement>('sb-raan-out'),
  argp: $<HTMLOutputElement>('sb-argp-out'),
  nu: $<HTMLOutputElement>('sb-nu-out'),
} as const;
const searchWrap = $('search-wrap');
const searchInput = $<HTMLInputElement>('search');
const searchResults = $('search-results');
const chipsEl = $('chips');
const btnPickObs = $<HTMLButtonElement>('btn-pick-obs');
const btnLocate = $<HTMLButtonElement>('btn-locate');
const obsLat = $<HTMLInputElement>('obs-lat');
const obsLon = $<HTMLInputElement>('obs-lon');
const obsStatus = $('obs-status');
const overList = $('over-list');
const btnPlay = $<HTMLButtonElement>('btn-play');
const timeUtc = $('time-utc');
const timeLocal = $('time-local');
const speedsEl = $('speeds');
const btnNow = $<HTMLButtonElement>('btn-now');
const btnShare = $<HTMLButtonElement>('btn-share');
const detailsEmpty = $('details-empty');
const detailsEl = $('details');
const selName = $('sel-name');
const selTags = $('sel-tags');
const selStats = $('sel-stats');
const passesEl = $('passes');
const passesNote = $('passes-note');
const btnClose = $<HTMLButtonElement>('btn-close');
const tooltip = $('tooltip');
const satLabel = $('sat-label');
const satLabelDot = satLabel.querySelector('i') as HTMLElement;
const satLabelText = satLabel.querySelector('span') as HTMLSpanElement;

// --- Runtime handles ---
let scene!: OrbitwatchScene;
let worker!: Worker;

let posSeq = 0;
let detailsSeq = 0;
let visibleSeq = 0;
let passesSeq = 0;
let detailsAtSim = -Infinity;
let passesAtSim = -Infinity;
let lastPosReq = 0;
let lastDetailsReq = 0;
let lastPassesReq = 0;
let lastVisibleReq = 0;
let positionsDirty = true;
let visibleDirty = true;
let firstPositions = false;
let texturesDone = false;
let loadingDone = false;
let sharedSatNorad: number | null = null;
let pickingObs = false;
let urlSyncActive = false;
let urlSyncTimer = 0;
let shareFeedbackTimer = 0;

// --- Sandbox runtime ---
type ViewMode = 'live' | 'sandbox';
type SliderKey = keyof typeof sbSliders;

const SB_SITES = [
  { name: 'Kennedy Space Center', lat: 28.5, lon: -80.6 },
  { name: 'Baikonur Cosmodrome', lat: 45.92, lon: 63.56 },
  { name: 'Guiana Space Centre', lat: 5.24, lon: -52.77 },
  { name: 'Vandenberg SFB', lat: 34.74, lon: -120.6 },
];
const SB_ORBIT_SAMPLES = 240;
const SB_DEFAULT_ALT = 400;

let mode: ViewMode = 'live';
let liveSelectionBeforeSandbox = -1;
let sbSiteIndex = 0;
let sbEditor = { hp: SB_DEFAULT_ALT, ha: SB_DEFAULT_ALT, inc: 51.6, raan: 0, argp: 0, nu: 0 };
let sbState0: State | null = null;
let sbEpochMs = 0;
let sbCraft: State | null = null;

function setLoading(text: string, frac: number): void {
  loadingText.textContent = text;
  loadingFill.style.width = `${Math.round(Math.max(0, Math.min(1, frac)) * 100)}%`;
}

function finishLoading(): void {
  if (loadingDone) return;
  loadingDone = true;
  loadingEl.classList.add('done');
  window.setTimeout(() => loadingEl.remove(), 900);
}

function maybeFinishLoading(): void {
  if (firstPositions && texturesDone) finishLoading();
}

// --- Formatting ---
const pad2 = (n: number): string => String(n).padStart(2, '0');

function fmtUTC(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())} UTC`;
}
const localFmt = new Intl.DateTimeFormat(undefined, {
  weekday: 'short',
  year: 'numeric',
  month: 'short',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

function fmtLatLon(lat: number, lon: number): string {
  const a = `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? 'N' : 'S'}`;
  const b = `${Math.abs(lon).toFixed(2)}°${lon >= 0 ? 'E' : 'W'}`;
  return `${a} ${b}`;
}

function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function fmtPassTime(ms: number, simMs: number): string {
  const d = new Date(ms);
  const diff = Math.round((startOfLocalDay(ms) - startOfLocalDay(simMs)) / 86_400_000);
  const prefix = diff === 0 ? '' : diff === 1 ? 'Tomorrow ' : `+${diff}d `;
  return `${prefix}${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// --- Visibility / search ---
function recomputeVisibility(): void {
  const q = state.query.trim().toLowerCase();
  const { alpha, cats, namesLower, total, filter, selected } = state;
  for (let i = 0; i < total; i++) {
    let v = filter === 'all' || cats[i] === filter;
    if (v && q && !namesLower[i].includes(q)) v = false;
    alpha[i] = v || i === selected ? 1 : 0;
  }
  scene.setAlphas(alpha);
}

function buildChips(): void {
  const defs: Array<{ key: Cat | 'all'; label: string; color: string; count: number }> = [
    { key: 'all', label: 'All', color: '#e9effc', count: state.total },
    ...CATS.map((c) => ({ key: c, label: CAT_META[c].label, color: CAT_META[c].color, count: state.counts[c] ?? 0 })),
  ];
  chipsEl.innerHTML = defs
    .map(
      (d) =>
        `<button class="chip${state.filter === d.key ? ' active' : ''}" type="button" data-cat="${d.key}"><i style="background:${d.color}"></i><span>${esc(d.label)}</span><em>${d.count.toLocaleString()}</em></button>`,
    )
    .join('');
}

function renderSearchResults(): void {
  const q = state.query.trim().toLowerCase();
  if (!q) {
    searchResults.hidden = true;
    searchResults.innerHTML = '';
    return;
  }
  const starts: number[] = [];
  const has: number[] = [];
  for (let i = 0; i < state.total; i++) {
    const n = state.namesLower[i];
    if (n.startsWith(q)) {
      if (starts.length < 8) starts.push(i);
    } else if (n.includes(q) && has.length < 8) {
      has.push(i);
    }
  }
  const results = [...starts, ...has].slice(0, 8);
  if (!results.length) {
    searchResults.innerHTML = '<div class="empty small">No matches</div>';
    searchResults.hidden = false;
    return;
  }
  searchResults.innerHTML = results
    .map((i) => {
      const cat = state.cats[i];
      return `<button class="row" type="button" role="option" data-i="${i}"><span class="row-name">${esc(state.sats[i].OBJECT_NAME)}</span><span class="row-metrics"><i class="cat-dot" style="background:${CAT_META[cat].color}"></i>${esc(CAT_META[cat].label)}</span></button>`;
    })
    .join('');
  searchResults.hidden = false;
}

function pickSearchResult(index: number): void {
  searchResults.hidden = true;
  searchInput.value = '';
  state.query = '';
  selectSatellite(index);
}

// --- Worker I/O ---
function requestPositions(force = false): void {
  if (!state.ready) return;
  if (!force && !state.playing && !positionsDirty) return;
  const now = performance.now();
  if (!force && now - lastPosReq < 85) return;
  lastPosReq = now;
  positionsDirty = false;
  posSeq++;
  worker.postMessage({ type: 'positions', t: state.simTime, seq: posSeq } satisfies WorkerRequest);
}

function requestDetails(): void {
  if (!state.ready || state.selected < 0) return;
  lastDetailsReq = performance.now();
  detailsSeq++;
  worker.postMessage({ type: 'details', index: state.selected, t: state.simTime, seq: detailsSeq } satisfies WorkerRequest);
}

function requestPasses(): void {
  if (!state.ready || state.selected < 0) return;
  lastPassesReq = performance.now();
  passesSeq++;
  passesNote.textContent = 'computing…';
  worker.postMessage({
    type: 'passes',
    index: state.selected,
    t: state.simTime,
    lat: state.observer.lat,
    lon: state.observer.lon,
    hours: 24,
    seq: passesSeq,
  } satisfies WorkerRequest);
}

function requestVisibleNow(): void {
  if (!state.ready) return;
  lastVisibleReq = performance.now();
  visibleDirty = false;
  visibleSeq++;
  worker.postMessage({
    type: 'visibleNow',
    t: state.simTime,
    lat: state.observer.lat,
    lon: state.observer.lon,
    seq: visibleSeq,
  } satisfies WorkerRequest);
}

function onWorkerMessage(msg: WorkerResponse): void {
  switch (msg.type) {
    case 'ready': {
      state.ready = true;
      setLoading(`Propagating ${state.total.toLocaleString()} orbits…`, 0.72);
      requestPositions(true);
      requestVisibleNow();
      urlSyncActive = true;
      const fromUrl = sharedSatNorad !== null ? state.sats.findIndex((s) => s.NORAD_CAT_ID === sharedSatNorad) : -1;
      const target = fromUrl >= 0 ? fromUrl : state.sats.findIndex((s) => ISS_MATCH.test(s.OBJECT_NAME));
      sharedSatNorad = null;
      if (target >= 0) selectSatellite(target);
      break;
    }
    case 'positions': {
      if (msg.seq !== posSeq) return;
      scene.updatePositions(msg.positions);
      if (!firstPositions) {
        firstPositions = true;
        maybeFinishLoading();
      }
      break;
    }
    case 'details': {
      if (msg.seq !== detailsSeq) return;
      detailsAtSim = msg.t;
      renderDetails(msg.info);
      scene.setGroundDot(msg.info.lat, msg.info.lon);
      scene.updateSelectionGeometry(msg.orbit, msg.groundTrack);
      break;
    }
    case 'visibleNow': {
      if (msg.seq !== visibleSeq) return;
      renderOverhead(msg.items);
      break;
    }
    case 'passes': {
      if (msg.seq !== passesSeq) return;
      passesAtSim = msg.t;
      renderPasses(msg.passes);
      break;
    }
  }
}

// --- Renderers ---
function renderDetails(info: SatInfo): void {
  const cat = state.cats[state.selected];
  const rows: Array<[string, string]> = [
    ['Altitude', `${info.altitudeKm.toFixed(0)} km`],
    ['Speed', `${info.speedKmS.toFixed(2)} km/s`],
    ['Sub-point', fmtLatLon(info.lat, info.lon)],
    ['Period', `${info.periodMin.toFixed(1)} min`],
    ['Inclination', `${info.inclinationDeg.toFixed(2)}°`],
    ['Eccentricity', info.eccentricity.toFixed(4)],
    ['Apogee', `${info.apogeeKm.toFixed(0)} km`],
    ['Perigee', `${info.perigeeKm.toFixed(0)} km`],
    ['Designator', info.intl || '—'],
    ['Category', CAT_META[cat]?.label ?? 'Other'],
  ];
  selStats.innerHTML = rows
    .map(([k, v]) => `<div class="stat"><span class="stat-label">${esc(k)}</span><span class="stat-value">${esc(v)}</span></div>`)
    .join('');
}

function renderPasses(passes: PassItem[]): void {
  passesNote.textContent = 'next 24 h · ≥ 5°';
  if (!passes.length) {
    passesEl.innerHTML = '<div class="empty">No passes above 5° in the next 24 hours from your location.</div>';
    return;
  }
  passesEl.innerHTML = passes
    .slice(0, 8)
    .map(
      (p) => `
      <div class="pass${p.visible ? ' visible' : ''}">
        <div class="pass-main"><b>${esc(fmtPassTime(p.rise, state.simTime))}</b><span class="arrow">→</span><b>${esc(fmtPassTime(p.set, state.simTime))}</b><em>${p.maxEl.toFixed(0)}°</em></div>
        <div class="pass-sub"><span>${esc(compass16(p.riseAz))} → ${esc(compass16(p.peakAz))} → ${esc(compass16(p.setAz))} · ${formatDuration(p.set - p.rise)}</span>${p.visible ? '<span class="pass-vis" title="Sunlit while your sky is dark">Visible</span>' : ''}</div>
      </div>`,
    )
    .join('');
}

function renderOverhead(items: VisibleItem[]): void {
  obsStatus.textContent = `${fmtLatLon(state.observer.lat, state.observer.lon)} · ${items.length ? `${items.length} above horizon` : 'sky quiet'}`;
  if (!items.length) {
    overList.innerHTML = '<div class="empty">Nothing catalogued above your horizon right now. Advance time or move the pin.</div>';
    return;
  }
  overList.innerHTML = items
    .slice(0, 16)
    .map(
      (it) =>
        `<button class="row" type="button" data-i="${it.index}"><span class="row-name">${esc(state.sats[it.index].OBJECT_NAME)}</span><span class="row-metrics"><b>${it.el.toFixed(0)}°</b> ${compass16(it.az)} · ${it.rangeKm.toFixed(0)} km</span></button>`,
    )
    .join('');
}

// --- Actions ---
function selectSatellite(index: number | null): void {
  if (index !== null && index >= 0 && mode === 'sandbox') return;
  if (index === null || index < 0) {
    state.selected = -1;
    scene.setSelection(-1, 'other');
    detailsEl.hidden = true;
    detailsEmpty.hidden = false;
    document.body.classList.remove('has-selection');
    detailsAtSim = -Infinity;
    passesAtSim = -Infinity;
    scheduleUrlSync();
    return;
  }
  state.selected = index;
  const cat = state.cats[index];
  const rec = state.sats[index];
  scene.setSelection(index, cat);
  scene.setGroundDot(null, null);
  detailsEmpty.hidden = true;
  detailsEl.hidden = false;
  document.body.classList.add('has-selection');
  selName.textContent = rec.OBJECT_NAME;
  selTags.innerHTML = `<span class="tag"><i style="background:${CAT_META[cat].color}"></i>${esc(CAT_META[cat].label)}</span><span class="tag mono">NORAD ${rec.NORAD_CAT_ID}</span>`;
  selStats.innerHTML = '<div class="stat wide"><span class="stat-label">Telemetry</span><span class="stat-value">Acquiring…</span></div>';
  passesEl.innerHTML = '<div class="empty">Computing passes…</div>';
  satLabelText.textContent = rec.OBJECT_NAME;
  satLabelDot.style.background = CAT_META[cat].color;
  recomputeVisibility();
  requestDetails();
  requestPasses();
  scheduleUrlSync();
}

function jumpTo(ms: number): void {
  state.simTime = ms;
  positionsDirty = true;
  visibleDirty = true;
  detailsAtSim = -Infinity;
  passesAtSim = -Infinity;
  if (state.ready) {
    requestPositions(true);
    requestVisibleNow();
    if (state.selected >= 0) {
      requestDetails();
      requestPasses();
    }
  }
  scheduleUrlSync();
}

function setObserver(lat: number, lon: number, fromInput = false): void {
  state.observer = { lat, lon };
  if (!fromInput) {
    obsLat.value = lat.toFixed(3);
    obsLon.value = lon.toFixed(3);
  }
  try {
    localStorage.setItem(OBS_KEY, JSON.stringify(state.observer));
  } catch {
    /* storage may be unavailable */
  }
  scene.setObserver(lat, lon);
  visibleDirty = true;
  if (state.ready) {
    requestVisibleNow();
    if (state.selected >= 0) requestPasses();
  }
  scheduleUrlSync();
}

function applyObserverInputs(): void {
  const lat = Number(obsLat.value);
  const lon = Number(obsLon.value);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    obsStatus.textContent = 'Latitude −90…90, longitude −180…180';
    return;
  }
  setObserver(lat, lon, true);
}

// --- Shareable URL & globe observer picking ---
function buildCurrentShareUrl(includeTime: boolean): string {
  const q = buildShareQuery({
    satNorad: state.selected >= 0 ? (state.sats[state.selected]?.NORAD_CAT_ID ?? null) : null,
    lat: state.observer.lat,
    lon: state.observer.lon,
    tMs: includeTime ? state.simTime : null,
    speed: state.speed,
  });
  const url = new URL(window.location.href);
  url.search = q ? `?${q}` : '';
  return url.toString();
}

function syncUrl(): void {
  if (!urlSyncActive || mode !== 'live') return;
  const url = buildCurrentShareUrl(!state.playing);
  if (url !== window.location.href) window.history.replaceState(null, '', url);
}

function scheduleUrlSync(): void {
  if (!urlSyncActive || mode !== 'live') return;
  window.clearTimeout(urlSyncTimer);
  urlSyncTimer = window.setTimeout(syncUrl, 250);
}

async function shareCurrentView(): Promise<void> {
  const url = buildCurrentShareUrl(true);
  let copied = false;
  try {
    await navigator.clipboard.writeText(url);
    copied = true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = url;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
      document.body.appendChild(ta);
      ta.select();
      copied = document.execCommand('copy');
      ta.remove();
    } catch {
      copied = false;
    }
  }
  btnShare.textContent = copied ? 'Copied' : 'Copy failed';
  window.clearTimeout(shareFeedbackTimer);
  shareFeedbackTimer = window.setTimeout(() => {
    btnShare.textContent = 'Share';
  }, 1600);
}

function setPickingObs(on: boolean): void {
  pickingObs = on;
  btnPickObs.classList.toggle('active', on);
  btnPickObs.setAttribute('aria-pressed', String(on));
  document.body.classList.toggle('picking-obs', on);
  if (!on) tooltip.hidden = true;
}

// --- ORBITAL Sandbox (v1 physics preview) ---
const clampNum = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

function buildSandboxUi(): void {
  sbSite.innerHTML = SB_SITES.map(
    (s, i) => `<option value="${i}">${esc(s.name)} · ${Math.abs(s.lat).toFixed(1)}°${s.lat >= 0 ? 'N' : 'S'}</option>`,
  ).join('');
  sbSite.value = String(sbSiteIndex);
  renderSbSliders();
}

function renderSbSliders(): void {
  const e = sbEditor;
  sbSliders.hp.value = String(e.hp);
  sbSliders.ha.value = String(e.ha);
  sbSliders.inc.value = String(e.inc);
  sbSliders.raan.value = String(e.raan);
  sbSliders.argp.value = String(e.argp);
  sbSliders.nu.value = String(e.nu);
  sbOutputs.hp.textContent = `${Math.round(e.hp).toLocaleString()} km`;
  sbOutputs.ha.textContent = `${Math.round(e.ha).toLocaleString()} km`;
  sbOutputs.inc.textContent = `${e.inc.toFixed(1)}°`;
  sbOutputs.raan.textContent = `${Math.round(e.raan)}°`;
  sbOutputs.argp.textContent = `${Math.round(e.argp)}°`;
  sbOutputs.nu.textContent = `${Math.round(e.nu)}°`;
}

function sbToSceneArray(eci: Float32Array): Float32Array {
  const out = new Float32Array(eci.length);
  for (let k = 0; k < eci.length; k += 3) {
    const [x, y, z] = eciToScene(eci[k], eci[k + 1], eci[k + 2]);
    out[k] = x;
    out[k + 1] = y;
    out[k + 2] = z;
  }
  return out;
}

function sbPlaceCraft(st: State): void {
  const p = eciToScene(st.r.x, st.r.y, st.r.z);
  scene.setSandboxVessel(p[0], p[1], p[2]);
}

function sbRenderTelemetry(st: State): void {
  const el = elementsFromRV(st, MU_EARTH);
  const rMag = Math.hypot(st.r.x, st.r.y, st.r.z);
  const vMag = Math.hypot(st.v.x, st.v.y, st.v.z);
  const e = Math.min(el.e, 0.9999); // circular UI noise guard for perigee/apogee readouts
  const a = el.a;
  const per = a * (1 - e) - R_EARTH;
  const apo = a * (1 + e) - R_EARTH;
  const periodMin = Number.isFinite(a) && a > 0 ? (2 * Math.PI * Math.sqrt((a * a * a) / MU_EARTH)) / 60 : NaN;
  const normDeg = (rad: number): number => (((rad / DEG) % 360) + 360) % 360;
  const rows: Array<[string, string]> = [
    ['Altitude', `${(rMag - R_EARTH).toFixed(0)} km`],
    ['Speed', `${vMag.toFixed(2)} km/s`],
    ['Perigee', `${per.toFixed(0)} km`],
    ['Apogee', `${apo.toFixed(0)} km`],
    ['Eccentricity', el.e.toFixed(4)],
    ['Inclination', `${(el.i / DEG).toFixed(2)}°`],
    ['RAAN', `${normDeg(el.raan).toFixed(1)}°`],
    ['Period', Number.isFinite(periodMin) ? `${periodMin.toFixed(1)} min` : '—'],
  ];
  sbStats.innerHTML = rows
    .map(([k, v]) => `<div class="stat"><span class="stat-label">${esc(k)}</span><span class="stat-value">${esc(v)}</span></div>`)
    .join('');
}

function sbApplyState(st: State): void {
  sbState0 = st;
  sbEpochMs = state.simTime;
  sbCraft = st;
  scene.setSandboxOrbit(sbToSceneArray(sampleConic(st, SB_ORBIT_SAMPLES)));
  sbPlaceCraft(st);
  sbRenderTelemetry(st);
}

function sbApplyEditor(): void {
  const e = sbEditor;
  sbApplyState(rvFromElements(elementsFromAltitudes(e.hp, e.ha, e.inc * DEG, e.raan * DEG, e.argp * DEG, e.nu * DEG)));
}

function sbUpdateCraft(): void {
  if (!sbState0) return;
  const st = propagate(sbState0, (state.simTime - sbEpochMs) / 1000, MU_EARTH);
  sbCraft = st;
  sbPlaceCraft(st);
}

function sbEditorFromElements(el: Elements): void {
  const normDeg = (rad: number): number => {
    const d = rad / DEG;
    return ((d % 360) + 360) % 360;
  };
  sbEditor = {
    hp: SB_DEFAULT_ALT,
    ha: SB_DEFAULT_ALT,
    inc: Number((el.i / DEG).toFixed(1)),
    raan: Number(normDeg(el.raan).toFixed(0)),
    argp: Number(normDeg(el.argp).toFixed(0)),
    nu: Number(normDeg(el.nu).toFixed(0)),
  };
  renderSbSliders();
}

function sbLaunchFromSite(): void {
  const site = SB_SITES[sbSiteIndex];
  const gmst = satellite.gstime(new Date(state.simTime));
  const lat = site.lat * DEG;
  const angle = site.lon * DEG + gmst;
  const rMag = R_EARTH + SB_DEFAULT_ALT;
  const r = { x: rMag * Math.cos(lat) * Math.cos(angle), y: rMag * Math.cos(lat) * Math.sin(angle), z: rMag * Math.sin(lat) };
  const vMag = Math.sqrt(MU_EARTH / rMag);
  const v = { x: -vMag * Math.sin(angle), y: vMag * Math.cos(angle), z: 0 };
  const st: State = { r, v };
  sbEditorFromElements(elementsFromRV(st, MU_EARTH));
  sbApplyState(st);
  scene.setSandboxSite(site.lat, site.lon);
}

function sbOnSliderInput(which: SliderKey): void {
  let hp = clampNum(Number(sbSliders.hp.value), 150, 40000);
  let ha = clampNum(Number(sbSliders.ha.value), 150, 40000);
  if (!Number.isFinite(hp)) hp = SB_DEFAULT_ALT;
  if (!Number.isFinite(ha)) ha = hp;
  if (hp > ha) {
    if (which === 'hp') ha = hp;
    else hp = ha;
  }
  sbEditor = {
    hp,
    ha,
    inc: clampNum(Number(sbSliders.inc.value), 0, 180),
    raan: clampNum(Number(sbSliders.raan.value), 0, 360),
    argp: clampNum(Number(sbSliders.argp.value), 0, 360),
    nu: clampNum(Number(sbSliders.nu.value), 0, 360),
  };
  renderSbSliders();
  sbApplyEditor();
}

function setMode(next: ViewMode): void {
  if (mode === next) return;
  mode = next;
  const isSb = next === 'sandbox';
  document.body.classList.toggle('mode-sandbox', isSb);
  modeLiveBtn.classList.toggle('active', !isSb);
  modeSandboxBtn.classList.toggle('active', isSb);
  modeLiveBtn.setAttribute('aria-pressed', String(!isSb));
  modeSandboxBtn.setAttribute('aria-pressed', String(isSb));
  brandSub.textContent = isSb ? 'Orbital sandbox · Simplified physics' : 'Live orbital traffic · SGP4';
  sbLeft.hidden = !isSb;
  sbPanel.hidden = !isSb;

  if (isSb) {
    liveSelectionBeforeSandbox = state.selected;
    selectSatellite(null);
    detailsEmpty.hidden = true;
    detailsEl.hidden = true;
    setPlaying(false);
    scene.setSandboxActive(true);
    scene.setSandboxSite(SB_SITES[sbSiteIndex].lat, SB_SITES[sbSiteIndex].lon);
    if (sbState0) {
      sbUpdateCraft();
      if (sbCraft) sbRenderTelemetry(sbCraft);
    } else {
      sbApplyEditor();
    }
  } else {
    scene.setSandboxActive(false);
    sbPanel.hidden = true;
    if (liveSelectionBeforeSandbox >= 0 && liveSelectionBeforeSandbox < state.total) {
      selectSatellite(liveSelectionBeforeSandbox);
    } else {
      selectSatellite(null);
      detailsEmpty.hidden = false;
      detailsEl.hidden = true;
    }
  }
  scheduleUrlSync();
}

// --- UI wiring ---
function buildSpeeds(): void {
  speedsEl.innerHTML = SPEEDS.map(
    (s) => `<button class="spd${s.v === state.speed ? ' active' : ''}" type="button" data-speed="${s.v}">${s.label}</button>`,
  ).join('');
}

function setPlaying(playing: boolean): void {
  state.playing = playing;
  btnPlay.textContent = playing ? '❚❚' : '▶';
  btnPlay.setAttribute('aria-label', playing ? 'Pause time' : 'Play time');
  if (playing) {
    positionsDirty = true;
    visibleDirty = true;
  }
  scheduleUrlSync();
}

function bindEvents(): void {
  modeLiveBtn.addEventListener('click', () => setMode('live'));
  modeSandboxBtn.addEventListener('click', () => setMode('sandbox'));
  sbSite.addEventListener('change', () => {
    const idx = Number(sbSite.value);
    if (!Number.isInteger(idx) || idx < 0 || idx >= SB_SITES.length) return;
    sbSiteIndex = idx;
    if (mode === 'sandbox') scene.setSandboxSite(SB_SITES[idx].lat, SB_SITES[idx].lon);
  });
  sbLaunchBtn.addEventListener('click', () => {
    if (mode === 'sandbox') sbLaunchFromSite();
  });
  for (const key of Object.keys(sbSliders) as SliderKey[]) {
    sbSliders[key].addEventListener('input', () => sbOnSliderInput(key));
  }
  btnPlay.addEventListener('click', () => setPlaying(!state.playing));
  btnNow.addEventListener('click', () => jumpTo(Date.now()));
  btnShare.addEventListener('click', () => void shareCurrentView());
  btnPickObs.addEventListener('click', () => setPickingObs(!pickingObs));

  speedsEl.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-speed]');
    if (!btn) return;
    const v = Number(btn.dataset.speed);
    if (!Number.isFinite(v) || v <= 0) return;
    state.speed = v;
    speedsEl.querySelectorAll<HTMLButtonElement>('button').forEach((b) => b.classList.toggle('active', Number(b.dataset.speed) === v));
    scheduleUrlSync();
  });

  chipsEl.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-cat]');
    if (!btn) return;
    const cat = btn.dataset.cat as Cat | 'all';
    state.filter = state.filter === cat && cat !== 'all' ? 'all' : cat;
    buildChips();
    recomputeVisibility();
  });

  overList.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-i]');
    if (!btn) return;
    selectSatellite(Number(btn.dataset.i));
  });

  searchInput.addEventListener('input', () => {
    state.query = searchInput.value;
    recomputeVisibility();
    renderSearchResults();
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const first = searchResults.querySelector<HTMLButtonElement>('button[data-i]');
      if (first) first.click();
    } else if (e.key === 'Escape') {
      searchResults.hidden = true;
      searchInput.blur();
    }
  });
  searchResults.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-i]');
    if (!btn) return;
    pickSearchResult(Number(btn.dataset.i));
  });
  document.addEventListener('pointerdown', (e) => {
    if (!searchWrap.contains(e.target as Node)) searchResults.hidden = true;
  });

  btnClose.addEventListener('click', () => selectSatellite(null));
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (pickingObs) {
      setPickingObs(false);
      return;
    }
    if (state.selected >= 0 && document.activeElement !== searchInput) selectSatellite(null);
  });

  obsLat.addEventListener('change', applyObserverInputs);
  obsLon.addEventListener('change', applyObserverInputs);
  btnLocate.addEventListener('click', () => {
    if (!('geolocation' in navigator)) {
      obsStatus.textContent = 'Geolocation not available — type lat / lon';
      return;
    }
    btnLocate.disabled = true;
    obsStatus.textContent = 'Locating…';
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        btnLocate.disabled = false;
        setObserver(Number(pos.coords.latitude.toFixed(3)), Number(pos.coords.longitude.toFixed(3)));
      },
      () => {
        btnLocate.disabled = false;
        obsStatus.textContent = 'Location unavailable — type lat / lon';
      },
      { timeout: 10_000, maximumAge: 600_000 },
    );
  });

  // Globe picking: click vs orbit-drag, plus hover tooltip.
  let downX = 0;
  let downY = 0;
  let downId = -1;
  let downT = 0;
  canvas.addEventListener('pointerdown', (e) => {
    downX = e.clientX;
    downY = e.clientY;
    downId = e.pointerId;
    downT = performance.now();
  });
  canvas.addEventListener('pointerup', (e) => {
    if (e.pointerId !== downId) return;
    downId = -1;
    const moved = Math.hypot(e.clientX - downX, e.clientY - downY);
    if (moved > 5 || performance.now() - downT > 600) return;
    if (pickingObs) {
      const hit = scene.pickEarth(e.clientX, e.clientY);
      if (hit) {
        setObserver(Number(hit.lat.toFixed(2)), Number(hit.lon.toFixed(2)));
        setPickingObs(false);
      }
      return;
    }
    if (mode !== 'live') return;
    const hit = scene.pickSatellite(e.clientX, e.clientY, 14);
    if (hit !== null) selectSatellite(hit);
  });
  let lastHover = 0;
  canvas.addEventListener('pointermove', (e) => {
    const now = performance.now();
    if (now - lastHover < 70) return;
    lastHover = now;
    if (pickingObs) {
      tooltip.hidden = true;
      canvas.style.cursor = '';
      return;
    }
    if (mode !== 'live') {
      tooltip.hidden = true;
      canvas.style.cursor = '';
      return;
    }
    if (e.buttons !== 0) {
      tooltip.hidden = true;
      return;
    }
    const hit = scene.pickSatellite(e.clientX, e.clientY, 11);
    if (hit === null) {
      tooltip.hidden = true;
      canvas.style.cursor = '';
      return;
    }
    tooltip.hidden = false;
    tooltip.textContent = state.sats[hit].OBJECT_NAME;
    tooltip.style.transform = `translate(${Math.round(e.clientX + 14)}px, ${Math.round(e.clientY + 16)}px)`;
    canvas.style.cursor = 'pointer';
  });
  canvas.addEventListener('pointerleave', () => {
    tooltip.hidden = true;
    canvas.style.cursor = '';
  });
}

// --- Main loop ---
let lastFrame = performance.now();
let lastTimeUi = 0;

function frame(now: number): void {
  requestAnimationFrame(frame);
  const dt = Math.min((now - lastFrame) / 1000, 0.1);
  lastFrame = now;

  if (state.playing) state.simTime += dt * 1000 * state.speed;

  const date = new Date(state.simTime);
  const gmst = satellite.gstime(date);
  const sp = satellite.sunPos(satellite.jday(date));
  const sunEci = sunEciDirection(sp.rtasc, sp.decl);
  const sunScene = eciToScene(sunEci[0], sunEci[1], sunEci[2]);
  scene.setSky(gmst, sunScene);
  if (mode === 'sandbox') sbUpdateCraft();

  if (state.ready && (state.playing || positionsDirty)) requestPositions();

  if (now - lastTimeUi > 100) {
    lastTimeUi = now;
    timeUtc.textContent = fmtUTC(state.simTime);
    timeLocal.textContent = localFmt.format(new Date(state.simTime));
    if (mode === 'sandbox' && sbCraft) sbRenderTelemetry(sbCraft);
  }

  if (state.selected >= 0) {
    const p = scene.projectSatellite(state.selected);
    if (p.visible) {
      satLabel.hidden = false;
      satLabel.style.transform = `translate(${p.x}px, ${p.y}px) translate(-50%, -165%)`;
    } else {
      satLabel.hidden = true;
    }
  } else {
    satLabel.hidden = true;
  }

  if (state.ready) {
    if (state.selected >= 0) {
      if (Math.abs(state.simTime - detailsAtSim) > 30_000 && now - lastDetailsReq > 900) requestDetails();
      if (Math.abs(state.simTime - passesAtSim) > 5 * 60_000 && now - lastPassesReq > 900) requestPasses();
    }
    if (mode === 'live' && (state.playing ? now - lastVisibleReq > 2500 : visibleDirty)) requestVisibleNow();
  }

  scene.render(dt);
}

// --- Boot ---
async function boot(): Promise<void> {
  const shared = parseShareParams(window.location.search);
  if (shared.lat !== null && shared.lon !== null) {
    state.observer = { lat: shared.lat, lon: shared.lon };
  } else {
    try {
      const saved = JSON.parse(localStorage.getItem(OBS_KEY) ?? 'null') as { lat?: unknown; lon?: unknown } | null;
      if (saved && typeof saved.lat === 'number' && typeof saved.lon === 'number' && Number.isFinite(saved.lat) && Number.isFinite(saved.lon)) {
        state.observer = { lat: saved.lat, lon: saved.lon };
      }
    } catch {
      /* ignore */
    }
  }
  if (shared.tMs !== null) {
    state.simTime = shared.tMs;
    state.playing = false;
  }
  const sharedSpeed = shared.speed;
  if (sharedSpeed !== null && SPEEDS.some((s) => s.v === sharedSpeed)) state.speed = sharedSpeed;
  sharedSatNorad = shared.satNorad;

  buildSpeeds();
  buildSandboxUi();
  bindEvents();
  setPlaying(state.playing);
  obsLat.value = state.observer.lat.toFixed(3);
  obsLon.value = state.observer.lon.toFixed(3);

  setLoading('Loading orbital catalog…', 0.12);
  const res = await fetch(`${import.meta.env.BASE_URL}data/satellites.json`);
  if (!res.ok) throw new Error(`Satellite catalog request failed (HTTP ${res.status})`);
  const snapshot = (await res.json()) as Snapshot;
  state.sats = snapshot.sats;
  state.total = state.sats.length;
  state.namesLower = state.sats.map((s) => s.OBJECT_NAME.toLowerCase());
  state.cats = state.sats.map((s) => categorize(s.OBJECT_NAME));
  const counts = Object.fromEntries(CATS.map((c) => [c, 0])) as Record<Cat, number>;
  for (const c of state.cats) counts[c]++;
  state.counts = counts;
  state.alpha = new Float32Array(state.total).fill(1);

  const colors = new Float32Array(state.total * 3);
  const tmpColor = new Color();
  for (let i = 0; i < state.total; i++) {
    tmpColor.set(CAT_META[state.cats[i]].color);
    colors[i * 3] = tmpColor.r;
    colors[i * 3 + 1] = tmpColor.g;
    colors[i * 3 + 2] = tmpColor.b;
  }

  setLoading('Building the globe…', 4 / 9);
  scene = new OrbitwatchScene({
    canvas,
    count: state.total,
    colors,
    assetBase: import.meta.env.BASE_URL,
    onTextureProgress: (f) => {
      if (!texturesDone) setLoading('Loading Earth imagery…', 0.4 + f * 0.25);
    },
  });
  scene.texturesReady.then(() => {
    texturesDone = true;
    maybeFinishLoading();
  });
  scene.setObserver(state.observer.lat, state.observer.lon);
  buildChips();

  worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (ev: MessageEvent<WorkerResponse>) => onWorkerMessage(ev.data);
  worker.onerror = (ev) => setLoading(`Worker error: ${ev.message || 'failed to load'}`, 0.6);
  setLoading(`Encoding ${state.total.toLocaleString()} orbits…`, 0.62);
  worker.postMessage({ type: 'init', sats: state.sats } satisfies WorkerRequest);

  window.addEventListener('resize', () => scene.resize());
  lastFrame = performance.now();
  requestAnimationFrame(frame);
}

boot().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  loadingEl.classList.remove('done');
  loadingText.textContent = `Could not start Orbitwatch: ${msg}`;
  loadingFill.style.width = '100%';
  loadingFill.style.background = '#ff7b9c';
  console.error(err);
});
