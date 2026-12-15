/* ==========================================================================
   AUDIO.JS
   Everything that shapes the sound, in one file:
     1. EQ            10-band equalizer (+ its slider UI)         initEQ()
     2. DJ FILTER     single-frequency auto-filter (3 knobs)      initFilter()
                      + the analytic model the filter visualizer draws
                                                    getFilterState(), filterMagnitude()
     3. PANNER/VOLUME gain + stereo pan                           initPannerVolume()
   app.js wires them into the shared audio graph; visuals.js imports the
   filter model so the drawn curve always matches the audio.
   ========================================================================== */


/* ############################################################################
   PART 1 OF 3 — EQ
   ############################################################################ */

/* ==========================================================================
   EQ.JS
   Builds the 10-band BiquadFilterNode chain and generates the band UI
   (sliders + freq labels) into .eq__bands, matching the markup contract
   documented at the top of css/eq.css.

   The ten bands are generated here from FREQUENCIES rather than
   hand-written ten times in index.html — one source of truth for the
   band list, and adding/removing a band later is a one-line change.

   No dedicated in-panel on/off control — activation now follows
   #panel-eq's own open/closed state, driven by the panel-toggle button
   in the player features row (panels.js owns opening/closing the
   panel itself; this module just listens to the same button to also
   flip the audio bypass). Fires 'eqactivated' / 'eqdeactivated' on
   `document` when that happens — visualizer3d.js listens for these to
   reveal/hide a piece of the 3D model (see project-plan.md Section 3.4).
   ========================================================================== */

const FREQUENCIES = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const FREQUENCY_LABELS = ['31', '62', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];

/**
 * @param {AudioContext} audioContext
 * @returns {{ inputNode: AudioNode, outputNode: AudioNode, filters: BiquadFilterNode[], bandsElement: HTMLElement }}
 */
