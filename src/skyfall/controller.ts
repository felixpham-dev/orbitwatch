// Skyfall mode controller: owns its own clock, worker-init snapshot, trails and panel DOM.
// Never touches LIVE state.simTime; main.ts wires refresh calls via deps.
import type { OrbitwatchScene } from '../scene.ts';
import type { SatRecord } from '../types.ts';
import type { State } from '../sandbox/physics.ts';
import { eciToScene, EARTH_RADIUS_KM, formatDuration } from '../lib/orbitMath.ts';
import {
  createSkyfallScenario,
  skyfallObjectStateAt,
  skyfallStateAt,
  SKYFALL_DEFAULT_SEED,
  type SkyfallObject,
  type SkyfallScenario,
  type SkyfallState,
} from './sim.ts';
import { selectHeroes, selectSurvivorMarkers, type SkyfallHeroEntry } from './hero.ts';
import type { SkyfallFxPlan } from './fxLayer.ts';

export interface SkyfallInitPayload {
  t: number;
  seq: number;
  states: Float32Array; // n*6: rx,ry,rz,vx,vy,vz ECI km, km/s
  valid: Uint8Array; // n: 1 = usable SGP4 state
}

export interface SkyfallControllerDeps {
  scene: OrbitwatchScene;
  getCatalog: () => SatRecord[];
  requestInit: (tMs: number, seq: number) => void;
  onRefreshLive: (tMs: number) => void;
}

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

const AUTO_TOTAL_S = 42;
const UI_INTERVAL_S = 0.1;
const SCENE_SCALE = 1 / EARTH_RADIUS_KM;
const TRAIL_CAP_DESKTOP = 2800;
const TRAIL_CAP_MOBILE = 1500;
const SUPERSCRIPT = '⁰¹²³⁴⁵⁶⁷⁸⁹';
const ENERGY_CAVEAT = 'order of magnitude (±2–3×) · spread across the upper atmosphere over time — not one explosion.';
const MOONFALL_TEXT = '≈ 10¹⁶× smaller';

type SfPhaseKey = 'catalog' | 'brake' | 'burn' | 'impacts' | 'quiet';
type SpeedKey = 'auto' | '60s' | '10m' | '1h';

const SF_PHASE_ORDER: readonly SfPhaseKey[] = ['catalog', 'brake', 'burn', 'impacts', 'quiet'];
const SF_PHASE_LABEL: Record<SfPhaseKey, string> = {
  catalog: 'Real catalog',
  brake: 'Brake applied',
  burn: 'Sky burns',
  impacts: 'Impacts',
  quiet: 'Quiet orbit',
};

interface SpeedDef {
  key: SpeedKey;
  label: string;
}

const SPEED_DEFS: readonly SpeedDef[] = [
  { key: 'auto', label: 'Auto' },
  { key: '60s', label: '1 min/s' },
  { key: '10m', label: '10 min/s' },
  { key: '1h', label: '1 h/s' },
];

const SPEED_MS_PER_SEC: Record<SpeedKey, number> = {
  auto: 0,
  '60s': 60_000,
  '10m': 600_000,
  '1h': 3_600_000,
};

interface MetricDef {
  key: string;
  label: string;
}

const METRIC_DEFS: readonly MetricDef[] = [
  { key: 'objects', label: 'Catalog tracked' },
  { key: 'valid', label: 'Valid SGP4 states' },
  { key: 'remaining', label: 'Still in orbit' },
  { key: 'reentered', label: 'Re-entered (est.)' },
  { key: 'heroes', label: 'Hero re-entries' },
  { key: 'elapsed', label: 'Simulation time' },
  { key: 'tail', label: 'Last re-entry (model)' },
  { key: 'dv', label: 'Brake Δv (per object)' },
  { key: 'mass', label: 'Catalog mass (est.)' },
  { key: 'survivors', label: 'Surviving debris (est.)' },
  { key: 'energy', label: 'Re-entry energy (est.)' },
  { key: 'moonfall', label: 'vs Moonfall' },
];

const STAT_KEYS = ['tracked', 'active', 'reentered', 'down'] as const;

