import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeOsc52Payload, handleOsc52ClipboardWrite } from './osc52.js';

/** tmux (and every other OSC 52 sender) base64-encodes UTF-8 bytes. */
function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

describe('decodeOsc52Payload', () => {
  it('decodes the base64 payload after the selection letter', () => {
    expect(decodeOsc52Payload(`c;${b64('copied from tmux')}`)).toBe('copied from tmux');
  });

  it('decodes correctly regardless of which selection buffer is named', () => {
    // tmux, vim, and others use different letters ('c', 'p', 's', or several
    // at once like "cp") — a browser has exactly one clipboard, so the
    // letter itself carries no decision here.
    expect(decodeOsc52Payload(`p;${b64('primary selection')}`)).toBe('primary selection');
    expect(decodeOsc52Payload(`cp;${b64('both')}`)).toBe('both');
  });

  it('round-trips non-ASCII text instead of producing mojibake', () => {
    expect(decodeOsc52Payload(`c;${b64('héllo 👋')}`)).toBe('héllo 👋');
  });

  it('refuses a read request ("?") rather than leaking the browser clipboard', () => {
    expect(decodeOsc52Payload('c;?')).toBeNull();
  });

  it('returns null for a payload with no selection separator at all', () => {
    expect(decodeOsc52Payload('')).toBeNull();
    expect(decodeOsc52Payload('nobase64here')).toBeNull();
  });

  it('returns null rather than throwing on malformed base64', () => {
    expect(decodeOsc52Payload('c;not-valid-base64!!!')).toBeNull();
  });
});

describe('handleOsc52ClipboardWrite (PA-350)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('copies text with zero native calls in regular browsers', async () => {
    const copy = vi.fn(async () => true);
    const ok = await handleOsc52ClipboardWrite(`c;${b64('secret clipboard value')}`, copy);
    expect(ok).toBe(true);
    expect(copy).toHaveBeenCalledWith('secret clipboard value');
  });

  it('fires a light haptic and fixed clipboard toast inside native shell without leaking clipboard contents', async () => {
    const haptic = vi.fn();
    const showToast = vi.fn();
    vi.stubGlobal('window', {
      __pocketAgentNative: {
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
          documentScanner: false,
          spotlight: false,
          haptics: true,
          nativeChrome: true,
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
        setAudioActive: () => {},
        notify: () => {},
        openWindow: () => {},
        setTerminalFocused: () => {},
        openServerSwitcher: () => {},
        haptic,
        showToast,
      },
    });

    const secret = 'super-secret-api-key-12345';
    const copy = vi.fn(async () => true);
    const ok = await handleOsc52ClipboardWrite(`c;${b64(secret)}`, copy);

    expect(ok).toBe(true);
    expect(copy).toHaveBeenCalledWith(secret);
    expect(haptic).toHaveBeenCalledWith('light');
    expect(showToast).toHaveBeenCalledWith({
      kind: 'clipboard',
      message: 'Copied from terminal',
    });
    expect(JSON.stringify(showToast.mock.calls)).not.toContain(secret);
  });

  it('suppresses toast and haptic when copy fails or payload is invalid', async () => {
    const haptic = vi.fn();
    const showToast = vi.fn();
    vi.stubGlobal('window', {
      __pocketAgentNative: {
        platform: 'ios',
        appVersion: '0.1.0',
        capabilities: { haptics: true },
        haptic,
        showToast,
      },
    });

    expect(await handleOsc52ClipboardWrite(`c;${b64('hello')}`, async () => false)).toBe(false);
    expect(await handleOsc52ClipboardWrite('c;?', async () => true)).toBe(false);
    expect(haptic).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
  });
});
