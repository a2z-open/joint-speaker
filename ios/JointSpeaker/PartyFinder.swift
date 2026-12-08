import Foundation
import Network

/// Finds a party by its code on the local network. Every iPhone running the
/// app has its own party server, so a code typed into the app has to be
/// looked up: the host's iPhone announces "JS-ABCD" over Bonjour while it
/// hosts party ABCD, and this looks for that name and its address.
nonisolated enum PartyFinder {
  static let serviceType = "_jointspeaker._tcp"

  static func serviceName(room: String) -> String { "JS-\(room.uppercased())" }

  /// The address of the iPhone hosting `room` (like http://192.168.1.5:3000),
  /// or nil if no phone on this network answers within `timeout` seconds.
  static func find(room: String, timeout: TimeInterval = 5) async -> URL? {
    await withCheckedContinuation { done in
      Search(name: serviceName(room: room), timeout: timeout) { done.resume(returning: $0) }.start()
    }
  }

  private final class Search: @unchecked Sendable {
    private let name: String
    private let timeout: TimeInterval
    private let queue = DispatchQueue(label: "JointSpeaker.finder")
    private var browser: NWBrowser?
    private var connection: NWConnection?
    private var finish: ((URL?) -> Void)?

    init(name: String, timeout: TimeInterval, finish: @escaping (URL?) -> Void) {
      self.name = name
      self.timeout = timeout
      self.finish = finish
    }

    func start() {
      let browser = NWBrowser(for: .bonjour(type: PartyFinder.serviceType, domain: nil), using: .tcp)
      self.browser = browser
      browser.browseResultsChangedHandler = { [self] results, _ in
        guard connection == nil,
          let match = results.first(where: {
            if case .service(let found, _, _, _) = $0.endpoint { return found == name }
            return false
          })
        else { return }
        resolve(match.endpoint)
      }
      browser.stateUpdateHandler = { [self] state in
        if case .failed = state { end(nil) }
      }
      browser.start(queue: queue)
      queue.asyncAfter(deadline: .now() + timeout) { [self] in end(nil) }
    }

    /// Connects to the announced service once, just to learn its IPv4 address.
    private func resolve(_ endpoint: NWEndpoint) {
      let parameters = NWParameters.tcp
      if let ip = parameters.defaultProtocolStack.internetProtocol as? NWProtocolIP.Options { ip.version = .v4 }
      let connection = NWConnection(to: endpoint, using: parameters)
      self.connection = connection
      connection.stateUpdateHandler = { [self] state in
        switch state {
        case .ready:
          if case .hostPort(let host, let port) = connection.currentPath?.remoteEndpoint, case .ipv4(let address) = host {
            let ip = "\(address)".split(separator: "%").first.map(String.init) ?? "\(address)"
            end(URL(string: "http://\(ip):\(port.rawValue)"))
          } else {
            end(nil)
          }
        case .failed:
          end(nil)
        default:
          break
        }
      }
      connection.start(queue: queue)
    }

    private func end(_ url: URL?) {
      guard let finish else { return }
      self.finish = nil
      browser?.cancel()
      connection?.cancel()
      finish(url)
    }
  }
}
