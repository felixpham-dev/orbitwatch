import './styles.css';
import { Color } from 'three';
import * as satellite from 'satellite.js';
import { OrbitwatchScene } from './scene.ts';
import { CATS, CAT_META, categorize } from './lib/categories.ts';
import {
  R_CONTACT_KM,
  R_EARTH_KM,
  ROCHE_LIMIT_KM,
  createMoonfallScenario,
  formatMassTnt,
  gastRad,
  moonfallStateAt,
  tideResponseM,
  type MoonfallScenario,
  type MoonfallState,
} from './moonfall/sim.ts';
import {
  latLonToEciDir,
  moonAngularDiameterDeg,
  pickMoonfallPovObserver,
  pickMoonfallPovTerrain,
  type MoonfallPovObserver,
  type MoonfallPovTerrain,
} from './moonfall/pov.ts';
import { SkyfallController } from './skyfall/controller.ts';
import { DEG, compass16, eciToScene, formatDuration, sunEciDirection } from './lib/orbitMath.ts';
import { buildShareQuery, parseShareParams } from './lib/shareState.ts';
import {
  MU_EARTH,
  MU_MOON,
  R_EARTH,
  R_MOON,
  applyBurn,
  elementsFromAltitudes,
  elementsFromRV,
  moonStateAt,
  moonStateToEarthFrame,
  offsetAlongOrbit,
  propagate,
  propagateSegment,
  rvFromElements,
  sampleConic,
  type BodyId,
  type Elements,
  type State,
} from './sandbox/physics.ts';
import {
  CHALLENGES,
  CHALLENGE_MAP,
  FREE_FLIGHT_BUDGET_MPS,
  evaluateChallenge,
  type ChallengeId,
  type TargetRel,
} from './sandbox/challenges.ts';
import type { Cat, EciState, PassItem, SatInfo, SatRecord, Snapshot, VisibleItem, WorkerRequest, WorkerResponse } from './types.ts';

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
  filter: Cat | 'all' | 'none';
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
const modeMoonfallBtn = $<HTMLButtonElement>('mode-moonfall');
const modeSkyfallBtn = $<HTMLButtonElement>('mode-skyfall');
const brandSub = $('brand-sub');
const sbLeft = $('sb-left');
const sbPanel = $('sb-panel');
const mfLeft = $('mf-left');
const mfPanel = $('mf-panel');
const sfLeft = $('sf-left');
const sfPanel = $('sf-panel');
const rightPanelEl = $('right-panel');
const mfPhase = $('mf-phase');
const mfDv = $('mf-dv');
const mfCountdown = $('mf-countdown');
const mfCountdownLabel = $('mf-countdown-label');
const mfHeroSub = $('mf-hero-sub');
const mfTide = $('mf-tide');
const mfTideBar = $<HTMLElement>('mf-tide-bar');
const mfBrake = $<HTMLButtonElement>('mf-brake');
const mfRestart = $<HTMLButtonElement>('mf-restart');
const mfPlay = $<HTMLButtonElement>('mf-play');
const mfSpeeds = $('mf-speeds');
const mfCamera = $<HTMLButtonElement>('mf-camera');
const mfPovBtn = $<HTMLButtonElement>('mf-pov');
const mfPovInfo = $('mf-pov-info');
const mfPovReal = $('mf-pov-real');
const mfPovFlash = $('mf-pov-flash');
const mfPovContact = $('mf-pov-contact');
const mfPovContactTitle = $('mf-pov-contact-title');
const mfPovContactSub = $('mf-pov-contact-sub');
const mfStats = $('mf-stats');
const mfMetrics = $('mf-metrics');
const mfTimeline = $('mf-timeline');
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
const sbTitle = $('sb-title');
const sbFrameTag = $('sb-frame-tag');
const sbTargetTag = $('sb-target-tag');
const sbChallengeStatus = $('sb-challenge-status');
const sbChallengeBest = $('sb-challenge-best');
const sbChallengeSel = $<HTMLSelectElement>('sb-challenge');
const sbChallengeDesc = $('sb-challenge-desc');
const sbChallengeStart = $<HTMLButtonElement>('sb-challenge-start');
const sbLead = $<HTMLInputElement>('sb-lead');
const sbLeadOut = $<HTMLOutputElement>('sb-lead-out');
const sbNodePlan = $('sb-node-plan');
const sbNodeActive = $('sb-node-active');
const sbNodeAdd = $<HTMLButtonElement>('sb-node-add');
const sbNodeStatus = $('sb-node-status');
const sbNodeCost = $('sb-node-cost');
const sbDvPro = $<HTMLInputElement>('sb-dv-pro');
const sbDvNor = $<HTMLInputElement>('sb-dv-nor');
const sbDvProOut = $<HTMLOutputElement>('sb-dv-pro-out');
const sbDvNorOut = $<HTMLOutputElement>('sb-dv-nor-out');
const sbNodeWarp = $<HTMLButtonElement>('sb-node-warp');
const sbNodeBurn = $<HTMLButtonElement>('sb-node-burn');
const sbNodeCancel = $<HTMLButtonElement>('sb-node-cancel');
const sbTargetSearch = $<HTMLInputElement>('sb-target-search');
const sbTargetResults = $('sb-target-results');
const sbTargetCurrent = $('sb-target-current');
const sbModal = $('sb-modal');
const sbModalEyebrow = $('sb-modal-eyebrow');
const sbModalTitle = $('sb-modal-title');
const sbModalBody = $('sb-modal-body');
const sbModalRetry = $<HTMLButtonElement>('sb-modal-retry');
const sbModalClose = $<HTMLButtonElement>('sb-modal-close');
const sbTutorialOpen = $<HTMLButtonElement>('sb-tutorial-open');
const sbTutorial = $('sb-tutorial');
const sbTutStep = $('sb-tut-step');
const sbTutTitle = $('sb-tut-title');
const sbTutBody = $('sb-tut-body');
const sbTutDots = $('sb-tut-dots');
const sbTutBack = $<HTMLButtonElement>('sb-tut-back');
const sbTutNext = $<HTMLButtonElement>('sb-tut-next');
const sbTutClose = $<HTMLButtonElement>('sb-tut-close');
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
let skyfall!: SkyfallController;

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
type ViewMode = 'live' | 'sandbox' | 'moonfall' | 'skyfall';
type SliderKey = keyof typeof sbSliders;
type MfPhase = 'real' | 'fall' | 'roche' | 'impact' | 'aftermath';

interface MfSpeedOption {
  key: string;
  label: string;
  msPerSec: number | null;
}

const MF_SPEEDS: MfSpeedOption[] = [
  { key: 'auto', label: 'Auto', msPerSec: null },
  { key: '10m', label: '10 min/s', msPerSec: 600_000 },
  { key: '1h', label: '1 h/s', msPerSec: 3_600_000 },
  { key: '6h', label: '6 h/s', msPerSec: 21_600_000 },
  { key: '1d', label: '1 day/s', msPerSec: 86_400_000 },
];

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
let sbPrimary: BodyId = 'earth';

interface SbNode {
  tMs: number;
  progradeMps: number;
  normalMps: number;
}
interface SbBestRecord {
  timeS: number;
  dvSpent: number;
  at: string;
}

const SB_STORE_KEY = 'orbitwatch.sandbox.v1';
let sbNode: SbNode | null = null;
let sbBudgetLeft = FREE_FLIGHT_BUDGET_MPS;
let sbBudgetStart = FREE_FLIGHT_BUDGET_MPS;
let sbChallengeId: ChallengeId | null = null;
let sbChallengeStartMs = 0;
let sbChallengeDone = false;
let sbChallengeFailed = false;
let sbBest: Record<string, SbBestRecord> = {};
let sbTargetIndex = -1;
let sbTargetLocked = false;
let sbTargetRel: (TargetRel & { t: number }) | null = null;
let sbTargetDirty = true;
let sbTargetReqSeq = 0;
let lastTargetReq = 0;
let sbQuery = '';
let satStateSeq = 0;
const satStateWaiters = new Map<number, (st: EciState | null) => void>();
let sbTutIndex = 0;
let sbTutWasPlaying = false;

// --- Moonfall runtime ---
let mfScenario: MoonfallScenario | null = null;
let mfBraked = false;
let mfPlaying = false;
let mfSimMs = 0;
let mfFxTime = -1;
let mfSpeedKey = 'auto';
let mfAutoCam = true;
let mfImpactStarted = false;
let mfLastState: MoonfallState | null = null;
let mfLastUiAt = 0;
let mfAudioCtx: AudioContext | null = null;
let mfBoomBuf: AudioBuffer | null = null;
let mfBoomSrc: AudioBufferSourceNode | null = null;
let mfSoundOn = true;
let mfReducedCamPhase = '';
let mfPov = false;
let mfPovObserver: MoonfallPovObserver | null = null;
let mfPovTerrain: MoonfallPovTerrain | null = null;
let mfPovDir: [number, number, number] = [1, 0, 0];
let mfPovContactKey = '';
const MF_FX_IMPACT_S = 7;
const mfReducedMedia =
  typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
let mfReducedMotion = !!mfReducedMedia?.matches;
mfReducedMedia?.addEventListener?.('change', (e) => {
  mfReducedMotion = e.matches;
  scene?.setMoonfallReducedMotion(mfReducedMotion);
  mfReducedCamPhase = '';
});
const mfStatVals = new Map<string, HTMLElement>();
const mfMetricVals = new Map<string, HTMLElement>();

