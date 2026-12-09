// Joint Speaker — audio engine.
//
// How phones stay in sync:
//  1. Clock: every device measures its offset to the server clock with
//     NTP-style pings and keeps the fastest (most trustworthy) samples.
//  2. Scheduler: every piece of audio carries the server time it should be
//     *heard*. Each device converts that to its own AudioContext time
//     (accounting for its speaker latency) and schedules it there.
//  3. Drift: device audio clocks run a hair fast or slow. The scheduler
//     measures how far its queue has drifted from the ideal timeline and
//     nudges playback speed by up to ±0.3% (inaudible) to pull back in line.

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export const LIVE_HEADER_BYTES = 24;
/** Sound must be queued at least this far ahead (seconds) or it's dropped. */
const SCHEDULE_MARGIN = 0.02;

/**
 * The party's delay at server time T, from the shared plan (see planDelay in
 * hub.cjs): { v: delay in ms, slope: how fast it is changing, ms per ms }.
 */
export function planAt(plan, T, fallback) {
  const points = plan && plan.points;
  if (!points || !points.length) return { v: fallback, slope: 0 };
  if (T <= points[0].at) return { v: points[0].v, slope: 0 };
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (T <= b.at) {
      if (b.at <= a.at) return { v: b.v, slope: 0 };
      const slope = (b.v - a.v) / (b.at - a.at);
      return { v: a.v + slope * (T - a.at), slope };
    }
  }
  return { v: points[points.length - 1].v, slope: 0 };
}

// ------------------------------------------------------------------- Clock

export class Clock {
  constructor() {
    this.samples = [];
    this.offset = null; // server ms − local performance.now() ms
    this.rtt = null;
    this.stepping = 0; // samples in a row that say the clock stepped
    this.steps = 0; // times it did
    this.onStep = null; // called (soon after) when it did
  }

  get synced() {
    return this.offset !== null && this.samples.length >= 3;
  }

  now() {
    return performance.now() + (this.offset ?? 0);
  }

  toLocal(serverMs) {
    return serverMs - (this.offset ?? 0);
  }

  addSample(t0, serverTs) {
    const t1 = performance.now();
    const rtt = t1 - t0;
    if (!(rtt >= 0 && rtt < 5000)) return;
    const off = serverTs - (t0 + t1) / 2;
    this.samples.push({ rtt, off, at: t1 });

    // A sample is never further from the true offset than half its round
    // trip. Two in a row that are further than that (and a margin) from the
    // offset in use mean the clock itself stepped: on a phone, the page clock
    // can stand still while the phone sleeps. Every older sample is then
    // wrong by the same step, so start over from the new ones.
    if (this.offset !== null && Math.abs(off - this.offset) > rtt / 2 + 50) {
      if (++this.stepping >= 2) {
        this.stepping = 0;
        this.samples = this.samples.slice(-2);
        this.offset = null;
        this.steps++;
        if (this.onStep) setTimeout(this.onStep, 0);
      }
    } else this.stepping = 0;
    const cutoff = t1 - 40000;
    this.samples = this.samples.filter((s) => s.at >= cutoff).slice(-80);

    // The lowest-RTT pings had the least queuing delay, so their midpoint
    // estimate is the most accurate. Average the best quarter.
    const sorted = [...this.samples].sort((a, b) => a.rtt - b.rtt);
    const best = sorted.slice(0, Math.max(1, Math.ceil(sorted.length / 4)));
    const est = best.reduce((s, x) => s + x.off, 0) / best.length;
    this.rtt = sorted[0].rtt;
    if (this.offset === null || Math.abs(est - this.offset) > 100) this.offset = est;
    else this.offset += (est - this.offset) * 0.3;
    if (this.offsetFirst == null) this.offsetFirst = this.offset;
  }
}

// --------------------------------------------------------------- Scheduler

export class Scheduler {
  constructor(ctx, clock, destination) {
    this.ctx = ctx;
    this.clock = clock;
    this.dest = destination;
    this.nudgeMs = 0; // + means this device's speaker is late, so play earlier
    this.map = null; // AudioContext seconds − local perf seconds, at the speaker
    this.anchorTicks = 0; // > 0 while re-measuring that after a stop (see reanchor)
    this.nextTime = null;
    this.errEma = 0;
    this.active = new Set();
    this.stats = { resyncs: 0, drops: 0, err: 0, played: 0 };
    this._mapTimer = setInterval(() => this.updateMap(), 100);
  }

  /**
   * The audio clock stood still (this phone's sound was stopped: screen lock,
   * a call) and runs again. Its link to the page clock moved, and for a moment
   * after the restart the browser's latency figures are wrong, so measure the
   * link afresh, and play nothing until the browser's own timestamp is back
   * (a few hundred ms at most).
   */
  reanchor() {
    this.map = null;
    this.anchorTicks = 3;
  }

