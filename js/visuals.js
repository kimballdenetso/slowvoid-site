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

// Screen layout (all values in "grid units"; the canvas is drawn at
// scale x these). Top to bottom on the 3D screen:
//   - album art (square, top right) + text block (top left)
//   - filter curve  (half the spectrum's height, same width)
//   - spectrum      (half its old height, anchored to the bottom)
const SCREEN_LOOK = {
  scale: 8,            // pixel multiplier on the backing canvas (lower = lighter on the GPU)
  aspect: 1.624,       // width/height of the screen mesh
  margin: 14,          // padding around everything, in grid units
  background: '#000',  // opaque, otherwise the screen renders black
  setCssSize: false,
  anchor: 'bottom',    // 'center' | 'bottom'
  blockH: BLOCK_H / 2, // spectrum block height: half of the page meter's...
  rowGap: GAP / 2,     // ...and half the row gap, so the whole grid is half as tall
  info: true,          // draw track number / title / album / artwork
  filterGap: 4,        // space between spectrum, filter curve and art
  textSize: 12 * 0.6,  // 60% of the old 12-unit title
  artRes: 24,          // artwork is shrunk to artRes x artRes, then scaled up unsmoothed
  crt: true,           // scanlines + vignette over everything on the screen
  crtPitch: 1,         // distance between scanlines, in grid units (smaller = finer lines)
  crtDark: 0.35,       // scanline darkness, 0..1
  crtVignette: 0.45,   // edge darkening, 0..1 (0 = off)
};

/* --------------------------------------------------------------------------
   Current track, as announced by app.js's 'trackchange' event
   (detail.track = the TRACKS entry, detail.index, detail.total).
   -------------------------------------------------------------------------- */
let currentTrack = null;
let currentIndex = 0;
let trackTotal = 0;
document.addEventListener('trackchange', (event) => {
  const d = event.detail || {};
  currentTrack = d.track || null;
  currentIndex = d.index || 0;
  trackTotal = d.total || 0;
});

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
 * original on-page look): scale, aspect, margin, background, setCssSize,
 * anchor, blockH, rowGap, info, filterGap, textSize, artRes — see
 * SCREEN_LOOK above for what each does.
 */
