// Streaming detection of the three kinds of flags (spec section 5).
import { N, HOP, makeTables, makeChannelNmr } from './nmr.js';
import { TP_PHASES, TP_HALF } from './dsp.js';

export const SETTINGS = {
  artifactRunDb: 0, artifactRunFrames: 2, artifactSingleDb: 6,
  overWindowSeconds: 0.05, overCeilingDb: 0, overMarginDb: 0.1,
  onsetRiseDb: 12, onsetWindowSeconds: 0.005, onsetHistorySeconds: 0.02, attackFloorDb: -70,
  mergeSeconds: 0.25,
};
export const DESCRIPTIONS = {
  artifact: 'Possible encoding artifact',
  overload: 'Possible overload',
  attack: 'Possible softened attack (experimental)',
};
// How far over its threshold a moment has to be for the playback lamp to reach full brightness.
const LAMP_FULL_DB = { artifact: 12, overload: 3, attack: 12 };
const lamp = (type, excess) => Math.max(0, Math.min(1, excess / LAMP_FULL_DB[type]));
const tables = new Map();
// The nine masking lights: equal-width Bark ranges from 80 Hz to 16 kHz.
const bark = (f) => 7 * Math.asinh(f / 650);
const LIGHT_LOW = bark(80), LIGHT_STEP = (bark(16000) - LIGHT_LOW) / 9;
export const LIGHT_EDGES_HZ = Array.from({ length: 10 }, (_, i) => 650 * Math.sinh((LIGHT_LOW + i * LIGHT_STEP) / 7));

export function truePeak(a, from, to) {
  let peak = 0;
  for (let j = from; j < to; j++) {
    const s = Math.abs(a[j]);
    if (s > peak) peak = s;
    for (const h of TP_PHASES) {
      let v = 0;
      for (let k = 0; k < 2 * TP_HALF; k++) { const m = j - TP_HALF + 1 + k; if (m >= 0 && m < a.length) v += a[m] * h[k]; }
      if (Math.abs(v) > peak) peak = Math.abs(v);
    }
  }
  return peak;
}
const db10 = (v) => 10 * Math.log10(Math.max(v, 1e-30));

const CUTOFF_DROP_DB = 3, CUTOFF_TOP_HZ = 18000;
export const LONG_SECONDS = 30;
const SPOT_SECONDS = 10, SPOT_APART_SECONDS = 20, SPOT_COUNT = 5;

// Lowest frequency above which the long-term decoded power stays more than 3 dB under the
// original all the way to 18 kHz, or null when there is none.
export function findCutoff(original, decoded, df) {
  const top = Math.min(original.length - 1, Math.floor(CUTOFF_TOP_HZ / df)), ratio = 10 ** (-CUTOFF_DROP_DB / 10);
  let k = top;
  while (k > 0 && decoded[k] < original[k] * ratio) k--;
  return k === top ? null : (k + 1) * df;
}

// Up to five 10 s windows inside a long region: highest average NMR first, starts at least
// 20 s apart, returned in time order.
function startingSpots(region, frameDet, fs) {
  const length = SPOT_SECONDS * fs, count = Math.round(length / HOP), sum = [0];
  for (const v of frameDet) sum.push(sum[sum.length - 1] + Math.max(v, -300));
  const windows = [];
  for (let k = Math.ceil(region.start / HOP); k + count <= frameDet.length && k * HOP + length <= region.end; k++)
    windows.push({ start: k * HOP, mean: (sum[k + count] - sum[k]) / count });
  windows.sort((a, b) => b.mean - a.mean || a.start - b.start);
  const chosen = [];
  for (const w of windows) {
    if (chosen.length === SPOT_COUNT) break;
    if (chosen.every((c) => Math.abs(c.start - w.start) >= SPOT_APART_SECONDS * fs)) chosen.push(w);
  }
  return chosen.sort((a, b) => a.start - b.start).map((w) => ({ start: w.start, end: w.start + length }));
}

// Merge spans of the same type that are less than 250 ms apart.
export function mergeSpans(spans, fs) {
  const gap = SETTINGS.mergeSeconds * fs, out = [];
  for (const s of [...spans].sort((a, b) => a.start - b.start)) {
    const last = out[out.length - 1];
    if (last && s.start - last.end < gap) {
      last.end = Math.max(last.end, s.end);
      last.value = Math.max(last.value, s.value);
      last.marks.push(...s.marks);
      last.sourceOver ||= s.sourceOver;
    } else out.push({ ...s, marks: [...s.marks] });
  }
  return out;
}