  /** Re-measuring after a stop (see reanchor): nothing should be queued yet. */
  get settling() {
    return this.anchorTicks > 0;
  }

  /** Tracks the relationship between the audio clock and the page clock. */
  updateMap() {
    const ctx = this.ctx;
    const lat = (ctx.outputLatency || 0) + (ctx.baseLatency || 0);
    const fallback = ctx.currentTime - performance.now() / 1000 - lat;
    let sample = fallback;
    const was = this.mapSource;
    this.mapSource = 'fallback';
    if (typeof ctx.getOutputTimestamp === 'function') {
      const ts = ctx.getOutputTimestamp();
      if (ts && ts.contextTime > 0 && ts.performanceTime > 0) {
        const s = ts.contextTime - ts.performanceTime / 1000;
        // For the timing report: how far the browser's own two answers disagree.
        this.tsGapMs = (s - fallback) * 1000;
        if (Math.abs(s - fallback) < 0.25) {
          sample = s;
          this.mapSource = 'timestamp';
        }
      }
    }
    // For the timing report: a switch between the two answers moves this
    // phone's timing by tsGapMs, without counting as a jump if that is small.
    if (was && was !== this.mapSource && ctx.state === 'running' && !(this.anchorTicks > 0)) {
      this.mapSwitches = (this.mapSwitches || 0) + 1;
    }
    if (this.anchorTicks > 0) {
      // Re-measuring (see reanchor): take each answer as it is, until a
      // timestamp from the browser itself is in.
      this.map = sample;
      this.anchorTicks = this.mapSource === 'timestamp' ? 0 : this.anchorTicks - 1;
    } else if (this.map === null || Math.abs(sample - this.map) > 0.08) {
      if (this.map !== null) this.mapJumps = (this.mapJumps || 0) + 1;
      this.map = sample;
    } else this.map += (sample - this.map) * 0.05;
    if (this.mapFirst == null) this.mapFirst = this.map;
  }

  /** AudioContext time at which a sample must be scheduled to be heard at serverMs. */
  serverToCtx(serverMs) {
    if (this.map === null) this.updateMap();
    return (this.clock.toLocal(serverMs) - this.nudgeMs) / 1000 + this.map;
  }

  /**
   * The earliest server time this device can still make heard, leaving
   * `lead` seconds to queue it. A phone that plays early to make up for a slow
   * speaker (a large timing offset) needs more warning than "now".
   */
  earliestServerMs(lead = 0.15) {
    const now = this.clock.now();
    return now + (this.ctx.currentTime + lead - this.serverToCtx(now)) * 1000;
  }

  /**
   * Queue an AudioBuffer whose first sample should be heard at serverMs.
   * `slope` is how fast the party's delay is changing right now (ms per ms):
   * the sound plays that much slower or faster, exactly as every other phone
   * does. Returns false if it arrived too late to play.
   */
  push(buffer, serverMs, slope = 0) {
    const ctx = this.ctx;
    const ideal = this.serverToCtx(serverMs);
    if (this.nextTime === null) {
      this.nextTime = ideal;
      this.errEma = 0;
    }
    let err = this.nextTime - ideal; // > 0: we're running late
    if (Math.abs(err) > 0.04) {
      this.nextTime = ideal;
      err = 0;
      this.errEma = 0;
      this.stats.resyncs++;
    }
    if (this.nextTime < ctx.currentTime + SCHEDULE_MARGIN) {
      this.nextTime = null;
      this.stats.drops++;
      return false;
    }
    this.errEma += (err - this.errEma) * 0.12;
    this.stats.err = this.errEma * 1000;
    // Follow the shared delay plan exactly, and correct roughly half of any
    // other error per second, never more than ±0.3% speed.
    const rate = (1 - slope) * (1 + clamp(this.errEma * 0.5, -0.003, 0.003));

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.playbackRate.value = rate;
    src.connect(this.dest);
    src.start(this.nextTime);
    this.stats.played++;
    src.onended = () => this.active.delete(src);
    this.active.add(src);
    this.nextTime += buffer.duration / rate;
    return true;
  }

  /** Stop everything queued, at ctx time `when` (0 = right now). */
  stopAll(when = 0) {
    const at = Math.max(when, this.ctx.currentTime);
    for (const src of this.active) {
      try {
        src.stop(at);
      } catch {}
    }
    if (!when) this.active.clear();
    this.nextTime = null;
    this.errEma = 0;
  }

  /**
   * Plays one buffer so it's heard at serverMs, straight to `dest`.
   * Returns false if that moment has already passed.
   */
  playAt(buffer, serverMs, dest) {
    const when = this.serverToCtx(serverMs);
    if (when < this.ctx.currentTime + 0.01) return false;
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(dest);
    src.start(when);
    return true;
  }

