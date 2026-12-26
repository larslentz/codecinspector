// The listener view, ABX, exports and the Developer page.
import { CODECS, codecById, codecLabel, SEGMENT_SECONDS } from './encode.js';
import { DESCRIPTIONS, SETTINGS } from './detect.js';
import { Player, ClipStore, MEMORY_LIMIT } from './player.js';
import { buildCsv, buildHtml, reportName, DISCLAIMER } from './report.js';
import { runUiTests } from './selftest.js';
import { createPanel } from './panel.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => { const n = Object.assign(document.createElement(tag), props); n.append(...children); return n; };
const DEFAULTS = ['mp3-128', 'mp3-320', 'aac-256', 'opus-160'];
const TAIL = 1, AFTER = 3, MAX_CLIP = 30;

const state = { file: null, info: null, peaks: null, levels: null, checked: [], safe: {}, codecs: [], results: {}, selected: null, abx: {}, running: null };
const player = new Player(renderTransport);

// ---------- workers ----------
let wasm = null, workerUrl = null;
function wasmBytes() {
  if (!wasm) {
    const text = atob($('ffmpeg-wasm').textContent);
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
    wasm = bytes.buffer;
  }
  return wasm;
}
function startWorker() {
  workerUrl ||= URL.createObjectURL(new Blob([$('worker-source').textContent], { type: 'text/javascript' }));
  const worker = new Worker(workerUrl);
  worker.postMessage({ type: 'init', wasm: wasmBytes() });
  return worker;
}

let decoder = null, clipId = 0;
const pending = new Map();
function requestClip(codec, from, to) {
  if (!decoder) {
    decoder = startWorker();
    decoder.onmessage = ({ data }) => {
      const p = pending.get(data.id);
      pending.delete(data.id);
      if (data.type === 'clip') p?.resolve(data); else p?.reject(new Error(data.message));
    };
  }
  const id = ++clipId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    decoder.postMessage({ type: 'clip', id, file: state.file, info: state.info, codec: { id: codec, key: codec }, segments: state.results[codec].segments, from, to });
  });
}

const panel = createPanel({ state, player, startWorker });

// ---------- analysis ----------
let engineReady = false;
function reset() {
  state.running?.terminate(); decoder?.terminate();
  decoder = null; state.running = null; pending.clear();
  if (player.store) player.store.dead = true;
  player.reset();
  panel.reset();
  Object.assign(state, { info: null, peaks: null, levels: null, checked: [], safe: {}, safeError: false, codecs: [], results: {}, selected: null, listed: null, abx: {}, abxLive: null });
  $('results').hidden = true; $('errors').textContent = ''; $('status').textContent = '';
}

function setRunning(on) {
  $('cancel').hidden = !on;
  $('progress').hidden = !on && engineReady;
  $('analyze').disabled = on || !state.file || !engineReady;
}

async function analyze(file, codecs) {
  reset();
  state.file = file;
  state.checked = [...codecs];
  setRunning(true);
  $('progress').removeAttribute('value');
  $('status').textContent = 'Reading the file';
  // Let the status and indeterminate meter paint before decoding the embedded WASM.
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const worker = (state.running = startWorker());
  return new Promise((resolve) => {
    const finish = (text) => { worker.terminate(); state.running = null; setRunning(false); $('status').textContent = text; resolve(); };
    state.stop = () => finish('Cancelled');
    worker.onerror = (e) => { $('errors').append(el('li', { textContent: 'The analysis stopped unexpectedly. The file may be too large for this computer’s memory.' })); console.error(e.message); finish(''); };
    worker.onmessage = ({ data }) => {
      if (data.type === 'info') {
        state.info = data.info; state.peaks = data.peaks; state.levels = data.levels;
        player.load(data.info, new ClipStore(requestClip, wantedRanges, data.info.channels));
      } else if (data.type === 'progress') {
        $('progress').value = data.value; $('status').textContent = `Analyzing ${codecLabel(data.codec)}`;
      } else if (data.type === 'stage') {
        $('progress').removeAttribute('value'); $('status').textContent = data.text;
      } else if (data.type === 'codec') addResult(data);
      else if (data.type === 'done') finish('Analysis complete');
      else if (data.type === 'error') { $('errors').append(el('li', { textContent: data.message })); finish(''); }
    };
    worker.postMessage({ type: 'analyze', file, codecs });
  });
}

