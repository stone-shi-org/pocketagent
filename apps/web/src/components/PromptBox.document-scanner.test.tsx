import type * as ReactModule from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PocketAgentNativeBridge } from '../native-bridge.js';

interface EffectEntry {
  deps: readonly unknown[] | undefined;
  pending: (() => void | (() => void)) | null;
  cleanup: (() => void) | null;
}

interface MemoEntry {
  deps: readonly unknown[] | undefined;
  value: unknown;
}

const { hookState, mockApi, readImageFileMock } = vi.hoisted(() => ({
  hookState: {
    states: [] as unknown[],
    refs: [] as Array<{ current: unknown }>,
    memos: [] as MemoEntry[],
    effects: [] as EffectEntry[],
    cursor: { state: 0, ref: 0, memo: 0, effect: 0 },
  },
  mockApi: {
    getPromptHistory: vi.fn().mockResolvedValue({ entries: [] }),
    recordPromptHistory: vi.fn().mockResolvedValue({ entry: null }),
    deletePromptHistoryEntry: vi.fn().mockResolvedValue({ ok: true }),
    getPlannerSettings: vi.fn().mockResolvedValue({
      autocompleteModelId: null,
      autocompleteContextLevel: 'basic',
      autocompleteLogText: false,
    }),
    completePrompt: vi.fn().mockResolvedValue({ completion: '', contextLevel: 'basic' }),
    postAutocompleteMetrics: vi.fn().mockResolvedValue({ ok: true }),
  },
  readImageFileMock: vi.fn(),
}));

function resetHooks(): void {
  for (const eff of hookState.effects) {
    eff.cleanup?.();
  }
  hookState.states = [];
  hookState.refs = [];
  hookState.memos = [];
  hookState.effects = [];
  hookState.cursor = { state: 0, ref: 0, memo: 0, effect: 0 };
}

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (prev === undefined || next === undefined) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function flushEffects(): void {
  for (const eff of hookState.effects) {
    if (eff.pending) {
      const fn = eff.pending;
      eff.pending = null;
      eff.cleanup?.();
      eff.cleanup = null;
      const ret = fn();
      if (typeof ret === 'function') eff.cleanup = ret;
    }
  }
}

async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const idx = hookState.cursor.state++;
      if (idx >= hookState.states.length) {
        hookState.states.push(typeof initial === 'function' ? (initial as () => T)() : initial);
      }
      const setState = (next: T | ((prev: T) => T)) => {
        hookState.states[idx] =
          typeof next === 'function'
            ? (next as (prev: T) => T)(hookState.states[idx] as T)
            : next;
      };
      return [hookState.states[idx], setState] as const;
    },
    useRef: <T,>(initial: T) => {
      const idx = hookState.cursor.ref++;
      if (idx >= hookState.refs.length) {
        hookState.refs.push({ current: initial });
      }
      return hookState.refs[idx] as { current: T };
    },
    useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => {
      const idx = hookState.cursor.memo++;
      const existing = hookState.memos[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        const value = factory();
        hookState.memos[idx] = { deps, value };
        return value;
      }
      return existing.value as T;
    },
    useCallback: <T,>(fn: T, deps?: readonly unknown[]) => {
      const idx = hookState.cursor.memo++;
      const existing = hookState.memos[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        hookState.memos[idx] = { deps, value: fn };
        return fn;
      }
      return existing.value as T;
    },
    useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
      const idx = hookState.cursor.effect++;
      const existing = hookState.effects[idx];
      if (!existing) {
        hookState.effects.push({ deps, pending: fn, cleanup: null });
      } else if (depsChanged(existing.deps, deps)) {
        existing.deps = deps;
        existing.pending = fn;
      }
    },
    useSyncExternalStore: <T,>(
      _subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
    ) => getSnapshot(),
  };
});

vi.mock('../hosts/HostContext.js', () => ({
  useHostApi: () => mockApi,
  useHostEndpoint: () => ({ id: 'local', basePath: '' }),
}));

vi.mock('../audio/devices.js', () => ({
  useAudioInputDevices: () => ({
    devices: [],
    selectedDeviceId: '',
    selectDevice: () => {},
    refresh: async () => {},
  }),
}));

vi.mock('../hooks/useMediaQuery.js', () => ({
  useMediaQuery: () => false,
}));

vi.mock('../agent/image-attachment.js', () => ({
  readImageFile: readImageFileMock,
}));

import { AttachButton } from './AttachButton.js';
import { PromptBox } from './PromptBox.js';

interface ElementLike {
  type: unknown;
  props: Record<string, unknown>;
}

function isElement(node: unknown): node is ElementLike {
  return Boolean(node && typeof node === 'object' && 'type' in node && 'props' in node);
}

function collectElements(node: unknown, out: ElementLike[] = []): ElementLike[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  if (!isElement(node)) return out;
  out.push(node);
  if (node.props && 'children' in node.props) {
    collectElements(node.props.children, out);
  }
  return out;
}

