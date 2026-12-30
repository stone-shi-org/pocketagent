import Foundation

// MARK: - Page Watch `page_delta` Event Models & Plain-Text Sanitization (PA-441 Part 4)
//
// Foundation-only (`PocketAgentCore`, reusable across macOS, iOS, and iPadOS).
// Mirrors `PageDeltaEvent` (`packages/protocol/src/agent-events.ts`), `PageBlock` /
// `PageDeltaSource` / `PageWatchSpeaker` (`packages/protocol/src/page-watch.ts`),
// and `PageDeltaCard` (`apps/web/src/components/Transcript.tsx`).
//
// Security invariant:
// Page text, titles, URLs, tags, and speech transcripts captured from watched browser tabs
// are UNTRUSTED content. Views MUST render every field strictly as plain text (`Text(verbatim:)`)
// — never Markdown, never clickable links, never HTML/WebView.

public enum NativePageDeltaLimits {
    public static let maxURLLength = 4_096
    public static let maxTitleLength = 512
    public static let maxRegionLabelLength = 128
    public static let maxBlockKeyLength = 256
    public static let maxBlockTagLength = 32
    public static let maxBlockTextLength = 16_384
    public static let maxTranscriptTextLength = 32_768
    public static let maxTitleDisplayLength = 48
    public static let maxFallbackHostLength = 40
}

public enum NativePageDeltaSource: String, Codable, Equatable, Hashable, Sendable {
    case dom
    case tabAudio = "tab-audio"
    case mic
}

public enum NativePageDeltaSpeaker: String, Codable, Equatable, Hashable, Sendable {
    case other
    case user
}

/// Sanitizes untrusted Page Watch strings for plain-text rendering by removing
/// NUL, non-printable C0/C1 control characters, and Unicode BiDi override scalars
/// that could spoof UI layout, while enforcing protocol length limits.
public enum NativePageDeltaSanitizer {
    public static func sanitizePlainText(
        _ raw: String,
        maxChars: Int,
        allowNewlines: Bool
    ) -> String {
        guard !raw.isEmpty, maxChars > 0 else { return "" }
        var out = String.UnicodeScalarView()
        out.reserveCapacity(min(raw.unicodeScalars.count, maxChars))
        var count = 0

        for scalar in raw.unicodeScalars {
            if count >= maxChars { break }
            let v = scalar.value
            // Reject NUL.
            if v == 0 { continue }
            // Strip Unicode BiDi override/isolate controls (Trojan Source / UI spoofing).
            if (v >= 0x202A && v <= 0x202E)
                || (v >= 0x2066 && v <= 0x2069)
                || v == 0x200E || v == 0x200F || v == 0x061C {
                continue
            }
            if v == 0x0A || v == 0x0D {
                if allowNewlines {
                    if v == 0x0A {
                        out.append(scalar)
                        count += 1
                    }
                } else {
                    out.append(UnicodeScalar(0x20)!)
                    count += 1
                }
                continue
            }
            if v == 0x09 {
                out.append(allowNewlines ? scalar : UnicodeScalar(0x20)!)
                count += 1
                continue
            }
            // Strip remaining C0 (0x00..0x1F), DEL (0x7F), and C1 (0x80..0x9F) controls.
            if v <= 0x1F || (v >= 0x7F && v <= 0x9F) {
                continue
            }
            out.append(scalar)
            count += 1
        }

        let str = String(out)
        return allowNewlines ? str : str.trimmingCharacters(in: .whitespaces)
    }
}

