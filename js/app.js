/* ==========================================================================
   APP.JS
   The page's entry point — the only <script> (besides visualizer3d.js) that
   index.html loads. Everything that runs the player and the page, in one file:
     1. MAIN       track list, shared AudioContext + node graph, track loading
     2. PLAYER     transport buttons, scrub bar, time readout
     3. PLAYLIST   the track list UI
     4. PANELS     open/close for the floating cards (LIST / EQ / VIZ / FILTER)
     5. SOCIAL     streaming/social link grid
     6. PARALLAX   subtle scroll drift on the side wordmarks
   Sound-shaping code is in audio.js, drawn visuals in visuals.js.

   NOTE: PANELS runs at the top level of this file on purpose — eq.js
   (audio.js) reads #panel-eq's open state from the same toggle button, so
   panels' click listener must be attached first. It is, because it runs
   when this file loads, before init() builds the audio graph.
   ========================================================================== */

import { initEQ, initFilter } from './audio.js';
import { initSpectrumAnalyzer, initFilterVisualizer } from './visuals.js';

/* // Comments are switched off for now, so load them separately: a missing or
// broken comments.js can never stop the player from starting.
// import('./comments.js').catch((err) =>
//   console.error('app.js: comments.js could not load (safe to ignore while comments are off):', err)
// ); tester */


/* ############################################################################
   PART 1 OF 6 — MAIN
   ############################################################################ */

/* ==========================================================================
   MAIN.JS
   App entry point. Owns:
     - the track list (single source of truth for titles/artists/audio src)
     - the shared AudioContext + the master node graph
     - wiring player.js / eq.js / panner-volume.js together
     - loading tracks and dispatching 'trackchange'

   Load order in index.html (all as type="module"):
     <script type="module" src="js/main.js"></script>
   main.js imports the others directly, so it's the only <script> tag needed.

   Shared node graph (see project-plan.md Section 4):
     <audio> → MediaElementAudioSourceNode
             → [10x BiquadFilterNode chain]   (eq.js)
             → [DJ filter: lowpass + wet/dry] (dj-filter.js, F/Q/Amount knobs)
             → GainNode                        (panner-volume.js, volume)
             → StereoPannerNode                (panner-volume.js, pan)
             → AnalyserNode                    (feeds player.js's timing bar AND js/spectrum-analyzer.js's LED bar graph)
             → AudioContext.destination

   Cross-module events (all dispatched on `document`):
     'trackchange'    { detail: { trackId, index } }   — fired here in main.js
     'volumechange'   { detail: { value } }             — fired by panner-volume.js
     'eqactivated'    (no detail)                       — fired by eq.js
     'eqdeactivated'  (no detail)                       — fired by eq.js
   These are the only channel visualizer3d.js and comments.js need to hook
   into the audio/player state — neither of them touches the audio graph.
   ========================================================================== */


/* --------------------------------------------------------------------------
   TRACK LIST
   Add/reorder tracks here. Audio files live in /assets/audio/.
   -------------------------------------------------------------------------- */
const TRACKS = [
  { id: '01', title: 'Phantasm', artist: 'slowvoid', album: '[single]', art: 'assets/images/phantasm.png', src: 'assets/audio/phantasm.mp3' },
  { id: '02', title: 'object that is me', artist: 'slowvoid', album: '[single]', art: 'assets/images/otim.png', src: 'assets/audio/OTIM.mp3' },
  { id: '03', title: 'Roche Limit', artist: 'slowvoid', album: 'Bodies of Celest', art: 'assets/images/celest.png', src: 'assets/audio/Celest_01.mp3' },
  { id: '04', title: 'Decent to SR388', artist: 'slowvoid', album: 'Bodies of Celest', art: 'assets/images/celest.png', src: 'assets/audio/Celest_02.mp3' },
  { id: '05', title: 'The Aphelion Score', artist: 'slowvoid', album: 'Bodies of Celest', art: 'assets/images/celest.png', src: 'assets/audio/Celest_03.mp3' },
  { id: '06', title: 'Threshold Shores', artist: 'Bslowvoid', album: 'Bodies of Celest', art: 'assets/images/celest.png', src: 'assets/audio/Celest_04.mp3' },
  { id: '07', title: 'Solar Gravity', artist: 'slowvoid', album: 'Bodies of Celest', art: 'assets/images/celest.png', src: 'assets/audio/Celest_05.mp3' },
  ];

