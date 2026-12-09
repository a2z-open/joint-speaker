#if os(iOS)
  import ActivityKit
#endif
import Foundation

/// The Live Activity on the host's Lock Screen and Dynamic Island: the party
/// code, how many phones are playing, and whether the music is going out.
/// The app starts and updates it (PartyActivityController); the Widgets
/// extension draws it.
nonisolated struct PartyActivityAttributes {
  struct ContentState: Codable, Hashable, Sendable {
    var speakers: Int
    var live: Bool
    var quiet: Bool
    var stopped: Bool
    /// The party server can't be reached (the app was closed, or it lost track).
    var gone: Bool = false

    var headline: String {
      if gone { return "Party ended" }
      if live && quiet { return "Music paused" }
      if live { return "Live" }
      if stopped { return "Streaming stopped" }
      return "Not streaming"
    }

    var phones: String { speakers == 1 ? "1 phone" : "\(speakers) phones" }
  }

  var room: String
}

#if os(iOS)
  // A Live Activity only exists on iOS. The party server's Mac test build
  // (test/native/party-server-main.swift) uses the plain type above.
  extension PartyActivityAttributes: ActivityAttributes {}
#endif