/// One added or updated DOM block inside a `page_delta` event (`PageBlock` in protocol).
public struct NativePageDeltaBlock: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { key }
    public let key: String
    public let tag: String
    public let text: String

    public init(key: String, tag: String, text: String) {
        self.key = NativePageDeltaSanitizer.sanitizePlainText(
            key,
            maxChars: NativePageDeltaLimits.maxBlockKeyLength,
            allowNewlines: false
        )
        self.tag = NativePageDeltaSanitizer.sanitizePlainText(
            tag,
            maxChars: NativePageDeltaLimits.maxBlockTagLength,
            allowNewlines: false
        )
        self.text = NativePageDeltaSanitizer.sanitizePlainText(
            text,
            maxChars: NativePageDeltaLimits.maxBlockTextLength,
            allowNewlines: true
        )
    }

    public static func parse(dictionary raw: [String: Any]) -> NativePageDeltaBlock? {
        guard let rawKey = raw["key"] as? String,
              let rawTag = raw["tag"] as? String else {
            return nil
        }
        let block = NativePageDeltaBlock(
            key: rawKey,
            tag: rawTag,
            text: (raw["text"] as? String) ?? ""
        )
        guard !block.key.isEmpty, !block.tag.isEmpty else { return nil }
        return block
    }
}

