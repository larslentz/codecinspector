// Runs as a Blob-URL worker. The FFmpeg core script is prepended by the build.
import { parseWav, readFrames } from './wav.js';
import { makeEngine, codecById, aligned, segmentBounds, AlignmentError, SEGMENT_SECONDS } from './encode.js';
import { analyzeCodec } from './analyze.js';
import { runWorkerTests } from './selftest.js';

let engine = null;
const cache = new Map(); // decoded core segments, newest last

async function waveform(file, info) {
  const bucket = 1024, total = Math.ceil(info.frames / bucket);
  const peaks = new Float32Array(total * 2);
  for (let b = 0; b < total; b += 512) {
    const from = b * bucket, data = await readFrames(file, info, from, Math.min(info.frames, from + 512 * bucket));
    for (let k = 0; k < 512 && b + k < total; k++) {
      let lo = 0, hi = 0;
      for (const c of data) for (let i = k * bucket; i < Math.min(c.length, (k + 1) * bucket); i++) { if (c[i] < lo) lo = c[i]; if (c[i] > hi) hi = c[i]; }
      peaks[(b + k) * 2] = lo; peaks[(b + k) * 2 + 1] = hi;
    }
  }
  return peaks;
}

const handlers = {
  async analyze({ file, codecs }) {
    postMessage({ type: 'stage', text: 'Reading WAV metadata' });
    const info = await parseWav(file);
    postMessage({ type: 'stage', text: 'Building waveform' });
    const peaks = await waveform(file, info);
    postMessage({ type: 'info', info, peaks }, [peaks.buffer]);
    postMessage({ type: 'stage', text: 'Loading audio engine' });
    await engine.prepare();
    for (let i = 0; i < codecs.length; i++) {
      const codec = codecById(codecs[i]);
      try {
        const result = await analyzeCodec(engine, file, info, codec, (p) => postMessage({ type: 'progress', codec: codec.id, value: (i + p) / codecs.length }));
        delete result.frameNmr; delete result.frameBand;
        postMessage({ type: 'codec', codec: codec.id, result }, result.segments.map((s) => s.bytes.buffer));
      } catch (e) {
        postMessage({ type: 'codec', codec: codec.id, error: e.message, alignment: e instanceof AlignmentError });
      }
    }
    postMessage({ type: 'done' });
  },

  // Decodes [from, to) of one codec, with the matching original, for playback.
  async clip({ id, file, info, codec, segments, from, to }) {
    const size = SEGMENT_SECONDS * info.sampleRate;
    const orig = await readFrames(file, info, from, to);
    const dec = orig.map(() => new Float32Array(to - from));
    for (let i = Math.floor(from / size); i * size < to; i++) {
      const s = segmentBounds(info, i), key = `${codec.key}:${i}`;
      let core = cache.get(key);
      if (!core) {
        const seg = segments[i];
        const pcm = await engine.decode(seg.bytes, info.sampleRate, info.channels, codecById(codec.id));
        core = aligned(pcm, seg.delay, s.start - s.from, s.end - s.start);
        cache.set(key, core);
        while (cache.size > 2) cache.delete(cache.keys().next().value);
      } else { cache.delete(key); cache.set(key, core); }
      const a = Math.max(from, s.start), b = Math.min(to, s.end);
      core.forEach((c, ch) => dec[ch].set(c.subarray(a - s.start, b - s.start), a - from));
    }
    postMessage({ type: 'clip', id, orig, dec }, [...orig, ...dec].map((a) => a.buffer));
  },

  async selftest() {
    await runWorkerTests(engine, (row) => postMessage({ type: 'test', row }), (text) => postMessage({ type: 'status', text }));
    postMessage({ type: 'done' });
  },
};

let chain = Promise.resolve();
onmessage = ({ data }) => {
  if (data.type === 'init') { engine = makeEngine(data.wasm); return; }
  chain = chain.then(() => handlers[data.type](data)).catch((e) => postMessage({ type: 'error', id: data.id, message: e.message || String(e) }));
};