  /** Short clicks on every phone at the same moments — for checking sync by ear. */
  beeps(atServerMs, count, interval) {
    const ctx = this.ctx;
    for (let i = 0; i < count; i++) {
      const when = this.serverToCtx(atServerMs + i * interval);
      if (when < ctx.currentTime + 0.01) continue;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.value = i % 4 === 0 ? 1568 : 1046;
      g.gain.setValueAtTime(0, when);
      g.gain.linearRampToValueAtTime(0.9, when + 0.002);
      g.gain.exponentialRampToValueAtTime(0.001, when + 0.09);
      osc.connect(g).connect(this.dest);
      osc.start(when);
      osc.stop(when + 0.1);
    }
  }
}

// ------------------------------------------------------------- Loud mode
//
// Makes a phone sound like a small speaker, as loud as it can go without
// distorting. The same steps run on the host iPhone (Loudener in
// ios/JointSpeaker/SpeakerBuffer.swift), so every phone sounds alike:
//   1. Tone: cut the deep bass a phone speaker can't play (it only rattles the
//      case and eats headroom), take a little boxiness out around 350 Hz, and
//      lift the presence (2.8 kHz) and air (8 kHz) where small speakers and
//      ears are clearest.
//   2. Bass you can hear: the overtones of each bass note (2, 3 and 4 times
//      its pitch) are made and added. A phone can play those, and the ear
//      hears the missing note from them.
//   3. Density: a slow compressor brings the soft parts of a song up towards
//      the loud parts.
//   4. Volume: the music is turned up into a limiter that holds peaks just
//      under full scale, and a soft clipper rounds off anything it missed.
// Near-silence comes up at most about 14 dB, so hiss between songs stays low.
//
// The two compressors each look about 6 ms ahead, and the clipper's
// oversampling adds about 4 ms more. The plain path is given exactly the same
// delay (the same kinds of node, set to change nothing), so switching Loud mode
// never moves the music in time, and Auto-sync's probes go through the same
// delay too, so what Auto-sync measures is what the music does.
// Plain and processed sound cross-fade over 150 ms when Loud mode is switched,
// so it never pops or clicks.

const dbToGain = (db) => 10 ** (db / 20);

const LOUD_CUT_HZ = 130; // below this a phone speaker mostly rattles
const LOUD_BASS_DRIVE = 3; // into the overtone maker
const LOUD_BASS_MIX = 0.5; // how much of the made overtones is added
const LOUD_DENSITY_DB = -12; // where the slow compressor starts evening things out
const LOUD_DRIVE_DB = 10.8; // how much the music is turned up into the limiter
const LOUD_LIMIT_DB = -3; // where the limiter starts holding peaks down

// Web Audio takes a low-pass or high-pass filter's Q in dB. These two make a
// steep (4th-order Butterworth) cut together.
const BUTTER_Q_DB = [20 * Math.log10(0.541), 20 * Math.log10(1.307)];

/** Linear up to 0.8, then rounds off towards 0.97. Covers input -2..2 (after a 0.5 gain). */
function softClipCurve(steps = 2048) {
  const curve = new Float32Array(steps);
  for (let i = 0; i < steps; i++) {
    const x = ((i / (steps - 1)) * 2 - 1) * 2;
    const m = Math.abs(x);
    curve[i] = Math.sign(x) * (m <= 0.8 ? m : 0.8 + 0.17 * Math.tanh((m - 0.8) / 0.17));
  }
  return curve;
}

/**
 * The overtones of a bass note: an odd part (rounded clipping) and an even
 * part (folding). Same formula as the host's Loudener.overtones. The curve
 * covers x = -4..4 (its input is x / 4), and silence stays silence.
 */
function overtoneCurve(steps = 4096) {
  const curve = new Float32Array(steps);
  for (let i = 0; i < steps; i++) {
    const x = ((i / (steps - 1)) * 2 - 1) * 4;
    curve[i] = 0.7 * Math.tanh(2 * x) + 0.6 * Math.abs(x);
  }
  curve[(steps - 1) / 2] = 0; // odd length: the middle point is exactly x = 0
  return curve;
}

function filter(ctx, type, frequency, Q, gain = 0) {
  const f = ctx.createBiquadFilter();
  f.type = type;
  f.frequency.value = frequency;
  f.Q.value = Q;
  f.gain.value = gain;
  return f;
}

function chain(...nodes) {
  for (let i = 1; i < nodes.length; i++) nodes[i - 1].connect(nodes[i]);
  return { input: nodes[0], output: nodes[nodes.length - 1] };
}

/** A compressor that never compresses: only its look-ahead delay is used. */
function plainCompressor(ctx) {
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = 0;
  comp.knee.value = 0;
  comp.ratio.value = 1;
  return comp;
}

/**
 * The Loud mode chain's delay, without changing the sound: two compressors
 * that never compress and a clipper that never clips.
 * Returns { input, output }.
 */
export function sameDelay(ctx) {
  const half = ctx.createGain();
  half.gain.value = 0.5;
  const shaper = ctx.createWaveShaper();
  shaper.curve = new Float32Array([-2, 2]); // twice the 0.5 back: unchanged
  shaper.oversample = '4x';
  return chain(plainCompressor(ctx), plainCompressor(ctx), half, shaper);
}

