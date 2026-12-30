/* ==========================================================================
   VISUALIZER3D.JS
   The 3D model. Per the project plan this is NOT audio-reactive — it
   responds only to:
     - EQ activation/deactivation  → shows/hides a piece of the model
     - Volume slider value          → rotates a knob mesh on the model
     - Cursor position over canvas  → subtle whole-model parallax rotation

   One persistent .glb model (no swapping — see project-plan.md Section
   3.4/7). The exact mesh names below are placeholders until the real
   model is built; if a named mesh isn't found, that one behavior is
   skipped with a console warning rather than breaking the whole scene —
   idle rotation and cursor parallax still work even before the model has
   a rigged knob/reveal piece. Fine detail here is Phase 2 work; this is
   the "basic version" the project plan calls for in Phase 1.

   Loaded via CDN ESM builds so no bundler/build step is needed — this
   works as-is on Bluehost or MAMP, just needs internet access at runtime
   for the Three.js library itself (the .glb model is served locally).
   ========================================================================== */

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { RectAreaLightUniformsLib } from 'three/addons/lights/RectAreaLightUniformsLib.js';
import GUI from 'three/addons/libs/lil-gui.module.min.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { screenCanvas } from './visuals.js';

/* --------------------------------------------------------------------------
   CONFIG — update these once the real model exists.
   -------------------------------------------------------------------------- */
const MODEL_URL = 'assets/models/model.glb';
const DRACO_DECODER_PATH = 'https://www.gstatic.com/draco/versioned/decoders/1.5.7/';
const FRAME_PADDING = 1.15; // >1 leaves breathing room around the model
const KNOB_NAMES = ['Knob_1', 'Knob_2', 'Knob_3'];
// Fader travel along its local axis, in model units. Paste the JSON from
// the debug panel's "Copy min/max JSON" button here (min/max/axis).
// min = offset at -12 dB (bottom), max = offset at +12 dB (top).
// Every fader uses the default range below unless it has its own entry.
const FADER_CONFIG = {
  axis: 'y',
  min: {},
  max: {},
  defaultMin: -0.1,
  defaultMax: 0.1,
};
// Knob_1..3 follow the DJ filter's Amount / Freq / Q knobs (dj-filter.js).
// Axis/flip/angles are tuned in the panel.
const KNOB_SOURCES = ['amount', 'freq', 'q'];
const KNOB_CONFIG = { axis: 'z', flip: true, minDeg: -125, maxDeg: 125 };
const AXIS_VECTORS = {
  x: new THREE.Vector3(1, 0, 0),
  y: new THREE.Vector3(0, 1, 0),
  z: new THREE.Vector3(0, 0, 1),
};
const _spin = new THREE.Quaternion();
const FADER_NAMES = Array.from({ length: 10 }, (_, i) => `Fader_${String(i + 1).padStart(2, '0')}`);
const REVEAL_MESH_NAME = 'EQReveal';  // shown/hidden by EQ activation
// The device's screen mesh, exactly as named in the .glb (node
// 'Bool_Screen.002'). Its material gets REPLACED by the live
// spectrum-analyzer canvas. Note GLTFLoader strips "." from node names
// (it becomes 'Bool_Screen002'), so the lookup below sanitizes this
// string the same way rather than matching it raw.
const SCREEN_MESH_NAME = 'Bool_Screen.002';
// In the .glb, this mesh's front face only uses a small, rotated island of
// UV space (u 0.37-0.63, v 0-0.25), so a texture would show as a tiny
// sideways crop. Re-project the UVs flat from the front instead. Set to
// false once the screen face has been re-unwrapped to fill 0-1 in Blender.
const SCREEN_REPROJECT_UVS = true;
// The screen's texture source: a separate, offscreen canvas that
// spectrum-analyzer.js draws into, so the on-page viz stays untouched.

const MAX_PARALLAX_RADIANS = 0.25; // how far cursor movement can rotate the whole model
const PARALLAX_EASE = 0.06;        // lower = smoother/laggier follow

const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// Smooth 2D value noise, returns 0-1.
function noise2(x, y) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const hash = (a, b) => {
    const h = Math.sin(a * 127.1 + b * 311.7) * 43758.5453;
    return h - Math.floor(h);
  };
  const ease = (f) => f * f * (3 - 2 * f);
  const fx = ease(x - xi);
  const fy = ease(y - yi);
  const top = hash(xi, yi) + (hash(xi + 1, yi) - hash(xi, yi)) * fx;
  const bottom = hash(xi, yi + 1) + (hash(xi + 1, yi + 1) - hash(xi, yi + 1)) * fx;
  return top + (bottom - top) * fy;
}

