import XCTest
@testable import PocketAgentCore

final class QuickLookTests: XCTestCase {
    private var tempRoot: URL!
    private var staging: QuickLookTempStaging!

    override func setUpWithError() throws {
        tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("PocketAgentCoreTests-QuickLook-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
        staging = QuickLookTempStaging(baseDirectoryURL: tempRoot)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: tempRoot)
    }

    func testIsolatedTempStagingEnforcesSizeCapAndCleansUpImmediately() throws {
        let pdfBytes = Data("%PDF-1.4\nhello".utf8)
        let staged = try staging.stage(
            data: pdfBytes,
            filename: "../../secret/report.pdf",
            mimeType: "application/pdf"
        )
        XCTAssertEqual(staged.fileURL.lastPathComponent, "report.pdf")
        XCTAssertTrue(staged.directoryURL.path.hasPrefix(tempRoot.path + "/"))
        XCTAssertTrue(FileManager.default.fileExists(atPath: staged.fileURL.path))
        XCTAssertEqual(try Data(contentsOf: staged.fileURL), pdfBytes)

        // Immediate cleanup removes the entire isolated preview directory.
        staging.cleanup(directoryURL: staged.directoryURL)
        XCTAssertFalse(FileManager.default.fileExists(atPath: staged.directoryURL.path))

        // Size cap enforcement on both download & annotated return.
        XCTAssertTrue(QuickLookRequestValidator.isWithinDownloadCap(QuickLookLimits.maxDownloadBytes))
        XCTAssertFalse(QuickLookRequestValidator.isWithinDownloadCap(QuickLookLimits.maxDownloadBytes + 1))
        XCTAssertFalse(QuickLookRequestValidator.isWithinAnnotatedReturnCap(0))
        XCTAssertTrue(QuickLookRequestValidator.isWithinAnnotatedReturnCap(QuickLookLimits.maxAnnotatedReturnBytes))
        XCTAssertFalse(QuickLookRequestValidator.isWithinAnnotatedReturnCap(QuickLookLimits.maxAnnotatedReturnBytes + 1))
    }

    func testMarkupSupportAndAnnotatedFilenameSanitization() {
        XCTAssertTrue(QuickLookMimeAllowlist.supportsMarkup(mimeType: "application/pdf"))
        XCTAssertTrue(QuickLookMimeAllowlist.supportsMarkup(mimeType: "image/png"))
        XCTAssertTrue(QuickLookMimeAllowlist.supportsMarkup(mimeType: "image/jpeg"))
        XCTAssertFalse(QuickLookMimeAllowlist.supportsMarkup(mimeType: "text/plain"))
        XCTAssertFalse(QuickLookMimeAllowlist.supportsMarkup(mimeType: "text/html"))

        let reqText = QuickLookRequest(
            requestId: "ql-1",
            url: "https://hub.example.com/api/file",
            filename: "notes.txt",
            mimeType: "text/plain",
            allowMarkup: true
        )
        XCTAssertFalse(reqText.effectiveAllowMarkup)

        let reqPDF = QuickLookRequest(
            requestId: "ql-2",
            url: "https://hub.example.com/api/file",
            filename: "slides.pdf",
            mimeType: "application/pdf",
            allowMarkup: true
        )
        XCTAssertTrue(reqPDF.effectiveAllowMarkup)

        XCTAssertEqual(
            QuickLookRequestValidator.annotatedFilename(from: "diagram.png", mimeType: "image/png"),
            "annotated-diagram.png"
        )
        XCTAssertEqual(
            QuickLookRequestValidator.annotatedFilename(from: "annotated-diagram.png", mimeType: "image/png"),
            "annotated-diagram.png"
        )
        let veryLong = String(repeating: "a", count: 250) + ".pdf"
        let annotatedLong = QuickLookRequestValidator.annotatedFilename(from: veryLong, mimeType: "application/pdf")
        XCTAssertLessThanOrEqual(annotatedLong.unicodeScalars.count, QuickLookLimits.maxFilenameLength)
        XCTAssertTrue(annotatedLong.hasSuffix(".pdf"))
        XCTAssertTrue(annotatedLong.hasPrefix("annotated-"))
    }
}