export class Loudness {
  constructor(ctx) {
    this.ctx = ctx;
    this.input = ctx.createGain();
    this.output = ctx.createGain();
    this.enabled = false;

    // Plain path: unchanged sound, delayed exactly like the processed path.
    const same = sameDelay(ctx);
    this.dry = ctx.createGain();
    this.dry.gain.value = 1;
    this.input.connect(same.input);
    same.output.connect(this.dry);
    this.dry.connect(this.output);

    this.wet = ctx.createGain();
    this.wet.gain.value = 0;

    // 1. Tone.
    const tone = chain(
      filter(ctx, 'highpass', LOUD_CUT_HZ, BUTTER_Q_DB[0]),
      filter(ctx, 'highpass', LOUD_CUT_HZ, BUTTER_Q_DB[1]),
      filter(ctx, 'peaking', 350, 1, -2), // less boxy
      filter(ctx, 'peaking', 2800, 0.9, 3), // presence
      filter(ctx, 'highshelf', 8000, 0, 2), // air
    );

    // 2. Bass overtones, from the low notes of both channels together.
    const mono = ctx.createGain();
    mono.channelCount = 1;
    mono.channelCountMode = 'explicit';
    mono.channelInterpretation = 'speakers'; // stereo in: (left + right) / 2
    const bassIn = ctx.createGain();
    bassIn.gain.value = LOUD_BASS_DRIVE / 4; // the curve's input is x / 4
    const shaper = ctx.createWaveShaper();
    shaper.curve = overtoneCurve();
    shaper.oversample = 'none'; // no added delay; the overtones of a low note are far below where aliasing starts
    const bassMix = ctx.createGain();
    bassMix.gain.value = LOUD_BASS_MIX;
    const bass = chain(
      mono,
      filter(ctx, 'lowpass', LOUD_CUT_HZ, BUTTER_Q_DB[0]),
      filter(ctx, 'lowpass', LOUD_CUT_HZ, BUTTER_Q_DB[1]),
      bassIn,
      shaper,
      // The overtones only: the note itself, which this speaker can't play, is cut steeply.
      filter(ctx, 'highpass', 120, BUTTER_Q_DB[0]),
      filter(ctx, 'highpass', 120, BUTTER_Q_DB[1]),
      filter(ctx, 'lowpass', 700, 0),
      bassMix,
    );

    // 3. Density.
    const density = ctx.createDynamicsCompressor();
    density.threshold.value = LOUD_DENSITY_DB;
    density.knee.value = 10;
    density.ratio.value = 2;
    density.attack.value = 0.01;
    density.release.value = 0.25;

    // 4. Volume.
    const drive = ctx.createGain();
    drive.gain.value = dbToGain(LOUD_DRIVE_DB);
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = LOUD_LIMIT_DB;
    limiter.knee.value = 2;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.001;
    limiter.release.value = 0.08;
    const half = ctx.createGain();
    half.gain.value = 0.5;
    const clipper = ctx.createWaveShaper();
    clipper.curve = softClipCurve();
    clipper.oversample = '4x';
    // The clipper's oversampling filter can overshoot its ceiling a little.
    const trim = ctx.createGain();
    trim.gain.value = 0.95;

    this.input.connect(tone.input);
    this.input.connect(bass.input);
    tone.output.connect(density);
    bass.output.connect(density);
    chain(density, drive, limiter, half, clipper, trim, this.wet);
    this.wet.connect(this.output);

    this.compressor = limiter; // exposed for a "how hard is it working" meter, if ever wanted
  }

  setEnabled(on) {
    if (on === this.enabled) return;
    this.enabled = on;
    const t = this.ctx.currentTime;
    const rampEnd = t + 0.15;
    for (const [node, target] of [
      [this.dry.gain, on ? 0 : 1],
      [this.wet.gain, on ? 1 : 0],
    ]) {
      node.cancelScheduledValues(t);
      node.setValueAtTime(node.value, t);
      node.linearRampToValueAtTime(target, rampEnd);
    }
  }
}

// -------------------------------------------------------- Live (tab audio)

export function packLive({ seq, t, sampleRate, channels, pcm }) {
  const frames = pcm.length / channels;
  const buf = new ArrayBuffer(LIVE_HEADER_BYTES + pcm.byteLength);
  const dv = new DataView(buf);
  dv.setUint8(0, 1);
  dv.setUint8(1, channels);
  dv.setUint32(4, sampleRate, true);
  dv.setUint32(8, seq >>> 0, true);
  dv.setUint32(12, frames, true);
  dv.setFloat64(16, t, true);
  new Int16Array(buf, LIVE_HEADER_BYTES).set(pcm);
  return buf;
}