function startSpectrum(canvas, analyserNode, options = {}) {
  try {
    const cols = FREQUENCIES.length;
    const {
      scale = 1, aspect = null, margin = 0, background = null, setCssSize = true,
      anchor = 'center', blockH = BLOCK_H, rowGap = GAP, info = false,
      filterGap = 4, textSize = 7.2, artRes = 24,
      crt = false, crtPitch = 1, crtDark = 0.35, crtVignette = 0.45,
    } = options;

    const width = cols * BLOCK_W + (cols - 1) * GAP;
    const height = ROWS * blockH + (ROWS - 1) * rowGap;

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
    if (setCssSize) {
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }

    const ctx = canvas.getContext('2d');

    // --- Screen layout (only used when info is on) ------------------------
    const filterH = height / 2;                          // half the spectrum's height
    const filterTop = offY - filterGap - filterH;        // sits right above the spectrum
    const artSize = Math.max(0, filterTop - filterGap - margin); // square left over up top
    const artX = offX + width - artSize;                 // right-aligned with the grid
    const artY = margin;
    const textMaxW = artX - filterGap - offX;
    const fontPx = textSize;
    const font = `700 ${fontPx}px "Ubuntu Mono", "Courier New", monospace`;

    // Text is truncated with an ellipsis to fit beside the artwork.
    function fit(text) {
      ctx.font = font;
      if (ctx.measureText(text).width <= textMaxW) return text;
      let t = text;
      while (t.length > 1 && ctx.measureText(`${t}…`).width > textMaxW) t = t.slice(0, -1);
      return `${t.trimEnd()}…`;
    }

    // --- Low-res artwork ---------------------------------------------------
    // The image is shrunk once into a tiny canvas; drawing that tiny canvas
    // back up with smoothing off gives the chunky pixelated look.
    const artSmall = document.createElement('canvas');
    artSmall.width = artRes;
    artSmall.height = artRes;
    const artCtx = artSmall.getContext('2d');
    let artSrc = null;
    let artReady = false;

    function loadArt(src) {
      artSrc = src;
      artReady = false;
      if (!src) return;
      const img = new Image();
      img.onload = () => {
        if (artSrc !== src) return; // track changed while loading
        const side = Math.min(img.naturalWidth, img.naturalHeight); // centre-crop to a square
        const sx = (img.naturalWidth - side) / 2;
        const sy = (img.naturalHeight - side) / 2;
        artCtx.imageSmoothingEnabled = true;
        artCtx.clearRect(0, 0, artRes, artRes);
        artCtx.drawImage(img, sx, sy, side, side, 0, 0, artRes, artRes);
        artReady = true;
      };
      img.onerror = () => console.warn(`spectrum: artwork not found: ${src}`);
      img.src = src;
    }

    const freqData = new Uint8Array(analyserNode.frequencyBinCount);

    // Map each target frequency to the nearest FFT bin once up front —
    // the bin width is fixed for the lifetime of this AnalyserNode.
    const binHz = analyserNode.context.sampleRate / analyserNode.fftSize;
    const binForBand = FREQUENCIES.map((freq) =>
      Math.min(analyserNode.frequencyBinCount - 1, Math.round(freq / binHz))
    );

    // getByteFrequencyData's bytes are a linear remap of this dB window.
    const minDb = analyserNode.minDecibels;
    const maxDb = analyserNode.maxDecibels;
    const dbRange = maxDb - minDb;
    const bandMaxDb = FREQUENCIES.map((_, i) => maxDb - i * PER_OCTAVE_CEILING_DROP_DB);
    const bandRange = bandMaxDb.map((bandMax) => bandMax - minDb);

    // Colors come from the CSS custom properties so a re-theme in
    // base.css is picked up automatically.
    const rootStyles = getComputedStyle(document.documentElement);
    const colorLevel = rootStyles.getPropertyValue('--color-teal-dark').trim();
    const colorPeak = rootStyles.getPropertyValue('--color-teal').trim();
    const peakRow = new Array(cols).fill(0);   // 0..ROWS, row index of this column's held peak
    const peakSince = new Array(cols).fill(0); // timestamp the current peak was last raised/stepped

    function rowY(rowIndex) {
      // row 0 is the bottom-most block
      return height - (rowIndex + 1) * blockH - rowIndex * rowGap;
    }

    function drawInfo() {
      const t = currentTrack;
      if (!t) return;
      if (t.art !== artSrc) loadArt(t.art);

      // Text block, top left, 3 lines: number / title / album.
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      ctx.font = font;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      const lineH = fontPx * 1.3;
      const y0 = margin + fontPx * 0.75;
      const num = String(currentIndex + 1).padStart(2, '0');
      const of = trackTotal ? ` / ${String(trackTotal).padStart(2, '0')}` : '';
      ctx.fillStyle = colorPeak;
      ctx.fillText(fit(`${num}${of}`), offX, y0);
      ctx.fillText(fit(String(t.title || '').toUpperCase()), offX, y0 + lineH);
      ctx.globalAlpha = 0.65;
      ctx.fillText(fit(String(t.album || '').toUpperCase()), offX, y0 + lineH * 2);
      ctx.globalAlpha = 1;

      // Artwork: unsmoothed upscale of the tiny canvas. If the image is
      // missing, draw an empty outlined square so the layout still reads.
      if (artSize <= 0) return;
      if (artReady) {
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(artSmall, artX, artY, artSize, artSize);
      } else {
        ctx.strokeStyle = colorLevel;
        ctx.lineWidth = 0.5;
        ctx.strokeRect(artX + 0.25, artY + 0.25, artSize - 0.5, artSize - 0.5);
      }
    }

    // --- CRT overlay -------------------------------------------------------
    // Built once into its own canvas, then stamped over every frame:
    // dark horizontal scanlines plus a soft vignette toward the corners.
    let crtOverlay = null;
    if (crt) {
      crtOverlay = document.createElement('canvas');
      crtOverlay.width = canvas.width;
      crtOverlay.height = canvas.height;
      const o = crtOverlay.getContext('2d');
      const pitchPx = Math.max(2, Math.round(crtPitch * scale));
      const thickPx = Math.max(1, Math.round(pitchPx * 0.45));
      o.fillStyle = `rgba(0,0,0,${crtDark})`;
      for (let y = 0; y < crtOverlay.height; y += pitchPx) {
        o.fillRect(0, y, crtOverlay.width, thickPx);
      }
      if (crtVignette > 0) {
        const cx = crtOverlay.width / 2;
        const cy = crtOverlay.height / 2;
        const g = o.createRadialGradient(cx, cy, Math.min(cx, cy) * 0.6, cx, cy, Math.hypot(cx, cy));
        g.addColorStop(0, 'rgba(0,0,0,0)');
        g.addColorStop(1, `rgba(0,0,0,${crtVignette})`);
        o.fillStyle = g;
        o.fillRect(0, 0, crtOverlay.width, crtOverlay.height);
      }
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

        // Filter curve: always shown on the screen, whether or not the
        // FILTER panel is open.
        if (info) {
          ctx.setTransform(scale, 0, 0, scale, 0, 0);
          drawFilterResponse(ctx, offX, filterTop, width, filterH, {
            grid: 0.4, curve: 0.9, marker: 2.5, dash: [1, 1.5],
          });
        }

        // Everything below draws in grid units; this maps them to pixels.
        ctx.setTransform(scale, 0, 0, scale, offX * scale, offY * scale);

        // Visible "unlit LED" background for every block, drawn first.
        ctx.globalAlpha = 0.45;
        ctx.fillStyle = colorLevel;
        for (let col = 0; col < cols; col++) {
          const x = col * (BLOCK_W + GAP);
          for (let row = 0; row < ROWS; row++) {
            ctx.fillRect(x, rowY(row), BLOCK_W, blockH);
          }
        }
        ctx.globalAlpha = 1;

        for (let col = 0; col < cols; col++) {
          const byteValue = freqData[binForBand[col]]; // 0..255
          const db = minDb + (byteValue / 255) * dbRange;
          const raw = Math.min(1, Math.max(0, (db - minDb) / bandRange[col]));
          const amplitude = responseCurve(raw);
          const level = Math.min(ROWS, Math.round(amplitude * ROWS));

          // Peak-hold: jump up instantly, sit for PEAK_HOLD_MS, then
          // drop one row at a time — never below the live level.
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
            ctx.fillRect(x, rowY(row), BLOCK_W, blockH);
          }

          if (peakRow[col] > 0) {
            ctx.fillStyle = colorPeak;
            ctx.fillRect(x, rowY(peakRow[col] - 1), BLOCK_W, blockH);
          }
        }

        if (info) drawInfo();

        if (crtOverlay) {
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.drawImage(crtOverlay, 0, 0);
        }
      } catch (err) {
        // Surface this instead of silently dying every frame.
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
   drawFilterResponse() is the one curve renderer, used by BOTH the on-page
   #filter-viz canvas (shown while #panel-filter is open) and the 3D screen
   (always shown). It reads the knob values dj-filter writes (aria-valuenow)
   and uses audio.js's model, so audio and visual match.
   ############################################################################ */

const SCALE = 1.5;            // same 1.5x as the spectrum meter (layout.css .eq-meter)
const HEIGHT = 0.5;           // half the spectrum meter's height (width still matches it)
const FALLBACK = { w: 168, h: 90 };
const F_MIN = 20, F_MAX = 20000;
const DB_MIN = -36, DB_MAX = 27;

// Knob positions (0..1, written to aria-valuenow by dj-filter.js) -> filter state.
function readFilterState() {
  const num = (name, fallback) => {
    const el = document.querySelector(`#panel-filter [data-knob="${name}"]`);
    const x = el ? parseFloat(el.getAttribute('aria-valuenow')) : NaN;
    return Number.isFinite(x) ? x : fallback;
  };
  return getFilterState(num('amount', 0), num('freq', 0.5), num('q', 0.3));
}

/**
 * Draws the filter's frequency-response curve into the box (x, y, W, H) of
 * whatever units ctx is currently set up in.
 * look = { grid, curve, marker, dash } — line widths, cutoff-square size
 * and the dash pattern for the grid lines.
 */
function drawFilterResponse(ctx, x0, y0, W, H, look) {
  const styles = getComputedStyle(document.documentElement);
  const teal = styles.getPropertyValue('--color-teal').trim() || '#73CBC5';
  const dark = styles.getPropertyValue('--color-teal-dark').trim() || '#2C434D';
  const p = readFilterState();

  const xOf = (f) => (Math.log(f / F_MIN) / Math.log(F_MAX / F_MIN)) * W;
  const yOf = (db) => {
    const c = Math.max(DB_MIN, Math.min(DB_MAX, db));
    return H - ((c - DB_MIN) / (DB_MAX - DB_MIN)) * H;
  };

  ctx.save();
  ctx.translate(x0, y0);

  // Grid: decade lines (100, 1k, 10k) + 0 dB line
  ctx.lineWidth = look.grid;
  ctx.strokeStyle = dark;
  ctx.setLineDash(look.dash);
  [100, 1000, 10000].forEach((f) => {
    const gx = xOf(f);
    ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, H); ctx.stroke();
  });
  const gy = yOf(0);
  ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(W, gy); ctx.stroke();
  ctx.setLineDash([]);

  // Response curve (log-spaced frequency, ~one sample per pixel)
  const steps = Math.max(64, Math.round(W));
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const px = (i / steps) * W;
    const f = F_MIN * Math.pow(F_MAX / F_MIN, i / steps);
    const db = 20 * Math.log10(Math.max(filterMagnitude(f, p), 1e-6));
    pts.push([px, yOf(db)]);
  }

  ctx.beginPath();
  pts.forEach(([px, py], i) => (i ? ctx.lineTo(px, py) : ctx.moveTo(px, py)));
  ctx.lineTo(W, H); ctx.lineTo(0, H); ctx.closePath();
  ctx.globalAlpha = 0.18;
  ctx.fillStyle = teal;
  ctx.fill();
  ctx.globalAlpha = 1;

  ctx.beginPath();
  pts.forEach(([px, py], i) => (i ? ctx.lineTo(px, py) : ctx.moveTo(px, py)));
  ctx.lineWidth = look.curve;
  ctx.strokeStyle = teal;
  ctx.lineJoin = 'round';
  ctx.stroke();

  // Cutoff marker (square on the spike)
  if (p.amount > 0.001) {
    const db = 20 * Math.log10(Math.max(filterMagnitude(p.fc, p), 1e-6));
    const m = look.marker;
    ctx.fillStyle = teal;
    ctx.fillRect(xOf(p.fc) - m / 2, yOf(db) - m / 2, m, m);
  }

  ctx.restore();
}

/** Call once from app.js init(); no-ops if the filter panel markup is missing. */
export function initFilterVisualizer() {
  const panel = document.getElementById('panel-filter');
  const wrap = document.getElementById('filter-viz');
  const canvas = wrap ? wrap.querySelector('canvas') : null;
  if (!panel || !wrap || !canvas) return;

  const ctx = canvas.getContext('2d');
  let queued = false;

  // Match the spectrum meter's size so both visualizers are the same size.
  function measure() {
    const ref = document.querySelector('.eq-meter .eq__visualizer-canvas');
    const w = (ref && ref.offsetWidth) || FALLBACK.w;
    const h = (ref && ref.offsetHeight) || FALLBACK.h;
    return { w: Math.round(w * SCALE), h: Math.round(h * SCALE * HEIGHT) };
  }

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
    drawFilterResponse(ctx, 0, 0, W, H, { grid: 1, curve: 2, marker: 6, dash: [2, 3] });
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