export function initEQ(audioContext) {
  const eqEl = document.querySelector('.eq');
  const bandsEl = eqEl.querySelector('.eq__bands');
  const resetBtn = eqEl.querySelector('[data-action="eq-reset"]');
  const resetColumn = bandsEl.querySelector('.eq__band--reset');
  // No in-panel on/off button anymore — the EQ is "on" whenever its
  // floating panel is open, so we hook the same toggle button
  // panels.js already wires up for showing/hiding #panel-eq, rather
  // than carrying a second control that does something similar.
  const panelEl = document.getElementById('panel-eq');
  const panelToggleBtn = document.querySelector('[data-panel-toggle="eq"]');

  // --- Build the filter chain -------------------------------------------
  const filters = FREQUENCIES.map((freq) => {
    const filter = audioContext.createBiquadFilter();
    filter.type = 'peaking';
    filter.frequency.value = freq;
    filter.Q.value = 1.0;
    filter.gain.value = 0;
    return filter;
  });

  for (let i = 0; i < filters.length - 1; i++) {
    filters[i].connect(filters[i + 1]);
  }

  // --- Build the band UI ---------------------------------------------
  const sliders = [];

  FREQUENCIES.forEach((freq, i) => {
    const band = document.createElement('div');
    band.className = 'eq__band';

    const sliderWrap = document.createElement('div');
    sliderWrap.className = 'eq__slider-wrap';

    const slider = document.createElement('input');
    slider.type = 'range';
    slider.className = 'eq__slider';
    slider.id = `band-${freq}`;
    slider.min = '-12';
    slider.max = '12';
    slider.step = '0.5';
    slider.value = '0';
    slider.style.setProperty('--fill', '50%'); // 0dB sits at the midpoint of -12..12
    slider.setAttribute('aria-orientation', 'vertical');
    slider.setAttribute('aria-label', `${FREQUENCY_LABELS[i]} Hz gain`);
    slider.dataset.freq = String(freq);

    const freqLabel = document.createElement('span');
    freqLabel.className = 'eq__freq-label';
    freqLabel.textContent = FREQUENCY_LABELS[i];

    function applyValue(value) {
      const clamped = Math.min(12, Math.max(-12, value));
      if (parseFloat(slider.value) === clamped) return;
      slider.value = String(clamped);
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    }

    slider.addEventListener('input', () => {
      const value = parseFloat(slider.value);
      filters[i].gain.value = value;
      // Same fill technique as the volume slider (player.css /
      // panner-volume.js) — percentage of this slider's own min..max
      // range, since the rotate transform doesn't change how the
      // underlying horizontal input reports its value.
      const percent = ((value - (-12)) / (12 - -12)) * 100;
      slider.style.setProperty('--fill', `${percent}%`);
      bandsEl.dispatchEvent(new CustomEvent('eq:changed', { bubbles: true }));
    });

    // Pointer interaction lives on the wrap, not the (pointer-events:
    // none) slider itself — see the comment in eq.css. Value is derived
    // directly from the pointer's vertical position within the wrap, so
    // it can't be misread as belonging to an adjacent band the way the
    // native rotated input's own click handling could be.
    function valueFromPointer(clientY) {
      const rect = sliderWrap.getBoundingClientRect();
      let percent = 1 - (clientY - rect.top) / rect.height; // top = max, bottom = min
      percent = Math.min(1, Math.max(0, percent));
      const raw = -12 + percent * 24;
      return Math.round(raw / 0.5) * 0.5; // snap to the 0.5dB step
    }

    sliderWrap.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      slider.focus();
      sliderWrap.setPointerCapture(e.pointerId);
      sliderWrap.classList.add('is-dragging');
      applyValue(valueFromPointer(e.clientY));
    });

    sliderWrap.addEventListener('pointermove', (e) => {
      if (!sliderWrap.hasPointerCapture(e.pointerId)) return;
      applyValue(valueFromPointer(e.clientY));
    });

    function endDrag(e) {
      if (sliderWrap.hasPointerCapture(e.pointerId)) {
        sliderWrap.releasePointerCapture(e.pointerId);
      }
      sliderWrap.classList.remove('is-dragging');
    }

    sliderWrap.addEventListener('pointerup', endDrag);
    sliderWrap.addEventListener('pointercancel', endDrag);

    // Double-click resets just this band to 0dB (flat) — separate from
    // the panel-wide "reset to flat" button below, which resets every
    // band at once.
    sliderWrap.addEventListener('dblclick', (e) => {
      e.preventDefault();
      applyValue(0);
    });

    sliderWrap.appendChild(slider);
    band.append(sliderWrap, freqLabel);
    bandsEl.insertBefore(band, resetColumn);

    sliders.push(slider);
  });

  // --- Activate / deactivate ------------------------------------------
  // Deactivating doesn't tear down the graph — it just zeroes every
  // filter's gain (flat response) and remembers the prior values so
  // re-activating restores exactly what the visitor had dialed in.
  let isActive = false;
  let savedGains = filters.map(() => 0);

  function setActive(active) {
    isActive = active;

    if (active) {
      filters.forEach((filter, i) => {
        filter.gain.value = savedGains[i];
      });
      document.dispatchEvent(new CustomEvent('eqactivated'));
    } else {
      savedGains = filters.map((filter) => filter.gain.value);
      filters.forEach((filter) => {
        filter.gain.value = 0;
      });
      document.dispatchEvent(new CustomEvent('eqdeactivated'));
    }
    bandsEl.dispatchEvent(new CustomEvent('eq:changed', { bubbles: true }));
  }

  if (panelToggleBtn && panelEl) {
    panelToggleBtn.addEventListener('click', () => {
      // panels.js's own click listener on this same button (attached
      // earlier, before this module runs) has already flipped
      // #panel-eq's open/closed state by the time this fires, so read
      // it directly rather than tracking a separate on/off flag here.
      setActive(panelEl.classList.contains('is-open'));
    });
  }

  resetBtn.addEventListener('click', () => {
    filters.forEach((filter) => {
      filter.gain.value = 0;
    });
    sliders.forEach((slider) => {
      slider.value = '0';
      slider.style.setProperty('--fill', '50%');
    });
    savedGains = filters.map(() => 0);
    bandsEl.dispatchEvent(new CustomEvent('eq:changed', { bubbles: true }));
  });

  return {
    inputNode: filters[0],
    outputNode: filters[filters.length - 1],
    filters,
    bandsElement: bandsEl,
  };
}


