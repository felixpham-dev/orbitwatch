import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import type { Cat } from './types.ts';
import { CAT_META } from './lib/categories.ts';
import { earthLocalToLatLon, latLonToEarthLocal } from './lib/orbitMath.ts';

const EARTH_VERT = /* glsl */ `
  uniform vec3 uTideAxis;
  uniform float uTideAmp;
  uniform vec3 uImpactAxis;
  uniform float uImpactFx;
  varying vec2 vUv;
  varying vec3 vNormalW;
  varying vec3 vViewDir;
  varying vec3 vLocalDir;
  void main() {
    vUv = uv;
    vec3 dir = normalize(position);
    vLocalDir = dir;
    float c = clamp(dot(dir, normalize(uTideAxis)), -1.0, 1.0);
    float tide = (1.5 * c * c - 0.5) * uTideAmp;
    float blast = 0.0;
    if (uImpactFx >= 0.0) {
      float ang = acos(clamp(dot(dir, normalize(uImpactAxis)), -1.0, 1.0));
      float shockR = min(3.14159, 0.03 + uImpactFx * 0.4);
      float wave = exp(-pow((ang - shockR) / 0.16, 2.0)) * (1.0 - smoothstep(5.4, 7.8, uImpactFx));
      float crater = exp(-pow(ang / (0.18 + uImpactFx * 0.12), 2.0)) * exp(-uImpactFx * 0.25);
      blast = wave * 0.04 - crater * 0.055;
    }
    vec3 displaced = dir * (length(position) + tide + blast);
    vec4 wp = modelMatrix * vec4(displaced, 1.0);
    vNormalW = normalize(mat3(modelMatrix) * normal);
    vViewDir = normalize(cameraPosition - wp.xyz);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const EARTH_FRAG = /* glsl */ `
  uniform sampler2D uDayMap;
  uniform sampler2D uNightMap;
  uniform sampler2D uSpecMap;
  uniform vec3 uSunDir;
  uniform vec3 uImpactAxis;
  uniform float uImpactFx;
  varying vec2 vUv;
  varying vec3 vNormalW;
  varying vec3 vViewDir;
  varying vec3 vLocalDir;

  float hash13(vec3 p3) {
    p3 = fract(p3 * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }
  float vnoise(vec3 p) {
    vec3 i = floor(p);
    vec3 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = hash13(i);
    float b = hash13(i + vec3(1.0, 0.0, 0.0));
    float c = hash13(i + vec3(0.0, 1.0, 0.0));
    float d = hash13(i + vec3(1.0, 1.0, 0.0));
    float e = hash13(i + vec3(0.0, 0.0, 1.0));
    float g = hash13(i + vec3(1.0, 0.0, 1.0));
    float h = hash13(i + vec3(0.0, 1.0, 1.0));
    float k = hash13(i + vec3(1.0, 1.0, 1.0));
    return mix(mix(mix(a, b, f.x), mix(c, d, f.x), f.y), mix(mix(e, g, f.x), mix(h, k, f.x), f.y), f.z);
  }

  void main() {
    vec3 N = normalize(vNormalW);
    vec3 S = normalize(uSunDir);
    vec3 V = normalize(vViewDir);
    float d = dot(N, S);
    float dayMix = smoothstep(-0.16, 0.2, d);
    vec3 day = texture2D(uDayMap, vUv).rgb;
    vec3 night = texture2D(uNightMap, vUv).rgb;
    vec3 col = mix(night * 1.25, day * (0.035 + 0.9 * max(d, 0.0)), dayMix);

    float twilight = smoothstep(-0.12, 0.0, d) * (1.0 - smoothstep(0.0, 0.18, d));
    col += vec3(0.55, 0.28, 0.12) * twilight * 0.16;

    float water = texture2D(uSpecMap, vUv).r;
    vec3 H = normalize(S + V);
    float spec = pow(max(dot(N, H), 0.0), 110.0) * water * dayMix;
    col += vec3(0.65, 0.78, 1.0) * spec * 0.28;

    float rim = pow(1.0 - max(dot(N, V), 0.0), 3.2);
    col += vec3(0.14, 0.34, 0.85) * rim * (0.2 + 0.8 * dayMix) * 0.3;

    if (uImpactFx >= 0.0) {
      float t = uImpactFx;
      vec3 ld = normalize(vLocalDir);
      float ang = acos(clamp(dot(ld, normalize(uImpactAxis)), -1.0, 1.0));
      float shockR = min(3.14159, 0.03 + t * 0.4);
      float ringFade = smoothstep(0.0, 0.12, t) * (1.0 - smoothstep(6.4, 7.8, t));
      float ring = exp(-pow((ang - shockR) / 0.07, 2.0)) * ringFade;
      float inside = 1.0 - smoothstep(shockR - 0.35, shockR + 0.02, ang);
      float zone = exp(-ang * 0.85);
      float n1 = vnoise(ld * 11.0 + vec3(1.7, 9.2, 3.4));
      float n2 = vnoise(ld * 27.0 + vec3(4.1, 2.3, 8.7));
      float cracks = 1.0 - smoothstep(0.008, 0.032, abs(n1 - 0.5) + abs(n2 - 0.5) * 0.45);
      float heat = inside * (1.0 - exp(-t * 1.25)) * (0.16 + 0.32 * exp(-t * 0.15)) * zone;
      float coolCrust = inside * (1.0 - exp(-t * 1.25)) * (0.14 + 0.5 * exp(-t * 0.35));
      // Cooling crust plates with molten rifts between them: dark basalt rafts over a glowing magma ocean.
      float plateN = vnoise(ld * 3.4 + vec3(11.0, 4.0, 7.0)) * 0.62 + vnoise(ld * 8.2 + vec3(2.0, 9.0, 5.0)) * 0.38;
      float raft = smoothstep(0.4, 0.58, plateN) * inside * (1.0 - exp(-t * 1.15));
      float plateEdge = (1.0 - smoothstep(0.0, 0.07, abs(plateN - 0.49))) * inside * (1.0 - exp(-t * 0.9));
      float molten = (1.0 - raft) * inside * (1.0 - exp(-t * 1.25)) * (0.55 + 0.45 * exp(-t * 0.035));
      float crack = cracks * inside * (0.4 + 0.6 * exp(-t * 0.22)) * (0.4 + 0.6 * zone);
      float core = exp(-pow(ang / (0.1 + t * 0.26), 2.0)) * exp(-t * 1.6);
      float scar = exp(-ang * 1.6) * smoothstep(0.15, 1.0, t) * (0.35 + 0.65 * exp(-t * 0.04));
      col = mix(col, col * 0.14 + vec3(0.055, 0.022, 0.014), coolCrust * 0.85);
      col = mix(col, col * 0.08 + vec3(0.018, 0.01, 0.008), raft * 0.96);
      col += vec3(1.0, 0.14, 0.015) * heat * 0.3;
      col += vec3(1.0, 0.24, 0.03) * molten * 1.0;
      col += vec3(1.0, 0.42, 0.08) * plateEdge * 0.75;
      col += vec3(1.0, 0.5, 0.12) * crack * 1.05;
      col += vec3(1.0, 0.32, 0.06) * scar * 0.65;
      col += vec3(1.0, 0.6, 0.24) * ring * inside * 1.5;
      col += vec3(1.0, 0.72, 0.34) * ring * 1.1;
      col += vec3(1.0, 0.88, 0.7) * core * 2.2;
    }

    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const CLOUD_FRAG = /* glsl */ `
  uniform sampler2D uCloudsMap;
  uniform vec3 uSunDir;
  uniform vec3 uImpactAxis;
  uniform float uImpactFx;
  varying vec2 vUv;
  varying vec3 vNormalW;
  varying vec3 vLocalDir;
  void main() {
    // The texture stores cloud density in alpha (RGB is flat white).
    float density = smoothstep(0.04, 0.55, texture2D(uCloudsMap, vUv).a);
    vec3 N = normalize(vNormalW);
    float lit = smoothstep(-0.12, 0.3, dot(N, normalize(uSunDir)));
    vec3 col = mix(vec3(0.012, 0.018, 0.04), vec3(0.92, 0.93, 0.95), lit);
    if (uImpactFx >= 0.0) {
      float t = uImpactFx;
      float ang = acos(clamp(dot(normalize(vLocalDir), normalize(uImpactAxis)), -1.0, 1.0));
      float shockR = min(3.14159, 0.03 + t * 0.4);
      float inside = 1.0 - smoothstep(shockR - 0.3, shockR + 0.12, ang);
      float heat = inside * (1.0 - exp(-t * 2.0)) * exp(-t * 0.15);
      float ring = exp(-pow((ang - shockR) / 0.10, 2.0)) * (1.0 - smoothstep(6.2, 7.6, t));
      density *= 1.0 - 0.8 * inside * smoothstep(0.1, 1.5, t);
      col = mix(col, vec3(1.0, 0.42, 0.12) * 1.15, clamp(heat * 0.6 + ring * 0.75, 0.0, 1.0));
    }
    float alpha = density * (0.1 + 0.78 * lit) * 0.9;
    gl_FragColor = vec4(col, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const SIMPLE_VERT = /* glsl */ `
  varying vec3 vNormalW;
  varying vec3 vNormalV;
  varying vec3 vLocalDir;
  void main() {
    vNormalW = normalize(mat3(modelMatrix) * normal);
    vNormalV = normalize(normalMatrix * normal);
    vLocalDir = normalize(position);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const ATMO_FRAG = /* glsl */ `
  uniform vec3 uSunDir;
  uniform vec3 uImpactAxis;
  uniform float uImpactFx;
  varying vec3 vNormalW;
  varying vec3 vNormalV;
  varying vec3 vLocalDir;
  void main() {
    // Back-side shell: dot ranges 0 (outer silhouette) .. -0.33 (at Earth's limb). Fade the halo outward.
    float limb = clamp(-dot(vNormalV, vec3(0.0, 0.0, 1.0)) / 0.33, 0.0, 1.0);
    float glow = pow(limb, 2.6) * 0.85;
    float sunFacing = smoothstep(-0.45, 0.35, dot(normalize(vNormalW), normalize(uSunDir)));
    vec3 col = mix(vec3(0.035, 0.09, 0.3), vec3(0.26, 0.52, 1.0), sunFacing);
    if (uImpactFx >= 0.0) {
      float t = uImpactFx;
      float ang = acos(clamp(dot(normalize(vLocalDir), normalize(uImpactAxis)), -1.0, 1.0));
      float shockR = min(3.14159, 0.03 + t * 0.4);
      float hot = exp(-pow((ang - shockR) / 0.45, 2.0)) * (1.0 - smoothstep(5.5, 8.0, t));
      float burn = (1.0 - exp(-t * 1.2)) * (0.55 + 0.45 * exp(-t * 0.04));
      col = mix(col, vec3(1.0, 0.30, 0.06) * 1.7, clamp(burn * 0.55 + hot * 0.8, 0.0, 1.0));
    }
    gl_FragColor = vec4(col * glow, 1.0);
  }
`;

const MOON_VERT = /* glsl */ `
  uniform vec3 uTidalAxis;
  uniform float uStretch;
  varying vec3 vNormalW;
  varying vec3 vPos;
  varying vec2 vUv;
  void main() {
    vec3 p = position;
    vec3 ax = normalize(uTidalAxis);
    float along = dot(p, ax);
    p += ax * (along * uStretch) - (p - ax * along) * (uStretch * 0.55);
    vec4 wp = modelMatrix * vec4(p, 1.0);
    vNormalW = normalize(mat3(modelMatrix) * normal);
    vPos = p;
    vUv = uv;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const MOON_FRAG = /* glsl */ `
  uniform sampler2D uMoonMap;
  uniform vec3 uSunDir;
  uniform float uRoche;
  varying vec3 vNormalW;
  varying vec3 vPos;
  varying vec2 vUv;
  void main() {
    vec3 N = normalize(vNormalW);
    float d = dot(N, normalize(uSunDir));
    float lit = smoothstep(-0.08, 0.45, d);
    float shade = 0.045 + 1.02 * lit;
    vec3 base = texture2D(uMoonMap, vUv).rgb;
    vec3 col = base * shade;
    if (uRoche > 0.001) {
      float crack = abs(sin(vPos.x * 13.0 + sin(vPos.y * 9.0)) * sin(vPos.z * 11.0 + vPos.x * 5.0));
      float glow = smoothstep(0.55, 0.96, 1.0 - crack) * uRoche;
      col += vec3(1.0, 0.34, 0.07) * glow * (0.55 + 0.45 * (1.0 - lit));
      col = mix(col, col * vec3(1.15, 0.82, 0.62), uRoche * 0.55);
    }
    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

// Additive molten ejecta: CPU-seeded attributes in Earth scene coordinates, animated in the vertex shader.
const MF_EJECTA_VERT = /* glsl */ `
  attribute vec3 aVel;
  attribute float aGrav;
  attribute float aSize;
  attribute float aSeed;
  uniform float uFxTime;
  uniform float uPixelRatio;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    float delay = aSeed * 0.22;
    float t = max(uFxTime - delay, 0.0);
    vec3 radial = normalize(position);
    vec3 p = position + aVel * t - radial * aGrav * t * t;
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    float dist = max(-mv.z, 0.1);
    float rad = length(p);
    float alive = step(0.0, uFxTime - delay) * smoothstep(0.985, 1.03, rad);
    float temp = exp(-t * (0.32 + aSeed * 0.35));
    vec3 hot = mix(vec3(1.0, 0.26, 0.04), vec3(1.0, 0.9, 0.72), temp);
    vColor = hot * (0.65 + 1.9 * temp);
    vAlpha = alive * (0.35 + 0.65 * temp) * (1.0 - smoothstep(24.0, 42.0, uFxTime - delay));
    gl_PointSize = aSize * uPixelRatio * (8.0 / dist) * (0.65 + 0.55 * temp);
    if (vAlpha <= 0.0) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  }
`;

const MF_EJECTA_FRAG = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    vec2 c = gl_PointCoord - 0.5;
    float d = length(c);
    if (d > 0.5) discard;
    float glow = smoothstep(0.5, 0.0, d);
    float core = smoothstep(0.16, 0.0, d);
    vec3 col = vColor * (0.45 * glow + 1.4 * core);
    gl_FragColor = vec4(col, (glow * 0.55 + core * 0.85) * vAlpha);
  }
`;

// Large soft additive blobs: impact vapour/fire plume volume.
const MF_PLUME_VERT = /* glsl */ `
  attribute vec3 aVel;
  attribute float aSize;
  attribute float aSeed;
  uniform float uFxTime;
  uniform float uPixelRatio;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    float delay = aSeed * 0.35;
    float t = max(uFxTime - delay, 0.0);
    vec3 radial = normalize(position);
    vec3 p = position + aVel * t - radial * (0.03 + aSeed * 0.04) * t * t;
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    float dist = max(-mv.z, 0.1);
    float life = exp(-t * (0.16 + aSeed * 0.13));
    float size = aSize * (0.5 + t * 1.45);
    gl_PointSize = min(190.0 * uPixelRatio, size * uPixelRatio * (165.0 / dist) * (0.4 + 0.6 * clamp(life, 0.0, 1.0)));
    float temp = exp(-t * (0.18 + aSeed * 0.14));
    vColor = mix(vec3(0.5, 0.06, 0.01), vec3(1.0, 0.55, 0.18), temp);
    vAlpha = step(0.0, uFxTime - delay) * life * 0.5 * smoothstep(0.98, 1.05, length(p));
    if (vAlpha <= 0.0) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  }
`;

const MF_PLUME_FRAG = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    vec2 c = gl_PointCoord - 0.5;
    float d = length(c);
    if (d > 0.5) discard;
    float soft = smoothstep(0.5, 0.0, d);
    float core = smoothstep(0.28, 0.0, d);
    gl_FragColor = vec4(vColor * (0.45 * soft + 0.9 * core), (soft * 0.55 + core * 0.45) * vAlpha);
  }
`;

// Warm debris disk: impact ejecta orbiting Earth after the collision.
const MF_RING_VERT = /* glsl */ `
  attribute float aSize;
  attribute float aSeed;
  uniform float uRingTime;
  uniform float uRingAlpha;
  uniform float uPixelRatio;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    float rad = length(vec3(position.x, 0.0, position.z));
    float a = uRingTime * (0.28 / (0.45 + 0.35 * rad));
    vec3 p = vec3(position.x * cos(a) - position.z * sin(a), position.y, position.x * sin(a) + position.z * cos(a));
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    float dist = max(-mv.z, 0.1);
    gl_PointSize = aSize * uPixelRatio * (85.0 / dist);
    vColor = mix(vec3(0.5, 0.32, 0.24), vec3(1.0, 0.4, 0.1), aSeed);
    vAlpha = uRingAlpha * (0.35 + 0.65 * aSeed);
  }
`;

const MF_RING_FRAG = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    vec2 c = gl_PointCoord - 0.5;
    float d = length(c);
    if (d > 0.5) discard;
    float soft = smoothstep(0.5, 0.0, d);
    gl_FragColor = vec4(vColor * (0.55 * soft + 0.6 * soft * soft), vAlpha * soft);
  }
`;

const SAT_VERT = /* glsl */ `
  attribute vec3 aColor;
  attribute float aAlpha;
  uniform float uSize;
  uniform float uPixelRatio;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    vColor = aColor;
    vAlpha = aAlpha;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    float dist = max(-mv.z, 0.1);
    gl_PointSize = uSize * uPixelRatio * (3.2 / dist);
  }
