import Foundation

/// Brings the captured sound back up to full level while this iPhone is also
/// a party speaker (HostSpeaker, which plays along while this iPhone streams).
///
/// In that mode iOS may turn the music app down a little, and the broadcast may
/// receive that quieter sound. Party music regularly reaches full level, so
/// the loudest moment of the last 20 seconds tells how far it was turned
/// down. With the switch off it does nothing.
///
/// It must never raise noise: between songs, and in a quiet intro, there is
/// little but hiss, and a big gain would make that hiss loud on every phone.
/// So the gain is capped at a modest boost, it is not raised during quiet
/// stretches, and every change is spread smoothly over the chunk.
struct Leveler {
  /// At most +12 dB. More only ever made noise louder, not music.
  static let maxGain: Float = 4
  /// Sound this far below the loudest of the last 20 s is a pause between
  /// songs or a fade: the gain holds still there and never climbs.
  static let quietBelow: Float = 0.1  // -20 dB

  /// Whether this iPhone plays along (replaceable for tests).
  var playsAlong: @Sendable () -> Bool = { HostSpeakerFlag.isOn }

  private var active = false
  private var gain: Float = 1
  private var peaks: [(at: Double, peak: Float)] = []  // loudest sample per second
  private var since = 0.0
  private var flag = false
  private var flagReadAt = -10.0

  /// The gain in use right now (1 when levelling is off).
  var gainNow: Float { active ? gain : 1 }

  /// Applies the gain to `chunk` in place. `now` is in seconds.
  mutating func process(_ chunk: inout PCMChunk, now: Double) {
    if now - flagReadAt > 0.5 {
      flagReadAt = now
      flag = playsAlong()
    }
    if flag != active {
      active = flag
      peaks.removeAll()
      since = now
    }
    // Switched off: ease back to no gain rather than dropping at once.
    var from = gain
    if !active, gain == 1 { return }

    var target: Float = 1
    if active {
      if let last = peaks.last, now - last.at < 1 {
        peaks[peaks.count - 1].peak = max(last.peak, chunk.peak)
      } else {
        peaks.append((now, chunk.peak))
      }
      peaks.removeAll { now - $0.at > 20 }
      let loudest = peaks.map(\.peak).max() ?? 0
      target = gain
      // Wait for a second of sound before trusting it.
      if now - since > 1, loudest > 0.01 { target = min(Self.maxGain, max(1, 0.9 / loudest)) }
      // A quiet stretch: hold, never climb (but still come down if needed).
      if chunk.peak < loudest * Self.quietBelow { target = min(target, gain) }
    }
    let seconds = Double(chunk.frames) / Double(max(1, chunk.sampleRate))
    if target > gain {
      gain = min(target, gain * Float(pow(10, 3 * seconds / 20)))  // +3 dB a second
    } else {
      gain = max(target, gain * Float(pow(10, -12 * seconds / 20)))  // -12 dB a second
    }
    // Never past full scale: not even at the start of this chunk, where the
    // ramp below would still use the old, higher gain and clip hard.
    if chunk.peak * gain > 0.98 {
      gain = max(1, 0.98 / max(chunk.peak, 0.0001))
      from = min(from, gain)
    }
    if !active, abs(gain - 1) < 0.01 { gain = 1 }

    // Spread the change from `from` to `gain` over the chunk: no steps.
    let to = gain
    guard from > 1.001 || to > 1.001 else { return }
    let frames = chunk.frames
    var peak: Float = 0
    for f in 0..<frames {
      let g = from + (to - from) * Float(f + 1) / Float(max(1, frames))
      for c in 0..<2 {
        let i = f * 2 + c
        let v = max(-32768, min(32767, Float(chunk.samples[i]) * g))
        chunk.samples[i] = Int16(v)
        peak = max(peak, abs(v) / 32768)
      }
    }
    chunk.peak = min(1, peak)
  }
}