// Winamp-style presets for keys 2-9. f = spectrum, w = waveform (both 0-255).
function createWinampPresets(ctx) {
  const peaks = [];
  const stars = Array.from({ length: 160 }, () => [Math.random() - 0.5, Math.random() - 0.5, Math.random()]);
  const fade = (W, H, a) => { ctx.fillStyle = `rgba(0,0,0,${a})`; ctx.fillRect(0, 0, W, H); };
  const bin = (f, x, W) => f[Math.floor((x / W) ** 2 * 500)] / 255; // more room for bass
  const bass = (f) => (f[1] + f[2] + f[3] + f[4]) / 1020;
  const dot = (color, x, y, w = 1, h = 1) => { ctx.fillStyle = color; ctx.fillRect(x | 0, y | 0, w, h); };

  function scope(W, H, w, color, lines) {
    let last = H / 2;
    for (let x = 0; x < W; x++) {
      const y = (w[Math.floor((x / W) * 1024)] / 255) * H;
      dot(color, x, lines ? Math.min(y, last) : y, 1, lines ? Math.abs(y - last) + 1 : 1);
      last = y;
    }
  }

  function field(W, H, color) {
    const image = ctx.createImageData(W, H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        image.data.set([...color(x, y), 255], (y * W + x) * 4);
      }
    }
    ctx.putImageData(image, 0, 0);
  }

  return {
    // 2: spectrum bars with falling peaks
    2(W, H, f) {
      fade(W, H, 1);
      for (let i = 0, x = 0; x < W; i++, x += 4) {
        const h = bin(f, x, W) * H * 0.8;
        for (let y = 0; y < h; y += 2) dot(`hsl(${120 - (y / H) * 150},100%,40%)`, x, H - y - 1, 3, 1);
        peaks[i] = Math.max(h, (peaks[i] || 0) - 0.7);
        dot('#aaa', x, H - peaks[i] - 2, 3, 1);
      }
    },
    // 3: green oscilloscope
    3(W, H, f, w) { fade(W, H, 1); scope(W, H, w, '#3f6', true); },
    // 4: dot scope with trails
    4(W, H, f, w) { fade(W, H, 0.15); scope(W, H, w, '#6cf', false); },
    // 5: fire
    5(W, H, f) {
      ctx.drawImage(ctx.canvas, 0, -1);
      fade(W, H, 0.09);
      for (let x = 0; x < W; x++) {
        const v = bin(f, x, W) * (0.5 + Math.random() * 0.5);
        dot(`rgb(${v * 255},${v * v * 150},0)`, x, H - 2, 1, 2);
      }
    },
    // 6: scrolling spectrogram
    6(W, H, f) {
      ctx.drawImage(ctx.canvas, -1, 0);
      for (let y = 0; y < H; y++) {
        const v = bin(f, H - y, H);
        dot(`hsl(${260 - v * 220},90%,${v * 55}%)`, W - 1, y);
      }
    },
    // 7: starfield, speeds up with the bass
    7(W, H, f) {
      fade(W, H, 0.4);
      for (const s of stars) {
        s[2] -= 0.004 + bass(f) ** 3 * 0.04;
        if (s[2] <= 0.05) s[2] = 1;
        dot(`hsl(210,40%,${90 - s[2] * 70}%)`, W / 2 + (s[0] / s[2]) * W * 0.5, H / 2 + (s[1] / s[2]) * H * 0.5);
      }
    },
    // 8: tunnel
    8(W, H, f, w, t) {
      const b = bass(f);
      field(W, H, (x, y) => {
        const dx = x - W / 2;
        const dy = y - H / 2;
        const r = Math.hypot(dx, dy) + 1;
        const v = Math.max(0, Math.sin(220 / r + t * 3) * Math.sin(Math.atan2(dy, dx) * 6 + t)) * Math.min(1, r / 40) * (0.3 + b);
        return [v * 110, v * 40, v * 220];
      });
    },
    // 9: plasma
    9(W, H, f, w, t) {
      const b = bass(f);
      field(W, H, (x, y) => {
        const v = Math.sin(x / 11 + t) + Math.sin(y / 8 - t) + Math.sin((x + y) / 14 + t * 0.7);
        const k = Math.max(0, Math.sin(v * 2 + b * 3)) * (0.25 + b * 0.75);
        return [k * 200 * Math.max(0, Math.sin(v)), k * 80, k * 180 * Math.max(0, Math.cos(v))];
      });
    },
  };
}