`;

const SAT_FRAG = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    vec2 c = gl_PointCoord - 0.5;
    float d = length(c);
    if (d > 0.5) discard;
    float glow = smoothstep(0.5, 0.0, d);
    float core = smoothstep(0.16, 0.0, d);
    vec3 col = vColor * (0.55 * glow + 1.45 * core);
    gl_FragColor = vec4(col, (glow * 0.6 + core * 0.9) * vAlpha);
  }
`;

function makeCanvasTexture(size: number, draw: (ctx: CanvasRenderingContext2D, s: number) => void): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d');
  if (!ctx) throw new Error('2D canvas unavailable');
  draw(ctx, size);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function makeDotTexture(): THREE.CanvasTexture {
  return makeCanvasTexture(64, (ctx, s) => {
    const g = ctx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(0.35, 'rgba(255,255,255,0.65)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, s, s);
  });
}

function makeRingTexture(): THREE.CanvasTexture {
  return makeCanvasTexture(128, (ctx, s) => {
    const c = s / 2;
    ctx.strokeStyle = 'rgba(255,255,255,0.95)';
    ctx.lineWidth = 3.5;
    ctx.beginPath();
    ctx.arc(c, c, 40, 0, Math.PI * 2);
    ctx.stroke();
    ctx.lineWidth = 2;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      ctx.beginPath();
      ctx.moveTo(c + dx * 30, c + dy * 30);
      ctx.lineTo(c + dx * 56, c + dy * 56);
      ctx.stroke();
    }
    ctx.globalAlpha = 0.35;
    ctx.beginPath();
    ctx.arc(c, c, 54, 0, Math.PI * 2);
    ctx.stroke();
  });
}

export interface SceneOptions {
  canvas: HTMLCanvasElement;
  count: number;
  colors: Float32Array;
  assetBase: string;
  onTextureProgress?: (fraction: number) => void;
}

const ORBIT_SAMPLES = 240;
const MF_EJECTA_COUNT = 26000;
const MF_PLUME_COUNT = 1500;
const MF_RING_COUNT = 7000;
const MF_ROCK_COUNT = 140;
const MF_MOON_CHUNKS = 30;
const MOON_TRUE_SCALE = 0.2727 / 0.7;

