// Small DSP helpers, all in Float64.
export function makeFFT(n) {
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2), rev = new Uint32Array(n);
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos((2 * Math.PI * i) / n); sin[i] = -Math.sin((2 * Math.PI * i) / n); }
  const bits = Math.log2(n);
  for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); rev[i] = r; }
  return function fft(re, im, inverse = false) {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let size = 2; size <= n; size *= 2) {
      const half = size / 2, step = n / size;
      for (let s = 0; s < n; s += size)
        for (let k = 0; k < half; k++) {
          const wr = cos[k * step], wi = inverse ? -sin[k * step] : sin[k * step];
          const a = s + k, b = a + half;
          const tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        }
    }
  };
}

// Finds the delay d such that y[i + d] matches x[i], by cross-correlation.
// Returns null when the reference is near silence (nothing to line up).
export function findDelay(x, y, preferred = 0, maxLag = 8192) {
  const size = Math.min(1 << 17, x.length);
  let best = 0, bestE = -1;
  for (let s = 0; s + size <= x.length; s += Math.max(1, size >> 1)) {
    let e = 0;
    for (let i = s; i < s + size; i += 4) e += x[i] * x[i];
    if (e > bestE) { bestE = e; best = s; }
  }
  let ex = 0;
  for (let i = best; i < best + size; i++) ex += x[i] * x[i];
  if (ex / size < 1e-8) return null;
  let n = 1; while (n < size + 2 * maxLag) n *= 2;
  const fft = makeFFT(n);
  const ar = new Float64Array(n), ai = new Float64Array(n), br = new Float64Array(n), bi = new Float64Array(n);
  for (let i = 0; i < size; i++) ar[i] = x[best + i];
  const y0 = best - maxLag;
  for (let i = 0; i < size + 2 * maxLag; i++) { const j = y0 + i; if (j >= 0 && j < y.length) br[i] = y[j]; }
  const prefix = new Float64Array(size + 2 * maxLag + 1);
  for (let i = 0; i < size + 2 * maxLag; i++) prefix[i + 1] = prefix[i] + br[i] * br[i];
  fft(ar, ai); fft(br, bi);
  for (let i = 0; i < n; i++) {
    const r = ar[i] * br[i] + ai[i] * bi[i], m = ar[i] * bi[i] - ai[i] * br[i];
    br[i] = r; bi[i] = m;
  }
  fft(br, bi, true);
  const score = new Float64Array(2 * maxLag + 1);
  let top = -Infinity;
  for (let k = 0; k <= 2 * maxLag; k++) {
    const ey = prefix[k + size] - prefix[k];
    score[k] = ey > 0 ? br[k] / n / Math.sqrt(ex * ey) : 0;
    if (score[k] > top) top = score[k];
  }
  // Periodic material has several equal peaks: take the one nearest the expected delay.
  let lag = 0, dist = Infinity;
  for (let k = 0; k <= 2 * maxLag; k++) {
    if (score[k] >= top - 1e-4 && Math.abs(k - maxLag - preferred) < dist) { dist = Math.abs(k - maxLag - preferred); lag = k - maxLag; }
  }
  return { delay: lag, peak: top };
}

// 4x oversampling filter (Kaiser-windowed sinc, 32 taps per phase).
const HALF = 16;
const bessel = (v) => { let s = 1, t = 1; for (let k = 1; k < 30; k++) { t *= (v / (2 * k)) ** 2; s += t; } return s; };
export const TP_PHASES = [1, 2, 3].map((p) => {
  const h = new Float64Array(2 * HALF);
  let sum = 0;
  for (let i = 0; i < 2 * HALF; i++) {
    const t = i - HALF + 1 - p / 4;
    const w = bessel(8 * Math.sqrt(Math.max(0, 1 - (t / HALF) ** 2))) / bessel(8);
    h[i] = (Math.sin(Math.PI * t) / (Math.PI * t)) * w;
    sum += h[i];
  }
  for (let i = 0; i < h.length; i++) h[i] /= sum;
  return h;
});
export const TP_HALF = HALF;

// ITU-R BS.1770 integrated loudness (LUFS) of [from, to).
export function loudness(channels, fs, from = 0, to = channels[0].length) {
  const biquad = (b0, b1, b2, a1, a2) => { let x1 = 0, x2 = 0, y1 = 0, y2 = 0; return (x) => { const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = x; y2 = y1; y1 = y; return y; }; };
  const shelf = () => {
    const K = Math.tan((Math.PI * 1681.974450955533) / fs), Q = 0.7071752369554196;
    const Vh = 10 ** (3.999843853973347 / 20), Vb = Vh ** 0.4996667741545416, a0 = 1 + K / Q + K * K;
    return biquad((Vh + (Vb * K) / Q + K * K) / a0, (2 * (K * K - Vh)) / a0, (Vh - (Vb * K) / Q + K * K) / a0, (2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0);
  };
  const highpass = () => {
    const K = Math.tan((Math.PI * 38.13547087602444) / fs), Q = 0.5003270373238773, a0 = 1 + K / Q + K * K;
    return biquad(1, -2, 1, (2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0);
  };
  const n = to - from, power = new Float64Array(n);
  for (const c of channels) {
    const a = shelf(), b = highpass();
    for (let i = 0; i < n; i++) { const v = b(a(c[from + i])); power[i] += v * v; }
  }
  const block = Math.min(n, Math.round(0.4 * fs)), hop = Math.round(0.1 * fs), blocks = [];
  for (let s = 0; s + block <= n; s += hop) { let e = 0; for (let i = s; i < s + block; i++) e += power[i]; blocks.push(e / block); }
  const lk = (e) => -0.691 + 10 * Math.log10(e);
  const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
  const abs = blocks.filter((e) => e > 0 && lk(e) > -70);
  if (!abs.length) return -Infinity;
  const gate = lk(mean(abs)) - 10;
  return lk(mean(abs.filter((e) => lk(e) > gate)));
}
