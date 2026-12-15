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
  varying vec2 vUv;
  varying vec3 vNormalW;
  varying vec3 vViewDir;
  void main() {
    vUv = uv;
    vec4 wp = modelMatrix * vec4(position, 1.0);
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
  varying vec2 vUv;
  varying vec3 vNormalW;
  varying vec3 vViewDir;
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

    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const CLOUD_FRAG = /* glsl */ `
  uniform sampler2D uCloudsMap;
  uniform vec3 uSunDir;
  varying vec2 vUv;
  varying vec3 vNormalW;
  void main() {
    // The texture stores cloud density in alpha (RGB is flat white).
    float density = smoothstep(0.04, 0.55, texture2D(uCloudsMap, vUv).a);
    vec3 N = normalize(vNormalW);
    float lit = smoothstep(-0.12, 0.3, dot(N, normalize(uSunDir)));
    vec3 col = mix(vec3(0.012, 0.018, 0.04), vec3(0.92, 0.93, 0.95), lit);
    float alpha = density * (0.1 + 0.78 * lit) * 0.9;
    gl_FragColor = vec4(col, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const SIMPLE_VERT = /* glsl */ `
  varying vec3 vNormalW;
  varying vec3 vNormalV;
  void main() {
    vNormalW = normalize(mat3(modelMatrix) * normal);
    vNormalV = normalize(normalMatrix * normal);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const ATMO_FRAG = /* glsl */ `
  uniform vec3 uSunDir;
  varying vec3 vNormalW;
  varying vec3 vNormalV;
  void main() {
    // Back-side shell: dot ranges 0 (outer silhouette) .. -0.33 (at Earth's limb). Fade the halo outward.
    float limb = clamp(-dot(vNormalV, vec3(0.0, 0.0, 1.0)) / 0.33, 0.0, 1.0);
    float glow = pow(limb, 2.6) * 0.85;
    float sunFacing = smoothstep(-0.45, 0.35, dot(normalize(vNormalW), normalize(uSunDir)));
    vec3 col = mix(vec3(0.035, 0.09, 0.3), vec3(0.26, 0.52, 1.0), sunFacing);
    gl_FragColor = vec4(col * glow, 1.0);
  }
`;

const MOON_VERT = /* glsl */ `
  varying vec3 vNormalW;
  varying vec3 vPos;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vNormalW = normalize(mat3(modelMatrix) * normal);
    vPos = position;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const MOON_FRAG = /* glsl */ `
  uniform vec3 uSunDir;
  varying vec3 vNormalW;
  varying vec3 vPos;
  void main() {
    vec3 N = normalize(vNormalW);
    float lit = smoothstep(-0.08, 0.45, dot(N, normalize(uSunDir)));
    float shade = 0.1 + 0.9 * lit;
    float grain = sin(vPos.x * 11.0 + vPos.y * 7.0) * sin(vPos.z * 9.0 + 1.7) * sin(vPos.y * 13.0);
    vec3 base = vec3(0.55, 0.57, 0.62) * (0.86 + 0.14 * grain);
    gl_FragColor = vec4(base * shade, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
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
    this.scene.add(this.earthGroup);
    const earthMat = new THREE.ShaderMaterial({
      vertexShader: EARTH_VERT,
      fragmentShader: EARTH_FRAG,
      uniforms: {
        uDayMap: { value: dayMap },
        uNightMap: { value: nightMap },
        uSpecMap: { value: specMap },
        uSunDir: { value: this.sunDir },
      },
    });
    const earthMesh = new THREE.Mesh(new THREE.SphereGeometry(1, 96, 64), earthMat);
    this.earthGroup.add(earthMesh);

    const cloudsMat = new THREE.ShaderMaterial({
      vertexShader: EARTH_VERT,
      fragmentShader: CLOUD_FRAG,
      uniforms: {
        uCloudsMap: { value: cloudsMap },
        uSunDir: { value: this.sunDir },
      },
      transparent: true,
      depthWrite: false,
    });
    this.cloudsMesh = new THREE.Mesh(new THREE.SphereGeometry(1.0075, 72, 48), cloudsMat);
    this.earthGroup.add(this.cloudsMesh);

    const atmoMat = new THREE.ShaderMaterial({
      vertexShader: SIMPLE_VERT,
      fragmentShader: ATMO_FRAG,
      uniforms: { uSunDir: { value: this.sunDir } },
      side: THREE.BackSide,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const atmoMesh = new THREE.Mesh(new THREE.SphereGeometry(1.06, 64, 48), atmoMat);
    this.scene.add(atmoMesh);

    // Moon: true ephemeris position, exaggerated visual radius (~2.6×) so it reads at orbital distance.
    this.moonMesh = new THREE.Mesh(
      new THREE.SphereGeometry(0.7, 40, 28),
      new THREE.ShaderMaterial({ vertexShader: MOON_VERT, fragmentShader: MOON_FRAG, uniforms: { uSunDir: { value: this.sunDir } } }),
    );
    this.moonMesh.visible = false;
    this.scene.add(this.moonMesh);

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
  }

  setSky(gmst: number, sunScene: [number, number, number]): void {
    this.earthGroup.rotation.y = gmst;
    this.sunDir.set(sunScene[0], sunScene[1], sunScene[2]).normalize();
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
    this.sandboxGroup.visible = on;
    this.moonMesh.visible = on;
    if (!on) this.sandboxSite.visible = false;
  }

  setMoonPosition(x: number, y: number, z: number): void {
    this.moonMesh.position.set(x, y, z);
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
    this.cloudsMesh.rotation.y = this.elapsed * 0.0035;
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
    this.controls.update();
    this.composer.render();
  }
}
