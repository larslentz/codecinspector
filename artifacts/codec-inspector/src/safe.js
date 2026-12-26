// "Find safe level": how much quieter the input must be for the decoded file to stay at or below 0 dBTP.
// The source file is only read; the gain is applied to the copy handed to the encoder.
import { readFrames } from './wav.js';
import { aligned, measureDelay, segmentBounds, segmentCount } from './encode.js';
import { truePeak } from './detect.js';
import { TP_HALF } from './dsp.js';

const MAX_PASSES = 4, HEADROOM_DB = 0.1;

// Encodes the whole file at `gain` and returns the decoded true peak in dBTP.
export async function decodedPeakDb(engine, file, info, codec, gain, onProgress = () => {}) {
  const count = segmentCount(info);
  let delay = 0, peak = 0;
  for (let i = 0; i < count; i++) {
    onProgress(i / count);
    const s = segmentBounds(info, i);
    const input = await readFrames(file, info, s.from, s.to);
    for (const c of input) for (let k = 0; k < c.length; k++) c[k] *= gain;
    const bytes = await engine.encode(input, info.sampleRate, codec);
    const decoded = await engine.decode(bytes, info.sampleRate, info.channels, codec);
    delay = measureDelay(input, decoded, delay).delay;
    // Keep a few neighbouring samples so the peak filter sees across segment joins.
    const before = Math.min(TP_HALF, s.start), after = Math.min(TP_HALF, info.frames - s.end);
    for (const c of aligned(decoded, delay, s.start - s.from - before, before + s.end - s.start + after))
      peak = Math.max(peak, truePeak(c, before, c.length - after));
  }
  onProgress(1);
  return 20 * Math.log10(peak || 1e-9);
}

// peakDb is the decoded true peak at full level. Returns { db } (null if four passes were not enough).
export async function findSafeLevel(engine, file, info, codec, peakDb, onProgress = () => {}) {
  let db = 0, excess = peakDb;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    // Rounded up to 0.1 dB, so the amount shown is exactly the amount that was tested.
    db = Math.ceil((db + excess + HEADROOM_DB) * 10 - 1e-6) / 10;
    excess = await decodedPeakDb(engine, file, info, codec, 10 ** (-db / 20), (p) => onProgress((pass + p) / MAX_PASSES));
    if (excess <= 0) return { db, passes: pass + 1 };
  }
  return { db: null, passes: MAX_PASSES };
}
