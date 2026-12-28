import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  InkNotebookStroke,
  type NoteVaultInfo,
} from '@pocketagent/protocol';
import { hostEndpoint } from '../api/host.js';
import { HostProvider } from '../hosts/HostContext.js';
import InkNotebookView from '../components/InkNotebookView.js';
import { NotesQuickCaptureSheet } from '../components/NotesQuickCaptureSheet.js';
import type { NativeInkVectorPayload, PocketAgentNativeBridge } from '../native-bridge.js';
import { parseFrontmatter } from './frontmatter.js';
import {
  convertNativeInkStrokesToPageStrokes,
  decodeNativeInkBase64,
  formatByteSize,
  formatNativeInkFilename,
  isValidPngBytes,
  nativeInkPngDataUrl,
  nativeInkResultToPngFile,
} from './native-ink.js';

// Minimal valid 1x1 transparent PNG (67 bytes).
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function makeWindow(pencilKit: boolean | 'none') {
  const storage = new Map<string, string>();
  const bridge: PocketAgentNativeBridge | undefined =
    pencilKit === 'none'
      ? undefined
      : {
          platform: pencilKit ? 'ipados' : 'ios',
          appVersion: '0.1.0',
          capabilities: {
            localNotify: true,
            apns: false,
            multiWindow: pencilKit,
            audioSession: true,
            pencilKit,
            pdfInk: false,
            liveActivities: false,
            documentScanner: false,
            spotlight: false,
            haptics: false,
            nativeChrome: false,
            quickLook: false,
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
          setAudioActive: vi.fn(),
          notify: vi.fn(),
          openWindow: vi.fn(),
          setTerminalFocused: vi.fn(),
          openServerSwitcher: vi.fn(),
          openNativeInkSheet: vi.fn(),
        };
  return {
    __pocketAgentNative: bridge,
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    },
    matchMedia: () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
  };
}