let audioContext;
let currentTrackIndex = 0;
const audioEl = document.getElementById('track-audio');

/**
 * Builds the AudioContext and the full node graph once, wiring in the
 * EQ chain and the volume/pan chain built by their own modules.
 * Returns the pieces other modules need (the analyser, the eq filters).
 */
function buildAudioGraph() {
  audioContext = new (window.AudioContext || window.webkitAudioContext)();
  const sourceNode = audioContext.createMediaElementSource(audioEl);

  const analyserNode = audioContext.createAnalyser();
  analyserNode.fftSize = 2048;

  // A second, separate tap for the spectrum visualizer, tuned
  // independently from the analyser above (which player.js's timing
  // bar also relies on) — see js/spectrum-analyzer.js for what these
  // settings control. Keeping this as its own node means retuning the
  // visualizer's responsiveness can never affect anything else that
  // reads analyserNode.
  const spectrumAnalyserNode = audioContext.createAnalyser();
  spectrumAnalyserNode.fftSize = 2048;
  spectrumAnalyserNode.smoothingTimeConstant = 0.35; // default is 0.8 — much snappier
  spectrumAnalyserNode.minDecibels = -60;              // was -40 — a bit more headroom below the floor
  spectrumAnalyserNode.maxDecibels = -20;

  const eq = initEQ(audioContext);
  const filter = initFilter(audioContext);

  sourceNode.connect(eq.inputNode);
  eq.outputNode.connect(filter.inputNode);
  filter.outputNode.connect(analyserNode);
  filter.outputNode.connect(spectrumAnalyserNode); // parallel tap
  analyserNode.connect(audioContext.destination);

  return { analyserNode, spectrumAnalyserNode, eq, filter };
}

/**
 * Writes text to an element if it exists, no-ops otherwise — lets
 * loadTrack() keep working even if the current-track display markup
 * changes or is removed (e.g. the track list's own highlighted row
 * being the only "now playing" indicator), instead of throwing and
 * halting init() partway through, which used to also take down the
 * player and comments (both wired up later in the same function).
 */
function setTextIfPresent(selector, text) {
  const el = document.querySelector(selector);
  if (el) el.textContent = text;
}

/**
 * Swaps the <audio> element's source and updates the title/artist text.
 * Does NOT auto-play — browsers require a user gesture to start audio,
 * and the person may be mid-way through arranging things before playing.
 */
function loadTrack(index, { autoplay = false } = {}) {
  const track = TRACKS[index];
  const wasPlaying = !audioEl.paused;

  audioEl.src = track.src;
  setTextIfPresent('.player__title', track.title);
  setTextIfPresent('.player__artist', track.artist);

  document.dispatchEvent(
    new CustomEvent('trackchange', { detail: { trackId: track.id, index, track, total: TRACKS.length } })
  );

  if (autoplay || wasPlaying) {
    audioEl.play().catch(() => {
      /* Autoplay was blocked — the transport UI still reflects paused
         state correctly since player.js listens to the audio element's
         own 'pause' event, so nothing else needs to happen here. */
    });
  }
}

/**
 * Most browsers require a user gesture before an AudioContext can
 * produce sound. We build the graph on load (so nodes exist and can be
 * wired to the UI immediately) but explicitly resume the context on the
 * first interaction anywhere on the page.
 */
function resumeAudioContextOnce() {
  if (audioContext && audioContext.state === 'suspended') {
    audioContext.resume();
  }
  document.removeEventListener('pointerdown', resumeAudioContextOnce);
  document.removeEventListener('keydown', resumeAudioContextOnce);
}

/**
 * Single source of truth for "switch to this track" — used by
 * player.js (prev/next/ended-auto-advance) and playlist.js (clicking a
 * track in the list). Keeping this in one place means both can never
 * fall out of sync with each other or with currentTrackIndex.
 */
function selectTrack(index) {
  currentTrackIndex = index;
  loadTrack(index, { autoplay: true });
}

/**
 * Keyboard shortcuts for the player's four "extras" toggle buttons
 * (LIST/EQ/VIZ/FILTER, .player__features in player.css), one letter
 * each — the first letter of the button's own name. Reuses each
 * button's real .click(), so this fires the exact same panels.js
 * (open/close) and eq.js (activate/deactivate) handlers a mouse click
 * would, rather than duplicating that logic here.
 *
 * Ignored while a modifier key is held (so it doesn't fight browser/
 * OS shortcuts) and while focus is on a form field (so typing "e" in
 * the comment box or the admin login password doesn't fire it).
 */
