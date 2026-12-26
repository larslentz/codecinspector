// Direct WAV parsing. decodeAudioData is deliberately not used (it may resample).
export async function parseWav(file) {
  const bytes = async (a, n) => new DataView(await file.slice(a, a + n).arrayBuffer());
  const tag = (v, o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  const head = await bytes(0, 12);
  if (head.byteLength < 12 || tag(head, 0) !== 'RIFF' || tag(head, 8) !== 'WAVE') throw new Error('This is not a WAV file.');
  let pos = 12, fmt = null, data = null;
  while (pos + 8 <= file.size && !(fmt && data)) {
    const h = await bytes(pos, 8);
    const id = tag(h, 0), size = h.getUint32(4, true);
    if (id === 'fmt ') {
      const f = await bytes(pos + 8, Math.min(size, 40));
      let format = f.getUint16(0, true);
      if (format === 0xfffe && size >= 40) format = f.getUint16(24, true);
      fmt = { format, channels: f.getUint16(2, true), sampleRate: f.getUint32(4, true), blockAlign: f.getUint16(12, true), bits: f.getUint16(14, true) };
    } else if (id === 'data') data = { offset: pos + 8, size: Math.min(size, file.size - pos - 8) };
    pos += 8 + size + (size & 1);
  }
  if (!fmt || !data) throw new Error('This WAV file is incomplete.');
  const { format, channels, sampleRate, bits, blockAlign } = fmt;
  if (!((format === 1 && (bits === 16 || bits === 24)) || (format === 3 && bits === 32)))
    throw new Error('Please use a 16-bit, 24-bit or 32-bit float WAV.');
  if (channels !== 1 && channels !== 2) throw new Error('Please use a mono or stereo file.');
  if (sampleRate !== 44100 && sampleRate !== 48000) throw new Error('Please use a 44.1 kHz or 48 kHz file.');
  if (blockAlign !== (channels * bits) / 8) throw new Error('This WAV layout is not supported.');
  const frames = Math.floor(data.size / blockAlign);
  if (!frames) throw new Error('This WAV file has no audio.');
  return { sampleRate, channels, bits, float: format === 3, offset: data.offset, frames };
}

export async function readFrames(file, info, from, to) {
  const { channels, bits, offset, float } = info;
  const bps = bits / 8, align = bps * channels, n = Math.max(0, to - from);
  const buf = await file.slice(offset + from * align, offset + to * align).arrayBuffer();
  const v = new DataView(buf);
  const out = Array.from({ length: channels }, () => new Float32Array(n));
  for (let c = 0; c < channels; c++) {
    const d = out[c];
    for (let i = 0; i < n; i++) {
      const o = i * align + c * bps;
      if (float) {
        const s = v.getFloat32(o, true);
        if (!Number.isFinite(s)) throw new Error('This file contains invalid sample values.');
        d[i] = s;
      } else if (bits === 16) d[i] = v.getInt16(o, true) / 32768;
      else d[i] = (v.getUint8(o) | (v.getUint8(o + 1) << 8) | (v.getInt8(o + 2) << 16)) / 8388608;
    }
  }
  return out;
}

export function writeWav(channels, sampleRate, bits = 32) {
  const n = channels[0].length, ch = channels.length, bps = bits / 8;
  const v = new DataView(new ArrayBuffer(44 + n * ch * bps));
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, 36 + n * ch * bps, true); str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, bits === 32 ? 3 : 1, true); v.setUint16(22, ch, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * ch * bps, true);
  v.setUint16(32, ch * bps, true); v.setUint16(34, bits, true); str(36, 'data'); v.setUint32(40, n * ch * bps, true);
  let o = 44;
  for (let i = 0; i < n; i++)
    for (let c = 0; c < ch; c++, o += bps) {
      const s = channels[c][i];
      if (bits === 32) v.setFloat32(o, s, true);
      else v.setInt16(o, Math.max(-32768, Math.min(32767, Math.round(s * 32767))), true);
    }
  return new Uint8Array(v.buffer);
}
