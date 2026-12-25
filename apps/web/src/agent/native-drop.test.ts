import { describe, expect, it } from 'vitest';
import {
  classifyNotesNativeDrop,
  extractNativeDropTexts,
  extractNativeDropUrls,
  mergeNativeDropIntoDraft,
  nativeDropItemsToFiles,
} from './native-drop.js';
import type { NativeDropEventDetail } from '../native-bridge.js';

describe('native-drop helpers (PA-352)', () => {
  it('decodes allowed image and PDF drop payloads into File objects while rejecting disallowed MIME types', async () => {
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
    const pdfBase64 = Buffer.from('%PDF-1.7\n').toString('base64');
    const svgBase64 = Buffer.from('<svg></svg>').toString('base64');

    const files = nativeDropItemsToFiles([
      {
        kind: 'image',
        filename: '../../evil/diagram.png',
        mimeType: 'image/png',
        byteLength: 4,
        dataBase64: pngBase64,
      },
      {
        kind: 'image',
        filename: 'xss.svg',
        mimeType: 'image/svg+xml',
        byteLength: 11,
        dataBase64: svgBase64,
      },
      {
        kind: 'pdf',
        filename: 'slides.pdf',
        mimeType: 'application/pdf',
        byteLength: 9,
        dataBase64: pdfBase64,
      },
      {
        kind: 'url',
        mimeType: 'text/uri-list',
        byteLength: 19,
        url: 'https://example.com',
      },
    ]);

    expect(files).toHaveLength(2);
    expect(files[0]!.name).toBe('diagram.png');
    expect(files[0]!.type).toBe('image/png');
    expect(files[0]!.size).toBe(4);
    expect(files[1]!.name).toBe('slides.pdf');
    expect(files[1]!.type).toBe('application/pdf');
    expect(await files[1]!.text()).toBe('%PDF-1.7\n');
  });

  it('extracts only safe http/https URLs and non-empty plain texts', () => {
    const items: NativeDropEventDetail['items'] = [
      { kind: 'url', mimeType: 'text/uri-list', byteLength: 28, url: 'https://arxiv.org/abs/2501.1' },
      { kind: 'url', mimeType: 'text/uri-list', byteLength: 28, url: 'https://arxiv.org/abs/2501.1' },
      { kind: 'url', mimeType: 'text/uri-list', byteLength: 19, url: 'javascript:alert(1)' },
      { kind: 'url', mimeType: 'text/uri-list', byteLength: 16, url: 'file:///etc/pass' },
      { kind: 'url', mimeType: 'text/uri-list', byteLength: 26, url: 'https://u:p@evil.com/path' },
      { kind: 'text', mimeType: 'text/plain', byteLength: 12, text: '  Summary\0  ' },
      { kind: 'text', mimeType: 'text/plain', byteLength: 3, text: '   ' },
    ];

    expect(extractNativeDropUrls(items)).toEqual(['https://arxiv.org/abs/2501.1']);
    expect(extractNativeDropTexts(items)).toEqual(['Summary']);
  });

  it('merges dropped URLs and text into Chat prompt drafts without overwriting or duplicating', () => {
    expect(
      mergeNativeDropIntoDraft('', {
        urls: ['https://example.com/spec'],
        texts: [],
      }),
    ).toBe('https://example.com/spec');

    expect(
      mergeNativeDropIntoDraft('Summarize this paper:', {
        urls: ['https://arxiv.org/abs/2501.1'],
        texts: ['Focus on section 3.'],
      }),
    ).toBe('Summarize this paper:\n\nhttps://arxiv.org/abs/2501.1\n\nFocus on section 3.');

    // Idempotent when already present in draft
    expect(
      mergeNativeDropIntoDraft('Check https://arxiv.org/abs/2501.1', {
        urls: ['https://arxiv.org/abs/2501.1'],
        texts: [],
      }),
    ).toBe('Check https://arxiv.org/abs/2501.1');
  });

  it('classifies Notes drops into URL clip mode vs daily quick capture with staged attachments', () => {
    const urlDrop = classifyNotesNativeDrop({
      items: [
        { kind: 'url', mimeType: 'text/uri-list', byteLength: 26, url: 'https://docs.swift.org/1' },
        { kind: 'text', mimeType: 'text/plain', byteLength: 11, text: 'Read later.' },
      ],
      skippedCount: 0,
    });
    expect(urlDrop).toEqual({
      target: 'clip',
      clipUrl: 'https://docs.swift.org/1',
      text: 'Read later.',
      files: [],
    });

    const pdfDrop = classifyNotesNativeDrop({
      items: [
        {
          kind: 'pdf',
          filename: 'lecture.pdf',
          mimeType: 'application/pdf',
          byteLength: 8,
          dataBase64: Buffer.from('%PDF-1.7').toString('base64'),
        },
      ],
      skippedCount: 0,
    });
    expect(pdfDrop?.target).toBe('daily');
    expect(pdfDrop?.clipUrl).toBeNull();
    expect(pdfDrop?.files).toHaveLength(1);
    expect(pdfDrop?.files[0]!.name).toBe('lecture.pdf');

    expect(classifyNotesNativeDrop({ items: [], skippedCount: 0 })).toBeNull();
  });
});