const PANEL_SHORTCUTS = {
  l: 'tracklist', // LIST
  e: 'eq',        // EQ
  v: 'spectrum',  // VIZ
  f: 'filter',    // FILTER
};

function isTypingTarget(el) {
  return Boolean(el) && (el.matches('input, textarea, select') || el.isContentEditable);
}

function initPanelShortcuts() {
  document.addEventListener('keydown', (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (isTypingTarget(event.target)) return;

    const panelName = PANEL_SHORTCUTS[event.key.toLowerCase()];
    if (!panelName) return;

    const toggleBtn = document.querySelector(`[data-panel-toggle="${panelName}"]`);
    if (toggleBtn) toggleBtn.click();
  });
}

// Space bar plays and pauses, except while typing.
function initSpacebarPlayback() {
  const isSpace = (event) =>
    event.code === 'Space' &&
    !event.target.closest('textarea, select, [contenteditable="true"], input:not([type="range"])');

  document.addEventListener('keydown', (event) => {
    if (!isSpace(event) || event.metaKey || event.ctrlKey || event.altKey) return;
    event.preventDefault();
    if (event.repeat) return;
    const action = audioEl.paused ? 'play' : 'pause';
    document.querySelector(`.player [data-action="${action}"]`)?.click();
  });

  // Stops a focused button from also firing when the key is released.
  document.addEventListener('keyup', (event) => {
    if (isSpace(event)) event.preventDefault();
  });
}

initSpacebarPlayback();

// Runs one startup step; if it throws, the error is logged with the step's
// name and the remaining steps still run, so one failure can't take the
// whole page down.
function step(name, fn) {
  try {
    return fn();
  } catch (err) {
    console.error(`app.js: "${name}" failed:`, err);
    return undefined;
  }
}

function init() {
  const graph = step('audio graph (EQ / filter / volume)', buildAudioGraph);

  // Lets the 3D background follow the music.
  window.slowvoidAudio = () => ({
    analyser: graph && graph.analyserNode,
    bpm: TRACKS[currentTrackIndex].bpm,
    playing: !audioEl.paused,
  });

  step('player', () => initPlayer({
    audioEl,
    analyserNode: graph && graph.analyserNode,
    tracks: TRACKS,
    getCurrentIndex: () => currentTrackIndex,
    setCurrentIndex: selectTrack,
  }));

  step('playlist', () => initPlaylist({
    tracks: TRACKS,
    setCurrentIndex: selectTrack,
  }));

  step('spectrum meter', () => {
    const eqCanvas = document.querySelector('.eq__visualizer-canvas');
    if (eqCanvas && graph) {
      initSpectrumAnalyzer(eqCanvas, graph.spectrumAnalyserNode);
    }
  });

  step('filter visualizer', initFilterVisualizer);

  step('load first track', () => loadTrack(currentTrackIndex));

  step('keyboard shortcuts', initPanelShortcuts);

  document.addEventListener('pointerdown', resumeAudioContextOnce);
  document.addEventListener('keydown', resumeAudioContextOnce);
}

document.addEventListener('DOMContentLoaded', init);


/* ############################################################################
   PART 2 OF 6 — PLAYER
   ############################################################################ */

/* ==========================================================================
   PLAYER.JS
   Transport controls (prev/play/pause/stop/next), the scrubbable progress
   bar, and the total-time readout. Matches the markup contract documented
   at the top of css/player.css.

   Does NOT build any audio nodes itself — it's handed the plain <audio>
   element (for play/pause/seek) by main.js, so it has zero knowledge of
   the EQ or volume/pan chain sitting in between. The progress bar is now
   a plain fill line (no waveform), so this module no longer needs the
   shared AnalyserNode at all — main.js can keep passing it in, it's just
   unused here (eq-visualizer.js is still the one drawing from it).
   ========================================================================== */

/**
 * @param {Object} deps
 * @param {HTMLAudioElement} deps.audioEl
 * @param {Array<{id:string,title:string,artist:string,src:string}>} deps.tracks
 * @param {() => number} deps.getCurrentIndex
 * @param {(index: number) => void} deps.setCurrentIndex
 */
