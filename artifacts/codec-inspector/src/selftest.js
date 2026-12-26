// Self-tests (spec section 9). Numeric tests run in the worker; click and export tests run in ui.js.
// Expected values and tolerances come from the spec and are not to be adjusted to make a test pass.
import { makeDetector } from './detect.js';
import { makeTables, magnitudes, N } from './nmr.js';
import { codecById, aligned, measureDelay, segmentCount } from './encode.js';
import { analyzeCodec } from './analyze.js';
import { makeFFT } from './dsp.js';
import { parseWav, writeWav } from './wav.js';
import { findSafeLevel } from './safe.js';
import { peakOverDb } from './panel.js';

const FS = 44100, SECONDS = 10;

export function random(seed = 12345) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

// Pink noise, flat below 2 Hz, RMS 0.1.
export function pink(n = FS * SECONDS, seed = 7) {
  let size = 1; while (size < n) size *= 2;
  const re = new Float64Array(size), im = new Float64Array(size), rnd = random(seed);
  for (let k = 0; k <= size / 2; k++) {
    const amp = 1 / Math.sqrt(Math.max((k * FS) / size, 2));
    const phase = k === 0 || k === size / 2 ? 0 : 2 * Math.PI * rnd();
    re[k] = amp * Math.cos(phase); im[k] = amp * Math.sin(phase);
    if (k > 0 && k < size / 2) { re[size - k] = re[k]; im[size - k] = -im[k]; }
  }
  makeFFT(size)(re, im, true);
  let e = 0; for (let i = 0; i < n; i++) e += re[i] * re[i];
  const scale = 0.1 / Math.sqrt(e / n);
  return Float32Array.from({ length: n }, (_, i) => re[i] * scale);
}

export function pad() {
  const noise = pink();
  return noise.map((p, i) => {
    const t = i / FS;
    let v = 0.3 * p;
    for (const f of [110, 164.8, 220, 277.2, 329.6, 440, 659]) v += 0.06 * Math.sin(2 * Math.PI * f * t + f) * (1 + 0.5 * Math.sin(2 * Math.PI * 0.2 * t + f));
    return v;
  });
}

function measure(x, y) {
  const d = makeDetector(FS, 1);
  d.push([x], [y]);
  const r = d.finish();
  const frames = r.frameNmr.slice(3, -3);
  const sorted = [...frames].sort((a, b) => a - b), mid = sorted.length >> 1;
  const start = 3 * 1024, end = x.length - 3 * 1024;
  return {
    max: sorted[sorted.length - 1],
    median: sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2,
    bad: frames.some((v) => !Number.isFinite(v)),
    artifacts: r.regions.filter((g) => g.type === 'artifact' && g.end > start && g.start < end).length,
  };
}

