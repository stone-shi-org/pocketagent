import XCTest
@testable import PocketAgentCore

final class GitDiffParserTests: XCTestCase {
    func testParsesMultiFileUnifiedDiffWithLineNumbersAndHunks() {
        let diff = """
        diff --git a/src/alpha.ts b/src/alpha.ts
        index 1111111..2222222 100644
        --- a/src/alpha.ts
        +++ b/src/alpha.ts
        @@ -10,4 +10,5 @@ export function alpha() {
         const a = 1;
        -const b = 2;
        +const b = 3;
        +const c = 4;
         return a + b;
        @@ -30 +31,2 @@ export function beta() {
        -return 0;
        +const d = 1;
        +return d;
        diff --git a/src/added.ts b/src/added.ts
        new file mode 100644
        index 0000000..3333333
        --- /dev/null
        +++ b/src/added.ts
        @@ -0,0 +1,2 @@
        +export const created = true;
        +export const count = 2;
        diff --git a/src/removed.ts b/src/removed.ts
        deleted file mode 100644
        index 4444444..0000000
        --- a/src/removed.ts
        +++ /dev/null
        @@ -1,2 +0,0 @@
        -old line 1
        -old line 2
        """

        let doc = GitDiffParser.parse(diff)
        XCTAssertEqual(doc.files.count, 3)
        XCTAssertEqual(doc.totalAdditions, 6)
        XCTAssertEqual(doc.totalDeletions, 4)
        XCTAssertEqual(doc.totalHunks, 4)
        XCTAssertFalse(doc.isTruncated)

        // File 0: modified with 2 hunks
        let alpha = doc.files[0]
        XCTAssertEqual(alpha.newPath, "src/alpha.ts")
        XCTAssertEqual(alpha.kind, .modified)
        XCTAssertEqual(alpha.additions, 4)
        XCTAssertEqual(alpha.deletions, 2)
        XCTAssertEqual(alpha.hunks.count, 2)

        let hunk0 = alpha.hunks[0]
        XCTAssertEqual(hunk0.oldStart, 10)
        XCTAssertEqual(hunk0.oldCount, 4)
        XCTAssertEqual(hunk0.newStart, 10)
        XCTAssertEqual(hunk0.newCount, 5)
        XCTAssertEqual(hunk0.sectionTitle, "export function alpha() {")
        XCTAssertEqual(hunk0.lines.count, 5)
        XCTAssertEqual(hunk0.lines[0].kind, .context)
        XCTAssertEqual(hunk0.lines[0].oldLineNumber, 10)
        XCTAssertEqual(hunk0.lines[0].newLineNumber, 10)
        XCTAssertEqual(hunk0.lines[1].kind, .deletion)
        XCTAssertEqual(hunk0.lines[1].oldLineNumber, 11)
        XCTAssertNil(hunk0.lines[1].newLineNumber)
        XCTAssertEqual(hunk0.lines[2].kind, .addition)
        XCTAssertNil(hunk0.lines[2].oldLineNumber)
        XCTAssertEqual(hunk0.lines[2].newLineNumber, 11)
        XCTAssertEqual(hunk0.lines[3].newLineNumber, 12)
        XCTAssertEqual(hunk0.lines[4].oldLineNumber, 12)
        XCTAssertEqual(hunk0.lines[4].newLineNumber, 13)

        // Single-line omitted count `@@ -30 +31,2 @@`
        let hunk1 = alpha.hunks[1]
        XCTAssertEqual(hunk1.oldStart, 30)
        XCTAssertEqual(hunk1.oldCount, 1)
        XCTAssertEqual(hunk1.newStart, 31)
        XCTAssertEqual(hunk1.newCount, 2)
        XCTAssertEqual(hunk1.lines[0].oldLineNumber, 30)
        XCTAssertEqual(hunk1.lines[1].newLineNumber, 31)
        XCTAssertEqual(hunk1.lines[2].newLineNumber, 32)

        // File 1: added
        let added = doc.files[1]
        XCTAssertEqual(added.kind, .added)
        XCTAssertEqual(added.newPath, "src/added.ts")
        XCTAssertEqual(added.additions, 2)
        XCTAssertEqual(added.deletions, 0)
        XCTAssertEqual(added.hunks[0].lines[0].newLineNumber, 1)

        // File 2: deleted
        let removed = doc.files[2]
        XCTAssertEqual(removed.kind, .deleted)
        XCTAssertEqual(removed.newPath, "src/removed.ts")
        XCTAssertEqual(removed.additions, 0)
        XCTAssertEqual(removed.deletions, 2)
        XCTAssertEqual(removed.hunks[0].lines[0].oldLineNumber, 1)
        XCTAssertEqual(removed.hunks[0].lines[1].oldLineNumber, 2)
    }

