import ActivityKit
import Foundation

/// Keeps the host's Live Activity in step with the party. While the party
/// server is this app (LocalParty), it reads the party straight from it every
/// couple of seconds, which goes on while the music app is in front.
@MainActor
final class PartyActivityController {
  static let shared = PartyActivityController()

  private typealias State = PartyActivityAttributes.ContentState
  private var room: String?
  private var last: State?
  private var timer: Timer?
  private var pushedAt = Date.distantPast

  /// If the app stops updating the card (force-quit, crash), iOS marks it
  /// stale after this long and it shows "Party ended" instead of old news.
  private static let staleAfter: TimeInterval = 30

  /// When the app opens: a card left by a run that was force-quit is old
  /// news, unless the page picks the same party back up within a few seconds.
  func appLaunched() {
    Task {
      try? await Task.sleep(for: .seconds(8))
      for old in Activity<PartyActivityAttributes>.activities where old.attributes.room != room {
        await old.end(nil, dismissalPolicy: .immediate)
      }
    }
  }

  /// A party started (or the page reloaded into one).
  func start(room: String) {
    guard ActivityAuthorizationInfo().areActivitiesEnabled, self.room != room else { return }
    self.room = room
    last = nil
    Task {
      // One party at a time: end any left from before (an old code, or a crash).
      for old in Activity<PartyActivityAttributes>.activities where old.attributes.room != room {
        await old.end(nil, dismissalPolicy: .immediate)
      }
      if !Activity<PartyActivityAttributes>.activities.contains(where: { $0.attributes.room == room }) {
        let first = State(speakers: 1, live: false, quiet: false, stopped: false)
        _ = try? Activity.request(
          attributes: PartyActivityAttributes(room: room),
          content: .init(state: first, staleDate: .now + Self.staleAfter))
      }
      refresh()
    }
    timer?.invalidate()
    timer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { _ in
      Task { @MainActor in PartyActivityController.shared.refresh() }
    }
  }

  /// The host ended the party.
  func end() {
    timer?.invalidate()
    timer = nil
    room = nil
    last = nil
    Task {
      for old in Activity<PartyActivityAttributes>.activities { await old.end(nil, dismissalPolicy: .immediate) }
    }
  }

  /// The page told us how the party is doing (used when the server is elsewhere).
  func pageSaid(_ state: PartyActivityAttributes.ContentState) {
    guard !LocalParty.isRunning else { return }
    push(state)
  }

  private func refresh() {
    guard let room, LocalParty.isRunning else { return }
    Task {
      let status = await LocalParty.status(room: room)
      guard self.room == room else { return }
      push(status ?? State(speakers: 0, live: false, quiet: false, stopped: false, gone: true))
    }
  }

  private func push(_ state: State) {
    // Send changes at once, and the same state now and then to keep it fresh.
    guard let room, state != last || Date.now.timeIntervalSince(pushedAt) > Self.staleAfter / 3 else { return }
    last = state
    pushedAt = .now
    let content = ActivityContent(state: state, staleDate: .now + Self.staleAfter)
    Task {
      for activity in Activity<PartyActivityAttributes>.activities where activity.attributes.room == room {
        await activity.update(content)
      }
    }
  }
}