function addResult({ codec, result, error, alignment }) {
  if (error) {
    state.results[codec] = { error };
    $('errors').append(el('li', { textContent: alignment
      ? `${codecLabel(codec)}: this version could not be lined up with your original reliably, so it was not analyzed.`
      : `${codecLabel(codec)}: this version could not be analyzed.` }));
    renderDeveloper();
    return;
  }
  result.regions.forEach((r, i) => Object.assign(r, { codec, key: `${codec}:${i}` }));
  state.results[codec] = result;
  state.codecs.push(codec);
  player.codec ||= codec;
  $('results').hidden = false;
  renderAll();
  player.store.pump();
}

// ---------- regions ----------
const allRegions = () => state.codecs.flatMap((c) => state.results[c].regions);
const leadSamples = () => Math.round(Math.max(0, Number($('lead').value) || 0) * state.info.sampleRate);
// r.spot is one of a long region's starting places; without it the whole region loops.
function loopFor(r) {
  const { start, end } = r.spot || r;
  return { a: Math.max(0, start - leadSamples()), b: Math.min(state.info.frames, end + Math.round(TAIL * state.info.sampleRate)) };
}
// What to prepare, nearest the cursor first.
function wantedRanges() {
  const fs = state.info.sampleRate, cursor = player.position();
  return allRegions()
    .flatMap((r) => [r, ...(r.spots || []).map((spot) => ({ ...r, spot }))])
    .map((r) => {
      const { a, b } = loopFor(r);
      return { codec: r.codec, from: a, to: Math.min(state.info.frames, b + AFTER * fs, a + MAX_CLIP * fs), distance: Math.abs((r.spot || r).start - cursor) + (r.codec === player.codec ? 0 : fs) };
    })
    .sort((a, b) => a.distance - b.distance);
}

function playRegion(r) {
  if (state.selected?.key !== r.key || state.selected?.spot?.start !== r.spot?.start) endAbx();
  state.selected = r;
  state.unplayed = false;
  if (!state.abxLive) player.version = 'codec';
  player.loopOn = true;
  panel.resetHolds();
  const loop = loopFor(r);
  player.playFrom(r.codec, loop.a, loop);
  renderSelection();
}
function playAt(codec, pos) {
  endAbx();
  panel.resetHolds();
  player.playFrom(codec, pos, null);
}
function step(direction) {
  const list = state.results[player.codec]?.regions;
  if (!list?.length) return;
  const i = state.selected?.codec === player.codec ? list.findIndex((r) => r.key === state.selected.key) : -1;
  let next;
  if (i >= 0) next = state.unplayed ? list[i] : list[i + direction]; // a region only shown so far is played first
  else {
    const at = player.position();
    next = direction > 0 ? list.find((r) => r.start >= at) : [...list].reverse().find((r) => r.start < at);
  }
  if (next) playRegion(next);
}

// ---------- rendering ----------
const headline = (r) => (r.spots ? 'Throughout this section' : 'Worth a listen');
const clock = (samples, fs = state.info.sampleRate) => {
  const hundredths = Math.round((samples / fs) * 100);
  return `${Math.floor(hundredths / 6000)}:${((hundredths % 6000) / 100).toFixed(2).padStart(5, '0')}`;
};
const REGION_GUIDANCE = {
  overload: 'Lowering the output level may help.',
  artifact: "Caused by the codec's data limit, not by your level. Lowering the level will not help. Try a higher bitrate.",
  attack: 'Caused by the codec, not by your level.',
};

function renderAll() {
  $('track').textContent = state.file.name;
  $('source-over').hidden = !state.codecs.some((c) => state.results[c].sourceOvers.length);
  renderLanes();
  state.listed = null; // rebuild the list and detail panel for the selected codec
  renderTransport(); renderDeveloper();
}

