// Codec table, FFmpeg wasm wrapper, and segment encode / decode / align.
import { findDelay } from './dsp.js';

const mp3 = (k) => ({ id: `mp3-${k}`, name: 'MP3', bitrate: `${k} kbps`, ext: 'mp3', args: ['-c:a', 'libmp3lame', '-b:a', `${k}k`] });
const aac = (k) => ({ id: `aac-${k}`, name: 'AAC-LC', bitrate: `${k} kbps`, ext: 'm4a', args: ['-c:a', 'aac', '-b:a', `${k}k`] });
const opus = (k) => ({ id: `opus-${k}`, name: 'Opus', bitrate: `${k} kbps`, ext: 'opus', args: ['-c:a', 'libopus', '-b:a', `${k}k`] });
const vorbis = (q) => ({ id: `vorbis-q${q}`, name: 'Vorbis', bitrate: `q${q}`, ext: 'ogg', args: ['-c:a', 'libvorbis', '-q:a', `${q}`] });
export const CODECS = [
  mp3(128), mp3(192), mp3(256), mp3(320),
  { id: 'mp3-v0', name: 'MP3', bitrate: 'V0', ext: 'mp3', args: ['-c:a', 'libmp3lame', '-q:a', '0'] },
  aac(128), aac(256), opus(96), opus(160), vorbis(5), vorbis(9),
];
export const codecById = (id) => CODECS.find((c) => c.id === id) || { 'mp3-64': mp3(64), 'opus-48': opus(48) }[id];
export const codecLabel = (id) => { const c = codecById(id); return `${c.name} ${c.bitrate}`; };

export const SEGMENT_SECONDS = 60;
export const MARGIN_SECONDS = 2;
const TAIL_PAD = 8192;
const STACK_BYTES = 8 * 1024 * 1024;

export function makeEngine(wasmBinary) {
  let core = null, uses = 0, log = [], stackTop = 0;
  async function load() {
    if (core && uses < 24) return core;
    core = null;
    core = await self.createFFmpegCore({ wasmBinary });
    core.setLogger(({ message }) => { log.push(message); if (log.length > 30) log.shift(); });
    // This core is linked with a 64 KB stack, which stereo libopus overflows. Run FFmpeg on a
    // larger stack instead (__STACK_RESTORE__ is the export name, read from the core by the build).
    const stack = core._malloc(STACK_BYTES);
    stackTop = (stack + STACK_BYTES) & ~15;
    uses = 0;
    return core;
  }
  async function run(inName, input, outName, args) {
    const c = await load();
    uses++;
    log = [];
    c.FS.writeFile(inName, input);
    try {
      c.asm[__STACK_RESTORE__](stackTop);
      c.exec(...args);
      const code = c.ret;
      c.reset();
      if (code !== 0) throw new Error(`The encoder failed: ${log.slice(-4).join(' | ')}`);
      return c.FS.readFile(outName);
    } catch (e) {
      core = null; // a trapped instance cannot be reused
      throw e;
    } finally {
      for (const f of [inName, outName]) { try { c.FS.unlink(f); } catch { /* already gone */ } }
    }
  }
  return {
    async prepare() { await load(); },
    async encode(channels, fs, codec) {
      const ch = channels.length, n = channels[0].length;
      const pcm = new Float32Array((n + TAIL_PAD) * ch);
      for (let c = 0; c < ch; c++) for (let i = 0; i < n; i++) pcm[i * ch + c] = channels[c][i];
      return run('in.raw', new Uint8Array(pcm.buffer), `out.${codec.ext}`,
        ['-f', 'f32le', '-ar', `${fs}`, '-ac', `${ch}`, '-i', 'in.raw', ...codec.args, `out.${codec.ext}`]);
    },
    // 32-bit float out at the source rate: nothing is clipped or normalised.
    async decode(bytes, fs, ch, codec) {
      const raw = await run(`in.${codec.ext}`, bytes.slice(), 'out.raw',
        ['-i', `in.${codec.ext}`, '-f', 'f32le', '-ar', `${fs}`, '-ac', `${ch}`, '-c:a', 'pcm_f32le', 'out.raw']);
      const pcm = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength >> 2);
      const n = Math.floor(pcm.length / ch);
      return Array.from({ length: ch }, (_, c) => { const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = pcm[i * ch + c]; return a; });
    },
  };
}

export class AlignmentError extends Error {}

export function measureDelay(original, decoded, previous) {
  let channel = 0, best = -1;
  original.forEach((a, c) => { let e = 0; for (let i = 0; i < a.length; i += 16) e += a[i] * a[i]; if (e > best) { best = e; channel = c; } });
  const r = findDelay(original[channel], decoded[channel], previous);
  if (!r) return { delay: previous, peak: null };
  if (r.peak < 0.3) throw new AlignmentError(`weak correlation peak ${r.peak.toFixed(3)} at delay ${r.delay}`);
  return r;
}

// decoded[from + delay ...] as exactly `length` samples.
export function aligned(decoded, delay, from, length) {
  return decoded.map((d) => {
    const out = new Float32Array(length);
    const a = Math.max(0, from + delay), b = Math.min(d.length, from + delay + length);
    if (b > a) out.set(d.subarray(a, b), a - (from + delay));
    return out;
  });
}

export function segmentBounds(info, index) {
  const size = SEGMENT_SECONDS * info.sampleRate, margin = MARGIN_SECONDS * info.sampleRate;
  const start = index * size, end = Math.min(info.frames, start + size);
  return { start, end, from: Math.max(0, start - margin), to: Math.min(info.frames, end + margin) };
}
export const segmentCount = (info) => Math.ceil(info.frames / (SEGMENT_SECONDS * info.sampleRate));