describe('PA-336 native-ink helpers & opt-in UI gating', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('decodes and validates PNG payloads directly without fetch()', () => {
    const bytes = decodeNativeInkBase64(TINY_PNG_BASE64);
    expect(bytes).not.toBeNull();
    expect(isValidPngBytes(bytes!)).toBe(true);

    expect(nativeInkPngDataUrl(TINY_PNG_BASE64)).toBe(`data:image/png;base64,${TINY_PNG_BASE64}`);
    expect(nativeInkPngDataUrl('not!base64*')).toBeNull();

    const file = nativeInkResultToPngFile({
      pngBase64: TINY_PNG_BASE64,
      createdAt: '2026-12-24T08:15:30.000Z',
    });
    expect(file).not.toBeNull();
    expect(file!.type).toBe('image/png');
    expect(file!.name).toBe('native-ink-20261224-081530.png');
    expect(file!.size).toBe(bytes!.byteLength);

    // Non-PNG or truncated payloads are rejected.
    expect(
      nativeInkResultToPngFile({
        pngBase64: btoa('hello world not a png image payload at all!'),
        createdAt: '2026-12-24T08:15:30.000Z',
      }),
    ).toBeNull();
    expect(nativeInkResultToPngFile({ pngBase64: 'iVBORw==', createdAt: '' })).toBeNull();

    expect(formatNativeInkFilename('Quick Sketch!', '2026-12-24T01:02:03Z')).toBe(
      'Quick-Sketch-20261224-010203.png',
    );
    expect(formatByteSize(512)).toBe('512 B');
    expect(formatByteSize(2048)).toBe('2.0 KB');
  });

  it('converts PencilKit vector strokes into schema-valid InkNotebookStrokes preserving aspect ratio', () => {
    const vector: NativeInkVectorPayload = {
      version: 1,
      coordinateSpace: 'normalized-0-1',
      canvasWidthPt: 1180,
      canvasHeightPt: 820,
      boundsPt: { x: 100, y: 100, width: 1000, height: 500 },
      truncated: false,
      strokes: [
        {
          index: 0,
          inkType: 'pen',
          mappedTool: 'pen',
          color: '#0A66FF',
          opacity: 1,
          baseWidthPt: 4,
          createdAt: '2026-12-24T08:00:00.000Z',
          points: [
            {
              x: 0.08,
              y: 0.12,
              xPt: 100,
              yPt: 100,
              pressure: 0.7,
              tiltX: -12,
              tiltY: 18,
              altitudeRad: 1.1,
              azimuthRad: 0.5,
              widthPt: 4,
              opacity: 1,
              tOffsetMs: 0,
            },
            {
              x: 0.93,
              y: 0.73,
              xPt: 1100,
              yPt: 600,
              pressure: 4.0,
              tiltX: 120,
              tiltY: -120,
              altitudeRad: 0.1,
              azimuthRad: 0.5,
              widthPt: 4,
              opacity: 1,
              tOffsetMs: 42.5,
            },
          ],
        },
        {
          index: 1,
          inkType: 'marker',
          mappedTool: 'highlighter',
          color: 'not-a-hex',
          opacity: 0.35,
          baseWidthPt: 20,
          createdAt: 'invalid-date',
          points: [
            {
              x: 0.5,
              y: 0.5,
              xPt: 600,
              yPt: 350,
              pressure: 1,
              tiltX: 0,
              tiltY: 0,
              altitudeRad: 1.57,
              azimuthRad: 0,
              widthPt: 20,
              opacity: 0.35,
              tOffsetMs: 0,
            },
          ],
        },
      ],
    };

    let seq = 0;
    const strokes = convertNativeInkStrokesToPageStrokes(vector, 612, 792, {
      marginRatio: 0.1,
      idFactory: () => `id${++seq}`,
      nowIso: '2026-12-24T09:00:00.000Z',
    });

    expect(strokes).toHaveLength(2);
    for (const s of strokes) {
      const parsed = InkNotebookStroke.safeParse(s);
      expect(parsed.success, JSON.stringify(parsed)).toBe(true);
    }

    const pen = strokes[0]!;
    expect(pen.id).toBe('pk_id1');
    expect(pen.tool).toBe('pen');
    expect(pen.color).toBe('#0a66ff');
    // 1000x500 fitted inside 612*0.8 = 489.6 width -> uniform scale 0.4896 (height 244.8).
    const dx = pen.points[1]![0] - pen.points[0]![0];
    const dy = pen.points[1]![1] - pen.points[0]![1];
    expect(dx / dy).toBeCloseTo(2.0, 2);
    expect(pen.points[1]![2]).toBe(2);
    expect(pen.points[1]![3]).toBe(90);
    expect(pen.points[1]![4]).toBe(-90);

    const hl = strokes[1]!;
    expect(hl.tool).toBe('highlighter');
    expect(hl.color).toBe('#0b0b0d');
    expect(hl.createdAt).toBe('2026-12-24T09:00:00.000Z');
  });

  it('does not upscale small strokes past 1:1 natural size', () => {
    const vector: NativeInkVectorPayload = {
      version: 1,
      coordinateSpace: 'normalized-0-1',
      canvasWidthPt: 820,
      canvasHeightPt: 1080,
      boundsPt: { x: 20, y: 20, width: 40, height: 20 },
      truncated: false,
      strokes: [
        {
          index: 0,
          inkType: 'pen',
          mappedTool: 'pen',
          color: '#000000',
          opacity: 1,
          baseWidthPt: 3,
          createdAt: '2026-12-24T08:00:00.000Z',
          points: [
            { x: 0, y: 0, xPt: 20, yPt: 20, pressure: 0.5, tiltX: 0, tiltY: 0, altitudeRad: 1.5, azimuthRad: 0, widthPt: 3, opacity: 1, tOffsetMs: 0 },
            { x: 0, y: 0, xPt: 60, yPt: 40, pressure: 0.5, tiltX: 0, tiltY: 0, altitudeRad: 1.5, azimuthRad: 0, widthPt: 3, opacity: 1, tOffsetMs: 10 },
          ],
        },
      ],
    };
    const [stroke] = convertNativeInkStrokesToPageStrokes(vector, 612, 792, { idFactory: () => 's1' });
    expect(stroke!.points[1]![0] - stroke!.points[0]![0]).toBeCloseTo(40, 2);
    expect(stroke!.points[1]![1] - stroke!.points[0]![1]).toBeCloseTo(20, 2);
  });

  it('renders Native Ink triggers in InkNotebookView and NotesQuickCaptureSheet only when pencilKit is true', () => {
    const notebookContent = [
      '---',
      'pa-ink-notebook: "1.0"',
      'pa-ink-notebook-min: "1.0"',
      'background:',
      '  kind: pdf',
      '  file: "planner.pdf"',
      '  pageCount: 2',
      '  defaultSize: [612, 792]',
      '---',
    ].join('\n');
    const vaults: NoteVaultInfo[] = [
      {
        id: 'v1',
        name: 'Notes',
        path: '/vault',
        workspaceLabel: 'vault',
        createdAt: 1_700_000_000_000,
        kind: 'notes',
        indexEnabled: false,
        indexMode: 'keyword',
        autoApproveEdits: false,
        inboxDir: 'inbox',
        versionStoreAvailable: true,
        defaultWorktreeMode: 'none',
        isGitRepo: false,
        gitBranch: null,
        gitStatus: null,
        obsidianConfig: {
          attachmentFolderPath: 'Assets',
          newFileLocation: 'root',
          newFileFolderPath: '',
          linkStyle: 'wikilink',
          dailyNotes: { folder: 'Daily', format: 'YYYY-MM-DD', template: '' },
        },
      },
    ];

    for (const mode of ['none', false, true] as const) {
      vi.stubGlobal('window', makeWindow(mode));
      const nbHtml = renderToStaticMarkup(
        <HostProvider endpoint={hostEndpoint('local', '')}>
          <InkNotebookView
            vaultId="v1"
            path="Daily.ink.md"
            content={notebookContent}
            version="v1"
            frontmatter={parseFrontmatter(notebookContent)}
            entries={[]}
            vaultConfig={null}
          />
        </HostProvider>,
      );
      const qcHtml = renderToStaticMarkup(
        <HostProvider endpoint={hostEndpoint('local', '')}>
          <NotesQuickCaptureSheet
            vaults={vaults}
            onClose={vi.fn()}
            onCaptured={vi.fn()}
            onApiError={vi.fn()}
          />
        </HostProvider>,
      );

      if (mode === true) {
        expect(nbHtml).toContain('data-testid="ink-nb-fab-extra-pencilkit"');
        expect(qcHtml).toContain('data-testid="notes-capture-native-ink"');
      } else {
        expect(nbHtml).not.toContain('data-testid="ink-nb-fab-extra-pencilkit"');
        expect(qcHtml).not.toContain('data-testid="notes-capture-native-ink"');
      }
    }

    // Android tablet host advertises Jetpack Ink copy while reusing the same bridge capability flag (PA-370)
    const androidWin = makeWindow(true);
    androidWin.__pocketAgentNative = {
      ...androidWin.__pocketAgentNative!,
      platform: 'android-tablet',
    };
    vi.stubGlobal('window', androidWin);
    const androidQcHtml = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('local', '')}>
        <NotesQuickCaptureSheet
          vaults={vaults}
          onClose={vi.fn()}
          onCaptured={vi.fn()}
          onApiError={vi.fn()}
        />
      </HostProvider>,
    );
    expect(androidQcHtml).toContain('data-testid="notes-capture-native-ink"');
    expect(androidQcHtml).toContain('Sketch with native Jetpack Ink');
  });
});
