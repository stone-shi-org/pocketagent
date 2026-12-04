import type { ExtensionMessage } from './messages.js';

/**
 * Full-tab helper opened once by the Side Panel when microphone permission has
 * not yet been granted to the extension origin. Chrome suppresses `getUserMedia`
 * permission prompts inside Side Panels and Offscreen Documents, immediately
 * rejecting with `NotAllowedError: Permission dismissed`; granting permission
 * once in this extension tab persists for the entire extension origin.
 */

const grantBtn = document.getElementById('grant-btn') as HTMLButtonElement;
const closeBtn = document.getElementById('close-btn') as HTMLButtonElement;
const statusEl = document.getElementById('status') as HTMLDivElement;

function setStatus(text: string, kind: 'idle' | 'ok' | 'err' = 'idle'): void {
  statusEl.textContent = text;
  statusEl.className = kind === 'idle' ? 'status' : `status ${kind}`;
}

async function requestMicPermission(): Promise<void> {
  if (!navigator.mediaDevices?.getUserMedia) {
    setStatus('Microphone capture is unavailable in this browser context.', 'err');
    return;
  }

  grantBtn.disabled = true;
  setStatus('Waiting for Chrome microphone prompt…');

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    for (const track of stream.getTracks()) track.stop();

    // Enable Mic automatically for the active watch session so the user lands
    // back in the side panel with Mic already turned on.
    const enableRes = await chrome.runtime
      .sendMessage<{ ok?: boolean; error?: string }>({
        type: 'SET_MIC_ENABLED',
        enabled: true,
      } satisfies ExtensionMessage)
      .catch(() => null);

    if (enableRes?.ok === false && enableRes.error) {
      setStatus(
        `Microphone access granted, but enabling mic reported: ${enableRes.error}. You can close this tab and toggle Mic in the side panel.`,
        'ok',
      );
      grantBtn.disabled = false;
      return;
    }

    setStatus('Microphone access granted! Enabling Mic and closing this tab…', 'ok');
    window.setTimeout(() => {
      window.close();
    }, 600);
  } catch (err) {
    const raw = err instanceof Error ? err.message : 'Microphone permission was denied.';
    if (/denied|blocked/i.test(raw)) {
      setStatus(
        `Microphone access is blocked (${raw}). Click the site-settings icon in Chrome's address bar for this page, set Microphone to Allow, and click "Allow Microphone" again.`,
        'err',
      );
    } else {
      setStatus(
        `Microphone prompt was not approved (${raw}). Click "Allow Microphone" above and choose Allow in Chrome's prompt.`,
        'err',
      );
    }
    grantBtn.disabled = false;
  }
}

grantBtn.addEventListener('click', () => {
  void requestMicPermission();
});

closeBtn.addEventListener('click', () => {
  window.close();
});

// Trigger the native browser prompt immediately on load so the user only needs
// to click Chrome's Allow button once.
void requestMicPermission();