function initPlayer({ audioEl, tracks, getCurrentIndex, setCurrentIndex }) {
  const playerEl = document.querySelector('.player');
  const playBtn = playerEl.querySelector('[data-action="play"]');
  const pauseBtn = playerEl.querySelector('[data-action="pause"]');
  const stopBtn = playerEl.querySelector('[data-action="stop"]');
  const prevBtn = playerEl.querySelector('[data-action="prev"]');
  const nextBtn = playerEl.querySelector('[data-action="next"]');
  const scrubInput = playerEl.querySelector('.player__scrub-input');
  const totalTimeEl = playerEl.querySelector('[data-time="total"]');

  let isScrubbing = false;
  let rafId = null;

  function formatTime(seconds) {
    if (!isFinite(seconds) || seconds < 0) return '0:00';
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60)
      .toString()
      .padStart(2, '0');
    return `${mins}:${secs}`;
  }

  // Sets the CSS custom property player.css reads to paint the fill
  // line (accent teal 0..--progress, dark teal beyond it) — same
  // left-fills-in technique as .player__range--volume's --fill.
  function setProgressFill(percent) {
    scrubInput.style.setProperty('--progress', `${percent}%`);
  }

  function tick() {
    if (!isScrubbing) {
      const progress = audioEl.duration ? (audioEl.currentTime / audioEl.duration) * 100 : 0;
      scrubInput.value = String(progress);
      setProgressFill(progress);
    }
    rafId = requestAnimationFrame(tick);
  }

  function startLoop() {
    if (!rafId) rafId = requestAnimationFrame(tick);
  }

  // Deliberately never fully stop the loop — even paused, we keep
  // ticking so the fill/playhead reflect any programmatic seeks (e.g.
  // a comment-timestamp click) without waiting on an 'input' event.

  function setPlayingState(isPlaying) {
    playBtn.setAttribute('aria-pressed', String(isPlaying));
  }

  playBtn.addEventListener('click', () => {
    audioEl.play().catch(() => {
      /* Blocked by autoplay policy or no src yet — UI stays in sync via
         the audio element's own 'play'/'pause' events, nothing to do. */
    });
  });

  // Pause and Stop are deliberately identical — both just pause
  // playback. Stop keeps its own icon/label as a visual choice, but
  // no longer resets position to 0.
  function pausePlayback() {
    audioEl.pause();
  }

  pauseBtn.addEventListener('click', pausePlayback);
  stopBtn.addEventListener('click', pausePlayback);

  prevBtn.addEventListener('click', () => {
    const index = (getCurrentIndex() - 1 + tracks.length) % tracks.length;
    setCurrentIndex(index);
  });

  nextBtn.addEventListener('click', () => {
    const index = (getCurrentIndex() + 1) % tracks.length;
    setCurrentIndex(index);
  });

  // Scrubbing: pause the live-position updates while the visitor is
  // actively dragging, so the thumb doesn't fight their input.
  scrubInput.addEventListener('pointerdown', () => {
    isScrubbing = true;
  });

  scrubInput.addEventListener('input', () => {
    setProgressFill(parseFloat(scrubInput.value));
  });

  scrubInput.addEventListener('change', () => {
    if (!audioEl.duration) return;
    audioEl.currentTime = (parseFloat(scrubInput.value) / 100) * audioEl.duration;
    isScrubbing = false;
  });

  // Also handle keyboard seeking (arrow keys move the native range
  // input without an intermediate 'pointerdown'), which fires 'input'
  // and 'change' but never 'pointerdown' — isScrubbing simply stays
  // false in that case, which is fine since there's no drag to protect.

  audioEl.addEventListener('play', () => {
    setPlayingState(true);
  });

  audioEl.addEventListener('pause', () => {
    setPlayingState(false);
  });

  audioEl.addEventListener('ended', () => {
    setPlayingState(false);
    nextBtn.click();
  });

  audioEl.addEventListener('loadedmetadata', () => {
    totalTimeEl.textContent = formatTime(audioEl.duration);
  });

  // Comments.js dispatches this when a visitor clicks a timestamp
  // (either a scrub-bar marker or a comment in the list) to seek
  // playback without duplicating seek logic in comments.js itself.
  document.addEventListener('seektotimestamp', (event) => {
    const seconds = event.detail && event.detail.seconds;
    if (typeof seconds !== 'number' || !audioEl.duration) return;
    audioEl.currentTime = Math.max(0, Math.min(seconds, audioEl.duration));
  });

  startLoop();
}