/* ############################################################################
   PART 2 OF 3 — DJ FILTER
   ############################################################################ */

/* ==========================================================================
   DJ-FILTER.JS
   Self-contained "DJ style" auto-filter: ONE cutoff frequency that sweeps
   across the spectrum with a single knob, with ONE resonance spike riding
   on it. Wired into the shared audio graph between the EQ and the
   volume/pan stage (see main.js's buildAudioGraph), plus the three-knob UI
   that drives it (#panel-filter in index.html / css/dj-filter.css).

   Same ownership pattern as eq.js / panner-volume.js: this module owns
   both its slice of the audio graph AND the DOM wiring for its own panel —
   main.js just calls initFilter(audioContext) and splices the returned
   inputNode/outputNode into the chain.

   Three knobs:
     A — wet/dry amount (0 - 1, linear). At A=0 the signal passes through
         untouched regardless of F/Q.
     F — the single sweep frequency, DJ-mixer style:
           dead CENTER  the cutoff sits mid-spectrum (~630 Hz). The signal
                        is flat apart from the resonance spike (Q).
           turn RIGHT   the spike travels UP the spectrum and a HIGH-PASS
                        shelf grows in: lows fall away below it.
           turn LEFT    the spike travels DOWN the spectrum and a LOW-PASS
                        shelf grows in: highs fall away above it.
           back to center  the shelf recedes until only the spike is left.
     Q — resonance spike height at the cutoff, 0.1 - 24 dB (logarithmic
         taper). Higher = taller AND narrower spike.

   Signal path (all in one place so the visualizer can mirror it):

     input --- dry (1-A) ------------------------------------------> out
        |                                       +--- wet (A) ---+
        +--- bypass (1-d) ---+                  |               |
        |                    +--> peaking(fc) -+               |
        +--- LP/HP(fc) * d --+                                   |
                                                                 +--> out

   d is the "shelf depth" (0 at center -> 1 once the knob is SHELF_ZONE
   away from center), so the cut fades in/out smoothly instead of
   switching. The LP/HP biquad only changes type at dead center, where
   d = 0 and the cutoff is continuous, so the swap is inaudible.

   MODEL EXPORTS: getFilterState() / filterMagnitude() describe exactly
   this graph analytically. js/filter-visualizer.js imports them, so the
   drawn curve always follows whatever is set here.
   ========================================================================== */

const FREQ_MIN = 20;
const FREQ_MAX = 20000;
const Q_MIN = 0.1;   // dB of resonance spike
const Q_MAX = 24;

// The one sweep: where the cutoff sits at center, and how far it travels.
export const F_MID = Math.sqrt(FREQ_MIN * FREQ_MAX); // ~632 Hz, middle of the log axis
export const LP_LOW = 80;     // full left  -> low-pass cutoff at 80 Hz
export const HP_HIGH = 8000;  // full right -> high-pass cutoff at 8 kHz

// Knob travel (each side of center, 0..1) over which the cut grows from
// nothing to full depth. Smaller = the shelf kicks in faster.
export const SHELF_ZONE = 0.5;

// The shelf itself is a clean 12 dB/oct slope (Butterworth, linear Q 0.707);
// all resonance comes from the Q knob's spike. Web Audio reads a
// lowpass/highpass Q in dB.
const BODY_Q_LINEAR = Math.SQRT1_2;
const BODY_Q_DB = 20 * Math.log10(BODY_Q_LINEAR);

// Knob sweep: 8 o'clock to 4 o'clock, clockwise, passing through 12 —
// in "degrees clockwise from 12 o'clock" terms, -120deg to +120deg.
const ANGLE_MIN = -120;
const ANGLE_MAX = 120;

// Drag distance (px) for a full sweep from one end of a knob to the
// other — smaller = more sensitive.
const DRAG_RANGE_PX = 160;

// Smoothing applied to every knob -> AudioParam write, so turning a
// knob fast doesn't click/zipper.
const RAMP_SECONDS = 0.01;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

