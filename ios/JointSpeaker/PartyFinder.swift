import Foundation
import Network

/// Finds a party by its code on the local network. Every iPhone running the
/// app has its own party server, so a code typed into the app has to be
/// looked up. Two ways run at once, and the first answer wins:
///
/// - The code says where the host is. The host's iPhone makes its party
///   codes from its own place on the Wi-Fi (see `addressCodes`), so a phone
///   on the same Wi-Fi can work out the host's address from the code and
///   ask it directly. This works on Wi-Fi that hides announcements between
///   devices (common in dorms, offices and hotels).
/// - The announcement. The host's iPhone announces "JS-ABCD" over Bonjour
///   while it hosts party ABCD, and this looks for that name. This covers
///   codes that can't carry an address (very large networks, older hosts).
nonisolated enum PartyFinder {
  static let serviceType = "_jointspeaker._tcp"

  static func serviceName(room: String) -> String { "JS-\(room.uppercased())" }

  enum Answer: Sendable, Equatable {
    /// The iPhone hosting the party, like http://192.168.1.5:3000.
    case found(URL)
    /// No phone on this network answered.
    case notFound
    /// iOS won't let this app look on the local network: the Local Network
    /// permission is off (Settings > Privacy & Security > Local Network).
    case noPermission
  }

  /// Looks for the iPhone hosting `room` for up to `timeout` seconds.
  static func find(room: String, timeout: TimeInterval = 5) async -> Answer {
    await withTaskGroup(of: Answer.self) { group in
      group.addTask { await findByAnnouncement(room: room, timeout: timeout) }
      group.addTask { await findDirect(room: room).map { Answer.found($0) } ?? .notFound }
      var denied = false
      for await answer in group {
        switch answer {
        case .found:
          group.cancelAll()
          return answer
        case .noPermission:
          denied = true
        case .notFound:
          break
        }
      }
      return denied ? .noPermission : .notFound
    }
  }

  /// Whether this app may use the local network: false when the Local
  /// Network permission is off, so this iPhone can't announce its party code.
  static func localNetworkAllowed(timeout: TimeInterval = 3) async -> Bool {
    await search(name: nil, timeout: timeout) != .noPermission
  }

  // MARK: Codes that carry the host's address

  /// The letters of a party code: the same as makeCode in hub.cjs (no I, no O).
  static let letters = Array("ABCDEFGHJKLMNPQRSTUVWXYZ")
  /// How many 4-letter codes there are (331,776).
  static let codeCount = UInt64(letters.count * letters.count * letters.count * letters.count)

  /// Party codes that tell a phone on the same Wi-Fi where this iPhone is.
  /// A code is a number, and that number divided by the network's size
  /// leaves this iPhone's place on the network. Several codes say the same
  /// thing, so this offers a few, in random order. Empty when this iPhone
  /// isn't on a network, or the network is too big for 4 letters.
  static func addressCodes(limit: Int = 12) -> [String] {
    guard let network = network() else { return [] }
    return addressCodes(address: network.address, mask: network.mask, limit: limit)
  }

  static func addressCodes(address: UInt32, mask: UInt32, limit: Int = 12) -> [String] {
    let size = UInt64(~mask) + 1
    let place = UInt64(address & ~mask)
    guard size >= 4, size <= codeCount, place != 0, place != size - 1 else { return [] }
    // Every number below codeCount whose remainder is `place`.
    let choices = (codeCount - place + size - 1) / size
    var picked = Set<UInt64>()
    while picked.count < min(UInt64(max(1, limit)), choices) { picked.insert(UInt64.random(in: 0..<choices)) }
    return picked.shuffled().map { code(for: place + $0 * size) }
  }

  /// The address a code points at, worked out from this phone's own place on
  /// the same network; nil if the code can't carry an address here.
  static func hostAddress(code: String, address: UInt32, mask: UInt32) -> UInt32? {
    guard let number = number(for: code) else { return nil }
    let size = UInt64(~mask) + 1
    guard size >= 4, size <= codeCount else { return nil }
    let place = number % size
    guard place != 0, place != size - 1 else { return nil }
    let host = (address & mask) | UInt32(place)
    return host == address ? nil : host
  }

  static func code(for number: UInt64) -> String {
    var rest = Int(number % codeCount)
    var out: [Character] = []
    for _ in 0..<4 {
      out.append(letters[rest % letters.count])
      rest /= letters.count
    }
    return String(out.reversed())
  }

  static func number(for code: String) -> UInt64? {
    let chars = Array(code.uppercased())
    guard chars.count == 4 else { return nil }
    var number = 0
    for char in chars {
      guard let digit = letters.firstIndex(of: char) else { return nil }
      number = number * letters.count + digit
    }
    return UInt64(number)
  }

  static func dotted(_ address: UInt32) -> String {
    "\(address >> 24).\(address >> 16 & 255).\(address >> 8 & 255).\(address & 255)"
  }

  /// This iPhone's IPv4 address and netmask on Wi-Fi (en0 first), or else on
  /// its Personal Hotspot (bridge…). Not mobile data, VPNs or the cable to a Mac.
  static func network() -> (address: UInt32, mask: UInt32)? {
    var list: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&list) == 0 else { return nil }
    defer { freeifaddrs(list) }
    var found: [(rank: Int, name: String, address: UInt32, mask: UInt32)] = []
    var cursor = list
    while let entry = cursor?.pointee {
      defer { cursor = entry.ifa_next }
      guard let addr = entry.ifa_addr, addr.pointee.sa_family == UInt8(AF_INET), let netmask = entry.ifa_netmask,
        entry.ifa_flags & UInt32(IFF_UP) != 0, entry.ifa_flags & UInt32(IFF_LOOPBACK) == 0
      else { continue }
      let name = String(cString: entry.ifa_name)
      guard name.hasPrefix("en") || name.hasPrefix("bridge") else { continue }
      let address = addr.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { UInt32(bigEndian: $0.pointee.sin_addr.s_addr) }
      let mask = netmask.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { UInt32(bigEndian: $0.pointee.sin_addr.s_addr) }
      guard address >> 16 != 0xA9FE else { continue }  // 169.254.x.x: no real network
      found.append((name == "en0" ? 0 : name.hasPrefix("en") ? 1 : 2, name, address, mask))
    }
    return found.min { ($0.rank, $0.name) < ($1.rank, $1.name) }.map { ($0.address, $0.mask) }
  }

  /// Asks the address the code points at whether it hosts the party.
  static func findDirect(room: String, timeout: TimeInterval = 2.5) async -> URL? {
    let code = room.uppercased()
    guard let network = network(), let host = hostAddress(code: code, address: network.address, mask: network.mask) else {
      return nil
    }
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = timeout
    config.timeoutIntervalForResource = timeout
    config.waitsForConnectivity = false
    let session = URLSession(configuration: config)
    defer { session.invalidateAndCancel() }
    return await withTaskGroup(of: URL?.self) { group in
      // The party server takes the first free port of these (LocalParty.start).
      for port in 3000...3004 {
        group.addTask {
          guard let base = URL(string: "http://\(dotted(host)):\(port)"),
            let ask = URL(string: "\(base.absoluteString)/api/room?code=\(code)"),
            let reply = try? await session.data(from: ask),
            (reply.1 as? HTTPURLResponse)?.statusCode == 200,
            let json = try? JSONSerialization.jsonObject(with: reply.0) as? [String: Any],
            json["room"] as? String == code
          else { return nil }
          return base
        }
      }
      for await url in group where url != nil {
        group.cancelAll()
        return url
      }
      return nil
    }
  }

  // MARK: The announcement (Bonjour)

  private static func findByAnnouncement(room: String, timeout: TimeInterval) async -> Answer {
    await search(name: serviceName(room: room), timeout: timeout)
  }

  private static func search(name: String?, timeout: TimeInterval) async -> Answer {
    let search = Search(name: name, timeout: timeout)
    return await withTaskCancellationHandler {
      await withCheckedContinuation { done in search.start { done.resume(returning: $0) } }
    } onCancel: {
      search.cancel()
    }
  }

  /// iOS reports a refused Local Network permission as a browser that waits
  /// with this error (kDNSServiceErr_PolicyDenied). While the permission
  /// question is still on screen it looks the same, so the search keeps
  /// going until its time is up before it takes this as the answer.
  fileprivate static func isPolicyDenied(_ error: NWError) -> Bool {
    if case .dns(let code) = error { return code == -65570 }
    return false
  }

  private final class Search: @unchecked Sendable {
    /// The party to look for; nil only checks the permission (it answers
    /// .found as soon as browsing works).
    private let name: String?
    private let timeout: TimeInterval
    private let queue = DispatchQueue(label: "JointSpeaker.finder")
    private var browser: NWBrowser?
    private var connection: NWConnection?
    private var denied = false
    private var cancelled = false
    private var finish: (@Sendable (Answer) -> Void)?

    init(name: String?, timeout: TimeInterval) {
      self.name = name
      self.timeout = timeout
    }

    func start(_ finish: @escaping @Sendable (Answer) -> Void) {
      queue.async { [self] in
        guard !cancelled else { return finish(.notFound) }
        self.finish = finish
        let browser = NWBrowser(for: .bonjour(type: PartyFinder.serviceType, domain: nil), using: .tcp)
        self.browser = browser
        browser.browseResultsChangedHandler = { [self] results, _ in
          guard let name, connection == nil,
            let match = results.first(where: {
              if case .service(let found, _, _, _) = $0.endpoint { return found == name }
              return false
            })
          else { return }
          resolve(match.endpoint)
        }
        browser.stateUpdateHandler = { [self] state in
          switch state {
          case .ready:
            denied = false
            if name == nil { end(.found(URL(string: "http://localhost")!)) }
          case .waiting(let error):
            if PartyFinder.isPolicyDenied(error) { denied = true }
          case .failed(let error):
            end(PartyFinder.isPolicyDenied(error) ? .noPermission : .notFound)
          default:
            break
          }
        }
        browser.start(queue: queue)
        queue.asyncAfter(deadline: .now() + timeout) { [self] in end(denied ? .noPermission : .notFound) }
      }
    }

    /// Stops early: the party was found another way.
    func cancel() {
      queue.async { [self] in
        cancelled = true
        end(.notFound)
      }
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
          if case .hostPort(let host, let port) = connection.currentPath?.remoteEndpoint, case .ipv4(let address) = host,
            let url = URL(string: "http://\(String("\(address)".split(separator: "%").first ?? ""))):\(port.rawValue)")
          {
            end(.found(url))
          } else {
            end(.notFound)
          }
        case .failed:
          end(.notFound)
        default:
          break
        }
      }
      connection.start(queue: queue)
    }

    private func end(_ answer: Answer) {
      guard let finish else { return }
      self.finish = nil
      browser?.cancel()
      connection?.cancel()
      finish(answer)
    }
  }
}