function renderLanes() {
  const { frames } = state.info;
  $('lanes').replaceChildren(...state.codecs.map((codec) => {
    const canvas = el('canvas'), cursor = el('div', { className: 'cursor' });
    const track = el('div', { className: 'track' }, canvas);
    const regions = state.results[codec].regions;
    const overloads = regions.filter((r) => r.type === 'overload'); // regions are in time order
    const overload = overloads[0];
    // Shorter marks go on top so none is hidden.
    for (const r of [...regions].sort((a, b) => b.end - b.start - (a.end - a.start))) {
      const mark = el('button', { className: 'mark', textContent: headline(r), title: `${headline(r)} · ${clock(r.start)}–${clock(r.end)}` });
      mark.dataset.key = r.key;
      mark.setAttribute('aria-label', `${headline(r)}, ${DESCRIPTIONS[r.type]}, ${clock(r.start)} to ${clock(r.end)}`);
      // Short regions get a minimum size, centred on their true time so the cursor crosses the box.
      const width = `max(10px, ${(100 * (r.end - r.start)) / frames}%)`;
      mark.style.width = width;
      mark.style.left = `clamp(0px, calc(${(50 * (r.start + r.end)) / frames}% - ${width} / 2), calc(100% - ${width}))`;
      mark.onpointerdown = (e) => e.stopPropagation();
      mark.onclick = () => playRegion(r);
      track.append(mark);
    }
    if (!regions.length) track.append(el('span', { className: 'lane-empty', textContent: 'No regions flagged for this codec' }));
    if (overload) track.append(el('canvas', { className: 'overs' }));
    track.append(cursor);
    drag(track, codec);
    const name = el('button', { className: 'lane-name', textContent: codecLabel(codec) });
    name.onclick = () => { const at = player.position(); if (player.playing) playAt(codec, at); else { player.codec = codec; player.loop = null; renderTransport(); } };
    const status = el(overload ? 'button' : 'span', { className: `lane-status${overload ? ' over' : ''}`, textContent: overload ? 'Possible overload' : 'Clear' });
    if (overload) {
      status.title = 'Play a possible overload. Click again for the next one.';
      // After the last one, or when something else was selected, start again at the first.
      status.onclick = () => {
        const at = state.unplayed ? -1 : overloads.findIndex((r) => r.key === state.selected?.key);
        playRegion(overloads[(at + 1) % overloads.length]);
      };
    }
    const lane = el('div', { className: 'lane' }, el('div', { className: 'lane-head' }, name, status), track);
    lane.dataset.codec = codec;
    return lane;
  }));
  drawWaveforms();
}

function drawWaveforms() {
  const peaks = state.peaks;
  if (!peaks) return;
  const count = peaks.length / 2;
  for (const canvas of $('lanes').querySelectorAll('canvas:not(.overs)')) {
    const width = (canvas.width = canvas.clientWidth || 900), height = (canvas.height = 64);
    const g = canvas.getContext('2d');
    g.fillStyle = '#9aa8a6';
    for (let x = 0; x < width; x++) {
      let lo = 0, hi = 0;
      for (let i = Math.floor((x * count) / width); i < Math.max(1 + Math.floor((x * count) / width), Math.floor(((x + 1) * count) / width)) && i < count; i++) {
        lo = Math.min(lo, peaks[i * 2]); hi = Math.max(hi, peaks[i * 2 + 1]);
      }
      const top = height / 2 - Math.min(1, hi) * 30;
      g.fillRect(x, top, 1, Math.max(1, height / 2 - Math.max(-1, lo) * 30 - top));
    }
  }
  drawOvers();
}

function drawOvers() {
  for (const canvas of $('lanes').querySelectorAll('canvas.overs')) {
    const width = (canvas.width = canvas.clientWidth || 900), height = (canvas.height = 8);
    const g = canvas.getContext('2d'), { frames } = state.info;
    g.fillStyle = '#f08c00';
    for (const r of state.results[canvas.closest('.lane').dataset.codec].regions) {
      if (r.type !== 'overload') continue;
      for (const m of r.marks) g.fillRect((m.start / frames) * width, 0, Math.max(2, ((m.end - m.start) / frames) * width), height);
    }
  }
}

