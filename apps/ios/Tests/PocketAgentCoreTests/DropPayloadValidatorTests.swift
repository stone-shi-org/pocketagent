import XCTest
@testable import PocketAgentCore

final class DropPayloadValidatorTests: XCTestCase {
    func testAcceptsAllowedImagesPDFPlainTextAndHTTPURLs() {
        let pngBytes = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
        let pdfBytes = Data("%PDF-1.7\n".utf8)

        let batch = DropPayloadValidator.validate(candidates: [
            RawDropCandidate(kind: .image, filename: "diagram.png", mimeType: "image/png", data: pngBytes),
            RawDropCandidate(kind: .pdf, filename: "paper.pdf", mimeType: "application/pdf", data: pdfBytes),
            RawDropCandidate(kind: .url, mimeType: "text/uri-list", urlString: "https://arxiv.org/abs/2501.00001"),
            RawDropCandidate(kind: .text, mimeType: "text/plain", text: "Key finding about attention."),
        ])

        XCTAssertEqual(batch.items.count, 4)
        XCTAssertTrue(batch.rejections.isEmpty)
        XCTAssertEqual(batch.items[0].kind, .image)
        XCTAssertEqual(batch.items[0].filename, "diagram.png")
        XCTAssertEqual(batch.items[0].mimeType, "image/png")
        XCTAssertEqual(batch.items[0].dataBase64, pngBytes.base64EncodedString())
        XCTAssertEqual(batch.items[1].kind, .pdf)
        XCTAssertEqual(batch.items[1].filename, "paper.pdf")
        XCTAssertEqual(batch.items[2].kind, .url)
        XCTAssertEqual(batch.items[2].url, "https://arxiv.org/abs/2501.00001")
        XCTAssertEqual(batch.items[3].kind, .text)
        XCTAssertEqual(batch.items[3].text, "Key finding about attention.")
    }

    func testEnforcesItemCapFileSizeCapAndTotalByteBudget() {
        let oneKB = Data(repeating: 0x41, count: 1024)
        let sevenCandidates = (0..<7).map { idx in
            RawDropCandidate(kind: .image, filename: "img-\(idx).png", mimeType: "image/png", data: oneKB)
        }
        let capped = DropPayloadValidator.validate(candidates: sevenCandidates)
        XCTAssertEqual(capped.items.count, DropPayloadLimits.maxItems)
        XCTAssertEqual(capped.rejections, [.itemLimitExceeded(maxItems: DropPayloadLimits.maxItems)])
        XCTAssertNotNil(capped.warningMessage)

        // Single oversized file (> 20 MiB) is skipped while valid sibling survives.
        let oversized = Data(count: DropPayloadLimits.maxFileBytes + 1)
        let mixedSize = DropPayloadValidator.validate(candidates: [
            RawDropCandidate(kind: .pdf, filename: "huge.pdf", mimeType: "application/pdf", data: oversized),
            RawDropCandidate(kind: .pdf, filename: "small.pdf", mimeType: "application/pdf", data: oneKB),
        ])
        XCTAssertEqual(mixedSize.items.map(\.filename), ["small.pdf"])
        XCTAssertEqual(mixedSize.rejections.count, 1)
        if case .fileTooLarge(let name, _, _) = mixedSize.rejections[0] {
            XCTAssertEqual(name, "huge.pdf")
        } else {
            XCTFail("Expected .fileTooLarge rejection")
        }

        // Cumulative total byte budget prevents multi-file drops from exceeding 20 MiB.
        let twelveMB = Data(count: 12 * 1024 * 1024)
        let twoLarge = DropPayloadValidator.validate(candidates: [
            RawDropCandidate(kind: .pdf, filename: "part1.pdf", mimeType: "application/pdf", data: twelveMB),
            RawDropCandidate(kind: .pdf, filename: "part2.pdf", mimeType: "application/pdf", data: twelveMB),
        ])
        XCTAssertEqual(twoLarge.items.map(\.filename), ["part1.pdf"])
        XCTAssertEqual(twoLarge.rejections, [.totalBudgetExceeded(filename: "part2.pdf", maxTotalBytes: DropPayloadLimits.maxTotalBytes)])
    }

    func testRejectsDisallowedMimeTypesUnsafeURLsAndEmptyPayloads() {
        let bytes = Data([0x01, 0x02, 0x03])
        let batch = DropPayloadValidator.validate(candidates: [
            RawDropCandidate(kind: .image, filename: "xss.svg", mimeType: "image/svg+xml", data: bytes),
            RawDropCandidate(kind: .pdf, filename: "page.html", mimeType: "text/html", data: bytes),
            RawDropCandidate(kind: .image, filename: "empty.png", mimeType: "image/png", data: Data()),
            RawDropCandidate(kind: .url, mimeType: "text/uri-list", urlString: "javascript:alert(1)"),
            RawDropCandidate(kind: .url, mimeType: "text/uri-list", urlString: "file:///etc/passwd"),
            RawDropCandidate(kind: .url, mimeType: "text/uri-list", urlString: "https://user:pass@evil.example.com/"),
            RawDropCandidate(kind: .text, mimeType: "text/plain", text: "   \n  "),
            // Standalone HTTP URL dropped as plain text promotes cleanly to `.url`.
            RawDropCandidate(kind: .text, mimeType: "text/plain", text: "https://example.com/article"),
        ])

        XCTAssertEqual(batch.items.count, 1)
        XCTAssertEqual(batch.items[0].kind, .url)
        XCTAssertEqual(batch.items[0].url, "https://example.com/article")
        XCTAssertEqual(batch.rejections.count, 7)
    }

    func testSanitizesHostileFilenamesAndEmojiBoundaries() {
        XCTAssertEqual(
            DropPayloadValidator.sanitizeFilename("../../evil\\dir/photo\u{0007}\u{202E}.png", mimeType: "image/png"),
            "photo.png"
        )
        XCTAssertEqual(
            DropPayloadValidator.sanitizeFilename("...", mimeType: "application/pdf", fallbackStem: "document"),
            "document.pdf"
        )
        // Disallowed or mismatched extension gets replaced with MIME-consistent extension.
        XCTAssertEqual(
            DropPayloadValidator.sanitizeFilename("malware.exe", mimeType: "image/jpeg"),
            "malware.exe.jpg"
        )
        // Long emoji stem stays bounded by Unicode scalar count without producing lone surrogates.
        let hugeEmoji = String(repeating: "📷", count: 250) + ".png"
        let sanitized = DropPayloadValidator.sanitizeFilename(hugeEmoji, mimeType: "image/png")
        XCTAssertLessThanOrEqual(sanitized.unicodeScalars.count, DropPayloadLimits.maxFilenameScalars)
        XCTAssertTrue(sanitized.hasSuffix(".png"))
        XCTAssertFalse(sanitized.contains("/"))
    }

    func testSafeAsyncDispatchScriptChecksTopFrameAndOrigin() {
        let script = BridgeJSON.safeAsyncDispatchScriptBody
        XCTAssertTrue(script.contains("window !== window.top"))
        XCTAssertTrue(script.contains("window.location.origin !== allowedOrigin"))
        XCTAssertTrue(script.contains("JSON.parse(payloadJSON)"))
        XCTAssertTrue(script.contains("new CustomEvent(eventName"))
    }
}
