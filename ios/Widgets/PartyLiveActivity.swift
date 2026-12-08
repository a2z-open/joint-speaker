import ActivityKit
import SwiftUI
import WidgetKit

@main
struct JointSpeakerWidgets: WidgetBundle {
  var body: some Widget {
    PartyLiveActivity()
  }
}

/// The party on the host's Lock Screen and in the Dynamic Island, so they
/// can see the code and how it's going without opening the app.
struct PartyLiveActivity: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: PartyActivityAttributes.self) { context in
      LockScreenView(room: context.attributes.room, state: context.shown)
        .activityBackgroundTint(Color(red: 0.055, green: 0.055, blue: 0.063))
        .activitySystemActionForegroundColor(.white)
    } dynamicIsland: { context in
      let state = context.shown
      return DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          VStack(alignment: .leading, spacing: 2) {
            Text("CODE").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
            Text(context.attributes.room).font(.system(.title, design: .rounded).weight(.bold)).monospaced()
          }
          .padding(.leading, 6)
        }
        DynamicIslandExpandedRegion(.trailing) {
          VStack(alignment: .trailing, spacing: 2) {
            Text("PHONES").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
            Text("\(state.speakers)").font(.system(.title, design: .rounded).weight(.bold))
          }
          .padding(.trailing, 6)
        }
        DynamicIslandExpandedRegion(.bottom) {
          StatusLine(state: state).padding(.top, 4)
        }
      } compactLeading: {
        // Just the code: it's what guests ask for, and space here is tight.
        Text(context.attributes.room)
          .font(.system(.callout, design: .rounded).weight(.bold)).monospaced()
          .lineLimit(1).minimumScaleFactor(0.7)
          .padding(.leading, 4)
      } compactTrailing: {
        HStack(spacing: 3) {
          Image(systemName: "hifispeaker.2.fill").font(.caption2)
          Text("\(state.speakers)").font(.callout.weight(.semibold))
        }
        .foregroundStyle(state.color)
      } minimal: {
        Image(systemName: "hifispeaker.2.fill").font(.caption2).foregroundStyle(state.color)
      }
      .keylineTint(state.color)
    }
  }
}

private struct LockScreenView: View {
  let room: String
  let state: PartyActivityAttributes.ContentState

  var body: some View {
    HStack(alignment: .center) {
      VStack(alignment: .leading, spacing: 4) {
        Text("JOINT SPEAKER · CODE")
          .font(.caption2.weight(.semibold)).tracking(0.6)
          .foregroundStyle(.white.opacity(0.55))
        Text(room)
          .font(.system(size: 40, weight: .bold, design: .rounded)).monospaced()
          .foregroundStyle(.white)
      }
      Spacer(minLength: 12)
      VStack(alignment: .trailing, spacing: 8) {
        StatusPill(state: state)
        if !state.gone {
          Label(state.phones, systemImage: "hifispeaker.2.fill")
            .font(.subheadline.weight(.medium))
            .foregroundStyle(.white.opacity(0.8))
        }
      }
    }
    .padding(.horizontal, 20)
    .padding(.vertical, 16)
  }
}

private struct StatusPill: View {
  let state: PartyActivityAttributes.ContentState

  var body: some View {
    HStack(spacing: 6) {
      Dot(state: state)
      Text(state.headline).font(.subheadline.weight(.semibold))
    }
    .foregroundStyle(.white)
    .padding(.horizontal, 10)
    .padding(.vertical, 5)
    .background(state.color.opacity(0.22), in: Capsule())
  }
}

private struct StatusLine: View {
  let state: PartyActivityAttributes.ContentState

  var body: some View {
    HStack(spacing: 6) {
      Dot(state: state)
      Text(state.headline).font(.subheadline.weight(.semibold))
      if let hint = state.hint {
        Text("· \(hint)").font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
      }
      Spacer()
    }
  }
}

private struct Dot: View {
  let state: PartyActivityAttributes.ContentState
  var body: some View { Circle().fill(state.color).frame(width: 8, height: 8) }
}

extension ActivityViewContext<PartyActivityAttributes> {
  /// The app stopped updating it (closed, or crashed): don't show old news.
  var shown: PartyActivityAttributes.ContentState {
    guard isStale else { return state }
    var gone = state
    gone.gone = true
    return gone
  }
}

extension PartyActivityAttributes.ContentState {
  /// The app's own colors: red for live, amber for a pause, grey otherwise.
  var color: Color {
    if gone { return .gray }
    if live && quiet { return Color(red: 1, green: 0.698, blue: 0.141) }
    if live { return Color(red: 1, green: 0.231, blue: 0.188) }
    if stopped { return Color(red: 1, green: 0.698, blue: 0.141) }
    return .gray
  }

  var hint: String? {
    if gone { return "open Joint Speaker" }
    if live && quiet { return "press play in your music app" }
    if live { return nil }
    return "open the app to stream"
  }
}

#Preview("Lock Screen", as: .content, using: PartyActivityAttributes(room: "RDNK")) {
  PartyLiveActivity()
} contentStates: {
  PartyActivityAttributes.ContentState(speakers: 4, live: true, quiet: false, stopped: false)
  PartyActivityAttributes.ContentState(speakers: 4, live: true, quiet: true, stopped: false)
  PartyActivityAttributes.ContentState(speakers: 1, live: false, quiet: false, stopped: true)
}