// Click or drag: move the cursor, then play from where the pointer is released.
function drag(surface, codec) {
  surface.onpointerdown = (e) => {
    if (e.button || !state.info) return;
    const target = codec || player.codec;
    const at = (ev) => { const box = surface.getBoundingClientRect(); return Math.round(Math.max(0, Math.min(1, (ev.clientX - box.left) / box.width)) * (state.info.frames - 1)); };
    endAbx();
    panel.resetHolds();
    player.halt(); player.codec = target; player.loop = null; player.cursor = at(e);
    surface.setPointerCapture(e.pointerId);
    renderTransport();
    surface.onpointermove = (ev) => { player.cursor = at(ev); };
    surface.onpointerup = (ev) => { surface.onpointermove = surface.onpointerup = surface.onpointercancel = null; playAt(target, at(ev)); };
    surface.onpointercancel = () => { surface.onpointermove = surface.onpointerup = surface.onpointercancel = null; };
  };
}

function renderList() {
  const items = [];
  const codec = (state.listed = player.codec);
  $('list-title').textContent = codec ? `Regions · ${codecLabel(codec)}` : 'Regions';
  const regions = state.results[codec]?.regions || [];
  for (const r of regions) {
    const c = codecById(r.codec);
    const item = el('button', { className: 'item' },
      el('span', { className: 'mono', textContent: `${clock(r.start)} – ${clock(r.end)}` }),
      el('span', { textContent: `${c.name} ${c.bitrate} · ${DESCRIPTIONS[r.type]}` }),
      el('small', { textContent: `${headline(r)}${r.sourceOver ? ' · Also present in your original' : ''}` }),
      el('small', { className: 'region-guidance', textContent: REGION_GUIDANCE[r.type] }));
    item.dataset.key = r.key;
    item.onclick = () => playRegion(r);
    items.push(item);
    if (r.spots) items.push(el('div', { className: 'spots' }, el('span', { textContent: 'Good places to start' }), ...r.spots.map((spot) => {
      const button = el('button', { className: 'spot mono', textContent: `${clock(spot.start)} – ${clock(spot.end)}` });
      button.dataset.spot = `${r.key}@${spot.start}`;
      button.onclick = () => playRegion({ ...r, spot });
      return button;
    })));
  }
  if (!regions.length) items.push(el('p', { className: 'note', textContent: 'No regions flagged for this codec' }));
  $('cutoff-note').hidden = state.results[codec]?.cutoff == null;
  $('list').replaceChildren(...items);
  $('list').scrollTop = 0;
}

function renderSelection() {
  const r = state.selected;
  for (const n of document.querySelectorAll('[data-key]')) n.classList.toggle('selected', n.dataset.key === r?.key);
  const spot = r?.spot && `${r.key}@${r.spot.start}`;
  for (const n of document.querySelectorAll('[data-spot]')) n.setAttribute('aria-pressed', n.dataset.spot === spot);
  $('detail-empty').hidden = !!r; $('detail-body').hidden = !r;
  $('detail-heading').textContent = player.codec ? `Where to listen · ${codecLabel(player.codec)}` : 'Where to listen';
  $('detail-empty').textContent = 'No regions flagged for this codec';
  if (r) {
    $('detail-title').textContent = `${codecLabel(r.codec)} · ${clock(r.start)} – ${clock(r.end)} · ${DESCRIPTIONS[r.type]}${r.spots ? ' · Throughout this section' : ''}${r.sourceOver ? ' · Also present in your original' : ''}`;
    $('detail-advice').textContent = REGION_GUIDANCE[r.type];
    drawMap();
  }
  renderAbx();
}

