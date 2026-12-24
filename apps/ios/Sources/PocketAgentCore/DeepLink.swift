import Foundation

/// Parsed representation of `pocketagent://` custom URL scheme links.
///
/// Deep links never auto-connect to an untrusted URL without user confirmation;
/// `.prefillServer` opens onboarding with the normalized URL ready for review.
public enum PocketAgentDeepLink: Equatable, Sendable {
    case prefillServer(urlString: String, name: String?)
    case openSwitcher

    public static func parse(_ url: URL) -> PocketAgentDeepLink? {
        guard url.scheme?.lowercased() == "pocketagent" else { return nil }
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return nil
        }
        let host = (components.host ?? "").lowercased()
        let queryItems = components.queryItems ?? []

        switch host {
        case "switch", "servers":
            return .openSwitcher
        case "connect", "open", "add":
            if let rawURL = queryItems.first(where: { $0.name == "url" })?.value,
               let normalized = try? ServerURLNormalizer.normalize(rawURL) {
                let name = queryItems.first(where: { $0.name == "name" })?.value?
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                return .prefillServer(urlString: normalized, name: name?.isEmpty == true ? nil : name)
            }
            return host == "open" ? .openSwitcher : nil
        default:
            return nil
        }
    }
}
