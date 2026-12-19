import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { SimplexNoise } from 'three/addons/math/SimplexNoise.js';
import type { Cat } from './types.ts';
import { CAT_META } from './lib/categories.ts';
import { earthLocalToLatLon, latLonToEarthLocal } from './lib/orbitMath.ts';
import { SkyfallTrailLayer } from './skyfall/trailLayer.ts';
import { SkyfallFxLayer, type SkyfallFxPlan } from './skyfall/fxLayer.ts';

// Shared GLSL: 3D value/Voronoi noise + blackbody ramp + decelerating shock radius.
const GLSL_NOISE = /* glsl */ `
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
  vec3 hash33(vec3 p3) {
    p3 = fract(p3 * vec3(0.1031, 0.1030, 0.0973));
    p3 += dot(p3, p3.yxz + 33.33);
    return fract((p3.xxy + p3.yxx) * p3.zyx);
  }
  // F2-F1 Voronoi edge distance: 0 on plate boundaries, larger inside plates.
  float voronoiEdge(vec3 x) {
    vec3 n = floor(x);
    vec3 f = fract(x);
    float f1 = 8.0;
    float f2 = 8.0;
    for (int k = -1; k <= 1; k++) {
      for (int j = -1; j <= 1; j++) {
        for (int i = -1; i <= 1; i++) {
          vec3 g = vec3(float(i), float(j), float(k));
          vec3 o = hash33(n + g);
          vec3 r = g + o - f;
          float dd = dot(r, r);
          if (dd < f1) { f2 = f1; f1 = dd; }
          else if (dd < f2) { f2 = dd; }
        }
      }
    }
    return sqrt(f2) - sqrt(f1);
  }
`;

const GLSL_FX = /* glsl */ `
  vec3 blackbody(float k) {
    vec3 c = vec3(1.0, 0.16, 0.0);
    c = mix(c, vec3(1.0, 0.42, 0.0), smoothstep(900.0, 1500.0, k));
    c = mix(c, vec3(1.0, 0.62, 0.24), smoothstep(1500.0, 2400.0, k));
    c = mix(c, vec3(1.0, 0.82, 0.58), smoothstep(2400.0, 3600.0, k));
    c = mix(c, vec3(1.0, 0.94, 0.86), smoothstep(3600.0, 5500.0, k));
    c = mix(c, vec3(0.80, 0.86, 1.0), smoothstep(6000.0, 10000.0, k));
    return c;
  }
  float shockRadius(float t) {
    return 0.03 + 3.2 * (1.0 - exp(-t * 0.075));
  }
  float angleBetween(vec3 a, vec3 b) {
    return atan(length(cross(a, b)), dot(a, b));
  }
`;

const EARTH_VERT = /* glsl */ `
  uniform vec3 uTideAxis;
  uniform float uTideAmp;
  uniform vec3 uImpactAxis;
  uniform float uImpactFx;
  varying vec2 vUv;
  varying vec3 vNormalW;
  varying vec3 vViewDir;
  varying vec3 vLocalDir;
  ${GLSL_FX}
  float radiusOffset(vec3 dir) {
    float c = clamp(dot(dir, normalize(uTideAxis)), -1.0, 1.0);
    float tide = (1.5 * c * c - 0.5) * uTideAmp;
    float blast = 0.0;
    if (uImpactFx >= 0.0) {
      float ang = angleBetween(dir, normalize(uImpactAxis));
      float shockR = shockRadius(uImpactFx);
      float wave = exp(-pow((ang - shockR) / 0.16, 2.0)) * (1.0 - smoothstep(18.0, 34.0, uImpactFx));
      float crater = exp(-pow(ang / (0.18 + uImpactFx * 0.12), 2.0)) * exp(-uImpactFx * 0.2);
      blast = wave * 0.035 - crater * 0.05;
    }
    return tide + blast;
  }
  void main() {
    vUv = uv;
    vec3 dir = normalize(position);
    vLocalDir = dir;
    float baseR = length(position);
    float r = baseR + radiusOffset(dir);
    vec3 displaced = dir * r;
    // Deformed normal from finite differences of the displaced radius field.
    vec3 ref = abs(dir.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
    vec3 t1 = normalize(cross(dir, ref));
    vec3 t2 = cross(dir, t1);
    float eps = 0.0035;
    vec3 d1 = normalize(dir + t1 * eps);
    vec3 d2 = normalize(dir + t2 * eps);
    vec3 p0 = dir * r;
    vec3 p1 = d1 * (baseR + radiusOffset(d1));
    vec3 p2 = d2 * (baseR + radiusOffset(d2));
    vec3 n = normalize(cross(p1 - p0, p2 - p0));
    if (dot(n, dir) < 0.0) n = -n;
    vec4 wp = modelMatrix * vec4(displaced, 1.0);
    vNormalW = normalize(mat3(modelMatrix) * n);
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
  ${GLSL_NOISE}
  ${GLSL_FX}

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
      vec3 ax = normalize(uImpactAxis);
      float ang = angleBetween(ld, ax);
      float shockR = shockRadius(t);
      float inside = 1.0 - smoothstep(shockR - 0.22, shockR + 0.02, ang);
      float zone = exp(-ang * 0.95);
      float cool = exp(-t * 0.035);
      // Warped Voronoi plates: 1 inside crust rafts, 0 along rifts/melt.
      vec3 warp = vec3(
        vnoise(ld * 2.2 + vec3(1.0, 2.0, 3.0)),
        vnoise(ld * 2.2 + vec3(4.0, 5.0, 6.0)),
        vnoise(ld * 2.2 + vec3(7.0, 8.0, 9.0))
      );
      float edge = voronoiEdge(ld * 4.2 + (warp - 0.5) * 0.8);
      float raftField = smoothstep(0.01, 0.038, edge);
      // Impact epicentre stays a molten pool longer than the wider melt sheet.
      float pool = exp(-pow(ang / (0.32 + t * 0.06), 2.0));
      float crustForm = (1.0 - exp(-max(t - 1.0, 0.0) * 0.28)) * inside * (1.0 - 0.8 * pool * exp(-t * 0.12));
      float crust = raftField * crustForm;
      float melt = inside * (1.0 - crust);
      float T = mix(850.0, 1450.0, clamp(zone * 0.7 + cool * 0.28 + 0.04, 0.0, 1.0));
      float swirl = 0.62 + 0.7 * vnoise(ld * 9.0 + vec3(1.3, 4.1, 2.7));
      vec3 lava = blackbody(T) * vec3(1.0, 0.78, 0.72) * (0.4 * swirl * (0.45 + 0.55 * cool) * (0.25 + 0.75 * zone));
      // Cooling basalt rafts still receive day/night sun shading.
      vec3 raftCol = col * 0.22 + vec3(0.018, 0.015, 0.012) + vec3(0.02, 0.013, 0.009) * max(d, 0.0);
      col = mix(col, raftCol, crust * 0.92);
      col = mix(col, lava, clamp(melt, 0.0, 1.0) * 0.92);
      float rift = (1.0 - raftField) * inside * smoothstep(0.8, 2.5, t) * exp(-t * 0.048) * (0.01 + 0.99 * zone * zone);
      float ring = exp(-pow((ang - shockR) / 0.085, 2.0)) * inside * (1.0 - smoothstep(13.0, 27.0, t)) * smoothstep(0.0, 0.3, t);
      float core = exp(-pow(ang / (0.10 + t * 0.30), 2.0)) * exp(-t * 1.45);
      float scar = exp(-ang * 2.2) * smoothstep(0.2, 1.5, t) * exp(-t * 0.045) * inside;
      col += blackbody(mix(1050.0, 1350.0, exp(-t * 0.025))) * vec3(1.0, 0.85, 0.75) * rift;
      col += blackbody(1900.0) * ring * 0.4;
      col += blackbody(4200.0) * core * 1.1;
      col += blackbody(mix(1700.0, 1150.0, smoothstep(0.0, 40.0, t))) * vec3(1.0, 0.85, 0.75) * scar * 0.24;
      col = min(col, vec3(1.2));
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
  ${GLSL_FX}
  void main() {
    // The texture stores cloud density in alpha (RGB is flat white).
    float density = smoothstep(0.04, 0.55, texture2D(uCloudsMap, vUv).a);
    vec3 N = normalize(vNormalW);
    float lit = smoothstep(-0.12, 0.3, dot(N, normalize(uSunDir)));
    vec3 col = mix(vec3(0.012, 0.018, 0.04), vec3(0.92, 0.93, 0.95), lit);
    if (uImpactFx >= 0.0) {
      float t = uImpactFx;
      float ang = angleBetween(normalize(vLocalDir), normalize(uImpactAxis));
      float shockR = shockRadius(t);
      float inside = 1.0 - smoothstep(shockR - 0.25, shockR + 0.1, ang);
      float heat = inside * (1.0 - exp(-t * 1.4)) * exp(-t * 0.07) * (1.0 - smoothstep(26.0, 55.0, t));
      float ring = exp(-pow((ang - shockR) / 0.11, 2.0)) * (1.0 - smoothstep(16.0, 32.0, t)) * smoothstep(0.0, 0.3, t);
      density *= 1.0 - 0.7 * inside * smoothstep(0.05, 1.5, t);
      col = mix(col, vec3(0.19, 0.17, 0.16) * (0.35 + 0.65 * lit), clamp(heat * 0.55, 0.0, 1.0));
      col = mix(col, vec3(0.9, 0.42, 0.18), clamp(ring * 0.3, 0.0, 1.0));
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
  ${GLSL_FX}
  void main() {
    // Back-side shell: dot ranges 0 (outer silhouette) .. -0.33 (at Earth's limb). Fade the halo outward.
    float limb = clamp(-dot(vNormalV, vec3(0.0, 0.0, 1.0)) / 0.33, 0.0, 1.0);
    float glow = pow(limb, 2.6) * 0.85;
    float sunFacing = smoothstep(-0.45, 0.35, dot(normalize(vNormalW), normalize(uSunDir)));
    vec3 col = mix(vec3(0.035, 0.09, 0.3), vec3(0.26, 0.52, 1.0), sunFacing);
    if (uImpactFx >= 0.0) {
      float t = uImpactFx;
      float ang = angleBetween(normalize(vLocalDir), normalize(uImpactAxis));
      float shockR = shockRadius(t);
      float nearImpact = exp(-pow(ang / 1.15, 2.0));
      float hot = (1.0 - exp(-t * 1.4)) * exp(-t * 0.06) * (1.0 - smoothstep(28.0, 60.0, t));
      vec3 warm = vec3(1.0, 0.42, 0.16);
      col = mix(col, warm, clamp(nearImpact * hot * 0.34, 0.0, 1.0));
      col = mix(col, vec3(0.3, 0.27, 0.25), clamp(hot * 0.1, 0.0, 1.0));
      float ring = exp(-pow((ang - shockR) / 0.28, 2.0)) * (1.0 - smoothstep(13.0, 27.0, t)) * smoothstep(0.0, 0.3, t);
      col += warm * ring * 0.16;
    }
    gl_FragColor = vec4(col * glow, 1.0);
  }
`;