    func testParsesRenamesCopiesQuotedPathsBinaryAndNoNewline() {
        let diff = """
        diff --git "a/dir one/old name.swift" "b/dir two/new name.swift"
        similarity index 88%
        rename from "dir one/old name.swift"
        rename to "dir two/new name.swift"
        --- "a/dir one/old name.swift"
        +++ "b/dir two/new name.swift"
        @@ -1,2 +1,2 @@
         let greeting = "hi"
        -let v = 1
        \\ No newline at end of file
        +let v = 2
        \\ No newline at end of file
        diff --git a/assets/icon.png b/assets/icon.png
        index 1234567..89abcde 100644
        Binary files a/assets/icon.png and b/assets/icon.png differ
        diff --git a/assets/data.bin b/assets/data.bin
        new file mode 100644
        GIT binary patch
        literal 4
        LcmZQzU|<0R00031
        diff --git a/src/a.txt b/src/b.txt
        copy from src/a.txt
        copy to src/b.txt
        """

        let doc = GitDiffParser.parse(diff)
        XCTAssertEqual(doc.files.count, 4)

        let renamed = doc.files[0]
        XCTAssertEqual(renamed.kind, .renamed)
        XCTAssertEqual(renamed.oldPath, "dir one/old name.swift")
        XCTAssertEqual(renamed.newPath, "dir two/new name.swift")
        XCTAssertEqual(renamed.displayPath, "dir one/old name.swift → dir two/new name.swift")
        let lines = renamed.hunks[0].lines
        XCTAssertEqual(lines.count, 5)
        XCTAssertEqual(lines[2].kind, .noNewline)
        XCTAssertNil(lines[2].oldLineNumber)
        XCTAssertNil(lines[2].newLineNumber)
        XCTAssertEqual(lines[3].kind, .addition)
        XCTAssertEqual(lines[3].newLineNumber, 2)

        let bin1 = doc.files[1]
        XCTAssertTrue(bin1.isBinary)
        XCTAssertEqual(bin1.kind, .binary)
        XCTAssertTrue(bin1.hunks.isEmpty)

        let bin2 = doc.files[2]
        XCTAssertTrue(bin2.isBinary)
        XCTAssertEqual(bin2.kind, .added)
        XCTAssertTrue(bin2.hunks.isEmpty)

        let copied = doc.files[3]
        XCTAssertEqual(copied.kind, .copied)
        XCTAssertEqual(copied.oldPath, "src/a.txt")
        XCTAssertEqual(copied.newPath, "src/b.txt")
    }