// Pixel thermo gradient: pixel blocks -> 50% black -> 1px blur -> film grain.
function initThermoBackground(container) {
  const STOPS = ['#000000', '#000000', '#000000', '#000000', '#000000', '#000000', '#000000', '#000000', '#2C434D', '#000000', '#930200', '#C5242A'];
  const BLOCK = 20;
  const ZOOM_TIME = 7000; // ms to double in size; lower is faster // pixel block size on screen

  // Color ramp as a lookup table.
  const ramp = document.createElement('canvas').getContext('2d');
  ramp.canvas.width = 256;
  ramp.canvas.height = 1;
  const gradient = ramp.createLinearGradient(0, 0, 256, 0);
  STOPS.forEach((color, i) => gradient.addColorStop(i / (STOPS.length - 1), color));
  ramp.fillStyle = gradient;
  ramp.fillRect(0, 0, 256, 1);
  const lut = ramp.getImageData(0, 0, 256, 1).data;

  // One small noise tile, repeated as grain.
  const noise = document.createElement('canvas').getContext('2d');
  noise.canvas.width = noise.canvas.height = 128;
  const grainData = noise.createImageData(128, 128);
  for (let i = 0; i < grainData.data.length; i += 4) {
    grainData.data.fill(Math.random() * 255, i, i + 3);
    grainData.data[i + 3] = 90; // grain strength, 0-255
  }
  noise.putImageData(grainData, 0, 0);

  const layer = document.createElement('div');
  const canvas = document.createElement('canvas');
  const grain = document.createElement('div');
  const vignette = document.createElement('div');
  vignette.style.cssText = 'position:absolute;inset:0;background:radial-gradient(ellipse at center,transparent 25%,rgba(0,0,0,0.6) 65%,#000 100%)';
  layer.setAttribute('aria-hidden', 'true');
  layer.style.cssText = 'position:absolute;inset:0;overflow:hidden;z-index:-1;pointer-events:none';
  canvas.style.cssText = 'position:absolute;top:-2px;left:-2px;width:calc(100% + 4px);height:calc(100% + 4px);image-rendering:pixelated;filter:blur(1px)';
  grain.style.cssText = `position:absolute;inset:0;mix-blend-mode:overlay;background-image:url(${noise.canvas.toDataURL()})`;
  layer.style.background = '#000';
  layer.append(canvas, vignette, grain);
  if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
  container.style.isolation = 'isolate';
  container.prepend(layer);

  const ctx = canvas.getContext('2d');
  let image;
  let phases = []; // one random offset per block

  // Loudness and tempo from the player.
  const samples = new Uint8Array(2048);
  const beats = [];
  let level = 0; // smoothed volume, 0-1
  let bpm = 120;
  let average = 0;
  let lastBeat = 0;
  let beatClock = 0;
  let drift = 0;
  let lastTime = performance.now();

  function listen(time) {
    const audio = window.slowvoidAudio?.();
    let loud = 0;
    if (audio?.playing && audio.analyser) {
      audio.analyser.getByteTimeDomainData(samples);
      let sum = 0;
      for (const s of samples) sum += ((s - 128) / 128) ** 2;
      loud = Math.min(1, Math.sqrt(sum / samples.length) * 3);

      // Tempo estimate from the gaps between loudness peaks.
      if (loud > average * 1.15 && time - lastBeat > 300) {
        const gap = time - lastBeat;
        if (gap < 1000) beats.push(gap);
        if (beats.length > 12) beats.shift();
        lastBeat = time;
        if (beats.length > 4) {
          const middle = [...beats].sort((a, b) => a - b)[beats.length >> 1];
          bpm = 60000 / middle;
          if (bpm < 80) bpm *= 2;
        }
      }
      average += (loud - average) * 0.1;
    }
    level += (loud - level) * 0.25;
    return audio?.bpm || bpm;
  }

  function drawThermo(time) {
    const tempo = listen(time);
    const step = Math.min(200, time - lastTime);
    lastTime = time;
    beatClock += (step * tempo) / 60000;
    drift += step * 0.00012 * (1 + level * 3);
    const pulse = level * (1 - (beatClock % 1)) ** 2; // hits on each beat, then fades
    const { width, height } = canvas;
    const t = drift;
    const travel = time / ZOOM_TIME;
    const zoom = travel % 1;
    const cycle = Math.floor(travel);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const u = x / width;
        const v = y / height;
        // Endless zoom: each noise layer grows, fades out and is replaced.
        const px = (x - width / 2) * BLOCK / 260;
        const py = (y - height / 2) * BLOCK / 260;
        const warp = noise2(px * 0.8 - t, py * 0.8 + t);
        let n = 0;
        for (let i = 0; i < 4; i++) {
          const depth = i - zoom;
          const scale = 2 ** depth;
          const seed = ((cycle + i) % 64) * 17.3;
          const weight = Math.sin((Math.PI * (depth + 1)) / 4) ** 2 / 2;
          n += noise2(px * scale + warp * 0.6 + seed, py * scale + seed) * weight;
        }
        const heat = (n - 0.5) * 2.6 + 0.5; // more contrast
        const c = Math.round(Math.min(1, Math.max(0, heat)) * 255) * 4;
        const p = (y * width + x) * 4;
        const flicker = 1 + Math.sin(beatClock * Math.PI + phases[y * width + x]) * (0.08 + level * 0.12) + pulse * 0.35;
        image.data[p] = lut[c] * flicker;
        image.data[p + 1] = lut[c + 1] * flicker;
        image.data[p + 2] = lut[c + 2] * flicker;
        image.data[p + 3] = 255;
      }
    }
    ctx.putImageData(image, 0, 0);
    ctx.fillStyle = `rgba(0,0,0,${0.68 - level * 0.18})`;
    ctx.fillRect(0, 0, width, height);
    canvas.style.filter = `blur(1px) saturate(${0.7 + level * 0.5 + pulse * 0.3})`;
  }

  // Presets: 1 = thermo pixels, 2-9 = Winamp styles, 0 = off.
  const presets = createWinampPresets(ctx);
  const spectrum = new Uint8Array(1024);
  const wave = new Uint8Array(2048);
  let preset = 1;

  function draw(time) {
    if (preset === 0) return;
    if (preset === 1) return drawThermo(time);
    const audio = window.slowvoidAudio?.();
    spectrum.fill(0);
    wave.fill(128);
    if (audio?.playing && audio.analyser) {
      audio.analyser.getByteFrequencyData(spectrum);
      audio.analyser.getByteTimeDomainData(wave);
    }
    presets[preset](canvas.width, canvas.height, spectrum, wave, time / 1000);
  }

  function setUp() {
    const block = preset === 1 ? BLOCK : 5;
    canvas.width = Math.max(1, Math.ceil(container.clientWidth / block));
    canvas.height = Math.max(1, Math.ceil(container.clientHeight / block));
    image = ctx.createImageData(canvas.width, canvas.height);
    phases = Array.from({ length: canvas.width * canvas.height }, () => Math.random() * Math.PI * 2);
    canvas.style.filter = 'none';
    canvas.style.opacity = preset === 1 ? '1' : '0.6';
    layer.style.display = preset ? '' : 'none';
    draw(performance.now());
  }

  new ResizeObserver(setUp).observe(container);

  document.addEventListener('keydown', (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey || !/^[0-9]$/.test(event.key)) return;
    if (event.target.closest('textarea, select, [contenteditable="true"], input:not([type="range"])')) return;
    preset = Number(event.key);
    setUp();
  });

  if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    setInterval(() => { if (image && !document.hidden) draw(performance.now()); }, 40);
  }
}

