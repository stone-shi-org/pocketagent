import XCTest
@testable import PocketAgentCore

final class SharePayloadExtractorTests: XCTestCase {
    func testExtractsBareURLAndSuggestsNotesClip() {
        let result = SharePayloadExtractor.extract(
            urls: ["https://arxiv.org/abs/2401.00001"],
            texts: ["https://arxiv.org/abs/2401.00001"],
            suggestedTitle: "  Cool Paper\n  "
        )
        XCTAssertEqual(result.kind, .url)
        XCTAssertEqual(result.urlString, "https://arxiv.org/abs/2401.00001")
        XCTAssertEqual(result.text, "", "Duplicate plain-text URL should not be repeated")
        XCTAssertEqual(result.title, "Cool Paper")
        XCTAssertEqual(result.suggestedDestination, .notesClip)
        XCTAssertTrue(result.hasValidURL)
        XCTAssertTrue(result.warnings.isEmpty)
    }

    func testExtractsEmbeddedURLFromPlainText() {
        let standalone = SharePayloadExtractor.extract(texts: ["  https://example.com/post?a=1  "])
        XCTAssertEqual(standalone.kind, .url)
        XCTAssertEqual(standalone.urlString, "https://example.com/post?a=1")
        XCTAssertEqual(standalone.text, "")
        XCTAssertEqual(standalone.suggestedDestination, .notesClip)

        let mixed = SharePayloadExtractor.extract(texts: ["Check out (https://example.com/docs) later"])
        XCTAssertEqual(mixed.kind, .url)
        XCTAssertEqual(mixed.urlString, "https://example.com/docs")
        XCTAssertEqual(mixed.text, "Check out (https://example.com/docs) later")
    }

    func testRejectsUnsafeURLsAndEmbeddedCredentials() {
        for bad in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,<h1>hi</h1>",
            "ftp://example.com/file",
            "https://user:pass@example.com/secret",
        ] {
            XCTAssertNil(SharePayloadExtractor.sanitizeHTTPURL(bad), bad)
        }

        let res = SharePayloadExtractor.extract(urls: ["javascript:alert(1)"])
        XCTAssertEqual(res.kind, .empty)
        XCTAssertNil(res.urlString)
        XCTAssertFalse(res.warnings.isEmpty)
    }

    func testClassifiesImagePDFAndGenericFilesAndEnforcesLimits() {
        let img = ShareAttachmentInput(fileName: "../../photo.HEIC", mimeType: "image/heic", byteCount: 1024)
        XCTAssertEqual(img.fileName, "photo.HEIC")
        XCTAssertTrue(img.isImage)
        XCTAssertFalse(img.isPDF)

        let imgRes = SharePayloadExtractor.extract(attachments: [img])
        XCTAssertEqual(imgRes.kind, .image)
        XCTAssertEqual(imgRes.suggestedDestination, .dailyNote)

        let pdf = ShareAttachmentInput(fileName: "report.pdf", mimeType: "application/pdf", byteCount: 4096)
        XCTAssertTrue(pdf.isPDF)
        let pdfRes = SharePayloadExtractor.extract(attachments: [pdf])
        XCTAssertEqual(pdfRes.kind, .pdf)

        let file = ShareAttachmentInput(fileName: "notes.txt", mimeType: "text/plain", byteCount: 100)
        let fileRes = SharePayloadExtractor.extract(attachments: [file])
        XCTAssertEqual(fileRes.kind, .file)

        // Oversized file skipped with warning; max 5 count enforced
        let huge = ShareAttachmentInput(fileName: "huge.mov", mimeType: "video/quicktime", byteCount: SharePayloadExtractor.maxAttachmentBytes + 1)
        let many = (1...7).map { ShareAttachmentInput(fileName: "f\($0).png", mimeType: "image/png", byteCount: 10) }
        let limited = SharePayloadExtractor.extract(attachments: [huge] + many)
        XCTAssertEqual(limited.attachments.count, 5)
        XCTAssertEqual(limited.warnings.count, 2)
    }

    func testCanSubmitMatrixAndComposeBodyText() {
        let textOnly = SharePayloadExtractor.extract(texts: ["Remember to ship PA-338"])
        XCTAssertFalse(SharePayloadExtractor.canSubmit(payload: textOnly, destination: .notesClip, noteText: "", hasVault: true))
        XCTAssertFalse(SharePayloadExtractor.canSubmit(payload: textOnly, destination: .dailyNote, noteText: "", hasVault: false))
        XCTAssertTrue(SharePayloadExtractor.canSubmit(payload: textOnly, destination: .dailyNote, noteText: "", hasVault: true))
        XCTAssertTrue(SharePayloadExtractor.canSubmit(payload: textOnly, destination: .pocketAgent, noteText: "", hasVault: false))

        let empty = SharePayloadExtractor.extract()
        XCTAssertFalse(SharePayloadExtractor.canSubmit(payload: empty, destination: .pocketAgent, noteText: "   ", hasVault: false))
        XCTAssertTrue(SharePayloadExtractor.canSubmit(payload: empty, destination: .pocketAgent, noteText: "Summarize today", hasVault: false))

        let body = SharePayloadExtractor.composeBodyText(
            urlString: "https://example.com/a",
            sharedText: "",
            userNote: "Great read",
            title: "Article"
        )
        XCTAssertEqual(body, "Great read\n\n[Article](https://example.com/a)")
    }
}