// Where in time and pitch to listen. One colour, no scale of strength.
function drawMap() {
  const r = state.selected, canvas = $('map'), g = canvas.getContext('2d');
  if (!r) return;
  const { a, b } = loopFor(r), fs = state.info.sampleRate;
  const left = 56, width = canvas.width - left - 8, top = 8, height = canvas.height - 40;
  const bark = (f) => 7 * Math.asinh(f / 650), z0 = bark(80), z1 = bark(18000);
  const x = (s) => left + (Math.max(0, Math.min(1, (s - a) / (b - a)))) * width;
  const y = (z) => top + height - ((z - z0) / (z1 - z0)) * height;
  g.clearRect(0, 0, canvas.width, canvas.height);
  g.font = "12px 'Space Mono', monospace"; g.fillStyle = '#647177'; g.strokeStyle = '#e4e1d8';
  for (const [f, label] of [[100, '100 Hz'], [500, '500 Hz'], [1000, '1 kHz'], [4000, '4 kHz'], [16000, '16 kHz']]) {
    const yy = y(bark(f));
    g.beginPath(); g.moveTo(left, yy); g.lineTo(left + width, yy); g.stroke();
    g.fillText(label, 2, yy + 4);
  }
  g.fillStyle = '#7182ad';
  const bands = state.results[r.codec].bandHz;
  for (const m of r.marks) {
    if (m.end <= a || m.start >= b) continue;
    const w = Math.max(2, x(m.end) - x(m.start));
    if (r.type !== 'artifact') g.fillRect(x(m.start), top, w, height);
    else for (const band of m.bands) { const z = bark(bands[band]); g.fillRect(x(m.start), y(z + 0.14), w, Math.max(2, y(z - 0.14) - y(z + 0.14))); }
  }
  g.fillStyle = '#647177';
  g.fillText(clock(a), left, canvas.height - 10);
  g.textAlign = 'right'; g.fillText(clock(b), left + width, canvas.height - 10); g.textAlign = 'left';
  if (r.type !== 'artifact') g.fillText('all pitches', left + width / 2 - 40, canvas.height - 10);
  const pos = player.position();
  if (player.codec === r.codec && pos >= a && pos <= b) { g.fillStyle = '#1f2a2e'; g.fillRect(x(pos), top, 2, height); }
}

// The region list and detail panel follow the codec selected in the waveforms.
function followCodec() {
  if (!state.info || state.listed === player.codec) return;
  renderList();
  if (state.selected?.codec !== player.codec) {
    endAbx();
    // Show this codec's region closest to the cursor, without starting playback.
    const at = player.position(), away = (r) => Math.max(r.start - at, at - r.end, 0);
    state.selected = [...(state.results[player.codec]?.regions || [])].sort((a, b) => away(a) - away(b))[0] || null;
    state.unplayed = true;
  }
  renderSelection();
}

function renderTransport() {
  followCodec();
  $('play').textContent = player.playing ? 'Pause' : 'Play';
  $('loop').textContent = player.loopOn ? 'Loop on' : 'Loop off';
  $('loop').setAttribute('aria-pressed', player.loopOn);
  const abx = !!state.abxLive;
  for (const b of document.querySelectorAll('[data-version]')) { b.disabled = abx; b.setAttribute('aria-pressed', !abx && b.dataset.version === player.version); }
  const diff = !abx && player.version === 'diff';
  $('diff-control').hidden = $('diff-note').hidden = !diff;
  $('preparing').hidden = !player.preparing;
  $('clip-control').hidden = !player.stats?.exceeds;
  for (const b of document.querySelectorAll('[data-clip]')) b.setAttribute('aria-pressed', (b.dataset.clip === '1') === player.clipped);
  for (const lane of $('lanes').children) {
    const on = lane.dataset.codec === player.codec;
    lane.classList.toggle('active', on);
    lane.querySelector('.lane-name').setAttribute('aria-pressed', on);
  }
  if (player.error) $('status').textContent = 'That audio could not be prepared.';
}

// Brightness of the flagged moment under the playhead, or 0 when there is none.
function lampLevel(regions, pos) {
  let level = 0;
  for (const r of regions) {
    if (pos < r.start || pos >= r.end) continue;
    for (const m of r.marks) {
      // Analysis frames overlap by half, so each one speaks for its middle half.
      const edge = r.type === 'artifact' ? (m.end - m.start) / 4 : 0;
      if (pos >= m.start + edge && pos < m.end - edge) level = Math.max(level, 0.25 + 0.75 * m.level);
    }
  }
  return level;
}
// Very short moments would be invisible, so the lamp fades out instead of switching off.
const LAMP_FADE_MS = 150;
let glow = 0, glowAt = 0;