export function makeDetector(fs, channels) {
  if (!tables.has(fs)) tables.set(fs, makeTables(fs));
  const t = tables.get(fs);
  const nmr = Array.from({ length: channels }, () => makeChannelNmr(t));
  let base = 0, length = 0;
  const x = Array.from({ length: channels }, () => new Float32Array(0));
  const y = Array.from({ length: channels }, () => new Float32Array(0));

  const frameNmr = [], frameBand = [], frameBands = []; // frameBands: worst channel's NMR per band
  const longX = new Float64Array(t.bins), longY = new Float64Array(t.bins); // long-term power spectra
  let nextFrame = 0;
  const win = Math.round(SETTINGS.overWindowSeconds * fs);
  let nextWindow = 0;
  const overSpans = [], sourceOvers = [];
  const overDb = [], sourceOver50 = []; // per 50 ms window: decoded dB over full scale, and whether the original is over
  const five = Math.round(SETTINGS.onsetWindowSeconds * fs), twenty = Math.round(SETTINGS.onsetHistorySeconds * fs);
  const step = Math.max(1, Math.round(fs / 2000)), rise = 10 ** (SETTINGS.onsetRiseDb / 10);
  let nextOnset = Array(channels).fill(twenty);
  const attackSpans = [];

  const energy = (a, from, to) => { let s = 0; for (let i = from; i < to; i++) s += a[i] * a[i]; return s / (to - from); };

  function frames() {
    for (; nextFrame * HOP + N <= length; nextFrame++) {
      const at = nextFrame * HOP - base;
      let worst = null;
      const bands = new Float32Array(t.B).fill(-Infinity);
      for (let c = 0; c < channels; c++) {
        const r = nmr[c](x[c], y[c], at);
        if (!worst || r.nmr > worst.nmr) worst = { nmr: r.nmr, band: r.band };
        for (let b = 0; b < t.B; b++) if (r.bandNmr[b] > bands[b]) bands[b] = r.bandNmr[b];
        for (let k = 0; k < t.bins; k++) { longX[k] += r.X[k] * r.X[k]; longY[k] += r.Y[k] * r.Y[k]; }
      }
      frameNmr.push(worst.nmr); frameBand.push(worst.band); frameBands.push(bands);
    }
  }

  // Cheap bound: skip the filter when no window sample could push the true peak past full scale.
  function mayExceed(a, from, to) {
    for (let j = Math.max(0, from - base - TP_HALF); j < Math.min(a.length, to - base + TP_HALF); j++)
      if (Math.abs(a[j]) > 0.3) return true;
    return false;
  }

  function overs(final) {
    for (;;) {
      const from = nextWindow * win, to = Math.min(from + win, length);
      if (from >= length || (!final && from + win + TP_HALF > length)) return;
      nextWindow++;
      let over = 0, src = 0, flagged = false, peak = 0;
      for (let c = 0; c < channels; c++) {
        const po = mayExceed(x[c], from, to) ? truePeak(x[c], from - base, to - base) : 0;
        const pd = mayExceed(y[c], from, to) ? truePeak(y[c], from - base, to - base) : 0;
        src = Math.max(src, po);
        peak = Math.max(peak, pd);
        const dd = 20 * Math.log10(pd || 1e-9), od = 20 * Math.log10(po || 1e-9);
        if (dd > SETTINGS.overCeilingDb && dd >= od + SETTINGS.overMarginDb) { flagged = true; over = Math.max(over, dd); }
      }
      const sourceOver = src > 1;
      overDb.push(peak > 1 ? 20 * Math.log10(peak) : 0); sourceOver50.push(sourceOver ? 1 : 0);
      if (sourceOver) sourceOvers.push({ start: from, end: to, value: 20 * Math.log10(src), marks: [] });
      if (flagged) overSpans.push({ start: from, end: to, value: over, sourceOver, marks: [{ start: from, end: to, level: lamp('overload', over - SETTINGS.overCeilingDb) }] });
    }
  }

  function attacks(final) {
    for (let c = 0; c < channels; c++) {
      const a = x[c], d = y[c];
      const limit = length - (final ? five : 3 * five);
      let p = nextOnset[c];
      while (p <= limit) {
        const j = p - base;
        const ratio = (q) => energy(a, q, q + five) / Math.max(energy(a, q - twenty, q), 1e-12);
        if (energy(a, j, j + five) < 1e-9 || ratio(j) < rise) { p += step; continue; }
        // The onset is where the rise is sharpest.
        let onset = j, best = 0;
        for (let q = j; q <= j + five + step && q + five <= a.length; q += Math.max(1, step >> 2)) { const r = ratio(q); if (r > best) { best = r; onset = q; } }
        const from = onset - twenty, to = onset - five;
        if (from >= 0) {
          let err = 0;
          for (let i = from; i < to; i++) { const e = d[i] - a[i]; err += e * e; }
          err /= to - from;
          if (err > energy(a, from, to) && db10(err) > SETTINGS.attackFloorDb) {
            const at = onset + base;
            attackSpans.push({ start: at - twenty, end: at + five, value: db10(err), marks: [{ start: at - twenty, end: at, level: lamp('attack', db10(err) - db10(energy(a, from, to))) }] });
          }
        }
        p = onset + base + twenty;
      }
      nextOnset[c] = p;
    }
  }

  function push(xs, ys) {
    const n = xs[0].length;
    const keepFrom = Math.max(base, Math.min(nextFrame * HOP, nextWindow * win - TP_HALF, ...nextOnset.map((p) => p - twenty - step)));
    for (let c = 0; c < channels; c++) {
      for (const [store, add] of [[x, xs[c]], [y, ys[c]]]) {
        const old = store[c].subarray(keepFrom - base);
        const next = new Float32Array(old.length + n);
        next.set(old); next.set(add, old.length);
        store[c] = next;
      }
    }
    base = keepFrom; length += n;
    frames(); overs(false); attacks(false);
  }

  function finish() {
    overs(true); attacks(true);
    // Flagging only looks at bands lying wholly below the codec's cutoff.
    const cutoff = findCutoff(longX, longY, t.df);
    let used = t.B;
    while (cutoff !== null && used > 0 && t.upper[used - 1] > cutoff) used--;
    const frameDet = frameBands.map((bands) => { let max = -Infinity; for (let b = 0; b < used; b++) if (bands[b] > max) max = bands[b]; return max; });
    const hot = (k) => { const list = []; for (let b = 0; b < used; b++) if (frameBands[k][b] > 0) list.push(b); return list; };
    // One bit per light and frame: set when any band in its range, below the cutoff, is above 0 dB.
    const lights = Uint16Array.from(frameBands, (bands) => {
      let bits = 0;
      for (let b = 0; b < used; b++) {
        const i = Math.floor((t.zc[b] - LIGHT_LOW) / LIGHT_STEP);
        if (i >= 0 && i < 9 && bands[b] > 0) bits |= 1 << i;
      }
      return bits;
    });
    const spans = [];
    for (let i = 0; i < frameDet.length; ) {
      if (!(frameDet[i] > SETTINGS.artifactRunDb)) { i++; continue; }
      let j = i, max = -Infinity;
      for (; j < frameDet.length && frameDet[j] > SETTINGS.artifactRunDb; j++) max = Math.max(max, frameDet[j]);
      if (j - i >= SETTINGS.artifactRunFrames || max > SETTINGS.artifactSingleDb) {
        const marks = [];
        for (let k = i; k < j; k++) marks.push({ start: k * HOP, end: k * HOP + N, bands: hot(k), level: lamp('artifact', frameDet[k] - SETTINGS.artifactRunDb) });
        spans.push({ start: i * HOP, end: Math.min(length, (j - 1) * HOP + N), value: max, marks });
      }
      i = j;
    }
    const regions = [
      ...mergeSpans(spans, fs).map((r) => ({ ...r, type: 'artifact' })),
      ...mergeSpans(overSpans, fs).map((r) => ({ ...r, type: 'overload' })),
      ...mergeSpans(attackSpans, fs).map((r) => ({ ...r, type: 'attack' })),
    ].sort((a, b) => a.start - b.start);
    for (const r of regions) if (r.end - r.start > LONG_SECONDS * fs) r.spots = startingSpots(r, frameDet, fs);
    const bandHz = Array.from(t.fc);
    return { regions, sourceOvers: mergeSpans(sourceOvers, fs), frameNmr, frameBand, bandHz, cutoff,
      lights, overDb: Float32Array.from(overDb), sourceOver: Uint8Array.from(sourceOver50), overWindow: win };
  }

  return { push, finish };
}
