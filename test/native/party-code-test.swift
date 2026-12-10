// Checks that a party code made from the host's place on the Wi-Fi leads a
// phone on the same Wi-Fi back to the host (PartyFinder.addressCodes and
// PartyFinder.hostAddress), for home, hotspot, dorm-sized and too-big networks.
//
// Run from the repository root:
//   swiftc -O -parse-as-library ios/JointSpeaker/PartyFinder.swift test/native/party-code-test.swift \
//     -o /tmp/party-code-test && /tmp/party-code-test

import Foundation

@main
struct PartyCodeTest {
  static var failures = 0

  static func check(_ ok: Bool, _ what: String) {
    if !ok {
      failures += 1
      print("FAIL: \(what)")
    }
  }

  static func ip(_ text: String) -> UInt32 {
    text.split(separator: ".").reduce(0) { $0 << 8 | UInt32($1)! }
  }

  static func mask(_ bits: Int) -> UInt32 { bits == 0 ? 0 : UInt32.max << (32 - bits) }

  static func main() {
    // Every code letter round-trips, and only real code letters are accepted.
    for n: UInt64 in [0, 1, 23, 24, 331_775, 123_456] {
      check(PartyFinder.number(for: PartyFinder.code(for: n)) == n, "round trip \(n)")
    }
    check(PartyFinder.code(for: 0) == "AAAA", "0 is AAAA")
    check(PartyFinder.number(for: "ABIO") == nil, "I and O are not code letters")
    check(PartyFinder.number(for: "abcd") == PartyFinder.number(for: "ABCD"), "lower case is fine")
    check(PartyFinder.number(for: "ABC") == nil, "3 letters is not a code")

    // (network, host, guest): every code the host offers leads the guest to it.
    let cases: [(String, Int, String, String)] = [
      ("home Wi-Fi", 24, "192.168.1.23", "192.168.1.77"),
      ("hotspot", 28, "172.20.10.1", "172.20.10.4"),
      ("dorm Wi-Fi like this one", 15, "10.18.195.175", "10.19.79.219"),
      ("big office", 14, "10.40.3.9", "10.42.250.1"),
      ("top of a big network", 15, "10.19.255.254", "10.18.0.5"),
    ]
    for (name, bits, host, guest) in cases {
      let codes = PartyFinder.addressCodes(address: ip(host), mask: mask(bits), limit: 50)
      check(!codes.isEmpty, "\(name): has codes")
      check(Set(codes).count == codes.count, "\(name): codes differ")
      for code in codes {
        check(code.count == 4 && PartyFinder.number(for: code) != nil, "\(name): \(code) is a real code")
        let found = PartyFinder.hostAddress(code: code, address: ip(guest), mask: mask(bits))
        check(found == ip(host), "\(name): \(code) leads to \(found.map(PartyFinder.dotted) ?? "nothing"), not \(host)")
      }
      print("\(name): \(codes.count) codes, e.g. \(codes.prefix(3).joined(separator: " "))")
    }

    // A network too big for 4 letters: no address codes, and codes point nowhere.
    check(PartyFinder.addressCodes(address: ip("10.5.6.7"), mask: mask(13)).isEmpty, "/13 is too big")
    check(PartyFinder.hostAddress(code: "BCDE", address: ip("10.5.6.7"), mask: mask(13)) == nil, "/13 points nowhere")
    // The network's own first and last addresses are never a host.
    check(PartyFinder.addressCodes(address: ip("192.168.1.0"), mask: mask(24)).isEmpty, "network address")
    check(PartyFinder.addressCodes(address: ip("192.168.1.255"), mask: mask(24)).isEmpty, "broadcast address")
    // A code pointing at the guest itself is no answer.
    let own = PartyFinder.addressCodes(address: ip("192.168.1.9"), mask: mask(24), limit: 1)[0]
    check(PartyFinder.hostAddress(code: own, address: ip("192.168.1.9"), mask: mask(24)) == nil, "own address")
    // Codes on a dorm-sized network: only a couple per phone, but always valid.
    let dorm = PartyFinder.addressCodes(address: ip("10.18.195.175"), mask: mask(15), limit: 50)
    check(dorm.count == 3 || dorm.count == 2, "a /15 network gives 2 or 3 codes per phone, got \(dorm.count)")

    print(failures == 0 ? "All party code checks passed." : "\(failures) checks failed.")
    exit(failures == 0 ? 0 : 1)
  }
}