export async function runWorkerTests(engine, report, status) {
  const row = (name, expected, measured, pass) => report({ name, expected, measured, pass });
  const guard = async (name, expected, fn) => { try { await fn(); } catch (e) { row(name, expected, `error: ${e.message}`, false); } };

  await guard('FFT calibration', '93.8 dB ± 0.2', () => {
    const t = makeTables(FS), bin = Math.round((1000 * N) / FS);
    // A 1 kHz full-scale sine (the spec's test tone, not moved to a bin centre).
    const x = Float32Array.from({ length: N }, (_, i) => Math.sin((2 * Math.PI * 1000 * i) / FS));
    const X = new Float64Array(t.bins);
    magnitudes(t, x, 0, X, new Float64Array(N), new Float64Array(N));
    const total = 10 * Math.log10(X.reduce((s, v) => s + v * v * t.G, 0));
    row('1 kHz full-scale sine, all bins', '93.8 dB ± 0.2', `${total.toFixed(3)} dB (nearest bin ${bin})`, Math.abs(total - 93.8) <= 0.2);
  });

  await guard('Delay recovery', '1000 samples', () => {
    const x = pink(FS * 4, 99);
    const y = new Float32Array(x.length + 1000);
    y.set(x, 1000);
    const m = measureDelay([x], [y], 0);
    row('Known 1000-sample delay', 'exactly 1000', `${m.delay} samples`, m.delay === 1000);
  });

  const signals = [['Pink', pink()], ['Pad', pad()]];
  const codecCases = [
    ['mp3-64', [2, 5], false], ['mp3-128', [-9, -5], true], ['mp3-320', [-30, -25], true],
    ['opus-48', [2, 4], false], ['opus-160', [-13, -9], true],
  ];
  for (const [name, x] of signals) {
    status(`Testing ${name}`);
    const same = measure(x, x);
    row(`${name}: x vs x`, 'max < -100 dB', `max ${same.max.toFixed(1)} dB`, same.max < -100 && !same.bad);
    const r = measure(x, x.map((v) => Math.round(v * 8388608) / 8388608));
    row(`${name}: x vs 24-bit`, 'max < -70 dB', `max ${r.max.toFixed(1)} dB`, r.max < -70 && !r.bad);
    const low = measure(x, x.map((v) => v * 10 ** (-0.5 / 20)));
    row(`${name}: x vs -0.5 dB`, 'median -18 ± 1', `median ${low.median.toFixed(2)} dB`, Math.abs(low.median + 18) <= 1);
    for (const [id, [lo, hi], noFlags] of codecCases) {
      const codec = codecById(id), label = `${name}: ${codec.name} mono ${codec.bitrate}`;
      const expected = `median ${lo} to ${hi} dB${noFlags ? ', no artifact regions' : ''}`;
      status(`Testing ${label}`);
      await guard(label, expected, async () => {
        const bytes = await engine.encode([x], FS, codec);
        const decoded = await engine.decode(bytes, FS, 1, codec);
        const { delay } = measureDelay([x], decoded, 0);
        const m = measure(x, aligned(decoded, delay, 0, x.length)[0]);
        row(label, expected, `median ${m.median.toFixed(2)} dB, ${noFlags ? `${m.artifacts} artifact regions, ` : ''}delay ${delay}`,
          m.median >= lo && m.median <= hi && !m.bad && (!noFlags || m.artifacts === 0));
      });
    }
  }

  await guard('Lost high-frequency bandwidth', 'no flags', () => {
    const x = pink(), size = 1 << 19, re = new Float64Array(size), im = new Float64Array(size), fft = makeFFT(size);
    re.set(x); fft(re, im);
    for (let k = Math.round((15000 * size) / FS); k <= size / 2; k++) { re[k] = im[k] = 0; if (k < size / 2) re[size - k] = im[size - k] = 0; }
    fft(re, im, true);
    const m = measure(x, x.map((_, i) => re[i] / size));
    row('Lost bandwidth above 15 kHz', 'no artifact regions', `${m.artifacts} artifact regions`, m.artifacts === 0);
  });

  await guard('Stereo level invariance', 'median NMR spread ≤ 1.5 dB; no overload at -5 or -10 dB', async () => {
    const left = pink(FS * SECONDS, 31), right = pink(FS * SECONDS, 97);
    const levels = [];
    for (const db of [0, -5, -10]) {
      const gain = 10 ** (db / 20);
      const file = new File([writeWav([left.map((v) => v * gain), right.map((v) => v * gain)], FS)], `level-${db}.wav`);
      const info = await parseWav(file);
      const result = await analyzeCodec(engine, file, info, codecById('mp3-128'));
      const sorted = [...result.frameNmr.slice(3, -3)].sort((a, b) => a - b), mid = sorted.length >> 1;
      const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
      const overloads = result.regions.filter((r) => r.type === 'overload').length;
      levels.push({ db, median, overloads });
    }
    const spread = Math.max(...levels.map((x) => x.median)) - Math.min(...levels.map((x) => x.median));
    const lowerNoOverload = levels.slice(1).every((x) => x.overloads === 0);
    const measured = `${levels.map((x) => `${x.db} dB: ${x.median.toFixed(2)} dB median, ${x.overloads} overloads`).join('; ')}; spread ${spread.toFixed(2)} dB`;
    row('Stereo level invariance', 'median NMR spread ≤ 1.5 dB; no overload at -5 or -10 dB', measured, spread <= 1.5 && lowerNoOverload);
  });

  await guard('Find safe level', 're-encoded file at or below 0 dBTP', async () => {
    status('Testing Find safe level');
    const codec = codecById('mp3-128'), signal = loudSignal();
    const analyze = async (gain) => {
      const file = new Blob([writeWav([signal.map((v) => v * gain)], FS)]); // 32-bit float: the gain is exact
      const info = await parseWav(file);
      return { file, info, result: await analyzeCodec(engine, file, info, codec) };
    };
    const full = await analyze(1), before = peakOverDb(full.result);
    const { db, passes } = await findSafeLevel(engine, full.file, full.info, codec, before);
    // Checked with the normal analysis, not with the search's own measurement.
    const after = db === null ? Infinity : peakOverDb((await analyze(10 ** (-db / 20))).result);
    row('After Find safe level', 're-encoded file at or below 0 dBTP',
      `peak before ${before.toFixed(2)} dB over; lowered ${db} dB in ${passes} pass(es); over afterwards ${after.toFixed(2)} dB`, before > 0 && after === 0);
  });

  await guard('20-minute stereo file', 'completes', async () => {
    status('Testing a 20-minute stereo file');
    const started = performance.now();
    const minute = pink(FS * 60, 3), other = pink(FS * 60, 4);
    const one = writeWav([minute, other], FS, 16);
    const header = one.slice(0, 44), body = one.subarray(44);
    const view = new DataView(header.buffer);
    view.setUint32(4, 36 + body.length * 20, true); view.setUint32(40, body.length * 20, true);
    const file = new Blob([header, ...Array(20).fill(body)]);
    const info = await parseWav(file);
    const result = await analyzeCodec(engine, file, info, codecById('mp3-128'), (p) => status(`20-minute file: ${Math.round(p * 100)}%`));
    const ok = result.segments.length === segmentCount(info) && result.segments.length === 20 && result.frameNmr.every(Number.isFinite);
    row('20-minute stereo file', 'completes without a crash', `${(info.frames / FS / 60).toFixed(0)} min, ${result.segments.length} segments, ${Math.round((performance.now() - started) / 1000)} s`, ok);
  });
}

