import * as THREE from 'three';

// GPU reentry trail layer for skyfall debris.
// Scene units are Earth radii (1 unit ~ 6371 km). Trails are rendered as
// camera-facing instanced ribbons in linear HDR space; the scene's bloom and
// AgX OutputPass tonemap/finish them downstream, so no tonemapping or color
// space conversion is included here. Palette runs warm-white core -> orange
// fringe -> red-brown tail with a subtle violet outer skirt; temporal motion
// is slow smooth sine flicker (<~1.5 Hz) and sparse 3 Hz tail sparks.
//
// shortcut: ribbon length and width are passed in world units by the caller
// and clamped only in screen space (uMinPx..uMaxPx); per-instance geometry is
// 4 verts + 2 tris, so heavier curvature/spark physics would move to the sim.
// shortcut: one additive draw call for up to `capacity` instances with a
// fixed preallocated pool; growing capacity requires constructing a new layer.

/** Options for {@link SkyfallTrailLayer}. */
export interface SkyfallTrailOptions {
  /** Use the tighter mobile pixel-width clamp (1.0..2.5 px vs 1.2..4.0 px). */
  mobile?: boolean;
  /** Overall HDR brightness multiplier (default 1.0). */
  gain?: number;
}

const VERT = /* glsl */ `
  attribute vec3 aHead;
  attribute vec3 aVel;
  attribute float aLen;
  attribute float aWidth;
  attribute float aHeat;
  attribute float aAlpha;
  attribute float aSeed;

  uniform float uViewportH;
  uniform float uMinPx;
  uniform float uMaxPx;

  varying vec2 vUv;
  varying float vHeat;
  varying float vAlpha;
  varying float vSeed;

  void main() {
    vUv = uv;
    vHeat = aHeat;
    vAlpha = aAlpha;
    vSeed = aSeed;

    float tail = 1.0 - uv.y;
    vec3 vel = aVel;
    float vLen = length(vel);
    vec3 T = vLen > 1e-8 ? vel / vLen : vec3(0.0, 1.0, 0.0);
    vec3 toCam = cameraPosition - aHead;
    float d2 = dot(toCam, toCam);
    vec3 V = d2 > 1e-12 ? toCam * inversesqrt(d2) : vec3(0.0, 0.0, 1.0);
    vec3 S0 = cross(T, V);
    float sLen = length(S0);
    vec3 S = sLen > 1e-6 ? S0 / sLen : vec3(1.0, 0.0, 0.0);

    float dist = max(-(modelViewMatrix * vec4(aHead, 1.0)).z, 0.01);
    float pxW = 2.0 * dist / (projectionMatrix[1][1] * max(uViewportH, 1.0));
    float len = max(aLen, 0.0);
    float w = clamp(aWidth, uMinPx * pxW, uMaxPx * pxW) * mix(1.0, 0.35, tail * tail);

    vec3 pos = aHead + T * ((uv.y - 1.0) * len) + S * (position.x * w);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
  }
`;

