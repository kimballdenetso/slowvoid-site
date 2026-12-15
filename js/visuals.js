/* ==========================================================================
   VISUALS.JS
   The 2D visualizers drawn from the audio, in one file:
     1. SPECTRUM ANALYZER   LED-block meter (page canvas + 3D device screen)
                                         initSpectrumAnalyzer(), screenCanvas
     2. FILTER VISUALIZER   frequency-response curve for the DJ filter,
                            drawn behind the 3D model       initFilterVisualizer()
   The 3D scene itself stays in visualizer3d.js (it pulls Three.js from a
   CDN, so it is kept separate: if that download ever fails, nothing here
   or in the player is affected). visualizer3d.js imports screenCanvas
   from this file.
   ========================================================================== */

import { getFilterState, filterMagnitude } from './audio.js';


/* ############################################################################
   PART 1 OF 2 — SPECTRUM ANALYZER
   ############################################################################ */

/* ==========================================================================
   SPECTRUM-ANALYZER.JS
   Replaces the old EQ-response-curve visualizer with a classic
   late-90s/2000s LED-block spectrum analyzer: one column per band,
   each column an 8-segment bar graph, plus a single brighter "peak"
   segment per column that holds briefly then falls — the standard
   Winamp/hi-fi-rack look.

   Reads live levels straight from the shared AnalyserNode (the same
   node player.js's timing bar and this module both hang off of — see
   main.js's node graph diagram), NOT from the EQ's filter chain, so
   this reflects what's actually playing rather than the EQ's response
   curve. Bands sample the analyser at the same 10 center frequencies
   as the EQ (see FREQUENCIES in js/eq.js — kept as a separate literal
   here since the two modules don't otherwise depend on each other;
   keep them in sync if that list ever changes).
   ========================================================================== */

const FREQUENCIES = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

const ROWS = 8;
const BLOCK_W = 15;
const BLOCK_H = 5;
const GAP = 2;
const PEAK_HOLD_MS = 500;     // how long a peak sits still before it starts falling
const PEAK_FALL_STEP_MS = 60; // how often it drops one more row after that

/**
 * Shapes the raw 0..1 amplitude reading before it's turned into a
 * block count — this is the "response curve." Exponents below 1
 * (e.g. 0.5, a sqrt-like curve) boost quiet signal disproportionately,
 * making the display twitchy even at low levels. Exponents above 1
 * do the opposite: they pin loud signal near the top and let quieter
 * signal fall away much faster, which reads as "sitting high most of
 * the time, with a noticeable drop in quiet passages" — the current
 * setting.
 *
 * Tune EXPONENT directly, or replace the function body entirely with
 * your own curve/lookup table — whatever you return here (clamped
 * 0..1) becomes the bar height.
 */
const RESPONSE_CURVE_EXPONENT = 1.8;
function responseCurve(normalized) {
  return Math.pow(Math.min(1, Math.max(0, normalized)), RESPONSE_CURVE_EXPONENT);
}

/**
 * Per-band ceiling drop. Same underlying goal as an additive boost —
 * make the naturally weaker highs read taller — but implemented
 * differently: instead of adding dB to the signal, each successively
 * higher band (they're spaced ~1 octave apart) gets its OWN,
 * progressively lower ceiling for normalization purposes. A given
 * signal level then maps closer to 1.0 for a high band than it would
 * for a low band, because it's being measured against a smaller
 * window, not because it was artificially amplified. The floor
 * (minDb, set in main.js) stays the same for every band — only the
 * top of each band's window comes down.
 */
const PER_OCTAVE_CEILING_DROP_DB = 4;

/**
 * The 3D device's screen gets its OWN canvas, drawn by a second copy of
 * the same analyzer, so the on-page viz stays exactly as it was. This
 * canvas is never added to the page — visualizer3d.js imports it and uses
 * it as the screen's texture.
 */
export const screenCanvas = document.createElement('canvas');