// Hard-clipped noise between quiet stretches: its decoded peaks exceed full scale.
function loudSignal(seed = 21) {
  return pink(FS * 12, seed).map((v, i) => (i > 4 * FS && i < 5 * FS ? Math.max(-0.999, Math.min(0.999, v * 12)) : v * 0.5));
}

// The live panel: overs light and agreement with the stored results.
async function panelTests(app, report, status) {
  const { state, player, analyze, playAt } = app;
  const row = (name, expected, measured, pass) => report({ name, expected, measured, pass });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (id) => document.getElementById(id);
  const on = (node) => node.classList.contains('on');
  const load = async (gain) => {
    await analyze(new File([writeWav([21, 22].map((seed) => loudSignal(seed).map((v) => v * gain)), FS)], 'panel-test.wav'), ['mp3-128']);
    for (let i = 0; i < 100 && (player.store.busy || player.store.plan().next); i++) await wait(100);
    return state.results['mp3-128'];
  };
  // Jumps the way a click on the waveform does, then stops there.
  const jump = async (pos) => { $('over-light').click(); playAt('mp3-128', pos); player.pause(); await wait(250); };
  // Plays across the loud stretch and notes whether the overs light ever came on.
  const playThrough = async () => {
    $('over-light').click(); playAt('mp3-128', FS * 3.8);
    let lit = false;
    for (let i = 0; i < 40; i++) { await wait(50); lit ||= on($('over-light')); }
    player.pause();
    return lit;
  };

  status('Testing the live panel');
  let result = await load(1);
  const loudPeak = peakOverDb(result), loudLit = await playThrough();
  row('Overs light: peak over 0 dBTP', 'light on', `peak ${loudPeak.toFixed(2)} dB over, light ${loudLit ? 'on' : 'off'}`, loudPeak > 0 && loudLit);

  const first = result.overDb.findIndex((v) => v > 0);
  const flagged = result.lights.findIndex((v) => v > 0);
  const places = [FS, FS * 4.5, FS * 9, (first + 0.5) * result.overWindow, (flagged + 1) * 1024].map(Math.round);
  const wrong = [];
  for (const pos of places) {
    await jump(pos);
    const at = player.position();
    const bits = result.lights[Math.max(0, Math.min(result.lights.length - 1, Math.floor((at - 512) / 1024)))];
    const over = result.overDb[Math.floor(at / result.overWindow)];
    const shown = [...document.querySelectorAll('#mask-bands .light')].reduce((m, n, i) => m | (on(n) << i), 0);
    const width = parseFloat($('over-bar').style.width);
    if (Math.abs(at - pos) > FS / 5 || shown !== bits || on($('mask-main')) !== bits > 0 || on($('over-light')) !== over > 0 || Math.abs(width - 100 * Math.min(1, over / 9)) > 0.1)
      wrong.push(`${(pos / FS).toFixed(2)} s`);
  }
  row('Masking lights and overs after a jump', 'match stored results', flagged < 0 ? 'no masking light in the test signal' : wrong.length ? `differ at ${wrong.join(', ')}` : `match at ${places.length} places, masking lights included`, flagged >= 0 && !wrong.length);

  result = await load(10 ** (-10 / 20));
  const quietPeak = peakOverDb(result), quietLit = await playThrough();
  row('Overs light: same signal 10 dB lower', 'light off', `peak ${quietPeak.toFixed(2)} dB over, light ${quietLit ? 'on' : 'off'}`, quietPeak === 0 && !quietLit);
}

