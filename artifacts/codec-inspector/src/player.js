// Gapless Web Audio playback from decoded clips, with a bounded cache prepared in the background.
import { loudness } from './dsp.js';

export const MEMORY_LIMIT = 300 * 1024 * 1024;
const FADE = 0.01;

export class ClipStore {
  // request(codec, from, to) -> Promise<{orig, dec}>; wanted() -> [{codec, from, to}] nearest first.
  constructor(request, wanted, channels) {
    this.request = request; this.wanted = wanted; this.channels = channels;
    this.clips = []; this.urgent = []; this.busy = false; this.failed = new Set();
  }
  size(r) { return (r.to - r.from) * this.channels * 4 * 2; }
  get bytes() { return this.clips.reduce((s, c) => s + this.size(c), 0); }
  find(codec, pos) {
    let best = null;
    for (const c of this.clips) if (c.codec === codec && c.from <= pos && pos < c.to && (!best || c.to > best.to)) best = c;
    if (best) best.used = performance.now();
    return best;
  }
  covered(r) { return this.clips.some((c) => c.codec === r.codec && c.from <= r.from && c.to >= r.to); }
  fetch(codec, from, to) {
    const same = this.urgent.find((u) => u.codec === codec && u.from === from);
    if (same) return same.promise;
    const job = { codec, from, to };
    job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
    this.urgent.push(job);
    this.pump();
    return job.promise;
  }
  // Keep the nearest wanted ranges that fit in the limit; return the first one still missing.
  plan() {
    const keep = [];
    let total = 0, next = null;
    for (const r of this.wanted()) {
      total += this.size(r);
      if (total > MEMORY_LIMIT) break;
      keep.push(r);
      if (!next && !this.covered(r) && !this.failed.has(`${r.codec}:${r.from}`)) next = r;
    }
    return { keep, next };
  }
  makeRoom(bytes, keep) {
    const wanted = (c) => keep.some((r) => r.codec === c.codec && c.from <= r.from && c.to >= r.to);
    const order = [...this.clips].sort((a, b) => wanted(a) - wanted(b) || a.used - b.used);
    let total = this.bytes;
    while (order.length && total + bytes > MEMORY_LIMIT) {
      const c = order.shift();
      total -= this.size(c);
      this.clips.splice(this.clips.indexOf(c), 1);
    }
  }
  async pump() {
    if (this.busy || this.dead) return;
    let job = this.urgent[this.urgent.length - 1], keep = []; // newest request first
    if (!job) {
      const plan = this.plan();
      if (!plan.next) return;
      job = plan.next; keep = plan.keep;
    }
    this.busy = true;
    try {
      const data = await this.request(job.codec, job.from, job.to);
      this.makeRoom(this.size(job), keep);
      this.clips.push({ codec: job.codec, from: job.from, to: job.to, orig: data.orig, dec: data.dec, used: performance.now() });
      job.resolve?.();
    } catch (e) {
      this.failed.add(`${job.codec}:${job.from}`);
      job.reject?.(e);
    }
    const i = this.urgent.indexOf(job);
    if (i >= 0) this.urgent.splice(i, 1);
    this.busy = false;
    setTimeout(() => this.pump(), 0);
  }
}

const peakOf = (channels, a, b) => { let p = 0; for (const c of channels) for (let i = a; i < b; i++) if (Math.abs(c[i]) > p) p = Math.abs(c[i]); return p; };

