// The analysis pipeline for one codec: segment, encode, decode, align, detect.
import { readFrames } from './wav.js';
import { aligned, measureDelay, segmentBounds, segmentCount } from './encode.js';
import { makeDetector } from './detect.js';

export async function analyzeCodec(engine, file, info, codec, onProgress = () => {}) {
  const fs = info.sampleRate, detector = makeDetector(fs, info.channels), segments = [];
  const count = segmentCount(info);
  let delay = 0;
  for (let i = 0; i < count; i++) {
    const s = segmentBounds(info, i);
    onProgress(i / count);
    const input = await readFrames(file, info, s.from, s.to);
    const bytes = await engine.encode(input, fs, codec);
    onProgress((i + 0.4) / count);
    const decoded = await engine.decode(bytes, fs, info.channels, codec);
    const m = measureDelay(input, decoded, delay);
    delay = m.delay;
    segments.push({ bytes, delay, peak: m.peak });
    const pre = s.start - s.from, n = s.end - s.start;
    onProgress((i + 0.6) / count);
    detector.push(input.map((c) => c.subarray(pre, pre + n)), aligned(decoded, delay, pre, n));
  }
  onProgress(1);
  return { segments, ...detector.finish() };
}