// The stream arrives in small packets. Playing each packet as its own sound,
// a touch faster or slower and starting between two samples, leaves a tiny
// step where two packets meet: a faint crackle. So the receiver keeps the
// last few seconds of sound in one long buffer and reads it at one smooth,
// continuous position, making its own blocks that join exactly, sample to
// sample, at normal speed. It fades at a gap in the sound instead of cutting,
// and when this phone's timing changes it crossfades to the new place at
// once, instead of stopping and waiting a second for new sound.

const LIVE_RING = 1 << 18; // input frames kept: about 5.5 seconds
const LIVE_MASK = LIVE_RING - 1;
// Output frames per scheduled piece. No longer than one packet (512 frames
// at 44.1 kHz), so a block never waits for more than the packet that ends it
// and `need` (worked out per packet) stays exact.
const LIVE_BLOCK = 512;
const LIVE_FADE_S = 0.005; // fade at a gap, crossfade at a jump
const LIVE_GLIDE_S = 0.04; // off by more than this: jump instead of gliding
const LIVE_BACK_S = 0.015; // a jump back further than this waits instead of repeating sound
const LIVE_HOLE_MS = 1500; // a gap in the stream shorter than this keeps the same timeline

/** 4-point cubic interpolation between y1 and y2 at fraction f. */
function cubic(y0, y1, y2, y3, f) {
  const c1 = 0.5 * (y2 - y0);
  const c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3;
  const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
  return ((c3 * f + c2) * f + c1) * f + y1;
}

export class LiveReceiver {
  constructor(scheduler) {
    this.scheduler = scheduler;
    this.ctx = scheduler.ctx;
    this.delay = 1000;
    this.plan = null; // the party's shared delay plan
    this.level = 0;
    this.needs = []; // { at, ms }: per-second worst case of how much delay packets needed

    // The sound received so far, by input frame number (index & LIVE_MASK).
    this.data = [new Float32Array(LIVE_RING), new Float32Array(LIVE_RING)];
    this.ok = new Uint8Array(LIVE_RING); // 0 where the stream had a gap
    this.rate = 0;
    this.lastSeq = null;
    this.writeEnd = null; // frame number after the newest frame
    this.floor = 0; // frames before this belong to an earlier stream
    this.anchorT = 0; // server ms (capture time) of frame anchorI
    this.anchorI = 0;

    // Playing it.
    this.env = this.ctx.createGain(); // fades out if the sound runs out
    this.env.connect(scheduler.dest);
    this.blocks = []; // queued: { start, end (output frames), src, before (reader state at start) }
    this.reader = null; // { p: input frame, env, hold, from, xleft, errEma }
    this.nextFrame = null; // output frame where the next block starts
    this.armed = null; // ctx time where the "ran out" fade-out starts
    this.jumpPending = false;
  }

  /** Fades out what is queued. Playing starts again with the next packet, at the current timing. */
  reset() {
    const t = this.ctx.currentTime;
    const g = this.env.gain;
    if (g.cancelAndHoldAtTime) g.cancelAndHoldAtTime(t);
    else {
      g.cancelScheduledValues(t);
      g.setValueAtTime(g.value, t);
    }
    g.linearRampToValueAtTime(0, t + LIVE_FADE_S);
    for (const b of this.blocks) {
      try {
        b.src.stop(t + LIVE_FADE_S);
      } catch {}
    }
    this.blocks = [];
    this.reader = null;
    this.nextFrame = null;
    this.armed = null;
    this.jumpPending = false;
  }

  /** Stops and forgets the stream (it ended). */
  clear() {
    this.reset();
    this.writeEnd = null;
  }

  /**
   * This phone's timing or the party's delay jumped: from the next moment on,
   * play from where it now belongs, crossfading there instead of stopping.
   */
  retime() {
    this.jumpPending = true;
    if (this.reader) {
      const sr = this.ctx.sampleRate;
      const earliest = Math.ceil((this.ctx.currentTime + SCHEDULE_MARGIN) * sr);
      const k = this.blocks.findIndex((b) => b.start >= earliest);
      if (k >= 0) {
        this.disarm();
        for (const b of this.blocks.slice(k)) {
          try {
            b.src.stop(0);
          } catch {}
        }
        this.reader = this.blocks[k].before;
        this.nextFrame = this.blocks[k].start;
        this.blocks.length = k;
      }
    }
    this.pump();
  }

  /**
   * The smallest delay (ms) that would have played every packet of the last
   * few seconds in time on this phone, or null if nothing arrived lately.
   * The server sets the party's delay from every phone's answer.
   */
  get need() {
    const now = performance.now();
    this.needs = this.needs.filter((n) => now - n.at < 6000);
    const last = this.needs.at(-1);
    if (!last || now - last.at > 2500) return null;
    return Math.max(...this.needs.map((n) => n.ms));
  }