function updateDistortionIndicator(pos) {
  const indicator = $('distortion-indicator');
  const regions = state.results[player.codec]?.regions;
  const visible = player.playing && !player.preparing && !player.waiting
    && player.version === 'codec' && !state.abxLive && !!regions;
  if (indicator.hidden === visible) indicator.hidden = !visible;
  const now = performance.now();
  glow = visible ? Math.max(lampLevel(regions, pos), glow - (now - glowAt) / LAMP_FADE_MS) : 0;
  glowAt = now;
  indicator.classList.toggle('on', glow > 0);
  indicator.style.setProperty('--level', glow.toFixed(2));
}

function frame() {
  if (state.info) {
    const pos = player.position(), percent = (100 * pos) / state.info.frames;
    for (const c of $('lanes').querySelectorAll('.cursor')) c.style.left = `${percent}%`;
    $('grip').style.left = `${percent}%`;
    $('time').textContent = `${clock(pos)} / ${clock(state.info.frames)}`;
    if (state.selected) drawMap();
    updateDistortionIndicator(pos);
    panel.update(pos);
  }
  requestAnimationFrame(frame);
}

// ---------- blind ABX ----------
const pValue = (correct, n) => { let c = 1, sum = 0; for (let k = 0; k <= n; k++) { if (k >= correct) sum += c; c = (c * (n - k)) / (k + 1); } return sum / 2 ** n; };
const pText = (p) => (p < 0.001 ? 'p < 0.001' : `p = ${p.toFixed(3)}`);
function abxResult(key) {
  const t = state.abx[key];
  return t && t.n >= 16 ? `${t.correct}/${t.n} (${pText(pValue(t.correct, t.n))})` : '';
}
const coin = () => (crypto.getRandomValues(new Uint8Array(1))[0] & 1 ? 'codec' : 'orig');
function beginAbx() {
  const t = (state.abx[state.selected.key] ||= { n: 0, correct: 0, x: coin() });
  state.abxLive = t;
  return t;
}
function endAbx() {
  if (!state.abxLive) return;
  state.abxLive = null;
  player.version = 'codec';
  player.applyGains();
  renderAbx(); renderTransport();
}
function abxPlay(which) {
  if (!state.selected) return;
  const t = beginAbx(), r = state.selected, loop = loopFor(r);
  player.setVersion(which === 'a' ? 'orig' : which === 'b' ? 'codec' : t.x);
  if (!player.playing || player.codec !== r.codec || player.loop?.a !== loop.a || player.loop?.b !== loop.b) { player.loopOn = true; player.playFrom(r.codec, loop.a, loop); }
  renderAbx();
}
function answer(choice) {
  if (!state.selected) return;
  const t = beginAbx();
  t.n++; if (choice === t.x) t.correct++;
  t.x = coin();
  player.pause();
  renderAbx(); renderTransport();
}
function renderAbx() {
  const key = state.selected?.key, t = key && state.abx[key];
  $('abx-stop').hidden = !state.abxLive;
  $('abx-status').textContent = !t ? 'No trials yet.' : t.n < 16 ? `Trial ${t.n + 1} of at least 16. The score appears after trial 16.` : `Score ${abxResult(key)}`;
}