const MOON_VERT = /* glsl */ `
  uniform vec3 uTidalAxis;
  uniform float uStretch;
  varying vec3 vNormalW;
  varying vec3 vNormalL;
  varying vec3 vTangentW;
  varying vec3 vBitangentW;
  varying vec3 vPos;
  varying vec2 vUv;
  void main() {
    vec3 p = position;
    vec3 ax = normalize(uTidalAxis);
    vec3 nrm = normalize(normal);
    // Tangent frame from the undeformed lat-long sphere (u+ = east, v+ = north).
    vec3 sphereN = normalize(position);
    vec3 tL = vec3(sphereN.z, 0.0, -sphereN.x);
    float tl = length(tL);
    tL = tl > 1e-4 ? tL / tl : vec3(1.0, 0.0, 0.0);
    vec3 bL = normalize(cross(sphereN, tL));
    vTangentW = normalize(mat3(modelMatrix) * tL);
    vBitangentW = normalize(mat3(modelMatrix) * bL);
    float along = dot(p, ax);
    float s = uStretch;
    // Teardrop toward Earth (+x local): stretch the near side more than the far side, compress across.
    float facing = along >= 0.0 ? 1.55 : 0.55;
    float axialScale = 1.0 + s * facing;
    float perpScale = 1.0 - s * 0.5;
    p += ax * (along * s * facing) - (p - ax * along) * (s * 0.5);
    vec3 n = normalize(ax * (dot(nrm, ax) / axialScale) + (nrm - ax * dot(nrm, ax)) / perpScale);
    vec4 wp = modelMatrix * vec4(p, 1.0);
    vNormalW = normalize(mat3(modelMatrix) * n);
    vNormalL = n;
    vPos = p;
    vUv = uv;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const MOON_FRAG = /* glsl */ `
  uniform sampler2D uMoonMap;
  uniform sampler2D uMoonNormal;
  uniform sampler2D uMoonDetailNormal;
  uniform sampler2D uMoonDetailAlbedo;
  uniform vec3 uSunDir;
  uniform float uRoche;
  uniform float uNormalStrength;
  uniform float uDetail;
  uniform float uDetailNear;
  uniform float uDetailScale;
  varying vec3 vNormalW;
  varying vec3 vNormalL;
  varying vec3 vTangentW;
  varying vec3 vBitangentW;
  varying vec3 vPos;
  varying vec2 vUv;
  ${GLSL_NOISE}
  void main() {
    vec3 N = normalize(vNormalW);
    vec3 mapN = texture2D(uMoonNormal, vUv).xyz * 2.0 - 1.0;
    mapN.xy *= uNormalStrength;
    vec3 base = texture2D(uMoonMap, vUv).rgb;
    if (uDetail > 0.001) {
      // Tiled procedural regolith/crater detail: stays crisp as the camera closes to a few tens of km altitude.
      vec2 duv = vec2(vUv.x * 2.0, vUv.y) * uDetailScale;
      vec3 dn = texture2D(uMoonDetailNormal, duv).xyz * 2.0 - 1.0;
      mapN.xy += dn.xy * 0.85 * uDetail;
      float da = texture2D(uMoonDetailAlbedo, duv).r;
      base *= 1.0 + (da - 0.78) * 0.95 * uDetail;
      base = max(base, vec3(0.0));
    }
    if (uDetailNear > 0.001) {
      // Finer octave for the last few seconds (observer only a few km above the surface).
      vec2 duv2 = vec2(vUv.x * 2.0, vUv.y) * (uDetailScale * 3.2) + vec2(0.37, 0.81);
      vec3 dn2 = texture2D(uMoonDetailNormal, duv2).xyz * 2.0 - 1.0;
      mapN.xy += dn2.xy * 0.80 * uDetailNear;
      float da2 = texture2D(uMoonDetailAlbedo, duv2).r;
      base *= 1.0 + (da2 - 0.78) * 0.92 * uDetailNear;
      base = max(base, vec3(0.0));
    }
    vec3 Np = normalize(vTangentW * mapN.x + vBitangentW * mapN.y + N * mapN.z);
    float d = dot(Np, normalize(uSunDir));
    // Airless regolith: crisp terminator with grazing-angle falloff.
    float lit = smoothstep(-0.025, 0.06, d);
    float shade = 0.025 + 1.08 * pow(max(d, 0.0), 0.88) * lit;
    vec3 col = base * shade;
    if (uRoche > 0.001) {
      vec3 dir = normalize(vPos);
      vec3 q = dir * 4.2;
      float n1 = vnoise(q + vec3(1.7, 4.2, 8.3));
      float n2 = vnoise(q * 2.1 + vec3(5.1, 2.7, 3.3));
      float edge = abs(n1 * 0.62 + n2 * 0.38 - 0.5);
      float cracks = smoothstep(0.032, 0.003, edge);
      float ang = atan(length(cross(dir, vec3(1.0, 0.0, 0.0))), dot(dir, vec3(1.0, 0.0, 0.0)));
      float zone = exp(-ang * 0.85);
      float glow = cracks * zone * smoothstep(0.35, 1.0, uRoche);
      col = mix(col, col * vec3(1.08, 0.90, 0.78), uRoche * 0.3);
      col += vec3(1.0, 0.3, 0.06) * glow * 0.4 * (1.0 - 0.35 * lit);
    }
    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

// Ground-level POV for Moonfall: sky dome around the observer, dark horizon plane, shared Moon material.
const POV_SKY_VERT = /* glsl */ `
  varying vec3 vWorldPos;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const POV_SKY_FRAG = /* glsl */ `
  uniform vec3 uUp;
  uniform vec3 uSunDir;
  uniform float uImpactFx;
  uniform float uTerrain;
  uniform float uTerrainSeed;
  varying vec3 vWorldPos;
  ${GLSL_NOISE}
  float tHash(float n) {
    return fract(sin(n * 127.1 + uTerrainSeed * 31.7) * 43758.5453123);
  }
  float tNoise(vec2 q, float freq, float seed) {
    return vnoise(vec3(q * freq + vec2(seed * 1.71, seed * 2.63), seed));
  }
  float ridgeLite(vec2 q, float freq, float seed) {
    float n1 = tNoise(q, freq, seed);
    float n2 = tNoise(q, freq * 2.17, seed + 4.3);
    float r = 1.0 - abs(2.0 * (n1 * 0.65 + n2 * 0.35) - 1.0);
    return r * r;
  }
  void main() {
    vec3 d = normalize(vWorldPos - cameraPosition);
    vec3 up = normalize(uUp);
    vec3 sun = normalize(uSunDir);
    float alt = dot(d, up);
    float sunAlt = dot(sun, up);
    float day = smoothstep(-0.14, 0.12, sunAlt);
    float tw = exp(-pow(sunAlt / 0.13, 2.0));
    vec3 nightZen = vec3(0.0015, 0.0030, 0.0095);
    vec3 nightHor = vec3(0.011, 0.019, 0.043);
    vec3 dayZen = vec3(0.032, 0.105, 0.31);
    vec3 dayHor = vec3(0.44, 0.63, 0.84);
    vec3 zen = mix(nightZen, dayZen, day);
    vec3 hor = mix(nightHor, dayHor, day);
    vec3 col = mix(hor, zen, pow(clamp(max(alt, 0.0), 0.0, 1.0), 0.42));
    vec3 flatD = d - up * alt;
    vec3 flatS = sun - up * sunAlt;
    float dl = length(flatD);
    float sl = length(flatS);
    float az = (dl > 1e-4 && sl > 1e-4) ? max(dot(flatD / dl, flatS / sl), 0.0) : 0.0;
    float band = exp(-abs(alt) * 9.0);
    col += vec3(1.0, 0.36, 0.10) * tw * band * (0.22 + 0.78 * pow(az, 3.0)) * 0.85;
    float sunUp = max(dot(d, sun), 0.0);
    col += vec3(1.0, 0.83, 0.58) * (pow(sunUp, 180.0) * 1.6 + pow(sunUp, 12.0) * 0.10) * day * step(0.0, alt) * step(0.0, sunAlt);
    float below = smoothstep(0.004, -0.06, alt);
    vec3 belowCol = mix(vec3(0.006, 0.007, 0.010), vec3(0.032, 0.037, 0.045), day);
    col = mix(col, belowCol, below);

    // Stylised procedural biome on the horizon (generic, derived from observer coordinates; not real geography).
    if (alt < 0.22) {
      vec3 e1 = normalize(cross(up, abs(up.y) < 0.95 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0)));
      vec3 e2 = cross(up, e1);
      vec3 hd = d - up * alt;
      float hl = length(hd);
      vec2 q = hl > 1e-5 ? vec2(dot(hd, e1), dot(hd, e2)) / hl : vec2(1.0, 0.0);
      vec2 sunQ = vec2(dot(sun, e1), dot(sun, e2));
      float sql = length(sunQ);
      sunQ = sql > 1e-4 ? sunQ / sql : vec2(1.0, 0.0);
      float sunSide = dot(q, sunQ);
      float sideLit = clamp(0.5 + 0.5 * sunSide, 0.0, 1.0);
      float az01 = atan(q.y, q.x) * 0.15915494 + 0.5;
      vec3 hazeCol = mix(nightHor, dayHor, day) * 0.88;

      if (uTerrain < 0.5) {
        // Plains: low rolling fields with a sparse distant tree line.
        float hn = 0.55 * tNoise(q, 4.0, 1.3) + 0.30 * tNoise(q, 11.0, 4.7) + 0.15 * tNoise(q, 27.0, 9.1);
        float hp = 0.004 + 0.017 * hn;
        float cell = floor(az01 * 150.0);
        float cf = fract(az01 * 150.0);
        float treeRand = tHash(cell * 1.37 + 2.0);
        float tree = step(0.74, treeRand) * pow(max(1.0 - abs(cf - 0.5) * 2.0, 0.0), 1.8);
        hp += tree * (0.004 + 0.011 * tHash(cell * 2.91 + 5.0));
        float mask = 1.0 - smoothstep(hp - 0.0015, hp + 0.0015, alt);
        if (mask > 0.001) {
          float top = clamp(alt / max(hp, 1e-4), 0.0, 1.0);
          vec3 dayC = vec3(0.040, 0.058, 0.028) * (0.85 + 0.30 * tNoise(q, 7.0, 3.2));
          vec3 c = mix(vec3(0.0025, 0.0038, 0.0075), dayC, day);
          c *= 0.82 + 0.32 * sideLit * (0.35 + 0.65 * day);
          c = mix(hazeCol, c, 0.45 + 0.55 * top);
          c += vec3(0.30, 0.13, 0.045) * tw * (0.10 + 0.30 * top) * (0.35 + 0.65 * sideLit);
          c += vec3(0.008, 0.013, 0.022) * (1.0 - day) * smoothstep(0.7, 1.0, top) * 0.7;
          col = mix(col, c, mask);
        }
      } else if (uTerrain < 1.5) {
        // Mountains: three ridgelines fading into the horizon haze.
        float hFar = 0.016 + 0.092 * ridgeLite(q, 1.7, 2.1) + 0.012 * ridgeLite(q, 5.8, 8.3);
        float hMid = 0.010 + 0.068 * ridgeLite(q, 3.1, 5.7) + 0.010 * ridgeLite(q, 8.3, 2.4);
        float hNear = 0.005 + 0.042 * ridgeLite(q, 5.4, 9.2) + 0.008 * ridgeLite(q, 14.0, 3.6);
        float mFar = 1.0 - smoothstep(hFar - 0.002, hFar + 0.002, alt);
        if (mFar > 0.001) {
          float top = clamp(alt / hFar, 0.0, 1.0);
          float stri = 0.86 + 0.28 * vnoise(vec3(q * 11.0, alt * 70.0 + 2.7));
          vec3 dayC = vec3(0.060, 0.082, 0.115) * (0.72 + 0.45 * sideLit) * stri;
          vec3 c = mix(vec3(0.0045, 0.0075, 0.016), dayC, day);
          c = mix(hazeCol, c, 0.58 + 0.22 * top);
          c += vec3(0.30, 0.13, 0.045) * tw * 0.22 * (0.4 + 0.6 * sideLit) * (0.5 + 0.5 * top);
          c += vec3(0.006, 0.010, 0.020) * (1.0 - day) * (0.25 + 0.65 * smoothstep(0.45, 1.0, top));
          col = mix(col, c, mFar);
        }
        float mMid = 1.0 - smoothstep(hMid - 0.002, hMid + 0.002, alt);
        if (mMid > 0.001) {
          float top = clamp(alt / hMid, 0.0, 1.0);
          float stri = 0.84 + 0.32 * vnoise(vec3(q * 15.0, alt * 80.0 + 6.1));
          vec3 dayC = vec3(0.040, 0.055, 0.078) * (0.68 + 0.50 * sideLit) * stri;
          vec3 c = mix(vec3(0.0030, 0.0050, 0.011), dayC, day);
          c = mix(hazeCol, c, 0.42 + 0.24 * top);
          c += vec3(0.30, 0.13, 0.045) * tw * 0.16 * (0.4 + 0.6 * sideLit) * (0.5 + 0.5 * top);
          c += vec3(0.008, 0.013, 0.025) * (1.0 - day) * (0.18 + 0.55 * smoothstep(0.45, 1.0, top));
          col = mix(col, c, mMid);
        }
        float mNear = 1.0 - smoothstep(hNear - 0.0015, hNear + 0.0015, alt);
        if (mNear > 0.001) {
          float top = clamp(alt / hNear, 0.0, 1.0);
          float stri = 0.84 + 0.32 * vnoise(vec3(q * 21.0, alt * 90.0 + 9.3));
          vec3 dayC = vec3(0.026, 0.034, 0.044) * (0.72 + 0.48 * sideLit) * stri;
          vec3 c = mix(vec3(0.0018, 0.0030, 0.0065), dayC, day);
          c = mix(hazeCol, c, 0.30 + 0.24 * top);
          c += vec3(0.30, 0.13, 0.045) * tw * 0.12 * (0.4 + 0.6 * sideLit) * (0.5 + 0.5 * top);
          c += vec3(0.009, 0.014, 0.026) * (1.0 - day) * (0.10 + 0.45 * smoothstep(0.45, 1.0, top));
          col = mix(col, c, mNear);
        }
      } else {
        // City: generic skyline blocks with warm/cool lit windows at night.
        float N = 120.0;
        float cx = az01 * N;
        float id = floor(cx);
        float f = fract(cx) - 0.5;
        float hCell = tHash(id * 3.17 + 11.0);
        float tall = step(0.80, hCell);
        float H = 0.009 + 0.024 * pow(hCell, 1.5) + tall * 0.055 * (0.35 + 0.65 * tHash(id * 5.31 + 4.0));
        float w = 0.22 + 0.17 * tHash(id * 7.13 + 2.0);
        float af = abs(f);
        float bodyX = 1.0 - smoothstep(w - 0.015, w + 0.015, af);
        float crown = step(0.52, tHash(id * 9.7 + 3.0)) * (1.0 - smoothstep(w * 0.52 - 0.01, w * 0.52 + 0.01, af));
        float topB = H + crown * H * 0.18;
        float ant = tall * step(0.55, tHash(id * 13.1 + 6.0)) * (1.0 - smoothstep(0.012, 0.02, af)) * 0.012;
        float top = topB + ant;
        if (bodyX > 0.001 && alt < top + 0.002) {
          float mask = bodyX * (1.0 - smoothstep(top - 0.0015, top + 0.0015, alt));
          if (mask > 0.001) {
            float topN = clamp(alt / max(top, 1e-4), 0.0, 1.0);
            float face = 0.80 + 0.20 * smoothstep(-w, w, f);
            vec3 dayC = vec3(0.050, 0.062, 0.082) * (0.65 + 0.45 * sideLit) * face;
            vec3 nightC = vec3(0.0030, 0.0040, 0.0065) * (0.8 + 0.3 * sideLit);
            vec3 c = mix(nightC, dayC, day);
            c = mix(hazeCol, c, 0.30 + 0.30 * topN);
            c += vec3(0.30, 0.13, 0.045) * tw * 0.16 * (0.4 + 0.6 * topN);
            // Window grid inside the facade (3 columns, ~0.0045 rad floors).
            float u = (f / w) * 0.5 + 0.5;
            float colU = u * 3.0;
            float colId = floor(colU);
            float cfu = fract(colU);
            float winX = smoothstep(0.15, 0.30, cfu) * smoothstep(0.85, 0.70, cfu);
            float ry = alt / 0.0045;
            float rowId = floor(ry);
            float cfv = fract(ry);
            float winY = smoothstep(0.16, 0.32, cfv) * smoothstep(0.84, 0.68, cfv);
            float winMask = winX * winY * smoothstep(0.0015, 0.004, alt) * (1.0 - smoothstep(top - 0.0035, top - 0.001, alt));
            float rnd = tHash(id * 37.1 + colId * 7.3 + rowId * 19.7 + 5.0);
            float lit = step(0.60, rnd);
            float cool = step(0.84, tHash(id * 17.7 + colId * 3.1 + rowId * 8.3 + 2.0));
            vec3 winCol = mix(vec3(1.0, 0.68, 0.34), vec3(0.66, 0.82, 1.0), cool);
            float nightAmt = clamp((1.0 - day) + tw * 0.20, 0.0, 1.0);
            c = mix(c, dayC * 0.55, winMask * 0.45 * day);
            c += winCol * (winMask * lit) * (1.55 * nightAmt);
            col = mix(col, c, mask);
          }
        }
      }
    }

    if (uImpactFx >= 0.0) {
      float t = uImpactFx;
      float hot = exp(-t * 0.11) * (0.62 + 0.38 * exp(-t * 1.1));
      float lift = smoothstep(0.62, -0.08, alt);
      col = mix(col, vec3(0.075, 0.030, 0.022), hot * (1.0 - lift) * 0.72);
      col += vec3(1.0, 0.31, 0.055) * hot * (0.10 + 0.90 * lift) * 0.95;
      col += vec3(1.0, 0.88, 0.68) * exp(-t * 2.4) * 0.9;
    }
    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const POV_GROUND_VERT = /* glsl */ `
  varying vec3 vWorldPos;
  varying vec3 vLocalPos;
  void main() {
    vLocalPos = position;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const POV_GROUND_FRAG = /* glsl */ `
  uniform vec3 uUp;
  uniform vec3 uSunDir;
  uniform float uImpactFx;
  uniform float uTerrain;
  uniform float uTerrainSeed;
  varying vec3 vWorldPos;
  varying vec3 vLocalPos;
  ${GLSL_NOISE}
  float gHash(float n) {
    return fract(sin(n * 91.7 + uTerrainSeed * 17.3) * 43758.5453123);
  }
  float gNoise(vec2 w, float freq, float seed) {
    return vnoise(vec3(w * freq + vec2(seed * 1.37, seed * 2.29), seed));
  }
  void main() {
    vec3 dir = normalize(vWorldPos - cameraPosition);
    vec3 up = normalize(uUp);
    vec3 sun = normalize(uSunDir);
    float alt = dot(dir, up);
    float sunAlt = dot(sun, up);
    float day = smoothstep(-0.14, 0.12, sunAlt);
    float tw = exp(-pow(sunAlt / 0.13, 2.0));
    float nearHorizon = exp(-abs(alt) * 16.0);
    // Ground-plane local metres from the observer's nadir (scene unit = Earth radius).
    vec2 gw = vLocalPos.xz * 6371008.8;
    float distM = length(gw);
    float nearFade = exp(-distM / 900.0);
    float fineFade = exp(-distM / 140.0);
    float sunUp = max(sunAlt, 0.0);
    float surfLight = 0.55 + 0.65 * sunUp;
    vec3 col;
    if (uTerrain < 0.5) {
      // Plains: grass/dry-field patches with close-up blades/grain.
      float patchN = gNoise(gw, 0.004, 1.4);
      float mid = gNoise(gw, 0.035, 4.2);
      float fine = gNoise(gw, 0.55, 7.8);
      float micro = gNoise(gw, 4.2, 9.5);
      float var = (patchN - 0.5) * 0.55 + (mid - 0.5) * 0.32 * (0.35 + 0.65 * nearFade)
                + (fine - 0.5) * 0.20 * fineFade + (micro - 0.5) * 0.12 * fineFade * exp(-distM / 55.0);
      vec3 dayC = mix(vec3(0.074, 0.080, 0.037), vec3(0.031, 0.058, 0.025), smoothstep(0.35, 0.68, patchN));
      dayC *= 0.86 + 0.34 * var;
      vec3 nightC = vec3(0.0044, 0.0060, 0.0092) * (0.72 + 0.52 * patchN + 0.18 * var);
      col = mix(nightC, dayC * surfLight, day);
      col *= mix(vec3(1.0), vec3(1.12, 0.86, 0.68), tw * 0.45);
    } else if (uTerrain < 1.5) {
      // Mountains: rocky ground with strata and grit.
      float strata = gNoise(gw, 0.012, 2.3);
      float rock = gNoise(gw, 0.12, 5.5);
      float grit = gNoise(gw, 1.2, 8.1);
      float var = (strata - 0.5) * 0.65 + (rock - 0.5) * 0.48 * (0.35 + 0.65 * nearFade)
                + (grit - 0.5) * 0.28 * fineFade;
      vec3 dayC = mix(vec3(0.042, 0.041, 0.039), vec3(0.086, 0.076, 0.064), smoothstep(0.3, 0.72, strata + var * 0.5));
      dayC *= 0.86 + 0.30 * var;
      vec3 nightC = vec3(0.0039, 0.0045, 0.0064) * (0.78 + 0.45 * strata + 0.16 * var);
      col = mix(nightC, dayC * surfLight, day);
      col *= mix(vec3(1.0), vec3(1.08, 0.90, 0.76), tw * 0.4);
    } else {
      // City: paved slabs/asphalt with street-light pools after dark.
      vec2 tile = gw / 1.8;
      vec2 tf = abs(fract(tile) - 0.5);
      float seam = smoothstep(0.455, 0.495, max(tf.x, tf.y)) * exp(-distM / 130.0);
      float asph = gNoise(gw, 0.7, 3.1);
      float fine = gNoise(gw, 5.0, 6.4);
      vec3 dayC = vec3(0.025, 0.028, 0.035) * (0.78 + 0.42 * asph + 0.20 * (fine - 0.5) * fineFade);
      dayC = mix(dayC, dayC * 0.52, seam * 0.7);
      vec3 nightC = vec3(0.0052, 0.0058, 0.0078) * (0.8 + 0.4 * asph);
      col = mix(nightC, dayC * surfLight, day);
      // Broad sodium-lit haze on the pavement after dark (no repeating lamp grid).
      float glowN = gNoise(gw, 0.018, 11.0);
      col += vec3(1.0, 0.56, 0.24) * smoothstep(0.42, 0.86, glowN) * (1.0 - day) * 0.016;
      col = mix(col, col * 1.35 + vec3(0.006, 0.006, 0.007) * day, seam * 0.35);
      col *= mix(vec3(1.0), vec3(1.06, 0.94, 0.86), tw * 0.35);
    }
    vec3 haze = mix(vec3(0.010, 0.016, 0.030), vec3(0.24, 0.30, 0.38), day);
    col = mix(col, haze, nearHorizon * 0.58);
    col += vec3(1.0, 0.34, 0.09) * tw * nearHorizon * 0.24;
    if (uImpactFx >= 0.0) {
      float t = uImpactFx;
      float hot = exp(-t * 0.11) * (0.62 + 0.38 * exp(-t * 1.1));
      col = mix(col, vec3(1.0, 0.34, 0.06) * (0.6 + 0.5 * nearHorizon), clamp(hot * 0.95, 0.0, 0.95));
      col += vec3(1.0, 0.85, 0.65) * exp(-t * 2.4) * 0.8;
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
    // Permanently kill particles after their first return to Earth (avoids tunnelling through the core).
    float vr0 = dot(aVel, radial);
    float tHit = (aGrav > 1e-6 && vr0 > 0.0) ? vr0 / aGrav : 1e9;
    float aliveHit = 1.0 - smoothstep(tHit * 0.94, tHit * 1.02, t);
    float alive = step(0.0, uFxTime - delay) * smoothstep(0.985, 1.03, rad) * aliveHit;
    float temp = exp(-t * (0.32 + aSeed * 0.35));
    vec3 hot = mix(vec3(1.0, 0.26, 0.04), vec3(1.0, 0.9, 0.72), temp);
    vColor = hot * (0.45 + 0.9 * temp);
    vAlpha = alive * (0.3 + 0.55 * temp) * (1.0 - smoothstep(24.0, 42.0, uFxTime - delay));
    gl_PointSize = min(30.0 * uPixelRatio, aSize * uPixelRatio * (8.0 / dist) * (0.65 + 0.55 * temp));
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

// Soft vapour/smoke plume volume: normal-blended blobs (hot early, cooling to grey-brown steam).
const MF_PLUME_VERT = /* glsl */ `
  attribute vec3 aVel;
  attribute float aSize;
  attribute float aSeed;
  uniform float uFxTime;
  uniform float uPixelRatio;
  varying vec3 vColor;
  varying float vAlpha;
  varying float vSeed;
  void main() {
    float delay = aSeed * 0.35;
    float t = max(uFxTime - delay, 0.0);
    vec3 radial = normalize(position);
    vec3 p = position + aVel * t - radial * (0.03 + aSeed * 0.04) * t * t;
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    float dist = max(-mv.z, 0.1);
    float life = exp(-t * (0.13 + aSeed * 0.11));
    float size = aSize * (0.38 + t * 0.56);
    gl_PointSize = min(76.0 * uPixelRatio, size * uPixelRatio * (125.0 / dist) * (0.4 + 0.6 * clamp(life, 0.0, 1.0)));
    float temp = exp(-t * (0.16 + aSeed * 0.14));
    vec3 cool = vec3(0.09, 0.085, 0.08);
    vec3 hot = vec3(0.8, 0.2, 0.03);
    vColor = mix(cool, hot, clamp(temp * 1.5 + 0.05, 0.0, 1.0));
    vAlpha = step(0.0, uFxTime - delay) * life * (0.06 + 0.11 * temp) * smoothstep(0.98, 1.05, length(p));
    vSeed = aSeed;
    if (vAlpha <= 0.0) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  }
`;

const MF_PLUME_FRAG = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  varying float vSeed;
  ${GLSL_NOISE}
  void main() {
    vec2 c = gl_PointCoord - 0.5;
    float d = length(c);
    float n = vnoise(vec3(c * 6.0, vSeed * 23.7));
    float edge = 0.34 + 0.14 * n;
    if (d > edge) discard;
    float soft = smoothstep(edge, 0.02, d);
    float core = smoothstep(edge * 0.6, 0.0, d) * n;
    vec3 col = vColor * (0.72 + 0.4 * core);
    gl_FragColor = vec4(col, soft * vAlpha * (0.65 + 0.35 * n));
  }
`;

// Warm Keplerian debris disk: instanced tangent-aligned streaks with differential rotation.
const MF_RING_VERT = /* glsl */ `
  attribute vec3 aBase;
  attribute float aSize;
  attribute float aSeed;
  uniform float uRingTime;
  uniform float uRingAlpha;
  uniform mat3 uDiskTilt;
  varying vec3 vColor;
  varying float vAlpha;
  varying vec2 vUv;
  void main() {
    float r = max(length(aBase.xz), 0.2);
    float a = uRingTime * (0.9 / pow(r, 1.5));
    float ca = cos(a);
    float sa = sin(a);
    vec3 pb = vec3(aBase.x * ca - aBase.z * sa, aBase.y, aBase.x * sa + aBase.z * ca);
    vec3 pLocal = uDiskTilt * pb;
    vec3 tangent = normalize(uDiskTilt * vec3(-pb.z, 0.0, pb.x));
    vec3 normalW = normalize(uDiskTilt * vec3(0.0, 1.0, 0.0));
    vec3 pos = pLocal + tangent * (position.x * aSize * 0.11) + normalW * (position.y * aSize * 0.034);
    vec4 mv = modelViewMatrix * vec4(pos, 1.0);
    gl_Position = projectionMatrix * mv;
    float rt = smoothstep(1.55, 4.45, r);
    float coolT = clamp(exp(-uRingTime * 0.012), 0.0, 1.0);
    vec3 hot = vec3(0.95, 0.48, 0.2);
    vec3 dust = vec3(0.26, 0.2, 0.15);
    vec3 c = mix(hot, dust, rt);
    vColor = mix(vec3(0.2, 0.15, 0.11), c * (0.7 + 0.3 * coolT), 0.35 + 0.65 * coolT);
    vAlpha = uRingAlpha * (0.008 + 0.075 * smoothstep(0.3, 1.0, aSeed));
    vUv = position.xy;
  }
`;

const MF_RING_FRAG = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  varying vec2 vUv;
  void main() {
    float d = length(vUv);
    if (d > 1.0) discard;
    float soft = pow(1.0 - d, 2.2);
    float core = exp(-d * d * 3.0);
    gl_FragColor = vec4(vColor * (0.45 * soft + 0.55 * core), vAlpha * soft);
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
const MF_PLUME_COUNT = 1400;
const MF_RING_COUNT = 9000;
const MF_ROCK_COUNT = 96;
const MF_MOON_CHUNKS = 18;
const MOON_TRUE_SCALE = 0.2727 / 0.7;
const POV_FOV = 62;
const POV_NEAR = 0.00001;
const POV_FAR = 1800;
// Camera sits at the surface (r = 1) so it stays outside the Moon sphere until contact; the ground
// plane is dropped slightly so rays to it never fall inside the near plane.
const POV_GROUND_DROP = 0.00002;
const POV_SKY_RADIUS = 800;
const POV_GROUND_RADIUS = 700;

// Noise-displaced icosahedron for dark, matte crust/Moon debris chunks.
function makeRockGeometry(): THREE.BufferGeometry {
  const geo = new THREE.IcosahedronGeometry(1, 2);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  let seed = 0x51ed270b;
  const noise = new SimplexNoise({
    random: () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
      return (seed >>> 0) / 4294967296;
    },
  });
  const v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i).normalize();
    const n = noise.noise3d(v.x * 1.7 + 3.7, v.y * 1.7, v.z * 1.7) + 0.5 * noise.noise3d(v.x * 3.4, v.y * 3.4 + 3.7, v.z * 3.4);
    const r = 1 + 0.24 * n;
    pos.setXYZ(i, v.x * r, v.y * r, v.z * r);
  }
  geo.computeVertexNormals();
  return geo;
}

interface SkyfallKey {
  t: number;
  kind: 0 | 1 | 2; // 0 wide, 1 mid, 2 limb
  mul: number;
  thetaDeg: number;
  drift: number;
}

const SKYFALL_KEYS: readonly SkyfallKey[] = [
  { t: 0, kind: 0, mul: 1, thetaDeg: 118, drift: -0.2 },
  { t: 9, kind: 0, mul: 1, thetaDeg: 118, drift: 0.05 },
  { t: 11, kind: 0, mul: 1, thetaDeg: 118, drift: 0.05 },
  { t: 23, kind: 1, mul: 1, thetaDeg: 112, drift: 0.65 },
  { t: 24, kind: 1, mul: 1, thetaDeg: 112, drift: 0.65 },
  { t: 29, kind: 2, mul: 1, thetaDeg: 108, drift: 0.3 },
  { t: 34, kind: 2, mul: 1.08, thetaDeg: 108, drift: 0.48 },
  { t: 42, kind: 0, mul: 1.12, thetaDeg: 118, drift: 0.6 },
];
const SKYFALL_DEG = Math.PI / 180;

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
  private readonly mfRockMat: THREE.MeshStandardMaterial;
  private readonly mfRockSeeds: Float32Array;
  private readonly mfChunkOrigin: Float32Array;
  private readonly mfChunkVel: Float32Array;
  private readonly mfChunkGrav: Float32Array;
  private readonly mfChunkDeath: Float32Array;
  private readonly _moonX = new THREE.Vector3();
  private readonly _moonY = new THREE.Vector3();
  private readonly _moonZ = new THREE.Vector3();
  private readonly _moonBasis = new THREE.Matrix4();
  private mfReducedMotion = false;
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
  private readonly mfRing: THREE.Mesh;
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
  private readonly skyfallTrail: SkyfallTrailLayer;
  private readonly skyfallFx: SkyfallFxLayer;
  private readonly coarsePointer: boolean;
  private readonly assetBase: string;
  private moonHdState = 0;
  private skyfallMobile: boolean;
  private readonly bloomPass: UnrealBloomPass;
  private skyfallCalm = false;
  private skyfallReducedFrame = -1;
  private skyfallBlendT = 1;
  private skyfallBlendFromFov = 38;
  private readonly skyfallBlendFromPos = new THREE.Vector3();
  private readonly skyfallBlendFromTarget = new THREE.Vector3();
  private readonly _skySun = new THREE.Vector3();
  private readonly _skyP = new THREE.Vector3();
  private readonly _skyQ = new THREE.Vector3();
  private readonly _skyUp = new THREE.Vector3(0, 1, 0);
  private readonly _skyX = new THREE.Vector3(1, 0, 0);
  private readonly _skyDir = new THREE.Vector3();
  private readonly _skyUpV = new THREE.Vector3();
  private readonly _skyPos = new THREE.Vector3();
  private readonly _skyTarget = new THREE.Vector3();
  private readonly _skyPosA = new THREE.Vector3();
  private readonly _skyTargetA = new THREE.Vector3();
  private readonly _skyPosB = new THREE.Vector3();
  private readonly _skyTargetB = new THREE.Vector3();
  private skyfallActive = false;
  private skyfallLivePointsVisible = true;
  private readonly skyfallHidden = new Map<THREE.Object3D, boolean>();
  private sandboxActive = false;
  private mfShakeAmp = 0;
  private readonly mfShakeVec = new THREE.Vector3();
  private moonfallPov = false;
  private readonly povScene = new THREE.Scene();
  private readonly povCamera = new THREE.PerspectiveCamera(POV_FOV, 1, POV_NEAR, POV_FAR);
  private readonly povSkyMat: THREE.ShaderMaterial;
  private readonly povGroundMat: THREE.ShaderMaterial;
  private readonly povSky: THREE.Mesh;
  private readonly povGround: THREE.Mesh;
  private readonly povMoon: THREE.Mesh;
  private readonly povMoonMat: THREE.ShaderMaterial;
  private readonly povStars: THREE.Group;
  private readonly povStarMats: THREE.PointsMaterial[];
  private readonly povStarBase: number[];
  private povFireFade = 1;
  private readonly povUp = new THREE.Vector3(0, 1, 0);
  private readonly povLookQuat = new THREE.Quaternion();
  private readonly _povF = new THREE.Vector3();
  private readonly _povMoonDir = new THREE.Vector3();
  private readonly _povPrevHoriz = new THREE.Vector3(1, 0, 0);
  private readonly _povRight = new THREE.Vector3();
  private readonly _povPrevRight = new THREE.Vector3(1, 0, 0);
  private readonly _povCamUp = new THREE.Vector3();
  private readonly _povZ = new THREE.Vector3();
  private readonly _povBasis = new THREE.Matrix4();
  private readonly _povYAxis = new THREE.Vector3(0, 1, 0);
  private readonly _povQuat = new THREE.Quaternion();

  private selectedIndex = -1;
  private elapsed = 0;
  private readonly _vp = new THREE.Matrix4();
  private readonly raycaster = new THREE.Raycaster();
  private readonly _ndc = new THREE.Vector2();

  constructor(opts: SceneOptions) {
    this.count = opts.count;
    const coarsePointer = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
    this.coarsePointer = coarsePointer;
    this.assetBase = opts.assetBase;
    this.skyfallMobile = coarsePointer || window.innerWidth <= 860;
    this.renderer = new THREE.WebGLRenderer({ canvas: opts.canvas, antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, coarsePointer ? 1.5 : 2));
    this.renderer.toneMapping = THREE.AgXToneMapping;
    this.renderer.toneMappingExposure = 0.95;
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
    const loadTex = (file: string, srgb: boolean, aniso = maxAniso): THREE.Texture => {
      const tex = texLoader.load(`${opts.assetBase}textures/${file}`);
      tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      tex.anisotropy = aniso;
      tex.wrapS = THREE.ClampToEdgeWrapping;
      tex.wrapT = THREE.ClampToEdgeWrapping;
      return tex;
    };
    // HD WebP textures (~6 MB deploy) for desktop; keep 2K originals on coarse pointers to bound VRAM.
    const useHd = !coarsePointer;
    const anisoHd = Math.min(8, maxAniso);
    const dayMap = useHd ? loadTex('hd/earth_day_4096.webp', true, anisoHd) : loadTex('earth_atmos_2048.jpg', true);
    const nightMap = useHd ? loadTex('hd/earth_night_4096.webp', true, anisoHd) : loadTex('earth_lights_2048.png', true);
    const specMap = useHd ? loadTex('hd/earth_specular_2048.webp', false, anisoHd) : loadTex('earth_specular_2048.jpg', false);
    const cloudsMap = useHd ? loadTex('hd/earth_clouds_4096.webp', false, anisoHd) : loadTex('earth_clouds_1024.png', false);
    this.texturesReady = new Promise((resolve) => {
      manager.onLoad = () => resolve();
    });

    // --- Earth + clouds + atmosphere ---
    // Base Moon pair is 4K color + 2K normal on all devices; desktop upgrades to 8K + 4K when Moonfall opens.
    const moonMap = loadTex('hd/moon_color_4096.webp', true, anisoHd);
    const moonNormalMap = loadTex('hd/moon_normal_2048.webp', false, anisoHd);
    // 1x1 placeholders until the lazy close-up detail tile arrives with Moonfall.
    const flatDetailNormal = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
    flatDetailNormal.needsUpdate = true;
    const flatDetailAlbedo = new THREE.DataTexture(new Uint8Array([200, 200, 200, 255]), 1, 1);
    flatDetailAlbedo.needsUpdate = true;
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
        uMoonNormal: { value: moonNormalMap },
        uMoonDetailNormal: { value: flatDetailNormal },
        uMoonDetailAlbedo: { value: flatDetailAlbedo },
        uNormalStrength: { value: 0.95 },
        uDetail: { value: 0 },
        uDetailNear: { value: 0 },
        uDetailScale: { value: 64 },
        uRoche: { value: 0 },
        uTidalAxis: { value: new THREE.Vector3(1, 0, 0) },
        uStretch: { value: 0 },
      },
    });
    this.moonMesh = new THREE.Mesh(new THREE.SphereGeometry(0.7, 48, 32), this.moonMat);
    this.moonMesh.visible = false;
    this.scene.add(this.moonMesh);

    // Impact crust/Moon debris chunks (spawned only at contact, not before).
    // Real impact ejecta is melt-dominated; solid blocks are sparse, dark and mostly cool.
    const rockCount = MF_ROCK_COUNT;
    this.mfRockMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.95,
      metalness: 0.0,
      flatShading: true,
      emissive: 0x2b160d,
      emissiveIntensity: 1.2,
    });
    this.mfRocks = new THREE.InstancedMesh(makeRockGeometry(), this.mfRockMat, rockCount);
    this.mfRocks.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mfRocks.visible = false;
    this.mfRocks.frustumCulled = false;
    this.mfChunkOrigin = new Float32Array(rockCount * 3);
    this.mfChunkVel = new Float32Array(rockCount * 3);
    this.mfChunkGrav = new Float32Array(rockCount);
    this.mfChunkDeath = new Float32Array(rockCount);
    this.mfRockSeeds = new Float32Array(rockCount * 8);
    let rockSeed = 0x1b873593;
    const nextRock = (): number => {
      rockSeed = (Math.imul(rockSeed, 1664525) + 1013904223) | 0;
      return (rockSeed >>> 0) / 4294967296;
    };
    const rockTint = new THREE.Color();
    for (let i = 0; i < rockCount; i++) {
      const u = nextRock() * 2 - 1;
      const a = nextRock() * Math.PI * 2;
      const rr = Math.sqrt(1 - u * u);
      const o = i * 8;
      this.mfRockSeeds[o] = Math.cos(a) * rr;
      this.mfRockSeeds[o + 1] = u;
      this.mfRockSeeds[o + 2] = Math.sin(a) * rr;
      this.mfRockSeeds[o + 3] = i < MF_MOON_CHUNKS ? 0.009 + nextRock() * 0.02 : 0.01 + nextRock() * 0.024;
      this.mfRockSeeds[o + 4] = nextRock() * 2 - 1;
      this.mfRockSeeds[o + 5] = nextRock() * 2 - 1;
      this.mfRockSeeds[o + 6] = nextRock() * 2 - 1;
      const shade = 0.34 + nextRock() * 0.28;
      const warm = i < MF_MOON_CHUNKS ? 1.04 : 0.98;
      rockTint.setRGB(shade * 1.0 * warm, shade * 0.95, shade * 0.9);
      this.mfRocks.setColorAt(i, rockTint);
      this.mfRockSeeds[o + 7] = nextRock();
    }
    if (this.mfRocks.instanceColor) this.mfRocks.instanceColor.needsUpdate = true;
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
      blending: THREE.NormalBlending,
      depthWrite: false,
    });
    this.mfPlume = new THREE.Points(this.mfPlumeGeo, this.mfPlumeMat);
    this.mfPlume.frustumCulled = false;
    this.mfPlume.visible = false;
    this.moonfallGroup.add(this.mfPlume);

    // Post-impact warm ejecta disk: instanced Keplerian streaks (one draw call).
    const ringBase = new Float32Array(MF_RING_COUNT * 3);
    const ringSize = new Float32Array(MF_RING_COUNT);
    const ringSeed = new Float32Array(MF_RING_COUNT);
    let ringState = 0x7f4a7c15;
    const nextRing = (): number => {
      ringState = (Math.imul(ringState, 1664525) + 1013904223) | 0;
      return (ringState >>> 0) / 4294967296;
    };
    const tilt = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(0.42, 0.3, 0.18));
    for (let i = 0; i < MF_RING_COUNT; i++) {
      let radius = 1.55 + Math.pow(nextRing(), 0.72) * 2.95;
      if (Math.abs(radius - 2.25) < 0.09 || Math.abs(radius - 3.35) < 0.12) radius += 0.24;
      const angle = nextRing() * Math.PI * 2;
      const y = (nextRing() + nextRing() + nextRing() - 1.5) * (0.025 + radius * 0.026);
      const o = i * 3;
      ringBase[o] = Math.cos(angle) * radius;
      ringBase[o + 1] = y;
      ringBase[o + 2] = Math.sin(angle) * radius;
      ringSize[i] = 0.55 + nextRing() * 2.2;
      ringSeed[i] = nextRing();
    }
    const ringGeo = new THREE.InstancedBufferGeometry();
    ringGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    ringGeo.setIndex([0, 1, 2, 0, 2, 3]);
    ringGeo.setAttribute('aBase', new THREE.InstancedBufferAttribute(ringBase, 3));
    ringGeo.setAttribute('aSize', new THREE.InstancedBufferAttribute(ringSize, 1));
    ringGeo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(ringSeed, 1));
    ringGeo.instanceCount = MF_RING_COUNT;
    this.mfRingMat = new THREE.ShaderMaterial({
      vertexShader: MF_RING_VERT,
      fragmentShader: MF_RING_FRAG,
      uniforms: {
        uRingTime: { value: 0 },
        uRingAlpha: { value: 0 },
        uDiskTilt: { value: new THREE.Matrix3().setFromMatrix4(tilt) },
      },
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.mfRing = new THREE.Mesh(ringGeo, this.mfRingMat);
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

    // Skyfall reuses the live point cloud pre-drop and the shared composer for trail bloom.
    this.skyfallTrail = new SkyfallTrailLayer(this.count, { mobile: coarsePointer });
    this.skyfallTrail.mesh.visible = false;
    this.scene.add(this.skyfallTrail.mesh);
    this.skyfallFx = new SkyfallFxLayer({ mobile: this.skyfallMobile });
    this.skyfallFx.worldPoints.visible = false;
    this.skyfallFx.earthPoints.visible = false;
    this.scene.add(this.skyfallFx.worldPoints);
    this.earthGroup.add(this.skyfallFx.earthPoints);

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
      new THREE.SpriteMaterial({ map: dotTex, color: new THREE.Color(1.3, 1.2, 1.05), blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, depthTest: false, opacity: 0 }),
    );
    this.mfFlash.visible = false;
    this.moonfallGroup.add(this.mfFlash);
    // Kept allocated for API compatibility; the vacuum has no clean shock ring (surface wave is in shaders).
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

    // --- Ground-level Moonfall POV (separate lightweight scene; shares Moon material/texture) ---
    this.povSkyMat = new THREE.ShaderMaterial({
      vertexShader: POV_SKY_VERT,
      fragmentShader: POV_SKY_FRAG,
      uniforms: {
        uUp: { value: new THREE.Vector3(0, 1, 0) },
        uSunDir: { value: this.sunDir },
        uImpactFx: { value: -1 },
        uTerrain: { value: 0 },
        uTerrainSeed: { value: 0 },
      },
      side: THREE.BackSide,
      depthTest: false,
      depthWrite: false,
    });
    this.povSky = new THREE.Mesh(new THREE.SphereGeometry(POV_SKY_RADIUS, 32, 24), this.povSkyMat);
    this.povSky.frustumCulled = false;
    this.povSky.renderOrder = -100;
    this.povGroundMat = new THREE.ShaderMaterial({
      vertexShader: POV_GROUND_VERT,
      fragmentShader: POV_GROUND_FRAG,
      uniforms: {
        uUp: { value: new THREE.Vector3(0, 1, 0) },
        uSunDir: { value: this.sunDir },
        uImpactFx: { value: -1 },
        uTerrain: { value: 0 },
        uTerrainSeed: { value: 0 },
      },
    });
    const povGroundGeo = new THREE.CircleGeometry(POV_GROUND_RADIUS, 96);
    povGroundGeo.rotateX(-Math.PI / 2);
    this.povGround = new THREE.Mesh(povGroundGeo, this.povGroundMat);
    this.povGround.frustumCulled = false;
    this.povGround.visible = false;
    const povMoonGeo = coarsePointer
      ? new THREE.SphereGeometry(0.7, 72, 48)
      : new THREE.SphereGeometry(0.7, 160, 104);
    this.povMoonMat = this.moonMat.clone();
    this.povMoonMat.uniforms.uStretch.value = 0;
    this.povMoonMat.uniforms.uNormalStrength.value = 1.0;
    this.povMoon = new THREE.Mesh(povMoonGeo, this.povMoonMat);
    this.povMoon.scale.setScalar(MOON_TRUE_SCALE);
    this.povMoon.visible = false;
    this.povMoon.frustumCulled = false;
    this.povStars = this.buildStars();
    this.povStarMats = [];
    this.povStarBase = [];
    for (const child of this.povStars.children) {
      const mat = (child as THREE.Points).material as THREE.PointsMaterial;
      this.povStarMats.push(mat);
      this.povStarBase.push(mat.opacity);
    }
    this.povScene.background = new THREE.Color(0x02040a);
    this.povScene.add(this.povSky, this.povGround, this.povMoon, this.povStars);

    // --- Post-processing (only used while Moonfall is active) ---
    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    const bloomPass = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.3, 0.42, 1.05);
    this.bloomPass = bloomPass;
    this.composer.addPass(bloomPass);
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
    this.skyfallMobile = this.coarsePointer || w <= 860;
    this.skyfallTrail.setViewport(w, h, ratio);
    this.skyfallTrail.setMobile(this.skyfallMobile);
    this.skyfallFx.setViewport(w, h, ratio);
    this.skyfallFx.setMobile(this.skyfallMobile);
    if (this.skyfallActive) this.applySkyfallPost();
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.povCamera.aspect = w / h;
    this.povCamera.updateProjectionMatrix();
    const satMat = this.points.material as THREE.ShaderMaterial;
    satMat.uniforms.uPixelRatio.value = ratio;
    this.mfEjectaMat.uniforms.uPixelRatio.value = ratio;
    this.mfPlumeMat.uniforms.uPixelRatio.value = ratio;
  }

  setSky(gmst: number, sunScene: [number, number, number]): void {
    this.earthGroup.rotation.y = gmst;
    this.sunDir.set(sunScene[0], sunScene[1], sunScene[2]).normalize();
    this.mfSunLight.position.copy(this.sunDir).multiplyScalar(8);
    this.povMoonMat.uniforms.uSunDir.value.copy(this.sunDir);
    const sunAlt = this.sunDir.dot(this.povUp);
    const starFade = (1 - THREE.MathUtils.smoothstep(sunAlt, -0.14, -0.02)) * this.povFireFade;
    for (let i = 0; i < this.povStarMats.length; i++) this.povStarMats[i].opacity = this.povStarBase[i] * starFade;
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

  private setAccentVisible(obj: THREE.Object3D, visible: boolean): void {
    if (this.skyfallActive && this.skyfallHidden.has(obj)) {
      this.skyfallHidden.set(obj, visible);
    } else {
      obj.visible = visible;
    }
  }

  setSelection(index: number, cat: Cat): void {
    this.selectedIndex = index;
    if (index < 0) {
      this.setAccentVisible(this.selMarker, false);
      this.setAccentVisible(this.groundDot, false);
      this.setAccentVisible(this.orbitLine, false);
      this.setAccentVisible(this.groundLine, false);
      return;
    }
    const color = new THREE.Color(CAT_META[cat].color);
    (this.orbitLine.material as THREE.LineBasicMaterial).color.copy(color);
    (this.groundLine.material as THREE.LineBasicMaterial).color.copy(color);
    (this.groundDot.material as THREE.SpriteMaterial).color.copy(color);
    (this.selMarker.material as THREE.SpriteMaterial).color.copy(color);
    this.setAccentVisible(this.selMarker, true);
    this.setAccentVisible(this.groundDot, false);
    this.setAccentVisible(this.orbitLine, false);
    this.setAccentVisible(this.groundLine, false);
  }

  updateSelectionGeometry(orbit: Float32Array, groundTrack: Float32Array): void {
    if (this.selectedIndex < 0) return;
    const orbitAttr = this.orbitLine.geometry.getAttribute('position') as THREE.BufferAttribute;
    (orbitAttr.array as Float32Array).set(orbit);
    orbitAttr.needsUpdate = true;
    const groundAttr = this.groundLine.geometry.getAttribute('position') as THREE.BufferAttribute;
    (groundAttr.array as Float32Array).set(groundTrack);
    groundAttr.needsUpdate = true;
    this.setAccentVisible(this.orbitLine, true);
    this.setAccentVisible(this.groundLine, true);
  }

  setGroundDot(lat: number | null, lon: number | null): void {
    if (lat === null || lon === null || this.selectedIndex < 0) {
      this.setAccentVisible(this.groundDot, false);
      return;
    }
    const p = latLonToEarthLocal(lat, lon, 1.012);
    this.groundDot.position.set(p[0], p[1], p[2]);
    this.setAccentVisible(this.groundDot, true);
  }

  setObserver(lat: number, lon: number): void {
    const p = latLonToEarthLocal(lat, lon, 1.012);
    this.observerMarker.position.set(p[0], p[1], p[2]);
    this.setAccentVisible(this.observerMarker, true);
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

  setMoonfallReducedMotion(on: boolean): void {
    this.mfReducedMotion = on;
    if (on) {
      this.camera.position.sub(this.mfShakeVec);
      this.mfShakeVec.set(0, 0, 0);
      this.mfShakeAmp = 0;
    }
  }

  // Desktop-only 8K color + 4K normal upgrade plus the tiled close-up detail tile, fetched when Moonfall opens.
  private ensureMoonHd(): void {
    if (this.moonHdState !== 0) return;
    this.moonHdState = 1;
    const aniso = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
    const load = (file: string, srgb: boolean, wrap: THREE.Wrapping, apply: (tex: THREE.Texture) => void): void => {
      const tex = new THREE.TextureLoader().load(`${this.assetBase}textures/hd/${file}`, (ready) => {
        ready.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        ready.anisotropy = aniso;
        ready.wrapS = wrap;
        ready.wrapT = wrap;
        ready.needsUpdate = true;
        apply(ready);
      });
      tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    };
    const swap = (uniform: string, tex: THREE.Texture, disposeOld: boolean): void => {
      let previous: THREE.Texture | null = null;
      for (const mat of [this.moonMat, this.povMoonMat]) {
        const old = mat.uniforms[uniform].value as THREE.Texture;
        if (old === tex) continue;
        mat.uniforms[uniform].value = tex;
        previous ??= old;
      }
      if (disposeOld && previous) previous.dispose();
    };
    load('moon_detail_normal_2048.webp', false, THREE.RepeatWrapping, (tex) =>
      swap('uMoonDetailNormal', tex, false));
    load('moon_detail_albedo_2048.webp', false, THREE.RepeatWrapping, (tex) =>
      swap('uMoonDetailAlbedo', tex, false));
    if (this.coarsePointer || this.renderer.capabilities.maxTextureSize < 8192) return;
    load('moon_color_8192.webp', true, THREE.ClampToEdgeWrapping, (tex) => swap('uMoonMap', tex, true));
    load('moon_normal_4096.webp', false, THREE.ClampToEdgeWrapping, (tex) =>
      swap('uMoonNormal', tex, true));
  }

  setMoonfallActive(on: boolean): void {
    // Moonfall owns the shared composer and accent visuals; drop Skyfall state first (no Moonfall side effects).
    if (on && this.skyfallActive) this.setSkyfallActive(false);
    if (on) this.ensureMoonHd();
    this.moonfallActive = on;
    this.moonfallPov = false;
    this.povMoon.visible = false;
    this.povGround.visible = false;
    this.controls.enabled = true;
    this.points.visible = !on && !this.skyfallActive;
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
      this.moonMesh.quaternion.identity();
      this.cloudsMesh.rotation.y = this.elapsed * 0.0035;
      this.resetMoonfallFx();
    }
  }

  // Skyfall lifecycle: keep live points visible until drop; trails reuse the composer (no Moonfall side effects).
  setSkyfallActive(on: boolean): void {
    if (on === this.skyfallActive || (on && this.moonfallActive)) return;
    this.skyfallActive = on;
    if (on) {
      for (const obj of [this.observerMarker, this.selMarker, this.orbitLine, this.groundLine, this.groundDot] as const) {
        this.skyfallHidden.set(obj, obj.visible);
        obj.visible = false;
      }
      this.skyfallTrail.clear();
      this.skyfallTrail.mesh.visible = false;
      this.skyfallFx.clear();
      this.skyfallFx.worldPoints.visible = false;
      this.skyfallFx.earthPoints.visible = false;
      this.skyfallLivePointsVisible = true;
      this.skyfallCalm = false;
      this.skyfallReducedFrame = -1;
      this.skyfallBlendT = 1;
      this.applySkyfallPost();
    } else {
      if (!this.moonfallActive) {
        for (const [obj, visible] of this.skyfallHidden) obj.visible = visible;
      }
      this.skyfallHidden.clear();
      this.skyfallFx.setPlan(null);
      this.skyfallFx.worldPoints.visible = false;
      this.skyfallFx.earthPoints.visible = false;
      this.resetSkyfallFx();
    }
    this.syncSkyfallPoints();
  }

  setSkyfallLivePointsVisible(visible: boolean): void {
    this.skyfallLivePointsVisible = visible;
    this.syncSkyfallPoints();
  }

  setSkyfallTrails(
    heads: Float32Array,
    vels: Float32Array,
    lengths: Float32Array,
    widths: Float32Array,
    heats: Float32Array,
    alphas: Float32Array,
    count: number,
    time: number,
  ): void {
    if (!this.skyfallActive || this.moonfallActive) return;
    this.skyfallTrail.update(heads, vels, lengths, widths, heats, alphas, count, time);
    this.skyfallTrail.mesh.visible = this.skyfallActive && !this.moonfallActive && Number.isFinite(count) && count > 0;
  }

  resetSkyfallFx(): void {
    this.skyfallTrail.clear();
    this.skyfallTrail.mesh.visible = false;
    this.skyfallLivePointsVisible = true;
    this.syncSkyfallPoints();
    this.skyfallFx.clear();
    this.skyfallFx.worldPoints.visible = false;
    this.skyfallFx.earthPoints.visible = false;
    this.skyfallCalm = false;
    this.applySkyfallPost();
    this.resetSkyfallCamera();
  }

  private syncSkyfallPoints(): void {
    this.points.visible = !this.moonfallActive && (!this.skyfallActive || this.skyfallLivePointsVisible);
  }

  setSkyfallFxPlan(plan: SkyfallFxPlan | null): void {
    this.skyfallFx.setPlan(plan);
    if (!plan) {
      this.skyfallFx.worldPoints.visible = false;
      this.skyfallFx.earthPoints.visible = false;
    }
  }

  updateSkyfallFx(simMs: number, animTimeS: number, reduced: boolean): void {
    if (!this.skyfallActive || this.moonfallActive) return;
    this.skyfallFx.update(simMs, animTimeS, reduced);
  }

  setSkyfallCalm(on: boolean): void {
    this.skyfallCalm = on;
    this.applySkyfallPost();
  }

  private applySkyfallPost(): void {
    if (this.skyfallActive) {
      this.bloomPass.enabled = !this.skyfallMobile;
      if (this.skyfallCalm) {
        this.bloomPass.strength = 0.48;
        this.bloomPass.radius = 0.5;
        this.bloomPass.threshold = 0.98;
        this.renderer.toneMappingExposure = 0.86;
      } else {
        this.bloomPass.strength = 0.42;
        this.bloomPass.radius = 0.5;
        this.bloomPass.threshold = 0.95;
        this.renderer.toneMappingExposure = 0.95;
      }
    } else {
      this.bloomPass.enabled = true;
      this.bloomPass.strength = 0.3;
      this.bloomPass.radius = 0.42;
      this.bloomPass.threshold = 1.05;
      this.renderer.toneMappingExposure = 0.95;
    }
  }

  private applySkyfallFov(fov: number): void {
    if (Math.abs(this.camera.fov - fov) > 1e-4) {
      this.camera.fov = fov;
      this.camera.updateProjectionMatrix();
    }
  }

  private skyfallKeyPose(
    limb: boolean,
    dist: number,
    thetaDeg: number,
    drift: number,
    outPos: THREE.Vector3,
    outTarget: THREE.Vector3,
    mobile: boolean,
  ): number {
    const sun = this._skySun.copy(this.sunDir);
    if (sun.lengthSq() < 1e-12) sun.set(0, 0, 1);
    else sun.normalize();
    const p = this._skyP.crossVectors(sun, this._skyUp);
    if (p.lengthSq() < 1e-6) p.crossVectors(sun, this._skyX);
    p.normalize();
    const q = this._skyQ.crossVectors(sun, p).normalize();
    const theta = thetaDeg * SKYFALL_DEG;
    const ct = Math.cos(theta);
    const st = Math.sin(theta);
    const cd = Math.cos(drift);
    const sd = Math.sin(drift);
    const dir = this._skyDir
      .copy(sun)
      .multiplyScalar(ct)
      .addScaledVector(p, cd * st)
      .addScaledVector(q, sd * st)
      .normalize();
    outPos.copy(dir).multiplyScalar(dist);
    if (limb) {
      const upV = this._skyUpV.copy(this._skyUp).addScaledVector(dir, -dir.y);
      if (upV.lengthSq() < 1e-6) upV.copy(p);
      upV.normalize();
      const angR = Math.asin(Math.min(0.999, 1 / dist));
      const tangentDist = dist * Math.tan(angR + 4 * SKYFALL_DEG);
      outTarget.copy(upV).multiplyScalar(tangentDist);
      return mobile ? 36 : 32;
    }
    outTarget.set(0, 0, 0);
    return mobile ? 45 : 38;
  }

  private skyfallPoseAt(
    t: number,
    outPos: THREE.Vector3,
    outTarget: THREE.Vector3,
    mobile: boolean,
  ): number {
    const clamped = Math.max(0, Math.min(42, Number.isFinite(t) ? t : 0));
    const wideD = mobile ? 5.8 : 4.9;
    const midD = mobile ? 5.5 : 3.8;
    const limbD = mobile ? 2.5 : 1.85;
    let i = 0;
    while (i < SKYFALL_KEYS.length - 2 && clamped > SKYFALL_KEYS[i + 1].t) i++;
    const a = SKYFALL_KEYS[i];
    const b = SKYFALL_KEYS[i + 1];
    const span = b.t - a.t;
    const raw = span > 1e-6 ? (clamped - a.t) / span : 1;
    const u = raw * raw * (3 - 2 * raw);
    const distOf = (k: SkyfallKey): number => (k.kind === 0 ? wideD : k.kind === 1 ? midD : limbD) * k.mul;
    const fovA = this.skyfallKeyPose(
      a.kind === 2,
      distOf(a),
      a.thetaDeg,
      a.drift,
      this._skyPosA,
      this._skyTargetA,
      mobile,
    );
    const fovB = this.skyfallKeyPose(
      b.kind === 2,
      distOf(b),
      b.thetaDeg,
      b.drift,
      this._skyPosB,
      this._skyTargetB,
      mobile,
    );
    outPos.lerpVectors(this._skyPosA, this._skyPosB, u);
    outTarget.lerpVectors(this._skyTargetA, this._skyTargetB, u);
    return fovA + (fovB - fovA) * u;
  }

  updateSkyfallCamera(camT: number, dt: number, reduced: boolean, reducedFrame: number, immediate = false): void {
    if (!this.skyfallActive || this.moonfallActive) return;
    const mobile = this.skyfallMobile;
    if (reduced) {
      const frame = Math.max(0, Math.min(2, Math.round(Number.isFinite(reducedFrame) ? reducedFrame : 0)));
      const frameChanged = frame !== this.skyfallReducedFrame;
      if (frameChanged) {
        this.skyfallBlendFromPos.copy(this.camera.position);
        this.skyfallBlendFromTarget.copy(this.controls.target);
        this.skyfallBlendFromFov = this.camera.fov;
        this.skyfallReducedFrame = frame;
        this.skyfallBlendT = immediate ? 1 : 0;
      }
      const frameT = frame === 0 ? 0 : frame === 1 ? 23 : 42;
      const targetFov = this.skyfallPoseAt(frameT, this._skyPos, this._skyTarget, mobile);
      let u: number;
      if (immediate) {
        u = 1;
        this.skyfallBlendT = 1;
      } else {
        const dtSafe = dt > 0 ? dt : 0;
        this.skyfallBlendT = Math.min(1, this.skyfallBlendT + dtSafe / 0.25);
        const b = this.skyfallBlendT;
        u = b * b * (3 - 2 * b);
      }
      this.camera.position.lerpVectors(this.skyfallBlendFromPos, this._skyPos, u);
      this.controls.target.lerpVectors(this.skyfallBlendFromTarget, this._skyTarget, u);
      const fov = immediate
        ? targetFov
        : this.skyfallBlendFromFov + (targetFov - this.skyfallBlendFromFov) * u;
      this.applySkyfallFov(fov);
      return;
    }
    if (!immediate && !(dt > 0)) return;
    const targetFov = this.skyfallPoseAt(camT, this._skyPos, this._skyTarget, mobile);
    if (immediate) {
      this.camera.position.copy(this._skyPos);
      this.controls.target.copy(this._skyTarget);
      this.applySkyfallFov(targetFov);
      return;
    }
    const k = 1 - Math.exp(-dt * 2.2);
    this.camera.position.lerp(this._skyPos, k);
    this.controls.target.lerp(this._skyTarget, k);
    this.applySkyfallFov(this.camera.fov + (targetFov - this.camera.fov) * k);
  }

  resetSkyfallCamera(): void {
    this.applySkyfallFov(38);
    this.skyfallReducedFrame = -1;
    this.skyfallBlendT = 1;
  }

  setMoonfallMoon(x: number, y: number, z: number, visible: boolean, roche: number): void {
    const p = Math.max(0, Math.min(1, roche));
    this.moonMesh.position.set(x, y, z);
    this.moonMesh.visible = this.moonfallActive && visible;
    this.moonMesh.scale.setScalar(MOON_TRUE_SCALE);
    // Tidal locking: local +x (texture near side, u=0.5) points at Earth; local +y stays north.
    const len = Math.hypot(x, y, z);
    if (len > 1e-6) {
      this._moonX.set(-x / len, -y / len, -z / len);
      this._moonY.set(0, 1, 0).addScaledVector(this._moonX, -this._moonX.y);
      if (this._moonY.lengthSq() < 1e-5) this._moonY.set(0, 0, 1).addScaledVector(this._moonX, -this._moonX.z);
      this._moonY.normalize();
      this._moonZ.crossVectors(this._moonX, this._moonY).normalize();
      this._moonBasis.makeBasis(this._moonX, this._moonY, this._moonZ);
      this.moonMesh.quaternion.setFromRotationMatrix(this._moonBasis);
    }
    this.moonMat.uniforms.uRoche.value = Math.max(0, Math.min(1, (p - 0.06) / 0.94));
    this.moonMat.uniforms.uTidalAxis.value.set(1, 0, 0);
    this.moonMat.uniforms.uStretch.value = p * p * 0.26;
    this.povMoonMat.uniforms.uRoche.value = this.moonMat.uniforms.uRoche.value;
    this.povMoonMat.uniforms.uTidalAxis.value.copy(this.moonMat.uniforms.uTidalAxis.value);
    this.povMoonMat.uniforms.uStretch.value = 0;
    this.povMoonMat.uniforms.uSunDir.value.copy(this.sunDir);
    this.povMoon.position.set(x, y, z);
    this.povMoon.scale.setScalar(MOON_TRUE_SCALE);
    this.povMoon.quaternion.copy(this.moonMesh.quaternion);
    this.povMoon.visible = this.moonfallActive && this.moonfallPov && visible;
  }

  /** Toggle the ground-level POV scene; the observer sits on the land vantage at `observerDir` (unit). */
  setMoonfallPov(
    on: boolean,
    observerDir?: [number, number, number],
    fxTime = -1,
    terrainCode = 0,
    terrainSeed = 0,
  ): void {
    this.moonfallPov = on;
    this.controls.enabled = !on;
    this.povGround.visible = on;
    this.povSkyMat.uniforms.uTerrain.value = terrainCode;
    this.povSkyMat.uniforms.uTerrainSeed.value = terrainSeed;
    this.povGroundMat.uniforms.uTerrain.value = terrainCode;
    this.povGroundMat.uniforms.uTerrainSeed.value = terrainSeed;
    if (!on) {
      this.povMoon.visible = false;
      return;
    }
    if (observerDir) this.povUp.set(observerDir[0], observerDir[1], observerDir[2]).normalize();
    this.povSkyMat.uniforms.uUp.value.copy(this.povUp);
    this.povGroundMat.uniforms.uUp.value.copy(this.povUp);
    this.povGround.position.copy(this.povUp).multiplyScalar(1 - POV_GROUND_DROP);
    this._povQuat.setFromUnitVectors(this._povYAxis, this.povUp);
    this.povGround.quaternion.copy(this._povQuat);
    this.povCamera.position.copy(this.povUp);
    this._povPrevRight.set(this.povUp.z, 0, -this.povUp.x);
    if (this._povPrevRight.lengthSq() < 1e-6) this._povPrevRight.set(1, 0, 0);
    this._povPrevRight.normalize();
    this._povPrevHoriz.crossVectors(this.povUp, this._povPrevRight);
    if (this._povPrevHoriz.lengthSq() < 1e-6) this._povPrevHoriz.set(1, 0, 0);
    this._povPrevHoriz.normalize();
    this.povSkyMat.uniforms.uImpactFx.value = fxTime;
    this.povGroundMat.uniforms.uImpactFx.value = fxTime;
    this.povMoon.visible = this.moonfallActive && this.povMoon.position.lengthSq() > 0;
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
    this.mfRockMat.emissiveIntensity = 0;
    this.mfRocks.visible = false;
    this.moonfallGroup.visible = false;
    this.mfFlash.visible = false;
    this.mfFlash.material.opacity = 0;
    this.mfShock.visible = false;
    this.mfShock.material.opacity = 0;
    this.mfEjecta.visible = false;
    this.mfEjectaGeo.setDrawRange(0, 0);
    this.mfEjectaMat.uniforms.uFxTime.value = 0;
    this.mfPlume.visible = false;
    this.mfPlumeGeo.setDrawRange(0, 0);
    this.mfPlumeMat.uniforms.uFxTime.value = 0;
    this.mfRing.visible = false;
    this.mfRingMat.uniforms.uRingTime.value = 0;
    this.mfRingMat.uniforms.uRingAlpha.value = 0;
    this.mfShakeAmp = 0;
    this.povSkyMat.uniforms.uImpactFx.value = -1;
    this.povGroundMat.uniforms.uImpactFx.value = -1;
    this.povFireFade = 1;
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
    for (const mat of [this.earthMat, this.cloudsMat]) {
      mat.uniforms.uImpactAxis.value.set(lx, ly, lz);
      mat.uniforms.uImpactFx.value = 0;
    }
    // Atmosphere shell is not parented to earthGroup, so it takes the world-space axis.
    this.atmoMat.uniforms.uImpactAxis.value.set(nx, ny, nz);
    this.atmoMat.uniforms.uImpactFx.value = 0;
    this.spawnMoonfallEjecta(nx, ny, nz);
    this.spawnMoonfallPlume(nx, ny, nz);
    this.spawnMoonfallChunks(nx, ny, nz);
    this.moonfallGroup.visible = true;
    this.mfEjecta.visible = true;
    this.mfEjectaMat.uniforms.uFxTime.value = 0;
    this.mfPlume.visible = true;
    this.mfPlumeMat.uniforms.uFxTime.value = 0;
    this.mfRing.visible = false;
    this.mfRingMat.uniforms.uRingTime.value = 0;
    this.mfRingMat.uniforms.uRingAlpha.value = 0;
    this.mfRocks.visible = true;
    this.mfRockMat.emissiveIntensity = 0.9;
    this.mfFlash.visible = true;
    this.mfFlash.position.set(nx * 1.03, ny * 1.03, nz * 1.03);
    this.mfFlash.material.opacity = 1;
    this.mfFlash.scale.set(1.1, 1.1, 1);
    this.mfShock.visible = false;
    this.mfShakeAmp = 0.24;
    this.povSkyMat.uniforms.uImpactFx.value = 0;
    this.povGroundMat.uniforms.uImpactFx.value = 0;
    this.povFireFade = 0;
  }

  updateMoonfallFx(t: number): void {
    if (!this.moonfallActive) return;
    this.earthMat.uniforms.uImpactFx.value = t;
    this.povSkyMat.uniforms.uImpactFx.value = t;
    this.povGroundMat.uniforms.uImpactFx.value = t;
    this.povFireFade = 0;
    this.cloudsMat.uniforms.uImpactFx.value = t;
    this.atmoMat.uniforms.uImpactFx.value = t;
    this.mfEjectaMat.uniforms.uFxTime.value = t;
    this.mfPlumeMat.uniforms.uFxTime.value = t;
    const fade = Math.exp(-t * 3.4);
    this.mfFlash.material.opacity = Math.max(0, fade);
    const fs = 0.35 + t * 0.55;
    this.mfFlash.scale.set(fs, fs, 1);
    this.mfFlash.visible = t < 1.6 && fade > 0.01;
    this.mfShock.visible = false;
    this.mfEjecta.visible = t < 42;
    this.mfPlume.visible = t < 32;
    const ringRamp = Math.min(1, Math.max(0, (t - 2.2) / 5.0));
    const ringFade = 1 - Math.min(1, Math.max(0, (t - 42) / 30));
    this.mfRingMat.uniforms.uRingTime.value = t;
    this.mfRingMat.uniforms.uRingAlpha.value = ringRamp * (0.68 + 0.34 * Math.exp(-t * 0.03)) * ringFade;
    this.mfRing.visible = ringRamp > 0 && ringFade > 0.01;
    this.mfRockMat.emissiveIntensity = 0.6 * Math.exp(-t * 0.1) + 0.25;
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
      if (t > this.mfChunkDeath[i]) {
        this._rockMat.makeScale(0, 0, 0);
        this.mfRocks.setMatrixAt(i, this._rockMat);
        continue;
      }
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
        this._rockMat.makeScale(0, 0, 0);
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
      const r0 = Math.hypot(ox, oy, oz) || 1;
      const vr = (this.mfChunkVel[o] * ox + this.mfChunkVel[o + 1] * oy + this.mfChunkVel[o + 2] * oz) / r0;
      const g = this.mfChunkGrav[i];
      // Ballistic arc returns to its launch radius at t = 2*vr/g; chunks never tunnel the crust.
      this.mfChunkDeath[i] = vr > 0 && g > 1e-6 ? (2 * vr) / g : 0;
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

  private renderMoonfallPov(dt: number): void {
    const cam = this.povCamera;
    cam.position.copy(this.povUp);
    if (this.povMoon.visible) {
      const moonRadius = 0.7 * MOON_TRUE_SCALE;
      const moonDist = cam.position.distanceTo(this.povMoon.position);
      const moonDiamDeg = moonDist > 1e-4
        ? (2 * Math.asin(Math.min(1, moonRadius / moonDist)) * 180) / Math.PI
        : 180;
      this.povMoonMat.uniforms.uDetail.value = THREE.MathUtils.smoothstep(moonDiamDeg, 5, 22);
      this.povMoonMat.uniforms.uDetailNear.value = THREE.MathUtils.smoothstep(moonDiamDeg, 118, 152);
      this._povMoonDir.copy(this.povMoon.position).sub(cam.position);
      if (this._povMoonDir.lengthSq() > 1e-12) {
        this._povMoonDir.normalize();
        // Keep the horizon in frame with the small Moon above it, then pan up to centre the looming Moon.
        const sinE = THREE.MathUtils.clamp(this._povMoonDir.dot(this.povUp), -1, 1);
        const elev = Math.asin(sinE);
        const cosE = Math.sqrt(Math.max(0, 1 - sinE * sinE));
        if (cosE > 1e-4) {
          this._povPrevHoriz.copy(this._povMoonDir).addScaledVector(this.povUp, -sinE).multiplyScalar(1 / cosE);
          this._povPrevHoriz.normalize();
        }
        const blend = THREE.MathUtils.smoothstep(moonDiamDeg, 6, 22);
        const earlyPitch = 19 * (Math.PI / 180);
        let centerElev = Math.min(elev, earlyPitch);
        centerElev += (elev - centerElev) * blend;
        this._povF.copy(this._povPrevHoriz).multiplyScalar(Math.cos(centerElev))
          .addScaledVector(this.povUp, Math.sin(centerElev)).normalize();
        this._povRight.crossVectors(this._povF, this.povUp);
        if (this._povRight.lengthSq() < 1e-10) {
          this._povRight.copy(this._povPrevRight).addScaledVector(this._povF, -this._povPrevRight.dot(this._povF));
        }
        if (this._povRight.lengthSq() < 1e-10) {
          this._povRight.set(1, 0, 0).addScaledVector(this._povF, -this._povF.x);
        }
        this._povRight.normalize();
        this._povPrevRight.copy(this._povRight);
        this._povCamUp.crossVectors(this._povRight, this._povF).normalize();
        this._povZ.copy(this._povF).multiplyScalar(-1);
        this._povBasis.makeBasis(this._povRight, this._povCamUp, this._povZ);
        this.povLookQuat.setFromRotationMatrix(this._povBasis);
      }
    }
    cam.quaternion.copy(this.povLookQuat);
    if (!this.mfReducedMotion && this.mfShakeAmp > 0.0005) {
      const s = this.mfShakeAmp * 0.045;
      const t = this.elapsed;
      cam.rotateX((Math.sin(t * 97.0) * 0.55 + Math.sin(t * 59.0 + 1.1) * 0.45) * s * 0.7);
      cam.rotateY(Math.sin(t * 83.0 + 0.7) * s * 0.7);
      cam.rotateZ(Math.sin(t * 71.0 + 2.0) * s * 0.45);
      this.mfShakeAmp *= Math.exp(-dt * 1.65);
    } else {
      this.mfShakeAmp = 0;
    }
    this.renderer.render(this.povScene, cam);
  }

  render(dt: number): void {
    this.elapsed += dt;
    if (this.moonfallActive && this.moonfallPov) {
      this.renderMoonfallPov(dt);
      return;
    }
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
    if (!this.mfReducedMotion) {
      this.camera.position.sub(this.mfShakeVec);
    }
    this.controls.update();
    if (!this.mfReducedMotion && this.mfShakeAmp > 0.0005) {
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
    if (this.moonfallActive || this.skyfallActive) this.composer.render();
    else this.renderer.render(this.scene, this.camera);
  }
}