// Logarithmic taper: 0..1 -> min..max, exponential spacing — used for
// both F and Q so the knob feels even across its full range instead of
// bunching most of the audible change into the first few degrees.
function logTaper(value01, min, max) {
  return min * Math.pow(max / min, value01);
}

function inverseLogTaper(actual, min, max) {
  return Math.log(actual / min) / Math.log(max / min);
}

function smoothstep(x, lo, hi) {
  const t = clamp((x - lo) / (hi - lo), 0, 1);
  return t * t * (3 - 2 * t);
}

function formatHz(hz) {
  return hz >= 1000
    ? `${(hz / 1000).toFixed(hz >= 10000 ? 0 : 1)} kHz`
    : `${Math.round(hz)} Hz`;
}

/**
 * Turns the three knobs' 0..1 values into everything the audio graph
 * (and the visualizer) needs:
 *   type   'lp' | 'hp'  which side of center the Freq knob is on
 *   fc     the single cutoff / spike frequency in Hz
 *   depth  0..1 shelf depth (0 at center)
 *   qDb    spike height in dB
 *   peakQ  peaking-filter Q that gives the spike its width
 */
export function getFilterState(amount01, freq01, q01) {
  const centered = freq01 * 2 - 1; // -1 (full left) .. 0 (center) .. 1 (full right)
  const type = centered <= 0 ? 'lp' : 'hp';
  const fc = centered <= 0
    ? F_MID * Math.pow(LP_LOW / F_MID, -centered)
    : F_MID * Math.pow(HP_HIGH / F_MID, centered);
  const depth = smoothstep(Math.abs(centered), 0, SHELF_ZONE);

  const qDb = logTaper(q01, Q_MIN, Q_MAX);
  const qLinear = Math.pow(10, qDb / 20);
  // Higher Q -> narrower spike. Width in octaves, converted to the
  // peaking filter's Q (RBJ: Q = 1 / (2 sinh(ln2/2 * BW))).
  const bandwidthOct = 1.18 / Math.sqrt(qLinear);
  const peakQ = 1 / (2 * Math.sinh((Math.LN2 / 2) * bandwidthOct));

  return { amount: clamp(amount01, 0, 1), centered, type, fc, depth, qDb, peakQ };
}

/**
 * Linear magnitude of the whole effect at frequency f, for a state from
 * getFilterState(). Mirrors the graph below: dry/wet mix of
 * [bypass/filter crossfade -> resonance spike]. (Phase interaction between
 * the parallel paths is ignored, so it is a close approximation, not exact.)
 */
export function filterMagnitude(f, s) {
  const o = f / s.fc;
  const base = 1 / Math.sqrt(Math.pow(1 - o * o, 2) + Math.pow(o / BODY_Q_LINEAR, 2));
  const body = s.type === 'hp' ? base * o * o : base;
  const shelf = (1 - s.depth) + s.depth * body;

  const A = Math.pow(10, s.qDb / 40);
  const num = Math.pow(1 - o * o, 2) + Math.pow((o * A) / s.peakQ, 2);
  const den = Math.pow(1 - o * o, 2) + Math.pow(o / (A * s.peakQ), 2);
  const spike = Math.sqrt(num / den); // = 10^(qDb/20) exactly at fc

  return (1 - s.amount) + s.amount * shelf * spike;
}

function formatFilterState(s) {
  if (Math.abs(s.centered) < 0.02) return `Center ${formatHz(s.fc)}`;
  return `${s.type === 'lp' ? 'LP' : 'HP'} ${formatHz(s.fc)}`;
}

/**
 * Wires a single knob element: pointer drag (vertical, up = increase)
 * plus keyboard arrows/Home/End for accessibility. Calls onChange(v)
 * with a 0..1 value on every change and keeps the rotation + ARIA
 * value in sync via the shared --knob-angle custom property (read by
 * css/dj-filter.css's .dj-filter__knob-dial).
 */