const TINY_PDF_BASE64 = btoa('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF');
const TINY_JPEG_BASE64 = btoa(
  String.fromCharCode(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9),
);

function installNativeBridge(
  documentScanner: boolean,
  openDocumentScanner = vi.fn(),
): ReturnType<typeof vi.fn> {
  const bridge: PocketAgentNativeBridge = {
    platform: 'ios',
    appVersion: '0.1.0',
    capabilities: {
      localNotify: true,
      apns: false,
      multiWindow: false,
      audioSession: true,
      pencilKit: false,
      pdfInk: false,
      liveActivities: false,
      documentScanner,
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
    openDocumentScanner,
  };
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      __pocketAgentNative: bridge,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
    },
  });
  return openDocumentScanner;
}

describe('PA-349 PromptBox & AttachButton VisionKit Scan Document integration', () => {
  beforeEach(() => {
    resetHooks();
    vi.clearAllMocks();
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    });
    delete (globalThis as Record<string, unknown>).window;
  });

  afterEach(() => {
    resetHooks();
    delete (globalThis as Record<string, unknown>).window;
    delete (globalThis as Record<string, unknown>).document;
  });

  function renderPromptBox(props: Partial<Parameters<typeof PromptBox>[0]> = {}): ElementLike {
    hookState.cursor = { state: 0, ref: 0, memo: 0, effect: 0 };
    const tree = PromptBox({
      sessionId: 'sess-pa349',
      onSend: vi.fn(() => true),
      disabled: false,
      supportsImageAttachment: true,
      ...props,
    });
    flushEffects();
    return tree as unknown as ElementLike;
  }

  function renderAttachButton(props: Parameters<typeof AttachButton>[0]): ElementLike {
    hookState.cursor = { state: 0, ref: 0, memo: 0, effect: 0 };
    const tree = AttachButton(props);
    flushEffects();
    return tree as unknown as ElementLike;
  }

  it('hides Scan Document in AttachButton when capabilities.documentScanner is absent or false', () => {
    // 1. Regular browser (no window.__pocketAgentNative)
    const browserTree = renderPromptBox({ onUploadFile: vi.fn() });
    const browserAttach = collectElements(browserTree).find((el) => el.type === AttachButton);
    expect(browserAttach).toBeDefined();
    expect(browserAttach!.props.onScanDocument).toBeUndefined();

    // Open AttachButton without onScanDocument -> no Scan Document menu item.
    resetHooks();
    let btnTree = renderAttachButton({ onFiles: vi.fn(), anyFile: true });
    const trigger = collectElements(btnTree).find(
      (el) => el.type === 'button' && el.props.className === 'attach-btn',
    );
    (trigger!.props.onClick as () => void)();
    btnTree = renderAttachButton({ onFiles: vi.fn(), anyFile: true });
    expect(
      collectElements(btnTree).find((el) => el.props['data-testid'] === 'attach-menu-scan-document'),
    ).toBeUndefined();

    // 2. Native bridge with documentScanner: false
    installNativeBridge(false);
    resetHooks();
    const disabledTree = renderPromptBox({ onUploadFile: vi.fn() });
    const disabledAttach = collectElements(disabledTree).find((el) => el.type === AttachButton);
    expect(disabledAttach!.props.onScanDocument).toBeUndefined();
  });

  it('renders Scan Document in AttachButton menu when capabilities.documentScanner === true and attaches PDF/JPEG cleanly', async () => {
    const openDocumentScanner = installNativeBridge(true);
    const onUploadFile = vi.fn().mockResolvedValue({
      attachmentId: 'att-scan-1',
      name: 'scan-20261225-030405.pdf',
      mediaType: 'application/pdf',
      size: 33,
    });

    // 1. PromptBox passes onScanDocument to AttachButton when documentScanner === true.
    let tree = renderPromptBox({ onUploadFile, supportsImageAttachment: true });
    const attachEl = collectElements(tree).find((el) => el.type === AttachButton);
    expect(typeof attachEl?.props.onScanDocument).toBe('function');
    const onScanFromPromptBox = attachEl!.props.onScanDocument as () => void;

    // 2. Verify AttachButton renders the Scan Document menuitem when opened and calls onScanDocument.
    const savedState = {
      states: hookState.states,
      refs: hookState.refs,
      memos: hookState.memos,
      effects: hookState.effects,
    };
    hookState.states = [];
    hookState.refs = [];
    hookState.memos = [];
    hookState.effects = [];

    const menuSpy = vi.fn();
    let btnTree = renderAttachButton({
      onFiles: vi.fn(),
      anyFile: true,
      onScanDocument: menuSpy,
    });
    const trigger = collectElements(btnTree).find(
      (el) => el.type === 'button' && el.props.className === 'attach-btn',
    );
    (trigger!.props.onClick as () => void)();
    btnTree = renderAttachButton({
      onFiles: vi.fn(),
      anyFile: true,
      onScanDocument: menuSpy,
    });
    const scanItem = collectElements(btnTree).find(
      (el) => el.props['data-testid'] === 'attach-menu-scan-document',
    );
    expect(scanItem).toBeDefined();
    expect(scanItem!.props.role).toBe('menuitem');
    (scanItem!.props.onMouseDown as (e: { preventDefault: () => void }) => void)({
      preventDefault: vi.fn(),
    });
    expect(menuSpy).toHaveBeenCalledTimes(1);

    // Restore PromptBox hook state and run actual PDF, JPEG, and Cancel flows.
    hookState.states = savedState.states;
    hookState.refs = savedState.refs;
    hookState.memos = savedState.memos;
    hookState.effects = savedState.effects;

    // 3a. PDF scan uploads cleanly via onUploadFile.
    openDocumentScanner.mockResolvedValueOnce({
      requestId: 'scan_pb_pdf',
      status: 'done',
      outputFormat: 'pdf',
      mimeType: 'application/pdf',
      pdfBase64: TINY_PDF_BASE64,
      byteLength: 33,
      pageCount: 2,
      createdAt: '2026-12-25T03:04:05.000Z',
    });
    onScanFromPromptBox();
    await flushMicrotasks();
    tree = renderPromptBox({ onUploadFile, supportsImageAttachment: true });
    expect(openDocumentScanner).toHaveBeenCalledWith({ outputFormat: 'pdf' });
    expect(onUploadFile).toHaveBeenCalledTimes(1);
    const pdfFile = onUploadFile.mock.calls[0]![0] as File;
    expect(pdfFile.type).toBe('application/pdf');
    expect(pdfFile.name).toBe('scan-20261225-030405.pdf');

    // 3b. JPEG scan attaches first page inline via readImageFile and second page via onUploadFile.
    readImageFileMock.mockResolvedValueOnce({
      mediaType: 'image/jpeg',
      data: TINY_JPEG_BASE64,
    });
    onUploadFile.mockResolvedValueOnce({
      attachmentId: 'att-scan-p2',
      name: 'scan-20261225-030500-p2.jpg',
      mediaType: 'image/jpeg',
      size: 12,
    });
    openDocumentScanner.mockResolvedValueOnce({
      requestId: 'scan_pb_jpg',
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
        {
          index: 1,
          mimeType: 'image/jpeg',
          jpegBase64: TINY_JPEG_BASE64,
          widthPx: 800,
          heightPx: 600,
          byteLength: 12,
        },
      ],
      byteLength: 24,
      pageCount: 2,
      createdAt: '2026-12-25T03:05:00.000Z',
    });
    const attachAfterPdf = collectElements(tree).find((el) => el.type === AttachButton);
    (attachAfterPdf!.props.onScanDocument as () => void)();
    await flushMicrotasks();
    tree = renderPromptBox({ onUploadFile, supportsImageAttachment: true });
    expect(readImageFileMock).toHaveBeenCalledTimes(1);
    expect((readImageFileMock.mock.calls[0]![0] as File).type).toBe('image/jpeg');
    expect(onUploadFile).toHaveBeenCalledTimes(2);
    expect((onUploadFile.mock.calls[1]![0] as File).name).toBe('scan-20261225-030500-p2.jpg');

    // 3c. User Cancel leaves attachments and errors untouched.
    openDocumentScanner.mockResolvedValueOnce({
      requestId: 'scan_pb_cancel',
      status: 'cancelled',
      reason: 'user',
    });
    const attachAfterJpg = collectElements(tree).find((el) => el.type === AttachButton);
    (attachAfterJpg!.props.onScanDocument as () => void)();
    await flushMicrotasks();
    tree = renderPromptBox({ onUploadFile, supportsImageAttachment: true });
    expect(onUploadFile).toHaveBeenCalledTimes(2);
    expect(
      collectElements(tree).find((el) => el.props.className === 'attach-error'),
    ).toBeUndefined();
  });

  it('requests single-page JPEG when PromptBox supports inline images without file uploads', async () => {
    const openDocumentScanner = installNativeBridge(true);
    readImageFileMock.mockResolvedValueOnce({
      mediaType: 'image/jpeg',
      data: TINY_JPEG_BASE64,
    });
    openDocumentScanner.mockResolvedValueOnce({
      requestId: 'scan_img_only',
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
      createdAt: '2026-12-25T04:00:00.000Z',
    });

    const tree = renderPromptBox({ supportsImageAttachment: true, onUploadFile: undefined });
    const attachEl = collectElements(tree).find((el) => el.type === AttachButton);
    expect(typeof attachEl?.props.onScanDocument).toBe('function');
    (attachEl!.props.onScanDocument as () => void)();
    await flushMicrotasks();

    expect(openDocumentScanner).toHaveBeenCalledWith({ outputFormat: 'jpeg', maxPages: 1 });
    expect(readImageFileMock).toHaveBeenCalledTimes(1);
    expect((readImageFileMock.mock.calls[0]![0] as File).type).toBe('image/jpeg');
  });
});