const FRAG = /* glsl */ `
  uniform float uTime;
  uniform float uGain;

  varying vec2 vUv;
  varying float vHeat;
  varying float vAlpha;
  varying float vSeed;

  float hash12(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }

  vec3 blackbody(float k) {
    vec3 c = vec3(0.56, 0.045, 0.008);
    c = mix(c, vec3(1.0, 0.32, 0.045), smoothstep(1900.0, 2500.0, k));
    c = mix(c, vec3(1.0, 0.92, 0.80), smoothstep(3500.0, 4300.0, k));
    return c;
  }

  void main() {
    float x = vUv.x * 2.0 - 1.0;
    float y = clamp(vUv.y, 0.0, 1.0);
    float t = 1.0 - y;
    float hot = clamp(vHeat, 0.0, 1.0);

    float temp = mix(mix(5500.0, 3200.0, smoothstep(0.0, 0.55, t)), 1400.0, smoothstep(0.45, 1.0, t));
    temp *= mix(0.82, 1.0, hot);

    float core = exp(-8.0 * x * x);
    float skirt = exp(-2.5 * x * x);

    // Smooth, slow temporal breathing only (no hash pops, well under 3 flashes/s).
    float flick = 0.94 + 0.06 * sin(uTime * 2.1 + vSeed * 37.0) * sin(uTime * 0.7 + vSeed * 11.0);

    float cell = floor(y * 10.0);
    float tick = floor(uTime * 3.0 + vSeed * 17.0);
    float sparkN = hash12(vec2(vSeed * 91.7 + cell * 3.1, tick));
    float spark = smoothstep(0.97, 1.0, sparkN) * smoothstep(0.0, 0.2, y) * (1.0 - smoothstep(0.7, 1.0, y));

    float env = vAlpha * pow(max(y, 0.0), 1.5) * (1.0 - smoothstep(0.93, 1.0, y)) * flick;

    // Pale violet sheath on the outer skirt, bounded to <=8% mix so it stays subtle.
    float sheath = smoothstep(0.45, 1.0, abs(x)) * 0.08;
    vec3 base = mix(blackbody(temp), vec3(0.45, 0.28, 0.85), sheath);

    vec3 hdr = base * (skirt * 0.20 + core * 1.0) * 2.5;
    hdr += vec3(1.0, 0.92, 0.80) * core * core * 0.6;
    hdr += vec3(1.0, 0.55, 0.20) * spark * 0.8;
    hdr *= (0.6 + 0.8 * hot) * uGain * env;

    float dither = (hash12(gl_FragCoord.xy + fract(uTime) * 97.0) - 0.5) * 0.015;
    hdr += dither;
    gl_FragColor = vec4(clamp(hdr, 0.0, 3.0), 1.0);
  }
`;

/** Copy up to `needed` values into `dst`, sanitizing non-finite to 0 and zero-filling the rest. */
function copyInstances(dst: Float32Array, src: Float32Array | null | undefined, needed: number): void {
  const k = src ? Math.min(needed, Math.max(src.length, 0)) : 0;
  for (let i = 0; i < k; i++) {
    const v = src![i];
    dst[i] = Number.isFinite(v) ? v : 0;
  }
  if (k < needed) dst.fill(0, k, needed);
}

/** Additive GPU ribbon trail renderer driven by per-instance simulation arrays. */
export class SkyfallTrailLayer {
  readonly mesh: THREE.Mesh;

  private readonly capacity: number;
  private readonly heads: Float32Array;
  private readonly vels: Float32Array;
  private readonly lengths: Float32Array;
  private readonly widths: Float32Array;
  private readonly heats: Float32Array;
  private readonly alphas: Float32Array;
  private readonly seeds: Float32Array;

  private readonly geometry: THREE.InstancedBufferGeometry;
  private readonly material: THREE.ShaderMaterial;
  private readonly headAttr: THREE.InstancedBufferAttribute;
  private readonly velAttr: THREE.InstancedBufferAttribute;
  private readonly lenAttr: THREE.InstancedBufferAttribute;
  private readonly widthAttr: THREE.InstancedBufferAttribute;
  private readonly heatAttr: THREE.InstancedBufferAttribute;
  private readonly alphaAttr: THREE.InstancedBufferAttribute;
  private readonly seedAttr: THREE.InstancedBufferAttribute;

  constructor(capacity: number, opts: SkyfallTrailOptions = {}) {
    const cap = Number.isFinite(capacity) ? Math.max(0, Math.floor(capacity)) : 0;
    this.capacity = cap;

    this.heads = new Float32Array(cap * 3);
    this.vels = new Float32Array(cap * 3);
    this.lengths = new Float32Array(cap);
    this.widths = new Float32Array(cap);
    this.heats = new Float32Array(cap);
    this.alphas = new Float32Array(cap);
    this.seeds = new Float32Array(cap);

    // Deterministic per-instance LCG seeds for flicker/spark variation.
    let s = 0x9e3779b9 >>> 0;
    for (let i = 0; i < cap; i++) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      this.seeds[i] = s / 4294967296;
    }

