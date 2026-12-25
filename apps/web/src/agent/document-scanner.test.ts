import { describe, expect, it } from 'vitest';
import {
  decodeDocumentScanBase64,
  describeDocumentScanError,
  documentScanResultToFiles,
  formatDocumentScanFilename,
  isValidJpegBytes,
  isValidPdfBytes,
} from './document-scanner.js';
import type { NativeDocumentScanResult } from '../native-bridge.js';

const TINY_PDF_BASE64 = btoa('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF');
const TINY_JPEG_BASE64 = btoa(String.fromCharCode(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9));

describe('document-scanner helpers (PA-349)', () => {
  it('converts valid PDF scan payloads into a single application/pdf File', () => {
    const result: NativeDocumentScanResult = {
      requestId: 'scan_pdf_1',
      status: 'done',
      outputFormat: 'pdf',
      mimeType: 'application/pdf',
      pdfBase64: TINY_PDF_BASE64,
      byteLength: 33,
      pageCount: 2,
      createdAt: '2026-12-25T03:04:05.000Z',
    };
    const files = documentScanResultToFiles(result);
    expect(files).toHaveLength(1);
    expect(files[0]!.name).toBe('scan-20261225-030405.pdf');
    expect(files[0]!.type).toBe('application/pdf');
    expect(files[0]!.size).toBeGreaterThan(5);
    expect(isValidPdfBytes(decodeDocumentScanBase64(TINY_PDF_BASE64)!)).toBe(true);
  });

  it('converts valid single-page and multi-page JPEG scan payloads into image/jpeg Files', () => {
    const single: NativeDocumentScanResult = {
      requestId: 'scan_jpg_1',
      status: 'done',
      outputFormat: 'jpeg',
      mimeType: 'image/jpeg',
      pages: [
        {
          index: 0,
          mimeType: 'image/jpeg',
          jpegBase64: TINY_JPEG_BASE64,
          widthPx: 800,
          heightPx: 600,
          byteLength: 12,
        },
      ],
      byteLength: 12,
      pageCount: 1,
      createdAt: '2026-12-25T03:04:05.000Z',
    };
    const singleFiles = documentScanResultToFiles(single);
    expect(singleFiles).toHaveLength(1);
    expect(singleFiles[0]!.name).toBe('scan-20261225-030405.jpg');
    expect(singleFiles[0]!.type).toBe('image/jpeg');
    expect(isValidJpegBytes(decodeDocumentScanBase64(TINY_JPEG_BASE64)!)).toBe(true);

    const multi: NativeDocumentScanResult = {
      ...single,
      requestId: 'scan_jpg_2',
      pageCount: 2,
      pages: [
        single.pages[0]!,
        { ...single.pages[0]!, index: 1 },
      ],
    };
    const multiFiles = documentScanResultToFiles(multi);
    expect(multiFiles.map((f) => f.name)).toEqual([
      'scan-20261225-030405-p1.jpg',
      'scan-20261225-030405-p2.jpg',
    ]);
  });

  it('rejects cancelled, corrupt, or wrong-header scan payloads and leaves UI quiet on user cancel', () => {
    expect(documentScanResultToFiles({ requestId: 's1', status: 'cancelled', reason: 'user' })).toEqual([]);
    expect(
      documentScanResultToFiles({
        requestId: 's2',
        status: 'done',
        outputFormat: 'pdf',
        mimeType: 'application/pdf',
        pdfBase64: btoa('not a pdf payload'),
        byteLength: 17,
        pageCount: 1,
        createdAt: '2026-12-25T00:00:00.000Z',
      }),
    ).toEqual([]);
    expect(
      documentScanResultToFiles({
        requestId: 's3',
        status: 'done',
        outputFormat: 'jpeg',
        mimeType: 'image/jpeg',
        pages: [
          {
            index: 0,
            mimeType: 'image/jpeg',
            jpegBase64: btoa('not a jpeg'),
            widthPx: 10,
            heightPx: 10,
            byteLength: 10,
          },
        ],
        byteLength: 10,
        pageCount: 1,
        createdAt: '2026-12-25T00:00:00.000Z',
      }),
    ).toEqual([]);

    expect(describeDocumentScanError({ reason: 'user' })).toBeNull();
    expect(describeDocumentScanError({ reason: 'dismissed' })).toBeNull();
    expect(describeDocumentScanError({ reason: 'locked' })).toBeNull();
    expect(describeDocumentScanError({ reason: 'too_large' })).toMatch(/too large/i);
    expect(describeDocumentScanError({ reason: 'failed' })).toMatch(/could not finish/i);
    expect(formatDocumentScanFilename('pdf', '2026-12-25T01:02:03Z')).toBe('scan-20261225-010203.pdf');
  });
});
