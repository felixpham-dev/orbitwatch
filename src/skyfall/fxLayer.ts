import * as THREE from 'three';
import { latLonToEarthLocal } from '../lib/orbitMath.ts';

// GPU point-sprite FX layer for SKYFALL D3: hero re-entry burst flashes in
// scene (ECI) coords and sparse survivor markers in Earth-local coords.
// Additive linear HDR; scene bloom / OutputPass tonemap downstream, so no
// tonemapping or color-space conversion here (same conventions as trailLayer).
//
// shortcut: fixed pools (128 world sprites, 16 survivor markers); growing
// beyond them requires a new layer. Bursts are precomputed per hero at
// setPlan time so update() does no per-frame allocation (just a small loop).
// shortcut: fragment lifetimes (1.5–2.4 s wall) are compressed for the 42 s auto
// pacing so the quiet frame stays clean; lengthen to the research 10–25 s / 3–8 s
// if a real-time mode is added.

/** One hero re-entry burst definition (scene coords, Earth radii). */
export interface SkyfallHeroFx {
  entryMs: number;
  pos: [number, number, number];
  dir: [number, number, number];
  seed: number;
  fragments: number;
}

/** One surviving event marker definition (Earth lat/lon degrees). */
export interface SkyfallSurvivorFx {
  entryMs: number;
  latDeg: number;
  lonDeg: number;
  seed: number;
}

/** Per-episode FX plan handed to {@link SkyfallFxLayer.setPlan}. */
export interface SkyfallFxPlan {
  heroes: readonly SkyfallHeroFx[];
  survivors: readonly SkyfallSurvivorFx[];
}

/** Options for {@link SkyfallFxLayer}. */
export interface SkyfallFxOptions {
  mobile?: boolean;
}

const WORLD_CAP = 128;
const EARTH_CAP = 16;
const MAX_HEROES = 16;
const MAX_SURVIVORS = 16;
const STAGGER_S = 0.35;
const LEADER_LIFE = 0.35;
const SURVIVOR_RADIUS = 1.006;
const SURVIVOR_SIZE = 0.052;
const TAU = Math.PI * 2;

const WORLD_VERT = /* glsl */ `
  attribute float aSize;
  attribute float aHeat;
  attribute float aAlpha;

  uniform float uViewportH;
  uniform float uMaxPx;

  varying float vHeat;
  varying float vAlpha;

  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    float px = aSize * uViewportH * projectionMatrix[1][1] * 0.5 / max(-mv.z, 0.05);
    gl_PointSize = clamp(px, 1.0, uMaxPx);
    vHeat = aHeat;
    vAlpha = aAlpha;
  }
`;

const WORLD_FRAG = /* glsl */ `
  varying float vHeat;
  varying float vAlpha;

  void main() {
    vec2 q = gl_PointCoord * 2.0 - 1.0;
    float r2 = dot(q, q);
    if (r2 > 1.0) discard;
    float core = exp(-7.0 * r2);
    float halo = exp(-2.0 * r2);
    float hot = clamp(vHeat, 0.0, 1.0);
    vec3 warm = mix(vec3(1.0, 0.45, 0.10), vec3(1.0, 0.92, 0.80), hot);
    vec3 col = warm * (core * 1.5 + halo * 0.42) * vAlpha;
    col += vec3(1.0, 0.92, 0.80) * core * core * 0.35 * hot * vAlpha;
    gl_FragColor = vec4(clamp(col, 0.0, 3.0), 1.0);
  }
`;

const EARTH_VERT = /* glsl */ `
  attribute float aAlpha;

  uniform float uViewportH;
  uniform float uSize;
  uniform float uMinPx;
  uniform float uMaxPx;

  varying float vAlpha;

  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    float px = uSize * uViewportH * projectionMatrix[1][1] * 0.5 / max(-mv.z, 0.05);
    gl_PointSize = clamp(px, uMinPx, uMaxPx);
    vAlpha = aAlpha;
  }
`;