export class OrbitwatchScene {
  readonly renderer: THREE.WebGLRenderer;
  readonly camera: THREE.PerspectiveCamera;
  readonly controls: OrbitControls;
  readonly texturesReady: Promise<void>;

  private readonly scene = new THREE.Scene();
  private readonly composer: EffectComposer;
  private readonly earthGroup = new THREE.Group();
  private readonly cloudsMesh: THREE.Mesh;
  private readonly sunDir = new THREE.Vector3(1, 0.2, 0.4).normalize();
  private readonly points: THREE.Points;
  private readonly posAttr: THREE.BufferAttribute;
  private readonly alphaAttr: THREE.BufferAttribute;
  private readonly positions: Float32Array;
  private readonly alphas: Float32Array;
  private readonly count: number;
  private readonly orbitLine: THREE.Line;
  private readonly groundLine: THREE.Line;
  private readonly groundDot: THREE.Sprite;
  private readonly selMarker: THREE.Sprite;
  private readonly observerMarker: THREE.Sprite;
  private readonly sandboxGroup: THREE.Group;
  private readonly sandboxOrbitAttr: THREE.BufferAttribute;
  private readonly sandboxVessel: THREE.Sprite;
  private readonly sandboxVesselDot: THREE.Sprite;
  private readonly sandboxSite: THREE.Sprite;
  private readonly sandboxPreviewAttr: THREE.BufferAttribute;
  private readonly sandboxPreviewLine: THREE.Line;
  private readonly sandboxNodeMarker: THREE.Sprite;
  private readonly sandboxTargetMarker: THREE.Sprite;
  private readonly sandboxFlash: THREE.Sprite;
  private flashLife = 0;
  private readonly moonMesh: THREE.Mesh;
  private readonly moonMat: THREE.ShaderMaterial;
  private readonly mfRocks: THREE.InstancedMesh;
  private readonly mfRockSeeds: Float32Array;
  private readonly mfChunkOrigin: Float32Array;
  private readonly mfChunkVel: Float32Array;
  private readonly mfChunkGrav: Float32Array;
  private readonly mfSunLight: THREE.DirectionalLight;
  private readonly _rockMat = new THREE.Matrix4();
  private readonly _rockPos = new THREE.Vector3();
  private readonly _rockQuat = new THREE.Quaternion();
  private readonly _rockEuler = new THREE.Euler();
  private readonly _rockScale = new THREE.Vector3();
  private readonly mfImpactNormal = new THREE.Vector3(0, 1, 0);
  private readonly mfPlumeMat: THREE.ShaderMaterial;
  private readonly mfPlumeGeo: THREE.BufferGeometry;
  private readonly mfPlume: THREE.Points;
  private readonly mfPlumePos: Float32Array;
  private readonly mfPlumeVel: Float32Array;
  private readonly mfPlumeSize: Float32Array;
  private readonly mfPlumeSeed: Float32Array;
  private readonly mfPlumePosAttr: THREE.BufferAttribute;
  private readonly mfPlumeVelAttr: THREE.BufferAttribute;
  private readonly mfPlumeSizeAttr: THREE.BufferAttribute;
  private readonly mfPlumeSeedAttr: THREE.BufferAttribute;
  private readonly mfRingMat: THREE.ShaderMaterial;
  private readonly mfRing: THREE.Points;
  private readonly atmoMat: THREE.ShaderMaterial;
  private readonly earthMat: THREE.ShaderMaterial;
  private readonly cloudsMat: THREE.ShaderMaterial;
  private readonly moonfallGroup = new THREE.Group();
  private readonly mfFlash: THREE.Sprite;
  private readonly mfShock: THREE.Sprite;
  private readonly mfEjectaMat: THREE.ShaderMaterial;
  private readonly mfEjectaGeo: THREE.BufferGeometry;
  private readonly mfEjecta: THREE.Points;
  private readonly mfEjectaPos: Float32Array;
  private readonly mfEjectaVel: Float32Array;
  private readonly mfEjectaGrav: Float32Array;
  private readonly mfEjectaSize: Float32Array;
  private readonly mfEjectaSeed: Float32Array;
  private readonly mfEjectaVelAttr: THREE.BufferAttribute;
  private readonly mfEjectaGravAttr: THREE.BufferAttribute;
  private readonly mfEjectaSizeAttr: THREE.BufferAttribute;
  private readonly mfEjectaSeedAttr: THREE.BufferAttribute;
  private readonly mfEjectaPosAttr: THREE.BufferAttribute;
  private moonfallActive = false;
  private sandboxActive = false;
  private mfShakeAmp = 0;
  private readonly mfShakeVec = new THREE.Vector3();

  private selectedIndex = -1;
  private elapsed = 0;
  private readonly _vp = new THREE.Matrix4();
  private readonly raycaster = new THREE.Raycaster();
  private readonly _ndc = new THREE.Vector2();

