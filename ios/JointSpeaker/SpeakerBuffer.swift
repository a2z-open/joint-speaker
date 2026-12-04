import AVFoundation
import os

/// Holds the live sound between the network and the loudspeaker, and decides
/// which sample to play at every instant. Written to by the connection, read
/// by the audio thread; a lock keeps the two apart.
nonisolated final class SpeakerBuffer: Sendable {
  struct Stats: Sendable {
    var played = 0
    var dropped = 0
    var jumps = 0
    var nudge = 0.0
    var latency = 0.0
    var need: Double?
  }

  private struct State {
    static let capacity = 1 << 18  // frames kept: about 6 s
    static let fadeSeconds = 0.004  // fades at gaps and cross-fades at jumps
    var ring = [Float](repeating: 0, count: capacity * 2)  // interleaved stereo
    // Which timeline each frame in the ring belongs to (0: none, a hole).
    // A new timeline starts when the sound jumps in time; frames of an older
    // one are never played as if they belonged to the new one.
    var stamp = [UInt32](repeating: 0, count: capacity)
    var timeline: UInt32 = 0
    var timelineStart = 0  // the first frame of the current timeline
    var rate = 44100.0  // of the incoming sound
    var writeFrame = 0  // one past the newest frame received; only ever grows
    var anchorMs = 0.0  // server time at which frame 0 was captured
    var lastSeq: UInt32?
    var readPos: Double?  // the frame being played, with fraction

    // Smooth edges: a short fade where the sound runs out or comes back, and a
    // cross-fade where the read position has to jump, instead of a click.
    var env: Float = 0
    var held: (l: Float, r: Float) = (0, 0)  // the last sample played, faded out at a gap
    var crossFrom: Double?  // the old read position while a jump cross-fades
    var crossLeft = 0
    var jumpNow = false  // the timing changed on purpose: move there at once

    var delayMs = 350.0  // the party's delay, when there is no plan
    var plan: [(at: Double, v: Double)] = []  // the party's shared delay plan (see hub.cjs planDelay)
    var jumpAt: Double?
    var nudgeMs = 0.0  // + plays earlier (set by Auto-sync)
    var clockOffset: Double?  // server ms - this iPhone's host-clock ms
    var latency = 0.02  // seconds from the engine to the air
    var ioBuffer = 0.01
    var muted = false
    var quietFrom: Double?  // server time from which the music is quiet (Auto-sync)
    var gain: Float = 1
    var loudener = Loudener()

    // Short sounds still to play at a set moment: Auto-sync probes (kind 0
    // and 1) and test clicks (kind 2: low, 3: high).
    var sounds: [(atMs: Double, kind: Int)] = []
    var soundCache: [Int: (rate: Double, samples: [Float])] = [:]

    var stats = Stats()
    var needs: [(at: Double, ms: Double)] = []
    var inPackets = 0  // received since takeInput() was last called
    var inPeak: Float = 0  // their loudest sample, 0...1

    /// Starts a new timeline at the next frame to be written.
    mutating func newTimeline() {
      timeline = timeline == UInt32.max ? 1 : timeline + 1
      timelineStart = writeFrame
    }

    /// Frame `i` of the current timeline, if it is still held.
    func has(_ i: Int) -> Bool {
      i >= timelineStart && i >= writeFrame - Self.capacity + 1 && i < writeFrame
        && stamp[i & (Self.capacity - 1)] == timeline
    }

    /// The sound at a fractional frame position, if both frames around it are held.
    func sample(at pos: Double) -> (l: Float, r: Float)? {
      let whole = Int(pos.rounded(.down))
      guard has(whole), has(whole + 1) else { return nil }
      let f = Float(pos - Double(whole))
      let mask = Self.capacity - 1
      let b = (whole & mask) * 2
      let c = ((whole + 1) & mask) * 2
      // 4-point cubic between the two samples (clearer than a straight line
      // when 44.1 kHz sound plays at 48 kHz); at the edge of a gap, the
      // missing neighbour is replaced by its nearest sample.
      let a = has(whole - 1) ? ((whole - 1) & mask) * 2 : b
      let d = has(whole + 2) ? ((whole + 2) & mask) * 2 : c
      return (Self.cubic(ring[a], ring[b], ring[c], ring[d], f), Self.cubic(ring[a + 1], ring[b + 1], ring[c + 1], ring[d + 1], f))
    }

    static func cubic(_ y0: Float, _ y1: Float, _ y2: Float, _ y3: Float, _ f: Float) -> Float {
      let c1 = 0.5 * (y2 - y0)
      let c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3
      let c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2)
      return ((c3 * f + c2) * f + c1) * f + y1
    }
  }

  private let state = OSAllocatedUnfairLock(uncheckedState: State())

  var nudge: Double { state.withLockUnchecked { $0.nudgeMs } }

  /// A new timing offset (from Auto-sync): the player cross-fades onto it at once.
  func setNudge(_ ms: Double) {
    state.withLockUnchecked {
      $0.nudgeMs = ms
      $0.jumpNow = true
    }
  }
  func setDelay(_ ms: Double) { state.withLockUnchecked { $0.delayMs = ms } }

  /// The party's delay plan: points of (server time heard, delay ms), with
  /// straight lines between. A new `jumpAt` means the delay jumped: the
  /// player cross-fades to the new timing instead of sliding to it.
  func setPlan(_ points: [(at: Double, v: Double)], jumpAt: Double) {
    state.withLockUnchecked { s in
      if let old = s.jumpAt, old != jumpAt { s.jumpNow = true }
      s.jumpAt = jumpAt
      s.plan = points
    }
  }

  /// The delay at server time T, and how fast it is changing (ms per ms).
  /// The same formula as planAt in public/audio.js.
  static func planAt(_ points: [(at: Double, v: Double)], _ t: Double, fallback: Double) -> (v: Double, slope: Double) {
    guard let first = points.first else { return (fallback, 0) }
    if t <= first.at { return (first.v, 0) }
    for i in 1..<points.count where t <= points[i].at {
      let a = points[i - 1]
      let b = points[i]
      guard b.at > a.at else { return (b.v, 0) }
      let slope = (b.v - a.v) / (b.at - a.at)
      return (a.v + slope * (t - a.at), slope)
    }
    return (points[points.count - 1].v, 0)
  }
  func setClock(offset: Double?) { state.withLockUnchecked { $0.clockOffset = offset } }
  func setMuted(_ muted: Bool) { state.withLockUnchecked { $0.muted = muted } }
  /// The music goes quiet once it reaches server time `from` (nil: not at all).
  func setQuiet(from: Double?) { state.withLockUnchecked { $0.quietFrom = from } }
  /// Loud mode: more level from this iPhone's speaker (see Loudener).
  func setLoud(_ on: Bool) { state.withLockUnchecked { $0.loudener.on = on } }
  func setOutput(latency: Double, ioBuffer: Double) {
    state.withLockUnchecked {
      $0.latency = latency
      $0.ioBuffer = ioBuffer
    }
  }

  func reset() {
    state.withLockUnchecked {
      $0.newTimeline()
      $0.lastSeq = nil
      $0.readPos = nil
      $0.crossFrom = nil
      $0.crossLeft = 0
      $0.sounds.removeAll()
      $0.needs.removeAll()
      $0.quietFrom = nil
    }
  }

  /// The last `seconds` of the music as it was captured, mixed to mono, with
  /// the server time of its first sample. For comparing with the microphone.
  func snapshot(seconds: Double) -> (samples: [Float], rate: Double, startMs: Double) {
    state.withLockUnchecked { s in
      let count = max(0, min(s.writeFrame - s.timelineStart, State.capacity - 1, Int(seconds * s.rate)))
      let first = s.writeFrame - count
      var out = [Float](repeating: 0, count: count)
      for i in 0..<count {
        let slot = ((first + i) & (State.capacity - 1)) * 2
        out[i] = (s.ring[slot] + s.ring[slot + 1]) / 2
      }
      return (out, s.rate, s.anchorMs + Double(first) / s.rate * 1000)
    }
  }

  /// What arrived since the last call: how many packets, and their loudest
  /// sample (0...1). Tells music from silence.
  func takeInput() -> (packets: Int, peak: Float) {
    state.withLockUnchecked { s in
      defer {
        s.inPackets = 0
        s.inPeak = 0
      }
      return (s.inPackets, s.inPeak)
    }
  }

  /// The party's delay right now, for the diagnostics page.
  func delayNow(heardMs: Double) -> Double {
    state.withLockUnchecked { Self.planAt($0.plan, heardMs + $0.nudgeMs, fallback: $0.delayMs).v }
  }

  func stats(now: Double = ServerClock.localMs()) -> Stats {
    state.withLockUnchecked { s in
      var out = s.stats
      out.nudge = s.nudgeMs
      out.latency = s.latency
      s.needs.removeAll { now - $0.at > 6000 }
      if let last = s.needs.last, now - last.at < 2500 { out.need = s.needs.map(\.ms).max() }
      return out
    }
  }

  /// Takes one live packet (see `packLive` in public/audio.js for the layout).
  func write(_ packet: Data, arrivedAt localMs: Double) {
    guard packet.count >= 24, packet[packet.startIndex] == 1 else { return }
    let channels = Int(packet[packet.startIndex + 1])
    let rate = Double(packet.readLittleEndian(UInt32.self, at: 4))
    let seq = packet.readLittleEndian(UInt32.self, at: 8)
    let frames = Int(packet.readLittleEndian(UInt32.self, at: 12))
    let capturedAt = Double(bitPattern: packet.readLittleEndian(UInt64.self, at: 16))
    guard channels >= 1, channels <= 2, rate >= 8000, frames > 0, frames <= 16384,
      packet.count >= 24 + frames * channels * 2
    else { return }

    state.withLockUnchecked { s in
      // Where this packet belongs on the current timeline.
      let fresh = s.timeline == 0 || s.writeFrame == s.timelineStart || rate != s.rate
      let aheadMs = capturedAt - (s.anchorMs + Double(s.writeFrame) / s.rate * 1000)
      if !fresh, s.lastSeq.map({ seq == $0 &+ 1 }) ?? false, abs(aheadMs) <= 40 {
        // The next packet, as expected.
      } else if !fresh, aheadMs > 0, aheadMs < Double(State.capacity / 4) / rate * 1000 {
        // Some sound never came: leave a hole of that length, so what follows
        // keeps its place. The player fades across it.
        let hole = Int((aheadMs / 1000 * rate).rounded())
        for i in 0..<hole { s.stamp[(s.writeFrame + i) & (State.capacity - 1)] = 0 }
        s.writeFrame += hole
      } else {
        // The first sound, a new rate, or a jump in time: a new timeline.
        if s.timeline == 0 || s.writeFrame > s.timelineStart { s.newTimeline() }
        s.rate = rate
      }
      s.lastSeq = seq
      // Follow the sender's timeline exactly (it is steered gently).
      s.anchorMs = capturedAt - Double(s.writeFrame) / rate * 1000

      var loudest: UInt16 = 0
      packet.withUnsafeBytes { raw in
        let base = raw.baseAddress!.advanced(by: 24)
        for i in 0..<frames {
          let l = Int16(littleEndian: base.loadUnaligned(fromByteOffset: i * channels * 2, as: Int16.self))
          let r = channels == 2
            ? Int16(littleEndian: base.loadUnaligned(fromByteOffset: i * channels * 2 + 2, as: Int16.self)) : l
          let frame = (s.writeFrame + i) & (State.capacity - 1)
          s.ring[frame * 2] = Float(l) / 32768
          s.ring[frame * 2 + 1] = Float(r) / 32768
          s.stamp[frame] = s.timeline
          loudest = max(loudest, l.magnitude, r.magnitude)
        }
      }
      s.writeFrame += frames
      s.inPackets += 1
      s.inPeak = max(s.inPeak, Float(loudest) / 32768)

      // The smallest party delay that would still have played this packet in
      // time here; the server sets the delay from every phone's answer.
      if let offset = s.clockOffset {
        let ms = localMs + offset - capturedAt + (s.latency + 2 * s.ioBuffer) * 1000 + s.nudgeMs + 15
        if let last = s.needs.last, localMs - last.at < 1000 {
          s.needs[s.needs.count - 1].ms = max(last.ms, ms)
        } else {
          s.needs.append((localMs, ms))
        }
      }
    }
  }

  /// Schedules an Auto-sync probe to be heard at server time `at`.
  func addProbe(at serverMs: Double, variant: Int) {
    state.withLockUnchecked { $0.sounds.append((serverMs, variant & 1)) }
  }

  /// Schedules one test click ("Play test clicks") to be heard at server time `at`.
  func addClick(at serverMs: Double, high: Bool) {
    state.withLockUnchecked { s in
      guard s.sounds.count < 64 else { return }
      s.sounds.append((serverMs, high ? 3 : 2))
    }
  }

  /// Fills `frames` of output that will leave the engine at `hostSec`.
  func render(hostSec: Double, frames: Int, outRate: Double, left: UnsafeMutablePointer<Float>, right: UnsafeMutablePointer<Float>) {
    state.withLockUnchecked { s in
      for i in 0..<frames {
        left[i] = 0
        right[i] = 0
      }
      guard let offset = s.clockOffset else { return }
      // Server time at which the first of these frames is heard.
      let heardMs = (hostSec + s.latency) * 1000 + offset
      let fadeStep = Float(1 / (State.fadeSeconds * outRate))
      let fadeFrames = max(1, Int(State.fadeSeconds * outRate))
      // The frame from which Auto-sync wants quiet, if it is in this block.
      let quietFrame = s.quietFrom.map { Int(max(0, ($0 - heardMs) / 1000 * outRate).rounded(.up)) } ?? Int.max

      // Music: the sample captured `delay` ago, shifted by this iPhone's own
      // timing. The delay follows the party's shared plan, exactly as every
      // other phone does, so they stay together even while it changes.
      // The plan is read at the moment this sound is *due* (heard time plus
      // this iPhone's timing offset), as the web player does.
      let delay = Self.planAt(s.plan, heardMs + s.nudgeMs, fallback: s.delayMs)
      let ideal = (heardMs - delay.v + s.nudgeMs - s.anchorMs) / 1000 * s.rate
      var step = s.rate / outRate * (1 - delay.slope)
      let playing = s.writeFrame > s.timelineStart
      if playing {
        if let pos = s.readPos, !s.jumpNow, abs(ideal - pos) < 0.04 * s.rate {
          // Close: glide back onto the ideal line, at most 0.5% fast or slow.
          step *= 1 + min(0.005, max(-0.005, (ideal - pos) / s.rate * 0.5))
        } else {
          // Too far to glide: jump, cross-fading from where it was.
          if let pos = s.readPos {
            s.stats.jumps += 1
            if s.sample(at: pos) != nil {
              s.crossFrom = pos
              s.crossLeft = fadeFrames
            }
          }
          s.readPos = ideal
          s.jumpNow = false
        }
      }
      var pos = s.readPos ?? ideal
      // The Loudener hands each frame out `lookahead` frames later (it looks
      // that far ahead, on or off), so read the music that much early.
      let ahead = Double(Loudener.lookahead) * step
      var missed = false
      var any = false
      for i in 0..<frames {
        // This music frame is heard `lookahead` frames from now.
        s.gain += ((s.muted || i + Loudener.lookahead >= quietFrame ? 0 : 1) - s.gain) * 0.002
        var now = playing ? s.sample(at: pos + ahead) : nil
        if s.crossLeft > 0, let from = s.crossFrom {
          if let old = s.sample(at: from + ahead) {
            let k = Float(s.crossLeft) / Float(fadeFrames)  // 1 -> 0
            now = now.map { (old.l * k + $0.l * (1 - k), old.r * k + $0.r * (1 - k)) } ?? old
          }
          s.crossFrom = from + step
          s.crossLeft -= 1
        }
        var l: Float
        var r: Float
        if let now {
          s.env = min(1, s.env + fadeStep)
          s.held = now
          (l, r) = now
          any = true
        } else {
          // Run out: fade what was last heard instead of stopping dead.
          if s.env > 0 { missed = true }
          s.env = max(0, s.env - fadeStep)
          (l, r) = s.held
        }
        l *= s.env * s.gain
        r *= s.env * s.gain
        s.loudener.process(&l, &r, rate: outRate)
        left[i] = l
        right[i] = r
        pos += step
      }
      if playing { s.readPos = pos }
      if s.crossLeft <= 0 { s.crossFrom = nil }
      if playing {
        if missed || !any { s.stats.dropped += 1 } else { s.stats.played += 1 }
      }

      // Auto-sync probes and test clicks, straight on top.
      if !s.sounds.isEmpty {
        for k in s.sounds.indices {
          let kind = s.sounds[k].kind
          if s.soundCache[kind]?.rate != outRate {
            s.soundCache[kind] = (outRate, Self.makeSound(rate: outRate, kind: kind))
          }
          guard let sound = s.soundCache[kind]?.samples else { continue }
          // A phone that plays early (positive timing) is heard at `at - nudge`.
          let start = (heardMs - (s.sounds[k].atMs - s.nudgeMs)) / 1000 * outRate
          for i in 0..<frames {
            let idx = Int((start + Double(i)).rounded())
            if idx >= 0, idx < sound.count {
              left[i] += sound[idx]
              right[i] += sound[idx]
            }
          }
        }
        let endOfBuffer = heardMs + Double(frames) / outRate * 1000
        let nudge = s.nudgeMs
        s.sounds.removeAll { endOfBuffer - ($0.atMs - nudge) > 600 }
      }
    }
  }

  /// The block the audio engine calls for more sound. Built here, outside any
  /// actor, because it runs on the audio thread.
  static func renderBlock(_ buffer: SpeakerBuffer, outRate: Double) -> AVAudioSourceNodeRenderBlock {
    { _, timestamp, frameCount, bufferList in
      let stamp = timestamp.pointee
      let hostSec = stamp.mFlags.contains(.hostTimeValid)
        ? AVAudioTime.seconds(forHostTime: stamp.mHostTime) : CACurrentMediaTime()
      let buffers = UnsafeMutableAudioBufferListPointer(bufferList)
      guard let first = buffers.first, let left = first.mData?.assumingMemoryBound(to: Float.self) else { return noErr }
      let right = buffers.count > 1 ? buffers[1].mData?.assumingMemoryBound(to: Float.self) : nil
      buffer.render(hostSec: hostSec, frames: Int(frameCount), outRate: outRate, left: left, right: right ?? left)
      return noErr
    }
  }

  /// One of the short sounds, at the level it is played.
  private static func makeSound(rate: Double, kind: Int) -> [Float] {
    kind >= 2 ? makeClick(rate: rate, high: kind == 3) : makeProbe(rate: rate, variant: kind).map { $0 * 0.9 }
  }

  /// A test click: the same short "tick" the web page plays (`beeps` in
  /// public/audio.js): a triangle wave that starts at once and dies away.
  static func makeClick(rate: Double, high: Bool) -> [Float] {
    let hz = high ? 1568.0 : 1046.0
    let attack = 0.002, tail = 0.09, length = 0.1
    var out = [Float](repeating: 0, count: Int((length * rate).rounded()))
    for i in out.indices {
      let t = Double(i) / rate
      let level = t < attack ? 0.9 * t / attack : 0.9 * pow(0.001 / 0.9, min(1, (t - attack) / (tail - attack)))
      let p = (hz * t).truncatingRemainder(dividingBy: 1)
      let wave = p < 0.25 ? 4 * p : p < 0.75 ? 2 - 4 * p : 4 * p - 4
      out[i] = Float(level * wave)
    }
    return out
  }

  /// The Auto-sync probe: three quick sweeps. Must match `makeProbe` in
  /// public/calibrate.js exactly, or the listening device won't recognise it.
  static func makeProbe(rate: Double, variant: Int) -> [Float] {
    let lowHz = 1500.0, highHz = 6000.0, sweepMs = 50.0
    let startsMs = [0.0, 120.0, 250.0]
    let rising = variant & 1 == 0 ? [true, false, true] : [false, true, false]
    var out = [Float](repeating: 0, count: Int(((startsMs[2] + sweepMs) / 1000 * rate).rounded()) + 1)
    let n = Int((sweepMs / 1000 * rate).rounded())
    let duration = Double(n) / rate
    let fade = Int((0.2 * Double(n)).rounded())
    for (k, startMs) in startsMs.enumerated() {
      let f0 = rising[k] ? lowHz : highHz
      let f1 = rising[k] ? highHz : lowHz
      let at = Int((startMs / 1000 * rate).rounded())
      for i in 0..<n where at + i < out.count {
        let t = Double(i) / rate
        let phase = 2 * Double.pi * (f0 * t + (f1 - f0) * t * t / (2 * duration))
        var window = 1.0
        if i < fade {
          window = 0.5 - 0.5 * cos(Double.pi * Double(i) / Double(fade))
        } else if i >= n - fade {
          window = 0.5 - 0.5 * cos(Double.pi * Double(n - 1 - i) / Double(fade))
        }
        out[at + i] += Float(sin(phase) * window)
      }
    }
    return out
  }
}