const EARTH_FRAG = /* glsl */ `
  varying float vAlpha;

  void main() {
    vec2 q = gl_PointCoord * 2.0 - 1.0;
    float r = length(q);
    if (r > 1.0) discard;
    float ring = exp(-40.0 * (r - 0.62) * (r - 0.62));
    float dotc = exp(-14.0 * r * r);
    float mask = smoothstep(1.0, 0.85, r);
    vec3 col = vec3(1.0, 0.82, 0.55) * (ring * 1.15 + dotc * 1.25) * vAlpha * mask;
    gl_FragColor = vec4(clamp(col, 0.0, 3.0), 1.0);
  }
`;

interface BurstSprite {
  sx: number;
  sy: number;
  sz: number;
  dx: number;
  dy: number;
  dz: number;
  size0: number;
  size1: number;
  heat: number;
  life: number;
  phase: number;
  bright: number;
}

interface HeroRecord {
  entryMs: number;
  leader: BurstSprite;
  frags: BurstSprite[];
  fired: boolean;
  bornS: number;
}

interface SurvivorRecord {
  entryMs: number;
  pos: [number, number, number];
  seed: number;
  seen: boolean;
  seenS: number;
}

function lcg(seed: number): () => number {
  let s = (Math.floor(Number.isFinite(seed) ? seed : 0) ^ 0x9e3779b9) >>> 0;
  s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function markRange(attr: THREE.BufferAttribute, elements: number): void {
  attr.clearUpdateRanges();
  attr.addUpdateRange(0, elements);
  attr.needsUpdate = true;
}

/** World: hero re-entry bursts (ECI scene coords). Earth: survivor markers (Earth-local). */
export class SkyfallFxLayer {
  readonly worldPoints: THREE.Points;
  readonly earthPoints: THREE.Points;

  private readonly worldGeometry: THREE.BufferGeometry;
  private readonly earthGeometry: THREE.BufferGeometry;
  private readonly worldMaterial: THREE.ShaderMaterial;
  private readonly earthMaterial: THREE.ShaderMaterial;

  private readonly worldPos = new Float32Array(WORLD_CAP * 3);
  private readonly worldSize = new Float32Array(WORLD_CAP);
  private readonly worldHeat = new Float32Array(WORLD_CAP);
  private readonly worldAlpha = new Float32Array(WORLD_CAP);
  private readonly worldPosAttr: THREE.BufferAttribute;
  private readonly worldSizeAttr: THREE.BufferAttribute;
  private readonly worldHeatAttr: THREE.BufferAttribute;
  private readonly worldAlphaAttr: THREE.BufferAttribute;

  private readonly earthPos = new Float32Array(EARTH_CAP * 3);
  private readonly earthAlpha = new Float32Array(EARTH_CAP);
  private readonly earthPosAttr: THREE.BufferAttribute;
  private readonly earthAlphaAttr: THREE.BufferAttribute;

  private heroes: HeroRecord[] = [];
  private survivors: SurvivorRecord[] = [];
  private prevSimMs: number | null = null;

  constructor(opts: SkyfallFxOptions = {}) {
    const mobile = opts.mobile === true;

    const mkWa = (array: Float32Array, itemSize: number): THREE.BufferAttribute => {
      const attr = new THREE.BufferAttribute(array, itemSize);
      attr.setUsage(THREE.DynamicDrawUsage);
      return attr;
    };

    this.worldPosAttr = mkWa(this.worldPos, 3);
    this.worldSizeAttr = mkWa(this.worldSize, 1);
    this.worldHeatAttr = mkWa(this.worldHeat, 1);
    this.worldAlphaAttr = mkWa(this.worldAlpha, 1);

    const worldGeometry = new THREE.BufferGeometry();
    worldGeometry.setAttribute('position', this.worldPosAttr);
    worldGeometry.setAttribute('aSize', this.worldSizeAttr);
    worldGeometry.setAttribute('aHeat', this.worldHeatAttr);
    worldGeometry.setAttribute('aAlpha', this.worldAlphaAttr);
    worldGeometry.setDrawRange(0, 0);

    this.worldMaterial = new THREE.ShaderMaterial({
      vertexShader: WORLD_VERT,
      fragmentShader: WORLD_FRAG,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      depthTest: true,
      uniforms: {
        uViewportH: { value: 1080 },
        uMaxPx: { value: mobile ? 28 : 48 },
      },
    });
    this.worldPoints = new THREE.Points(worldGeometry, this.worldMaterial);
    this.worldPoints.frustumCulled = false;
    this.worldPoints.visible = false;
    this.worldGeometry = worldGeometry;

    this.earthPosAttr = mkWa(this.earthPos, 3);
    this.earthAlphaAttr = mkWa(this.earthAlpha, 1);

    const earthGeometry = new THREE.BufferGeometry();
    earthGeometry.setAttribute('position', this.earthPosAttr);
    earthGeometry.setAttribute('aAlpha', this.earthAlphaAttr);
    earthGeometry.setDrawRange(0, 0);

    this.earthMaterial = new THREE.ShaderMaterial({
      vertexShader: EARTH_VERT,
      fragmentShader: EARTH_FRAG,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      depthTest: true,
      uniforms: {
        uViewportH: { value: 1080 },
        uSize: { value: SURVIVOR_SIZE },
        uMinPx: { value: 4 },
        uMaxPx: { value: mobile ? 20 : 24 },
      },
    });
    this.earthPoints = new THREE.Points(earthGeometry, this.earthMaterial);
    this.earthPoints.frustumCulled = false;
    this.earthPoints.visible = false;
    this.earthGeometry = earthGeometry;
  }

  setPlan(plan: SkyfallFxPlan | null): void {
    const heroes: HeroRecord[] = [];
    const survivors: SurvivorRecord[] = [];

    if (plan) {
      for (const h of plan.heroes) {
        if (heroes.length >= MAX_HEROES) break;
        if (!h || !Number.isFinite(h.entryMs)) continue;
        const p = h.pos;
        const d = h.dir;
        if (
          !p ||
          !Number.isFinite(p[0]) ||
          !Number.isFinite(p[1]) ||
          !Number.isFinite(p[2]) ||
          !d ||
          !Number.isFinite(d[0]) ||
          !Number.isFinite(d[1]) ||
          !Number.isFinite(d[2])
        ) {
          continue;
        }
        let dl = Math.hypot(d[0], d[1], d[2]);
        let dirX = d[0];
        let dirY = d[1];
        let dirZ = d[2];
        if (!Number.isFinite(dl) || dl < 1e-9) {
          dirX = 0;
          dirY = 1;
          dirZ = 0;
          dl = 1;
        }
        dirX /= dl;
        dirY /= dl;
        dirZ /= dl;
        const seed = Number.isFinite(h.seed) ? h.seed : 0;
        const nFrag = Number.isFinite(h.fragments)
          ? Math.min(7, Math.max(1, Math.floor(h.fragments)))
          : 3;
        heroes.push(buildHero(h.entryMs, p[0], p[1], p[2], dirX, dirY, dirZ, seed, nFrag));
      }
      for (const s of plan.survivors) {
        if (survivors.length >= MAX_SURVIVORS) break;
        if (
          !s ||
          !Number.isFinite(s.entryMs) ||
          !Number.isFinite(s.latDeg) ||
          !Number.isFinite(s.lonDeg)
        ) {
          continue;
        }
        survivors.push({
          entryMs: s.entryMs,
          pos: latLonToEarthLocal(s.latDeg, s.lonDeg, SURVIVOR_RADIUS),
          seed: Number.isFinite(s.seed) ? s.seed : 0,
          seen: false,
          seenS: 0,
        });
      }
    }

    this.heroes = heroes;
    this.survivors = survivors;
    this.resetRuntime();
  }

  clear(): void {
    this.resetRuntime();
  }

  update(simMs: number, animTimeS: number, reduced: boolean): void {
    const sim = Number.isFinite(simMs) ? simMs : 0;
    const anim = Number.isFinite(animTimeS) ? animTimeS : 0;
    if (this.prevSimMs !== null && sim < this.prevSimMs) {
      this.resetRuntime();
    }

    // --- Hero triggers ---
    let stagger = 0;
    for (const h of this.heroes) {
      if (h.fired) continue;
      const due =
        sim >= h.entryMs && (this.prevSimMs === null ? h.entryMs <= sim : h.entryMs > this.prevSimMs);
      if (!due) continue;
      h.fired = true;
      if (reduced) {
        h.bornS = Number.NEGATIVE_INFINITY;
        continue;
      }
      h.bornS = anim + stagger * STAGGER_S;
      stagger++;
    }

    // --- World emission ---
    let wc = 0;
    if (!reduced) {
      for (const h of this.heroes) {
        if (!h.fired) continue;
        const age = anim - h.bornS;
        if (age < 0) continue;

        const l = h.leader;
        if (age <= l.life) {
          const k = age / l.life;
          const alpha = Math.min(1, age / 0.05) * Math.pow(1 - k, 1.5) * l.bright;
          const size = l.size0 + (l.size1 - l.size0) * k;
          if (wc < WORLD_CAP) {
            const o = wc * 3;
            this.worldPos[o] = l.sx + l.dx * age;
            this.worldPos[o + 1] = l.sy + l.dy * age;
            this.worldPos[o + 2] = l.sz + l.dz * age;
            this.worldSize[wc] = size;
            this.worldHeat[wc] = l.heat;
            this.worldAlpha[wc] = alpha;
            wc++;
          }
        }

        for (const f of h.frags) {
          if (age > f.life) continue;
          const k = age / f.life;
          const shimmer = 0.92 + 0.08 * Math.sin(f.phase + age * 2.0);
          const alpha = Math.min(1, age / 0.05) * Math.pow(1 - k, 1.5) * f.bright * shimmer;
          const size = f.size0 + (f.size1 - f.size0) * k;
          if (wc < WORLD_CAP) {
            const o = wc * 3;
            this.worldPos[o] = f.sx + f.dx * age;
            this.worldPos[o + 1] = f.sy + f.dy * age;
            this.worldPos[o + 2] = f.sz + f.dz * age;
            this.worldSize[wc] = size;
            this.worldHeat[wc] = f.heat;
            this.worldAlpha[wc] = alpha;
            wc++;
          }
        }
      }
    }

    if (wc > 0) {
      this.worldGeometry.setDrawRange(0, wc);
      markRange(this.worldPosAttr, wc * 3);
      markRange(this.worldSizeAttr, wc);
      markRange(this.worldHeatAttr, wc);
      markRange(this.worldAlphaAttr, wc);
      this.worldPoints.visible = true;
    } else {
      this.worldGeometry.setDrawRange(0, 0);
      this.worldPoints.visible = false;
    }

    // --- Survivor markers ---
    let ec = 0;
    for (const s of this.survivors) {
      if (!s.seen && sim >= s.entryMs) {
        s.seen = true;
        s.seenS = anim;
      }
      if (!s.seen) continue;
      const fRaw = Math.min(1, Math.max(0, (anim - s.seenS) / 0.4));
      const fade = fRaw * fRaw * (3 - 2 * fRaw);
      const base = reduced ? 0.88 : 0.86 + 0.1 * Math.sin(anim * 1.7 + s.seed * TAU);
      if (ec < EARTH_CAP) {
        const o = ec * 3;
        this.earthPos[o] = s.pos[0];
        this.earthPos[o + 1] = s.pos[1];
        this.earthPos[o + 2] = s.pos[2];
        this.earthAlpha[ec] = base * fade;
        ec++;
      }
    }

    if (ec > 0) {
      this.earthGeometry.setDrawRange(0, ec);
      markRange(this.earthPosAttr, ec * 3);
      markRange(this.earthAlphaAttr, ec);
      this.earthPoints.visible = true;
    } else {
      this.earthGeometry.setDrawRange(0, 0);
      this.earthPoints.visible = false;
    }

    this.prevSimMs = sim;
  }

  setViewport(widthCss: number, heightCss: number, pixelRatio: number): void {
    void widthCss;
    const h = heightCss * pixelRatio;
    const safe = Number.isFinite(h) && h > 0 ? h : 1080;
    this.worldMaterial.uniforms.uViewportH.value = safe;
    this.earthMaterial.uniforms.uViewportH.value = safe;
  }

  setMobile(mobile: boolean): void {
    this.worldMaterial.uniforms.uMaxPx.value = mobile ? 28 : 48;
    this.earthMaterial.uniforms.uMaxPx.value = mobile ? 20 : 24;
  }

  dispose(): void {
    this.worldGeometry.dispose();
    this.earthGeometry.dispose();
    this.worldMaterial.dispose();
    this.earthMaterial.dispose();
  }

  private resetRuntime(): void {
    for (const h of this.heroes) {
      h.fired = false;
      h.bornS = 0;
    }
    for (const s of this.survivors) {
      s.seen = false;
      s.seenS = 0;
    }
    this.prevSimMs = null;
    this.worldGeometry.setDrawRange(0, 0);
    this.earthGeometry.setDrawRange(0, 0);
    this.worldPoints.visible = false;
    this.earthPoints.visible = false;
  }
}

function buildHero(
  entryMs: number,
  px: number,
  py: number,
  pz: number,
  dx: number,
  dy: number,
  dz: number,
  seed: number,
  nFrag: number,
): HeroRecord {
  const rand = lcg(seed);

  const pl = Math.hypot(px, py, pz);
  const rx = pl > 1e-9 ? px / pl : 0;
  const ry = pl > 1e-9 ? py / pl : 1;
  const rz = pl > 1e-9 ? pz / pl : 0;

  const leader: BurstSprite = {
    sx: px + rx * (0.004 + 0.008 * rand()),
    sy: py + ry * (0.004 + 0.008 * rand()),
    sz: pz + rz * (0.004 + 0.008 * rand()),
    dx: dx * 0.03,
    dy: dy * 0.03,
    dz: dz * 0.03,
    size0: 0.09,
    size1: 0.04,
    heat: 0.9 + 0.1 * rand(),
    life: LEADER_LIFE,
    phase: 0,
    bright: 1.0,
  };

  const frags: BurstSprite[] = [];
  for (let i = 0; i < nFrag; i++) {
    // Random tangent orthogonal to the velocity direction.
    let tx = 0;
    let ty = 0;
    let tz = 0;
    for (let tries = 0; tries < 8; tries++) {
      const ax = rand() * 2 - 1;
      const ay = rand() * 2 - 1;
      const az = rand() * 2 - 1;
      const dot = ax * dx + ay * dy + az * dz;
      tx = ax - dx * dot;
      ty = ay - dy * dot;
      tz = az - dz * dot;
      if (tx * tx + ty * ty + tz * tz > 1e-4) break;
    }
    const tl = Math.hypot(tx, ty, tz) || 1;
    tx /= tl;
    ty /= tl;
    tz /= tl;

    const along = 0.02 + 0.04 * rand();
    const side = 0.01 + 0.02 * rand();
    const out = 0.015 + 0.02 * rand();
    const offR = 0.003 + 0.012 * rand();
    const offT = (rand() - 0.5) * 0.012;
    const offD = (rand() - 0.5) * 0.01;
    const size = 0.015 + 0.03 * rand();
    const life = 1.5 + 0.9 * rand();

    frags.push({
      sx: px + rx * offR + tx * offT + dx * offD,
      sy: py + ry * offR + ty * offT + dy * offD,
      sz: pz + rz * offR + tz * offT + dz * offD,
      dx: dx * along + tx * side + rx * out,
      dy: dy * along + ty * side + ry * out,
      dz: dz * along + tz * side + rz * out,
      size0: size,
      size1: size * 0.65,
      heat: 0.45 + 0.45 * rand(),
      life,
      phase: rand() * TAU,
      bright: 0.75 + 0.25 * rand(),
    });
  }

  return { entryMs, leader, frags, fired: false, bornS: 0 };
}