// Items are static author strings; keep them free of user data.
const SB_TUTORIAL_STEPS: Array<{ title: string; items: string[] }> = [
  {
    title: 'What this sandbox is',
    items: [
      '<b>Live</b> tracks real satellites with SGP4. <b>Sandbox</b> is a simplified orbital-mechanics playground: free flight gives you a <b>9,600 m/s</b> Δv budget.',
      'Nothing in this guide is mandatory — close it any time with <b>Close tutorial</b> or <b>Esc</b>, and reopen it with the <b>Tutorial</b> button. Time is paused while this guide is open.',
    ],
  },
  {
    title: 'Shape an orbit or launch',
    items: [
      'In <b>free flight</b>, drag the six <b>Orbit editor</b> sliders (perigee/apogee, inclination, RAAN, argument of perigee, true anomaly). The amber curve updates live.',
      'Or pick a <b>Launch site</b> and press <b>Launch from site</b> for a due-east 400 km circular orbit right above the pad.',
    ],
  },
  {
    title: 'Plan a maneuver node',
    items: [
      'In <b>Maneuver node</b>, pick a <b>Lead time</b> and press <b>Plan node</b>. The node ring marks where the burn happens.',
      '<b>Prograde Δv</b> (+) speeds you up and raises the opposite side of the orbit; (−) slows you down. <b>Normal Δv</b> tilts the orbital plane.',
      'The <b>cyan curve</b> previews the orbit after the burn. <b>Burn cost</b> is checked against your remaining Δv.',
    ],
  },
  {
    title: 'Warp and burn',
    items: [
      'Press <b>Warp to node</b> — the clock stops exactly at the node. <b>Burn</b> then unlocks; press it once and the Δv is deducted, changing the real orbit.',
      'Only one node can be planned at a time: burn it, then plan the next. <b>Cancel node</b> removes it. Burns that cost more than your remaining Δv are blocked.',
    ],
  },
  {
    title: 'Try a mission (recipes)',
    items: [
      'Pick a <b>Mission</b> → <b>Start mission</b>. The editor locks and you get a challenge budget. Complete it to see the result dialog and save a best time.',
      '<b>Orbit 101</b>: node lead <b>1 min</b>, Prograde <b>+100 m/s</b>, Warp, Burn.',
      '<b>Deorbit burn</b>: node lead <b>1 min</b>, Prograde <b>−110 m/s</b>, Warp, Burn.',
      '<b>Geostationary</b>: burn Prograde <b>+2,400 m/s</b>, then plan the next node about <b>318 min</b> later and burn <b>+1,450 m/s</b>.',
    ],
  },
  {
    title: 'Chase a real target',
    items: [
      'In free flight, search <b>Target</b> for <b>iss</b>, <b>zarya</b> or <b>hubble</b> and click a result. The pink ring is the real satellite, and telemetry shows <b>Target range</b> and <b>Rel. speed</b> from SGP4.',
      '<b>Catch the ISS</b> starts you 100 km behind with 500 m/s. A small retrograde burn lets you drift closer; warp until you are within <b>50 km</b> and <b>0.1 km/s</b> relative speed.',
    ],
  },
  {
    title: 'Visit the Moon: patched conics',
    items: [
      '<b>Lunar encounter</b> → Start mission. Set time to <b>1 d/s</b> and press play. Time auto-stops at the Moon’s sphere of influence (<b>66,100 km</b>); the tag flips to <b>Moon frame</b> and the camera focuses the Moon.',
      'Telemetry now measures against the Moon. Press play again to fly the hyperbolic flyby; time auto-stops when you exit back to the <b>Earth frame</b>.',
    ],
  },
];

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
    let v = filter === 'all' || (filter !== 'none' && cats[i] === filter);
    if (v && q && !namesLower[i].includes(q)) v = false;
    alpha[i] = v || i === selected ? 1 : 0;
  }
  scene.setAlphas(alpha);
}