function wireKnob(knobEl, initialValue01, onChange) {
  const defaultValue01 = clamp(initialValue01, 0, 1);
  let value01 = defaultValue01;

  function render() {
    const angle = ANGLE_MIN + value01 * (ANGLE_MAX - ANGLE_MIN);
    knobEl.style.setProperty('--knob-angle', `${angle}deg`);
    knobEl.setAttribute('aria-valuenow', value01.toFixed(3));
  }

  function setValue(next) {
    value01 = clamp(next, 0, 1);
    render();
    onChange(value01);
  }

  knobEl.addEventListener('pointerdown', (e) => {
    knobEl.setPointerCapture(e.pointerId);
    const startY = e.clientY;
    const startValue = value01;

    function onMove(moveEvent) {
      const deltaY = startY - moveEvent.clientY; // dragging up increases value
      setValue(startValue + deltaY / DRAG_RANGE_PX);
    }
    function onUp() {
      knobEl.removeEventListener('pointermove', onMove);
      knobEl.removeEventListener('pointerup', onUp);
      knobEl.removeEventListener('pointercancel', onUp);
    }

    knobEl.addEventListener('pointermove', onMove);
    knobEl.addEventListener('pointerup', onUp);
    knobEl.addEventListener('pointercancel', onUp);
  });

  knobEl.addEventListener('keydown', (e) => {
    const STEP = 0.02;
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
      setValue(value01 + STEP);
      e.preventDefault();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
      setValue(value01 - STEP);
      e.preventDefault();
    } else if (e.key === 'Home') {
      setValue(0);
      e.preventDefault();
    } else if (e.key === 'End') {
      setValue(1);
      e.preventDefault();
    }
  });

  // Double-click resets the knob to whatever value it started at —
  // center/flat for Frequency, the initial Q, 0 (fully dry) for Amount.
  knobEl.addEventListener('dblclick', (e) => {
    e.preventDefault();
    setValue(defaultValue01);
  });

  render();
}

/**
 * Builds the filter's slice of the audio graph and wires up its
 * panel's three knobs (if #panel-filter's markup is present — same
 * defensive pattern as main.js's setTextIfPresent, so this module
 * still works if the panel markup ever changes). Returns
 * { inputNode, outputNode } for main.js to splice into the shared
 * chain, same shape as initEQ()/initPannerVolume().
 */
export function initFilter(audioContext) {
  const inputNode = audioContext.createGain();
  const outputNode = audioContext.createGain();

  // The one sweeping cutoff: a lowpass or highpass biquad (type swaps at dead center).
  const filterNode = audioContext.createBiquadFilter();
  filterNode.type = 'lowpass';
  filterNode.Q.value = BODY_Q_DB;

  // The one resonance spike, sitting on the same cutoff.
  const peakNode = audioContext.createBiquadFilter();
  peakNode.type = 'peaking';

  const shelfBypass = audioContext.createGain(); // (1 - depth): signal untouched
  const shelfFiltered = audioContext.createGain(); // depth: signal through the LP/HP
  const dryGain = audioContext.createGain();
  const wetGain = audioContext.createGain();

  inputNode.connect(dryGain);
  dryGain.connect(outputNode);

  inputNode.connect(shelfBypass);
  shelfBypass.connect(peakNode);
  inputNode.connect(filterNode);
  filterNode.connect(shelfFiltered);
  shelfFiltered.connect(peakNode);

  peakNode.connect(wetGain);
  wetGain.connect(outputNode);

  const values = { amount: 0, freq: 0.5, q: inverseLogTaper(0.5, Q_MIN, Q_MAX) };

  // Pushes the current knob values into the graph.
  function apply() {
    const s = getFilterState(values.amount, values.freq, values.q);
    const now = audioContext.currentTime;

    const nextType = s.type === 'hp' ? 'highpass' : 'lowpass';
    if (filterNode.type !== nextType) filterNode.type = nextType; // only ever at center, where depth = 0

    filterNode.frequency.setTargetAtTime(s.fc, now, RAMP_SECONDS);
    peakNode.frequency.setTargetAtTime(s.fc, now, RAMP_SECONDS);
    peakNode.gain.setTargetAtTime(s.qDb, now, RAMP_SECONDS);
    peakNode.Q.setTargetAtTime(s.peakQ, now, RAMP_SECONDS);

    shelfFiltered.gain.setTargetAtTime(s.depth, now, RAMP_SECONDS);
    shelfBypass.gain.setTargetAtTime(1 - s.depth, now, RAMP_SECONDS);

    wetGain.gain.setTargetAtTime(s.amount, now, RAMP_SECONDS);
    dryGain.gain.setTargetAtTime(1 - s.amount, now, RAMP_SECONDS);

    return s;
  }

  // Start state: fully dry (A = 0), cutoff mid-spectrum.
  const initial = apply();
  filterNode.frequency.value = initial.fc;
  peakNode.frequency.value = initial.fc;
  peakNode.gain.value = initial.qDb;
  peakNode.Q.value = initial.peakQ;
  shelfFiltered.gain.value = initial.depth;
  shelfBypass.gain.value = 1 - initial.depth;
  wetGain.gain.value = 0;
  dryGain.gain.value = 1;

  const panel = document.getElementById('panel-filter');
  if (panel) {
    const freqKnob = panel.querySelector('[data-knob="freq"]');
    const qKnob = panel.querySelector('[data-knob="q"]');
    const amountKnob = panel.querySelector('[data-knob="amount"]');

    if (freqKnob) {
      freqKnob.setAttribute('aria-valuetext', formatFilterState(initial));
      wireKnob(freqKnob, 0.5, (v) => {
        values.freq = v;
        freqKnob.setAttribute('aria-valuetext', formatFilterState(apply()));
      });
    }

    if (qKnob) {
      wireKnob(qKnob, values.q, (v) => {
        values.q = v;
        apply();
        qKnob.setAttribute('aria-valuetext', `${logTaper(v, Q_MIN, Q_MAX).toFixed(1)} dB`);
      });
    }

    if (amountKnob) {
      wireKnob(amountKnob, 0, (v) => {
        values.amount = v;
        apply();
        amountKnob.setAttribute('aria-valuetext', `${Math.round(v * 100)}%`);
      });
    }
  }

  return { inputNode, outputNode };
}


