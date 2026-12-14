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
import { screenCanvas } from './spectrum-analyzer.js';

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

function initVisualizer3D() {
  const container = document.querySelector('.visualizer3d');
  if (!container) return;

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

  container.addEventListener('pointermove', (event) => {
    const rect = container.getBoundingClientRect();
    const offsetX = (event.clientX - rect.left) / rect.width - 0.5; // -0.5..0.5
    const offsetY = (event.clientY - rect.top) / rect.height - 0.5;
    targetRotationY = offsetX * MAX_PARALLAX_RADIANS * 2;
    targetRotationX = offsetY * MAX_PARALLAX_RADIANS * 2;
  });

  container.addEventListener('pointerleave', () => {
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
