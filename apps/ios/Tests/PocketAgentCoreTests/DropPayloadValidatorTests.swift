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

    func testResolvesConcreteAllowedImageTypesAndRejectsSVGsUnknownAndMismatchedExtensions() {
        let pngHeader = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00])
        let jpegHeader = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10])
        let heicHeader = Data([
            0x00, 0x00, 0x00, 0x18,
            0x66, 0x74, 0x79, 0x70, // ftyp
            0x68, 0x65, 0x69, 0x63, // heic
            0x00, 0x00, 0x00, 0x00,
            0x6D, 0x69, 0x66, 0x31, // mif1
            0x68, 0x65, 0x69, 0x63, // heic
        ])
        let heicMif1Header = Data([
            0x00, 0x00, 0x00, 0x14,
            0x66, 0x74, 0x79, 0x70, // ftyp
            0x6D, 0x69, 0x66, 0x31, // mif1
            0x00, 0x00, 0x00, 0x00,
            0x6D, 0x69, 0x66, 0x31,
        ])
        let avifHeader = Data([
            0x00, 0x00, 0x00, 0x14,
            0x66, 0x74, 0x79, 0x70, // ftyp
            0x61, 0x76, 0x69, 0x66, // avif
            0x00, 0x00, 0x00, 0x00,
            0x61, 0x76, 0x69, 0x66,
        ])
        let svgBytes = Data("<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>".utf8)

        // Valid PNG, JPEG, HEIC (both `heic` and `mif1` brands), and dotted screenshot names pass.
        XCTAssertEqual(
            DropPayloadValidator.resolveAllowedImageType(
                registeredTypeIdentifiers: ["public.png"],
                filename: "diagram.png",
                fileExtension: "png",
                headerBytes: pngHeader
            ),
            ResolvedImageType(typeIdentifier: "public.png", mimeType: "image/png")
        )
        XCTAssertEqual(
            DropPayloadValidator.resolveAllowedImageType(
                registeredTypeIdentifiers: ["public.jpeg"],
                filename: "photo.jpg",
                fileExtension: "jpg",
                headerBytes: jpegHeader
            ),
            ResolvedImageType(typeIdentifier: "public.jpeg", mimeType: "image/jpeg")
        )
        XCTAssertEqual(
            DropPayloadValidator.resolveAllowedImageType(
                registeredTypeIdentifiers: ["public.heic", "public.jpeg"],
                filename: "IMG_4021",
                fileExtension: "HEIC",
                headerBytes: heicHeader
            ),
            ResolvedImageType(typeIdentifier: "public.heic", mimeType: "image/heic")
        )
        XCTAssertEqual(
            DropPayloadValidator.resolveAllowedImageType(
                registeredTypeIdentifiers: ["public.heic"],
                filename: "IMG_4022.HEIC",
                fileExtension: "heic",
                headerBytes: heicMif1Header
            ),
            ResolvedImageType(typeIdentifier: "public.heic", mimeType: "image/heic")
        )
        XCTAssertEqual(
            DropPayloadValidator.resolveAllowedImageType(
                registeredTypeIdentifiers: ["public.png"],
                filename: "Screenshot 2026-12-25 at 12.30.45",
                fileExtension: "png",
                headerBytes: pngHeader
            ),
            ResolvedImageType(typeIdentifier: "public.png", mimeType: "image/png")
        )

        // SVG, generic `public.image`, ICO, AVIF, and PSD are rejected (never default to image/jpeg).
        XCTAssertNil(DropPayloadValidator.resolveAllowedImageType(
            registeredTypeIdentifiers: ["public.svg-image"],
            filename: "logo.svg"
        ))
        XCTAssertNil(DropPayloadValidator.resolveAllowedImageType(
            registeredTypeIdentifiers: ["public.svg-image", "public.image"],
            filename: nil
        ))
        XCTAssertNil(DropPayloadValidator.resolveAllowedImageType(
            registeredTypeIdentifiers: ["public.image"],
            filename: "unknown.img"
        ))
        XCTAssertNil(DropPayloadValidator.resolveAllowedImageType(
            registeredTypeIdentifiers: ["public.image"],
            filename: nil
        ))
        XCTAssertNil(DropPayloadValidator.resolveAllowedImageType(
            registeredTypeIdentifiers: ["com.microsoft.ico"],
            filename: "favicon.ico"
        ))
        XCTAssertNil(DropPayloadValidator.resolveAllowedImageType(
            registeredTypeIdentifiers: ["public.avif"],
            filename: "photo.avif",
            headerBytes: avifHeader
        ))
        XCTAssertNil(DropPayloadValidator.resolveAllowedImageType(
            registeredTypeIdentifiers: ["public.svg-image", "public.png"],
            filename: "logo.png",
            headerBytes: pngHeader
        ))

        // Extension outside allowlist or conflicting with resolved UTI is rejected.
        XCTAssertNil(DropPayloadValidator.resolveAllowedImageType(
            registeredTypeIdentifiers: ["public.jpeg"],
            filename: "vector.svg"
        ))
        XCTAssertNil(DropPayloadValidator.resolveAllowedImageType(
            registeredTypeIdentifiers: ["public.png"],
            filename: "photo.jpg",
            headerBytes: pngHeader
        ))
        XCTAssertNil(DropPayloadValidator.resolveAllowedImageType(
            registeredTypeIdentifiers: ["public.png"],
            filename: "photo.png",
            fileExtension: "jpg",
            headerBytes: pngHeader
        ))
        XCTAssertNil(DropPayloadValidator.resolveAllowedImageType(
            registeredTypeIdentifiers: ["public.jpeg"],
            filename: "evil.exe",
            headerBytes: jpegHeader
        ))

        // Spoofed SVG or mismatched magic bytes under a concrete UTI + extension are rejected.
        XCTAssertNil(DropPayloadValidator.resolveAllowedImageType(
            registeredTypeIdentifiers: ["public.jpeg"],
            filename: "vector.jpg",
            fileExtension: "jpg",
            headerBytes: svgBytes
        ))
        XCTAssertNil(DropPayloadValidator.resolveAllowedImageType(
            registeredTypeIdentifiers: ["public.png"],
            filename: "fake.png",
            fileExtension: "png",
            headerBytes: jpegHeader
        ))
        XCTAssertNil(DropPayloadValidator.resolveAllowedImageType(
            registeredTypeIdentifiers: ["public.heic"],
            filename: "fake.heic",
            fileExtension: "heic",
            headerBytes: avifHeader
        ))
    }

    func testPerItemSkipForSVGsAndMismatchedExtensionsWhileSiblingsPassAndOnlySVGsYieldUnsupported() {
        let pngBytes = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00])
        let jpegBytes = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10])
        let heicBytes = Data([
            0x00, 0x00, 0x00, 0x18,
            0x66, 0x74, 0x79, 0x70,
            0x68, 0x65, 0x69, 0x63,
            0x00, 0x00, 0x00, 0x00,
            0x6D, 0x69, 0x66, 0x31,
            0x68, 0x65, 0x69, 0x63,
        ])
        let svgBytes = Data("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".utf8)

        // Mixed drop: SVG + mismatched ext + spoofed SVG-as-JPG are skipped; valid PNG/JPEG/HEIC + URL pass.
        let mixed = DropPayloadValidator.validate(candidates: [
            RawDropCandidate(
                kind: .image,
                filename: "icon.svg",
                mimeType: nil,
                registeredTypeIdentifiers: ["public.svg-image"],
                data: nil
            ),
            RawDropCandidate(
                kind: .image,
                filename: "mismatch.jpg",
                mimeType: "image/png",
                registeredTypeIdentifiers: ["public.png"],
                fileExtension: "jpg",
                data: pngBytes
            ),
            RawDropCandidate(
                kind: .image,
                filename: "spoofed.jpg",
                mimeType: "image/jpeg",
                registeredTypeIdentifiers: ["public.jpeg"],
                fileExtension: "jpg",
                data: svgBytes
            ),
            RawDropCandidate(
                kind: .image,
                filename: "diagram.png",
                mimeType: "image/png",
                registeredTypeIdentifiers: ["public.png"],
                fileExtension: "png",
                data: pngBytes
            ),
            RawDropCandidate(
                kind: .image,
                filename: "photo.jpg",
                mimeType: "image/jpeg",
                registeredTypeIdentifiers: ["public.jpeg"],
                fileExtension: "jpg",
                data: jpegBytes
            ),
            RawDropCandidate(
                kind: .image,
                filename: "IMG_0001.HEIC",
                mimeType: "image/heic",
                registeredTypeIdentifiers: ["public.heic", "public.jpeg"],
                fileExtension: "heic",
                data: heicBytes
            ),
            RawDropCandidate(
                kind: .url,
                mimeType: "text/uri-list",
                urlString: "https://example.com/notes"
            ),
        ])

        XCTAssertEqual(mixed.items.count, 4)
        XCTAssertEqual(mixed.items[0].mimeType, "image/png")
        XCTAssertEqual(mixed.items[0].filename, "diagram.png")
        XCTAssertEqual(mixed.items[1].mimeType, "image/jpeg")
        XCTAssertEqual(mixed.items[1].filename, "photo.jpg")
        XCTAssertEqual(mixed.items[2].mimeType, "image/heic")
        XCTAssertEqual(mixed.items[2].filename, "IMG_0001.heic")
        XCTAssertEqual(mixed.items[3].kind, .url)
        XCTAssertEqual(mixed.rejections.count, 3)
        XCTAssertEqual(mixed.eventPayload.skippedCount, 3)
        XCTAssertEqual(mixed.warningMessage, "Skipped an unsupported dropped file type.")

        // Drop of ONLY SVGs produces a clean empty + unsupported warning result.
        let onlySVGs = DropPayloadValidator.validate(candidates: [
            RawDropCandidate(
                kind: .image,
                filename: "a.svg",
                mimeType: nil,
                registeredTypeIdentifiers: ["public.svg-image"],
                data: nil
            ),
            RawDropCandidate(
                kind: .image,
                filename: "b.svg",
                mimeType: nil,
                registeredTypeIdentifiers: ["public.image"],
                fileExtension: "svg",
                data: svgBytes
            ),
        ])
        XCTAssertTrue(onlySVGs.isEmpty)
        XCTAssertEqual(onlySVGs.rejections.count, 2)
        XCTAssertEqual(onlySVGs.eventPayload.skippedCount, 2)
        XCTAssertEqual(onlySVGs.warningMessage, "Skipped an unsupported dropped file type.")
    }

    func testOversizedUTF8DroppedTextTruncatesOnScalarBoundaryAndSurfacesNotice() throws {
        // 1 ASCII byte + 70,000 4-byte emoji (280,001 UTF-8 bytes) ensures byte 262,144 lands
        // squarely inside a 4-byte UTF-8 sequence — previously `String(data:encoding:.utf8)` returned nil.
        let emojiPayload = "A" + String(repeating: "🚀", count: 70_000)
        let emojiData = Data(emojiPayload.utf8)
        XCTAssertGreaterThan(emojiData.count, DropPayloadLimits.maxTextScalars * 4)

        let decodedEmoji = try XCTUnwrap(DropPayloadValidator.decodeAndTruncateUTF8Text(emojiData))
        XCTAssertTrue(decodedEmoji.wasTruncated)
        XCTAssertEqual(decodedEmoji.text.unicodeScalars.count, DropPayloadLimits.maxTextScalars)
        XCTAssertTrue(decodedEmoji.text.hasPrefix("A🚀"))
        XCTAssertTrue(decodedEmoji.text.hasSuffix("🚀"))
        XCTAssertFalse(decodedEmoji.text.contains("\u{FFFD}"))

        // Also verify 3-byte CJK character split at a tight byte cap.
        let cjkData = Data(("x" + String(repeating: "漢", count: 20)).utf8) // 1 + 60 = 61 bytes
        let decodedCJK = try XCTUnwrap(DropPayloadValidator.decodeAndTruncateUTF8Text(cjkData, maxBytes: 12, maxScalars: 100))
        // Byte 12 lands inside the 4th 漢 (bytes 10,11,12), so step-back leaves "x" + 3 × "漢" (10 bytes).
        XCTAssertTrue(decodedCJK.wasTruncated)
        XCTAssertEqual(decodedCJK.text, "x漢漢漢")

        // Validating the truncated candidate preserves the item and surfaces a clear truncation notice.
        let batch = DropPayloadValidator.validate(candidates: [
            RawDropCandidate(
                kind: .text,
                mimeType: DropPayloadValidator.allowedTextMimeType,
                text: decodedEmoji.text,
                textWasTruncated: decodedEmoji.wasTruncated
            ),
        ])
        XCTAssertEqual(batch.items.count, 1)
        XCTAssertEqual(batch.items[0].kind, .text)
        XCTAssertEqual(batch.items[0].text?.unicodeScalars.count, DropPayloadLimits.maxTextScalars)
        XCTAssertTrue(batch.hasTruncatedText)
        XCTAssertEqual(batch.eventPayload.skippedCount, 0)
        XCTAssertEqual(batch.warningMessage, "Long dropped text was truncated to fit the attachment limit.")
    }
}
