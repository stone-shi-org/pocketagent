import { describe, expect, it } from 'vitest';
import {
  anchorToTextareaScrollTop,
  computeReadScrollTopForAnchor,
  convertSelectionCoordinateSpace,
  countSourceLines,
  findTopVisibleRenderedBlock,
  findVisibleLineRange,
  lineNumberToOffset,
  offsetToLineNumber,
  preserveCodeMirrorCursorPosition,
  preserveCursorPosition,
  resolveReadToEditCursor,
  textareaScrollTopToAnchor,
  type RenderedBlockAnchor,
  type TextareaScrollMetrics,
} from './cursor.js';

describe('preserveCursorPosition (PA-189)', () => {
  it('keeps cursor offset unchanged when text is appended after cursor', () => {
    const prev = 'line 1\nline 2\nline 3';
    const next = 'line 1\nline 2\nline 3\nline 4 appended';
    expect(preserveCursorPosition(prev, next, 10, 10)).toEqual({ start: 10, end: 10 });
  });

  it('shifts cursor forward when text is inserted above cursor so it stays on the same word', () => {
    const prev = 'alpha\nbeta\ngamma';
    const next = 'PREFIX\nalpha\nbeta\ngamma';
    const prevOffset = prev.indexOf('gamma');
    const mapped = preserveCursorPosition(prev, next, prevOffset, prevOffset);
    expect(next.slice(mapped.start)).toBe('gamma');
  });

  it('shifts cursor backward when text is deleted above cursor', () => {
    const prev = 'PREFIX\nalpha\nbeta\ngamma';
    const next = 'alpha\nbeta\ngamma';
    const prevOffset = prev.indexOf('gamma');
    const mapped = preserveCursorPosition(prev, next, prevOffset, prevOffset);
    expect(next.slice(mapped.start)).toBe('gamma');
  });

  it('preserves a text selection shifted by an insertion before it', () => {
    const prev = 'one\ntwo\nthree';
    const next = 'zero\none\ntwo\nthree';
    const start = prev.indexOf('two');
    const end = start + 3;
    const mapped = preserveCursorPosition(prev, next, start, end);
    expect(next.slice(mapped.start, mapped.end)).toBe('two');
  });

  it('clamps to valid line/column when the edited region contains the cursor or shrinks', () => {
    const prev = 'short\nvery long edited line here\nend';
    const next = 'short\ntiny\nend';
    // Cursor at line 1, col 20 -> clamped to end of "tiny" (line 1, col 4).
    const prevOffset = 'short\n'.length + 20;
    const mapped = preserveCursorPosition(prev, next, prevOffset, prevOffset);
    expect(mapped.start).toBe('short\ntiny'.length);
    expect(mapped.end).toBe(mapped.start);
  });
});

describe('preserveCodeMirrorCursorPosition (PA-194)', () => {
  it('maps LF-normalized CodeMirror offsets accurately across CRLF reloads without CR drift', () => {
    const prevRaw = 'alpha\r\nbeta\r\ngamma\r\ndelta';
    const nextRaw = 'HEADER 1\r\nHEADER 2\r\nalpha\r\nbeta\r\ngamma\r\ndelta';
    const prevCmText = prevRaw.replace(/\r\n/g, '\n');
    const nextCmText = nextRaw.replace(/\r\n/g, '\n');

    const cmOffset = prevCmText.indexOf('gamma');
    const mapped = preserveCodeMirrorCursorPosition(prevRaw, nextRaw, cmOffset, cmOffset + 5);
    expect(nextCmText.slice(mapped.start, mapped.end)).toBe('gamma');
  });

  it('keeps cursor pinned when lines are deleted above it in a CRLF note', () => {
    const prevRaw = 'HEADER 1\r\nHEADER 2\r\nalpha\r\nbeta\r\ngamma';
    const nextRaw = 'alpha\r\nbeta\r\ngamma';
    const prevCmText = prevRaw.replace(/\r\n/g, '\n');
    const nextCmText = nextRaw.replace(/\r\n/g, '\n');

    const cmOffset = prevCmText.indexOf('gamma');
    const mapped = preserveCodeMirrorCursorPosition(prevRaw, nextRaw, cmOffset, cmOffset);
    expect(nextCmText.slice(mapped.start)).toBe('gamma');
  });

  it('keeps cursor pinned across CRLF <-> LF line-ending conversions on disk', () => {
    const crlfRaw = 'one\r\ntwo\r\nthree';
    const lfRaw = 'one\ntwo\nthree';
    const cmOffset = lfRaw.indexOf('three');

    // CRLF -> LF (no text change)
    expect(preserveCodeMirrorCursorPosition(crlfRaw, lfRaw, cmOffset, cmOffset)).toEqual({
      start: cmOffset,
      end: cmOffset,
    });

    // LF -> CRLF with insertion above cursor
    const nextCrlf = 'zero\r\none\r\ntwo\r\nthree';
    const mapped = preserveCodeMirrorCursorPosition(lfRaw, nextCrlf, cmOffset, cmOffset);
    expect(nextCrlf.replace(/\r\n/g, '\n').slice(mapped.start)).toBe('three');
  });
});