// ---------- export ----------
function exportRows() {
  return allRegions().sort((a, b) => a.start - b.start || a.codec.localeCompare(b.codec))
    .map((r) => { const c = codecById(r.codec); return [clock(r.start), clock(r.end), c.name, c.bitrate, DESCRIPTIONS[r.type], abxResult(r.key)]; });
}
const exportCsv = () => buildCsv(exportRows());
const exportHtml = () => buildHtml(reportName(state.file.name, 'html').replace('.html', ''), exportRows(), state.codecs.filter((c) => !state.results[c].regions.length).map(codecLabel), document.querySelector('style').textContent.match(/@font-face\{[^}]*\}/g).join('\n'));
function download(name, type, text) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  el('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// ---------- developer page ----------
const table = (node, head, rows) => node.replaceChildren(el('tr', {}, ...head.map((h) => el('th', { textContent: h }))), ...rows.map((r) => el('tr', {}, ...r.map((v) => el('td', { textContent: v })))));
function renderDeveloper() {
  if ($('developer').hidden) return;
  table($('settings'), ['Setting', 'Value'], [...Object.entries(SETTINGS), ['segmentSeconds', SEGMENT_SECONDS], ['preparedAudioLimitMB', MEMORY_LIMIT / 1048576], ['weakCorrelationPeak', 0.3]].map(([k, v]) => [k, String(v)]));
  const delays = [], values = [], fs = state.info?.sampleRate;
  for (const [codec, res] of Object.entries(state.results)) {
    if (res.error) { delays.push([codecLabel(codec), '', '', res.error]); continue; }
    res.segments.forEach((s, i) => delays.push([codecLabel(codec), String(i + 1), `${s.delay} samples`, s.peak === null ? 'near silence, delay carried over' : s.peak.toFixed(4)]));
    for (const r of res.regions) {
      const unit = r.type === 'artifact' ? 'dB NMR (max)' : r.type === 'overload' ? 'dBTP (decoded)' : 'dBFS (error)';
      values.push([codecLabel(codec), r.type, `${clock(r.start, fs)} – ${clock(r.end, fs)}`, `${r.value.toFixed(2)} ${unit}`]);
    }
    for (const o of res.sourceOvers) values.push([codecLabel(codec), 'over in original', `${clock(o.start, fs)} – ${clock(o.end, fs)}`, `${o.value.toFixed(2)} dBTP`]);
  }
  table($('delays'), ['Codec', 'Segment', 'Delay', 'Correlation peak'], delays);
  table($('values'), ['Codec', 'Type', 'Time', 'Value'], values);
}

// ---------- self-test ----------
async function selfTest() {
  $('selftest').disabled = true;
  if (state.info) player.pause();
  const rows = [];
  const report = (row) => { rows.push(row); table($('tests'), ['Result', 'Test', 'Expected', 'Measured'], rows.map((r) => [r.pass ? 'PASS' : 'FAIL', r.name, r.expected, r.measured])); };
  const status = (t) => { $('test-status').textContent = t; };
  // Keep the test's AudioContext allowed to start: it is unlocked by this click.
  const unlock = new AudioContext(); unlock.resume(); unlock.close();
  await new Promise((resolve) => {
    const worker = startWorker();
    worker.onmessage = ({ data }) => {
      if (data.type === 'test') report(data.row);
      else if (data.type === 'status') status(data.text);
      else { if (data.type === 'error') report({ name: 'Numeric tests', expected: 'run', measured: data.message, pass: false }); worker.terminate(); resolve(); }
    };
    worker.postMessage({ type: 'selftest' });
  });
  try {
    await runUiTests({ state, player, analyze, exportCsv, exportHtml, playRegion, playAt, abxResult }, report, status);
  } catch (e) {
    report({ name: 'Listener tests', expected: 'run', measured: e.message, pass: false });
  }
  const failed = rows.filter((r) => !r.pass).length;
  status(failed ? `Finished with ${failed} failing` : 'All tests passed');
  $('selftest').disabled = false;
}

// ---------- wiring ----------
const LOADING = 'Loading the audio engine…';
function chooseFile(file) {
  if (!file) return;
  if (!/\.wav(e)?$/i.test(file.name) && !/audio\/(wav|x-wav)/i.test(file.type)) {
    $('status').textContent = 'Choose a WAV file.';
    return;
  }
  reset(); state.file = file; setRunning(false);
  $('file-name').textContent = file.name;
  $('status').textContent = engineReady ? 'WAV ready to analyze' : LOADING;
}
$('codecs').append(...CODECS.map((c) => el('label', {}, el('input', { type: 'checkbox', value: c.id, checked: DEFAULTS.includes(c.id) }), ` ${c.name} ${c.bitrate}`)));
$('file').onchange = (e) => {
  const input = e.currentTarget;
  const file = input.files?.[0];
  // Clear the native picker after retaining the File object. This makes choosing
  // the same WAV again fire `change` in Chrome and Edge.
  input.value = '';
  chooseFile(file);
};
$('choose-file').onclick = () => {
  const input = $('file');
  try {
    if (typeof input.showPicker === 'function') input.showPicker();
    else input.click();
  } catch {
    // Some embedded browsers reject showPicker(); use the user-gesture click fallback.
    input.click();
  }
};
const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
window.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  $('drop').classList.add('over');
});
window.addEventListener('dragover', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  $('drop').classList.add('over');
});
window.addEventListener('dragleave', (e) => {
  if (!hasFiles(e)) return;
  if (e.relatedTarget === null) $('drop').classList.remove('over');
});
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  $('drop').classList.remove('over');
  chooseFile(e.dataTransfer?.files?.[0]);
});
$('analyze').onclick = () => {
  const codecs = [...$('codecs').querySelectorAll('input:checked')].map((i) => i.value);
  if (!codecs.length) { $('status').textContent = 'Choose at least one codec.'; return; }
  analyze(state.file, codecs);
};
$('cancel').onclick = () => state.stop?.();
$('play').onclick = () => player.toggle();
$('prev').onclick = () => step(-1);
$('next').onclick = () => step(1);
$('loop').onclick = () => player.setLoopOn(!player.loopOn);
for (const b of document.querySelectorAll('[data-version]')) b.onclick = () => player.setVersion(b.dataset.version);
for (const b of document.querySelectorAll('[data-clip]')) b.onclick = () => player.setClipped(b.dataset.clip === '1');
for (const b of document.querySelectorAll('[data-abx]')) b.onclick = () => abxPlay(b.dataset.abx);
$('x-is-a').onclick = () => answer('orig');
$('x-is-b').onclick = () => answer('codec');
$('abx-stop').onclick = () => { player.pause(); endAbx(); };
$('volume').oninput = (e) => { player.setVolume(e.target.value / 100); $('volume-out').textContent = `${e.target.value}%`; };
$('diff-gain').oninput = (e) => { player.setDiffGain(Number(e.target.value)); $('diff-out').textContent = `×${e.target.value}`; };
$('lead').onchange = () => { if (player.store) { player.store.failed.clear(); player.store.pump(); } };
$('csv').onclick = () => download(reportName(state.file.name, 'csv'), 'text/csv', '\ufeff' + exportCsv());
$('html').onclick = () => download(reportName(state.file.name, 'html'), 'text/html', exportHtml());
$('dev-toggle').onclick = () => {
  const open = $('developer').hidden;
  $('developer').hidden = !open; $('listener').hidden = open;
  $('dev-toggle').textContent = open ? 'Back to listening' : 'Developer';
  $('dev-toggle').setAttribute('aria-expanded', open);
  if (open) renderDeveloper(); else drawWaveforms();
};
$('selftest').onclick = selfTest;
drag($('scrub'));
window.addEventListener('resize', drawWaveforms);
window.addEventListener('keydown', (e) => {
  if (!state.info || !$('developer').hidden || e.ctrlKey || e.metaKey || e.altKey || e.target.matches('input[type=number],input[type=file]')) return;
  const key = e.key.toLowerCase();
  if (key === ' ') player.toggle();
  else if (key === 'n') step(1);
  else if (key === 'p') step(-1);
  else if ('123'.includes(key) && !state.abxLive) player.setVersion(['orig', 'codec', 'diff'][key - 1]);
  else return;
  e.preventDefault();
});
$('disclaimer').textContent = DISCLAIMER;
renderAbx();
requestAnimationFrame(frame);

// The engine sits after this script in the page, so it is only there once parsing has finished.
function engineLoaded() {
  engineReady = !!$('payload-end');
  setRunning(false);
  $('selftest').disabled = !engineReady;
  $('status').textContent = !engineReady ? 'The app did not finish loading. Reload the page.' : state.file ? 'WAV ready to analyze' : '';
}
setRunning(false);
$('selftest').disabled = true;
$('status').textContent = LOADING;
$('progress').removeAttribute('value');
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', engineLoaded);
else engineLoaded();