  noteNeed(t) {
    const s = this.scheduler;
    if (s.ctx.state !== 'running' || !s.clock.synced || s.settling) return;
    const ms = (s.ctx.currentTime + SCHEDULE_MARGIN - s.serverToCtx(t)) * 1000;
    const now = performance.now();
    const last = this.needs.at(-1);
    if (last && now - last.at < 1000) last.ms = Math.max(last.ms, ms);
    else this.needs.push({ at: now, ms });
  }

  handle(packet) {
    const dv = new DataView(packet);
    if (dv.getUint8(0) !== 1) return;
    const ch = dv.getUint8(1);
    const sr = dv.getUint32(4, true);
    const seq = dv.getUint32(8, true);
    const frames = dv.getUint32(12, true);
    const t = dv.getFloat64(16, true);
    if (!ch || !sr || !frames || frames > LIVE_RING / 8 || packet.byteLength < LIVE_HEADER_BYTES + frames * ch * 2) return;
    const pcm = new Int16Array(packet, LIVE_HEADER_BYTES, frames * ch);
    this.noteNeed(t);
    this.write(pcm, ch, sr, frames, t, seq);
    this.pump();
  }

  /** Stores a packet's sound at its place in the stream. */
  write(pcm, ch, sr, frames, t, seq) {
    const next = this.lastSeq !== null && seq === ((this.lastSeq + 1) >>> 0);
    this.lastSeq = seq;
    let at;
    if (this.writeEnd === null || sr !== this.rate) at = this.newStream(sr);
    else {
      // ms between where the last packet ended and where this one starts
      const late = t - (this.anchorT + ((this.writeEnd - this.anchorI) * 1000) / sr);
      // The very next packet joins on (its time may have been steered a
      // little). After a missing packet, only an exact fit joins on;
      // otherwise the missing sound becomes a gap, faded in and out.
      if (Math.abs(late) < (next ? LIVE_GLIDE_S * 1000 : 2)) at = this.writeEnd;
      else if (late > 0 && late < LIVE_HOLE_MS) {
        // Some sound never came: leave a gap of the right length.
        at = this.writeEnd + Math.round((late * sr) / 1000);
        for (let i = this.writeEnd; i < at; i++) this.ok[i & LIVE_MASK] = 0;
      } else at = this.newStream(sr);
    }
    const [l, r] = this.data;
    const right = ch > 1 ? 1 : 0;
    for (let k = 0, j = 0; k < frames; k++, j += ch) {
      const s = (at + k) & LIVE_MASK;
      l[s] = pcm[j] / 32768;
      r[s] = pcm[j + right] / 32768;
      this.ok[s] = 1;
    }
    this.anchorT = t;
    this.anchorI = at;
    this.writeEnd = at + frames;
  }

  newStream(sr) {
    this.rate = sr;
    const at = this.writeEnd === null ? 0 : this.writeEnd + LIVE_RING;
    this.floor = at;
    return at;
  }

  valid(i) {
    return i >= this.floor && i < this.writeEnd && i > this.writeEnd - LIVE_RING && this.ok[i & LIVE_MASK] === 1;
  }

  /** Both channels at input position x, or null where there is no sound. */
  sampleAt(x, out) {
    const i = Math.floor(x);
    if (!this.valid(i) || !this.valid(i + 1)) return false;
    const f = x - i;
    const a = this.valid(i - 1);
    const b = this.valid(i + 2);
    for (let c = 0; c < 2; c++) {
      const d = this.data[c];
      const y1 = d[i & LIVE_MASK];
      const y2 = d[(i + 1) & LIVE_MASK];
      out[c] = cubic(a ? d[(i - 1) & LIVE_MASK] : y1, y1, y2, b ? d[(i + 2) & LIVE_MASK] : y2, f);
    }
    return true;
  }

  /**
   * Where in the stream (input frame, with a fraction) output frame `frame`
   * should play, and how fast the party's delay is changing there.
   */
  ideal(frame) {
    const s = this.scheduler;
    if (s.map === null) s.updateMap();
    // The inverse of Scheduler.serverToCtx: the server time this frame is heard.
    const heard = (frame / this.ctx.sampleRate - s.map) * 1000 + s.nudgeMs + (s.clock.offset ?? 0);
    const d = planAt(this.plan, heard, this.delay);
    return { p: this.anchorI + ((heard - d.v - this.anchorT) * this.rate) / 1000, slope: d.slope };
  }

  /** Starts playing at output frame `frame` with a fade-in: from input `p`, or from where it belongs. */
  startAt(frame, p = null) {
    this.armed = null; // a fade-out already set up for the old end still runs
    this.nextFrame = frame;
    this.jumpPending = false; // a fresh start is already where it belongs
    this.reader = { p: p ?? this.ideal(frame).p, env: 0, hold: [0, 0], from: 0, xleft: 0, xenv: 0, errEma: 0 };
    this.env.gain.setValueAtTime(1, frame / this.ctx.sampleRate);
  }