  constructor(opts: SceneOptions) {
    this.count = opts.count;
    this.renderer = new THREE.WebGLRenderer({ canvas: opts.canvas, antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;

    this.scene.background = new THREE.Color(0x02040a);

    this.camera = new THREE.PerspectiveCamera(38, 1, 0.01, 1200);
    this.camera.position.set(0.6, 1.25, 3.7);

    this.controls = new OrbitControls(this.camera, opts.canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.07;
    this.controls.enablePan = false;
    this.controls.minDistance = 1.28;
    this.controls.maxDistance = 160;
    this.controls.rotateSpeed = 0.45;
    this.controls.zoomSpeed = 0.65;
    this.controls.target.set(0, 0, 0);

    // --- Textures ---
    const manager = new THREE.LoadingManager();
    manager.onProgress = (_url, loaded, total) => opts.onTextureProgress?.(total ? loaded / total : 0);
    const texLoader = new THREE.TextureLoader(manager);
    const maxAniso = this.renderer.capabilities.getMaxAnisotropy();
    const loadTex = (file: string, srgb: boolean): THREE.Texture => {
      const tex = texLoader.load(`${opts.assetBase}textures/${file}`);
      tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      tex.anisotropy = maxAniso;
      tex.wrapS = THREE.ClampToEdgeWrapping;
      tex.wrapT = THREE.ClampToEdgeWrapping;
      return tex;
    };
    const dayMap = loadTex('earth_atmos_2048.jpg', true);
    const nightMap = loadTex('earth_lights_2048.png', true);
    const specMap = loadTex('earth_specular_2048.jpg', false);
    const cloudsMap = loadTex('earth_clouds_1024.png', false);
    this.texturesReady = new Promise((resolve) => {
      manager.onLoad = () => resolve();
    });

    // --- Earth + clouds + atmosphere ---
    const moonMap = loadTex('moon_1024.jpg', true);
    this.scene.add(this.earthGroup);
    this.earthMat = new THREE.ShaderMaterial({
      vertexShader: EARTH_VERT,
      fragmentShader: EARTH_FRAG,
      uniforms: {
        uDayMap: { value: dayMap },
        uNightMap: { value: nightMap },
        uSpecMap: { value: specMap },
        uSunDir: { value: this.sunDir },
        uTideAxis: { value: new THREE.Vector3(1, 0, 0) },
        uTideAmp: { value: 0 },
        uImpactAxis: { value: new THREE.Vector3(0, 1, 0) },
        uImpactFx: { value: -1 },
      },
    });
    const earthMesh = new THREE.Mesh(new THREE.SphereGeometry(1, 96, 64), this.earthMat);
    this.earthGroup.add(earthMesh);

    this.cloudsMat = new THREE.ShaderMaterial({
      vertexShader: EARTH_VERT,
      fragmentShader: CLOUD_FRAG,
      uniforms: {
        uCloudsMap: { value: cloudsMap },
        uSunDir: { value: this.sunDir },
        uTideAxis: { value: new THREE.Vector3(1, 0, 0) },
        uTideAmp: { value: 0 },
        uImpactAxis: { value: new THREE.Vector3(0, 1, 0) },
        uImpactFx: { value: -1 },
      },
      transparent: true,
      depthWrite: false,
    });
    this.cloudsMesh = new THREE.Mesh(new THREE.SphereGeometry(1.0075, 72, 48), this.cloudsMat);
    this.earthGroup.add(this.cloudsMesh);

    this.atmoMat = new THREE.ShaderMaterial({
      vertexShader: SIMPLE_VERT,
      fragmentShader: ATMO_FRAG,
      uniforms: {
        uSunDir: { value: this.sunDir },
        uImpactAxis: { value: new THREE.Vector3(0, 1, 0) },
        uImpactFx: { value: -1 },
      },
      side: THREE.BackSide,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const atmoMesh = new THREE.Mesh(new THREE.SphereGeometry(1.06, 64, 48), this.atmoMat);
    this.scene.add(atmoMesh);

    // Moon: real texture; exaggerated radius in sandbox, true scale (0.2727 Earth radii) in Moonfall.
    this.moonMat = new THREE.ShaderMaterial({
      vertexShader: MOON_VERT,
      fragmentShader: MOON_FRAG,
      uniforms: {
        uSunDir: { value: this.sunDir },
        uMoonMap: { value: moonMap },
        uRoche: { value: 0 },
        uTidalAxis: { value: new THREE.Vector3(1, 0, 0) },
        uStretch: { value: 0 },
      },
    });
    this.moonMesh = new THREE.Mesh(new THREE.SphereGeometry(0.7, 48, 32), this.moonMat);
    this.moonMesh.visible = false;
    this.scene.add(this.moonMesh);

    // Impact crust/Moon debris chunks (spawned only at contact, not before).
    const rockCount = MF_ROCK_COUNT;
    const rockMat = new THREE.MeshLambertMaterial({ map: moonMap, color: 0xc8ab92, emissive: 0xff3a08, emissiveIntensity: 0.22, flatShading: true });
    this.mfRocks = new THREE.InstancedMesh(new THREE.DodecahedronGeometry(1, 0), rockMat, rockCount);
    this.mfRocks.visible = false;
    this.mfRocks.frustumCulled = false;
    this.mfChunkOrigin = new Float32Array(rockCount * 3);
    this.mfChunkVel = new Float32Array(rockCount * 3);
    this.mfChunkGrav = new Float32Array(rockCount);
    this.mfRockSeeds = new Float32Array(rockCount * 8);
    let rockSeed = 0x1b873593;
    const nextRock = (): number => {
      rockSeed = (Math.imul(rockSeed, 1664525) + 1013904223) | 0;
      return (rockSeed >>> 0) / 4294967296;
    };
    for (let i = 0; i < rockCount; i++) {
      const u = nextRock() * 2 - 1;
      const a = nextRock() * Math.PI * 2;
      const rr = Math.sqrt(1 - u * u);
      const o = i * 8;
      this.mfRockSeeds[o] = Math.cos(a) * rr;
      this.mfRockSeeds[o + 1] = u;
      this.mfRockSeeds[o + 2] = Math.sin(a) * rr;
      this.mfRockSeeds[o + 3] = i < MF_MOON_CHUNKS ? 0.018 + nextRock() * 0.045 : 0.026 + nextRock() * 0.062;
      this.mfRockSeeds[o + 4] = nextRock() * 2 - 1;
      this.mfRockSeeds[o + 5] = nextRock() * 2 - 1;
      this.mfRockSeeds[o + 6] = nextRock() * 2 - 1;
      this.mfRockSeeds[o + 7] = nextRock();
    }
    this.scene.add(this.mfRocks);
    this.mfSunLight = new THREE.DirectionalLight(0xfff4e6, 1.8);
    this.mfSunLight.position.copy(this.sunDir).multiplyScalar(8);
    this.scene.add(this.mfSunLight);

    // Large soft plume blobs (fire/vapour cloud).
    this.mfPlumePos = new Float32Array(MF_PLUME_COUNT * 3);
    this.mfPlumeVel = new Float32Array(MF_PLUME_COUNT * 3);
    this.mfPlumeSize = new Float32Array(MF_PLUME_COUNT);
    this.mfPlumeSeed = new Float32Array(MF_PLUME_COUNT);
    this.mfPlumeGeo = new THREE.BufferGeometry();
    this.mfPlumePosAttr = new THREE.BufferAttribute(this.mfPlumePos, 3).setUsage(THREE.DynamicDrawUsage);
    this.mfPlumeVelAttr = new THREE.BufferAttribute(this.mfPlumeVel, 3).setUsage(THREE.DynamicDrawUsage);
    this.mfPlumeSizeAttr = new THREE.BufferAttribute(this.mfPlumeSize, 1).setUsage(THREE.DynamicDrawUsage);
    this.mfPlumeSeedAttr = new THREE.BufferAttribute(this.mfPlumeSeed, 1).setUsage(THREE.DynamicDrawUsage);
    this.mfPlumeGeo.setAttribute('position', this.mfPlumePosAttr);
    this.mfPlumeGeo.setAttribute('aVel', this.mfPlumeVelAttr);
    this.mfPlumeGeo.setAttribute('aSize', this.mfPlumeSizeAttr);
    this.mfPlumeGeo.setAttribute('aSeed', this.mfPlumeSeedAttr);
    this.mfPlumeGeo.setDrawRange(0, 0);
    this.mfPlumeMat = new THREE.ShaderMaterial({
      vertexShader: MF_PLUME_VERT,
      fragmentShader: MF_PLUME_FRAG,
      uniforms: {
        uFxTime: { value: 0 },
        uPixelRatio: { value: this.renderer.getPixelRatio() },
      },
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.mfPlume = new THREE.Points(this.mfPlumeGeo, this.mfPlumeMat);
    this.mfPlume.frustumCulled = false;
    this.mfPlume.visible = false;
    this.moonfallGroup.add(this.mfPlume);

    // Post-impact warm ejecta disk.
    const ringPos = new Float32Array(MF_RING_COUNT * 3);
    const ringSize = new Float32Array(MF_RING_COUNT);
    const ringSeed = new Float32Array(MF_RING_COUNT);
    let ringState = 0x7f4a7c15;
    const nextRing = (): number => {
      ringState = (Math.imul(ringState, 1664525) + 1013904223) | 0;
      return (ringState >>> 0) / 4294967296;
    };
    const tilt = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(0.42, 0.3, 0.18));
    const rv = new THREE.Vector3();
    for (let i = 0; i < MF_RING_COUNT; i++) {
      const radius = 1.65 + Math.pow(nextRing(), 0.72) * 2.85;
      const angle = nextRing() * Math.PI * 2;
      const y = (nextRing() + nextRing() + nextRing() - 1.5) * (0.04 + radius * 0.035);
      rv.set(Math.cos(angle) * radius, y, Math.sin(angle) * radius).applyMatrix4(tilt);
      const o = i * 3;
      ringPos[o] = rv.x;
      ringPos[o + 1] = rv.y;
      ringPos[o + 2] = rv.z;
      ringSize[i] = 0.7 + nextRing() * 2.0;
      ringSeed[i] = nextRing();
    }
    const ringGeo = new THREE.BufferGeometry();
    ringGeo.setAttribute('position', new THREE.BufferAttribute(ringPos, 3));
    ringGeo.setAttribute('aSize', new THREE.BufferAttribute(ringSize, 1));
    ringGeo.setAttribute('aSeed', new THREE.BufferAttribute(ringSeed, 1));
    this.mfRingMat = new THREE.ShaderMaterial({
      vertexShader: MF_RING_VERT,
      fragmentShader: MF_RING_FRAG,
      uniforms: {
        uRingTime: { value: 0 },
        uRingAlpha: { value: 0 },
        uPixelRatio: { value: this.renderer.getPixelRatio() },
      },
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.mfRing = new THREE.Points(ringGeo, this.mfRingMat);
    this.mfRing.frustumCulled = false;
    this.mfRing.visible = false;
    this.moonfallGroup.add(this.mfRing);

    // --- Stars ---
    this.scene.add(this.buildStars());

    // --- Satellite point cloud ---
    this.positions = new Float32Array(opts.count * 3);
    this.alphas = new Float32Array(opts.count).fill(1);
    this.posAttr = new THREE.BufferAttribute(this.positions, 3);
    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    this.alphaAttr = new THREE.BufferAttribute(this.alphas, 1);
    this.alphaAttr.setUsage(THREE.DynamicDrawUsage);
    const satGeo = new THREE.BufferGeometry();
    satGeo.setAttribute('position', this.posAttr);
    satGeo.setAttribute('aColor', new THREE.BufferAttribute(opts.colors, 3));
    satGeo.setAttribute('aAlpha', this.alphaAttr);
    const satMat = new THREE.ShaderMaterial({
      vertexShader: SAT_VERT,
      fragmentShader: SAT_FRAG,
      uniforms: {
        uSize: { value: 8.4 },
        uPixelRatio: { value: this.renderer.getPixelRatio() },
      },
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.points = new THREE.Points(satGeo, satMat);
    this.points.frustumCulled = false;
    this.scene.add(this.points);

    // --- Selection + observer visuals ---
    const dotTex = makeDotTexture();
    const ringTex = makeRingTexture();

    const orbitGeo = new THREE.BufferGeometry();
    orbitGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(ORBIT_SAMPLES * 3), 3).setUsage(THREE.DynamicDrawUsage));
    this.orbitLine = new THREE.Line(
      orbitGeo,
      new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.6, blending: THREE.AdditiveBlending, depthWrite: false }),
    );
    this.orbitLine.frustumCulled = false;
    this.orbitLine.visible = false;
    this.scene.add(this.orbitLine);

    const groundGeo = new THREE.BufferGeometry();
    groundGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(ORBIT_SAMPLES * 3), 3).setUsage(THREE.DynamicDrawUsage));
    this.groundLine = new THREE.Line(
      groundGeo,
      new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.42, blending: THREE.AdditiveBlending, depthWrite: false }),
    );
    this.groundLine.frustumCulled = false;
    this.groundLine.visible = false;
    this.earthGroup.add(this.groundLine);

    this.groundDot = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: dotTex, color: 0xffffff, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false }),
    );
    this.groundDot.scale.set(0.05, 0.05, 1);
    this.groundDot.visible = false;
    this.earthGroup.add(this.groundDot);