// Click-to-listen and export tests. Run on the page, with a test file that is sure to be flagged.
export async function runUiTests(app, report, status) {
  // These checks are defined for a 1 s lead-in: use it for the test, then give the user's setting back.
  const lead = document.getElementById('lead'), chosen = lead.value;
  lead.value = '1';
  try {
    await listenerTests(app, report, status);
    await panelTests(app, report, status);
  } finally {
    lead.value = chosen;
  }
}

async function listenerTests(app, report, status) {
  const { state, player, analyze, exportCsv, exportHtml } = app;
  const row = (name, expected, measured, pass) => report({ name, expected, measured, pass });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  status('Preparing the listening test');
  const noise = pink(FS * 12, 21);
  // Hard-clipped noise between quiet stretches: its decoded peaks exceed full scale.
  const signal = noise.map((v, i) => (i > 4 * FS && i < 5 * FS ? Math.max(-0.999, Math.min(0.999, v * 12)) : v * 0.5));
  await analyze(new File([writeWav([signal], FS, 16)], 'self-test.wav'), ['mp3-128']);
  for (let i = 0; i < 100 && (player.store.busy || player.store.plan().next); i++) await wait(100);
  const region = state.results['mp3-128'].regions[0];
  if (!region) return row('Click starts playback', 'a flagged region to click', 'no region was flagged', false);
  // The app opens the audio output when a file loads. Wait for the system to finish opening it.
  const opening = performance.now();
  while (player.ctx.currentTime < 0.2 && performance.now() - opening < 8000) await wait(50);

  for (const [name, selector] of [['waveform', '#lanes .mark'], ['region list', '#list .item']]) {
    player.pause(); player.cursor = FS * 10;
    const target = [...document.querySelectorAll(selector)].find((n) => n.dataset.key === region.key);
    const clicked = performance.now();
    target.click();
    const moved = player.cursor, expected = Math.max(0, region.start - FS);
    let level = 0, took = Infinity;
    while (performance.now() - clicked < 1500) {
      await wait(10);
      level = player.level();
      if (level > 0.001) { took = performance.now() - clicked; break; }
    }
    row(`Click on ${name}`, 'cursor to 1 s before, audible within 0.5 s',
      `cursor ${(moved / FS).toFixed(2)} s, ${Number.isFinite(took) ? `sound after ${Math.round(took)} ms` : 'no sound'}`,
      moved === expected && player.playing && level > 0.001 && took <= 500);
  }
  player.pause();

  const attributes = [...document.querySelectorAll('#listener [title], #listener [aria-label]')].map((n) => `${n.title || ''} ${n.getAttribute('aria-label') || ''}`);
  const shown = [document.getElementById('listener').textContent, ...attributes].join(' ');
  const banned = /\bdB(FS|TP)?\b|\bNMR\b|\bLUFS\b|severity|\b\d+\s+(flags?|regions?|issues?)\b/i;
  for (const [name, text] of [['listener view', shown], ['CSV export', exportCsv()], ['HTML export', exportHtml()]]) {
    const found = text.replace(/url\(data:font\/woff2;base64,[^)]*\)/g, '').match(banned); // font bytes are not wording
    row(`No amounts, severity or flag count: ${name}`, 'none', found ? `found "${found[0]}"` : 'none', !found);
  }
}