  /** Queues as much sound as has arrived. */
  pump() {
    const ctx = this.ctx;
    if (this.writeEnd === null || ctx.state !== 'running' || !this.scheduler.clock.synced || this.scheduler.settling) return;
    const sr = ctx.sampleRate;
    const now = ctx.currentTime;
    while (this.blocks.length && this.blocks[0].end / sr < now) this.blocks.shift();
    const earliest = Math.ceil((now + SCHEDULE_MARGIN) * sr);
    if (this.nextFrame === null || this.nextFrame < earliest) {
      // Ran out (or just starting): carry on from where this phone should be now.
      if (this.nextFrame !== null) this.scheduler.stats.drops++;
      this.startAt(earliest);
    }
    let made = false;
    for (let n = 0; n < 400 && this.makeBlock(); n++) made = true;
    // If no more sound comes in time, fade out instead of stopping dead.
    if (made) this.arm();
  }

  arm() {
    const end = this.nextFrame / this.ctx.sampleRate;
    const start = end - LIVE_FADE_S;
    if (start <= this.ctx.currentTime) return;
    const g = this.env.gain;
    g.setValueAtTime(1, start);
    g.linearRampToValueAtTime(0, end);
    this.armed = start;
  }

  disarm() {
    if (this.armed !== null && this.armed > this.ctx.currentTime) this.env.gain.cancelScheduledValues(this.armed);
    this.armed = null;
  }

  /** Makes and queues the next block. False when the sound for it hasn't arrived yet. */
  makeBlock() {
    const st = this.reader;
    const sr = this.ctx.sampleRate;
    const F = this.nextFrame;
    const want = this.ideal(F);
    const late = (want.p - st.p) / this.rate; // seconds; > 0: playing behind where it should be
    const fadeN = Math.max(1, Math.round(LIVE_FADE_S * sr));
    const jump = this.jumpPending || Math.abs(late) > LIVE_GLIDE_S;
    const back = jump && late < -LIVE_BACK_S; // going back would repeat sound already heard
    const len = back ? fadeN : LIVE_BLOCK;
    const errEma = jump ? 0 : st.errEma + (late - st.errEma) * 0.2;
    // Follow the shared delay plan exactly, and correct roughly half of any
    // other error per second, never more than ±0.3% speed.
    const step = (this.rate / sr) * (1 - want.slope) * (1 + clamp(errEma * 0.5, -0.003, 0.003));
    const from = jump && !back ? want.p : st.p;
    if (Math.max(from, st.p) + len * step * 1.01 + 3 > this.writeEnd) return false;

    const before = { ...st, hold: [...st.hold] };
    if (jump) {
      this.jumpPending = false;
      this.scheduler.stats.resyncs++;
      if (!back) {
        st.from = st.p;
        st.xleft = fadeN;
        st.xenv = st.env;
        st.p = want.p;
      }
    }
    st.errEma = errEma;
    this.scheduler.stats.err = errEma * 1000;

    const buf = this.ctx.createBuffer(2, len, sr);
    const L = buf.getChannelData(0);
    const R = buf.getChannelData(1);
    const v = [0, 0];
    const old = [0, 0];
    const envStep = 1 / fadeN;
    for (let k = 0; k < len; k++) {
      if (this.sampleAt(st.p, v)) {
        st.env = Math.min(1, st.env + envStep);
        st.hold[0] = v[0];
        st.hold[1] = v[1];
      } else {
        // A gap: fade out from the last sample instead of cutting to silence.
        st.env = Math.max(0, st.env - envStep);
        v[0] = st.hold[0];
        v[1] = st.hold[1];
      }
      let a = v[0] * st.env;
      let b = v[1] * st.env;
      if (st.xleft > 0) {
        const w = st.xleft / (fadeN + 1);
        if (!this.sampleAt(st.from, old)) old[0] = old[1] = 0;
        a = old[0] * st.xenv * w + a * (1 - w);
        b = old[1] * st.xenv * w + b * (1 - w);
        st.from += step;
        st.xleft--;
      }
      if (back) {
        const w = 1 - (k + 1) / len;
        a *= w;
        b *= w;
      }
      L[k] = a;
      R[k] = b;
      st.p += step;
    }

    if (this.armed !== null) this.disarm();
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.env);
    src.start(F / sr);
    this.blocks.push({ start: F, end: F + len, src, before });
    this.scheduler.stats.played++;
    this.nextFrame = F + len;
    if (back) {
      // Faded out; the same sound carries on once its moment comes.
      this.startAt(F + len + Math.round(-late * sr), st.p);
    }
    return true;
  }
}

// ------------------------------------------------------------ File playback

const FILE_CHUNK_SECONDS = 0.1;
const FILE_LOOKAHEAD_SECONDS = 1.2;

export class FilePlayer {
  constructor(scheduler, clock) {
    this.scheduler = scheduler;
    this.clock = clock;
    this.buffer = null;
    this.trackId = null;
    this.playback = null;
    this.pos = null; // next sample index to queue
    this.timer = null;
  }

