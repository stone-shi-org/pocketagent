import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { InkNotebookTextBox } from '@pocketagent/protocol';
import { hostEndpoint } from '../api/host.js';
import { HostProvider } from '../hosts/HostContext.js';
import { InkNotebookPageSurface } from '../components/InkNotebookPageSurface.js';
import {
  ImageGenerateApprovalPreview,
  StickerGenerateApprovalPreview,
  imageGeneratePreviewFromToolInput,
  stickerGeneratePreviewFromToolInput,
} from '../components/NotebookPlacementApprovalPreview.js';
import { StickerTray } from '../components/StickerTray.js';
import { createPdfLinkResolutionCache } from './pdf-links.js';
import { PdfCanvasLruCache } from './pdf-loader.js';

import type * as MarkdownMod from '../agent/markdown.js';

vi.mock('../agent/markdown.js', async () => {
  const actual = await vi.importActual<typeof MarkdownMod>('../agent/markdown.js');
  return {
    ...actual,
    // In Node SSR tests without browser DOMPurify, delegate to `markdownToHtml`.
    renderMarkdown: actual.markdownToHtml,
  };
});

describe('PA-299 Web integration: Markdown text boxes, StickerTray Download/Generate tabs & generate_sticker approval card', () => {
  it('renders notebook text boxes as Markdown with resolved [[wikilinks]] and #tags', () => {
    const tb: InkNotebookTextBox = {
      id: 'tb_1',
      text: 'Meet **Alice** for [[Project Alpha]] #q2-launch',
      xPt: 60,
      yPt: 120,
      widthPt: 220,
      heightPt: 64,
      fontSizePt: 18,
      color: '#1d4ed8',
      source: 'user',
      createdAt: '2026-04-01T10:00:00.000Z',
      updatedAt: '2026-04-01T10:00:00.000Z',
    };

    const html = renderToStaticMarkup(
      <InkNotebookPageSurface
        pageNumber={1}
        widthPt={792}
        heightPt={1024}
        displayWidthPx={792}
        displayHeightPx={1024}
        topPx={0}
        pdfDoc={null}
        pdfCache={new PdfCanvasLruCache()}
        linkCache={createPdfLinkResolutionCache()}
        strokes={[]}
        textBoxes={[tb]}
        tombstones={[]}
        tool="text"
        lastInkTool="pen"
        penColor="#111827"
        penWidthPt={2}
        highlighterColor="#fde047"
        highlighterWidthPt={14}
        noteRenderContext={{
          entries: [
            {
              path: 'Project Alpha.md',
              name: 'Project Alpha.md',
              isDir: false,
              kind: 'text',
              size: 42,
              mtimeMs: 1,
              extractStatus: 'extracted',
              extractError: null,
              extractedChars: 42,
              pages: null,
              totalPages: null,
              truncated: false,
            },
          ],
          sourcePath: 'Planner.ink.md',
          resolveDownloadUrl: (p) => `/api/files/${encodeURIComponent(p)}`,
        }}
        touchDraw={false}
        onPenDetected={vi.fn()}
        onCommitPageMutation={vi.fn()}
        onFollowInternalLink={vi.fn()}
        onRequestExternalLink={vi.fn()}
      />,
    );

    expect(html).toContain('data-textbox-id="tb_1"');
    expect(html).toContain('data-testid="ink-nb-textbox-rendered"');
    expect(html).toContain('<strong>Alice</strong>');
    expect(html).toContain('note-wikilink');
    expect(html).toContain('data-note-path="Project Alpha.md"');
    expect(html).toContain('#q2-launch');
  });

  it('renders StickerTray with Download and Generate tabs', () => {
    const html = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('local', '')}>
        <StickerTray vaultId="v1" mode="notebook" open={true} onClose={vi.fn()} />
      </HostProvider>,
    );

    expect(html).toContain('data-testid="sticker-tray-tab-download"');
    expect(html).toContain('data-testid="sticker-tray-tab-generate"');
    expect(html).toContain('Download');
    expect(html).toContain('Generate');
  });

  it('parses and renders StickerGenerateApprovalPreview with prompt, style, occasions, and cost disclosure', () => {
    const preview = stickerGeneratePreviewFromToolInput('generate_sticker', {
      prompt: 'festive red Lunar New Year lantern',
      style: 'flat-sticker',
      occasions: ['lunar-new-year'],
      _stickerGeneratePreview: {
        kind: 'generate_sticker',
        prompt: 'festive red Lunar New Year lantern',
        style: 'flat-sticker',
        occasions: ['lunar-new-year'],
        removeBackground: true,
        modelLabel: 'GPT Image 1',
        providerLabel: 'Image Studio',
        providerBaseUrl: 'https://api.example.com/v1',
        costDisclosure: 'Incurs per-image API charges on Image Studio.',
      },
    });
    expect(preview).not.toBeNull();
    const html = renderToStaticMarkup(<StickerGenerateApprovalPreview preview={preview!} />);
    expect(html).toContain('data-testid="sticker-generate-approval-preview"');
    expect(html).toContain('festive red Lunar New Year lantern');
    expect(html).toContain('GPT Image 1');
    expect(html).toContain('lunar-new-year');
    expect(html).toContain('Incurs per-image API charges');
  });

  it('parses and renders ImageGenerateApprovalPreview with prompt, aspect ratio, artifact filename, and cost disclosure', () => {
    const preview = imageGeneratePreviewFromToolInput('generate_image', {
      prompt: 'Clean iPad UI mockup of a minimalist dashboard',
      aspectRatio: '16:9',
      filename: 'dashboard-mockup',
      _imageGeneratePreview: {
        kind: 'generate_image',
        prompt: 'Clean iPad UI mockup of a minimalist dashboard',
        aspectRatio: '16:9',
        filename: 'dashboard-mockup',
        modelLabel: 'Gemini 2.5 Flash Image',
        providerLabel: 'Google AI Studio',
        providerBaseUrl: 'https://generativelanguage.googleapis.com',
        costDisclosure: 'Generates a 16:9 image into workspace artifacts/.',
      },
    });
    expect(preview).not.toBeNull();
    const html = renderToStaticMarkup(<ImageGenerateApprovalPreview preview={preview!} />);
    expect(html).toContain('data-testid="image-generate-approval-preview"');
    expect(html).toContain('AI Image (16:9)');
    expect(html).toContain('Gemini 2.5 Flash Image');
    expect(html).toContain('artifacts/dashboard-mockup');
    expect(html).toContain('Generates a 16:9 image into workspace artifacts/.');
  });
});
