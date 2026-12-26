// Noise-to-mask ratio with level-dependent spreading and forward masking (spec section 4).
import { makeFFT } from './dsp.js';

export const N = 2048;
export const HOP = 1024;
const STEP = 0.25; // Bark
const toBark = (f) => 7 * Math.asinh(f / 650);
const toHz = (z) => 650 * Math.sinh(z / 7);

export function makeTables(fs) {
  const window = new Float64Array(N);
  let sumW = 0;
  for (let i = 0; i < N; i++) { window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N); sumW += window[i]; }
  const G = 10 ** (92 / 10) / (sumW / 2) ** 2;
  const bins = N / 2 + 1, df = fs / N;
  const WG = new Float64Array(bins);
  for (let k = 1; k < bins; k++) {
    const fk = Math.max(k * df, 1) / 1000;
    const dB = -0.6 * 3.64 * fk ** -0.8 + 6.5 * Math.exp(-0.6 * (fk - 3.3) ** 2) - 0.001 * fk ** 3.6;
    WG[k] = 10 ** (dB / 10) * G;
  }
  const z0 = toBark(80), z1 = toBark(18000);
  const B = Math.ceil((z1 - z0) / STEP);
  const zc = new Float64Array(B), fc = new Float64Array(B), overlap = [];
  for (let b = 0; b < B; b++) {
    const lo = z0 + b * STEP, hi = Math.min(z1, lo + STEP);
    zc[b] = (lo + hi) / 2; fc[b] = toHz(zc[b]);
    const fl = toHz(lo), fh = toHz(hi), list = [];
    for (let k = Math.max(0, Math.floor(fl / df - 0.5)); k < bins && (k - 0.5) * df < fh; k++) {
      const share = (Math.min(fh, (k + 0.5) * df) - Math.max(fl, (k - 0.5) * df)) / df;
      if (share > 0) list.push([k, share]);
    }
    overlap.push({ first: list[0][0], share: Float64Array.from(list, (e) => e[1]) });
  }
  const Ein = new Float64Array(B), decay = new Float64Array(B), offset = new Float64Array(B);
  for (let b = 0; b < B; b++) {
    Ein[b] = 10 ** (0.4 * 0.364 * (fc[b] / 1000) ** -0.8);
    const tau = 0.008 + (100 / fc[b]) * (0.030 - 0.008);
    decay[b] = Math.exp(-HOP / (fs * tau));
    offset[b] = 10 ** ((zc[b] <= 12 ? 3 : 0.25 * zc[b]) / 10);
  }
  // Downward slope (27 dB/Bark) does not depend on level.
  const down = Array.from({ length: B }, (_, j) => Float64Array.from({ length: j }, (_, b) => 10 ** ((27 * (zc[b] - zc[j])) / 10)));
  return { fs, window, G, bins, df, WG, B, zc, fc, overlap, Ein, decay, offset, down, fft: makeFFT(N) };
}

export function magnitudes(t, x, start, out, re, im) {
  for (let i = 0; i < N; i++) { re[i] = x[start + i] * t.window[i]; im[i] = 0; }
  t.fft(re, im);
  for (let k = 0; k < t.bins; k++) out[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
}

function bandSum(t, power, out) {
  for (let b = 0; b < t.B; b++) {
    const { first, share } = t.overlap[b];
    let s = 0;
    for (let i = 0; i < share.length; i++) s += power[first + i] * share[i];
    out[b] = s;
  }
}

// One channel's analyzer. P (time smoothing) stays continuous for as long as it lives.
export function makeChannelNmr(t) {
  const { B, bins } = t;
  const re = new Float64Array(N), im = new Float64Array(N), X = new Float64Array(bins), Y = new Float64Array(bins);
  const power = new Float64Array(bins);
  const Ex = new Float64Array(B), Ey = new Float64Array(B), E = new Float64Array(B), S = new Float64Array(B);
  const P = new Float64Array(B), Pn = new Float64Array(B), g = new Float64Array(B), nmr = new Float64Array(B);

  return function frame(x, y, start) {
    magnitudes(t, x, start, X, re, im);
    magnitudes(t, y, start, Y, re, im);
    for (let k = 0; k < bins; k++) power[k] = X[k] * X[k] * t.WG[k];
    bandSum(t, power, Ex);
    for (let k = 0; k < bins; k++) power[k] = Y[k] * Y[k] * t.WG[k];
    bandSum(t, power, Ey);
    for (let k = 0; k < bins; k++) { const d = X[k] - Y[k]; power[k] = d * d * t.WG[k]; }
    bandSum(t, power, Pn);

    for (let b = 0; b < B; b++) { E[b] = Ex[b] + t.Ein[b]; S[b] = 0; }
    for (let j = 0; j < B; j++) {
      const Su = Math.min(-24 - 230 / t.fc[j] + 0.2 * 10 * Math.log10(E[j]), -4);
      const down = t.down[j];
      let sum = 0;
      for (let b = 0; b < j; b++) sum += g[b] = down[b];
      // Evenly spaced bands give a geometric series; the truncated last band is computed directly.
      const ratio = 10 ** ((Su * STEP) / 10);
      for (let b = j, v = 1; b < B - 1; b++, v *= ratio) sum += g[b] = v;
      sum += g[B - 1] = 10 ** ((Su * (t.zc[B - 1] - t.zc[j])) / 10);
      const scale = E[j] / sum;
      for (let b = 0; b < B; b++) S[b] += g[b] * scale;
    }
    let max = -Infinity, band = 0;
    for (let b = 0; b < B; b++) {
      P[b] = t.decay[b] * P[b] + (1 - t.decay[b]) * S[b];
      const mask = Math.max(P[b], S[b]) / t.offset[b];
      nmr[b] = 10 * Math.log10(Math.max(Pn[b], 1e-12) / mask);
      if (nmr[b] > max) { max = nmr[b]; band = b; }
    }

    // Detection only: top-end bands the codec simply removed are lost bandwidth, not distortion.
    let cut = B;
    while (cut > 0 && t.fc[cut - 1] > 10000 && (Ey[cut - 1] <= 0.25 * Ex[cut - 1] || (Ex[cut - 1] < t.Ein[cut - 1] && Ey[cut - 1] < t.Ein[cut - 1]))) cut--;
    if (cut < B) cut = Math.max(0, cut - 1); // the filter's transition band
    let det = -Infinity, detBand = 0;
    for (let b = 0; b < cut; b++) if (nmr[b] > det) { det = nmr[b]; detBand = b; }
    return { nmr: max, band, det, detBand, bandNmr: nmr, cut };
  };
}
