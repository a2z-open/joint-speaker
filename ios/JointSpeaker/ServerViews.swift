import SwiftUI

#if DEBUG
/// Asks for the server address. Only in testing builds, when the built-in
/// server didn't start; the App Store build shows StartFailedView instead.
struct ServerSetupView: View {
  let onConnect: (URL) -> Void

  @State private var address = ServerAddress.lastTyped
  @FocusState private var focused: Bool

  private var url: URL? { ServerAddress.parse(address) }

  var body: some View {
    StageCard {
      Text("Joint Speaker")
        .ui(.title2, bold: true)
      Text("Server address")
        .ui(.callout)
        .foregroundStyle(Stage.text2)

      TextField("192.168.1.20:3000", text: $address)
        .ui(.callout)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .keyboardType(.URL)
        .submitLabel(.go)
        .focused($focused)
        .onSubmit(connect)
        .padding(.horizontal, 16)
        .frame(height: 52)
        .background(Stage.fill, in: .capsule)
        .padding(.top, 8)

      PillButton(title: "Connect", style: .primary, action: connect)
        .disabled(url == nil)
        .opacity(url == nil ? 0.5 : 1)

      Text("The address the server prints when it starts, or your online server")
        .ui(.footnote)
        .foregroundStyle(Stage.text3)
        .multilineTextAlignment(.center)
    }
    .onAppear { focused = address.isEmpty }
  }

  private func connect() {
    guard let url else { return }
    ServerAddress.lastTyped = address
    onConnect(url)
  }
}
#endif

/// The party server built into this app didn't start (very rare).
struct StartFailedView: View {
  let retry: () -> Void

  var body: some View {
    StageCard {
      Text("Couldn’t start the party")
        .ui(.title2, bold: true)
      Text("Something on this iPhone got in the way. Try again, or close Joint Speaker and open it again.")
        .ui(.callout)
        .foregroundStyle(Stage.text2)
        .multilineTextAlignment(.center)
        .padding(.bottom, 6)
      PillButton(title: "Try again", style: .primary, action: retry)
    }
  }
}

/// While the party page loads. A server that was asleep can take a while.
struct ConnectingView: View {
  @State private var slow = false

  var body: some View {
    StageCard {
      ProgressView()
        .tint(Stage.pink)
        .controlSize(.large)
        .padding(.bottom, 4)
      Text(slow ? "Waking up the party server" : "Connecting")
        .ui(.title2, bold: true)
      if slow {
        Text("This can take up to a minute the first time.")
          .ui(.callout)
          .foregroundStyle(Stage.text2)
          .multilineTextAlignment(.center)
      }
    }
    .task {
      try? await Task.sleep(for: .seconds(6))
      slow = true
    }
  }
}

/// Shown when the party page can't be reached. Keeps retrying by itself.
struct OfflineView: View {
  let retry: () -> Void
  var changeServer: (() -> Void)?

  var body: some View {
    StageCard {
      Text("Can’t reach the party")
        .ui(.title2, bold: true)
      Text("Trying again…")
        .ui(.callout)
        .foregroundStyle(Stage.text2)
        .multilineTextAlignment(.center)
        .padding(.bottom, 6)
      PillButton(title: "Try again", style: .primary, action: retry)
      // Only in testing builds without a built-in server.
      if let changeServer {
        PillButton(title: "Change server", style: .quiet, action: changeServer)
      }
    }
    .task {
      try? await Task.sleep(for: .seconds(8))
      if !Task.isCancelled { retry() }
    }
  }
}

// MARK: - Pieces matching the party page's look

/// The party page's colours: white cards on pale grey, black buttons.
enum Stage {
  static let paper = Color(red: 0.949, green: 0.949, blue: 0.957)  // #F2F2F4
  static let card = Color.white
  static let ink = Color(white: 0.067)  // #111111
  static let action = ink
  static let onAction = Color.white
  static let pink = Color(red: 1, green: 0.310, blue: 0.651)  // #FF4FA6
  static let text = ink
  static let text2 = Color.black.opacity(0.64)
  static let text3 = Color.black.opacity(0.56)
  static let fill = Color.black.opacity(0.05)
  static let hair = Color.black.opacity(0.08)
}

/// The page itself: flat pale grey, the colour under the moving liquid.
struct StageBackground: View {
  var body: some View {
    Stage.paper.ignoresSafeArea()
  }
}

/// One white card on the page's grey, like the home page's cards.
private struct StageCard<Content: View>: View {
  @ViewBuilder let content: Content

  var body: some View {
    ZStack {
      StageBackground()

      VStack(spacing: 12) { content }
        .foregroundStyle(Stage.text)
        .padding(28)
        .frame(maxWidth: 380)
        .background(Stage.card, in: .rect(cornerRadius: 26))
        .shadow(color: .black.opacity(0.12), radius: 15, y: 10)
        .padding(.horizontal, 16)
    }
  }
}

private struct PillButton: View {
  enum Style { case primary, quiet }

  let title: String
  let style: Style
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      Text(title)
        .ui(.body, bold: true)
        .frame(maxWidth: .infinity, minHeight: 52)
        .foregroundStyle(style == .primary ? Stage.onAction : Stage.ink)
        .background(style == .primary ? Stage.action : Stage.fill, in: .capsule)
    }
    .buttonStyle(PressScale())
  }
}

extension View {
  /// The system font at the party page's sizes (title 22, body 16, footnote 13
  /// at the default text size), growing with the user's text size setting.
  fileprivate func ui(_ style: Font.TextStyle, bold: Bool = false) -> some View {
    font(.system(style).weight(bold ? .semibold : .regular))
  }
}

/// Buttons shrink a little while pressed, like the page's.
private struct PressScale: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .scaleEffect(configuration.isPressed ? 0.96 : 1)
      .animation(.easeOut(duration: 0.15), value: configuration.isPressed)
  }
}