// Look for the device screen. Any key can be overridden by passing
// { screen: { ... } } as initSpectrumAnalyzer's third argument.
const SCREEN_LOOK = {
  scale: 8,            // pixel multiplier on the backing canvas (lower = lighter on the GPU)
  aspect: 1.624,       // width/height of the screen mesh
  margin: 14,          // padding around the grid and title, in grid units
  background: '#000',  // opaque, otherwise the screen renders black
  setCssSize: false,
  anchor: 'bottom',    // 'center' | 'bottom'
  title: true,         // current track title along the top
  titleSize: 12,
};

/**
 * @param {HTMLCanvasElement} canvas the existing on-page viz canvas
 * @param {AnalyserNode} analyserNode
 * @param {object} [options] options for the on-page canvas (normally
 *   none — it keeps its original look). Pass `screen: {...}` to override
 *   SCREEN_LOOK for the device screen.
 */
export function initSpectrumAnalyzer(canvas, analyserNode, options = {}) {
  if (!canvas || !analyserNode) {
    console.error('initSpectrumAnalyzer: missing canvas or analyserNode', { canvas, analyserNode });
    return;
  }
  const { screen: screenOptions, ...pageOptions } = options;
  startSpectrum(canvas, analyserNode, pageOptions);
  startSpectrum(screenCanvas, analyserNode, { ...SCREEN_LOOK, ...screenOptions });
}

/**
 * Draws one spectrum analyzer into one canvas. Options (defaults are the
 * original on-page look):
 *   scale, aspect, margin, background, setCssSize, anchor, title,
 *   titleSize, titleSelector — see SCREEN_LOOK above for what each does.
 */