describe('PA-256 mode-switch cursor & scroll position mapping', () => {
  it('maps 1-based line numbers to/from offsets in both LF and CRLF documents', () => {
    const crlf = 'one\r\ntwo\r\nthree\r\nfour';
    expect(countSourceLines(crlf)).toBe(4);
    expect(countSourceLines('')).toBe(1);

    const cmLine3 = lineNumberToOffset(crlf, 3, 'codemirror');
    expect(crlf.replace(/\r\n/g, '\n').slice(cmLine3, cmLine3 + 5)).toBe('three');
    expect(offsetToLineNumber(crlf, cmLine3 + 2, 'codemirror')).toBe(3);

    const taLine3 = lineNumberToOffset(crlf, 3, 'textarea');
    expect(taLine3).toBe(cmLine3);

    // Mixed CRLF/LF: CM6 keeps bare `\r` as characters while DOM textarea normalizes `\r\n` -> `\n`.
    const mixed = 'alpha\r\nbeta\ngamma';
    const cmGamma = mixed.indexOf('gamma');
    const converted = convertSelectionCoordinateSpace(
      mixed,
      { anchor: cmGamma, head: cmGamma + 5 },
      'codemirror',
      'textarea',
    );
    expect(mixed.replace(/\r\n/g, '\n').slice(converted.anchor, converted.head)).toBe('gamma');
  });

  it('picks the top visible Read-mode block and prefers inner child blocks over outer containers', () => {
    const blocks: RenderedBlockAnchor[] = [
      { line: 10, top: -220, bottom: -160 },
      { line: 18, top: -60, bottom: 120 }, // blockquote container
      { line: 18, top: -60, bottom: -12 }, // first paragraph inside blockquote (above viewport)
      { line: 20, top: 14, bottom: 120 }, // second paragraph inside blockquote (visible at top)
      { line: 25, top: 140, bottom: 180 },
    ];
    expect(findTopVisibleRenderedBlock(blocks)).toEqual({
      line: 20,
      offsetPx: 14,
      atTop: false,
    });
  });

  it('interpolates the source line proportionally when scrolled halfway through a tall block', () => {
    const blocks: RenderedBlockAnchor[] = [
      { line: 10, top: -500, bottom: -420 },
      { line: 20, top: -300, bottom: 300 }, // tall 40-line code block spanning viewport top
      { line: 61, top: 320, bottom: 360 },
    ];
    const anchor = findTopVisibleRenderedBlock(blocks, { totalLines: 100 });
    // Halfway through lines 20..60 -> line 40
    expect(anchor).toEqual({ line: 40, offsetPx: 0, atTop: false });
  });

  it('maps Edit top line to the matching Read block scrollTop (exact, interpolated, frontmatter, tail)', () => {
    const blocks: RenderedBlockAnchor[] = [
      { line: 8, top: 180, bottom: 220 }, // # Title after frontmatter
      { line: 10, top: 240, bottom: 360 }, // paragraph
      { line: 20, top: 600, bottom: 640 }, // ## Section 2
      { line: 22, top: 660, bottom: 900 }, // code block lines 22..40
    ];
    const opts = { viewportHeight: 500, scrollHeight: 1500, totalLines: 40 };

    // Top of document stays at scrollTop 0
    expect(computeReadScrollTopForAnchor(blocks, { line: 1, offsetPx: 20, atTop: true }, opts)).toBe(0);

    // Exact heading match keeps the requested viewport offset
    expect(computeReadScrollTopForAnchor(blocks, { line: 20, offsetPx: 16, atTop: false }, opts)).toBe(584);

    // Line halfway between line 10 (y=240) and line 20 (y=600) interpolates to y=420
    expect(computeReadScrollTopForAnchor(blocks, { line: 15, offsetPx: 0, atTop: false }, opts)).toBe(420);

    // Line inside frontmatter (before first rendered body block) stays above body top
    const fmScroll = computeReadScrollTopForAnchor(blocks, { line: 4, offsetPx: 0, atTop: false }, opts);
    expect(fmScroll).toBeGreaterThan(0);
    expect(fmScroll).toBeLessThan(180);

    // Line inside tail block after last block start interpolates smoothly and clamps to maxScroll
    const tailScroll = computeReadScrollTopForAnchor(blocks, { line: 31, offsetPx: 0, atTop: false }, opts);
    expect(tailScroll).toBeGreaterThan(660);
    expect(tailScroll).toBeLessThanOrEqual(1000);
  });

  it('computes visible line ranges and resolves Read -> Edit cursor accurately', () => {
    const content = [
      '---',
      'title: Guide',
      '---',
      '',
      '# Intro',
      '',
      'Line 7 text here.',
      '',
      '## Middle',
      '',
      'Line 11 middle body.',
      '',
      '## End',
      '',
      'Line 15 end body.',
    ].join('\n');

    const blocks: RenderedBlockAnchor[] = [
      { line: 5, top: -200, bottom: -160 },
      { line: 7, top: -140, bottom: -100 },
      { line: 9, top: 12, bottom: 44 },
      { line: 11, top: 60, bottom: 110 },
      { line: 13, top: 520, bottom: 560 },
    ];
    const visibleRange = findVisibleLineRange(blocks, 400, countSourceLines(content));
    expect(visibleRange).toEqual({ minLine: 9, maxLine: 12 });

    // 1. Fresh note (no saved edit): cursor goes to start of top visible block (line 9)
    const fresh = resolveReadToEditCursor({
      content,
      anchor: { line: 9, offsetPx: 12, atTop: false },
      savedEdit: null,
      readScrolledAway: true,
      visibleLineRange: visibleRange,
      targetCoordinateSpace: 'codemirror',
      frontmatterBodyLine: 4,
    });
    expect(content.slice(fresh.anchor, fresh.anchor + 9)).toBe('## Middle');
    expect(fresh.head).toBe(fresh.anchor);

    // 2. Unedited note, user did NOT scroll away in Read: restores exact prior selection (even backwards!)
    const line7Start = content.indexOf('Line 7');
    const saved = {
      notePath: 'Guide.md',
      content,
      selection: { anchor: line7Start + 6, head: line7Start },
      coordinateSpace: 'codemirror' as const,
    };
    const restoredSameSpot = resolveReadToEditCursor({
      content,
      anchor: { line: 9, offsetPx: 12, atTop: false },
      savedEdit: saved,
      readScrolledAway: false,
      visibleLineRange: visibleRange,
      targetCoordinateSpace: 'codemirror',
      frontmatterBodyLine: 4,
    });
    expect(restoredSameSpot).toEqual(saved.selection);

    // 3. User scrolled in Read so old cursor (line 7) is off-screen: moves cursor to top visible block (line 9)
    const scrolledAway = resolveReadToEditCursor({
      content,
      anchor: { line: 9, offsetPx: 12, atTop: false },
      savedEdit: saved,
      readScrolledAway: true,
      visibleLineRange: visibleRange,
      targetCoordinateSpace: 'codemirror',
      frontmatterBodyLine: 4,
    });
    expect(content.slice(scrolledAway.anchor, scrolledAway.anchor + 9)).toBe('## Middle');

    // 4. User scrolled slightly in Read, old cursor (line 11) is still visible: preserves old cursor
    const line11Pos = content.indexOf('middle body');
    const stillVisible = resolveReadToEditCursor({
      content,
      anchor: { line: 9, offsetPx: 12, atTop: false },
      savedEdit: {
        notePath: 'Guide.md',
        content,
        selection: { anchor: line11Pos, head: line11Pos },
        coordinateSpace: 'codemirror',
      },
      readScrolledAway: true,
      visibleLineRange: visibleRange,
      targetCoordinateSpace: 'codemirror',
      frontmatterBodyLine: 4,
    });
    expect(stillVisible).toEqual({ anchor: line11Pos, head: line11Pos });

    // 5. Note was modified externally while in Read: ignores stale saved cursor and lands on top block
    const modifiedContent = `${content}\nExtra line`;
    const afterExternalEdit = resolveReadToEditCursor({
      content: modifiedContent,
      anchor: { line: 9, offsetPx: 12, atTop: false },
      savedEdit: saved,
      readScrolledAway: false,
      visibleLineRange: visibleRange,
      targetCoordinateSpace: 'codemirror',
      frontmatterBodyLine: 4,
    });
    expect(modifiedContent.slice(afterExternalEdit.anchor, afterExternalEdit.anchor + 9)).toBe('## Middle');

    // 6. Top of note with frontmatter skips raw YAML frontmatter so Live Preview stays collapsed
    const atTopWithFm = resolveReadToEditCursor({
      content,
      anchor: { line: 1, offsetPx: 0, atTop: true },
      savedEdit: null,
      readScrolledAway: true,
      visibleLineRange: { minLine: 5, maxLine: 11 },
      targetCoordinateSpace: 'codemirror',
      frontmatterBodyLine: 5,
    });
    expect(content.slice(atTopWithFm.anchor, atTopWithFm.anchor + 7)).toBe('# Intro');
  });

  it('round-trips wrapped Phone <textarea> scroll positions accurately across long paragraphs', () => {
    const lines: string[] = [];
    for (let i = 1; i <= 40; i++) {
      lines.push(
        i % 4 === 1
          ? `## Section ${i}`
          : `Paragraph ${i} with enough text to wrap across multiple visual rows on a narrow phone viewport.`,
      );
    }
    const text = lines.join('\n');
    const baseMetrics: Omit<TextareaScrollMetrics, 'scrollTop'> = {
      scrollHeight: 2400,
      clientHeight: 600,
      contentWidthPx: 320,
      lineHeightPx: 22.4,
      charWidthPx: 8.4,
      paddingTopPx: 18,
      paddingBottomPx: 18,
    };

    // At top
    expect(textareaScrollTopToAnchor(text, { ...baseMetrics, scrollTop: 0 })).toEqual({
      line: 1,
      offsetPx: 18,
      atTop: true,
    });
    expect(anchorToTextareaScrollTop(text, { line: 1, offsetPx: 18, atTop: true }, { ...baseMetrics, scrollTop: 0 })).toBe(0);

    // Mid-document round trip
    const midScrollTop = 980;
    const anchor = textareaScrollTopToAnchor(text, { ...baseMetrics, scrollTop: midScrollTop });
    expect(anchor.atTop).toBe(false);
    expect(anchor.line).toBeGreaterThan(10);
    expect(anchor.line).toBeLessThan(30);

    const restoredScrollTop = anchorToTextareaScrollTop(text, anchor, { ...baseMetrics, scrollTop: 0 });
    expect(Math.abs(restoredScrollTop - midScrollTop)).toBeLessThanOrEqual(2);
  });
});