    const geometry = new THREE.InstancedBufferGeometry();
    geometry.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array([-1, 0, 0, 1, 0, 0, 1, 1, 0, -1, 1, 0]), 3),
    );
    geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), 2));
    geometry.setIndex([0, 1, 2, 0, 2, 3]);

    const mk = (array: Float32Array, itemSize: number): THREE.InstancedBufferAttribute => {
      const attr = new THREE.InstancedBufferAttribute(array, itemSize);
      attr.setUsage(THREE.DynamicDrawUsage);
      return attr;
    };
    this.headAttr = mk(this.heads, 3);
    this.velAttr = mk(this.vels, 3);
    this.lenAttr = mk(this.lengths, 1);
    this.widthAttr = mk(this.widths, 1);
    this.heatAttr = mk(this.heats, 1);
    this.alphaAttr = mk(this.alphas, 1);
    this.seedAttr = mk(this.seeds, 1);
    this.seedAttr.needsUpdate = true;
    geometry.setAttribute('aHead', this.headAttr);
    geometry.setAttribute('aVel', this.velAttr);
    geometry.setAttribute('aLen', this.lenAttr);
    geometry.setAttribute('aWidth', this.widthAttr);
    geometry.setAttribute('aHeat', this.heatAttr);
    geometry.setAttribute('aAlpha', this.alphaAttr);
    geometry.setAttribute('aSeed', this.seedAttr);
    geometry.instanceCount = 0;

    const mobile = opts.mobile === true;
    const material = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      uniforms: {
        uTime: { value: 0 },
        uViewportH: { value: 1080 },
        uMinPx: { value: mobile ? 1.0 : 1.2 },
        uMaxPx: { value: mobile ? 2.5 : 4.0 },
        uGain: { value: opts.gain !== undefined && Number.isFinite(opts.gain) && opts.gain >= 0 ? opts.gain : 1.0 },
      },
    });

    this.geometry = geometry;
    this.material = material;
    this.mesh = new THREE.Mesh(geometry, material);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
  }

  update(
    heads: Float32Array,
    vels: Float32Array,
    lengths: Float32Array,
    widths: Float32Array,
    heats: Float32Array,
    alphas: Float32Array,
    count: number,
    time: number,
  ): void {
    const uniforms = this.material.uniforms;
    uniforms.uTime.value = Number.isFinite(time) ? ((time % 3600) + 3600) % 3600 : 0;

    const raw = Number.isFinite(count) ? Math.floor(count) : 0;
    const n = Math.min(Math.max(raw, 0), this.capacity);
    if (n <= 0) {
      this.geometry.instanceCount = 0;
      return;
    }

    const n3 = n * 3;
    copyInstances(this.heads, heads, n3);
    copyInstances(this.vels, vels, n3);
    copyInstances(this.lengths, lengths, n);
    copyInstances(this.widths, widths, n);
    copyInstances(this.heats, heats, n);
    copyInstances(this.alphas, alphas, n);

    this.markRange(this.headAttr, n3);
    this.markRange(this.velAttr, n3);
    this.markRange(this.lenAttr, n);
    this.markRange(this.widthAttr, n);
    this.markRange(this.heatAttr, n);
    this.markRange(this.alphaAttr, n);

    this.geometry.instanceCount = n;
  }

  clear(): void {
    this.geometry.instanceCount = 0;
  }

  setViewport(widthCss: number, heightCss: number, pixelRatio: number): void {
    const h = heightCss * pixelRatio;
    this.material.uniforms.uViewportH.value = Number.isFinite(h) && h > 0 ? h : 1080;
    void widthCss;
  }

  setGain(gain: number): void {
    if (!Number.isFinite(gain) || gain < 0) return;
    this.material.uniforms.uGain.value = gain;
  }

  setMobile(mobile: boolean): void {
    this.material.uniforms.uMinPx.value = mobile ? 1.0 : 1.2;
    this.material.uniforms.uMaxPx.value = mobile ? 2.5 : 4.0;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }

  private markRange(attr: THREE.InstancedBufferAttribute, elements: number): void {
    attr.clearUpdateRanges();
    attr.addUpdateRange(0, elements);
    attr.needsUpdate = true;
  }
}