/* ############################################################################
   PART 3 OF 3 — PANNER + VOLUME
   ############################################################################ */

/* ==========================================================================
   PANNER-VOLUME.JS
   Builds the GainNode + StereoPannerNode and wires the volume/pan
   sliders to them. Matches the .player__levels markup in css/player.css.

   Fires 'volumechange' on `document` on every volume change — this is
   the one event visualizer3d.js listens to for the volume-linked knob
   rotation (see project-plan.md Section 3.4). Pan has no listeners
   outside this module, so it doesn't need an event.
   ========================================================================== */

/**
 * @param {AudioContext} audioContext
 * @returns {{ inputNode: AudioNode, outputNode: AudioNode, gainNode: GainNode, pannerNode: StereoPannerNode }}
 */
export function initPannerVolume(audioContext) {
  const gainNode = audioContext.createGain();
  const pannerNode = audioContext.createStereoPanner();
  gainNode.connect(pannerNode);

  const volumeSlider = document.querySelector('.player__range--volume');
  const panSlider = document.querySelector('.player__range--pan');

  function setVolume(value) {
    // value is 0..1
    gainNode.gain.value = value;
    // Drives the live teal fill on the slider track (see player.css,
    // .player__range--volume's linear-gradient uses this custom prop).
    volumeSlider.style.setProperty('--fill', `${value * 100}%`);
  }

  function setPan(value) {
    // value is -1 (full left) .. 1 (full right)
    pannerNode.pan.value = value;
  }

  // Initialize from whatever the sliders' HTML `value` attributes say,
  // so markup and audio state agree on first load.
  setVolume(parseFloat(volumeSlider.value) / 100);
  setPan(parseFloat(panSlider.value));

  volumeSlider.addEventListener('input', () => {
    const value = parseFloat(volumeSlider.value) / 100;
    setVolume(value);
    document.dispatchEvent(new CustomEvent('volumechange', { detail: { value } }));
  });

  panSlider.addEventListener('input', () => {
    setPan(parseFloat(panSlider.value));
  });

  return {
    inputNode: gainNode,
    outputNode: pannerNode,
    gainNode,
    pannerNode,
  };
}
