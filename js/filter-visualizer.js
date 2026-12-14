/* ==========================================================================
   FILTER-VISUALIZER.JS
   Draws the DJ filter's frequency response (Digitakt-style curve) into
   #filter-viz, behind the 3D model on the right side. Independent module:
   it never touches dj-filter.js, it only READS the three knobs'
   aria-valuenow attributes and the #panel-filter open/closed class.

   Knob meaning (from index.html):
     amount  0..1    wet/dry mix
     freq   -1..1    left = low-pass, center = off, right = high-pass
     q     0.1..24   resonance
   ========================================================================== */

const SCALE = 1.5;            // same 1.5x as the spectrum meter (layout.css .eq-meter)
const FALLBACK = { w: 168, h: 90 };
const F_MIN = 20, F_MAX = 20000;
const DB_MIN = -36, DB_MAX = 24;

// How the freq knob maps to a cutoff (approximation of the DJ-style sweep)
const LP_LOW = 80;            // freq = -1  -> low-pass closed down to 80 Hz
const HP_HIGH = 8000;         // freq = +1  -> high-pass up to 8 kHz

const panel = document.getElementById('panel-filter');
const wrap = document.getElementById('filter-viz');
const canvas = wrap ? wrap.querySelector('canvas') : null;

if (panel && wrap && canvas) {
  const ctx = canvas.getContext('2d');
  const knob = (name) => panel.querySelector(`[data-knob="${name}"]`);
  let queued = false;

  function readParams() {
    const num = (name, fallback) => {
      const el = knob(name);
      const v = el ? parseFloat(el.getAttribute('aria-valuenow')) : NaN;
      return Number.isFinite(v) ? v : fallback;
    };
    return { amount: num('amount', 0), freq: num('freq', 0), q: num('q', 1) };
  }

  // Match the spectrum meter's size so both visualizers are the same size.
  function measure() {
    const ref = document.querySelector('.eq-meter .eq__visualizer-canvas');
    const w = (ref && ref.offsetWidth) || FALLBACK.w;
    const h = (ref && ref.offsetHeight) || FALLBACK.h;
    return { w: Math.round(w * SCALE), h: Math.round(h * SCALE) };
  }

  // Magnitude of a 2nd-order low/high-pass at frequency f, cutoff fc, resonance q.
  function filterMag(f, fc, q, type) {
    const o = f / fc;
    const base = 1 / Math.sqrt(Math.pow(1 - o * o, 2) + Math.pow(o / q, 2));
    return type === 'hp' ? base * o * o : base;
  }

  function response(f, p) {
    let wet = 1;
    if (p.freq < -0.005) {
      const fc = F_MAX * Math.pow(LP_LOW / F_MAX, -p.freq);
      wet = filterMag(f, fc, p.q, 'lp');
    } else if (p.freq > 0.005) {
      const fc = F_MIN * Math.pow(HP_HIGH / F_MIN, p.freq);
      wet = filterMag(f, fc, p.q, 'hp');
    }
    return (1 - p.amount) + p.amount * wet;   // wet/dry mix
  }

  function cutoffOf(p) {
    if (p.freq < -0.005) return F_MAX * Math.pow(LP_LOW / F_MAX, -p.freq);
    if (p.freq > 0.005) return F_MIN * Math.pow(HP_HIGH / F_MIN, p.freq);
    return null;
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
    const p = readParams();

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

    // Response curve (log-spaced frequency, one sample per pixel)
    const pts = [];
    for (let x = 0; x <= W; x++) {
      const f = F_MIN * Math.pow(F_MAX / F_MIN, x / W);
      const db = 20 * Math.log10(Math.max(response(f, p), 1e-6));
      pts.push([x, yOf(db, H)]);
    }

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

    // Cutoff marker (square, on the curve)
    const fc = cutoffOf(p);
    if (fc && p.amount > 0.001) {
      const x = xOf(fc, W);
      const db = 20 * Math.log10(Math.max(response(fc, p), 1e-6));
      ctx.fillStyle = teal;
      ctx.fillRect(Math.round(x) - 3, Math.round(yOf(db, H)) - 3, 6, 6);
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