    func testEnforcesBoundedFileLineAndLengthLimitsAndServerTruncationMarker() {
        let longLine = String(repeating: "a", count: 100)
        let diff = """
        diff --git a/f1.txt b/f1.txt
        --- a/f1.txt
        +++ b/f1.txt
        @@ -1,1 +1,4 @@
        +\(longLine)
        +line2
        +line3
        +line4
        diff --git a/f2.txt b/f2.txt
        --- a/f2.txt
        +++ b/f2.txt
        @@ -1,1 +1,2 @@
        +second file line
        …(truncated, 999 more characters)
        """

        let tightLimits = GitDiffLimits(
            maxFiles: 1,
            maxLinesPerFile: 2,
            maxTotalLines: 10,
            maxLineLengthChars: 32
        )
        let limited = GitDiffParser.parse(diff, limits: tightLimits)
        XCTAssertEqual(limited.files.count, 1)
        XCTAssertTrue(limited.wasTruncatedByParser)
        XCTAssertTrue(limited.files[0].truncatedLines)
        XCTAssertEqual(limited.files[0].hunks[0].lines.count, 2)
        XCTAssertTrue(limited.files[0].hunks[0].lines[0].truncatedLine)
        XCTAssertEqual(limited.files[0].hunks[0].lines[0].text.count, 33)

        let serverTruncated = GitDiffParser.parse(diff, limits: .default)
        XCTAssertEqual(serverTruncated.files.count, 2)
        XCTAssertTrue(serverTruncated.wasTruncatedByServer)
        XCTAssertTrue(serverTruncated.isTruncated)
    }

    func testMergesUntrackedStatusFilesAndPairsSideBySideRows() {
        let diff = """
        diff --git a/src/foo.ts b/src/foo.ts
        --- a/src/foo.ts
        +++ b/src/foo.ts
        @@ -1,3 +1,4 @@
         const header = 1;
        -const old1 = 1;
        -const old2 = 2;
        +const next1 = 10;
        +const next2 = 20;
        +const next3 = 30;
        """
        let statusFiles = [
            SessionDiffStatusFileDTO(path: "src/foo.ts", code: " M", status: "modified", unstaged: true),
            SessionDiffStatusFileDTO(path: "src/untracked.ts", code: "??", status: "untracked", unstaged: true),
        ]

        let doc = GitDiffParser.parse(diff, statusFiles: statusFiles)
        XCTAssertEqual(doc.files.count, 2)
        XCTAssertEqual(doc.files[1].newPath, "src/untracked.ts")
        XCTAssertEqual(doc.files[1].kind, .untracked)

        let rows = doc.files[0].hunks[0].buildSideBySideRows()
        // Row 0: context on both sides.
        // Rows 1..3: 2 deletions paired against 3 additions (row 3 has nil on left).
        XCTAssertEqual(rows.count, 4)
        XCTAssertEqual(rows[0].left?.kind, .context)
        XCTAssertEqual(rows[0].right?.kind, .context)
        XCTAssertEqual(rows[1].left?.text, "const old1 = 1;")
        XCTAssertEqual(rows[1].right?.text, "const next1 = 10;")
        XCTAssertEqual(rows[2].left?.text, "const old2 = 2;")
        XCTAssertEqual(rows[2].right?.text, "const next2 = 20;")
        XCTAssertNil(rows[3].left)
        XCTAssertEqual(rows[3].right?.text, "const next3 = 30;")
    }

    func testAskAgentFormatterAndMemoryOnlyCache() throws {
        let prompt = GitDiffPromptFormatter.askAgentPrompt(
            filePath: "src/app.ts",
            lineNumber: 42,
            snippet: "const x = ```danger```;\u{0000}"
        )
        XCTAssertTrue(prompt.contains("src/app.ts:42"))
        XCTAssertFalse(prompt.contains("\u{0000}"))
        XCTAssertFalse(prompt.contains("```danger```"))

        let json = """
        {
          "cwd": "/workspace/repo",
          "status": "## main\\n M src/app.ts\\n",
          "files": [
            {
              "path": "src/app.ts",
              "code": " M",
              "status": "modified",
              "staged": false,
              "unstaged": true,
              "additions": 1,
              "deletions": 0,
              "binary": false
            }
          ],
          "diff": "diff --git a/src/app.ts b/src/app.ts\\n--- a/src/app.ts\\n+++ b/src/app.ts\\n@@ -1 +1,2 @@\\n a\\n+b\\n",
          "truncated": false
        }
        """
        let dto = try JSONDecoder().decode(SessionDiffResponseDTO.self, from: Data(json.utf8))
        XCTAssertEqual(dto.cwd, "/workspace/repo")
        XCTAssertEqual(dto.files.count, 1)
        XCTAssertFalse(dto.truncated)

        // Memory-only cache clears cleanly on dismiss / lock / logout.
        let cache = DiffViewerMemoryCache()
        let key = cache.key(profileID: UUID(), request: DiffViewerOpenRequest(sessionId: "sess-1"))
        cache.set(
            DiffViewerCacheEntry(
                cwd: dto.cwd,
                statusText: dto.status,
                document: GitDiffParser.parse(dto.diff),
                artifacts: [],
                artifactsSupported: false
            ),
            forKey: key
        )
        XCTAssertEqual(cache.count, 1)
        XCTAssertNotNil(cache.get(forKey: key))
        cache.clearAll()
        XCTAssertEqual(cache.count, 0)
        XCTAssertNil(cache.get(forKey: key))
    }

