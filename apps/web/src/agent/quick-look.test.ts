import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  describeQuickLookError,
  inferQuickLookMimeType,
  quickLookResultToFile,
  supportsQuickLookMarkup,
} from './quick-look.js';
import { AttachmentHrefContext, SentFileChips } from '../components/FileChips.js';

describe('quick-look helpers & SentFileChips wiring (PA-351)', () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    (globalThis as unknown as { window: unknown }).window = originalWindow;
  });

  it('infers allowlisted MIME types and identifies markup-capable images and PDFs', () => {
    expect(inferQuickLookMimeType('slides.pdf')).toBe('application/pdf');
    expect(inferQuickLookMimeType('diagram.PNG')).toBe('image/png');
    expect(inferQuickLookMimeType('photo.jpg')).toBe('image/jpeg');
    expect(inferQuickLookMimeType('file.bin', 'application/pdf; charset=binary')).toBe(
      'application/pdf',
    );
    expect(inferQuickLookMimeType('page.html')).toBeNull();
    expect(inferQuickLookMimeType('script.sh', 'text/x-shellscript')).toBeNull();

    expect(supportsQuickLookMarkup('application/pdf')).toBe(true);
    expect(supportsQuickLookMarkup('image/png')).toBe(true);
    expect(supportsQuickLookMarkup('image/jpeg')).toBe(true);
    expect(supportsQuickLookMarkup('text/plain')).toBe(false);
    expect(supportsQuickLookMarkup(null)).toBe(false);
  });

  it('converts annotated Quick Look results into browser Files and rejects invalid signatures or cancels', async () => {
    // Valid PDF (%PDF-)
    const pdfB64 = Buffer.from('%PDF-1.4\nannotated').toString('base64');
    const pdfFile = quickLookResultToFile({
      requestId: 'ql_1',
      status: 'done',
      annotated: true,
      filename: 'annotated-report.pdf',
      mimeType: 'application/pdf',
      dataBase64: pdfB64,
      byteLength: 18,
      createdAt: '2026-12-25T12:00:00.000Z',
    });
    expect(pdfFile).not.toBeNull();
    expect(pdfFile!.name).toBe('annotated-report.pdf');
    expect(pdfFile!.type).toBe('application/pdf');
    expect(pdfFile!.size).toBe(18);

    // Valid PNG (\x89PNG)
    const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
    const pngFile = quickLookResultToFile({
      requestId: 'ql_2',
      status: 'done',
      annotated: true,
      filename: '../../annotated-shot.png',
      mimeType: 'image/png',
      dataBase64: pngB64,
      byteLength: 8,
      createdAt: '2026-12-25T12:00:00.000Z',
    });
    expect(pngFile).not.toBeNull();
    expect(pngFile!.name).toBe('annotated-shot.png');
    expect(pngFile!.type).toBe('image/png');

    // Corrupt signature rejected
    expect(
      quickLookResultToFile({
        requestId: 'ql_bad',
        status: 'done',
        annotated: true,
        filename: 'fake.pdf',
        mimeType: 'application/pdf',
        dataBase64: Buffer.from('not-a-pdf').toString('base64'),
        byteLength: 9,
        createdAt: '2026-12-25T12:00:00.000Z',
      }),
    ).toBeNull();

    // Cancelled / unmodified leaves UI untouched
    expect(
      quickLookResultToFile({
        requestId: 'ql_3',
        status: 'cancelled',
        annotated: false,
        reason: 'unmodified',
      }),
    ).toBeNull();
    expect(describeQuickLookError({ reason: 'user' })).toBeNull();
    expect(describeQuickLookError({ reason: 'unmodified' })).toBeNull();
    expect(describeQuickLookError({ reason: 'locked' })).toBeNull();
    expect(describeQuickLookError({ reason: 'too_large' })).toContain('too large');
    expect(describeQuickLookError({ reason: 'fetch_failed' })).toContain('Could not load');
  });

  it('renders Quick Look button on SentFileChips strictly when capabilities.quickLook is true', () => {
    const files = [{ name: 'spec.pdf', path: 'artifacts/uploads/spec.pdf', size: 1024 }];

    // Regular browser (no native bridge): zero Quick Look button
    delete (globalThis as unknown as { window?: unknown }).window;
    const browserHtml = renderToStaticMarkup(
      createElement(
        AttachmentHrefContext.Provider,
        { value: (p: string) => `/api/file/${p}` },
        createElement(SentFileChips, { files }),
      ),
    );
    expect(browserHtml).not.toContain('file-chip-quicklook');
    expect(browserHtml).not.toContain('Quick Look');

    // Native iOS/iPadOS shell with quickLook capability: button rendered
    (globalThis as unknown as { window: unknown }).window = {
      __pocketAgentNative: {
        platform: 'ipados',
        appVersion: '0.1.0',
        capabilities: {
          localNotify: true,
          apns: false,
          multiWindow: true,
          audioSession: true,
          pencilKit: false,
          pdfInk: false,
          liveActivities: false,
          documentScanner: false,
          spotlight: false,
          haptics: true,
          nativeChrome: true,
          quickLook: true,
          commandPalette: false,
          nativeDrop: false,
          offlineNotes: false,
          voiceMode: false,
          spokenCues: false,
          attentionInbox: false,
          liveTextScanner: false,
          pipStatusMonitor: false,
          diffViewer: false,
          terminalControls: false,
        },
        setAudioActive: () => {},
        notify: () => {},
        openWindow: () => {},
        setTerminalFocused: () => {},
        openServerSwitcher: () => {},
      },
    };
    const nativeHtml = renderToStaticMarkup(
      createElement(
        AttachmentHrefContext.Provider,
        { value: (p: string) => `/api/file/${p}` },
        createElement(SentFileChips, { files }),
      ),
    );
    expect(nativeHtml).toContain('file-chip-quicklook');
    expect(nativeHtml).toContain('Open spec.pdf in Quick Look');
  });
});
