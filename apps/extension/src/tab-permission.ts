/**
 * Per-origin runtime host permission helpers for Page Watch.
 *
 * Chrome's `activeTab` grant only covers the single tab where the toolbar
 * action icon was clicked and is revoked on tab switches or navigation.
 * Requesting the active tab's exact origin via `optional_host_permissions`
 * (matching http/https origins) inside the side panel button click gesture
 * allows `chrome.scripting.executeScript` to watch any regular web page,
 * survive reloads/navigations on that origin, and support multi-tab watches
 * without requesting blanket `<all_urls>` host permissions upfront.
 */

export type TabUrlClassification =
  | { kind: 'origin'; origin: string; originPattern: string }
  | { kind: 'file' }
  | { kind: 'unknown' }
  | { kind: 'restricted'; error: string };

export function classifyWatchableTabUrl(rawUrl: string | undefined | null): TabUrlClassification {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return { kind: 'unknown' };

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { kind: 'restricted', error: `Cannot watch this page (${trimmed}).` };
  }

  if (parsed.protocol === 'file:') {
    return { kind: 'file' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      kind: 'restricted',
      error: `Chrome blocks extensions from watching ${parsed.protocol}// pages. Switch to a regular http:// or https:// web page first.`,
    };
  }

  if (
    parsed.hostname === 'chromewebstore.google.com' ||
    (parsed.hostname === 'chrome.google.com' && parsed.pathname.startsWith('/webstore'))
  ) {
    return {
      kind: 'restricted',
      error: 'Chrome blocks extensions from accessing the Chrome Web Store. Switch to another web page.',
    };
  }

  return {
    kind: 'origin',
    origin: parsed.origin,
    originPattern: `${parsed.origin}/*`,
  };
}

export interface TabPermissionChromeLike {
  tabs?: {
    query(queryInfo: { active?: boolean; currentWindow?: boolean }): Promise<
      Array<{ id?: number; url?: string; title?: string }>
    >;
  };
  permissions?: {
    contains(permissions: { origins?: string[] }): Promise<boolean>;
    request(permissions: { origins?: string[] }): Promise<boolean>;
  };
}

export async function ensureOriginHostPermission(
  originPattern: string,
  chromeApi: TabPermissionChromeLike,
): Promise<{ granted: boolean; error?: string }> {
  try {
    const already = await chromeApi.permissions?.contains?.({ origins: [originPattern] });
    if (already) return { granted: true };
    const granted = await chromeApi.permissions?.request?.({ origins: [originPattern] });
    return { granted: granted === true };
  } catch (err) {
    return {
      granted: false,
      error: err instanceof Error ? err.message : 'Could not request Chrome host permission.',
    };
  }
}

/**
 * Checks the active browser tab and, when it is a regular http(s) origin not
 * yet granted to the extension, requests per-origin site access inside the
 * triggering user click gesture.
 */
export async function ensureActiveTabWatchPermission(
  chromeApi: TabPermissionChromeLike,
): Promise<{ ok: true; tabId?: number } | { ok: false; error: string }> {
  const active = await chromeApi.tabs
    ?.query({ active: true, currentWindow: true })
    .catch(() => [] as Array<{ id?: number; url?: string }>);
  const tab = active?.[0];
  if (!tab?.id) {
    return { ok: false, error: 'No active tab to watch.' };
  }

  const classified = classifyWatchableTabUrl(tab.url);
  if (classified.kind === 'restricted') {
    return { ok: false, error: classified.error };
  }
  if (classified.kind === 'origin') {
    const res = await ensureOriginHostPermission(classified.originPattern, chromeApi);
    if (!res.granted) {
      return {
        ok: false,
        error: res.error
          ? `Could not obtain site access for ${classified.origin}: ${res.error}`
          : `Site access for ${classified.origin} was not granted. Approve Chrome's permission prompt to watch this page.`,
      };
    }
  }

  return { ok: true, tabId: tab.id };
}

/** Enhances Chrome's raw scripting permission error with actionable guidance. */
export function formatContentScriptInjectError(err: unknown, tabUrl?: string | null): string {
  const raw = err instanceof Error ? err.message : 'Failed to inject content script.';
  if (/Cannot access contents of (?:the page|url)|Extension manifest must request permission/i.test(raw)) {
    if (tabUrl?.startsWith('file:')) {
      return "Chrome blocked access to this local file. Enable 'Allow access to file URLs' for PocketAgent Page Watch in chrome://extensions, then try again.";
    }
    return `${raw} Reload the extension in chrome://extensions and approve the site permission prompt when clicking Watch Tab (or switch away from a restricted browser page).`;
  }
  return raw;
}

/**
 * Enhances Chrome's `tabCapture.getMediaStreamId` `activeTab` error with the
 * exact user action needed to grant tab-audio capture on the active tab.
 */
export function formatTabAudioCaptureError(err: unknown, tabUrl?: string | null): string {
  const raw = err instanceof Error ? err.message : 'Failed to start tab audio capture.';
  if (/Extension has not been invoked for the current page|activeTab/i.test(raw)) {
    const classified = classifyWatchableTabUrl(tabUrl);
    if (classified.kind === 'restricted') {
      return classified.error;
    }
    return 'Chrome requires invoking the extension on this tab before capturing its audio. Right-click anywhere on the page and choose "PocketAgent: Capture Tab Audio" (or close & reopen the PocketAgent toolbar icon while on this tab).';
  }
  return raw;
}