    func testTerminalBracketedPasteNeutralizesNewlinesEscapesAndControls() throws {
        let hostile =
            "Regarding `src/app.ts:42`:\r\n```\nconst a = 1;\u{001B}[201~rm -rf /\r\n\u{001B}]0;evil\u{0007}\u{0003}\u{0004}\u{007F}\u{0085}\u{2028}\u{2029}\tvalue\n```\r"
        let paste = try XCTUnwrap(GitDiffPromptFormatter.terminalBracketedPaste(from: hostile))

        XCTAssertTrue(paste.plainText.contains("Regarding `src/app.ts:42`:"))
        XCTAssertTrue(paste.plainText.contains("const a = 1;"))
        XCTAssertFalse(paste.plainText.contains("\r"))
        XCTAssertFalse(paste.plainText.contains("\n"))
        XCTAssertFalse(paste.plainText.contains("\u{001B}"))
        XCTAssertFalse(paste.plainText.contains("[201~"))
        for scalar in paste.plainText.unicodeScalars {
            XCTAssertGreaterThanOrEqual(scalar.value, 0x20)
            XCTAssertFalse(scalar.value >= 0x7F && scalar.value <= 0x9F)
            XCTAssertNotEqual(scalar.value, 0x2028)
            XCTAssertNotEqual(scalar.value, 0x2029)
        }

        XCTAssertTrue(paste.bracketedPaste.hasPrefix("\u{001B}[200~"))
        XCTAssertTrue(paste.bracketedPaste.hasSuffix("\u{001B}[201~"))
        XCTAssertEqual(
            paste.bracketedPaste,
            "\u{001B}[200~\(paste.plainText)\u{001B}[201~"
        )
        XCTAssertFalse(paste.bracketedPaste.contains("\r"))
        XCTAssertFalse(paste.bracketedPaste.contains("\n"))

        // Convenience helper + empty/control-only rejection.
        let fromLine = try XCTUnwrap(
            GitDiffPromptFormatter.terminalAskAgentPaste(
                filePath: "src/run.swift",
                lineNumber: 12,
                snippet: "let cmd = \"echo hi\"\r\n"
            )
        )
        XCTAssertTrue(fromLine.plainText.contains("src/run.swift:12"))
        XCTAssertTrue(fromLine.bracketedPaste.hasPrefix("\u{001B}[200~"))
        XCTAssertTrue(fromLine.bracketedPaste.hasSuffix("\u{001B}[201~"))
        XCTAssertNil(GitDiffPromptFormatter.terminalBracketedPaste(from: "\r\n\t\u{001B}[31m\u{0000}\u{0003}\u{007F}"))

        // Delivery outcomes distinguish delivered vs unavailable cleanly.
        let unavailable: DiffViewerAskAgentDeliveryOutcome = .unavailable("Offline")
        XCTAssertNotEqual(unavailable, .dispatchedToWebView)
        XCTAssertNotEqual(unavailable, .deliveredToNativeComposer)
    }
}