interface TimelineEntry {
  el: HTMLLIElement;
  phaseIndex: number;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function fmtElapsed(seconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${pad2(m)}m ${pad2(s)}s`;
  if (m > 0) return `${m}m ${pad2(s)}s`;
  return `${s}s`;
}

/** Mass label including the leading ≈ when non-zero (e.g. `≈ 13,000 t`, `0 t`). */
function fmtMassT(kg: number): string {
  if (!Number.isFinite(kg)) return '—';
  if (kg <= 0) return '0 t';
  const tonnes = kg / 1000;
  if (tonnes >= 1000) {
    return `≈ ${(Math.round(tonnes / 1000) * 1000).toLocaleString('en-US')} t`;
  }
  if (tonnes >= 100) {
    return `≈ ${(Math.round(tonnes / 10) * 10).toLocaleString('en-US')} t`;
  }
  if (kg < 1000) return `≈ ${kg >= 10 ? Math.round(kg) : kg.toFixed(1)} kg`;
  return `≈ ${tonnes.toFixed(1)} t`;
}

function superscriptInt(n: number): string {
  const s = String(n);
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '-') out += '⁻';
    else if (ch >= '0' && ch <= '9') out += SUPERSCRIPT[Number(ch)];
    else out += ch;
  }
  return out;
}

/** Scientific notation with `sig` significant digits, e.g. fmtSci(4.68e14, 2) -> `4.7×10¹⁴`. */
function fmtSci(v: number, sig: number): string {
  if (!Number.isFinite(v) || v <= 0) return '—';
  const digits = Math.max(1, Math.floor(Number.isFinite(sig) ? sig : 1));
  let exp = Math.floor(Math.log10(v));
  let mant = v / 10 ** exp;
  const scale = 10 ** (digits - 1);
  const rounded = Math.round(mant * scale) / scale;
  if (rounded >= 10) {
    mant = rounded / 10;
    exp += 1;
  } else {
    mant = rounded;
  }
  return `${mant.toFixed(digits - 1)}×10${superscriptInt(exp)}`;
}

/** One significant digit in kt, locale formatted (e.g. 111.9 -> `100`, 4.7 -> `5`). */
function fmtEnergyKt(kt: number): string {
  if (!Number.isFinite(kt) || kt <= 0) return '—';
  const mag = 10 ** Math.floor(Math.log10(kt));
  const rounded = Math.round(kt / mag) * mag;
  return rounded.toLocaleString('en-US');
}

function fmtDv(kmS: number): string {
  if (!Number.isFinite(kmS)) return '—';
  if (kmS < 1) return `${Math.round(kmS * 1000)} m/s`;
  return `${kmS.toFixed(2)} km/s`;
}

function fmtDvRange(minKmS: number, maxKmS: number): string {
  if (!Number.isFinite(minKmS) || !Number.isFinite(maxKmS) || !(maxKmS > 0) || minKmS > maxKmS) {
    return '—';
  }
  return `${fmtDv(minKmS)}–${fmtDv(maxKmS)}`;
}

function computePhaseKey(sc: SkyfallScenario | null, braked: boolean, st: SkyfallState | null): SfPhaseKey {
  if (!sc || !braked) return 'catalog';
  if (st && st.active === 0) return 'quiet';
  if (st && st.reentered === 0 && st.falling === 0 && st.active > 0) return 'brake';
  if (st && st.active > Math.floor(sc.validCount * 0.05)) return 'burn';
  return 'impacts';
}

export class SkyfallController {
  private readonly deps: SkyfallControllerDeps;

  private readonly phaseEl: HTMLElement;
  private readonly dvEl: HTMLElement;
  private readonly heroLabelEl: HTMLElement;
  private readonly heroValueEl: HTMLElement;
  private readonly heroSubEl: HTMLElement;
  private readonly progressBarEl: HTMLElement;
  private readonly brakeBtn: HTMLButtonElement;
  private readonly resetBtn: HTMLButtonElement;
  private readonly playBtn: HTMLButtonElement;
  private readonly motionBtn: HTMLButtonElement;
  private readonly cameraBtn: HTMLButtonElement;
  private readonly dataNoteEl: HTMLElement;
  private readonly noteEl: HTMLElement;
  private readonly energySubEl: HTMLElement;
  private readonly overpassEl: HTMLElement;
  private readonly mediaQuery: MediaQueryList;
  private readonly timelineItems: TimelineEntry[] = [];
  private readonly statVals = new Map<string, HTMLElement>();
  private readonly metricVals = new Map<string, HTMLElement>();
  private readonly speedBtns = new Map<SpeedKey, HTMLButtonElement>();

  private isActive = false;
  private t0Ms = 0;
  private simMs = 0;
  private braked = false;
  private playing = false;
  private speedKey: SpeedKey = 'auto';
  private autoProgress = 0;
  private animTime = 0;
  private lastState: SkyfallState | null = null;
  private scenario: SkyfallScenario | null = null;
  private validObjs: SkyfallObject[] = [];
  private initSeq = 0;
  private pendingSeq = 0;
  private loadError = false;
  private maxEntryS = 0;
  private endMs = 0;
  private dvRange = '—';
  private trackP: number[] = [0];
  private trackS: number[] = [0];
  private uiAccum = 0;
  private downKg = 0;
  private lastPhaseKey: SfPhaseKey | null = null;
  private motionOverride: boolean | null = null;
  private reducedMotion = false;
  private heroEntries: SkyfallHeroEntry[] = [];
  private heroIndexSet = new Set<number>();
  private fxPlan: SkyfallFxPlan | null = null;
  private mobileSkyfall = false;
  private autoCam = true;
  private camT = 0;
  private finished = false;
  private reducedVisualFrame = -1;

  private heads: Float32Array | null = null;
  private vels: Float32Array | null = null;
  private lengths: Float32Array | null = null;
  private widths: Float32Array | null = null;
  private heats: Float32Array | null = null;
  private alphas: Float32Array | null = null;
  private trailCount = 0;

  constructor(deps: SkyfallControllerDeps) {
    this.deps = deps;
    this.mobileSkyfall = this.isMobileViewport();

    this.phaseEl = $<HTMLElement>('sf-phase');
    this.dvEl = $<HTMLElement>('sf-dv');
    this.heroLabelEl = $<HTMLElement>('sf-hero-label');
    this.heroValueEl = $<HTMLElement>('sf-hero-value');
    this.heroSubEl = $<HTMLElement>('sf-hero-sub');
    this.progressBarEl = $<HTMLElement>('sf-progress-bar');
    this.brakeBtn = $<HTMLButtonElement>('sf-brake');
    this.resetBtn = $<HTMLButtonElement>('sf-reset');
    this.playBtn = $<HTMLButtonElement>('sf-play');
    this.motionBtn = $<HTMLButtonElement>('sf-motion');
    this.cameraBtn = $<HTMLButtonElement>('sf-camera');
    this.dataNoteEl = $<HTMLElement>('sf-data-note');
    this.noteEl = $<HTMLElement>('sf-note');
    this.energySubEl = $<HTMLElement>('sf-energy-sub');
    this.overpassEl = $<HTMLElement>('sf-overpass');

    const speedsEl = $<HTMLElement>('sf-speeds');
    const statsEl = $<HTMLElement>('sf-stats');
    const metricsEl = $<HTMLElement>('sf-metrics');
    const timelineEl = $<HTMLElement>('sf-timeline');

    for (const key of STAT_KEYS) {
      const v = statsEl.querySelector<HTMLElement>(`[data-sf-k="${key}"] .v`);
      if (!v) throw new Error(`Missing element #sf-stats [data-sf-k="${key}"] .v`);
      this.statVals.set(key, v);
    }