/// Loud mode for this iPhone's own speaker: make a small phone speaker sound
/// as much like a real speaker as it can, the way a portable speaker's own
/// sound processing does. Matches Loudness in public/audio.js.
///   1. Tone: cut the deep bass the speaker can't play (it only rattles and
///      eats headroom), a little of the boxy low-mids, lift the presence
///      range where ears are most sensitive, and add a touch of treble.
///   2. Bass a phone can play: the overtones of the bass notes, made from the
///      bass itself and put where this speaker can play them. The ear hears
///      the missing low note from its overtones.
///   3. Density: a slow compressor brings the quiet parts of a song up
///      towards the loud parts.
///   4. Level: a strong, fixed boost, with a limiter that holds the peaks
///      just under full scale. It looks `lookahead` frames ahead, so it never
///      has to clip; SpeakerBuffer reads the music that much early, always
///      (on or off), so the sound still leaves exactly on time.
nonisolated struct Biquad: Sendable {
  var b0: Float = 1, b1: Float = 0, b2: Float = 0, a1: Float = 0, a2: Float = 0
  var x1: Float = 0, x2: Float = 0, y1: Float = 0, y2: Float = 0

  mutating func run(_ x: Float) -> Float {
    let y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
    x2 = x1
    x1 = x
    y2 = y1
    y1 = y
    return y
  }

  // The RBJ audio-EQ cookbook.
  private init(_ b0: Double, _ b1: Double, _ b2: Double, _ a0: Double, _ a1: Double, _ a2: Double) {
    self.b0 = Float(b0 / a0)
    self.b1 = Float(b1 / a0)
    self.b2 = Float(b2 / a0)
    self.a1 = Float(a1 / a0)
    self.a2 = Float(a2 / a0)
  }

  init() {}

  static func highPass(_ f: Double, q: Double, rate: Double) -> Biquad {
    let w = 2 * Double.pi * f / rate, al = sin(w) / (2 * q), c = cos(w)
    return Biquad((1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + al, -2 * c, 1 - al)
  }

  static func lowPass(_ f: Double, q: Double, rate: Double) -> Biquad {
    let w = 2 * Double.pi * f / rate, al = sin(w) / (2 * q), c = cos(w)
    return Biquad((1 - c) / 2, 1 - c, (1 - c) / 2, 1 + al, -2 * c, 1 - al)
  }

  static func peak(_ f: Double, q: Double, db: Double, rate: Double) -> Biquad {
    let w = 2 * Double.pi * f / rate, al = sin(w) / (2 * q), c = cos(w), A = pow(10, db / 40)
    return Biquad(1 + al * A, -2 * c, 1 - al * A, 1 + al / A, -2 * c, 1 - al / A)
  }

  static func highShelf(_ f: Double, db: Double, rate: Double) -> Biquad {
    let w = 2 * Double.pi * f / rate, c = cos(w), A = pow(10, db / 40)
    let al = sin(w) / 2 * sqrt(2.0)  // shelf slope 1
    let r = 2 * sqrt(A) * al
    return Biquad(
      A * ((A + 1) + (A - 1) * c + r), -2 * A * ((A - 1) + (A + 1) * c), A * ((A + 1) + (A - 1) * c - r),
      (A + 1) - (A - 1) * c + r, 2 * ((A - 1) - (A + 1) * c), (A + 1) - (A - 1) * c - r)
  }
}

nonisolated struct Loudener: Sendable {
  var on = false
  /// How far ahead the limiter looks, in output frames (about 1.3 ms).
  static let lookahead = 64
  static let cutHz = 130.0  // below this a phone speaker mostly rattles
  static let bassDrive: Float = 3  // into the overtone maker
  static let bassMix: Float = 0.5  // how much of the made overtones is added
  static let compThreshold: Float = -12  // dB, slow compressor: evens out loud and soft parts
  static let compRatio: Float = 2
  static let compKnee: Float = 10
  static let compMakeup: Float = 5.8  // dB; with `drive`, near-silence comes up 14 dB at most
  static let drive: Float = 2.5  // +8 dB into the limiter
  static let ceiling: Float = 0.94  // the limiter holds peaks here (-0.5 dBFS)

  private var rate = 0.0
  private var tone: [[Biquad]] = [[], []]  // per channel: cut, cut, boxy, presence, treble
  private var bassLow: [Biquad] = []
  private var bassBand: [Biquad] = []
  private var power: Float = 0  // the slow compressor's level (mean square)
  private var compAttack: Float = 1
  private var compRelease: Float = 1
  private var g: Float = 1  // the limiter's gain right now
  private var attack: Float = 1
  private var release: Float = 1
  private var mix: Float = 0  // 0 = plain sound, 1 = Loud mode, gliding between
  private var mixStep: Float = 1
  // The last `lookahead` frames: plain and processed, and the limiter gain
  // each processed frame needs.
  private var dryL = [Float](repeating: 0, count: lookahead), dryR = [Float](repeating: 0, count: lookahead)
  private var wetL = [Float](repeating: 0, count: lookahead), wetR = [Float](repeating: 0, count: lookahead)
  private var need = [Float](repeating: 1, count: lookahead)
  private var w = 0

  /// Sets the filters up for a sample rate.
  private mutating func prepare(rate: Double) {
    self.rate = rate
    let chain = { () -> [Biquad] in
      [
        .highPass(Self.cutHz, q: 0.541, rate: rate), .highPass(Self.cutHz, q: 1.307, rate: rate),
        .peak(350, q: 1, db: -2, rate: rate), .peak(2800, q: 0.9, db: 3, rate: rate), .highShelf(8000, db: 2, rate: rate),
      ]
    }
    tone = [chain(), chain()]
    bassLow = [.lowPass(Self.cutHz, q: 0.541, rate: rate), .lowPass(Self.cutHz, q: 1.307, rate: rate)]
    // The overtones only: the note itself (which this speaker can't play) is cut steeply.
    bassBand = [.highPass(120, q: 0.541, rate: rate), .highPass(120, q: 1.307, rate: rate), .lowPass(700, q: 0.707, rate: rate)]
    compAttack = Float(1 - exp(-1 / (0.010 * rate)))
    compRelease = Float(1 - exp(-1 / (0.25 * rate)))
    attack = Float(1 - exp(-4 / Double(Self.lookahead)))
    release = Float(1 - exp(-1 / (0.08 * rate)))
    mixStep = Float(1 / (0.05 * rate))
    for i in 0..<Self.lookahead {
      dryL[i] = 0
      dryR[i] = 0
      wetL[i] = 0
      wetR[i] = 0
      need[i] = 1
    }
  }

  /// The overtones of a bass note: an odd part (rounded clipping) and an
  /// even part (folding), so a note's 2nd, 3rd and 4th overtones are all there.
  static func overtones(_ x: Float) -> Float { 0.7 * Float(tanh(Double(2 * x))) + 0.6 * abs(x) }

  /// The slow compressor's gain change, in dB, for a level in dB.
  static func compGain(_ db: Float) -> Float {
    let over = db - compThreshold
    let slope = 1 / compRatio - 1
    if over <= -compKnee / 2 { return compMakeup }
    if over >= compKnee / 2 { return over * slope + compMakeup }
    let k = over + compKnee / 2
    return slope * k * k / (2 * compKnee) + compMakeup
  }

  /// Takes the sample `lookahead` frames before the one it returns: the
  /// caller feeds the music that much early.
  mutating func process(_ l: inout Float, _ r: inout Float, rate: Double) {
    if rate != self.rate { prepare(rate: rate) }
    // Loud mode, worked out all the time so switching it is smooth.
    var ml = l
    var mr = r
    for k in tone[0].indices {
      ml = tone[0][k].run(ml)
      mr = tone[1][k].run(mr)
    }
    var low = (l + r) * 0.5
    for k in bassLow.indices { low = bassLow[k].run(low) }
    var bass = Self.overtones(low * Self.bassDrive)
    for k in bassBand.indices { bass = bassBand[k].run(bass) }
    bass *= Self.bassMix
    ml += bass
    mr += bass
    let p = (ml * ml + mr * mr) * 0.5
    power += (p - power) * (p > power ? compAttack : compRelease)
    let cg = Float(pow(10, Double(Self.compGain(10 * log10(power + 1e-12)) / 20))) * Self.drive
    ml *= cg
    mr *= cg

    // Into the look-ahead window.
    dryL[w] = l
    dryR[w] = r
    wetL[w] = ml
    wetR[w] = mr
    let peak = max(abs(ml), abs(mr))
    need[w] = peak > Self.ceiling ? Self.ceiling / peak : 1
    w = (w + 1) % Self.lookahead
    // Out of it: the oldest frame, with the gain the whole window needs.
    var want: Float = 1
    for v in need where v < want { want = v }
    g += (want - g) * (want < g ? attack : release)
    let target: Float = on ? 1 : 0
    mix = mix < target ? min(target, mix + mixStep) : max(target, mix - mixStep)
    if mix <= 0 {
      l = dryL[w]
      r = dryR[w]
    } else {
      let ol = Self.softClip(wetL[w] * g)
      let orr = Self.softClip(wetR[w] * g)
      l = dryL[w] + (ol - dryL[w]) * mix
      r = dryR[w] + (orr - dryR[w]) * mix
    }
  }

  /// Leaves everything below 0.95 alone and rounds off anything above, so a
  /// peak the limiter was too slow for never clips hard.
  static func softClip(_ x: Float) -> Float {
    let a = abs(x)
    guard a > 0.95 else { return x }
    let over = (a - 0.95) / 0.05
    return (x < 0 ? -1 : 1) * (0.95 + 0.05 * Float(tanh(Double(over))))
  }
}

extension Data {
  /// Reads a little-endian integer `offset` bytes into the data.
  nonisolated func readLittleEndian<T: FixedWidthInteger>(_ type: T.Type, at offset: Int) -> T {
    withUnsafeBytes { T(littleEndian: $0.loadUnaligned(fromByteOffset: offset, as: T.self)) }
  }
}