function startSpectrum(canvas, analyserNode, options = {}) {
  if (!canvas || !analyserNode) {
    console.error('initSpectrumAnalyzer: missing canvas or analyserNode', { canvas, analyserNode });
    return;
  }

  try {
    const cols = FREQUENCIES.length;
  const width = cols * BLOCK_W + (cols - 1) * GAP;
  const height = ROWS * BLOCK_H + (ROWS - 1) * GAP;

  // Drawn at exact block-grid resolution (no stretching) so every
  // segment stays a crisp, hard-edged rectangle — see the matching
  // css/chrome.css rule, which no longer forces this canvas to 100%.
  const {
    scale = 1, aspect = null, margin = 0, background = null, setCssSize = true,
    anchor = 'center', title: showTitle = false, titleSize = 12,
    titleSelector = '.playlist__track-btn[aria-current="true"] .playlist__track-title',
  } = options;

  // Logical canvas size = grid + margin, grown to the screen's aspect
  // ratio if one was given. The grid is centered inside it.
  let logicalW = width + margin * 2;
  let logicalH = height + margin * 2;
  if (aspect) {
    if (logicalW / logicalH < aspect) logicalW = Math.ceil(logicalH * aspect);
    else logicalH = Math.ceil(logicalW / aspect);
  }
  // Snap the offset to whole device pixels so block edges stay crisp.
  const offX = Math.round(((logicalW - width) / 2) * scale) / scale;
  const offY = anchor === 'bottom'
    ? Math.round((logicalH - margin - height) * scale) / scale
    : Math.round(((logicalH - height) / 2) * scale) / scale;

  canvas.width = Math.round(logicalW * scale);
  canvas.height = Math.round(logicalH * scale);
  // Confirms the new file is the one actually loading (check the console).
  console.info(`spectrum-analyzer: ${setCssSize ? 'page' : 'screen'} canvas ${canvas.width}x${canvas.height}, scale ${scale}, anchor ${anchor}, title ${showTitle}`);
  if (setCssSize) {
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
  }

  const ctx = canvas.getContext('2d');

  // --- Track title (top of the canvas) ----------------------------------
  // Follows the playlist's highlighted row. A MutationObserver catches the
  // aria-current change playlist.js makes on every track change (and the
  // initial list build), so no wiring into player.js is needed.
  const titleFont = `700 ${titleSize}px "Ubuntu Mono", "Courier New", monospace`;
  let titleRaw = '';
  let titleShown = '';
  let titleDirty = true;

  function readTitle() {
    // Before the first 'trackchange', no row is highlighted yet — fall back
    // to the first track (the one loaded by default).
    const el = document.querySelector(titleSelector)
      || document.querySelector('.playlist__track-title');
    const text = el ? el.textContent.trim().toUpperCase() : '';
    if (text !== titleRaw) {
      titleRaw = text;
      titleDirty = true;
    }
  }

  // Truncate with an ellipsis if the title is wider than the padded area.
  function fitTitle() {
    ctx.font = titleFont;
    const maxW = logicalW - margin * 2;
    let text = titleRaw;
    if (ctx.measureText(text).width > maxW) {
      while (text.length > 1 && ctx.measureText(`${text}…`).width > maxW) {
        text = text.slice(0, -1);
      }
      text = `${text.trimEnd()}…`;
    }
    titleShown = text;
    titleDirty = false;
  }

  if (showTitle) {
    readTitle();
    new MutationObserver(readTitle).observe(document.body, {
      subtree: true, childList: true, attributes: true, attributeFilter: ['aria-current'],
    });
    document.addEventListener('trackchange', readTitle, true);
    // Canvas text needs the web font loaded up front; re-fit once it is.
    if (document.fonts) document.fonts.load(titleFont).then(() => { titleDirty = true; });
  }
  const freqData = new Uint8Array(analyserNode.frequencyBinCount);

  // Map each target frequency to the nearest FFT bin once up front —
  // the bin width is fixed for the lifetime of this AnalyserNode.
  const binHz = analyserNode.context.sampleRate / analyserNode.fftSize;
  const binForBand = FREQUENCIES.map((freq) =>
    Math.min(analyserNode.frequencyBinCount - 1, Math.round(freq / binHz))
  );

  // getByteFrequencyData's bytes are a linear remap of this dB
  // window — read it directly off the node so the math below always
  // matches whatever main.js has configured. dbRange (using the
  // node's real, single ceiling) is what's needed to decode a raw
  // byte back into an actual dB value; bandRange (using each band's
  // own, progressively lower ceiling) is what's used afterward to
  // normalize that dB value to 0..1 for display.
  const minDb = analyserNode.minDecibels;
  const maxDb = analyserNode.maxDecibels;
  const dbRange = maxDb - minDb;
  const bandMaxDb = FREQUENCIES.map((_, i) => maxDb - i * PER_OCTAVE_CEILING_DROP_DB);
  const bandRange = bandMaxDb.map((bandMax) => bandMax - minDb);

  // Read the two colors once from the CSS custom properties rather
  // than hardcoding hex here, so a re-theme in base.css is picked up
  // automatically without touching this file.
  const rootStyles = getComputedStyle(document.documentElement);
  const colorLevel = rootStyles.getPropertyValue('--color-teal-dark').trim();
  const colorPeak = rootStyles.getPropertyValue('--color-teal').trim();
  const peakRow = new Array(cols).fill(0);   // 0..ROWS, row index of this column's held peak
  const peakSince = new Array(cols).fill(0); // timestamp the current peak was last raised/stepped

  function rowY(rowIndex) {
    // row 0 is the bottom-most block
    return height - (rowIndex + 1) * BLOCK_H - rowIndex * GAP;
  }

  function draw(now) {
    requestAnimationFrame(draw);
    try {
      analyserNode.getByteFrequencyData(freqData);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (background) {
        ctx.fillStyle = background;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
      // Everything below draws in grid units; this maps them to pixels.
      ctx.setTransform(scale, 0, 0, scale, offX * scale, offY * scale);

      // Visible "unlit LED" background for every block, drawn first —
      // otherwise the whole canvas reads as simply blank whenever the
      // signal is quiet (or before the AudioContext has resumed), which
      // looks indistinguishable from broken. Real hardware meters keep
      // their off segments clearly visible for the same reason — this
      // needs real contrast against the stage photo behind it, not
      // just a faint tint.
      ctx.globalAlpha = 0.45;
      ctx.fillStyle = colorLevel;
      for (let col = 0; col < cols; col++) {
        const x = col * (BLOCK_W + GAP);
        for (let row = 0; row < ROWS; row++) {
          ctx.fillRect(x, rowY(row), BLOCK_W, BLOCK_H);
        }
      }
      ctx.globalAlpha = 1;

      for (let col = 0; col < cols; col++) {
        const byteValue = freqData[binForBand[col]]; // 0..255
        const db = minDb + (byteValue / 255) * dbRange;
        const raw = Math.min(1, Math.max(0, (db - minDb) / bandRange[col]));
        const amplitude = responseCurve(raw);
        const level = Math.min(ROWS, Math.round(amplitude * ROWS));

        // Peak-hold: jump up instantly with the level, then sit for
        // PEAK_HOLD_MS before dropping one row at a time — never below
        // the current live level.
        if (level >= peakRow[col]) {
          peakRow[col] = level;
          peakSince[col] = now;
        } else if (now - peakSince[col] > PEAK_HOLD_MS) {
          peakRow[col] = Math.max(level, peakRow[col] - 1);
          peakSince[col] = now - PEAK_HOLD_MS + PEAK_FALL_STEP_MS;
        }

        const x = col * (BLOCK_W + GAP);

        ctx.fillStyle = colorLevel;
        for (let row = 0; row < level; row++) {
          ctx.fillRect(x, rowY(row), BLOCK_W, BLOCK_H);
        }

        if (peakRow[col] > 0) {
          ctx.fillStyle = colorPeak;
          ctx.fillRect(x, rowY(peakRow[col] - 1), BLOCK_W, BLOCK_H);
        }
      }

      if (showTitle && titleRaw) {
        if (titleDirty) fitTitle();
        // Title is positioned in whole-canvas units, not grid units.
        ctx.setTransform(scale, 0, 0, scale, 0, 0);
        ctx.font = titleFont;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        ctx.fillStyle = colorPeak;
        ctx.fillText(titleShown, margin, margin + titleSize * 0.75);
      }
    } catch (err) {
      // Surface this instead of silently dying every frame — a
      // canvas/audio-graph error here shouldn't be invisible.
      console.error('spectrum-analyzer draw error:', err);
    }
  }

  requestAnimationFrame(draw);
  } catch (err) {
    console.error('initSpectrumAnalyzer setup error:', err);
  }
}


/* ############################################################################
   PART 2 OF 2 — FILTER VISUALIZER
   Draws #filter-viz; shows whenever #panel-filter is open. Reads the knob values
   dj-filter writes (aria-valuenow) and uses its model, so audio and visual match.
   ############################################################################ */

const SCALE = 1.5;            // same 1.5x as the spectrum meter (layout.css .eq-meter)
const HEIGHT = 0.5;           // half the spectrum meter's height (width still matches it)
const FALLBACK = { w: 168, h: 90 };
const F_MIN = 20, F_MAX = 20000;
const DB_MIN = -36, DB_MAX = 27;

/** Call once from app.js init(); no-ops if the filter panel markup is missing. */
export function initFilterVisualizer() {
  const panel = document.getElementById('panel-filter');
  const wrap = document.getElementById('filter-viz');
  const canvas = wrap ? wrap.querySelector('canvas') : null;
  if (!panel || !wrap || !canvas) return;

  const ctx = canvas.getContext('2d');
  const knob = (name) => panel.querySelector(`[data-knob="${name}"]`);
  let queued = false;

  // Knob positions (0..1, written to aria-valuenow by dj-filter.js) -> filter state.
  function readState() {
    const num = (name, fallback) => {
      const el = knob(name);
      const x = el ? parseFloat(el.getAttribute('aria-valuenow')) : NaN;
      return Number.isFinite(x) ? x : fallback;
    };
    return getFilterState(num('amount', 0), num('freq', 0.5), num('q', 0.3));
  }

  // Match the spectrum meter's size so both visualizers are the same size.
  function measure() {
    const ref = document.querySelector('.eq-meter .eq__visualizer-canvas');
    const w = (ref && ref.offsetWidth) || FALLBACK.w;
    const h = (ref && ref.offsetHeight) || FALLBACK.h;
    return { w: Math.round(w * SCALE), h: Math.round(h * SCALE * HEIGHT) };
  }

  const xOf = (f, W) => (Math.log(f / F_MIN) / Math.log(F_MAX / F_MIN)) * W;
  const yOf = (db, H) => {
    const c = Math.max(DB_MIN, Math.min(DB_MAX, db));
    return H - ((c - DB_MIN) / (DB_MAX - DB_MIN)) * H;
  };

  function draw() {
    queued = false;
    const { w: W, h: H } = measure();
    const dpr = window.devicePixelRatio || 1;
    canvas.style.width = W + 'px';
    canvas.style.height = H + 'px';
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const teal = getComputedStyle(document.documentElement)
      .getPropertyValue('--color-teal').trim() || '#73CBC5';
    const dark = getComputedStyle(document.documentElement)
      .getPropertyValue('--color-teal-dark').trim() || '#2C434D';
    const p = readState();

    // Grid: decade lines (100, 1k, 10k) + 0 dB line
    ctx.lineWidth = 1;
    ctx.strokeStyle = dark;
    ctx.setLineDash([2, 3]);
    [100, 1000, 10000].forEach((f) => {
      const x = Math.round(xOf(f, W)) + 0.5;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
    });
    const y0 = Math.round(yOf(0, H)) + 0.5;
    ctx.beginPath(); ctx.moveTo(0, y0); ctx.lineTo(W, y0); ctx.stroke();
    ctx.setLineDash([]);

    // Curves (log-spaced frequency, one sample per pixel)
    const curve = (params) => {
      const out = [];
      for (let x = 0; x <= W; x++) {
        const f = F_MIN * Math.pow(F_MAX / F_MIN, x / W);
        const db = 20 * Math.log10(Math.max(filterMagnitude(f, params), 1e-6));
        out.push([x, yOf(db, H)]);
      }
      return out;
    };

    // Response curve
    const pts = curve(p);

    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.lineTo(W, H); ctx.lineTo(0, H); ctx.closePath();
    ctx.globalAlpha = 0.18;
    ctx.fillStyle = teal;
    ctx.fill();
    ctx.globalAlpha = 1;

    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.lineWidth = 2;
    ctx.strokeStyle = teal;
    ctx.lineJoin = 'round';
    ctx.stroke();

    // Cutoff marker (square on the spike)
    if (p.amount > 0.001) {
      const fc = p.fc;
      const db = 20 * Math.log10(Math.max(filterMagnitude(fc, p), 1e-6));
      ctx.fillStyle = teal;
      ctx.fillRect(Math.round(xOf(fc, W)) - 3, Math.round(yOf(db, H)) - 3, 6, 6);
    }
  }

  function schedule() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(draw);
  }

  function syncOpen() {
    const open = panel.classList.contains('is-open');
    wrap.classList.toggle('is-open', open);
    if (open) schedule();
  }

  // Show/hide with the filter card
  new MutationObserver(syncOpen).observe(panel, { attributes: true, attributeFilter: ['class'] });

  // Redraw when knob values change
  new MutationObserver(schedule).observe(panel, {
    subtree: true, attributes: true, attributeFilter: ['aria-valuenow', 'aria-valuetext'],
  });
  ['pointerdown', 'pointermove', 'pointerup', 'keydown', 'wheel'].forEach((ev) =>
    panel.addEventListener(ev, schedule, { passive: true })
  );
  window.addEventListener('resize', schedule);

  syncOpen();
  schedule();
}