function initVisualizer3D() {
  const container = document.querySelector('.visualizer3d');
  if (!container) return;
  initThermoBackground(container);

  const canvas = container.querySelector('.visualizer3d__canvas');
  container.classList.add('is-loading');

  // --- Renderer / scene / camera ---------------------------------------
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
  // alpha:true above only lets the canvas support transparency — the
  // renderer still defaults to clearing with alpha:1 (fully opaque)
  // every frame unless told otherwise, which is why the background
  // was rendering as solid black. This is what actually makes it see-
  // through to whatever sits behind the canvas (the page/panel
  // background, or #panel-spectrum's -1 z-index card behind it).
  renderer.setClearColor(0x000000, 0);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100);
  camera.position.set(0, 0, 6);

  // Environment map: the model's materials are PBR and render near-black
  // without one. Metals and the transmissive case need it most.
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  pmrem.dispose();

  // Lighting (tuned in the debug panel, now fixed).
  const LIGHTING = {
    envIntensity: 0.2,
    ambient: 0,
    keyIntensity: 26.64,
    keySize: 4,
    keyColor: '#ccfeff',
    keyPosition: [4.3, 5.8, -1.8],
  };

  scene.add(new THREE.AmbientLight(0xffffff, LIGHTING.ambient));
  RectAreaLightUniformsLib.init();
  const keyLight = new THREE.RectAreaLight(
    LIGHTING.keyColor, LIGHTING.keyIntensity, LIGHTING.keySize, LIGHTING.keySize
  );
  keyLight.position.set(...LIGHTING.keyPosition);
  keyLight.lookAt(0, 0, 0);
  scene.add(keyLight);

  let modelRoot = null;   // pivot group at the model's center (rotated by parallax)
  let modelSize = null;   // Vector3, used to frame the camera
  let knobs = [];
  let faders = [];        // [{ name, index, mesh, base: Vector3 }]
  let knobBases = [];     // original rotations of knobs[]
  let faderLive = true;   // false while the debug panel is driving the faders
  let knobLive = true;    // same for the knobs
  let revealMesh = null;
  let screenTexture = null; // CanvasTexture fed by the spectrum canvas

  // Planar-project UVs along Z: u runs left->right, v runs top->bottom
  // (glTF convention, matching flipY = false below). Every vertex of the
  // slab gets a UV inside 0-1; the thin side/back faces just sample the
  // texture's border pixels, which is the dark background.
  function reprojectScreenUVs(geometry) {
    geometry.computeBoundingBox();
    const { min, max } = geometry.boundingBox;
    const pos = geometry.attributes.position;
    const uv = new Float32Array(pos.count * 2);
    for (let i = 0; i < pos.count; i++) {
      uv[i * 2] = (pos.getX(i) - min.x) / (max.x - min.x);
      uv[i * 2 + 1] = (max.y - pos.getY(i)) / (max.y - min.y);
    }
    geometry.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  }

  // Put the spectrum analyzer canvas on the device's screen mesh.
  function setupScreen() {
    const screen = modelRoot.getObjectByName(THREE.PropertyBinding.sanitizeNodeName(SCREEN_MESH_NAME));
    const source = screenCanvas;
    if (!screen || !screen.isMesh) {
      console.warn(`visualizer3d.js: no mesh named "${SCREEN_MESH_NAME}" found — screen texture skipped.`);
      return;
    }

    screenTexture = new THREE.CanvasTexture(source);
    screenTexture.colorSpace = THREE.SRGBColorSpace;
    // glTF UVs have their origin at the top-left, so the default
    // flipY = true would show the canvas upside down.
    screenTexture.flipY = false;
    screenTexture.anisotropy = renderer.capabilities.getMaxAnisotropy(); // sharper at steep tilt

    if (SCREEN_REPROJECT_UVS) reprojectScreenUVs(screen.geometry);

    // Unlit + untonemapped so the screen glows at full brightness
    // regardless of the scene lighting.
    screen.material = new THREE.MeshBasicMaterial({ map: screenTexture, toneMapped: false });

    // For the `aspect` option in main.js's initSpectrumAnalyzer call.
    screen.geometry.computeBoundingBox();
    const size = screen.geometry.boundingBox.getSize(new THREE.Vector3());
    console.info(`visualizer3d.js: screen aspect (width/height) = ${(size.x / size.y).toFixed(3)}`);
  }

  function resize() {
    const rect = container.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    renderer.setSize(rect.width, rect.height, false);
    camera.aspect = rect.width / rect.height;
    camera.updateProjectionMatrix();
    frameModel();
  }

  // Environment strength. scene.environmentIntensity only exists in newer
  // three.js builds, so the per-material value is set too for older ones.
  function applyEnvIntensity() {
    scene.environmentIntensity = LIGHTING.envIntensity;
    if (!modelRoot) return;
    modelRoot.traverse((o) => {
      if (!o.isMesh) return;
      [].concat(o.material).forEach((m) => {
        if ('envMapIntensity' in m) m.envMapIntensity = LIGHTING.envIntensity;
      });
    });
  }

  // Pull the camera back just far enough to fit the whole model.
  function frameModel() {
    if (!modelSize) return;
    const fov = THREE.MathUtils.degToRad(camera.fov);
    const fitHeight = modelSize.y;
    const fitWidth = modelSize.x / camera.aspect;
    const distance =
      (Math.max(fitHeight, fitWidth) * FRAME_PADDING) / (2 * Math.tan(fov / 2)) +
      modelSize.z / 2;
    camera.position.set(0, 0, distance);
    camera.lookAt(0, 0, 0);
  }

  // --- Load the model ----------------------------------------------------
  // The .glb uses Draco compression (required extension), so GLTFLoader
  // needs a DRACOLoader or the load fails.
  const draco = new DRACOLoader();
  draco.setDecoderPath(DRACO_DECODER_PATH);
  const loader = new GLTFLoader();
  loader.setDRACOLoader(draco);
  loader.load(
    MODEL_URL,
    (gltf) => {
      const model = gltf.scene;

      // The model isn't centered on its origin. Center it inside a pivot
      // group so parallax rotation spins around the middle of the model.
      const box = new THREE.Box3().setFromObject(model);
      const center = box.getCenter(new THREE.Vector3());
      modelSize = box.getSize(new THREE.Vector3());
      model.position.sub(center);

      modelRoot = new THREE.Group();
      modelRoot.add(model);
      scene.add(modelRoot);
      applyEnvIntensity();

      knobs = KNOB_NAMES.map((name) => {
        const mesh = modelRoot.getObjectByName(name);
        if (!mesh) console.warn(`visualizer3d.js: no mesh named "${name}" found.`);
        return mesh;
      });

      knobBases = knobs.map((k) => (k ? k.quaternion.clone() : null));

      faders = FADER_NAMES.map((name, i) => {
        const mesh = modelRoot.getObjectByName(name);
        if (!mesh) {
          console.warn(`visualizer3d.js: no mesh named "${name}" found.`);
          return null;
        }
        return { name, index: i, mesh, base: mesh.position.clone() };
      }).filter(Boolean);
      setupFaderDebug();
      setupLiveWiring();
      setupScreen();

      revealMesh = modelRoot.getObjectByName(REVEAL_MESH_NAME);
      if (revealMesh) {
        revealMesh.visible = false; // hidden until the EQ is activated
      } else {
        console.warn(
          `visualizer3d.js: no mesh named "${REVEAL_MESH_NAME}" found — EQ activation won't reveal anything until the model has one.`
        );
      }

      container.classList.remove('is-loading');
      resize();
    },
    undefined,
    (error) => {
      console.error('visualizer3d.js: failed to load model', error);
      showFallback();
    }
  );

  function showFallback() {
    container.classList.remove('is-loading');
    container.classList.add('has-error');
    const message = document.createElement('p');
    message.className = 'visualizer3d__fallback-message';
    message.textContent = 'Visual unavailable right now.';
    container.appendChild(message);
  }

  // --- Cursor parallax (idle state) --------------------------------------
  let targetRotationX = 0;
  let targetRotationY = 0;
  let currentRotationX = 0;
  let currentRotationY = 0;
  let drag = null; // the knob or fader being dragged
  const knobDefaults = {}; // starting knob values, used by double-click reset

  container.addEventListener('pointermove', (event) => {
    if (drag) return; // hold the model still while dragging
    const rect = container.getBoundingClientRect();
    const offsetX = (event.clientX - rect.left) / rect.width - 0.5; // -0.5..0.5
    const offsetY = (event.clientY - rect.top) / rect.height - 0.5;
    targetRotationY = offsetX * MAX_PARALLAX_RADIANS * 2;
    targetRotationX = offsetY * MAX_PARALLAX_RADIANS * 2;
  });

  container.addEventListener('pointerleave', () => {
    if (drag) return;
    targetRotationX = 0;
    targetRotationY = 0;
  });

  // --- EQ activation → reveal/hide ----------------------------------------
  document.addEventListener('eqactivated', () => {
    if (revealMesh) revealMesh.visible = true;
  });

  document.addEventListener('eqdeactivated', () => {
    if (revealMesh) revealMesh.visible = false;
  });

  // --- Drag knobs and faders with the cursor -------------------------------
  // Drives the page's own controls, so audio and model stay in sync.
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  const PIXELS_PER_KNOB_STEP = 4;

  function pickControl(event) {
    if (!modelRoot) return null;
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.set(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1
    );
    raycaster.setFromCamera(pointer, camera);
    const controls = [
      ...knobs.map((mesh, i) => mesh && { type: 'knob', mesh, i }).filter(Boolean),
      ...faders.map((f) => ({ type: 'fader', mesh: f.mesh, f })),
    ];
    const hit = raycaster.intersectObjects(controls.map((c) => c.mesh), true)[0];
    if (!hit) return null;
    return controls.find((c) => {
      let node = hit.object;
      while (node && node !== c.mesh) node = node.parent;
      return node === c.mesh;
    });
  }

  // Where a fader sits on screen, in pixels, at a given dB value.
  function faderScreenPoint(f, dB) {
    const p = f.base.clone();
    p[FADER_CONFIG.axis] += faderOffsetFor(f, dB);
    f.mesh.parent.localToWorld(p).project(camera);
    const rect = renderer.domElement.getBoundingClientRect();
    return new THREE.Vector2((p.x * rect.width) / 2, (-p.y * rect.height) / 2);
  }

  container.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    const control = pickControl(event);
    if (!control) return;
    event.preventDefault();
    drag = { ...control, x: event.clientX, y: event.clientY };
    if (control.type === 'fader') {
      drag.slider = document.querySelectorAll('.eq__slider')[control.f.index];
      if (!drag.slider) { drag = null; return; }
      drag.start = parseFloat(drag.slider.value);
      drag.travel = faderScreenPoint(control.f, 12).sub(faderScreenPoint(control.f, -12));
    }
    container.setPointerCapture(event.pointerId);
    container.style.cursor = 'grabbing';
  });

  container.addEventListener('pointermove', (event) => {
    if (!drag) {
      container.style.cursor = pickControl(event) ? 'grab' : '';
      return;
    }
    if (drag.type === 'fader') {
      const move = new THREE.Vector2(event.clientX - drag.x, event.clientY - drag.y);
      const t = move.dot(drag.travel) / (drag.travel.lengthSq() || 1);
      faderLive = true;
      drag.slider.value = drag.start + t * 24;
      drag.slider.dispatchEvent(new Event('input', { bubbles: true }));
      syncFadersFromEQ();
      return;
    }
    // Knobs: drag up or right to increase, sent as arrow key presses.
    const el = document.querySelector(`[data-knob="${KNOB_SOURCES[drag.i]}"]`);
    const steps = Math.trunc((event.clientX - drag.x + drag.y - event.clientY) / PIXELS_PER_KNOB_STEP);
    if (!el || !steps) return;
    const key = steps > 0 ? 'ArrowUp' : 'ArrowDown';
    for (let n = 0; n < Math.abs(steps); n++) {
      el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    }
    drag.x = event.clientX;
    drag.y = event.clientY;
  });

  function endDrag() {
    drag = null;
    container.style.cursor = '';
  }
  container.addEventListener('pointerup', endDrag);
  container.addEventListener('pointercancel', endDrag);

  // --- Double-click to reset (model and on-page controls) ------------------
  function resetFader(slider) {
    if (!slider) return;
    faderLive = true;
    slider.value = 0; // flat
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    syncFadersFromEQ();
  }

  function resetKnob(el) {
    const target = knobDefaults[el?.dataset.knob];
    if (!Number.isFinite(target)) return;
    const value = () => parseFloat(el.getAttribute('aria-valuenow'));
    const up = value() < target;
    const key = up ? 'ArrowUp' : 'ArrowDown';
    for (let n = 0; n < 1000 && (up ? value() < target : value() > target); n++) {
      el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    }
  }

  container.addEventListener('dblclick', (event) => {
    const control = pickControl(event);
    if (!control) return;
    if (control.type === 'fader') {
      resetFader(document.querySelectorAll('.eq__slider')[control.f.index]);
    } else {
      resetKnob(document.querySelector(`[data-knob="${KNOB_SOURCES[control.i]}"]`));
    }
  });

  document.addEventListener('dblclick', (event) => {
    const slider = event.target.closest('.eq__slider');
    if (slider) resetFader(slider);
    const knob = event.target.closest('[data-knob]');
    if (knob) resetKnob(knob);
  });

  // Stops touch screens from scrolling the page while dragging a control.
  container.addEventListener('touchstart', (event) => {
    if (pickControl(event.touches[0])) event.preventDefault();
  }, { passive: false });

  // --- Render loop ---------------------------------------------------------
  function animate() {
    requestAnimationFrame(animate);

    if (modelRoot) {
      if (prefersReducedMotion) {
        // Skip the smoothed chase entirely — snap straight to target
        // (still subtle, since MAX_PARALLAX_RADIANS is small) rather
        // than running a continuous animation loop's worth of motion.
        modelRoot.rotation.x = targetRotationX;
        modelRoot.rotation.y = targetRotationY;
      } else {
        currentRotationX += (targetRotationX - currentRotationX) * PARALLAX_EASE;
        currentRotationY += (targetRotationY - currentRotationY) * PARALLAX_EASE;
        modelRoot.rotation.x = currentRotationX;
        modelRoot.rotation.y = currentRotationY;
      }
    }

    // The spectrum canvas redraws every frame; tell three.js to re-upload it.
    if (screenTexture) screenTexture.needsUpdate = true;

    renderer.render(scene, camera);
  }

  // --- Live wiring: EQ sliders -> faders, DJ filter knobs -> knobs -------------
  // Reads the existing DOM controls, so eq.js / dj-filter.js need no changes.
  function faderOffsetFor(f, dB) {
    const t = (dB + 12) / 24; // slider range is -12..12 dB
    const lo = FADER_CONFIG.min[f.name] ?? FADER_CONFIG.defaultMin;
    const hi = FADER_CONFIG.max[f.name] ?? FADER_CONFIG.defaultMax;
    return lo + t * (hi - lo);
  }

  function syncFadersFromEQ() {
    if (!faderLive) return;
    const sliders = document.querySelectorAll('.eq__slider');
    faders.forEach((f) => {
      const slider = sliders[f.index];
      if (!slider) return;
      f.mesh.position.copy(f.base);
      f.mesh.position[FADER_CONFIG.axis] += faderOffsetFor(f, parseFloat(slider.value));
    });
  }

  function setKnobValue(i, value01) {
    const mesh = knobs[i];
    if (!mesh || !knobBases[i] || Number.isNaN(value01)) return;
    const deg = KNOB_CONFIG.minDeg + value01 * (KNOB_CONFIG.maxDeg - KNOB_CONFIG.minDeg);
    // Spin around the knob's own local axis, on top of its original orientation.
    const angle = (KNOB_CONFIG.flip ? -1 : 1) * THREE.MathUtils.degToRad(deg);
    _spin.setFromAxisAngle(AXIS_VECTORS[KNOB_CONFIG.axis], angle);
    mesh.quaternion.copy(knobBases[i]).multiply(_spin);
  }

  function syncKnobsFromDOM() {
    if (!knobLive) return;
    KNOB_SOURCES.forEach((source, i) => {
      const el = document.querySelector(`[data-knob="${source}"]`);
      if (el) setKnobValue(i, parseFloat(el.getAttribute('aria-valuenow')));
    });
  }

  function setupLiveWiring() {
    // A real EQ interaction always takes over from the debug panel.
    document.addEventListener('eq:changed', () => {
      faderLive = true;
      syncFadersFromEQ();
    });
    syncFadersFromEQ();

    // dj-filter.js updates aria-valuenow on every knob change.
    const observer = new MutationObserver(() => {
      knobLive = true;
      syncKnobsFromDOM();
    });
    KNOB_SOURCES.forEach((source) => {
      const el = document.querySelector(`[data-knob="${source}"]`);
      if (!el) console.warn(`visualizer3d.js: no [data-knob="${source}"] element found in the page.`);
      if (el) knobDefaults[source] = parseFloat(el.getAttribute('aria-valuenow'));
      if (el) observer.observe(el, { attributes: true, attributeFilter: ['aria-valuenow'] });
    });
    syncKnobsFromDOM();
  }

  // --- Fader debug panel -----------------------------------------------------
  // Press D (or load with ?debug) to show. Offsets are added to each
  // fader's original local position along the chosen axis.
  function setupFaderDebug() {
    if (!faders.length) return;
    const state = { axis: 'y', master: 0, offsets: {}, min: {}, max: {} };
    faders.forEach((f) => { state.offsets[f.name] = 0; });

    const gui = new GUI({ title: 'Fader debug' });

    function applyOffsets() {
      faderLive = false;
      FADER_CONFIG.axis = state.axis;
      faders.forEach((f) => {
        f.mesh.position.copy(f.base);
        f.mesh.position[state.axis] += state.offsets[f.name];
      });
    }

    gui.add(state, 'axis', ['x', 'y', 'z']).name('local axis').onChange(applyOffsets);
    gui.add(state, 'master', -1, 1, 0.0005).name('ALL faders').onChange((v) => {
      faders.forEach((f) => { state.offsets[f.name] = v; });
      applyOffsets();
      gui.controllersRecursive().forEach((c) => c.updateDisplay());
    });

    const per = gui.addFolder('Individual');
    faders.forEach((f) => {
      per.add(state.offsets, f.name, -1, 1, 0.0005).onChange(applyOffsets);
    });

    gui.add({
      markMin: () => { Object.assign(state.min, state.offsets); Object.assign(FADER_CONFIG.min, state.offsets); },
    }, 'markMin').name('Mark current as MIN');
    gui.add({
      markMax: () => { Object.assign(state.max, state.offsets); Object.assign(FADER_CONFIG.max, state.offsets); },
    }, 'markMax').name('Mark current as MAX');
    gui.add({
      copy: () => navigator.clipboard.writeText(
        JSON.stringify({ axis: state.axis, min: state.min, max: state.max, knob: KNOB_CONFIG }, null, 2)
      ),
    }, 'copy').name('Copy min/max JSON');
    // Knob tuning: axis/flip/range, plus test sliders (0..1) to preview.
    const knobFolder = gui.addFolder('Knobs');
    knobFolder.add(KNOB_CONFIG, 'axis', ['x', 'y', 'z']).name('rotation axis').onChange(() => {
      knobTest.forEach((v, i) => setKnobValue(i, v));
    });
    knobFolder.add(KNOB_CONFIG, 'flip').name('flip direction');
    knobFolder.add(KNOB_CONFIG, 'minDeg', -360, 360, 1).name('min angle');
    knobFolder.add(KNOB_CONFIG, 'maxDeg', -360, 360, 1).name('max angle');
    const knobTest = [0.5, 0.5, 0.5];
    KNOB_SOURCES.forEach((source, i) => {
      knobFolder.add(knobTest, i, 0, 1, 0.01).name(`test Knob_${i + 1} (${source})`).onChange((v) => {
        knobLive = false;
        setKnobValue(i, v);
      });
    });

    gui.add({
      live: () => {
        faderLive = true;
        knobLive = true;
        syncFadersFromEQ();
        syncKnobsFromDOM();
      },
    }, 'live').name('Resume live EQ + knobs');

    gui.add({
      reset: () => {
        faders.forEach((f) => { state.offsets[f.name] = 0; });
        state.master = 0;
        applyOffsets();
        gui.controllersRecursive().forEach((c) => c.updateDisplay());
      },
    }, 'reset').name('Reset');

    if (!new URLSearchParams(location.search).has('debug')) gui.hide();
    document.addEventListener('keydown', (event) => {
      if (event.key.toLowerCase() !== 'd' || event.target.closest('input, textarea')) return;
      gui._hidden ? gui.show() : gui.hide();
    });
  }

  window.addEventListener('resize', resize);
  applyEnvIntensity();
  resize();
  animate();
}

document.addEventListener('DOMContentLoaded', initVisualizer3D);