    for (const phase of SF_PHASE_ORDER) {
      const el = timelineEl.querySelector<HTMLLIElement>(`li[data-sf-phase="${phase}"]`);
      if (!el) throw new Error(`Missing element #sf-timeline li[data-sf-phase="${phase}"]`);
      this.timelineItems.push({ el, phaseIndex: SF_PHASE_ORDER.indexOf(phase) });
    }

    metricsEl.replaceChildren();
    this.metricVals.clear();
    for (const def of METRIC_DEFS) {
      const tile = document.createElement('div');
      tile.className = 'stat';
      tile.dataset.sfK = def.key;
      const label = document.createElement('span');
      label.className = 'stat-label';
      label.textContent = def.label;
      const value = document.createElement('span');
      value.className = 'stat-value';
      value.textContent = '—';
      tile.append(label, value);
      metricsEl.append(tile);
      this.metricVals.set(def.key, value);
    }

    speedsEl.replaceChildren();
    for (const def of SPEED_DEFS) {
      const btn = document.createElement('button');
      btn.className = 'sf-speed';
      btn.type = 'button';
      btn.dataset.sfSpeed = def.key;
      btn.textContent = def.label;
      btn.disabled = true;
      btn.setAttribute('aria-pressed', String(def.key === this.speedKey));
      if (def.key === this.speedKey) btn.classList.add('active');
      btn.addEventListener('click', () => this.setSpeed(def.key));
      speedsEl.append(btn);
      this.speedBtns.set(def.key, btn);
    }

    this.mediaQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.reducedMotion = this.mediaQuery.matches;
    this.mediaQuery.addEventListener('change', (e) => {
      if (this.motionOverride !== null) return;
      this.reducedMotion = e.matches;
      this.onMotionChanged();
    });

    this.brakeBtn.addEventListener('click', () => this.brake());
    this.resetBtn.addEventListener('click', () => this.reset());
    this.playBtn.addEventListener('click', () => this.togglePlay());
    this.motionBtn.addEventListener('click', () => {
      const next = !this.reducedMotion;
      this.motionOverride = next;
      this.reducedMotion = next;
      this.onMotionChanged();
    });
    this.cameraBtn.addEventListener('click', () => {
      this.autoCam = !this.autoCam;
      if (this.isActive && this.braked) this.syncCamera(0.05);
      this.renderUi();
    });
    this.deps.scene.controls.addEventListener('start', () => {
      if (this.isActive && this.autoCam) {
        this.autoCam = false;
        this.renderUi();
      }
    });
    window.addEventListener('resize', () => {
      this.mobileSkyfall = this.isMobileViewport();
    });