  get duration() {
    return this.buffer ? this.buffer.duration : 0;
  }

  setBuffer(id, audioBuffer) {
    this.stop();
    this.trackId = id;
    this.buffer = audioBuffer;
  }

  clear() {
    this.stop();
    this.trackId = null;
    this.buffer = null;
  }

  /** Position (seconds) in the song at a given server time. */
  positionAt(serverMs) {
    const pb = this.playback;
    if (!pb) return 0;
    if (!pb.playing) return pb.offset;
    return pb.offset + Math.max(0, serverMs - pb.startAt) / 1000;
  }

  apply(playback) {
    this.playback = playback;
    if (playback && playback.playing && this.buffer) {
      this.scheduler.stopAll();
      this.pos = null;
      if (!this.timer) this.timer = setInterval(() => this.tick(), 100);
      this.tick();
    } else {
      const when = playback && playback.pauseAt ? this.scheduler.serverToCtx(playback.pauseAt) : 0;
      this.stop(when);
    }
  }

  stop(when = 0) {
    clearInterval(this.timer);
    this.timer = null;
    this.pos = null;
    this.scheduler.stopAll(when);
  }

  /** Drop what's queued and aim again — after this device's timing changed. */
  retime() {
    this.scheduler.stopAll();
    this.pos = null;
    if (this.timer) this.tick();
  }

  tick() {
    const pb = this.playback;
    const b = this.buffer;
    const sch = this.scheduler;
    if (!pb || !pb.playing || !b || !this.clock.synced || sch.settling) return;
    const sr = b.sampleRate;
    if (this.pos === null) {
      const t = Math.max(pb.offset, this.positionAt(sch.earliestServerMs()));
      this.pos = Math.round(t * sr);
    }
    const chunk = Math.round(FILE_CHUNK_SECONDS * sr);
    let guard = 0;
    while (
      (sch.nextTime === null || sch.nextTime < sch.ctx.currentTime + FILE_LOOKAHEAD_SECONDS) &&
      guard++ < 30
    ) {
      if (this.pos >= b.length) break;
      const len = Math.min(chunk, b.length - this.pos);
      const piece = sch.ctx.createBuffer(b.numberOfChannels, len, sr);
      for (let c = 0; c < b.numberOfChannels; c++) {
        piece.getChannelData(c).set(b.getChannelData(c).subarray(this.pos, this.pos + len));
      }
      const serverMs = pb.startAt + (this.pos / sr - pb.offset) * 1000;
      if (!sch.push(piece, serverMs)) {
        this.pos = null; // fell behind (tab was asleep?) — re-aim at "now" next tick
        break;
      }
      this.pos += len;
    }
  }
}

// ------------------------------------------------------------ Audio unlock

let silentEl = null;

function silentWavUrl() {
  const n = 4000;
  const buf = new ArrayBuffer(44 + n * 2);
  const dv = new DataView(buf);
  const w = (o, s) => [...s].forEach((ch, i) => dv.setUint8(o + i, ch.charCodeAt(0)));
  w(0, 'RIFF');
  dv.setUint32(4, 36 + n * 2, true);
  w(8, 'WAVE');
  w(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, 8000, true);
  dv.setUint32(28, 16000, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  w(36, 'data');
  dv.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

/**
 * iPhone sound rules for this page: 'playback' plays even in silent mode and
 * pauses other apps; 'ambient' plays quietly alongside them (the music app);
 * 'play-and-record' also lets the microphone listen (Auto-sync).
 */
export function setSessionType(type) {
  try {
    if (navigator.audioSession && navigator.audioSession.type !== type) navigator.audioSession.type = type;
  } catch {}
}

/**
 * Must be called synchronously inside a tap/click handler.
 * Creates the AudioContext and makes iPhones play even with the silent switch on.
 * With `mix`, it instead plays politely alongside other apps — used when this
 * iPhone is streaming another app's music, so the page never interrupts it.
 */
export function unlockAudio({ mix = false } = {}) {
  setSessionType(mix ? 'ambient' : 'playback');
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = new AC();
  ctx.resume?.();
  const b = ctx.createBuffer(1, 1, 22050);
  const s = ctx.createBufferSource();
  s.buffer = b;
  s.connect(ctx.destination);
  s.start(0);
  if (mix) return ctx;
  try {
    if (!silentEl) {
      silentEl = new Audio(silentWavUrl());
      silentEl.loop = true;
      silentEl.setAttribute('playsinline', '');
    }
    silentEl.play().catch(() => {});
  } catch {}
  return ctx;
}

export function decodeAudio(ctx, arrayBuffer) {
  return new Promise((resolve, reject) => {
    const p = ctx.decodeAudioData(arrayBuffer, resolve, (e) =>
      reject(e || new Error('This device cannot play that file format.'))
    );
    if (p && typeof p.catch === 'function') p.catch(() => {});
  });
}