    this.selMarker = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: ringTex, color: 0xffffff, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false }),
    );
    this.selMarker.scale.set(0.085, 0.085, 1);
    this.selMarker.visible = false;
    this.scene.add(this.selMarker);

    this.observerMarker = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: ringTex, color: new THREE.Color('#ffb347'), blending: THREE.AdditiveBlending, transparent: true, depthWrite: false }),
    );
    this.observerMarker.scale.set(0.07, 0.07, 1);
    this.observerMarker.visible = false;
    this.earthGroup.add(this.observerMarker);

    // --- Sandbox visuals (hidden until sandbox mode) ---
    this.sandboxGroup = new THREE.Group();
    this.sandboxGroup.visible = false;
    const sbOrbitGeo = new THREE.BufferGeometry();
    this.sandboxOrbitAttr = new THREE.BufferAttribute(new Float32Array(ORBIT_SAMPLES * 3), 3).setUsage(THREE.DynamicDrawUsage);
    sbOrbitGeo.setAttribute('position', this.sandboxOrbitAttr);
    const sbOrbit = new THREE.Line(
      sbOrbitGeo,
      new THREE.LineBasicMaterial({ color: 0xffc857, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false }),
    );
    sbOrbit.frustumCulled = false;
    this.sandboxGroup.add(sbOrbit);
    this.sandboxVessel = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: ringTex, color: new THREE.Color('#ffe3a0'), blending: THREE.AdditiveBlending, transparent: true, depthWrite: false }),
    );
    this.sandboxVessel.scale.set(0.09, 0.09, 1);
    this.sandboxVesselDot = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: dotTex, color: new THREE.Color('#fff6de'), blending: THREE.AdditiveBlending, transparent: true, depthWrite: false }),
    );
    this.sandboxVesselDot.scale.set(0.055, 0.055, 1);
    this.sandboxGroup.add(this.sandboxVessel, this.sandboxVesselDot);
    this.sandboxFlash = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: dotTex, color: new THREE.Color('#ffe9b8'), blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, depthTest: false, opacity: 0 }),
    );
    this.sandboxFlash.scale.set(0.3, 0.3, 1);
    this.sandboxFlash.visible = false;
    this.sandboxGroup.add(this.sandboxFlash);
    const sbPrevGeo = new THREE.BufferGeometry();
    this.sandboxPreviewAttr = new THREE.BufferAttribute(new Float32Array(ORBIT_SAMPLES * 3), 3).setUsage(THREE.DynamicDrawUsage);
    sbPrevGeo.setAttribute('position', this.sandboxPreviewAttr);
    this.sandboxPreviewLine = new THREE.Line(
      sbPrevGeo,
      new THREE.LineBasicMaterial({ color: 0x6fd3ff, transparent: true, opacity: 0.85, blending: THREE.AdditiveBlending, depthWrite: false }),
    );
    this.sandboxPreviewLine.frustumCulled = false;
    this.sandboxPreviewLine.visible = false;
    this.sandboxGroup.add(this.sandboxPreviewLine);
    this.sandboxNodeMarker = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: ringTex, color: new THREE.Color('#6fd3ff'), blending: THREE.AdditiveBlending, transparent: true, depthWrite: false }),
    );
    this.sandboxNodeMarker.scale.set(0.07, 0.07, 1);
    this.sandboxNodeMarker.visible = false;
    this.sandboxGroup.add(this.sandboxNodeMarker);
    this.sandboxTargetMarker = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: ringTex, color: new THREE.Color('#ff7b9c'), blending: THREE.AdditiveBlending, transparent: true, depthWrite: false }),
    );
    this.sandboxTargetMarker.scale.set(0.075, 0.075, 1);
    this.sandboxTargetMarker.visible = false;
    this.sandboxGroup.add(this.sandboxTargetMarker);
    this.scene.add(this.sandboxGroup);
    this.sandboxSite = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: ringTex, color: new THREE.Color('#ffc857'), blending: THREE.AdditiveBlending, transparent: true, depthWrite: false }),
    );
    this.sandboxSite.scale.set(0.075, 0.075, 1);
    this.sandboxSite.visible = false;
    this.earthGroup.add(this.sandboxSite);

    // --- Moonfall impact visuals (hidden until contact) ---
    this.moonfallGroup.visible = false;
    this.mfFlash = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: dotTex, color: new THREE.Color('#ffd9a0'), blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, depthTest: false, opacity: 0 }),
    );
    this.mfFlash.visible = false;
    this.moonfallGroup.add(this.mfFlash);
    this.mfShock = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: ringTex, color: new THREE.Color('#ff8a4a'), blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, depthTest: false, opacity: 0 }),
    );
    this.mfShock.visible = false;
    this.moonfallGroup.add(this.mfShock);
    this.mfEjectaPos = new Float32Array(MF_EJECTA_COUNT * 3);
    this.mfEjectaVel = new Float32Array(MF_EJECTA_COUNT * 3);
    this.mfEjectaGrav = new Float32Array(MF_EJECTA_COUNT);
    this.mfEjectaSize = new Float32Array(MF_EJECTA_COUNT);
    this.mfEjectaSeed = new Float32Array(MF_EJECTA_COUNT);
    const ejectaGeo = new THREE.BufferGeometry();
    this.mfEjectaGeo = ejectaGeo;
    this.mfEjectaPosAttr = new THREE.BufferAttribute(this.mfEjectaPos, 3).setUsage(THREE.DynamicDrawUsage);
    this.mfEjectaVelAttr = new THREE.BufferAttribute(this.mfEjectaVel, 3).setUsage(THREE.DynamicDrawUsage);
    this.mfEjectaGravAttr = new THREE.BufferAttribute(this.mfEjectaGrav, 1).setUsage(THREE.DynamicDrawUsage);
    this.mfEjectaSizeAttr = new THREE.BufferAttribute(this.mfEjectaSize, 1).setUsage(THREE.DynamicDrawUsage);
    this.mfEjectaSeedAttr = new THREE.BufferAttribute(this.mfEjectaSeed, 1).setUsage(THREE.DynamicDrawUsage);
    ejectaGeo.setAttribute('position', this.mfEjectaPosAttr);
    ejectaGeo.setAttribute('aVel', this.mfEjectaVelAttr);
    ejectaGeo.setAttribute('aGrav', this.mfEjectaGravAttr);
    ejectaGeo.setAttribute('aSize', this.mfEjectaSizeAttr);
    ejectaGeo.setAttribute('aSeed', this.mfEjectaSeedAttr);
    ejectaGeo.setDrawRange(0, 0);
    this.mfEjectaMat = new THREE.ShaderMaterial({
      vertexShader: MF_EJECTA_VERT,
      fragmentShader: MF_EJECTA_FRAG,
      uniforms: {
        uFxTime: { value: 0 },
        uPixelRatio: { value: this.renderer.getPixelRatio() },
      },
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.mfEjecta = new THREE.Points(ejectaGeo, this.mfEjectaMat);
    this.mfEjecta.frustumCulled = false;
    this.mfEjecta.visible = false;
    this.moonfallGroup.add(this.mfEjecta);
    this.scene.add(this.moonfallGroup);

    // --- Post-processing ---
    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.composer.addPass(new UnrealBloomPass(new THREE.Vector2(1, 1), 0.42, 0.55, 0.8));
    this.composer.addPass(new OutputPass());

    this.resize();
  }

  private buildStars(): THREE.Group {
    const group = new THREE.Group();
    const layers: Array<{ count: number; size: number; opacity: number }> = [
      { count: 3600, size: 1.5, opacity: 0.8 },
      { count: 260, size: 2.6, opacity: 0.95 },
    ];
    for (const layer of layers) {
      const pos = new Float32Array(layer.count * 3);
      const col = new Float32Array(layer.count * 3);
      for (let i = 0; i < layer.count; i++) {
        const u = Math.random() * 2 - 1;
        const a = Math.random() * Math.PI * 2;
        const r = Math.sqrt(1 - u * u);
        const R = 320 + Math.random() * 220;
        pos[i * 3] = Math.cos(a) * r * R;
        pos[i * 3 + 1] = u * R;
        pos[i * 3 + 2] = Math.sin(a) * r * R;
        const warm = Math.random();
        const b = 0.55 + Math.random() * 0.45;
        col[i * 3] = b * (0.82 + warm * 0.2);
        col[i * 3 + 1] = b * (0.88 + (1 - Math.abs(warm - 0.5) * 2) * 0.08);
        col[i * 3 + 2] = b * (1.0 - warm * 0.18);
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
      const mat = new THREE.PointsMaterial({
        size: layer.size,
        sizeAttenuation: false,
        vertexColors: true,
        transparent: true,
        opacity: layer.opacity,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      group.add(new THREE.Points(geo, mat));
    }
    return group;
  }

  resize(): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.renderer.setSize(w, h, false);
    const ratio = this.renderer.getPixelRatio();
    this.composer.setPixelRatio(ratio);
    this.composer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    const satMat = this.points.material as THREE.ShaderMaterial;
    satMat.uniforms.uPixelRatio.value = ratio;
    this.mfEjectaMat.uniforms.uPixelRatio.value = ratio;
    this.mfPlumeMat.uniforms.uPixelRatio.value = ratio;
    this.mfRingMat.uniforms.uPixelRatio.value = ratio;
  }

  setSky(gmst: number, sunScene: [number, number, number]): void {
    this.earthGroup.rotation.y = gmst;
    this.sunDir.set(sunScene[0], sunScene[1], sunScene[2]).normalize();
    this.mfSunLight.position.copy(this.sunDir).multiplyScalar(8);
  }

  updatePositions(buffer: Float32Array): void {
    this.positions.set(buffer);
    this.posAttr.needsUpdate = true;
    const sel = this.selectedIndex;
    if (sel >= 0) {
      const o = sel * 3;
      this.selMarker.position.set(this.positions[o], this.positions[o + 1], this.positions[o + 2]);
    }
  }

  setAlphas(values: Float32Array): void {
    this.alphas.set(values);
    this.alphaAttr.needsUpdate = true;
  }

  setSelection(index: number, cat: Cat): void {
    this.selectedIndex = index;
    if (index < 0) {
      this.selMarker.visible = false;
      this.groundDot.visible = false;
      this.orbitLine.visible = false;
      this.groundLine.visible = false;
      return;
    }
    const color = new THREE.Color(CAT_META[cat].color);
    (this.orbitLine.material as THREE.LineBasicMaterial).color.copy(color);
    (this.groundLine.material as THREE.LineBasicMaterial).color.copy(color);
    (this.groundDot.material as THREE.SpriteMaterial).color.copy(color);
    (this.selMarker.material as THREE.SpriteMaterial).color.copy(color);
    this.selMarker.visible = true;
    this.groundDot.visible = false;
    this.orbitLine.visible = false;
    this.groundLine.visible = false;
  }

  updateSelectionGeometry(orbit: Float32Array, groundTrack: Float32Array): void {
    if (this.selectedIndex < 0) return;
    const orbitAttr = this.orbitLine.geometry.getAttribute('position') as THREE.BufferAttribute;
    (orbitAttr.array as Float32Array).set(orbit);
    orbitAttr.needsUpdate = true;
    const groundAttr = this.groundLine.geometry.getAttribute('position') as THREE.BufferAttribute;
    (groundAttr.array as Float32Array).set(groundTrack);
    groundAttr.needsUpdate = true;
    this.orbitLine.visible = true;
    this.groundLine.visible = true;
  }

  setGroundDot(lat: number | null, lon: number | null): void {
    if (lat === null || lon === null || this.selectedIndex < 0) {
      this.groundDot.visible = false;
      return;
    }
    const p = latLonToEarthLocal(lat, lon, 1.012);
    this.groundDot.position.set(p[0], p[1], p[2]);
    this.groundDot.visible = true;
  }

  setObserver(lat: number, lon: number): void {
    const p = latLonToEarthLocal(lat, lon, 1.012);
    this.observerMarker.position.set(p[0], p[1], p[2]);
    this.observerMarker.visible = true;
  }

  setSandboxActive(on: boolean): void {
    this.sandboxActive = on;
    this.sandboxGroup.visible = on;
    if (!on) this.sandboxSite.visible = false;
    this.moonMesh.visible = this.moonfallActive || on;
    this.moonMesh.scale.setScalar(this.moonfallActive ? MOON_TRUE_SCALE : 1);
    if (!on && !this.moonfallActive) this.moonMat.uniforms.uRoche.value = 0;
  }

  setMoonPosition(x: number, y: number, z: number): void {
    this.moonMesh.position.set(x, y, z);
  }

  setMoonfallActive(on: boolean): void {
    this.moonfallActive = on;
    this.points.visible = !on;
    if (on) {
      this.observerMarker.visible = false;
      this.selMarker.visible = false;
      this.orbitLine.visible = false;
      this.groundLine.visible = false;
      this.groundDot.visible = false;
      this.cloudsMesh.rotation.y = 0;
      this.moonMesh.visible = true;
      this.moonMesh.scale.setScalar(MOON_TRUE_SCALE);
      this.moonMat.uniforms.uRoche.value = 0;
    } else {
      this.observerMarker.visible = true;
      this.moonMesh.visible = this.sandboxActive;
      this.moonMesh.scale.setScalar(1);
      this.cloudsMesh.rotation.y = this.elapsed * 0.0035;
      this.resetMoonfallFx();
    }
  }

  setMoonfallMoon(x: number, y: number, z: number, visible: boolean, roche: number): void {
    const p = Math.max(0, Math.min(1, roche));
    this.moonMesh.position.set(x, y, z);
    this.moonMesh.visible = this.moonfallActive && visible;
    this.moonMesh.scale.setScalar(MOON_TRUE_SCALE);
    this.moonMat.uniforms.uRoche.value = Math.max(0, Math.min(1, (p - 0.08) / 0.92));
    const len = Math.hypot(x, y, z) || 1;
    this.moonMat.uniforms.uTidalAxis.value.set(-x / len, -y / len, -z / len);
    this.moonMat.uniforms.uStretch.value = p * p * 0.22;
  }

  setMoonfallTide(moonX: number, moonY: number, moonZ: number, amp: number): void {
    const len = Math.hypot(moonX, moonY, moonZ);
    let lx = 1;
    let ly = 0;
    let lz = 0;
    if (len > 1e-9) {
      const wx = moonX / len;
      const wy = moonY / len;
      const wz = moonZ / len;
      const th = this.earthGroup.rotation.y;
      const c = Math.cos(th);
      const s = Math.sin(th);
      lx = wx * c - wz * s;
      ly = wy;
      lz = wx * s + wz * c;
    }
    for (const mat of [this.earthMat, this.cloudsMat]) {
      mat.uniforms.uTideAxis.value.set(lx, ly, lz);
      mat.uniforms.uTideAmp.value = amp;
    }
  }

  resetMoonfallFx(): void {
    for (const mat of [this.earthMat, this.cloudsMat, this.atmoMat]) {
      mat.uniforms.uImpactFx.value = -1;
    }
    this.earthMat.uniforms.uTideAmp.value = 0;
    this.cloudsMat.uniforms.uTideAmp.value = 0;
    this.moonMat.uniforms.uRoche.value = 0;
    this.moonMat.uniforms.uStretch.value = 0;
    this.mfRocks.visible = false;
    this.moonfallGroup.visible = false;
    this.mfFlash.visible = false;
    this.mfShock.visible = false;
    this.mfEjecta.visible = false;
    this.mfEjectaGeo.setDrawRange(0, 0);
    this.mfPlume.visible = false;
    this.mfPlumeGeo.setDrawRange(0, 0);
    this.mfRing.visible = false;
    this.mfRingMat.uniforms.uRingAlpha.value = 0;
    this.mfShakeAmp = 0;
  }

  startMoonfallImpact(ix: number, iy: number, iz: number): void {
    const len = Math.hypot(ix, iy, iz) || 1;
    const nx = ix / len;
    const ny = iy / len;
    const nz = iz / len;
    this.mfImpactNormal.set(nx, ny, nz);
    const th = this.earthGroup.rotation.y;
    const c = Math.cos(th);
    const s = Math.sin(th);
    const lx = nx * c - nz * s;
    const ly = ny;
    const lz = nx * s + nz * c;
    for (const mat of [this.earthMat, this.cloudsMat, this.atmoMat]) {
      mat.uniforms.uImpactAxis.value.set(lx, ly, lz);
      mat.uniforms.uImpactFx.value = 0;
    }
    this.spawnMoonfallEjecta(nx, ny, nz);
    this.spawnMoonfallPlume(nx, ny, nz);
    this.spawnMoonfallChunks(nx, ny, nz);
    this.moonfallGroup.visible = true;
    this.mfEjecta.visible = true;
    this.mfEjectaMat.uniforms.uFxTime.value = 0;
    this.mfPlume.visible = true;
    this.mfPlumeMat.uniforms.uFxTime.value = 0;
    this.mfRing.visible = false;
    this.mfRingMat.uniforms.uRingAlpha.value = 0;
    this.mfRocks.visible = true;
    this.mfFlash.visible = true;
    this.mfFlash.position.set(nx * 1.03, ny * 1.03, nz * 1.03);
    this.mfFlash.material.opacity = 1;
    this.mfFlash.scale.set(1.1, 1.1, 1);
    this.mfShock.visible = true;
    this.mfShock.position.set(nx * 1.02, ny * 1.02, nz * 1.02);
    this.mfShock.material.opacity = 0.95;
    this.mfShock.scale.set(0.5, 0.5, 1);
    this.mfShakeAmp = 0.3;
  }

  updateMoonfallFx(t: number): void {
    if (!this.moonfallActive) return;
    this.earthMat.uniforms.uImpactFx.value = t;
    this.cloudsMat.uniforms.uImpactFx.value = t;
    this.atmoMat.uniforms.uImpactFx.value = t;
    this.mfEjectaMat.uniforms.uFxTime.value = t;
    this.mfPlumeMat.uniforms.uFxTime.value = t;
    const fade = Math.exp(-t * 3.0);
    this.mfFlash.material.opacity = Math.max(0, fade);
    const fs = 0.45 + t * 1.5;
    this.mfFlash.scale.set(fs, fs, 1);
    this.mfFlash.visible = t < 2.4 && fade > 0.01;
    const ringA = Math.exp(-t * 0.62) * Math.min(1, t * 5);
    this.mfShock.material.opacity = Math.max(0, ringA * 0.42);
    const rs = 0.35 + t * 1.15;
    this.mfShock.scale.set(rs, rs, 1);
    this.mfShock.visible = t < 8 && ringA > 0.01;
    this.mfEjecta.visible = t < 42;
    this.mfPlume.visible = t < 32;
    const ringRamp = Math.min(1, Math.max(0, (t - 0.6) / 3.0));
    const ringFade = 1 - Math.min(1, Math.max(0, (t - 42) / 30));
    this.mfRingMat.uniforms.uRingTime.value = t;
    this.mfRingMat.uniforms.uRingAlpha.value = ringRamp * (0.5 + 0.25 * Math.exp(-t * 0.035)) * ringFade;
    this.mfRing.visible = ringRamp > 0 && ringFade > 0.01;
    this.updateMfChunks(t);
  }

  private updateMfChunks(t: number): void {
    if (t < 0 || t > 34) {
      this.mfRocks.visible = false;
      return;
    }
    this.mfRocks.visible = this.moonfallActive;
    const count = this.mfRockSeeds.length / 8;
    const shrink = 1 - Math.min(1, Math.max(0, (t - 24) / 10)) * 0.68;
    for (let i = 0; i < count; i++) {
      const o8 = i * 8;
      const o3 = i * 3;
      const ox = this.mfChunkOrigin[o3];
      const oy = this.mfChunkOrigin[o3 + 1];
      const oz = this.mfChunkOrigin[o3 + 2];
      const vx = this.mfChunkVel[o3];
      const vy = this.mfChunkVel[o3 + 1];
      const vz = this.mfChunkVel[o3 + 2];
      const g = this.mfChunkGrav[i];
      const r0 = Math.hypot(ox, oy, oz) || 1;
      const pull = (0.5 * g * t * t) / r0;
      const px = ox + vx * t - ox * pull;
      const py = oy + vy * t - oy * pull;
      const pz = oz + vz * t - oz * pull;
      if (px * px + py * py + pz * pz < 0.86 * 0.86) {
        this._rockScale.set(0, 0, 0);
        this._rockMat.compose(this._rockPos.set(px, py, pz), this._rockQuat.identity(), this._rockScale);
        this.mfRocks.setMatrixAt(i, this._rockMat);
        continue;
      }
      this._rockPos.set(px, py, pz);
      this._rockEuler.set(
        this.mfRockSeeds[o8 + 4] * t * 0.6,
        this.mfRockSeeds[o8 + 5] * t * 0.5,
        this.mfRockSeeds[o8 + 6] * t * 0.55,
      );
      this._rockQuat.setFromEuler(this._rockEuler);
      const size = this.mfRockSeeds[o8 + 3] * shrink * (1 + (Math.min(1, Math.max(0, (t - 1.5) / 6)) * 0.15) * (i >= MF_MOON_CHUNKS ? 1 : 0));
      const phase = this.mfRockSeeds[o8 + 7];
      this._rockScale.set(size * (0.8 + phase * 0.5), size, size * (1.2 - phase * 0.4));
      this._rockMat.compose(this._rockPos, this._rockQuat, this._rockScale);
      this.mfRocks.setMatrixAt(i, this._rockMat);
    }
    this.mfRocks.instanceMatrix.needsUpdate = true;
  }

  private spawnMoonfallPlume(nx: number, ny: number, nz: number): void {
    const upX = Math.abs(ny) < 0.9 ? 0 : 1;
    const upY = Math.abs(ny) < 0.9 ? 1 : 0;
    let t1x = upY * nz;
    let t1y = -upX * nz;
    let t1z = upX * ny - upY * nx;
    const l1 = Math.hypot(t1x, t1y, t1z) || 1;
    t1x /= l1;
    t1y /= l1;
    t1z /= l1;
    const t2x = ny * t1z - nz * t1y;
    const t2y = nz * t1x - nx * t1z;
    const t2z = nx * t1y - ny * t1x;
    let seed = 0x2545f491;
    const rnd = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
      return (seed >>> 0) / 4294967296;
    };
    for (let i = 0; i < MF_PLUME_COUNT; i++) {
      const ang = Math.sqrt(rnd()) * 0.42;
      const phi = rnd() * Math.PI * 2;
      const cp = Math.cos(phi);
      const sp = Math.sin(phi);
      const tx = t1x * cp + t2x * sp;
      const ty = t1y * cp + t2y * sp;
      const tz = t1z * cp + t2z * sp;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const dx = nx * ca + tx * sa;
      const dy = ny * ca + ty * sa;
      const dz = nz * ca + tz * sa;
      const o = i * 3;
      this.mfPlumePos[o] = dx * 1.01;
      this.mfPlumePos[o + 1] = dy * 1.01;
      this.mfPlumePos[o + 2] = dz * 1.01;
      const lateral = 0.35 + rnd() * 0.6;
      const lift = 0.18 + rnd() * 0.5;
      const radial = 0.12 + rnd() * 0.4;
      this.mfPlumeVel[o] = dx * radial + nx * lift + tx * lateral;
      this.mfPlumeVel[o + 1] = dy * radial + ny * lift + ty * lateral;
      this.mfPlumeVel[o + 2] = dz * radial + nz * lift + tz * lateral;
      this.mfPlumeSize[i] = 0.7 + rnd() * 1.7;
      this.mfPlumeSeed[i] = rnd();
    }
    this.mfPlumePosAttr.needsUpdate = true;
    this.mfPlumeVelAttr.needsUpdate = true;
    this.mfPlumeSizeAttr.needsUpdate = true;
    this.mfPlumeSeedAttr.needsUpdate = true;
    this.mfPlumeGeo.setDrawRange(0, MF_PLUME_COUNT);
  }

  private spawnMoonfallChunks(nx: number, ny: number, nz: number): void {
    const upX = Math.abs(ny) < 0.9 ? 0 : 1;
    const upY = Math.abs(ny) < 0.9 ? 1 : 0;
    let t1x = upY * nz;
    let t1y = -upX * nz;
    let t1z = upX * ny - upY * nx;
    const l1 = Math.hypot(t1x, t1y, t1z) || 1;
    t1x /= l1;
    t1y /= l1;
    t1z /= l1;
    const t2x = ny * t1z - nz * t1y;
    const t2y = nz * t1x - nx * t1z;
    const t2z = nx * t1y - ny * t1x;
    let seed = 0x6d2b79f5;
    const rnd = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
      return (seed >>> 0) / 4294967296;
    };
    const count = this.mfRockSeeds.length / 8;
    for (let i = 0; i < count; i++) {
      const o = i * 3;
      const phi = rnd() * Math.PI * 2;
      const cp = Math.cos(phi);
      const sp = Math.sin(phi);
      const tx = t1x * cp + t2x * sp;
      const ty = t1y * cp + t2y * sp;
      const tz = t1z * cp + t2z * sp;
      let ox: number;
      let oy: number;
      let oz: number;
      let speed: number;
      if (i < MF_MOON_CHUNKS) {
        // Shattered Moon chunks at the contact point.
        const jitter = (rnd() - 0.5) * 0.45;
        const jitter2 = (rnd() - 0.5) * 0.45;
        ox = nx * 1.22 + tx * jitter + t1x * jitter2;
        oy = ny * 1.22 + ty * jitter + t1y * jitter2;
        oz = nz * 1.22 + tz * jitter + t1z * jitter2;
        speed = 0.18 + rnd() * 0.34;
        const side = (rnd() - 0.5) * 0.85;
        this.mfChunkVel[o] = nx * speed + tx * side + t1x * (rnd() - 0.5) * 0.4;
        this.mfChunkVel[o + 1] = ny * speed + ty * side + t1y * (rnd() - 0.5) * 0.4;
        this.mfChunkVel[o + 2] = nz * speed + tz * side + t1z * (rnd() - 0.5) * 0.4;
        this.mfChunkGrav[i] = 0.002 + rnd() * 0.01;
      } else {
        // Earth crust shards: mostly near the impact, some global shrapnel.
        const global = rnd() < 0.3;
        let dx: number;
        let dy: number;
        let dz: number;
        if (global) {
          const u = rnd() * 2 - 1;
          const a = rnd() * Math.PI * 2;
          const rr = Math.sqrt(1 - u * u);
          dx = Math.cos(a) * rr;
          dy = u;
          dz = Math.sin(a) * rr;
          speed = 0.14 + rnd() * 0.38;
        } else {
          const ang = Math.sqrt(rnd()) * 1.05;
          const ca = Math.cos(ang);
          const sa = Math.sin(ang);
          dx = nx * ca + tx * sa;
          dy = ny * ca + ty * sa;
          dz = nz * ca + tz * sa;
          speed = 0.2 + rnd() * 0.62;
        }
        ox = dx * 1.015;
        oy = dy * 1.015;
        oz = dz * 1.015;
        const nudge = global ? 0 : 0.08 + rnd() * 0.26;
        this.mfChunkVel[o] = dx * speed + nx * nudge + tx * (rnd() - 0.5) * speed * 0.8;
        this.mfChunkVel[o + 1] = dy * speed + ny * nudge + ty * (rnd() - 0.5) * speed * 0.8;
        this.mfChunkVel[o + 2] = dz * speed + nz * nudge + tz * (rnd() - 0.5) * speed * 0.8;
        this.mfChunkGrav[i] = 0.004 + rnd() * 0.02;
      }
      this.mfChunkOrigin[o] = ox;
      this.mfChunkOrigin[o + 1] = oy;
      this.mfChunkOrigin[o + 2] = oz;
    }
  }

  private spawnMoonfallEjecta(nx: number, ny: number, nz: number): void {
    const upX = Math.abs(ny) < 0.9 ? 0 : 1;
    const upY = Math.abs(ny) < 0.9 ? 1 : 0;
    const upZ = 0;
    // t1 = normalize(up x n), t2 = n x t1
    let t1x = upY * nz - upZ * ny;
    let t1y = upZ * nx - upX * nz;
    let t1z = upX * ny - upY * nx;
    const l1 = Math.hypot(t1x, t1y, t1z) || 1;
    t1x /= l1;
    t1y /= l1;
    t1z /= l1;
    const t2x = ny * t1z - nz * t1y;
    const t2y = nz * t1x - nx * t1z;
    const t2z = nx * t1y - ny * t1x;
    let seed = 0x5f3759df;
    const rnd = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
      return (seed >>> 0) / 4294967296;
    };
    for (let i = 0; i < MF_EJECTA_COUNT; i++) {
      const ang = Math.sqrt(rnd()) * 0.36;
      const phi = rnd() * Math.PI * 2;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const cp = Math.cos(phi);
      const sp = Math.sin(phi);
      const tx = t1x * cp + t2x * sp;
      const ty = t1y * cp + t2y * sp;
      const tz = t1z * cp + t2z * sp;
      const dx = nx * ca + tx * sa;
      const dy = ny * ca + ty * sa;
      const dz = nz * ca + tz * sa;
      const r0 = 0.997 + rnd() * 0.02;
      const o = i * 3;
      this.mfEjectaPos[o] = dx * r0;
      this.mfEjectaPos[o + 1] = dy * r0;
      this.mfEjectaPos[o + 2] = dz * r0;

      const kind = rnd();
      const phi2 = rnd() * Math.PI * 2;
      const c2 = Math.cos(phi2);
      const s2 = Math.sin(phi2);
      const lx = t1x * c2 + t2x * s2;
      const ly = t1y * c2 + t2y * s2;
      const lz = t1z * c2 + t2z * s2;
      let vx: number;
      let vy: number;
      let vz: number;
      let speed: number;
      let grav: number;
      let size: number;
      if (kind < 0.55) {
        const a = 0.35 + rnd() * 0.55;
        const b = 0.35 + rnd() * 0.85;
        const c = 0.55 + rnd() * 1.2;
        vx = dx * a + nx * c + lx * b;
        vy = dy * a + ny * c + ly * b;
        vz = dz * a + nz * c + lz * b;
        speed = 0.35 + Math.pow(rnd(), 1.7) * 1.3;
        grav = 0.004 + rnd() * 0.02;
        size = 0.7 + rnd() * 2.0;
      } else if (kind < 0.82) {
        const a = 0.3 + rnd() * 0.45;
        const b = 0.45 + rnd() * 0.75;
        const c = 0.08 + rnd() * 0.3;
        vx = dx * a + nx * c + lx * b;
        vy = dy * a + ny * c + ly * b;
        vz = dz * a + nz * c + lz * b;
        speed = 0.18 + rnd() * 0.5;
        grav = 0.006 + rnd() * 0.018;
        size = 0.8 + rnd() * 1.5;
      } else {
        const b = rnd() * 0.35;
        vx = lx + nx * 0.15 + tx * b;
        vy = ly + ny * 0.15 + ty * b;
        vz = lz + nz * 0.15 + tz * b;
        speed = 0.42 + rnd() * 0.5;
        grav = 0.008 + rnd() * 0.02;
        size = 0.6 + rnd() * 1.1;
      }
      const inv = speed / (Math.hypot(vx, vy, vz) || 1);
      this.mfEjectaVel[o] = vx * inv;
      this.mfEjectaVel[o + 1] = vy * inv;
      this.mfEjectaVel[o + 2] = vz * inv;
      this.mfEjectaGrav[i] = grav;
      this.mfEjectaSize[i] = size;
      this.mfEjectaSeed[i] = rnd();
    }
    this.mfEjectaPosAttr.needsUpdate = true;
    this.mfEjectaVelAttr.needsUpdate = true;
    this.mfEjectaGravAttr.needsUpdate = true;
    this.mfEjectaSizeAttr.needsUpdate = true;
    this.mfEjectaSeedAttr.needsUpdate = true;
    this.mfEjectaGeo.setDrawRange(0, MF_EJECTA_COUNT);
  }

  focusOnOrigin(): void {
    this.controls.target.set(0, 0, 0);
    this.camera.position.set(0.6, 1.25, 3.7);
    this.controls.update();
  }

  focusOnPoint(x: number, y: number, z: number, distance = 5): void {
    this.controls.target.set(x, y, z);
    const dx = 0.24;
    const dy = 0.33;
    const dz = 1;
    const len = Math.hypot(dx, dy, dz);
    this.camera.position.set(x + (dx / len) * distance, y + (dy / len) * distance, z + (dz / len) * distance);
    this.controls.update();
  }

  setSandboxVessel(x: number, y: number, z: number): void {
    this.sandboxVessel.position.set(x, y, z);
    this.sandboxVesselDot.position.set(x, y, z);
  }

  setSandboxOrbit(positions: Float32Array): void {
    (this.sandboxOrbitAttr.array as Float32Array).set(positions);
    this.sandboxOrbitAttr.needsUpdate = true;
  }

  setSandboxSite(lat: number | null, lon: number | null): void {
    if (lat === null || lon === null) {
      this.sandboxSite.visible = false;
      return;
    }
    const p = latLonToEarthLocal(lat, lon, 1.012);
    this.sandboxSite.position.set(p[0], p[1], p[2]);
    this.sandboxSite.visible = true;
  }

  setSandboxPreview(positions: Float32Array | null): void {
    if (!positions) {
      this.sandboxPreviewLine.visible = false;
      return;
    }
    (this.sandboxPreviewAttr.array as Float32Array).set(positions);
    this.sandboxPreviewAttr.needsUpdate = true;
    this.sandboxPreviewLine.visible = true;
  }

  setSandboxNode(x: number | null, y = 0, z = 0): void {
    if (x === null) {
      this.sandboxNodeMarker.visible = false;
      return;
    }
    this.sandboxNodeMarker.position.set(x, y, z);
    this.sandboxNodeMarker.visible = true;
  }

  setSandboxTarget(x: number | null, y = 0, z = 0): void {
    if (x === null) {
      this.sandboxTargetMarker.visible = false;
      return;
    }
    this.sandboxTargetMarker.position.set(x, y, z);
    this.sandboxTargetMarker.visible = true;
  }

  sandboxBurnFlash(x: number, y: number, z: number): void {
    this.sandboxFlash.position.set(x, y, z);
    this.flashLife = 1;
    this.sandboxFlash.visible = true;
    this.sandboxFlash.material.opacity = 1;
  }

  private occluded(px: number, py: number, pz: number): boolean {
    const c = this.camera.position;
    const dx = px - c.x;
    const dy = py - c.y;
    const dz = pz - c.z;
    const len2 = dx * dx + dy * dy + dz * dz;
    if (len2 < 1e-9) return false;
    const t = -(c.x * dx + c.y * dy + c.z * dz) / len2;
    if (t <= 0 || t >= 1) return false;
    const qx = c.x + dx * t;
    const qy = c.y + dy * t;
    const qz = c.z + dz * t;
    return qx * qx + qy * qy + qz * qz < 0.992;
  }

  pickSatellite(clientX: number, clientY: number, maxPx = 14): number | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    this.camera.updateMatrixWorld();
    const vp = this._vp.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse);
    const e = vp.elements;
    const pos = this.positions;
    const alphas = this.alphas;
    const W = rect.width;
    const H = rect.height;
    let best = -1;
    let bestD = maxPx * maxPx;
    for (let i = 0; i < this.count; i++) {
      if (alphas[i] < 0.01) continue;
      const o = i * 3;
      const x = pos[o];
      const y = pos[o + 1];
      const z = pos[o + 2];
      const w = e[3] * x + e[7] * y + e[11] * z + e[15];
      if (w <= 0) continue;
      const sx = (e[0] * x + e[4] * y + e[8] * z + e[12]) / w;
      const sy = (e[1] * x + e[5] * y + e[9] * z + e[13]) / w;
      const sz = (e[2] * x + e[6] * y + e[10] * z + e[14]) / w;
      if (sz < -1 || sz > 1) continue;
      const dxp = (sx * 0.5 + 0.5) * W - px;
      const dyp = (-sy * 0.5 + 0.5) * H - py;
      const d2 = dxp * dxp + dyp * dyp;
      if (d2 >= bestD) continue;
      if (this.occluded(x, y, z)) continue;
      bestD = d2;
      best = i;
    }
    return best >= 0 ? best : null;
  }

  /** Ray-pick a point on the Earth sphere; returns null when the click misses the globe. */
  pickEarth(clientX: number, clientY: number): { lat: number; lon: number } | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this._ndc.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.camera.updateMatrixWorld();
    this.raycaster.setFromCamera(this._ndc, this.camera);
    const o = this.raycaster.ray.origin;
    const d = this.raycaster.ray.direction;
    const a = d.lengthSq();
    const b = o.dot(d);
    const c = o.lengthSq() - 1;
    const disc = b * b - a * c;
    if (a === 0 || disc < 0) return null;
    const t = (-b - Math.sqrt(disc)) / a;
    if (t <= 0) return null;
    const hx = o.x + d.x * t;
    const hy = o.y + d.y * t;
    const hz = o.z + d.z * t;
    // Undo the Earth group's Y rotation (GMST) to get mesh-local coordinates.
    const theta = this.earthGroup.rotation.y;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);
    return earthLocalToLatLon(hx * cos - hz * sin, hy, hx * sin + hz * cos);
  }

  projectSatellite(index: number): { x: number; y: number; visible: boolean } {
    const pos = this.positions;
    const o = index * 3;
    const x = pos[o];
    const y = pos[o + 1];
    const z = pos[o + 2];
    this.camera.updateMatrixWorld();
    const vp = this._vp.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse);
    const e = vp.elements;
    const w = e[3] * x + e[7] * y + e[11] * z + e[15];
    if (w <= 0) return { x: 0, y: 0, visible: false };
    const sx = (e[0] * x + e[4] * y + e[8] * z + e[12]) / w;
    const sy = (e[1] * x + e[5] * y + e[9] * z + e[13]) / w;
    const sz = (e[2] * x + e[6] * y + e[10] * z + e[14]) / w;
    const clientX = (sx * 0.5 + 0.5) * window.innerWidth;
    const clientY = (-sy * 0.5 + 0.5) * window.innerHeight;
    const visible = sz >= -1 && sz <= 1 && !this.occluded(x, y, z);
    return { x: clientX, y: clientY, visible };
  }

  render(dt: number): void {
    this.elapsed += dt;
    if (!this.moonfallActive) this.cloudsMesh.rotation.y = this.elapsed * 0.0035;
    const pulse = 1 + 0.16 * Math.sin(this.elapsed * 3.2);
    this.selMarker.scale.set(0.085 * pulse, 0.085 * pulse, 1);
    this.groundDot.scale.set(0.05 * pulse, 0.05 * pulse, 1);
    const op = 1 + 0.14 * Math.sin(this.elapsed * 2.1);
    this.observerMarker.scale.set(0.07 * op, 0.07 * op, 1);
    if (this.sandboxGroup.visible) {
      const sp = 1 + 0.16 * Math.sin(this.elapsed * 3.6);
      this.sandboxVessel.scale.set(0.09 * sp, 0.09 * sp, 1);
      this.sandboxSite.scale.set(0.075 * sp, 0.075 * sp, 1);
      this.sandboxNodeMarker.scale.set(0.07 * sp, 0.07 * sp, 1);
      const tp = 1 + 0.12 * Math.sin(this.elapsed * 2.4);
      this.sandboxTargetMarker.scale.set(0.075 * tp, 0.075 * tp, 1);
    }
    if (this.flashLife > 0) {
      this.flashLife = Math.max(0, this.flashLife - dt * 2.2);
      const grow = 0.2 + (1 - this.flashLife) * 0.55;
      this.sandboxFlash.scale.set(grow, grow, 1);
      this.sandboxFlash.material.opacity = this.flashLife;
      this.sandboxFlash.visible = this.flashLife > 0;
    }
    this.camera.position.sub(this.mfShakeVec);
    this.controls.update();
    if (this.mfShakeAmp > 0.0005) {
      const t = this.elapsed;
      const a = this.mfShakeAmp;
      this.mfShakeVec.set(
        (Math.sin(t * 97.0) * 0.55 + Math.sin(t * 59.0 + 1.1) * 0.45) * a,
        (Math.sin(t * 83.0 + 0.7) * 0.7 + Math.sin(t * 43.0 + 2.2) * 0.3) * a,
        Math.sin(t * 71.0 + 2.0) * 0.5 * a,
      );
      this.camera.position.add(this.mfShakeVec);
      this.mfShakeAmp *= Math.exp(-dt * 1.65);
    } else {
      this.mfShakeAmp = 0;
      this.mfShakeVec.set(0, 0, 0);
    }
    this.composer.render();
  }
}