    this.renderUi();
  }

  get clockMs(): number {
    if (!this.scenario || !this.braked) return this.t0Ms;
    return this.simMs;
  }

  get active(): boolean {
    return this.isActive;
  }

  activate(tMs: number): void {
    const t0 = Number.isFinite(tMs) ? tMs : 0;
    this.isActive = true;
    this.t0Ms = t0;
    this.simMs = t0;
    this.braked = false;
    this.playing = false;
    this.speedKey = 'auto';
    this.autoProgress = 0;
    this.animTime = 0;
    this.lastState = null;
    this.scenario = null;
    this.validObjs = [];
    this.loadError = false;
    this.maxEntryS = 0;
    this.endMs = t0;
    this.dvRange = '—';
    this.trackP = [0];
    this.trackS = [0];
    this.uiAccum = 0;
    this.downKg = 0;
    this.trailCount = 0;
    this.autoCam = true;
    this.camT = 0;
    this.finished = false;
    this.reducedVisualFrame = -1;
    this.heroEntries = [];
    this.heroIndexSet.clear();
    this.fxPlan = null;
    this.deps.scene.setSkyfallFxPlan(null);
    this.pendingSeq = ++this.initSeq;
    this.renderUi();
    this.deps.onRefreshLive(t0);
    this.deps.requestInit(t0, this.pendingSeq);
    this.deps.scene.setSkyfallCalm(false);
    this.deps.scene.resetSkyfallCamera();
    this.deps.scene.updateSkyfallCamera(0, 0, this.reducedMotion, 0, true);
  }

  deactivate(): void {
    if (!this.isActive) return;
    this.isActive = false;
    this.pendingSeq++;
    this.playing = false;
    this.braked = false;
    this.scenario = null;
    this.validObjs = [];
    this.lastState = null;
    this.autoCam = true;
    this.camT = 0;
    this.finished = false;
    this.reducedVisualFrame = -1;
    this.fxPlan = null;
    this.heroEntries = [];
    this.heroIndexSet.clear();
    this.deps.scene.setSkyfallFxPlan(null);
    this.deps.scene.resetSkyfallCamera();
    this.syncMotionUi();
    this.deps.scene.setSkyfallActive(false);
    this.deps.scene.focusOnOrigin();
  }

  onWorkerInit(msg: SkyfallInitPayload): void {
    if (!this.isActive || !msg || msg.seq !== this.pendingSeq) return;
    if (this.scenario) return;

    const catalog = this.deps.getCatalog();
    const n = catalog.length;
    const states = msg.states;
    const valid = msg.valid;
    if (
      !states || !valid ||
      states.length !== n * 6 ||
      valid.length !== n ||
      !Number.isFinite(msg.t)
    ) {
      this.loadError = true;
      this.scenario = null;
      this.validObjs = [];
      this.renderUi();
      return;
    }

    const parsed: (State | null)[] = new Array(n);
    for (let i = 0; i < n; i++) {
      if (valid[i] === 1) {
        const o = i * 6;
        parsed[i] = {
          r: { x: states[o], y: states[o + 1], z: states[o + 2] },
          v: { x: states[o + 3], y: states[o + 4], z: states[o + 5] },
        };
      } else {
        parsed[i] = null;
      }
    }

    let sc: SkyfallScenario;
    try {
      sc = createSkyfallScenario(catalog, parsed, msg.t, SKYFALL_DEFAULT_SEED);
    } catch {
      this.loadError = true;
      this.scenario = null;
      this.validObjs = [];
      this.renderUi();
      return;
    }

    this.loadError = false;
    this.scenario = sc;
    this.ensureBuffers(n);
    this.validObjs = sc.objects.filter((o) => o.valid);
    this.mobileSkyfall = this.isMobileViewport();
    this.finished = false;
    this.reducedVisualFrame = -1;
    this.heroEntries = selectHeroes(this.validObjs);
    this.heroIndexSet = new Set(this.heroEntries.map((e) => e.obj.index));
    this.fxPlan = {
      heroes: this.heroEntries.map((e) => {
        const st = skyfallObjectStateAt(e.obj, e.obj.entryMs);
        const pos = eciToScene(st.r.x, st.r.y, st.r.z);
        const vm = Math.hypot(st.v.x, st.v.y, st.v.z) || 1;
        const dir = eciToScene(st.v.x / vm, st.v.y / vm, st.v.z / vm);
        return {
          entryMs: e.obj.entryMs,
          pos,
          dir,
          seed: e.obj.seed,
          fragments: e.fragments,
        };
      }),
      survivors: selectSurvivorMarkers(sc).map((o) => ({
        entryMs: o.entryMs,
        latDeg: o.entryLatDeg,
        lonDeg: o.entryLonDeg,
        seed: o.seed,
      })),
    };
    this.deps.scene.setSkyfallFxPlan(this.fxPlan);
    this.deps.scene.setSkyfallCalm(false);

    let maxEntryS = 0;
    let minDv = Number.POSITIVE_INFINITY;
    let maxDv = 0;
    for (const o of this.validObjs) {
      if (Number.isFinite(o.entryDelayS) && o.entryDelayS > maxEntryS) maxEntryS = o.entryDelayS;
      if (Number.isFinite(o.dvKmS) && o.dvKmS > 0.0005) {
        if (o.dvKmS < minDv) minDv = o.dvKmS;
        if (o.dvKmS > maxDv) maxDv = o.dvKmS;
      }
    }
    this.maxEntryS = maxEntryS;
    this.endMs = this.t0Ms + maxEntryS * 1000;
    if (!Number.isFinite(this.endMs)) this.endMs = this.t0Ms;
    this.dvRange = fmtDvRange(minDv, maxDv);
    this.buildAutoTrack(maxEntryS);
    this.simMs = this.t0Ms;
    this.autoProgress = 0;
    this.lastState = null;
    this.trailCount = 0;
    this.downKg = 0;
    this.uiAccum = 0;
    this.renderUi();
  }

  update(rawDt: number): void {
    if (!this.isActive || !this.scenario || !this.braked) return;
    const dt = Number.isFinite(rawDt) && rawDt > 0 ? rawDt : 0;
    let stopped = false;

    if (this.playing) {
      if (this.speedKey === 'auto') {
        this.autoProgress = Math.min(AUTO_TOTAL_S, this.autoProgress + dt);
        const mappedS = this.autoProgressToElapsedS(this.autoProgress);
        this.simMs = this.t0Ms + mappedS * 1000;
      } else {
        this.simMs += dt * SPEED_MS_PER_SEC[this.speedKey];
      }
      if (!Number.isFinite(this.simMs) || this.simMs > this.endMs) this.simMs = this.endMs;
      if (this.simMs >= this.endMs) {
        this.simMs = this.endMs;
        this.playing = false;
        this.finished = true;
        stopped = true;
      }
      this.uiAccum += dt;
      if (stopped || this.uiAccum >= UI_INTERVAL_S) {
        this.uiAccum = 0;
        this.evaluateSim();
        this.renderUi();
      }
    }
    // Keep wall-clock FX and camera running after the simulation finishes so end-of-run bursts, markers and pullback settle.
    if (this.playing || this.finished) {
      this.animTime += dt;
      if (!this.reducedMotion && this.autoCam) {
        this.camT = Math.min(AUTO_TOTAL_S, this.camT + dt);
      }
    }

    if (this.reducedMotion) {
      this.evaluateReducedVisuals();
      this.deps.scene.updateSkyfallFx(this.reducedVisualSimMs(this.reducedFrameIndex()), this.animTime, true);
    } else {
      this.deps.scene.updateSkyfallFx(this.simMs, this.animTime, false);
    }
    const camStep = this.playing || this.finished || this.reducedMotion ? dt : 0;
    if (this.autoCam) this.syncCamera(camStep);
  }

  private brake(): void {
    const sc = this.scenario;
    if (!sc || this.braked || sc.validCount === 0) return;
    this.braked = true;
    this.playing = true;
    this.finished = false;
    this.reducedVisualFrame = -1;
    this.simMs = this.t0Ms;
    this.autoProgress = 0;
    this.animTime = 0;
    this.downKg = 0;
    this.trailCount = 0;
    this.uiAccum = 0;
    this.lastState = null;
    this.camT = 0;
    this.deps.scene.setSkyfallCalm(false);
    this.deps.scene.setSkyfallLivePointsVisible(false);
    if (this.simMs >= this.endMs) {
      this.simMs = this.endMs;
      this.playing = false;
      this.finished = true;
    }
    this.evaluateSim();
    this.renderUi();
    if (this.reducedMotion) this.evaluateReducedVisuals(true);
    this.syncCamera(0.05);
  }

  private reset(): void {
    if (!this.scenario) return;
    this.braked = false;
    this.playing = false;
    this.speedKey = 'auto';
    this.simMs = this.t0Ms;
    this.autoProgress = 0;
    this.animTime = 0;
    this.lastState = null;
    this.downKg = 0;
    this.trailCount = 0;
    this.uiAccum = 0;
    this.autoCam = true;
    this.camT = 0;
    this.finished = false;
    this.reducedVisualFrame = -1;
    this.deps.scene.setSkyfallCalm(false);
    this.deps.scene.resetSkyfallFx();
    this.deps.scene.setSkyfallFxPlan(this.fxPlan);
    this.deps.scene.focusOnOrigin();
    this.deps.scene.resetSkyfallCamera();
    this.deps.scene.updateSkyfallCamera(0, 0, this.reducedMotion, 0, true);
    this.deps.onRefreshLive(this.t0Ms);
    this.renderUi();
  }

  private togglePlay(): void {
    const sc = this.scenario;
    if (!sc || !this.braked || this.isEmpty()) return;
    if (this.playing) {
      this.playing = false;
      this.finished = false;
      this.uiAccum = 0;
      this.evaluateSim();
      this.renderUi();
    } else {
      if (this.simMs >= this.endMs) {
        this.simMs = this.endMs;
        this.playing = false;
        this.renderUi();
        return;
      }
      this.playing = true;
      this.finished = false;
      this.uiAccum = 0;
      this.renderUi();
    }
  }

  private setSpeed(key: SpeedKey): void {
    if (!this.scenario || !this.braked || this.isEmpty()) return;
    if (key === this.speedKey) return;
    if (key === 'auto') {
      const elapsedS = (this.simMs - this.t0Ms) / 1000;
      this.autoProgress = this.elapsedSToAutoProgress(elapsedS);
    }
    this.speedKey = key;
    this.uiAccum = 0;
    this.evaluateSim();
    this.renderUi();
  }

  private isEmpty(): boolean {
    return this.braked && this.lastState !== null && this.lastState.active === 0;
  }

  private ensureBuffers(capacity: number): void {
    const cap = Number.isFinite(capacity) && capacity > 0 ? Math.floor(capacity) : 0;
    if (this.heads && this.heads.length === cap * 3) return;
    this.heads = new Float32Array(cap * 3);
    this.vels = new Float32Array(cap * 3);
    this.lengths = new Float32Array(cap);
    this.widths = new Float32Array(cap);
    this.heats = new Float32Array(cap);
    this.alphas = new Float32Array(cap);
  }

  private buildAutoTrack(maxEntryS: number): void {
    const ps: number[] = [0];
    const ss: number[] = [0];
    const candidates: ReadonlyArray<readonly [number, number]> = [
      [24, Math.min(maxEntryS, 3000)],
      [34, Math.min(maxEntryS, 19000)],
      [42, maxEntryS],
    ];
    for (const [p, s] of candidates) {
      if (!Number.isFinite(s) || s <= ss[ss.length - 1]) continue;
      ps.push(p);
      ss.push(s);
    }
    this.trackP = ps;
    this.trackS = ss;
  }

  private autoProgressToElapsedS(progress: number): number {
    const ps = this.trackP;
    const ss = this.trackS;
    const n = ps.length;
    if (n === 0) return 0;
    const p = Number.isFinite(progress) ? Math.max(0, Math.min(AUTO_TOTAL_S, progress)) : 0;
    if (n === 1 || p <= ps[0]) return ss[0];
    if (p >= ps[n - 1]) return ss[n - 1];
    for (let i = 1; i < n; i++) {
      if (p <= ps[i]) {
        const span = ps[i] - ps[i - 1];
        const t = span > 0 ? (p - ps[i - 1]) / span : 0;
        const s = ss[i - 1] + (ss[i] - ss[i - 1]) * t;
        return Number.isFinite(s) ? s : ss[n - 1];
      }
    }
    return ss[n - 1];
  }

  private elapsedSToAutoProgress(elapsedS: number): number {
    const ps = this.trackP;
    const ss = this.trackS;
    const n = ps.length;
    if (n === 0) return 0;
    const maxS = ss[n - 1];
    const s = Number.isFinite(elapsedS) ? Math.max(0, Math.min(maxS, elapsedS)) : 0;
    if (n === 1 || s <= ss[0]) return ps[0];
    if (s >= maxS) return ps[n - 1];
    for (let i = 1; i < n; i++) {
      if (s <= ss[i]) {
        const span = ss[i] - ss[i - 1];
        const t = span > 0 ? (s - ss[i - 1]) / span : 0;
        const p = ps[i - 1] + (ps[i] - ps[i - 1]) * t;
        return Number.isFinite(p) ? Math.max(0, Math.min(AUTO_TOTAL_S, p)) : 0;
      }
    }
    return ps[n - 1];
  }

  private evaluateSim(): void {
    const sc = this.scenario;
    if (!sc || !this.braked) return;
    // shortcut: full-catalog two-body resample at 10 Hz on the main thread; move to worker/sampled buffers if D3 budgets need it.
    const st = skyfallStateAt(sc, this.simMs);
    this.lastState = st;
    const objs = st.objects;
    const vobjs = this.validObjs;
    const count = Math.min(objs.length, vobjs.length);
    let downKg = 0;
    for (let j = 0; j < count; j++) {
      if (objs[j].status === 'reentered') downKg += vobjs[j].survivorMassKg;
    }
    this.downKg = Math.min(sc.survivorMassKg, downKg);
    if (!this.reducedMotion) this.fillTrailsFromState(st);
  }

  private fillTrailsFromState(st: SkyfallState): void {
    const sc = this.scenario;
    if (!sc) return;
    const heads = this.heads;
    const vels = this.vels;
    const lengths = this.lengths;
    const widths = this.widths;
    const heats = this.heats;
    const alphas = this.alphas;
    if (!heads || !vels || !lengths || !widths || !heats || !alphas) {
      this.trailCount = 0;
      return;
    }
    let k = 0;
    const objs = st.objects;
    const vobjs = this.validObjs;
    const count = Math.min(objs.length, vobjs.length);
    const cap = this.mobileSkyfall ? TRAIL_CAP_MOBILE : TRAIL_CAP_DESKTOP;
    const threshold = cap / Math.max(1, sc.validCount);
    for (let j = 0; j < count; j++) {
      const so = objs[j];
      if (so.status !== 'falling') continue;
      const obj = vobjs[j];
      const keep =
        this.heroIndexSet.has(obj.index) ||
        (Math.imul(obj.index + 1, 0x9e3779b1) >>> 0) / 4294967296 < threshold;
      if (!keep) continue;
      const o3 = k * 3;
      const r = so.r;
      const v = so.v;
      heads[o3] = r.x * SCENE_SCALE;
      heads[o3 + 1] = r.z * SCENE_SCALE;
      heads[o3 + 2] = -r.y * SCENE_SCALE;
      const vmag = Math.hypot(v.x, v.y, v.z);
      const inv = Number.isFinite(vmag) && vmag > 0 ? 1 / vmag : 0;
      vels[o3] = v.x * inv;
      vels[o3 + 1] = v.z * inv;
      vels[o3 + 2] = -v.y * inv;
      const rawF = so.frac;
      const f = Number.isFinite(rawF) ? Math.max(0, Math.min(1, rawF)) : 0;
      const fadeIn = Math.min(1, f / 0.04);
      lengths[k] = 0.035 + 0.085 * f;
      widths[k] = 0.0035 + 0.0045 * f;
      heats[k] = 0.2 + 0.8 * f;
      alphas[k] = fadeIn * (0.1 + 0.3 * f);
      k++;
    }
    this.trailCount = k;
    this.pushTrails();
  }

  private isMobileViewport(): boolean {
    return (
      (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches) ||
      window.innerWidth <= 860
    );
  }

  private reducedVisualSimMs(frame: number): number {
    if (!this.scenario) return this.t0Ms;
    if (frame <= 0) return this.t0Ms;
    if (frame >= 2) return this.endMs;
    return Math.min(this.endMs, this.t0Ms + this.autoProgressToElapsedS(22) * 1000);
  }

  private evaluateReducedVisuals(force = false): void {
    if (!this.scenario || !this.braked || !this.reducedMotion) return;
    const frame = this.reducedFrameIndex();
    if (!force && frame === this.reducedVisualFrame) return;
    this.reducedVisualFrame = frame;
    const st = skyfallStateAt(this.scenario, this.reducedVisualSimMs(frame));
    this.fillTrailsFromState(st);
  }

  private onMotionChanged(): void {
    this.syncMotionUi();
    if (!this.isActive || !this.braked || !this.scenario) return;
    this.reducedVisualFrame = -1;
    if (this.reducedMotion) {
      this.evaluateReducedVisuals(true);
      this.deps.scene.updateSkyfallFx(this.reducedVisualSimMs(this.reducedFrameIndex()), this.animTime, true);
    } else {
      this.evaluateSim();
      this.deps.scene.updateSkyfallFx(this.simMs, this.animTime, false);
    }
    if (this.autoCam) this.syncCamera(0.05);
  }

  private pushTrails(): void {
    if (!this.isActive || !this.braked) return;
    const heads = this.heads;
    const vels = this.vels;
    const lengths = this.lengths;
    const widths = this.widths;
    const heats = this.heats;
    const alphas = this.alphas;
    if (!heads || !vels || !lengths || !widths || !heats || !alphas) return;
    this.deps.scene.setSkyfallTrails(
      heads,
      vels,
      lengths,
      widths,
      heats,
      alphas,
      this.trailCount,
      this.reducedMotion ? 0 : this.animTime,
    );
  }

  private reducedFrameIndex(): number {
    const phaseKey = computePhaseKey(this.scenario, this.braked, this.lastState);
    if (phaseKey === 'catalog') return 0;
    if (phaseKey === 'quiet') return 2;
    return 1;
  }

  private syncCamera(step: number, immediate = false): void {
    if (!this.isActive || !this.scenario || !this.braked || !this.autoCam) return;
    this.deps.scene.updateSkyfallCamera(
      this.camT,
      step,
      this.reducedMotion,
      this.reducedFrameIndex(),
      immediate,
    );
  }

  private syncMotionUi(): void {
    this.motionBtn.classList.toggle('active', this.reducedMotion);
    this.motionBtn.setAttribute('aria-pressed', String(this.reducedMotion));
    document.body.classList.toggle('sf-reduced-motion', this.isActive && this.reducedMotion);
  }

  private applyTimeline(key: SfPhaseKey): void {
    const activeIdx = SF_PHASE_ORDER.indexOf(key);
    for (const item of this.timelineItems) {
      const active = item.phaseIndex === activeIdx;
      item.el.classList.toggle('active', active);
      item.el.classList.toggle('done', item.phaseIndex < activeIdx);
      if (active) item.el.setAttribute('aria-current', 'step');
      else item.el.removeAttribute('aria-current');
    }
  }

  private setStat(key: string, value: string): void {
    const el = this.statVals.get(key);
    if (el) el.textContent = value;
  }

  private setMetric(key: string, value: string): void {
    const el = this.metricVals.get(key);
    if (el) el.textContent = value;
  }

  private renderUi(): void {
    const sc = this.scenario;
    const braked = this.braked;
    const st = braked ? this.lastState : null;
    const empty = braked && st !== null && st.active === 0;
    const validCount = sc ? sc.validCount : 0;
    const objectCount = sc ? sc.objectCount : 0;
    const activeCount = st ? st.active : sc ? sc.validCount : 0;
    const reenteredCount = st ? st.reentered : 0;

    const phaseKey = computePhaseKey(sc, braked, st);
    if (phaseKey !== this.lastPhaseKey) {
      this.phaseEl.textContent = SF_PHASE_LABEL[phaseKey];
      this.lastPhaseKey = phaseKey;
      this.applyTimeline(phaseKey);
      if (this.isActive) this.deps.scene.setSkyfallCalm(phaseKey === 'quiet');
    }

    let heroLabel: string;
    let heroValue: string;
    let heroSub: string;
    let pct = 0;
    if (!sc) {
      heroLabel = 'Loading real catalog';
      heroValue = '—';
      heroSub = this.loadError ? 'Could not build the scenario.' : 'Propagating real SGP4 orbits…';
    } else if (!braked) {
      heroLabel = 'In orbit · real catalog';
      heroValue = objectCount.toLocaleString('en-US');
      heroSub = 'Real SGP4 orbits frozen at this moment. The brake is hypothetical and has not been applied.';
    } else if (st && st.active === 0) {
      heroLabel = 'Quiet orbit';
      heroValue = '0';
      heroSub = '0 in orbit · Earth still here. The last streaks have faded.';
      pct = 100;
    } else {
      const act = st ? st.active : validCount;
      const reent = st ? st.reentered : 0;
      const elapsedS = st ? st.elapsedS : 0;
      heroLabel = 'Still in orbit';
      heroValue = Number.isFinite(act) ? act.toLocaleString('en-US') : '—';
      heroSub = `Simulation time T+ ${fmtElapsed(elapsedS)} · ${reent.toLocaleString('en-US')} re-entered (est.)${this.playing ? '' : ' · paused'}`;
      const rawPct = (reent / Math.max(1, validCount)) * 100;
      pct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : 0;
    }
    this.heroLabelEl.textContent = heroLabel;
    this.heroValueEl.textContent = heroValue;
    this.heroSubEl.textContent = heroSub;
    this.progressBarEl.style.width = `${pct.toFixed(1)}%`;

    this.setStat('tracked', sc ? objectCount.toLocaleString('en-US') : '—');
    this.setStat('active', sc ? activeCount.toLocaleString('en-US') : '—');
    this.setStat('reentered', sc ? reenteredCount.toLocaleString('en-US') : '—');
    this.setStat('down', !sc ? '—' : braked ? fmtMassT(this.downKg) : '0 t');

    const elapsedS = st ? st.elapsedS : 0;
    this.setMetric('objects', sc ? objectCount.toLocaleString('en-US') : '—');
    this.setMetric(
      'valid',
      sc ? `${validCount.toLocaleString('en-US')} / ${objectCount.toLocaleString('en-US')}` : '—',
    );
    this.setMetric('remaining', sc ? activeCount.toLocaleString('en-US') : '—');
    this.setMetric('reentered', sc ? reenteredCount.toLocaleString('en-US') : '—');
    if (!sc) {
      this.setMetric('heroes', '—');
    } else if (!braked) {
      this.setMetric('heroes', `0 / ${this.heroEntries.length}`);
    } else {
      let heroDown = 0;
      if (empty) {
        heroDown = this.heroEntries.length;
      } else {
        for (const e of this.heroEntries) {
          if (e.obj.entryMs <= this.simMs) heroDown++;
        }
      }
      this.setMetric('heroes', `${heroDown} / ${this.heroEntries.length}`);
    }
    this.setMetric('elapsed', sc ? `T+ ${fmtElapsed(braked ? elapsedS : 0)}` : '—');
    this.setMetric('tail', sc ? formatDuration(this.maxEntryS * 1000) : '—');
    const dvText = sc ? this.dvRange : '—';
    this.setMetric('dv', dvText);
    this.dvEl.textContent = dvText;
    this.setMetric('mass', sc ? fmtMassT(sc.totalMassKg) : '—');
    this.setMetric('survivors', sc ? fmtMassT(sc.survivorMassKg) : '—');
    if (sc) {
      const kt = fmtEnergyKt(sc.energyKtTnt);
      this.setMetric('energy', kt === '—' ? '—' : `≈ ${kt} kt TNT`);
    } else {
      this.setMetric('energy', '—');
    }
    this.setMetric('moonfall', MOONFALL_TEXT);

    if (sc) {
      const sci = fmtSci(sc.totalEnergyJ, 2);
      this.energySubEl.textContent = sci === '—' ? ENERGY_CAVEAT : `≈ ${sci} J · ${ENERGY_CAVEAT}`;
    } else {
      this.energySubEl.textContent = ENERGY_CAVEAT;
    }

    if (!sc || !braked) {
      this.overpassEl.textContent = 'Passes unavailable in Skyfall — the scenario hides overhead and pass predictions.';
    } else if (empty) {
      this.overpassEl.textContent = '0 in orbit · Earth still here. Passes unavailable — satellites are no longer in stable orbit.';
    } else {
      this.overpassEl.textContent = '0 overhead · passes unavailable — satellites are no longer in stable orbit.';
    }

    if (!sc) {
      this.dataNoteEl.hidden = true;
      this.noteEl.hidden = true;
    } else {
      if (sc.invalidCount > 0) {
        this.dataNoteEl.textContent = `${sc.validCount.toLocaleString('en-US')} of ${sc.objectCount.toLocaleString('en-US')} catalog records have a usable SGP4 state at this moment; invalid states are excluded from re-entry counts.`;
        this.dataNoteEl.hidden = false;
      } else {
        this.dataNoteEl.hidden = true;
      }
      this.noteEl.hidden = false;
    }

    this.brakeBtn.disabled = !sc || braked || sc.validCount === 0;
    this.brakeBtn.textContent = braked ? 'Braking complete' : 'Brake all satellites';
    this.resetBtn.disabled = !sc;
    this.cameraBtn.disabled = !sc;
    this.cameraBtn.classList.toggle('active', this.autoCam);
    this.cameraBtn.setAttribute('aria-pressed', String(this.autoCam));
    this.playBtn.disabled = !sc || !braked || empty;
    this.playBtn.textContent = this.playing ? '❚❚' : '▶';
    this.playBtn.setAttribute('aria-label', this.playing ? 'Pause simulation' : 'Play simulation');
    const speedsDisabled = !sc || !braked || empty;
    for (let i = 0; i < SPEED_DEFS.length; i++) {
      const def = SPEED_DEFS[i];
      const btn = this.speedBtns.get(def.key);
      if (!btn) continue;
      btn.disabled = speedsDisabled;
      const active = def.key === this.speedKey;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
    this.syncMotionUi();
  }
}