function buildChips(): void {
  const defs: Array<{ key: Cat | 'all' | 'none'; label: string; color: string; count: number }> = [
    { key: 'all', label: 'All', color: '#e9effc', count: state.total },
    { key: 'none', label: 'None', color: '#5f6f8c', count: 0 },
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
    case 'satState': {
      const wait = satStateWaiters.get(msg.seq);
      if (wait) {
        satStateWaiters.delete(msg.seq);
        wait(msg.state);
      }
      break;
    }
    case 'skyfallInit': {
      skyfall?.onWorkerInit(msg);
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
    recomputeVisibility();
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
  if (mode === 'sandbox') {
    sbTargetDirty = true;
    lastTargetReq = 0;
  }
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

// --- ORBITAL Sandbox ---
const clampNum = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

function requestSatState(index: number, t: number): Promise<EciState | null> {
  return new Promise((resolve) => {
    if (!state.ready) {
      resolve(null);
      return;
    }
    const seq = ++satStateSeq;
    satStateWaiters.set(seq, resolve);
    worker.postMessage({ type: 'satState', index, t, seq } satisfies WorkerRequest);
  });
}

function loadSbStore(): void {
  try {
    const raw = JSON.parse(localStorage.getItem(SB_STORE_KEY) ?? 'null') as { best?: Record<string, unknown> } | null;
    const out: Record<string, SbBestRecord> = {};
    if (raw && raw.best && typeof raw.best === 'object') {
      for (const [id, v] of Object.entries(raw.best)) {
        if (!CHALLENGE_MAP[id as ChallengeId]) continue;
        const rec = v as Partial<SbBestRecord> | null;
        if (
          rec &&
          typeof rec.timeS === 'number' &&
          Number.isFinite(rec.timeS) &&
          rec.timeS >= 0 &&
          typeof rec.dvSpent === 'number' &&
          Number.isFinite(rec.dvSpent) &&
          rec.dvSpent >= 0
        ) {
          out[id] = { timeS: rec.timeS, dvSpent: rec.dvSpent, at: typeof rec.at === 'string' ? rec.at : '' };
        }
      }
    }
    sbBest = out;
  } catch {
    sbBest = {};
  }
}

function saveSbStore(): void {
  try {
    localStorage.setItem(SB_STORE_KEY, JSON.stringify({ best: sbBest }));
  } catch {
    /* storage may be unavailable */
  }
}

function buildSandboxUi(): void {
  sbSite.innerHTML = SB_SITES.map(
    (s, i) => `<option value="${i}">${esc(s.name)} · ${Math.abs(s.lat).toFixed(1)}°${s.lat >= 0 ? 'N' : 'S'}</option>`,
  ).join('');
  sbSite.value = String(sbSiteIndex);
  sbChallengeSel.innerHTML =
    '<option value="">Free flight</option>' +
    CHALLENGES.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
  sbChallengeSel.value = '';
  loadSbStore();
  renderSbSliders();
  renderSbLeadOut();
  renderSbNodeUi();
  updateChallengeDesc();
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

function sbMu(): number {
  return sbPrimary === 'moon' ? MU_MOON : MU_EARTH;
}

function sbConicToScene(state: State, primary: BodyId, atMs: number): Float32Array {
  const mu = primary === 'moon' ? MU_MOON : MU_EARTH;
  const eci = sampleConic(state, SB_ORBIT_SAMPLES, mu);
  let ox = 0;
  let oy = 0;
  let oz = 0;
  if (primary === 'moon') {
    const m = moonStateAt(atMs);
    ox = m.r.x;
    oy = m.r.y;
    oz = m.r.z;
  }
  const out = new Float32Array(eci.length);
  for (let k = 0; k < eci.length; k += 3) {
    const [x, y, z] = eciToScene(eci[k] + ox, eci[k + 1] + oy, eci[k + 2] + oz);
    out[k] = x;
    out[k + 1] = y;
    out[k + 2] = z;
  }
  return out;
}

function sbSetFrameTag(): void {
  sbFrameTag.textContent = sbPrimary === 'moon' ? 'Moon frame' : 'Earth frame';
}

function sbPlaceCraft(st: State): void {
  let rx = st.r.x;
  let ry = st.r.y;
  let rz = st.r.z;
  if (sbPrimary === 'moon') {
    const m = moonStateAt(state.simTime);
    rx += m.r.x;
    ry += m.r.y;
    rz += m.r.z;
  }
  const p = eciToScene(rx, ry, rz);
  scene.setSandboxVessel(p[0], p[1], p[2]);
}

function sbRenderTelemetry(st: State): void {
  const mu = sbMu();
  const bodyR = sbPrimary === 'moon' ? R_MOON : R_EARTH;
  const el = elementsFromRV(st, mu);
  const rMag = Math.hypot(st.r.x, st.r.y, st.r.z);
  const vMag = Math.hypot(st.v.x, st.v.y, st.v.z);
  const a = el.a;
  const bound = el.e >= 0 && el.e < 1 && Number.isFinite(a) && a > 0;
  const eForApsides = bound ? Math.min(el.e, 0.9999) : el.e; // circular UI noise guard for perigee/apogee readouts
  const per = Number.isFinite(a) ? a * (1 - eForApsides) - bodyR : NaN;
  const apo = bound ? a * (1 + eForApsides) - bodyR : NaN;
  const periodMin = bound ? (2 * Math.PI * Math.sqrt((a * a * a) / mu)) / 60 : NaN;
  const normDeg = (rad: number): number => (((rad / DEG) % 360) + 360) % 360;
  const burnCost = sbNode ? sbDvCostMps() : 0;
  const rows: Array<[string, string]> = [
    ['Altitude', `${(rMag - bodyR).toFixed(0)} km`],
    ['Speed', `${vMag.toFixed(2)} km/s`],
    ['Perigee', Number.isFinite(per) ? `${per.toFixed(0)} km` : '—'],
    ['Apogee', Number.isFinite(apo) ? `${apo.toFixed(0)} km` : '—'],
    ['Eccentricity', el.e.toFixed(4)],
    ['Inclination', `${(el.i / DEG).toFixed(2)}°`],
    ['RAAN', `${normDeg(el.raan).toFixed(1)}°`],
    ['Period', Number.isFinite(periodMin) ? `${periodMin.toFixed(1)} min` : '—'],
    ['Δv left', `${Math.round(sbBudgetLeft).toLocaleString()} m/s`],
    ['Burn cost', sbNode ? `${Math.round(burnCost).toLocaleString()} m/s` : '—'],
    ['Target range', sbTargetRel ? `${sbTargetRel.distKm < 100 ? sbTargetRel.distKm.toFixed(1) : sbTargetRel.distKm.toFixed(0)} km` : '—'],
    ['Rel. speed', sbTargetRel ? `${(sbTargetRel.relSpeedKmS * 1000).toFixed(1)} m/s` : '—'],
  ];
  sbStats.innerHTML = rows
    .map(([k, v]) => `<div class="stat"><span class="stat-label">${esc(k)}</span><span class="stat-value">${esc(v)}</span></div>`)
    .join('');
}

function sbApplyState(st: State, primary: BodyId = 'earth'): void {
  if (sbNode) sbCancelNode();
  sbState0 = st;
  sbEpochMs = state.simTime;
  sbCraft = st;
  sbPrimary = primary;
  sbTargetDirty = true;
  scene.setSandboxOrbit(sbConicToScene(st, primary, state.simTime));
  sbPlaceCraft(st);
  sbSetFrameTag();
  sbRenderTelemetry(st);
}

function sbApplyEditor(): void {
  const e = sbEditor;
  sbApplyState(rvFromElements(elementsFromAltitudes(e.hp, e.ha, e.inc * DEG, e.raan * DEG, e.argp * DEG, e.nu * DEG)));
}

function sbUpdateCraft(): void {
  if (!sbState0) return;
  const targetMs = state.simTime;
  if (targetMs < sbEpochMs) {
    const st = propagate(sbState0, (targetMs - sbEpochMs) / 1000, sbMu());
    sbCraft = st;
    sbPlaceCraft(st);
    return;
  }
  const res = propagateSegment(sbState0, sbPrimary, sbEpochMs, targetMs);
  if (res.event) {
    state.simTime = res.event.tMs;
    sbState0 = res.event.state;
    sbEpochMs = res.event.tMs;
    sbPrimary = res.event.primary;
    sbCraft = res.event.state;
    scene.setSandboxOrbit(sbConicToScene(sbCraft, sbPrimary, state.simTime));
    sbPlaceCraft(sbCraft);
    sbSetFrameTag();
    setPlaying(false);
    sbTargetDirty = true;
    if (sbPrimary === 'moon') {
      const m = moonStateAt(state.simTime);
      const [mx, my, mz] = eciToScene(m.r.x, m.r.y, m.r.z);
      scene.focusOnPoint(mx, my, mz, 14);
    } else {
      scene.focusOnOrigin();
    }
    if (sbNode) sbRefreshNodePreview();
    sbRenderTelemetry(sbCraft);
    sbCheckChallenge(sbCraft, null, res.event.tMs);
    sbRenderChallengeStatus();
    return;
  }
  sbCraft = res.state;
  sbPlaceCraft(res.state);
  if (sbChallengeId && !sbChallengeDone && !sbChallengeFailed) {
    const rm = Math.hypot(res.state.r.x, res.state.r.y, res.state.r.z);
    const bodyR = sbPrimary === 'moon' ? R_MOON : R_EARTH;
    if (rm < bodyR) sbFailChallenge(sbPrimary === 'moon' ? 'Impacted the Moon.' : 'Impacted Earth — the orbit intersects the surface.', state.simTime);
  }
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
  if (sbChallengeId) return;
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
  if (sbChallengeId) return;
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

// --- Maneuver nodes ---
function sbFmtLead(min: number): string {
  const r = Math.round(min);
  if (r < 60) return `${r} min`;
  const h = Math.floor(r / 60);
  const m = r % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

function renderSbLeadOut(): void {
  sbLeadOut.textContent = sbFmtLead(Number(sbLead.value));
}

function sbDvCostMps(): number {
  return sbNode ? Math.hypot(sbNode.progradeMps, sbNode.normalMps) : 0;
}

function sbNodeStateAt(): State | null {
  if (!sbNode || !sbState0) return null;
  return propagate(sbState0, (sbNode.tMs - sbEpochMs) / 1000, sbMu());
}

function sbRefreshNodePreview(): void {
  if (!sbNode || !sbState0) {
    scene.setSandboxPreview(null);
    scene.setSandboxNode(null);
    return;
  }
  const st = sbNodeStateAt();
  if (!st) {
    scene.setSandboxPreview(null);
    scene.setSandboxNode(null);
    return;
  }
  let rx = st.r.x;
  let ry = st.r.y;
  let rz = st.r.z;
  if (sbPrimary === 'moon') {
    const m = moonStateAt(sbNode.tMs);
    rx += m.r.x;
    ry += m.r.y;
    rz += m.r.z;
  }
  const p = eciToScene(rx, ry, rz);
  scene.setSandboxNode(p[0], p[1], p[2]);
  if (sbDvCostMps() > 0.5) {
    const after = applyBurn(st, { progradeMps: sbNode.progradeMps, normalMps: sbNode.normalMps }, sbMu());
    scene.setSandboxPreview(sbConicToScene(after, sbPrimary, sbNode.tMs));
  } else {
    scene.setSandboxPreview(null);
  }
}

function sbRefreshNodeStatus(): void {
  if (!sbNode) return;
  const dtMs = sbNode.tMs - state.simTime;
  const cost = sbDvCostMps();
  const over = cost > sbBudgetLeft + 1e-6;
  sbNodeCost.textContent = `Δv ${Math.round(cost).toLocaleString()} m/s`;
  sbNodeCost.classList.toggle('over', over);
  sbNodeBurn.disabled = over || dtMs > 50 || dtMs < -100;
  if (over) sbNodeStatus.textContent = `Over budget (${Math.round(sbBudgetLeft)} left)`;
  else if (dtMs > 50) sbNodeStatus.textContent = `Node in ${formatDuration(dtMs)}`;
  else if (dtMs < -100) sbNodeStatus.textContent = 'Node passed — cancel & replan';
  else sbNodeStatus.textContent = 'At node — burn ready';
}

function renderSbNodeUi(): void {
  const active = sbNode !== null;
  sbNodePlan.hidden = active;
  sbNodeActive.hidden = !active;
  if (!sbNode) return;
  sbDvPro.value = String(sbNode.progradeMps);
  sbDvNor.value = String(sbNode.normalMps);
  sbDvProOut.textContent = `${Math.round(sbNode.progradeMps)} m/s`;
  sbDvNorOut.textContent = `${Math.round(sbNode.normalMps)} m/s`;
  sbRefreshNodeStatus();
}

function sbAddNode(): void {
  if (!sbState0) return;
  const lead = clampNum(Number(sbLead.value), 1, 1440);
  sbNode = { tMs: state.simTime + lead * 60_000, progradeMps: 0, normalMps: 0 };
  sbTargetDirty = true;
  setPlaying(false);
  sbRefreshNodePreview();
  renderSbNodeUi();
}

function sbOnNodeDvInput(): void {
  if (!sbNode) return;
  sbNode.progradeMps = clampNum(Number(sbDvPro.value), -4000, 4000);
  sbNode.normalMps = clampNum(Number(sbDvNor.value), -4000, 4000);
  sbDvProOut.textContent = `${Math.round(sbNode.progradeMps)} m/s`;
  sbDvNorOut.textContent = `${Math.round(sbNode.normalMps)} m/s`;
  sbRefreshNodeStatus();
  sbRefreshNodePreview();
  sbRenderTelemetry(sbCraft ?? sbState0!);
}

function sbCancelNode(): void {
  sbNode = null;
  scene.setSandboxPreview(null);
  scene.setSandboxNode(null);
  renderSbNodeUi();
}

function sbWarpToNode(): void {
  if (!sbNode) return;
  const dtMs = sbNode.tMs - state.simTime;
  if (dtMs <= 50) return;
  setSpeed(dtMs > 1_800_000 ? 3600 : 600);
  setPlaying(true);
}

function sbExecuteBurn(): void {
  if (!sbNode || !sbState0) return;
  const cost = sbDvCostMps();
  if (cost > sbBudgetLeft + 1e-6) return;
  const node = sbNode;
  const atNode = propagate(sbState0, (node.tMs - sbEpochMs) / 1000, sbMu());
  const after = applyBurn(atNode, { progradeMps: node.progradeMps, normalMps: node.normalMps }, sbMu());
  sbBudgetLeft = Math.max(0, sbBudgetLeft - cost);
  sbState0 = after;
  sbEpochMs = node.tMs;
  sbCraft = after;
  state.simTime = node.tMs;
  sbNode = null;
  scene.setSandboxPreview(null);
  scene.setSandboxNode(null);
  renderSbNodeUi();
  scene.setSandboxOrbit(sbConicToScene(after, sbPrimary, node.tMs));
  sbPlaceCraft(after);
  {
    let fx = after.r.x;
    let fy = after.r.y;
    let fz = after.r.z;
    if (sbPrimary === 'moon') {
      const m = moonStateAt(node.tMs);
      fx += m.r.x;
      fy += m.r.y;
      fz += m.r.z;
    }
    const [sx, sy, sz] = eciToScene(fx, fy, fz);
    scene.sandboxBurnFlash(sx, sy, sz);
  }
  sbTargetDirty = true;
  sbRenderTelemetry(after);
  sbCheckChallenge(after, null, node.tMs);
  if (sbChallengeId === 'catch-iss' && sbTargetIndex >= 0) lastTargetReq = 0;
}

// --- Challenges & targets ---
function sbSelectedChallenge(): ChallengeId | '' {
  const v = sbChallengeSel.value;
  return v && CHALLENGE_MAP[v as ChallengeId] ? (v as ChallengeId) : '';
}

function updateChallengeDesc(): void {
  const id = sbSelectedChallenge();
  if (!id) {
    sbChallengeDesc.textContent = `Free flight: edit the orbit, plan burns and chase any catalog target. Δv budget ${FREE_FLIGHT_BUDGET_MPS.toLocaleString()} m/s.`;
    sbChallengeStart.textContent = 'Start free flight';
    sbChallengeBest.textContent = '';
  } else {
    const c = CHALLENGE_MAP[id];
    sbChallengeDesc.textContent = `${c.blurb} Budget ${c.budgetMps.toLocaleString()} m/s.`;
    sbChallengeStart.textContent = sbChallengeId === id ? 'Restart mission' : 'Start mission';
    const best = sbBest[id];
    sbChallengeBest.textContent = best ? `best ${formatDuration(best.timeS * 1000)}` : '';
  }
}

function sbRenderChallengeStatus(): void {
  if (!sbChallengeId) {
    sbChallengeStatus.hidden = true;
    return;
  }
  const def = CHALLENGE_MAP[sbChallengeId];
  sbChallengeStatus.hidden = false;
  const elapsedMs = Math.max(0, state.simTime - sbChallengeStartMs);
  const head = `<b>${esc(def.name)}</b> · ${esc(formatDuration(elapsedMs))} · Δv left ${Math.round(sbBudgetLeft).toLocaleString()} m/s`;
  const tail = sbChallengeDone ? 'Objective complete.' : sbChallengeFailed ? 'Mission failed.' : def.blurb;
  sbChallengeStatus.classList.toggle('done', sbChallengeDone);
  sbChallengeStatus.innerHTML = `${head}<br>${esc(tail)}`;
}

function sbUpdateControlLocks(): void {
  const locked = sbChallengeId !== null;
  for (const key of Object.keys(sbSliders) as SliderKey[]) sbSliders[key].disabled = locked;
  sbSite.disabled = locked;
  sbLaunchBtn.disabled = locked;
  const targetLocked = locked || sbTargetLocked;
  sbTargetSearch.disabled = targetLocked;
  if (targetLocked) {
    sbTargetResults.hidden = true;
    sbQuery = '';
    sbTargetSearch.value = '';
  }
}

function sbSetTarget(index: number | null, lock = false): void {
  sbTargetIndex = index !== null && index >= 0 && index < state.total ? index : -1;
  sbTargetLocked = lock && sbTargetIndex >= 0;
  sbTargetRel = null;
  sbTargetReqSeq++;
  sbTargetDirty = true;
  lastTargetReq = 0;
  scene.setSandboxTarget(null);
  if (sbTargetIndex >= 0) {
    sbTargetSearch.value = '';
    sbQuery = '';
    sbTargetResults.hidden = true;
    sbTargetCurrent.textContent = `Target: ${state.sats[sbTargetIndex].OBJECT_NAME}`;
    sbTargetTag.hidden = false;
    sbTargetTag.textContent = state.sats[sbTargetIndex].OBJECT_NAME;
    void sbTrackTargetNow();
  } else {
    sbTargetCurrent.textContent = 'No target';
    sbTargetTag.hidden = true;
    sbTargetTag.textContent = '';
  }
  sbUpdateControlLocks();
}

function sbRelativeState(craft: State, r: { x: number; y: number; z: number }, v: { x: number; y: number; z: number }): TargetRel {
  const dx = r.x - craft.r.x;
  const dy = r.y - craft.r.y;
  const dz = r.z - craft.r.z;
  const dvx = v.x - craft.v.x;
  const dvy = v.y - craft.v.y;
  const dvz = v.z - craft.v.z;
  return { distKm: Math.hypot(dx, dy, dz), relSpeedKmS: Math.hypot(dvx, dvy, dvz) };
}

async function sbTrackTargetNow(): Promise<void> {
  const idx = sbTargetIndex;
  if (idx < 0 || !state.ready || mode !== 'sandbox') return;
  const t = state.simTime;
  const reqId = ++sbTargetReqSeq;
  const st = await requestSatState(idx, t);
  if (reqId !== sbTargetReqSeq || idx !== sbTargetIndex || mode !== 'sandbox') return;
  if (!st) {
    sbTargetRel = null;
    scene.setSandboxTarget(null);
    return;
  }
  const [x, y, z] = eciToScene(st.r.x, st.r.y, st.r.z);
  scene.setSandboxTarget(x, y, z);
  if (!sbState0) return;
  let craftAtT = propagate(sbState0, (t - sbEpochMs) / 1000, sbMu());
  if (sbPrimary === 'moon') craftAtT = moonStateToEarthFrame(craftAtT, moonStateAt(t));
  const rel = sbRelativeState(craftAtT, st.r, st.v);
  sbTargetRel = { ...rel, t };
  sbCheckChallenge(craftAtT, rel, t);
}

function sbCheckChallenge(craft: State, rel: TargetRel | null, tMs: number): void {
  if (!sbChallengeId || sbChallengeDone || sbChallengeFailed || mode !== 'sandbox') return;
  const id = sbChallengeId;
  if (id === 'catch-iss' && rel === null) return;
  const el = elementsFromRV(craft, sbMu());
  if (evaluateChallenge(id, el, rel, sbPrimary)) sbCompleteChallenge(tMs);
}

function sbCompleteChallenge(tMs: number): void {
  if (!sbChallengeId || sbChallengeDone) return;
  sbChallengeDone = true;
  setPlaying(false);
  const id = sbChallengeId;
  const def = CHALLENGE_MAP[id];
  const elapsedS = Math.max(0, (tMs - sbChallengeStartMs) / 1000);
  const dvSpent = Math.max(0, sbBudgetStart - sbBudgetLeft);
  const prev = sbBest[id];
  const isBest = !prev || elapsedS < prev.timeS;
  if (isBest) {
    sbBest[id] = { timeS: elapsedS, dvSpent, at: new Date().toISOString() };
    saveSbStore();
  }
  sbModalEyebrow.textContent = 'Mission complete';
  sbModalTitle.textContent = def.name;
  sbModalBody.textContent = `Time ${formatDuration(elapsedS * 1000)} · Δv spent ${Math.round(dvSpent)} m/s${isBest ? '\nNew personal best!' : prev ? `\nBest ${formatDuration(prev.timeS * 1000)} · ${Math.round(prev.dvSpent)} m/s` : ''}`;
  sbModalRetry.hidden = false;
  sbModal.hidden = false;
  updateChallengeDesc();
  sbRenderChallengeStatus();
}

function sbFailChallenge(reason: string, tMs: number): void {
  if (!sbChallengeId || sbChallengeDone || sbChallengeFailed) return;
  sbChallengeFailed = true;
  setPlaying(false);
  const def = CHALLENGE_MAP[sbChallengeId];
  sbModalEyebrow.textContent = 'Mission failed';
  sbModalTitle.textContent = def.name;
  sbModalBody.textContent = `${reason}\nElapsed ${formatDuration(Math.max(0, tMs - sbChallengeStartMs))}`;
  sbModalRetry.hidden = false;
  sbModal.hidden = false;
  sbRenderChallengeStatus();
}

function sbStartFreeFlight(): void {
  sbModal.hidden = true;
  sbChallengeId = null;
  sbChallengeDone = false;
  sbChallengeFailed = false;
  sbBudgetStart = FREE_FLIGHT_BUDGET_MPS;
  sbBudgetLeft = FREE_FLIGHT_BUDGET_MPS;
  sbSetTarget(null);
  sbCancelNode();
  sbEditor = { hp: SB_DEFAULT_ALT, ha: SB_DEFAULT_ALT, inc: 51.6, raan: 0, argp: 0, nu: 0 };
  renderSbSliders();
  setPlaying(false);
  sbApplyEditor();
  sbUpdateControlLocks();
  updateChallengeDesc();
  sbTitle.textContent = 'Free flight';
  sbChallengeStatus.hidden = true;
  scene.setSandboxSite(SB_SITES[sbSiteIndex].lat, SB_SITES[sbSiteIndex].lon);
  scene.focusOnOrigin();
}

function sbStartChallenge(id: ChallengeId): void {
  if (!state.ready) return;
  const def = CHALLENGE_MAP[id];
  sbModal.hidden = true;
  sbChallengeId = id;
  sbChallengeDone = false;
  sbChallengeFailed = false;
  sbBudgetStart = def.budgetMps;
  sbBudgetLeft = def.budgetMps;
  sbCancelNode();
  sbSetTarget(null);
  setPlaying(false);
  sbTitle.textContent = def.name;
  sbChallengeStatus.hidden = false;
  sbRenderChallengeStatus();
  if (def.start.kind === 'orbit') {
    const o = def.start.orbit;
    const el = elementsFromAltitudes(o.hp, o.ha, o.incDeg * DEG, o.raanDeg * DEG, o.argpDeg * DEG, o.nuDeg * DEG);
    const st = rvFromElements(el, MU_EARTH);
    sbEditorFromElements(el);
    sbApplyState(st);
    scene.focusOnOrigin();
    sbChallengeStartMs = state.simTime;
    sbTargetDirty = true;
    sbUpdateControlLocks();
    updateChallengeDesc();
    sbRenderChallengeStatus();
  } else if (def.start.kind === 'catch-iss') {
    const backKm = def.start.backKm;
    const issIdx = state.sats.findIndex((s) => ISS_MATCH.test(s.OBJECT_NAME));
    if (issIdx < 0) {
      sbFailChallenge('ISS not found in catalog.', state.simTime);
      return;
    }
    sbChallengeStartMs = state.simTime;
    sbChallengeStatus.innerHTML = `<b>${esc(def.name)}</b> · acquiring ISS ephemeris…`;
    void (async () => {
      const st = await requestSatState(issIdx, sbChallengeStartMs);
      if (sbChallengeId !== id) return;
      if (!st) {
        sbFailChallenge('Could not propagate ISS at this epoch.', state.simTime);
        return;
      }
      const start = offsetAlongOrbit({ r: st.r, v: st.v }, backKm);
      const el = elementsFromRV(start, MU_EARTH);
      sbEditorFromElements(el);
      sbApplyState(start);
      scene.focusOnOrigin();
      sbChallengeStartMs = state.simTime;
      sbSetTarget(issIdx, true);
      sbTargetDirty = true;
      sbUpdateControlLocks();
      updateChallengeDesc();
      sbRenderChallengeStatus();
    })();
  } else {
    const { offsetKm, relSpeedKmS } = def.start;
    const moon = moonStateAt(state.simTime);
    const rm = Math.hypot(moon.r.x, moon.r.y, moon.r.z) || 1;
    const R = { x: moon.r.x / rm, y: moon.r.y / rm, z: moon.r.z / rm };
    const vr = moon.v.x * R.x + moon.v.y * R.y + moon.v.z * R.z;
    let T = { x: moon.v.x - R.x * vr, y: moon.v.y - R.y * vr, z: moon.v.z - R.z * vr };
    const tm = Math.hypot(T.x, T.y, T.z) || 1;
    T = { x: T.x / tm, y: T.y / tm, z: T.z / tm };
    // Offset sideways from the Earth-Moon line so the craft gets a hyperbolic flyby, not a head-on hit.
    const bx = R.x + 0.5 * T.x;
    const by = R.y + 0.5 * T.y;
    const bz = R.z + 0.5 * T.z;
    const bm = Math.hypot(bx, by, bz) || 1;
    const st: State = {
      r: {
        x: moon.r.x + (bx / bm) * offsetKm,
        y: moon.r.y + (by / bm) * offsetKm,
        z: moon.r.z + (bz / bm) * offsetKm,
      },
      v: {
        x: moon.v.x - R.x * relSpeedKmS,
        y: moon.v.y - R.y * relSpeedKmS,
        z: moon.v.z - R.z * relSpeedKmS,
      },
    };
    sbEditorFromElements(elementsFromRV(st, MU_EARTH));
    sbApplyState(st, 'earth');
    const [mx, my, mz] = eciToScene(moon.r.x, moon.r.y, moon.r.z);
    scene.focusOnPoint(mx, my, mz, 22);
    sbChallengeStartMs = state.simTime;
    sbTargetDirty = true;
    sbUpdateControlLocks();
    updateChallengeDesc();
    sbRenderChallengeStatus();
  }
  sbUpdateControlLocks();
  updateChallengeDesc();
}

function sbRenderTargetResults(): void {
  const q = sbQuery.trim().toLowerCase();
  if (!q) {
    sbTargetResults.hidden = true;
    sbTargetResults.innerHTML = '';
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
    sbTargetResults.innerHTML = '<div class="empty small">No matches</div>';
    sbTargetResults.hidden = false;
    return;
  }
  sbTargetResults.innerHTML = results
    .map(
      (i) =>
        `<button class="row" type="button" role="option" data-i="${i}"><span class="row-name">${esc(state.sats[i].OBJECT_NAME)}</span><span class="row-metrics">${esc(CAT_META[state.cats[i]].label)}</span></button>`,
    )
    .join('');
  sbTargetResults.hidden = false;
}

function renderSbTutorial(): void {
  const n = SB_TUTORIAL_STEPS.length;
  const step = SB_TUTORIAL_STEPS[sbTutIndex];
  sbTutStep.textContent = `${sbTutIndex + 1} / ${n}`;
  sbTutTitle.textContent = step.title;
  sbTutBody.innerHTML = step.items.map((item) => `<li>${item}</li>`).join('');
  sbTutDots.innerHTML = SB_TUTORIAL_STEPS.map(
    (_, i) => `<i class="${i === sbTutIndex ? 'active' : i < sbTutIndex ? 'done' : ''}"></i>`,
  ).join('');
  sbTutBack.disabled = sbTutIndex === 0;
  sbTutNext.textContent = sbTutIndex === n - 1 ? 'Done' : 'Next';
}

function goSbTutorial(delta: number): void {
  const next = Math.max(0, Math.min(SB_TUTORIAL_STEPS.length - 1, sbTutIndex + delta));
  if (next === sbTutIndex) return;
  sbTutIndex = next;
  renderSbTutorial();
}

function openSbTutorial(): void {
  sbTutIndex = 0;
  sbTutWasPlaying = state.playing;
  if (state.playing) setPlaying(false);
  renderSbTutorial();
  sbTutorial.hidden = false;
  sbTutNext.focus();
}

function closeSbTutorial(resume = true): void {
  if (sbTutorial.hidden) return;
  sbTutorial.hidden = true;
  if (resume && sbTutWasPlaying) setPlaying(true);
  sbTutWasPlaying = false;
  sbTutorialOpen.focus();
}

// --- Moonfall UI / simulation ---
const MF_PHASE_ORDER: MfPhase[] = ['real', 'fall', 'roche', 'impact', 'aftermath'];
const MF_PHASE_LABEL: Record<MfPhase, string> = {
  real: 'Real orbit',
  fall: 'Transfer fall',
  roche: 'Tidal stress',
  impact: 'Contact',
  aftermath: 'Aftermath',
};

function fmtMfKm(km: number): string {
  return `${Math.round(km).toLocaleString('en-US')} km`;
}

function fmtMfTide(metres: number): string {
  if (metres < 1000) return `${metres.toFixed(metres < 10 ? 2 : 1)} m`;
  return `${(metres / 1000).toFixed(metres < 10000 ? 2 : 1)} km`;
}

function fmtMfMtTnt(megatons: number): string {
  const exp = Math.floor(Math.log10(megatons));
  const mant = megatons / Math.pow(10, exp);
  const sup = String(exp).replace('-', '⁻').replace(/\d/g, (d) => '⁰¹²³⁴⁵⁶⁷⁸⁹'[Number(d)]);
  return `${mant.toFixed(1)}×10${sup} Mt`;
}

function fmtMfCountdown(remainingMs: number): string {
  const s = Math.max(0, Math.ceil(remainingMs / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) return `T− ${d}d ${pad2(h)}h ${pad2(m)}m`;
  if (h > 0) return `T− ${h}h ${pad2(m)}m ${pad2(sec)}s`;
  return `T− ${pad2(m)}:${pad2(sec)}`;
}

function mfPhaseKey(): MfPhase {
  if (!mfBraked) return 'real';
  if (mfFxTime >= 0) return mfFxTime >= MF_FX_IMPACT_S ? 'aftermath' : 'impact';
  return mfLastState?.roche ? 'roche' : 'fall';
}

function mfSyncPovOverlay(): void {
  const active = mode === 'moonfall' && mfPov && !!mfScenario;
  const contact = active && mfBraked && mfFxTime >= 0;
  let op = 0;
  if (contact) {
    const t = mfFxTime;
    op = mfReducedMotion ? Math.max(0, 0.32 * Math.exp(-t * 0.35)) : t < 0.25 ? 1 : Math.exp(-(t - 0.25) * 1.05);
  }
  const show = op > 0.002;
  mfPovFlash.hidden = !show;
  mfPovFlash.style.opacity = show ? Math.min(1, op).toFixed(3) : '0';
  mfPovContact.hidden = !contact;
  if (contact && mfPovObserver) {
    const km = Math.round(mfPovObserver.offsetKm).toLocaleString('en-US');
    const title = mfPovObserver.snapped ? 'Impact contact · land vantage' : 'Ground zero · contact';
    const sub = mfPovObserver.snapped
      ? `Hypothetical observer on the nearest land (${km} km from the impact point) — the ground POV feed ends here. Switch to Orbit view to see the aftermath.`
      : 'Hypothetical observer at the impact point — the ground POV feed ends here. Switch to Orbit view to see the aftermath.';
    const key = `${title}|${sub}`;
    if (key !== mfPovContactKey) {
      mfPovContactKey = key;
      mfPovContactTitle.textContent = title;
      mfPovContactSub.textContent = sub;
    }
  }
}

function mfBuildUi(): void {
  const leftDefs: Array<[string, string]> = [
    ['dist', 'Distance'],
    ['speed', 'Rel. speed'],
    ['site', 'Impact site'],
    ['tide', 'Contact tide h₂H'],
    ['dv', 'Brake Δv'],
    ['roche', 'Fluid Roche'],
  ];
  mfStats.innerHTML = leftDefs
    .map(([k, l]) => `<div class="mf-stat" data-mf-k="${k}"><span class="k">${l}</span><span class="v">—</span></div>`)
    .join('');
  const metricDefs: Array<[string, string]> = [
    ['realDist', 'Real distance'],
    ['realSpeed', 'Real speed'],
    ['dv', 'Brake Δv'],
    ['angle', 'Impact angle'],
    ['eta', 'Impact ETA'],
    ['impactSpeed', 'Impact speed'],
    ['groundSpeed', 'Ground-rel. speed'],
    ['site', 'Impact site'],
    ['contactTide', 'Contact tide h₂H'],
    ['energy', 'Kinetic energy'],
  ];
  mfMetrics.innerHTML = metricDefs
    .map(([k, l]) => `<div class="stat" data-mf-k="${k}"><span class="stat-label">${l}</span><span class="stat-value">—</span></div>`)
    .join('');
  mfSpeeds.innerHTML = MF_SPEEDS.map(
    (s) => `<button class="mf-speed${s.key === mfSpeedKey ? ' active' : ''}" type="button" data-mf-speed="${s.key}">${s.label}</button>`,
  ).join('');
  mfStatVals.clear();
  mfMetricVals.clear();
  mfStats.querySelectorAll<HTMLElement>('[data-mf-k]').forEach((el) => {
    const v = el.querySelector<HTMLElement>('.v');
    if (v) mfStatVals.set(el.dataset.mfK ?? '', v);
  });
  mfMetrics.querySelectorAll<HTMLElement>('[data-mf-k]').forEach((el) => {
    const v = el.querySelector<HTMLElement>('.stat-value');
    if (v) mfMetricVals.set(el.dataset.mfK ?? '', v);
  });
}

function mfSetText(root: ParentNode, key: string, value: string): void {
  const map = root === mfStats ? mfStatVals : mfMetricVals;
  const el = map.get(key);
  if (el) el.textContent = value;
}

function mfRateLabel(msPerSec: number): string {
  if (msPerSec >= 3_600_000) return `${Math.round(msPerSec / 3_600_000)} h/s`;
  if (msPerSec >= 60_000) return `${Math.round(msPerSec / 60_000)} min/s`;
  return `${Math.round(msPerSec / 1000)} s/s`;
}

function mfUpdateUi(): void {
  if (!mfScenario) return;
  const sc = mfScenario;
  const st = mfLastState ?? moonfallStateAt(sc, mfSimMs, mfBraked);
  const phase = mfPhaseKey();
  mfPhase.textContent = MF_PHASE_LABEL[phase];
  const activeIdx = MF_PHASE_ORDER.indexOf(phase);
  mfTimeline.querySelectorAll<HTMLLIElement>('li').forEach((li) => {
    const idx = MF_PHASE_ORDER.indexOf(li.dataset.mfPhase as MfPhase);
    const active = idx === activeIdx;
    li.classList.toggle('active', active);
    li.classList.toggle('done', idx >= 0 && idx < activeIdx);
    if (active) li.setAttribute('aria-current', 'step');
    else li.removeAttribute('aria-current');
  });

  const site = `${Math.abs(sc.impactLatDeg).toFixed(1)}°${sc.impactLatDeg >= 0 ? 'N' : 'S'} ${Math.abs(sc.impactLonDeg).toFixed(1)}°${sc.impactLonDeg >= 0 ? 'E' : 'W'}`;
  const contactTide = tideResponseM(R_CONTACT_KM);
  const pausedSuffix = mfPlaying ? '' : ' · paused';
  if (!mfBraked) {
    mfCountdownLabel.textContent = 'Real lunar distance · now';
    mfCountdown.textContent = fmtMfKm(sc.realDistanceKm);
    mfHeroSub.textContent = `Moon orbital speed ${sc.realSpeedKmS.toFixed(2)} km/s · canonical ${sc.targetImpactAngleDeg}° entry`;
  } else if (mfFxTime >= 0) {
    const fx = mfFxTime;
    const fxText = fx < 60 ? `${fx.toFixed(1)}s` : `${Math.floor(fx / 60)}m ${pad2(Math.floor(fx % 60))}s`;
    mfCountdownLabel.textContent = (fx < MF_FX_IMPACT_S ? 'Contact + real-time' : 'Aftermath · real-time') + pausedSuffix;
    mfCountdown.textContent = `T+ ${fxText}`;
    mfHeroSub.textContent = mfPov
      ? (fx < MF_FX_IMPACT_S
          ? 'Impact contact — hypothetical POV feed ends here. Switch to Orbit view to see the aftermath.'
          : 'Aftermath — switch to Orbit view to see the magma ocean and debris disk.')
      : (fx < MF_FX_IMPACT_S
          ? `Moon shattered at ${site} · crust/melt pulse · seismic wave crossing the globe`
          : 'Magma ocean · molten debris disk · vapor/steam pulse · Reset to replay');
  } else {
    const remaining = Math.max(0, sc.impactMs - mfSimMs);
    const rate = `${mfSpeedKey === 'auto' ? 'Auto ' : ''}${mfRateLabel(mfEffectiveMsPerSec())}`;
    mfCountdownLabel.textContent = (phase === 'roche' ? `Tidal stress · time to contact · ${rate}` : `Time to contact · ${rate}`) + pausedSuffix;
    mfCountdown.textContent = fmtMfCountdown(remaining);
    mfHeroSub.textContent =
      phase === 'roche'
        ? `Inside 18,400 km (fluid Roche) · tidal cracks · ${st.speedKmS.toFixed(2)} km/s`
        : `Distance ${fmtMfKm(st.distKm)} · ${st.speedKmS.toFixed(2)} km/s`;
  }
  mfCountdown.classList.toggle('hot', mfBraked && mfFxTime < 0 && (mfLastState?.distKm ?? Infinity) < 30000);

  mfDv.textContent = `−${sc.brakeDvKmS.toFixed(2)} km/s`;
  mfTide.textContent = fmtMfTide(st.tideResponseM);
  const tidePct = Math.max(0, Math.min(100, ((Math.log10(Math.max(st.tideResponseM, 0.1)) - Math.log10(0.2)) / (Math.log10(24000) - Math.log10(0.2))) * 100));
  mfTideBar.style.width = `${tidePct.toFixed(1)}%`;

  mfSetText(mfStats, 'dist', fmtMfKm(st.distKm));
  mfSetText(mfStats, 'speed', `${st.speedKmS.toFixed(2)} km/s`);
  mfSetText(mfStats, 'site', site);
  mfSetText(mfStats, 'tide', fmtMfTide(contactTide));
  mfSetText(mfStats, 'dv', `−${sc.brakeDvKmS.toFixed(2)} km/s`);
  mfSetText(mfStats, 'roche', !mfBraked ? '18,400 km' : mfFxTime >= 0 ? 'Passed' : st.roche ? 'Stressed' : 'Not yet');
  const rocheTile = mfStats.querySelector<HTMLElement>('[data-mf-k="roche"]');
  if (rocheTile) rocheTile.classList.toggle('warn', mfBraked && mfFxTime < 0 && !!mfLastState?.roche);

  mfSetText(mfMetrics, 'realDist', fmtMfKm(sc.realDistanceKm));
  mfSetText(mfMetrics, 'realSpeed', `${sc.realSpeedKmS.toFixed(3)} km/s`);
  mfSetText(mfMetrics, 'dv', `−${sc.brakeDvKmS.toFixed(3)} km/s`);
  mfSetText(mfMetrics, 'angle', `${sc.impactAngleDeg.toFixed(1)}° from vertical`);
  mfSetText(mfMetrics, 'eta', mfBraked && mfFxTime < 0 ? formatDuration(Math.max(0, sc.impactMs - mfSimMs)) : '—');
  mfSetText(mfMetrics, 'impactSpeed', `${sc.impactSpeedKmS.toFixed(2)} km/s`);
  mfSetText(mfMetrics, 'groundSpeed', `${sc.groundSpeedKmS.toFixed(2)} km/s`);
  mfSetText(mfMetrics, 'site', site);
  mfSetText(mfMetrics, 'contactTide', fmtMfTide(contactTide));
  mfSetText(mfMetrics, 'energy', fmtMfMtTnt(formatMassTnt(sc.impactSpeedKmS)));

  mfBrake.disabled = mfBraked;
  mfBrake.textContent = mfBraked ? 'Brake applied' : 'Brake Moon & drop';
  mfPlay.disabled = !mfBraked;
  mfPlay.textContent = mfPlaying ? '❚❚' : '▶';
  mfPlay.setAttribute('aria-label', mfPlaying ? 'Pause simulation' : 'Play simulation');
  mfSpeeds.querySelectorAll<HTMLButtonElement>('button').forEach((b) => {
    b.disabled = !mfBraked || mfFxTime >= 0;
    const active = b.dataset.mfSpeed === mfSpeedKey;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  });
  const autoBtn = mfSpeeds.querySelector<HTMLButtonElement>('button[data-mf-speed="auto"]');
  if (autoBtn && mfSpeedKey === 'auto' && mfBraked && mfFxTime < 0) {
    const label = `Auto · ${mfRateLabel(mfEffectiveMsPerSec())}`;
    autoBtn.title = label;
    autoBtn.setAttribute('aria-label', `Automatic pacing, ${label}`);
  }
  mfCamera.classList.toggle('active', mfAutoCam);
  mfCamera.setAttribute('aria-pressed', String(mfAutoCam));
  mfCamera.disabled = mfPov;
  mfPovBtn.classList.toggle('active', mfPov);
  mfPovBtn.setAttribute('aria-pressed', String(mfPov));
  mfPovBtn.textContent = mfPov ? 'Orbit view' : 'Ground POV';
  mfPovBtn.title = mfPov ? 'Switch to the orbit view' : 'Ground POV: fixed observer at the impact point or nearest land';
  mfPovBtn.setAttribute('aria-label', mfPov ? 'Switch to orbit view' : 'Ground POV — fixed observer on land at the impact point');
  mfPovInfo.hidden = !mfPov;
  mfPovReal.hidden = !mfPov;
  if (mfPov && mfPovObserver) {
    const where = fmtLatLon(mfPovObserver.latDeg, mfPovObserver.lonDeg);
    const terrainLabel = mfPovTerrain ? ` · ${mfPovTerrain.kind} horizon` : '';
    if (mfFxTime >= 0) {
      const contactWhere = mfPovObserver.snapped
        ? `nearest land ${Math.round(mfPovObserver.offsetKm).toLocaleString('en-US')} km from impact`
        : 'at the impact point (ground zero)';
      mfPovInfo.textContent = `Ground POV · ${where} · ${contactWhere}${terrainLabel} — contact; the feed ends here.`;
    } else {
      const [mx, my, mz] = eciToScene(st.r.x, st.r.y, st.r.z);
      const dx = mx - mfPovDir[0];
      const dy = my - mfPovDir[1];
      const dz = mz - mfPovDir[2];
      const distUnits = Math.hypot(dx, dy, dz) || 1;
      const distKm = distUnits * R_EARTH_KM;
      const diam = moonAngularDiameterDeg(distKm);
      const elev = Math.asin(Math.max(-1, Math.min(1, (dx * mfPovDir[0] + dy * mfPovDir[1] + dz * mfPovDir[2]) / distUnits))) / DEG;
      const posLabel = mfPovObserver.snapped
        ? `nearest land ${Math.round(mfPovObserver.offsetKm).toLocaleString('en-US')} km from impact`
        : 'at the impact point (ground zero)';
      const size = diam >= 60 ? `${diam.toFixed(0)}° across` : `${diam.toFixed(1)}° across`;
      const horizon = elev + diam / 2 < 0 ? ' · below horizon' : '';
      mfPovInfo.textContent = `Ground POV · ${where} · ${posLabel}${terrainLabel} · Moon ${size} at ${Math.round(distKm).toLocaleString('en-US')} km${horizon}`;
    }
  }
}

// Smooth auto pacing: rate falls continuously as time-to-contact shrinks; total fall ~22 s for 5 days.
function mfEffectiveMsPerSec(): number {
  const opt = MF_SPEEDS.find((s) => s.key === mfSpeedKey) ?? MF_SPEEDS[0];
  if (opt.msPerSec !== null) return opt.msPerSec;
  if (!mfScenario) return 60_000;
  const remMs = Math.max(0, mfScenario.impactMs - mfSimMs);
  if (mfPov) {
    // POV Auto: ~24 s total, slower final approach so the growing Moon is readable from the ground.
    const remS = remMs / 1000;
    return Math.max(10, Math.pow(remS, 0.75) / 0.24375) * 1000;
  }
  return Math.max(30_000, 2400 * Math.sqrt(remMs));
}

function ensureMfAudio(): void {
  if (!mfSoundOn) return;
  try {
    if (!mfAudioCtx) mfAudioCtx = new AudioContext();
    if (mfAudioCtx.state === 'suspended') void mfAudioCtx.resume();
  } catch {
    mfAudioCtx = null;
  }
}

function getMfBoomBuffer(ctx: AudioContext): AudioBuffer {
  if (mfBoomBuf && mfBoomBuf.sampleRate === ctx.sampleRate) return mfBoomBuf;
  const dur = 4.2;
  const sr = ctx.sampleRate;
  const buf = ctx.createBuffer(1, Math.floor(sr * dur), sr);
  const data = buf.getChannelData(0);
  let brown = 0;
  for (let i = 0; i < data.length; i++) {
    const t = i / sr;
    const env = Math.exp(-t * 1.1);
    const white = Math.random() * 2 - 1;
    brown = brown * 0.985 + white * 0.015;
    const low = Math.sin(2 * Math.PI * (48 - 6 * t) * t) * 0.5;
    data[i] = (brown * 4.5 + low + white * 0.12) * env * 0.82;
  }
  mfBoomBuf = buf;
  return buf;
}

function prepareMfAudio(): void {
  if (!mfSoundOn) return;
  ensureMfAudio();
  if (!mfAudioCtx) return;
  try {
    getMfBoomBuffer(mfAudioCtx);
  } catch {
    /* audio unavailable */
  }
}

function stopMfBoom(): void {
  if (!mfBoomSrc) return;
  try {
    mfBoomSrc.stop();
  } catch {
    /* already stopped */
  }
  mfBoomSrc = null;
}

function playMoonfallBoom(): void {
  if (!mfSoundOn) return;
  try {
    ensureMfAudio();
    const ctx = mfAudioCtx ?? new AudioContext();
    mfAudioCtx = ctx;
    const dur = 4.2;
    const buf = getMfBoomBuffer(ctx);
    const now = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 0.7;
    lp.frequency.setValueAtTime(180, now);
    lp.frequency.exponentialRampToValueAtTime(40, now + 2);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.65, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -3;
    comp.knee.value = 0;
    comp.ratio.value = 20;
    comp.attack.value = 0.001;
    comp.release.value = 0.1;
    src.connect(lp);
    lp.connect(gain);
    gain.connect(comp);
    comp.connect(ctx.destination);
    stopMfBoom();
    mfBoomSrc = src;
    src.onended = () => {
      if (mfBoomSrc === src) mfBoomSrc = null;
    };
    src.start(now);
    src.stop(now + dur);
  } catch {
    /* audio unavailable */
  }
}

function mfDesiredCamera(st: MoonfallState): { target: [number, number, number]; pos: [number, number, number] } {
  const cam = scene.camera;
  const aspect = cam.aspect || 1;
  const tanV = Math.tan((cam.fov * DEG) / 2);
  const tanH = tanV * aspect;
  if (!mfBraked) {
    return { target: [0, 0, 0], pos: [0.6, 1.25, 3.7] };
  }
  const mp = eciToScene(st.r.x, st.r.y, st.r.z);
  const r = Math.hypot(mp[0], mp[1], mp[2]) || 1;
  const nx = mp[0] / r;
  const ny = mp[1] / r;
  const nz = mp[2] / r;
  let sx = nz;
  let sz = -nx;
  const sl = Math.hypot(sx, sz);
  if (sl < 0.05) {
    sx = 1;
    sz = 0;
  } else {
    sx /= sl;
    sz /= sl;
  }
  const minTan = Math.min(tanV, tanH);
  if (mfFxTime >= 0) {
    // Swing around to face the impact hemisphere for the shockwave / ejecta show.
    const mx = nx * 0.9 + sx * 0.44;
    const my = ny * 0.9;
    const mz = nz * 0.9 + sz * 0.44;
    const ml = Math.hypot(mx, my, mz) || 1;
    const D = (1.05 + Math.min(0.7, Math.max(0, mfFxTime) * 0.07)) / (0.86 * minTan);
    return { target: [0, 0, 0], pos: [(mx / ml) * D, (my / ml) * D, (mz / ml) * D] };
  }
  const D = Math.max(3.2, (r / 2 + 1.05) / (0.88 * minTan));
  const mid: [number, number, number] = [mp[0] * 0.5, mp[1] * 0.5, mp[2] * 0.5];
  return { target: mid, pos: [mid[0] + sx * D, mid[1], mid[2] + sz * D] };
}

function mfUpdateCamera(dt: number): void {
  if (mode !== 'moonfall' || !mfScenario || !mfAutoCam || !mfLastState) return;
  const want = mfDesiredCamera(mfLastState);
  const cam = scene.camera;
  const target = scene.controls.target;
  if (mfReducedMotion) {
    const key = mfPhaseKey();
    if (key === mfReducedCamPhase) return;
    mfReducedCamPhase = key;
    cam.position.set(want.pos[0], want.pos[1], want.pos[2]);
    target.set(want.target[0], want.target[1], want.target[2]);
    return;
  }
  const k = 1 - Math.exp(-dt * (mfFxTime >= 0 ? 3.1 : 2.2));
  cam.position.x += (want.pos[0] - cam.position.x) * k;
  cam.position.y += (want.pos[1] - cam.position.y) * k;
  cam.position.z += (want.pos[2] - cam.position.z) * k;
  target.x += (want.target[0] - target.x) * k;
  target.y += (want.target[1] - target.y) * k;
  target.z += (want.target[2] - target.z) * k;
}

function triggerMoonfallImpact(): void {
  if (!mfScenario || mfImpactStarted) return;
  mfImpactStarted = true;
  mfFxTime = 0;
  mfPlaying = true;
  mfSimMs = mfScenario.impactMs;
  const [ix, iy, iz] = eciToScene(mfScenario.impactWorldDir.x, mfScenario.impactWorldDir.y, mfScenario.impactWorldDir.z);
  scene.startMoonfallImpact(ix, iy, iz);
  playMoonfallBoom();
  mfLastUiAt = 0;
}

function updateMoonfall(dt: number): void {
  if (mode !== 'moonfall' || !mfScenario) return;
  if (mfBraked && mfFxTime >= 0) {
    if (mfPlaying) {
      mfFxTime += dt;
      scene.updateMoonfallFx(mfFxTime);
    }
  } else if (mfBraked && mfPlaying && mfSimMs < mfScenario.impactMs) {
    const sp = mfEffectiveMsPerSec();
    mfSimMs = Math.min(mfScenario.impactMs, mfSimMs + dt * sp);
    if (mfSimMs >= mfScenario.impactMs) triggerMoonfallImpact();
  }
  const st = moonfallStateAt(mfScenario, mfSimMs, mfBraked);
  mfLastState = st;
  const [mx, my, mz] = eciToScene(st.r.x, st.r.y, st.r.z);
  if (mfFxTime < 0) {
    const roche = st.roche
      ? Math.max(0, Math.min(1, (ROCHE_LIMIT_KM - st.distKm) / (ROCHE_LIMIT_KM - R_CONTACT_KM)))
      : 0;
    scene.setMoonfallMoon(mx, my, mz, true, roche);
    scene.setMoonfallTide(mx, my, mz, st.visualTideAmp);
  } else {
    scene.setMoonfallMoon(0, 0, 0, false, 0);
    scene.setMoonfallTide(mx, my, mz, st.visualTideAmp * Math.max(0, 1 - mfFxTime * 0.5));
  }
  mfUpdateCamera(dt);
  if (mfPov) mfSyncPovOverlay();
  const now = performance.now();
  if (now - mfLastUiAt > 100) {
    mfLastUiAt = now;
    mfUpdateUi();
  }
}

function mfComputeMfPov(): void {
  if (!mfScenario) {
    mfPovObserver = null;
    mfPovTerrain = null;
    return;
  }
  mfPovObserver = pickMoonfallPovObserver(mfScenario.impactLatDeg, mfScenario.impactLonDeg);
  mfPovTerrain = pickMoonfallPovTerrain(mfPovObserver.latDeg, mfPovObserver.lonDeg);
  const eci = latLonToEciDir(mfPovObserver.latDeg, mfPovObserver.lonDeg, gastRad(mfScenario.impactMs));
  const p = eciToScene(eci.x * R_EARTH_KM, eci.y * R_EARTH_KM, eci.z * R_EARTH_KM);
  const len = Math.hypot(p[0], p[1], p[2]) || 1;
  mfPovDir = [p[0] / len, p[1] / len, p[2] / len];
}

function mfResetScenario(): void {
  stopMfBoom();
  mfScenario = createMoonfallScenario(Date.now());
  mfComputeMfPov();
  mfBraked = false;
  mfPlaying = false;
  mfSimMs = mfScenario.t0Ms;
  mfFxTime = -1;
  mfImpactStarted = false;
  mfSpeedKey = 'auto';
  mfAutoCam = true;
  mfReducedCamPhase = '';
  mfLastState = moonfallStateAt(mfScenario, mfSimMs, false);
  scene.setMoonfallReducedMotion(mfReducedMotion);
  scene.resetMoonfallFx();
  scene.controls.maxDistance = 400;
  scene.focusOnOrigin();
  scene.setMoonfallPov(mfPov, mfPovDir, -1, mfPovTerrain?.code ?? 0, mfPovTerrain?.seed ?? 0);
  mfSyncPovOverlay();
  mfUpdateUi();
}

function setMode(next: ViewMode): void {
  if (mode === next) return;
  const prev = mode;
  const isSb = next === 'sandbox';
  const isMf = next === 'moonfall';
  const isSf = next === 'skyfall';
  const isLive = next === 'live';

  if (prev === 'sandbox') {
    if (!sbTutorial.hidden) closeSbTutorial(false);
    sbCancelNode();
    scene.setSandboxActive(false);
  }
  if (prev === 'moonfall') {
    mfPlaying = false;
    mfPov = false;
    stopMfBoom();
    scene.setMoonfallPov(false);
    scene.setMoonfallActive(false);
    scene.controls.maxDistance = 160;
    mfSyncPovOverlay();
  }
  if (prev === 'skyfall') {
    skyfall.deactivate();
    scene.controls.maxDistance = 160;
  }
  if (prev === 'live' && state.selected >= 0) liveSelectionBeforeSandbox = state.selected;
  if (!isLive) {
    selectSatellite(null);
    detailsEmpty.hidden = true;
    detailsEl.hidden = true;
    setPlaying(false);
  }
  mode = next;
  document.body.classList.toggle('mode-sandbox', isSb);
  document.body.classList.toggle('mode-moonfall', isMf);
  document.body.classList.toggle('mode-skyfall', isSf);
  modeLiveBtn.classList.toggle('active', isLive);
  modeSandboxBtn.classList.toggle('active', isSb);
  modeMoonfallBtn.classList.toggle('active', isMf);
  modeSkyfallBtn.classList.toggle('active', isSf);
  modeLiveBtn.setAttribute('aria-pressed', String(isLive));
  modeSandboxBtn.setAttribute('aria-pressed', String(isSb));
  modeMoonfallBtn.setAttribute('aria-pressed', String(isMf));
  modeSkyfallBtn.setAttribute('aria-pressed', String(isSf));
  brandSub.textContent = isSb
    ? 'Orbital sandbox · Simplified physics'
    : isMf
      ? 'Moonfall · Hypothetical impact'
      : isSf
        ? 'Skyfall · Hypothetical intervention'
        : 'Live orbital traffic · SGP4';
  sbLeft.hidden = !isSb;
  sbPanel.hidden = !isSb;
  mfLeft.hidden = !isMf;
  mfPanel.hidden = !isMf;
  sfLeft.hidden = !isSf;
  sfPanel.hidden = !isSf;
  rightPanelEl.setAttribute(
    'aria-label',
    isSb ? 'Sandbox telemetry' : isMf ? 'Moonfall scenario details' : isSf ? 'Skyfall scenario details' : 'Satellite details',
  );

  if (isSb) {
    scene.setSandboxActive(true);
    scene.setSandboxSite(SB_SITES[sbSiteIndex].lat, SB_SITES[sbSiteIndex].lon);
    if (sbState0) {
      sbUpdateCraft();
    } else {
      sbApplyEditor();
    }
    sbTargetDirty = true;
    lastTargetReq = 0;
    if (sbTargetIndex >= 0) void sbTrackTargetNow();
    sbUpdateControlLocks();
    renderSbNodeUi();
    sbRefreshNodePreview();
    updateChallengeDesc();
    sbRenderChallengeStatus();
    if (sbCraft) sbRenderTelemetry(sbCraft);
  } else if (isMf) {
    mfPov = false;
    scene.setMoonfallActive(true);
    mfResetScenario();
  } else if (isSf) {
    scene.controls.maxDistance = 160;
    scene.focusOnOrigin();
    scene.setSkyfallActive(true);
    skyfall.activate(state.simTime);
  } else {
    scene.controls.maxDistance = 160;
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
  } else {
    sbTargetDirty = true;
  }
  scheduleUrlSync();
}

function setSpeed(v: number): void {
  state.speed = v;
  speedsEl.querySelectorAll<HTMLButtonElement>('button').forEach((b) => b.classList.toggle('active', Number(b.dataset.speed) === v));
  scheduleUrlSync();
}

function bindEvents(): void {
  modeLiveBtn.addEventListener('click', () => setMode('live'));
  modeSandboxBtn.addEventListener('click', () => setMode('sandbox'));
  modeMoonfallBtn.addEventListener('click', () => setMode('moonfall'));
  modeSkyfallBtn.addEventListener('click', () => setMode('skyfall'));
  mfBrake.addEventListener('click', () => {
    if (!mfScenario || mfBraked) return;
    prepareMfAudio();
    mfBraked = true;
    mfPlaying = true;
    mfSimMs = mfScenario.t0Ms;
    mfFxTime = -1;
    mfImpactStarted = false;
    mfSpeedKey = 'auto';
    mfAutoCam = true;
    mfLastUiAt = 0;
    mfUpdateUi();
  });
  mfRestart.addEventListener('click', () => {
    if (mode === 'moonfall') mfResetScenario();
  });
  mfPlay.addEventListener('click', () => {
    if (!mfBraked) return;
    mfPlaying = !mfPlaying;
    if (mfPlaying) ensureMfAudio();
    mfUpdateUi();
  });
  mfSpeeds.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-mf-speed]');
    if (!btn || btn.disabled) return;
    mfSpeedKey = btn.dataset.mfSpeed ?? 'auto';
    mfUpdateUi();
  });
  mfCamera.addEventListener('click', () => {
    mfAutoCam = !mfAutoCam;
    mfUpdateUi();
  });
  mfPovBtn.addEventListener('click', () => {
    if (mode !== 'moonfall' || !mfScenario) return;
    mfPov = !mfPov;
    scene.setMoonfallPov(mfPov, mfPovDir, mfFxTime, mfPovTerrain?.code ?? 0, mfPovTerrain?.seed ?? 0);
    mfSyncPovOverlay();
    mfUpdateUi();
  });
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
  sbChallengeSel.addEventListener('change', updateChallengeDesc);
  sbChallengeStart.addEventListener('click', () => {
    const id = sbSelectedChallenge();
    if (id) sbStartChallenge(id);
    else sbStartFreeFlight();
  });
  sbLead.addEventListener('input', renderSbLeadOut);
  sbNodeAdd.addEventListener('click', sbAddNode);
  sbDvPro.addEventListener('input', sbOnNodeDvInput);
  sbDvNor.addEventListener('input', sbOnNodeDvInput);
  sbNodeWarp.addEventListener('click', sbWarpToNode);
  sbNodeBurn.addEventListener('click', sbExecuteBurn);
  sbNodeCancel.addEventListener('click', sbCancelNode);
  sbTargetSearch.addEventListener('input', () => {
    sbQuery = sbTargetSearch.value;
    sbRenderTargetResults();
  });
  sbTargetSearch.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const first = sbTargetResults.querySelector<HTMLButtonElement>('button[data-i]');
      if (first) first.click();
    } else if (e.key === 'Escape') {
      sbTargetResults.hidden = true;
      sbTargetSearch.blur();
    }
  });
  sbTargetResults.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-i]');
    if (!btn) return;
    const idx = Number(btn.dataset.i);
    sbTargetResults.hidden = true;
    sbQuery = '';
    sbTargetSearch.value = '';
    if (Number.isInteger(idx)) sbSetTarget(idx, false);
  });
  sbModalClose.addEventListener('click', () => {
    sbModal.hidden = true;
  });
  sbModalRetry.addEventListener('click', () => {
    const id = sbChallengeId;
    sbModal.hidden = true;
    if (id) sbStartChallenge(id);
    else sbStartFreeFlight();
  });
  sbTutorialOpen.addEventListener('click', openSbTutorial);
  sbTutBack.addEventListener('click', () => goSbTutorial(-1));
  sbTutNext.addEventListener('click', () => {
    if (sbTutIndex >= SB_TUTORIAL_STEPS.length - 1) closeSbTutorial();
    else goSbTutorial(1);
  });
  sbTutClose.addEventListener('click', () => closeSbTutorial());
  sbTutorial.addEventListener('click', (e) => {
    if (e.target === sbTutorial) closeSbTutorial();
  });
  btnPlay.addEventListener('click', () => setPlaying(!state.playing));
  btnNow.addEventListener('click', () => jumpTo(Date.now()));
  btnShare.addEventListener('click', () => void shareCurrentView());
  btnPickObs.addEventListener('click', () => setPickingObs(!pickingObs));

  speedsEl.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-speed]');
    if (!btn) return;
    const v = Number(btn.dataset.speed);
    if (!Number.isFinite(v) || v <= 0) return;
    setSpeed(v);
  });

  chipsEl.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-cat]');
    if (!btn) return;
    const cat = btn.dataset.cat as Cat | 'all' | 'none';
    state.filter = state.filter === cat && cat !== 'all' ? 'all' : cat;
    if (state.filter === 'none' && state.selected >= 0) selectSatellite(null);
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
    if (!(e.target as HTMLElement).closest?.('.sb-target-wrap')) sbTargetResults.hidden = true;
  });

  btnClose.addEventListener('click', () => selectSatellite(null));
  document.addEventListener('keydown', (e) => {
    if (!sbTutorial.hidden) {
      if (e.key === 'Escape') {
        closeSbTutorial();
        return;
      }
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        goSbTutorial(e.key === 'ArrowRight' ? 1 : -1);
      }
      return;
    }
    if (e.key !== 'Escape') return;
    if (!sbModal.hidden) {
      sbModal.hidden = true;
      return;
    }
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
  const rawDt = Math.min((now - lastFrame) / 1000, 0.5);
  const dt = Math.min(rawDt, 0.1);
  lastFrame = now;

  if (state.playing) {
    const next = state.simTime + dt * 1000 * state.speed;
    if (mode === 'sandbox' && sbNode && next >= sbNode.tMs) {
      state.simTime = sbNode.tMs;
      sbTargetDirty = true;
      setPlaying(false);
    } else {
      state.simTime = next;
    }
  }

  const skyMs =
    mode === 'moonfall' && mfScenario ? mfSimMs : mode === 'skyfall' && skyfall ? skyfall.clockMs : state.simTime;
  const date = new Date(skyMs);
  const gmst = satellite.gstime(date);
  const sp = satellite.sunPos(satellite.jday(date));
  const sunEci = sunEciDirection(sp.rtasc, sp.decl);
  const sunScene = eciToScene(sunEci[0], sunEci[1], sunEci[2]);
  scene.setSky(gmst, sunScene);
  if (mode === 'sandbox') {
    const moon = moonStateAt(state.simTime);
    const [mx, my, mz] = eciToScene(moon.r.x, moon.r.y, moon.r.z);
    scene.setMoonPosition(mx, my, mz);
    sbUpdateCraft();
  } else if (mode === 'moonfall') {
    updateMoonfall(rawDt);
  } else if (mode === 'skyfall') {
    skyfall.update(rawDt);
  }

  if (mode !== 'moonfall' && mode !== 'skyfall' && state.ready && (state.playing || positionsDirty)) requestPositions();

  if (now - lastTimeUi > 100) {
    lastTimeUi = now;
    timeUtc.textContent = fmtUTC(state.simTime);
    timeLocal.textContent = localFmt.format(new Date(state.simTime));
    if (mode === 'sandbox' && sbCraft) {
      sbRenderTelemetry(sbCraft);
      if (sbNode) sbRefreshNodeStatus();
      if (sbChallengeId) {
        if (sbChallengeId !== 'catch-iss') sbCheckChallenge(sbCraft, null, state.simTime);
        sbRenderChallengeStatus();
      }
    }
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

  if (mode === 'sandbox' && sbTargetIndex >= 0) {
    const due = (state.playing && now - lastTargetReq > 150) || (sbTargetDirty && now - lastTargetReq > 60);
    if (due) {
      lastTargetReq = now;
      sbTargetDirty = false;
      void sbTrackTargetNow();
    }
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
  mfBuildUi();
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
  scene.controls.addEventListener('start', () => {
    if (mode === 'moonfall' && mfAutoCam) {
      mfAutoCam = false;
      mfUpdateUi();
    }
  });
  buildChips();

  worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (ev: MessageEvent<WorkerResponse>) => onWorkerMessage(ev.data);
  worker.onerror = (ev) => setLoading(`Worker error: ${ev.message || 'failed to load'}`, 0.6);
  skyfall = new SkyfallController({
    scene,
    getCatalog: () => state.sats,
    requestInit: (tMs, seq) => worker.postMessage({ type: 'skyfallInit', t: tMs, seq } satisfies WorkerRequest),
    onRefreshLive: (tMs) => {
      state.simTime = tMs;
      positionsDirty = true;
      requestPositions(true);
    },
  });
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
