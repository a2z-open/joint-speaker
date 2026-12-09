// Checks the broadcast's Leveler (ios/Broadcast/Leveler.swift) on a Mac: it
// may lift quiet music back up, but must never make the hiss between songs
// loud, and must never change level in a step.
//
// Run from the repository root:
//   swiftc -O -parse-as-library ios/Broadcast/Leveler.swift ios/Broadcast/PCMChunk.swift ios/Shared/PartySession.swift \
//     test/native/leveler-test.swift -o /tmp/leveler-test && /tmp/leveler-test

import Foundation

@main
struct LevelerTest {
  static var failures = 0

  static func check(_ ok: Bool, _ what: String) {
    print(ok ? "ok   " : "FAIL ", what)
    if !ok { failures += 1 }
  }

  /// 10 ms of a 440 Hz tone at `level`, plus a whisper of noise.
  static func chunk(_ n: Int, level: Float, noise: Float = 0.0005) -> PCMChunk {
    var samples = [Int16](repeating: 0, count: 960)
    var peak: Float = 0
    for f in 0..<480 {
      let v = level * Float(sin(2 * Double.pi * 440 * Double(n * 480 + f) / 48000)) + noise * Float.random(in: -1...1)
      samples[f * 2] = Int16(max(-1, min(1, v)) * 32767)
      samples[f * 2 + 1] = samples[f * 2]
      peak = max(peak, abs(v))
    }
    return PCMChunk(samples: samples, sampleRate: 48000, hostTime: Double(n) * 0.01, peak: peak)
  }

  static func main() {
    var leveler = Leveler()
    leveler.playsAlong = { true }
    var n = 0
    var steps: Float = 0
    var last: Int16 = 0
    func feed(seconds: Double, level: Float) -> Float {
      var out: Float = 0
      for _ in 0..<Int(seconds * 100) {
        var c = chunk(n, level: level)
        leveler.process(&c, now: Double(n) * 0.01)
        n += 1
        out = max(out, c.peak)
        // How far the level moves between neighbouring samples beyond what
        // the tone itself does (a step in gain shows up as a jump).
        for i in stride(from: 0, to: c.samples.count, by: 2) {
          steps = max(steps, abs(Float(c.samples[i]) - Float(last)) / 32768)
          last = c.samples[i]
        }
      }
      return out
    }

    // The music app turned down to a quarter: lifted back up near full level.
    _ = feed(seconds: 15, level: 0.22)
    let lifted = feed(seconds: 1, level: 0.22)
    check(lifted > 0.8 && lifted <= 0.98, "quiet music lifted to \(String(format: "%.2f", lifted))")

    // The pause between songs: only hiss. It must stay a whisper.
    let gap = feed(seconds: 4, level: 0)
    check(gap < 0.003, "the gap between songs stays quiet (peak \(String(format: "%.4f", gap)))")
    check(leveler.gainNow <= Leveler.maxGain, "gain never above \(Leveler.maxGain) (now \(leveler.gainNow))")

    // A long silence with a very quiet start: still never more than +12 dB.
    leveler = Leveler()
    leveler.playsAlong = { true }
    _ = feed(seconds: 30, level: 0.005)
    check(leveler.gainNow <= 4.01, "a near-silent stretch gets at most +12 dB (gain \(String(format: "%.2f", leveler.gainNow)))")

    // The next song starts loud: no overload, no step.
    let loud = feed(seconds: 2, level: 0.9)
    check(loud <= 0.99, "a loud start is never clipped (peak \(String(format: "%.3f", loud)))")
    // A 440 Hz tone at 0.9 moves at most 0.052 per sample.
    check(steps < 0.08, "the level never jumps (biggest step \(String(format: "%.3f", steps)))")

    // Quiet music lifted high, then the music suddenly comes at full level
    // (the music app is no longer turned down): not even the first
    // moment of that chunk may be clipped.
    leveler = Leveler()
    leveler.playsAlong = { true }
    _ = feed(seconds: 15, level: 0.22)
    let high = leveler.gainNow
    var sudden = chunk(n, level: 0.9)
    leveler.process(&sudden, now: Double(n) * 0.01)
    n += 1
    let clipped = stride(from: 0, to: sudden.samples.count, by: 2).filter { abs(Int(sudden.samples[$0])) >= 32767 }.count
    check(high > 3 && clipped == 0, "a sudden loud chunk after a high gain (\(String(format: "%.1f", high))) is not clipped (\(clipped) clipped samples)")

    print(failures == 0 ? "\nAll passed." : "\n\(failures) FAILED.")
    exit(failures == 0 ? 0 : 1)
  }
}