/* ############################################################################
   PART 3 OF 6 — PLAYLIST
   ############################################################################ */

/* ==========================================================================
   PLAYLIST.JS
   Generates the track list from main.js's TRACKS array (one source of
   truth — nothing here is hand-written per track) and lets a visitor
   click any track to jump straight to it, instead of only prev/next.

   Reuses the exact same setCurrentIndex callback main.js already passes
   to player.js, so selecting from the list, hitting "next", and a track
   ending and auto-advancing all go through one code path and can never
   fall out of sync with each other.

   Listens for 'trackchange' (dispatched by main.js) to move the
   aria-current highlight — it doesn't decide when tracks change, only
   reflects it and offers a way to request a change.
   ========================================================================== */

/**
 * @param {Object} deps
 * @param {Array<{id:string,title:string,artist:string,src:string}>} deps.tracks
 * @param {(index: number) => void} deps.setCurrentIndex
 */
function initPlaylist({ tracks, setCurrentIndex }) {
  const playlistEl = document.querySelector('.playlist');
  if (!playlistEl) return;

  const listEl = playlistEl.querySelector('.playlist__list');
  const buttons = [];

  tracks.forEach((track, index) => {
    const item = document.createElement('li');
    item.className = 'playlist__item';

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'playlist__track-btn';
    button.dataset.trackId = track.id;
    button.setAttribute('aria-current', 'false');

    const number = document.createElement('span');
    number.className = 'playlist__track-number';
    number.textContent = String(index + 1).padStart(2, '0');

    const info = document.createElement('span');
    info.className = 'playlist__track-info';

    const title = document.createElement('span');
    title.className = 'playlist__track-title';
    title.textContent = track.title;

    const artist = document.createElement('span');
    artist.className = 'playlist__track-artist';
    artist.textContent = track.artist;

    info.append(title, artist);
    button.append(number, info);
    item.appendChild(button);

const dl = document.createElement('a');
dl.className = 'playlist__download';
dl.href = track.src;
dl.download = `${track.title}.${track.src.split('.').pop()}`;
dl.setAttribute('aria-label', `Download ${track.title}`);
dl.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v13M6 11l6 6 6-6M5 21h14"/></svg>';
item.appendChild(dl);

    listEl.appendChild(item);

    button.addEventListener('click', () => {
      setCurrentIndex(index);
    });

    buttons.push(button);
  });

  document.addEventListener('trackchange', (event) => {
    const { trackId } = event.detail;
    buttons.forEach((button) => {
      button.setAttribute('aria-current', String(button.dataset.trackId === trackId));
    });
  });
}


/* ############################################################################
   PART 4 OF 6 — PANELS
   ############################################################################ */

// panels.js
// Opens/closes the floating overlay cards (tracklist, EQ, volume,
// spectrum analyzer) inside the player stage. This is purely UI state —
// it never touches audio, playback, or any other module's logic.
//
// Panels are independent: opening one no longer closes the others, so
// any combination can be visible at once and simply stacks (z-index
// order follows DOM order — see css/chrome.css for the shared
// .floating-panel positioning each one stacks within).

const toggles = document.querySelectorAll('[data-panel-toggle]');

function closeAll(except) {
  toggles.forEach((btn) => {
    if (btn === except) return;
    const targetId = btn.getAttribute('aria-controls');
    const target = document.getElementById(targetId);
    btn.setAttribute('aria-expanded', 'false');
    target?.classList.remove('is-open');
  });
}

toggles.forEach((btn) => {
  btn.addEventListener('click', () => {
    const targetId = btn.getAttribute('aria-controls');
    const target = document.getElementById(targetId);
    if (!target) return;

    const isOpen = btn.getAttribute('aria-expanded') === 'true';

    btn.setAttribute('aria-expanded', String(!isOpen));
    target.classList.toggle('is-open', !isOpen);
  });
});

// Close every open panel on Escape for keyboard users.
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeAll();
});


/* ############################################################################
   PART 5 OF 6 — SOCIAL
   ############################################################################ */

/* ==========================================================================
   SOCIAL.JS
   Renders the streaming/social link grid into .site-header__links from a
   single config array (same pattern as eq.js generating its bands — one
   source of truth instead of hand-written repeated markup), and improves
   keyboard/screen-reader focus behavior when jumping to the #contact
   anchor. Smooth scrolling itself is handled by base.css's
   `html { scroll-behavior: smooth }` — no JS needed for that part.
   ========================================================================== */

