import SwiftUI

@main
struct JointSpeakerApp: App {
  init() {
    // Nothing plays along yet. A run that was closed while playing along
    // left this on, and the broadcast would boost the music for every guest.
    HostSpeakerFlag.isOn = false
  }

  var body: some Scene {
    WindowGroup {
      RootView()
    }
  }
}

/// The whole app: the party page, full screen. The page comes from the server
/// built into this app (LocalParty), so nothing else is needed; with
/// `JS_SERVER_HOST` set in Config.xcconfig it comes from that server instead.
struct RootView: View {
  @State private var server = ServerAddress.fixed
  @State private var starting = ServerAddress.fixed == nil
  @State private var loaded = false
  @State private var offline = false
  @State private var reloads = 0

  var body: some View {
    ZStack {
      Color("LaunchBackground").ignoresSafeArea()
      if let server {
        PartyWebView(
          server: server, reloads: reloads,
          onLoaded: {
            loaded = true
            offline = false
          },
          onOffline: { offline = true }
        )
        .ignoresSafeArea()
        if offline {
          OfflineView(
            retry: {
              offline = false
              reloads += 1
            },
            changeServer: changeServer)
        } else if !loaded {
          ConnectingView()
        }
      } else if starting {
        ConnectingView()
      } else {
        #if DEBUG
          // A testing build whose built-in server didn't start: ask for another.
          ServerSetupView { switchServer(to: $0) }
        #else
          StartFailedView { Task { await startParty() } }
        #endif
      }
    }
    // every screen is pale grey: the status bar's text is black, even when
    // the phone itself is in Dark Mode
    .preferredColorScheme(.light)
    .task {
      PartyActivityController.shared.appLaunched()
      guard server == nil else { return }
      await startParty()
    }
    // A party needs the screen on: the page shows the code and the live meter.
    .onAppear { UIApplication.shared.isIdleTimerDisabled = true }
    // Playing along turns the iPhone's ordinary volume down; if stopping in
    // the background couldn't put it back, do it now.
    .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
      Task { await HostSpeaker.shared.appCameToFront() }
    }
  }

  /// Starts the party server built into this app.
  private func startParty() async {
    starting = true
    server = await LocalParty.start()
    starting = false
  }

  /// Only testing builds without a built-in server can switch to another server.
  private var changeServer: (() -> Void)? {
    #if DEBUG
      ServerAddress.fixed == nil ? { switchServer(to: nil) } : nil
    #else
      nil
    #endif
  }

  private func switchServer(to url: URL?) {
    server = url
    loaded = false
    offline = false
  }
}
