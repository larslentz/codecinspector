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
const tables = new Map();
const db10 = (v) => 10 * Math.log10(Math.max(v, 1e-30));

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

  const frameNmr = [], frameDet = [], frameBand = [], hot = new Map();
  let nextFrame = 0;
  const win = Math.round(SETTINGS.overWindowSeconds * fs);
  let nextWindow = 0;
  const overSpans = [], sourceOvers = [];
  const five = Math.round(SETTINGS.onsetWindowSeconds * fs), twenty = Math.round(SETTINGS.onsetHistorySeconds * fs);
  const step = Math.max(1, Math.round(fs / 2000)), rise = 10 ** (SETTINGS.onsetRiseDb / 10);
  let nextOnset = Array(channels).fill(twenty);
  const attackSpans = [];

  const energy = (a, from, to) => { let s = 0; for (let i = from; i < to; i++) s += a[i] * a[i]; return s / (to - from); };

  function frames() {
    for (; nextFrame * HOP + N <= length; nextFrame++) {
      const at = nextFrame * HOP - base;
      let worst = null, det = -Infinity, band = 0;
      const bands = new Set();
      for (let c = 0; c < channels; c++) {
        const r = nmr[c](x[c], y[c], at);
        if (!worst || r.nmr > worst.nmr) worst = { nmr: r.nmr, band: r.band };
        if (r.det > det) { det = r.det; band = r.detBand; }
        if (r.det > SETTINGS.artifactRunDb) for (let b = 0; b < r.cut; b++) if (r.bandNmr[b] > 0) bands.add(b);
      }
      frameNmr.push(worst.nmr); frameDet.push(det); frameBand.push(worst.band);
      if (bands.size) hot.set(nextFrame, [...bands]);
    }
  }

  function truePeak(a, from, to) {
    let peak = 0;
    for (let i = from; i < to; i++) {
      const j = i - base;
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
      let over = 0, src = 0, flagged = false;
      for (let c = 0; c < channels; c++) {
        const po = mayExceed(x[c], from, to) ? truePeak(x[c], from, to) : 0;
        const pd = mayExceed(y[c], from, to) ? truePeak(y[c], from, to) : 0;
        src = Math.max(src, po);
        const dd = 20 * Math.log10(pd || 1e-9), od = 20 * Math.log10(po || 1e-9);
        if (dd > SETTINGS.overCeilingDb && dd >= od + SETTINGS.overMarginDb) { flagged = true; over = Math.max(over, dd); }
      }
      const sourceOver = src > 1;
      if (sourceOver) sourceOvers.push({ start: from, end: to, value: 20 * Math.log10(src), marks: [] });
      if (flagged) overSpans.push({ start: from, end: to, value: over, sourceOver, marks: [{ start: from, end: to }] });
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
            attackSpans.push({ start: at - twenty, end: at + five, value: db10(err), marks: [{ start: at - twenty, end: at }] });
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
    const spans = [];
    for (let i = 0; i < frameDet.length; ) {
      if (!(frameDet[i] > SETTINGS.artifactRunDb)) { i++; continue; }
      let j = i, max = -Infinity;
      for (; j < frameDet.length && frameDet[j] > SETTINGS.artifactRunDb; j++) max = Math.max(max, frameDet[j]);
      if (j - i >= SETTINGS.artifactRunFrames || max > SETTINGS.artifactSingleDb) {
        const marks = [];
        for (let k = i; k < j; k++) marks.push({ start: k * HOP, end: k * HOP + N, bands: hot.get(k) || [] });
        spans.push({ start: i * HOP, end: Math.min(length, (j - 1) * HOP + N), value: max, marks });
      }
      i = j;
    }
    const regions = [
      ...mergeSpans(spans, fs).map((r) => ({ ...r, type: 'artifact' })),
      ...mergeSpans(overSpans, fs).map((r) => ({ ...r, type: 'overload' })),
      ...mergeSpans(attackSpans, fs).map((r) => ({ ...r, type: 'attack' })),
    ].sort((a, b) => a.start - b.start);
    const bandHz = Array.from(t.fc);
    return { regions, sourceOvers: mergeSpans(sourceOvers, fs), frameNmr, frameBand, bandHz };
  }

  return { push, finish };
}