export class Player {
  constructor(onChange) {
    this.onChange = onChange;
    this.version = 'codec'; this.loopOn = true; this.volume = 0.8; this.diffGain = 1; this.clipped = false;
    this.reset();
    setInterval(() => this.pump(), 80);
  }
  reset() {
    this.halt();
    this.ctx?.close();
    this.ctx = null; this.store = null; this.info = null; this.codec = null; this.cursor = 0; this.loop = null; this.stats = null;
  }
  load(info, store) {
    this.reset();
    this.info = info; this.store = store;
    this.audio(); // open the output now, so the first click on a region starts without a wake-up delay
  }
  audio() {
    if (!this.ctx) {
      const ctx = (this.ctx = new AudioContext({ sampleRate: this.info.sampleRate }));
      this.master = ctx.createGain();
      this.analyser = ctx.createAnalyser(); this.analyser.fftSize = 2048;
      this.master.connect(this.analyser); this.analyser.connect(ctx.destination);
      this.bus = {};
      for (const k of ['orig', 'codec', 'diff']) { this.bus[k] = ctx.createGain(); this.bus[k].gain.value = 0; this.bus[k].connect(this.master); }
      this.applyGains();
    }
    if (this.ctx.state !== 'running') this.ctx.resume();
    return this.ctx;
  }
  // RMS of what is actually reaching the output.
  level() {
    if (!this.analyser) return 0;
    const a = new Float32Array(this.analyser.fftSize);
    this.analyser.getFloatTimeDomainData(a);
    return Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);
  }
  applyGains() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime, match = this.stats?.match || { orig: 1, codec: 1 };
    const target = { orig: match.orig, codec: match.codec, diff: this.diffGain };
    for (const [k, node] of Object.entries(this.bus)) {
      const g = node.gain;
      g.cancelScheduledValues(now);
      g.setValueAtTime(g.value, now);
      g.linearRampToValueAtTime(k === this.version ? target[k] : 0, now + FADE);
    }
    const attenuate = this.stats?.exceeds && !this.clipped ? 1 / this.stats.peak : 1;
    this.master.gain.setTargetAtTime(this.volume * attenuate, now, 0.003);
  }
  setVersion(v) { this.version = v; this.applyGains(); this.onChange(); }
  setVolume(v) { this.volume = v; this.applyGains(); }
  setDiffGain(v) { this.diffGain = v; this.applyGains(); }
  setClipped(v) { this.clipped = v; this.restart(); this.onChange(); }

  position() {
    if (this.playing) {
      const now = this.ctx.currentTime;
      for (const p of this.pieces) if (p.t0 <= now && now < p.t0 + p.len / this.info.sampleRate) return p.from + Math.floor((now - p.t0) * this.info.sampleRate);
    }
    return this.cursor;
  }
  // Start playing `codec` at sample `pos`. loop = {a, b} in samples, or null.
  playFrom(codec, pos, loop = null) {
    this.halt();
    const sameLoop = this.stats && loop && this.codec === codec && this.loop?.a === loop.a && this.loop?.b === loop.b;
    this.codec = codec; this.loop = loop; this.cursor = Math.max(0, Math.min(this.info.frames - 1, Math.round(pos)));
    if (!sameLoop) this.stats = null;
    this.audio();
    this.playing = true; this.preparing = false; this.error = null;
    this.nextPos = this.cursor; this.nextTime = 0;
    this.pieces = [];
    this.applyGains();
    this.pump();
    this.onChange();
  }
  halt() {
    this.token = (this.token || 0) + 1;
    for (const p of this.pieces || []) for (const n of p.nodes) { try { n.stop(); } catch { /* not started */ } n.disconnect(); }
    this.pieces = []; this.playing = false; this.preparing = false; this.waiting = false;
  }
  pause() { this.cursor = this.position(); this.halt(); this.onChange(); }
  toggle() {
    if (!this.info || !this.codec) return;
    if (this.playing) this.pause();
    else {
      const inside = this.loop && this.cursor >= this.loop.a && this.cursor < this.loop.b;
      this.playFrom(this.codec, this.cursor >= this.info.frames - 1 ? 0 : this.cursor, inside ? this.loop : null);
    }
  }
  restart() { if (this.playing) this.playFrom(this.codec, this.position(), this.loop); else this.applyGains(); }
  setLoopOn(on) {
    this.loopOn = on;
    if (this.playing && this.loop) {
      // Drop what is queued but not yet sounding, then carry on from the current piece.
      const now = this.ctx.currentTime, fs = this.info.sampleRate;
      const future = this.pieces.filter((p) => p.t0 > now);
      this.pieces = this.pieces.filter((p) => p.t0 <= now);
      for (const p of future) for (const n of p.nodes) { n.stop(); n.disconnect(); }
      const last = this.pieces[this.pieces.length - 1];
      if (last) { this.nextPos = last.from + last.len; this.nextTime = last.t0 + last.len / fs; }
      this.token++; this.waiting = false;
      if (!on) { const to = Math.min(this.info.frames, this.loop.b + 10 * fs); if (to > this.loop.b && !this.store.find(this.codec, this.loop.b)) this.store.fetch(this.codec, this.loop.b, to).catch(() => {}); }
      this.pump();
    }
    this.onChange();
  }

  loopStats(clip) {
    const a = this.loop.a - clip.from, b = Math.min(this.loop.b, clip.to) - clip.from, fs = this.info.sampleRate;
    const lo = loudness(clip.orig, fs, a, b), lc = loudness(clip.dec, fs, a, b);
    const match = { orig: 1, codec: 1 };
    // Loudness match changes monitoring only, always by turning the louder one down.
    if (Number.isFinite(lo) && Number.isFinite(lc)) {
      if (lc > lo) match.codec = 10 ** ((lo - lc) / 20);
      else match.orig = 10 ** ((lc - lo) / 20);
    }
    const dec = peakOf(clip.dec, a, b);
    return { match, exceeds: dec > 1, peak: Math.max(dec, peakOf(clip.orig, a, b)), diff: lc - lo };
  }

  schedule(clip, from, to, when) {
    const ctx = this.ctx, a = from - clip.from, n = to - from, ch = this.info.channels;
    const make = (k) => {
      const buffer = ctx.createBuffer(ch, n, this.info.sampleRate);
      for (let c = 0; c < ch; c++) {
        const d = buffer.getChannelData(c), o = clip.orig[c], y = clip.dec[c];
        for (let i = 0; i < n; i++) {
          let v = k === 'orig' ? o[a + i] : k === 'codec' ? y[a + i] : y[a + i] - o[a + i];
          if (this.clipped && k !== 'diff') v = v > 1 ? 1 : v < -1 ? -1 : v;
          d[i] = v;
        }
      }
      const node = ctx.createBufferSource();
      node.buffer = buffer; node.connect(this.bus[k]); node.start(when);
      return node;
    };
    this.pieces.push({ t0: when, from, len: n, nodes: ['orig', 'codec', 'diff'].map(make) });
  }

  pump() {
    if (!this.playing || this.waiting) return;
    const ctx = this.ctx, fs = this.info.sampleRate;
    const now = ctx.currentTime;
    while (this.pieces.length && this.pieces[0].t0 + this.pieces[0].len / fs < now - 0.5) this.pieces.shift().nodes.forEach((n) => n.disconnect());
    while (this.nextTime < ctx.currentTime + 1.2) {
      const looping = this.loop && this.loopOn;
      if (looping && this.nextPos >= this.loop.b) this.nextPos = this.loop.a;
      const end = looping ? this.loop.b : this.info.frames;
      if (this.nextPos >= end) {
        if (ctx.currentTime >= this.nextTime) { this.cursor = this.info.frames - 1; this.halt(); this.onChange(); }
        return;
      }
      const clip = this.store.find(this.codec, this.nextPos);
      if (!clip) {
        const token = this.token;
        this.waiting = true;
        if (this.nextTime <= ctx.currentTime + 0.05) { this.preparing = true; this.onChange(); }
        this.store.fetch(this.codec, this.nextPos, Math.min(end, this.nextPos + 10 * fs)).then(
          () => { if (token === this.token) { this.waiting = false; this.pump(); } },
          (e) => { if (token === this.token) { this.halt(); this.error = e.message; this.onChange(); } });
        return;
      }
      if (this.loop && !this.stats && clip.from <= this.loop.a && clip.to > this.loop.a) { this.stats = this.loopStats(clip); this.applyGains(); }
      const to = Math.min(end, clip.to, this.nextPos + 10 * fs);
      const when = Math.max(this.nextTime, ctx.currentTime + 0.02);
      this.schedule(clip, this.nextPos, to, when);
      this.nextTime = when + (to - this.nextPos) / fs;
      this.nextPos = to;
      // Have the following stretch ready (long regions are played in pieces).
      if (to < end && !this.store.find(this.codec, to)) this.store.fetch(this.codec, to, Math.min(end, to + 10 * fs)).catch(() => {});
      if (this.preparing) { this.preparing = false; this.onChange(); }
    }
  }
}