/* --------------------------------------------------------------------------
   CONFIG — update URLs here. Order matches the design's 2-column grid,
   read left-to-right, top-to-bottom.
   -------------------------------------------------------------------------- */
const SOCIAL_LINKS = [
  { label: 'Bandcamp', url: 'https://slowvoid.bandcamp.com/' },
  { label: 'Apple Music', url: 'https://music.apple.com/us/artist/slowvoid/1752623015' },
  { label: 'Spotify', url: 'https://open.spotify.com/artist/5CXomImCpFpNy8RVQM3RQv?si=gCj0vINqRu28lPs3johjZg' },
  { label: 'YouTube', url: 'https://www.youtube.com/@Slowvoid' },
  { label: 'Insta', url: 'https://www.instagram.com/slowvoid_music/' },
  { label: 'TikTok', url: 'https://www.tiktok.com/@slowvoidmusic' },
];

function renderSocialLinks() {
  const container = document.querySelector('.site-header__links');
  if (!container) return;

  SOCIAL_LINKS.forEach(({ label, url }) => {
    const link = document.createElement('a');
    link.className = 'btn';
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = label.toUpperCase();
    container.appendChild(link);
  });
}

/* --------------------------------------------------------------------------
   Contact anchor: clicking a link to #contact should move keyboard/
   screen-reader focus to the contact section's heading, not just scroll
   the page — the browser's default anchor behavior scrolls but doesn't
   reliably move focus, which matters for anyone not using a mouse.
   -------------------------------------------------------------------------- */
function initContactAnchorFocus() {
  const contactLinks = document.querySelectorAll('a[href="#contact"]');
  const contactSection = document.getElementById('contact');
  if (!contactSection) return;

  contactLinks.forEach((link) => {
    link.addEventListener('click', () => {
      // Let the native smooth-scroll happen, then move focus once the
      // target is in view rather than fighting the scroll.
      window.setTimeout(() => {
        contactSection.setAttribute('tabindex', '-1');
        contactSection.focus({ preventScroll: true });
      }, 400);
    });
  });
}

document.addEventListener('DOMContentLoaded', () => {
  renderSocialLinks();
  initContactAnchorFocus();
});


/* ############################################################################
   PART 6 OF 6 — PARALLAX
   ############################################################################ */

/* ==========================================================================
   PARALLAX.JS
   A very subtle scroll-driven parallax on the two fixed "SLOWVOID" side
   strips (css/chrome.css .side-text-wrap). Fully decorative and fully
   independent of every other module — same "own island" pattern as
   social.js — so it can be added or removed without touching anything
   else.

   How it talks to CSS: this file only ever sets one thing, the
   --side-text-parallax custom property on <html>. chrome.css reads that
   variable inside .side-text-wrap's existing transform. If this script
   fails to load for any reason, the property is simply absent and the
   strips sit in their normal static position (see the var(...,  0px)
   fallback in chrome.css) — nothing breaks.
   ========================================================================== */

const PARALLAX_FACTOR = 0.06; // subtle: strips drift at ~6% of scroll speed
const MAX_OFFSET_PX = 40; // caps the drift so it never reads as a "broken" layout

const reduceMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');

let ticking = false;

function setOffset(px) {
  document.documentElement.style.setProperty('--side-text-parallax', `${px}px`);
}

function applyParallax() {
  ticking = false;
  const offset = Math.max(
    -MAX_OFFSET_PX,
    Math.min(MAX_OFFSET_PX, window.scrollY * PARALLAX_FACTOR)
  );
  setOffset(offset);
}

function onScroll() {
  if (ticking) return;
  ticking = true;
  requestAnimationFrame(applyParallax);
}

function enable() {
  window.addEventListener('scroll', onScroll, { passive: true });
  applyParallax(); // handles a page load that restores mid-scroll
}

function disable() {
  window.removeEventListener('scroll', onScroll);
  setOffset(0);
}

// Respect prefers-reduced-motion both at load and if it's toggled mid-session.
if (!reduceMotionQuery.matches) {
  enable();
}

reduceMotionQuery.addEventListener('change', (e) => {
  if (e.matches) {
    disable();
  } else {
    enable();
  }
});