/// Parsed `page_delta` event mirroring `PageDeltaEvent` and web `PageDeltaCard`
/// (`apps/web/src/components/Transcript.tsx`). Strictly memory-only.
public struct NativeChatPageDeltaItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let source: NativePageDeltaSource
    public let speaker: NativePageDeltaSpeaker?
    public let tabID: Int
    public let url: String
    public let title: String?
    public let regionLabel: String?
    public let seq: Int?
    public let capturedAt: Int64?
    public let added: [NativePageDeltaBlock]
    public let updated: [NativePageDeltaBlock]
    public let removedKeys: [String]
    public let text: String?

    public init(
        id: String,
        source: NativePageDeltaSource,
        speaker: NativePageDeltaSpeaker? = nil,
        tabID: Int,
        url: String,
        title: String? = nil,
        regionLabel: String? = nil,
        seq: Int? = nil,
        capturedAt: Int64? = nil,
        added: [NativePageDeltaBlock] = [],
        updated: [NativePageDeltaBlock] = [],
        removedKeys: [String] = [],
        text: String? = nil
    ) {
        self.id = id
        self.source = source
        self.speaker = speaker
        self.tabID = max(0, tabID)
        self.url = NativePageDeltaSanitizer.sanitizePlainText(
            url,
            maxChars: NativePageDeltaLimits.maxURLLength,
            allowNewlines: false
        )
        let cleanTitle = title.map {
            NativePageDeltaSanitizer.sanitizePlainText(
                $0,
                maxChars: NativePageDeltaLimits.maxTitleLength,
                allowNewlines: false
            )
        }
        self.title = (cleanTitle?.isEmpty == false) ? cleanTitle : nil
        let cleanRegion = regionLabel.map {
            NativePageDeltaSanitizer.sanitizePlainText(
                $0,
                maxChars: NativePageDeltaLimits.maxRegionLabelLength,
                allowNewlines: false
            )
        }
        self.regionLabel = (cleanRegion?.isEmpty == false) ? cleanRegion : nil
        self.seq = seq
        self.capturedAt = capturedAt
        self.added = added
        self.updated = updated
        self.removedKeys = removedKeys
            .map {
                NativePageDeltaSanitizer.sanitizePlainText(
                    $0,
                    maxChars: NativePageDeltaLimits.maxBlockKeyLength,
                    allowNewlines: false
                )
            }
            .filter { !$0.isEmpty }
        let cleanText = text.map {
            NativePageDeltaSanitizer.sanitizePlainText(
                $0,
                maxChars: NativePageDeltaLimits.maxTranscriptTextLength,
                allowNewlines: true
            )
        }
        self.text = (cleanText?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? cleanText
            : nil
    }

    /// Badge label matching `PageDeltaCard` (`apps/web/src/components/Transcript.tsx:1673`).
    public var sourceLabel: String {
        switch source {
        case .tabAudio:
            return speaker == .user ? "Tab audio · You" : "Tab audio · Other"
        case .mic:
            return speaker == .other ? "Mic · Other" : "Mic · You"
        case .dom:
            return "Page changed"
        }
    }

    /// Tab identifier + optional 48-char title matching `PageDeltaCard`.
    public var tabLabel: String {
        if let title, !title.isEmpty {
            let short = String(title.prefix(NativePageDeltaLimits.maxTitleDisplayLength))
            return "Tab #\(tabID) · \(short)"
        }
        return "Tab #\(tabID)"
    }

    /// Delta counts (`+2 added, 1 updated, -1 removed` or `transcript`) matching `PageDeltaCard`.
    public var countsSummary: String? {
        var counts: [String] = []
        if !added.isEmpty { counts.append("+\(added.count) added") }
        if !updated.isEmpty { counts.append("\(updated.count) updated") }
        if !removedKeys.isEmpty { counts.append("-\(removedKeys.count) removed") }
        if counts.isEmpty, let text, !text.isEmpty {
            counts.append("transcript")
        }
        return counts.isEmpty ? nil : counts.joined(separator: ", ")
    }

    /// Hostname display matching `new URL(item.url).hostname` fallback to `url.slice(0, 40)`.
    public var hostLabel: String {
        if let parsed = URL(string: url),
           let host = parsed.host,
           !host.isEmpty {
            return host
        }
        return String(url.prefix(NativePageDeltaLimits.maxFallbackHostLength))
    }

    /// Single-line quiet collapsed summary combining source, tab, region, counts, and host.
    public var collapsedSummaryLine: String {
        var parts: [String] = [sourceLabel, tabLabel]
        if let regionLabel, !regionLabel.isEmpty {
            parts.append(regionLabel)
        }
        if let countsSummary, !countsSummary.isEmpty {
            parts.append(countsSummary)
        }
        if !hostLabel.isEmpty {
            parts.append(hostLabel)
        }
        return parts.joined(separator: " · ")
    }

    /// True when expanding the row reveals URL, added/updated blocks, removed count, or transcript text.
    public var hasExpandableBody: Bool {
        !url.isEmpty || !added.isEmpty || !updated.isEmpty || !removedKeys.isEmpty || (text != nil)
    }

    public func accessibilityLabel(isExpanded: Bool) -> String {
        let state = isExpanded ? "expanded" : "collapsed"
        return "\(collapsedSummaryLine), \(state)"
    }

    public static func parse(dictionary raw: [String: Any]) -> NativeChatPageDeltaItem? {
        guard let rawSource = raw["source"] as? String,
              let source = NativePageDeltaSource(rawValue: rawSource) else {
            return nil
        }
        let id = (raw["id"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? UUID().uuidString
        let speaker = (raw["speaker"] as? String).flatMap(NativePageDeltaSpeaker.init(rawValue:))
        let tabID: Int
        if let n = raw["tabId"] as? Int { tabID = n }
        else if let n = raw["tabId"] as? NSNumber { tabID = n.intValue }
        else { tabID = 0 }
        let url = (raw["url"] as? String) ?? ""
        let title = raw["title"] as? String
        let regionLabel = raw["regionLabel"] as? String
        let seq = (raw["seq"] as? Int) ?? (raw["seq"] as? NSNumber)?.intValue
        let capturedAt: Int64?
        if let n = raw["capturedAt"] as? Int64 { capturedAt = n }
        else if let n = raw["capturedAt"] as? Int { capturedAt = Int64(n) }
        else if let n = raw["capturedAt"] as? NSNumber { capturedAt = n.int64Value }
        else { capturedAt = nil }
        let added = (raw["added"] as? [[String: Any]] ?? []).compactMap(NativePageDeltaBlock.parse(dictionary:))
        let updated = (raw["updated"] as? [[String: Any]] ?? []).compactMap(NativePageDeltaBlock.parse(dictionary:))
        let removedKeys = (raw["removedKeys"] as? [Any] ?? []).compactMap { $0 as? String }
        let text = raw["text"] as? String
        return NativeChatPageDeltaItem(
            id: id,
            source: source,
            speaker: speaker,
            tabID: tabID,
            url: url,
            title: title,
            regionLabel: regionLabel,
            seq: seq,
            capturedAt: capturedAt,
            added: added,
            updated: updated,
            removedKeys: removedKeys,
            text: text
        )
    }
}
