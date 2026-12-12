import crypto from 'node:crypto';
import { isViewerNavigableUrl } from '@pocketagent/protocol';
import type { CdpEvent } from './cdp.js';
import {
  DEFAULT_AGENT_CONTROL_COOLDOWN_MS,
  type BrowserInstance,
  type BrowserService,
} from './service.js';

/**
 * PA-277: first-class browser toolset over the shared PA-178 Chromium.
 *
 * Speaks raw CDP over the existing `CdpConnection` (no `playwright-core`
 * dependency, matching PA-178's launch/version contract) using short-lived
 * flattened per-target sessions so a live viewer's viewport override is never
 * disturbed.
 *
 * Privacy & safety invariants enforced here:
 * - Only `http(s)` URLs may be navigated to (`isViewerNavigableUrl`).
 * - Element refs (`e1`, `e2`, …) are assigned per snapshot, stored in memory
 *   on both server and page (via `Symbol.for`), and invalidated immediately on
 *   navigation so stale clicks/types fail with a clear error.
 * - Password inputs (`input[type=password]` or `autocomplete="*-password"`) are
 *   redacted in snapshots and refused for typing — agents must hand logins off
 *   to a human via `request_browser_help`.
 * - Every output is bounded: tree depth, element count, page text, typed text,
 *   URL length, and screenshot dimensions/bytes.
 * - Nothing here logs typed text, page text, URLs or screenshot bytes.
 * - Every action brackets itself with `BrowserService.beginAgentControl` so the
 *   live viewer shows "the agent is controlling this browser" while a tool acts.
 */

export const BROWSER_DEFAULT_MAX_TREE_DEPTH = 8;
export const BROWSER_MAX_TREE_DEPTH = 12;
export const BROWSER_MAX_SNAPSHOT_ELEMENTS = 200;
export const BROWSER_DEFAULT_MAX_TEXT_CHARS = 12_000;
export const BROWSER_MAX_TEXT_CHARS = 24_000;
export const BROWSER_MAX_TREE_CHARS = 16_000;
export const BROWSER_MAX_TYPE_CHARS = 4_000;
export const BROWSER_URL_MAX_CHARS = 8_192;
export const BROWSER_MAX_SCREENSHOT_WIDTH = 1280;
export const BROWSER_MAX_SCREENSHOT_HEIGHT = 1280;
export const BROWSER_MAX_SCREENSHOT_BYTES = 512 * 1024;

const DEFAULT_NAVIGATE_TIMEOUT_MS = 15_000;
const DEFAULT_SETTLE_MS = 250;
const REF_PATTERN = /^e[1-9]\d{0,4}$/;

export type BrowserToolErrorCode =
  | 'invalid_url'
  | 'invalid_input'
  | 'no_snapshot'
  | 'stale_refs'
  | 'unknown_ref'
  | 'password_field'
  | 'not_editable'
  | 'not_visible'
  | 'tab_not_found'
  | 'size_limit'
  | 'navigation_failed';

export class BrowserToolError extends Error {
  constructor(
    message: string,
    readonly code: BrowserToolErrorCode,
  ) {
    super(message);
  }
}

export interface SnapshotRefEntry {
  ref: string;
  role: string;
  name: string;
  tag: string;
  inputType?: string;
  isPassword: boolean;
}

interface TabSnapshot {
  snapshotId: string;
  targetId: string;
  url: string;
  invalidated: boolean;
  refs: Map<string, SnapshotRefEntry>;
}

interface ScopeState {
  activeTabId: string | null;
  snapshots: Map<string, TabSnapshot>;
  subscribedInstance: BrowserInstance | null;
  unsubscribe: (() => void) | null;
}

export interface BrowserTabEntry {
  id: string;
  url: string;
  title: string;
  active: boolean;
}

export interface BrowserListTabsResult {
  activeTabId: string;
  tabs: BrowserTabEntry[];
}

export interface BrowserSwitchTabResult {
  activeTabId: string;
  url: string;
  title: string;
}

export interface BrowserNavigateResult {
  tabId: string;
  url: string;
  title: string;
}

export interface BrowserSnapshotResult {
  tabId: string;
  url: string;
  title: string;
  tree: string;
  text: string;
  elementCount: number;
  truncated: boolean;
  refs: SnapshotRefEntry[];
}

export interface BrowserClickResult {
  tabId: string;
  clicked: string;
  role: string;
  name: string;
  url: string;
  navigated: boolean;
}

export interface BrowserTypeResult {
  tabId: string;
  typed: string;
  length: number;
  submitted: boolean;
  url: string;
  navigated: boolean;
}

export interface BrowserScreenshotResult {
  tabId: string;
  url: string;
  title: string;
  mediaType: 'image/jpeg';
  data: string;
  width: number;
  height: number;
  bytes: number;
}

export interface BrowserControllerOptions {
  /** Cooldown before clearing the viewer's "agent is controlling" indicator. */
  controlCooldownMs?: number;
  /** Maximum wait for `Page.loadEventFired` after `Page.navigate`. */
  navigateTimeoutMs?: number;
  /** Short pause after click/submit to catch immediate navigations. */
  settleMs?: number;
  /** Override max screenshot bytes (primarily for size-cap unit tests). */
  maxScreenshotBytes?: number;
}

/** Validate an agent-supplied URL: `http:` and `https:` only, bounded length. */
export function validateBrowserNavigableUrl(raw: string): string {
  if (typeof raw !== 'string') {
    throw new BrowserToolError('url must be a non-empty http(s) string.', 'invalid_url');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new BrowserToolError('url must be a non-empty http(s) string.', 'invalid_url');
  }
  if (trimmed.length > BROWSER_URL_MAX_CHARS) {
    throw new BrowserToolError(`url exceeds the ${BROWSER_URL_MAX_CHARS}-character limit.`, 'invalid_url');
  }
  if (!isViewerNavigableUrl(trimmed)) {
    throw new BrowserToolError('Only http(s) URLs can be opened in the shared browser.', 'invalid_url');
  }
  return trimmed;
}

export function clampSnapshotLimits(opts?: { maxDepth?: number; maxTextChars?: number }): {
  maxDepth: number;
  maxTextChars: number;
} {
  const rawDepth =
    typeof opts?.maxDepth === 'number' && Number.isFinite(opts.maxDepth)
      ? Math.floor(opts.maxDepth)
      : BROWSER_DEFAULT_MAX_TREE_DEPTH;
  const rawText =
    typeof opts?.maxTextChars === 'number' && Number.isFinite(opts.maxTextChars)
      ? Math.floor(opts.maxTextChars)
      : BROWSER_DEFAULT_MAX_TEXT_CHARS;
  return {
    maxDepth: Math.max(1, Math.min(rawDepth, BROWSER_MAX_TREE_DEPTH)),
    maxTextChars: Math.max(200, Math.min(rawText, BROWSER_MAX_TEXT_CHARS)),
  };
}

export function clampScreenshotDimensions(
  width: number,
  height: number,
): { width: number; height: number } {
  const safeW = Number.isFinite(width) && width > 0 ? Math.round(width) : 1280;
  const safeH = Number.isFinite(height) && height > 0 ? Math.round(height) : 720;
  return {
    width: Math.max(1, Math.min(safeW, BROWSER_MAX_SCREENSHOT_WIDTH)),
    height: Math.max(1, Math.min(safeH, BROWSER_MAX_SCREENSHOT_HEIGHT)),
  };
}

/**
 * In-page script evaluated via `Runtime.evaluate` (no `Runtime.enable`) to
 * produce a compact accessibility tree + capped visible text and assign
 * sequential short refs (`e1`, `e2`, …) stored in a symbol-keyed `Map` on
 * `window`. Never reads values of password inputs.
 */
export function buildSnapshotScript(params: {
  snapshotId: string;
  maxDepth: number;
  maxElements: number;
  maxTreeChars: number;
  maxTextChars: number;
}): string {
  const cfg = JSON.stringify(params);
  return `(() => {
  const CFG = ${cfg};
  const REF_SYM = Symbol.for('__pa_browser_refs_v1');
  const refMap = new Map();
  window[REF_SYM] = { snapshotId: CFG.snapshotId, map: refMap };

  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'META', 'LINK', 'HEAD']);
  const LANDMARK_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'FORM', 'NAV', 'MAIN', 'DIALOG', 'HEADER', 'FOOTER']);
  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio',
    'combobox', 'listbox', 'option', 'tab', 'menuitem', 'switch', 'slider', 'spinbutton',
  ]);
  const LANDMARK_ROLES = new Set(['heading', 'form', 'navigation', 'main', 'dialog', 'alert', 'status', 'region']);

  const collapse = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const clip = (s, max) => (s.length > max ? s.slice(0, max - 1) + '…' : s);

  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
    try {
      const st = window.getComputedStyle(el);
      if (st && (st.display === 'none' || st.visibility === 'hidden')) return false;
    } catch {}
    return true;
  };

  const isPasswordInput = (el) => {
    if (!el || el.tagName !== 'INPUT') return false;
    const t = String(el.type || 'text').toLowerCase();
    if (t === 'password') return true;
    const ac = String(el.getAttribute('autocomplete') || '').toLowerCase();
    return /(^|\\s)(current-password|new-password)(\\s|$)/.test(ac);
  };

  const roleOf = (el) => {
    const explicit = collapse(el.getAttribute('role') || '').toLowerCase();
    if (explicit) return explicit;
    const tag = el.tagName;
    if (tag === 'A' && el.hasAttribute('href')) return 'link';
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'SELECT') return 'combobox';
    if (tag === 'OPTION') return 'option';
    if (tag === 'FORM') return 'form';
    if (tag === 'NAV') return 'navigation';
    if (tag === 'MAIN') return 'main';
    if (tag === 'DIALOG') return 'dialog';
    if (/^H[1-6]$/.test(tag)) return 'heading';
    if (tag === 'INPUT') {
      const t = String(el.type || 'text').toLowerCase();
      if (t === 'hidden') return 'none';
      if (t === 'button' || t === 'submit' || t === 'reset' || t === 'image') return 'button';
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'search') return 'searchbox';
      if (t === 'range') return 'slider';
      if (t === 'number') return 'spinbutton';
      return 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return '';
  };

  const isInteractive = (el, role) => {
    const tag = el.tagName;
    if (tag === 'INPUT') {
      return String(el.type || 'text').toLowerCase() !== 'hidden';
    }
    if (tag === 'BUTTON' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'SUMMARY') return true;
    if (tag === 'A' && el.hasAttribute('href')) return true;
    if (el.isContentEditable) return true;
    if (INTERACTIVE_ROLES.has(role)) return true;
    const ti = el.getAttribute('tabindex');
    if (ti !== null && ti !== '' && Number(ti) >= 0) return true;
    return false;
  };

  const nameOf = (el) => {
    const ariaLabel = collapse(el.getAttribute('aria-label') || '');
    if (ariaLabel) return clip(ariaLabel, 120);
    const labelledBy = collapse(el.getAttribute('aria-labelledby') || '');
    if (labelledBy) {
      const root = el.getRootNode && el.getRootNode();
      const parts = labelledBy.split(/\\s+/).map((id) => {
        const target = (root && root.getElementById ? root.getElementById(id) : null) || document.getElementById(id);
        return target ? collapse(target.innerText || target.textContent || '') : '';
      }).filter(Boolean);
      if (parts.length) return clip(parts.join(' '), 120);
    }
    if (el.id) {
      try {
        const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lbl) {
          const t = collapse(lbl.innerText || lbl.textContent || '');
          if (t) return clip(t, 120);
        }
      } catch {}
    }
    if (typeof el.closest === 'function') {
      const wrapLabel = el.closest('label');
      if (wrapLabel && wrapLabel !== el) {
        const cloneText = collapse(wrapLabel.innerText || wrapLabel.textContent || '');
        if (cloneText) return clip(cloneText, 120);
      }
    }
    const placeholder = collapse(el.getAttribute('placeholder') || '');
    if (placeholder) return clip(placeholder, 120);
    const title = collapse(el.getAttribute('title') || '');
    if (title) return clip(title, 120);
    const alt = collapse(el.getAttribute('alt') || '');
    if (alt) return clip(alt, 120);
    if (el.tagName === 'INPUT') {
      const t = String(el.type || 'text').toLowerCase();
      if (t === 'submit' || t === 'button' || t === 'reset') {
        const v = collapse(el.value || '');
        if (v) return clip(v, 120);
      }
      const nm = collapse(el.getAttribute('name') || '');
      if (nm) return clip(nm, 120);
    }
    const txt = collapse(el.innerText || el.textContent || '');
    return clip(txt, 120);
  };

  const refs = [];
  const lines = [];
  let treeChars = 0;
  let truncated = false;
  let nextRef = 1;

  const pushLine = (indent, text) => {
    const line = '  '.repeat(Math.min(indent, CFG.maxDepth)) + '- ' + text;
    if (treeChars + line.length + 1 > CFG.maxTreeChars) {
      truncated = true;
      return false;
    }
    lines.push(line);
    treeChars += line.length + 1;
    return true;
  };

  const walk = (node, depth, treeIndent) => {
    if (!node || depth > CFG.maxDepth) {
      if (node && depth > CFG.maxDepth) truncated = true;
      return;
    }
    if (node.nodeType === 1) {
      const el = node;
      if (SKIP_TAGS.has(el.tagName)) return;
      if (!isVisible(el)) return;
      const role = roleOf(el);
      const interactive = isInteractive(el, role);
      const landmark = LANDMARK_TAGS.has(el.tagName) || LANDMARK_ROLES.has(role);
      let nextIndent = treeIndent;

      if (interactive) {
        if (refs.length >= CFG.maxElements) {
          truncated = true;
        } else {
          const ref = 'e' + (nextRef++);
          const pwd = isPasswordInput(el);
          const name = nameOf(el);
          const inputType = el.tagName === 'INPUT' ? String(el.type || 'text').toLowerCase() : undefined;
          const entry = {
            ref,
            role: role || el.tagName.toLowerCase(),
            name,
            tag: el.tagName.toLowerCase(),
            ...(inputType ? { inputType } : {}),
            isPassword: pwd,
          };
          refMap.set(ref, el);
          refs.push(entry);

          const parts = [entry.role];
          if (name) parts.push(JSON.stringify(name));
          parts.push('[ref=' + ref + ']');
          if (pwd) {
            parts.push('[password - use request_browser_help]');
          } else if (el.tagName === 'INPUT') {
            if (inputType === 'checkbox' || inputType === 'radio') {
              parts.push(el.checked ? 'checked' : 'unchecked');
            } else if (inputType !== 'submit' && inputType !== 'button' && inputType !== 'reset') {
              const v = clip(String(el.value || ''), 80);
              if (v) parts.push('value=' + JSON.stringify(v));
            }
          } else if (el.tagName === 'TEXTAREA') {
            const v = clip(String(el.value || ''), 80);
            if (v) parts.push('value=' + JSON.stringify(v));
          } else if (el.tagName === 'SELECT') {
            const opt = el.options && el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
            const v = opt ? clip(collapse(opt.text || opt.value || ''), 80) : '';
            if (v) parts.push('selected=' + JSON.stringify(v));
          }
          if (el.disabled) parts.push('disabled');
          if (el.required) parts.push('required');
          if (pushLine(treeIndent, parts.join(' '))) {
            nextIndent = treeIndent + 1;
          }
        }
      } else if (landmark) {
        const labelRole = role || el.tagName.toLowerCase();
        const name = /^H[1-6]$/.test(el.tagName) || role === 'alert' || role === 'status'
          ? nameOf(el)
          : collapse(el.getAttribute('aria-label') || '');
        const lineText = name ? labelRole + ' ' + JSON.stringify(name) : labelRole;
        if (pushLine(treeIndent, lineText)) {
          nextIndent = treeIndent + 1;
        }
      }

      if (el.shadowRoot) {
        for (const child of el.shadowRoot.children) walk(child, depth + 1, nextIndent);
      }
      for (const child of el.children) walk(child, depth + 1, nextIndent);
    }
  };

  const root = document.body || document.documentElement;
  if (root) walk(root, 0, 0);

  let rawText = '';
  try {
    rawText = String((document.body && document.body.innerText) || '').replace(/\\n{3,}/g, '\\n\\n').trim();
  } catch {}
  let textTruncated = false;
  if (rawText.length > CFG.maxTextChars) {
    rawText = rawText.slice(0, CFG.maxTextChars);
    textTruncated = true;
  }

  return {
    url: String(window.location && window.location.href ? window.location.href : ''),
    title: String(document.title || ''),
    tree: lines.join('\\n'),
    text: rawText,
    refs,
    elementCount: refs.length,
    truncated: truncated || textTruncated,
  };
})()`;
}

/**
 * In-page script for `browser_click`: verifies the snapshot id matches,
 * ensures the element is still attached and visible, scrolls it into view, and
 * returns its viewport center coordinates for `Input.dispatchMouseEvent`.
 */
function buildClickLocateScript(snapshotId: string, ref: string): string {
  return `(() => {
  const REF_SYM = Symbol.for('__pa_browser_refs_v1');
  const store = window[REF_SYM];
  if (!store || store.snapshotId !== ${JSON.stringify(snapshotId)}) {
    return { status: 'stale' };
  }
  const el = store.map.get(${JSON.stringify(ref)});
  if (!el || !el.isConnected) return { status: 'detached' };
  if (typeof el.scrollIntoView === 'function') {
    el.scrollIntoView({ block: 'center', inline: 'center' });
  }
  const rect = el.getBoundingClientRect();
  if (!rect || (rect.width <= 0 && rect.height <= 0)) {
    return { status: 'not_visible' };
  }
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 720;
  const x = Math.max(0, Math.min(vw - 1, Math.round(rect.left + rect.width / 2)));
  const y = Math.max(0, Math.min(vh - 1, Math.round(rect.top + rect.height / 2)));
  return { status: 'ok', x, y };
})()`;
}

/**
 * In-page script for `browser_type`: verifies the snapshot id matches, refuses
 * any password field (re-checked live in the DOM in case JS changed `type`
 * after the snapshot), ensures the element is editable, focuses it, and
 * optionally selects existing text so CDP Backspace clears it cleanly.
 */
function buildTypePrepareScript(snapshotId: string, ref: string, clear: boolean): string {
  return `(() => {
  const REF_SYM = Symbol.for('__pa_browser_refs_v1');
  const store = window[REF_SYM];
  if (!store || store.snapshotId !== ${JSON.stringify(snapshotId)}) {
    return { status: 'stale' };
  }
  const el = store.map.get(${JSON.stringify(ref)});
  if (!el || !el.isConnected) return { status: 'detached' };

  const isPasswordEl = (node) => {
    if (!node || node.tagName !== 'INPUT') return false;
    const t = String(node.type || 'text').toLowerCase();
    if (t === 'password') return true;
    const ac = String(node.getAttribute('autocomplete') || '').toLowerCase();
    return /(^|\\s)(current-password|new-password)(\\s|$)/.test(ac);
  };

  if (isPasswordEl(el)) return { status: 'password' };

  let editable = false;
  if (el.isContentEditable) {
    editable = true;
  } else if (el.tagName === 'TEXTAREA') {
    editable = !el.disabled && !el.readOnly;
  } else if (el.tagName === 'INPUT') {
    const t = String(el.type || 'text').toLowerCase();
    editable = !['button','submit','reset','checkbox','radio','file','image','range','color','hidden'].includes(t)
      && !el.disabled && !el.readOnly;
  }
  if (!editable) return { status: 'not_editable' };

  if (typeof el.scrollIntoView === 'function') {
    el.scrollIntoView({ block: 'center', inline: 'center' });
  }
  if (typeof el.focus === 'function') el.focus();

  // Re-check whatever actually received focus (walking open shadow roots).
  let active = document.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  if (isPasswordEl(active)) {
    try { if (typeof active.blur === 'function') active.blur(); } catch {}
    return { status: 'password' };
  }

  let needsBackspace = false;
  if (${clear ? 'true' : 'false'}) {
    if ((el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && typeof el.value === 'string' && el.value.length > 0) {
      if (typeof el.select === 'function') el.select();
      needsBackspace = true;
    } else if (el.isContentEditable) {
      try {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range);
          needsBackspace = Boolean(sel.toString());
        }
      } catch {}
    }
  }
  return { status: 'ok', needsBackspace };
})()`;
}

const VIEWPORT_METRICS_SCRIPT = `(() => ({
  width: Math.max(1, Math.round(window.innerWidth || document.documentElement.clientWidth || 1280)),
  height: Math.max(1, Math.round(window.innerHeight || document.documentElement.clientHeight || 720)),
  scrollWidth: Math.max(1, Math.round((document.documentElement && document.documentElement.scrollWidth) || 1280)),
  scrollHeight: Math.max(1, Math.round((document.documentElement && document.documentElement.scrollHeight) || 720)),
  url: String(window.location && window.location.href ? window.location.href : ''),
  title: String(document.title || ''),
}))()`;

const PAGE_INFO_SCRIPT = `(() => ({
  url: String(window.location && window.location.href ? window.location.href : ''),
  title: String(document.title || ''),
  readyState: String(document.readyState || ''),
}))()`;

const PASSWORD_REFUSAL_MESSAGE =
  'Refusing to type into a password field. Do not handle passwords directly; call request_browser_help so the user can sign in through the live browser view.';

const STALE_REFS_MESSAGE =
  'Element refs were invalidated by page navigation. Call browser_snapshot to get fresh element refs.';

export class BrowserController {
  private readonly scopes = new Map<string, ScopeState>();
  private readonly controlCooldownMs: number;
  private readonly navigateTimeoutMs: number;
  private readonly settleMs: number;
  private readonly maxScreenshotBytes: number;

  constructor(
    private readonly browsers: BrowserService,
    opts: BrowserControllerOptions = {},
  ) {
    this.controlCooldownMs = opts.controlCooldownMs ?? DEFAULT_AGENT_CONTROL_COOLDOWN_MS;
    this.navigateTimeoutMs = opts.navigateTimeoutMs ?? DEFAULT_NAVIGATE_TIMEOUT_MS;
    this.settleMs = opts.settleMs ?? DEFAULT_SETTLE_MS;
    this.maxScreenshotBytes = opts.maxScreenshotBytes ?? BROWSER_MAX_SCREENSHOT_BYTES;
  }

  // ---- public tool operations ------------------------------------------------

  async listTabs(browserId: string): Promise<BrowserListTabsResult> {
    const inst = await this.browsers.ensure(browserId);
    const release = this.browsers.beginAgentControl(browserId, 'browser_list_tabs', this.controlCooldownMs);
    try {
      const activeTabId = await this.resolveActiveTab(browserId, inst);
      const tabs: BrowserTabEntry[] = [...inst.targets.entries()].map(([id, t]) => ({
        id,
        url: t.url,
        title: t.title,
        active: id === activeTabId,
      }));
      return { activeTabId, tabs };
    } finally {
      release();
    }
  }

  async switchTab(browserId: string, tabId: string): Promise<BrowserSwitchTabResult> {
    if (typeof tabId !== 'string' || !tabId.trim()) {
      throw new BrowserToolError('tabId is required.', 'invalid_input');
    }
    const inst = await this.browsers.ensure(browserId);
    const release = this.browsers.beginAgentControl(browserId, 'browser_switch_tab', this.controlCooldownMs);
    try {
      const target = inst.targets.get(tabId);
      if (!target) {
        throw new BrowserToolError(
          `No tab "${tabId}" is open. Call browser_list_tabs to see open tabs.`,
          'tab_not_found',
        );
      }
      const state = this.ensureScopeState(browserId, inst);
      state.activeTabId = tabId;
      await inst.cdp.send('Target.activateTarget', { targetId: tabId }).catch(() => undefined);
      return { activeTabId: tabId, url: target.url, title: target.title };
    } finally {
      release();
    }
  }

  async navigate(
    browserId: string,
    rawUrl: string,
    opts?: { newTab?: boolean },
  ): Promise<BrowserNavigateResult> {
    const url = validateBrowserNavigableUrl(rawUrl);
    const inst = await this.browsers.ensure(browserId);
    const release = this.browsers.beginAgentControl(browserId, 'browser_navigate', this.controlCooldownMs);
    try {
      const state = this.ensureScopeState(browserId, inst);
      let targetId: string;
      if (opts?.newTab) {
        const created = await inst.cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
        targetId = created.targetId;
        if (!inst.targets.has(targetId)) inst.targets.set(targetId, { url: 'about:blank', title: '' });
        state.activeTabId = targetId;
      } else {
        targetId = await this.resolveActiveTab(browserId, inst);
      }

      // Navigating invalidates any prior refs on this tab immediately.
      this.invalidateTab(state, targetId);

      return await this.withPageSession(inst, targetId, async (sessionId) => {
        await inst.cdp.send('Page.enable', {}, sessionId).catch(() => undefined);
        let loadResolve!: () => void;
        const loadFired = new Promise<void>((resolve) => {
          loadResolve = resolve;
        });
        const unsub = inst.cdp.on((event: CdpEvent) => {
          if (event.sessionId === sessionId && event.method === 'Page.loadEventFired') {
            loadResolve();
          }
        });
        try {
          const nav = await inst.cdp.send<{ frameId?: string; errorText?: string }>(
            'Page.navigate',
            { url },
            sessionId,
          );
          if (typeof nav.errorText === 'string' && nav.errorText) {
            throw new BrowserToolError(`Navigation failed: ${nav.errorText}`, 'navigation_failed');
          }
          // Real Chromium returns `frameId`; fake CDP in unit tests returns `{}`.
          if (nav.frameId) {
            await this.waitForLoad(loadFired, inst, sessionId);
          }
        } finally {
          unsub();
        }
        this.invalidateTab(state, targetId);
        const page = await this.readPageInfo(inst, targetId, sessionId, url);
        return { tabId: targetId, url: page.url, title: page.title };
      });
    } finally {
      release();
    }
  }

  async snapshot(
    browserId: string,
    opts?: { maxDepth?: number; maxTextChars?: number },
  ): Promise<BrowserSnapshotResult> {
    const { maxDepth, maxTextChars } = clampSnapshotLimits(opts);
    const inst = await this.browsers.ensure(browserId);
    const release = this.browsers.beginAgentControl(browserId, 'browser_snapshot', this.controlCooldownMs);
    try {
      const state = this.ensureScopeState(browserId, inst);
      const targetId = await this.resolveActiveTab(browserId, inst);
      const snapshotId = crypto.randomBytes(8).toString('base64url');
      const expression = buildSnapshotScript({
        snapshotId,
        maxDepth,
        maxElements: BROWSER_MAX_SNAPSHOT_ELEMENTS,
        maxTreeChars: BROWSER_MAX_TREE_CHARS,
        maxTextChars,
      });

      const raw = await this.withPageSession(inst, targetId, async (sessionId) => {
        const res = await inst.cdp.send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string } }>(
          'Runtime.evaluate',
          { expression, returnByValue: true, silent: true },
          sessionId,
        );
        if (res.exceptionDetails) {
          throw new BrowserToolError(
            `Could not inspect the page: ${res.exceptionDetails.text ?? 'evaluation error'}`,
            'invalid_input',
          );
        }
        return res.result?.value;
      });

      const parsed = normalizeSnapshotPayload(raw, inst.targets.get(targetId), maxTextChars);
      const refMap = new Map<string, SnapshotRefEntry>();
      for (const entry of parsed.refs) refMap.set(entry.ref, entry);
      state.snapshots.set(targetId, {
        snapshotId,
        targetId,
        url: parsed.url,
        invalidated: false,
        refs: refMap,
      });

      return {
        tabId: targetId,
        url: parsed.url,
        title: parsed.title,
        tree: parsed.tree,
        text: parsed.text,
        elementCount: parsed.refs.length,
        truncated: parsed.truncated,
        refs: parsed.refs,
      };
    } finally {
      release();
    }
  }

  async click(browserId: string, ref: string): Promise<BrowserClickResult> {
    const normalizedRef = validateRefFormat(ref);
    const inst = await this.browsers.ensure(browserId);
    const release = this.browsers.beginAgentControl(browserId, 'browser_click', this.controlCooldownMs);
    try {
      const state = this.ensureScopeState(browserId, inst);
      const targetId = await this.resolveActiveTab(browserId, inst);
      const { snap, entry } = this.requireValidRef(state, targetId, normalizedRef);
      const urlBefore = inst.targets.get(targetId)?.url ?? snap.url;

      const result = await this.withPageSession(inst, targetId, async (sessionId) => {
        const locate = await inst.cdp.send<{ result?: { value?: unknown } }>(
          'Runtime.evaluate',
          { expression: buildClickLocateScript(snap.snapshotId, normalizedRef), returnByValue: true, silent: true },
          sessionId,
        );
        const val = locate.result?.value as { status?: string; x?: number; y?: number } | undefined;
        if (!val || val.status === 'stale') {
          snap.invalidated = true;
          throw new BrowserToolError(STALE_REFS_MESSAGE, 'stale_refs');
        }
        if (val.status === 'detached') {
          throw new BrowserToolError(
            `Element ref "${normalizedRef}" is no longer attached to the page. Call browser_snapshot to get fresh element refs.`,
            'stale_refs',
          );
        }
        if (val.status === 'not_visible' || typeof val.x !== 'number' || typeof val.y !== 'number') {
          throw new BrowserToolError(
            `Element ref "${normalizedRef}" is not visible on the page. Call browser_snapshot to inspect current elements.`,
            'not_visible',
          );
        }

        await inst.cdp.send(
          'Input.dispatchMouseEvent',
          { type: 'mouseMoved', x: val.x, y: val.y, button: 'none', clickCount: 0 },
          sessionId,
        );
        await inst.cdp.send(
          'Input.dispatchMouseEvent',
          { type: 'mousePressed', x: val.x, y: val.y, button: 'left', clickCount: 1 },
          sessionId,
        );
        await inst.cdp.send(
          'Input.dispatchMouseEvent',
          { type: 'mouseReleased', x: val.x, y: val.y, button: 'left', clickCount: 1 },
          sessionId,
        );

        await this.settleAfterAction();
        const page = await this.readPageInfo(inst, targetId, sessionId, urlBefore);
        return { urlAfter: page.url };
      });

      const navigated = Boolean(result.urlAfter && result.urlAfter !== urlBefore) || snap.invalidated;
      if (navigated) snap.invalidated = true;

      return {
        tabId: targetId,
        clicked: normalizedRef,
        role: entry.role,
        name: entry.name,
        url: result.urlAfter,
        navigated,
      };
    } finally {
      release();
    }
  }

  async type(
    browserId: string,
    ref: string,
    text: string,
    opts?: { clear?: boolean; submit?: boolean },
  ): Promise<BrowserTypeResult> {
    const normalizedRef = validateRefFormat(ref);
    if (typeof text !== 'string') {
      throw new BrowserToolError('text must be a string.', 'invalid_input');
    }
    if (text.length > BROWSER_MAX_TYPE_CHARS) {
      throw new BrowserToolError(
        `text exceeds the ${BROWSER_MAX_TYPE_CHARS}-character limit.`,
        'size_limit',
      );
    }

    const inst = await this.browsers.ensure(browserId);
    const release = this.browsers.beginAgentControl(browserId, 'browser_type', this.controlCooldownMs);
    try {
      const state = this.ensureScopeState(browserId, inst);
      const targetId = await this.resolveActiveTab(browserId, inst);
      const { snap, entry } = this.requireValidRef(state, targetId, normalizedRef);

      // First-line password check before touching CDP.
      if (entry.isPassword || entry.inputType === 'password') {
        throw new BrowserToolError(PASSWORD_REFUSAL_MESSAGE, 'password_field');
      }

      const urlBefore = inst.targets.get(targetId)?.url ?? snap.url;
      const clear = opts?.clear === true;
      const submit = opts?.submit === true;

      const result = await this.withPageSession(inst, targetId, async (sessionId) => {
        const prep = await inst.cdp.send<{ result?: { value?: unknown } }>(
          'Runtime.evaluate',
          {
            expression: buildTypePrepareScript(snap.snapshotId, normalizedRef, clear),
            returnByValue: true,
            silent: true,
          },
          sessionId,
        );
        const val = prep.result?.value as { status?: string; needsBackspace?: boolean } | undefined;
        if (!val || val.status === 'stale') {
          snap.invalidated = true;
          throw new BrowserToolError(STALE_REFS_MESSAGE, 'stale_refs');
        }
        if (val.status === 'detached') {
          throw new BrowserToolError(
            `Element ref "${normalizedRef}" is no longer attached to the page. Call browser_snapshot to get fresh element refs.`,
            'stale_refs',
          );
        }
        if (val.status === 'password') {
          throw new BrowserToolError(PASSWORD_REFUSAL_MESSAGE, 'password_field');
        }
        if (val.status === 'not_editable') {
          throw new BrowserToolError(
            `Element ref "${normalizedRef}" is not an editable text field.`,
            'not_editable',
          );
        }

        if (val.needsBackspace) {
          await inst.cdp.send(
            'Input.dispatchKeyEvent',
            { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
            sessionId,
          );
          await inst.cdp.send(
            'Input.dispatchKeyEvent',
            { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
            sessionId,
          );
        }

        if (text.length > 0) {
          await inst.cdp.send('Input.insertText', { text }, sessionId);
        }

        if (submit) {
          await inst.cdp.send(
            'Input.dispatchKeyEvent',
            { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
            sessionId,
          );
          await inst.cdp.send(
            'Input.dispatchKeyEvent',
            { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 },
            sessionId,
          );
          await this.settleAfterAction();
        }

        const page = await this.readPageInfo(inst, targetId, sessionId, urlBefore);
        return { urlAfter: page.url };
      });

      const navigated = Boolean(result.urlAfter && result.urlAfter !== urlBefore) || snap.invalidated;
      if (navigated) snap.invalidated = true;

      return {
        tabId: targetId,
        typed: normalizedRef,
        length: text.length,
        submitted: submit,
        url: result.urlAfter,
        navigated,
      };
    } finally {
      release();
    }
  }

  async screenshot(
    browserId: string,
    opts?: { fullPage?: boolean },
  ): Promise<BrowserScreenshotResult> {
    const inst = await this.browsers.ensure(browserId);
    const release = this.browsers.beginAgentControl(browserId, 'browser_screenshot', this.controlCooldownMs);
    try {
      const targetId = await this.resolveActiveTab(browserId, inst);
      return await this.withPageSession(inst, targetId, async (sessionId) => {
        const metricsRes = await inst.cdp
          .send<{ result?: { value?: unknown } }>(
            'Runtime.evaluate',
            { expression: VIEWPORT_METRICS_SCRIPT, returnByValue: true, silent: true },
            sessionId,
          )
          .catch(() => null);
        const metrics = (metricsRes?.result?.value ?? {}) as {
          width?: number;
          height?: number;
          scrollWidth?: number;
          scrollHeight?: number;
          url?: string;
          title?: string;
        };
        const rawW = opts?.fullPage ? (metrics.scrollWidth ?? metrics.width ?? 1280) : (metrics.width ?? 1280);
        const rawH = opts?.fullPage ? (metrics.scrollHeight ?? metrics.height ?? 720) : (metrics.height ?? 720);
        const { width, height } = clampScreenshotDimensions(rawW, rawH);

        const capture = async (quality: number): Promise<string> => {
          const res = await inst.cdp.send<{ data?: string }>(
            'Page.captureScreenshot',
            {
              format: 'jpeg',
              quality,
              fromSurface: true,
              clip: { x: 0, y: 0, width, height, scale: 1 },
            },
            sessionId,
          );
          return typeof res.data === 'string' ? res.data : '';
        };

        let data = await capture(75);
        let bytes = Buffer.from(data, 'base64').byteLength;
        if (bytes > this.maxScreenshotBytes) {
          data = await capture(45);
          bytes = Buffer.from(data, 'base64').byteLength;
        }
        if (bytes > this.maxScreenshotBytes) {
          throw new BrowserToolError(
            `Screenshot exceeded the ${Math.round(this.maxScreenshotBytes / 1024)} KB size cap (${Math.round(bytes / 1024)} KB). Use browser_snapshot instead.`,
            'size_limit',
          );
        }

        const target = inst.targets.get(targetId);
        return {
          tabId: targetId,
          url: metrics.url || target?.url || '',
          title: metrics.title || target?.title || '',
          mediaType: 'image/jpeg',
          data,
          width,
          height,
          bytes,
        };
      });
    } finally {
      release();
    }
  }

  /** Exposed for tests/cleanup: drop cached ref state for all scopes. */
  clearAll(): void {
    for (const state of this.scopes.values()) {
      state.unsubscribe?.();
      state.snapshots.clear();
    }
    this.scopes.clear();
  }

  // ---- internals -------------------------------------------------------------

  private ensureScopeState(browserId: string, inst: BrowserInstance): ScopeState {
    let state = this.scopes.get(browserId);
    if (!state) {
      state = {
        activeTabId: null,
        snapshots: new Map(),
        subscribedInstance: null,
        unsubscribe: null,
      };
      this.scopes.set(browserId, state);
    }
    if (state.subscribedInstance !== inst) {
      state.unsubscribe?.();
      state.snapshots.clear();
      state.activeTabId = null;
      state.subscribedInstance = inst;
      const scopeState = state;
      state.unsubscribe = this.browsers.subscribe(browserId, (event) => {
        if (event.type === 'navigated') {
          this.invalidateTab(scopeState, event.targetId);
        } else if (event.type === 'targets') {
          for (const tid of [...scopeState.snapshots.keys()]) {
            if (!inst.targets.has(tid)) scopeState.snapshots.delete(tid);
          }
          if (scopeState.activeTabId && !inst.targets.has(scopeState.activeTabId)) {
            scopeState.activeTabId = null;
          }
        } else if (event.type === 'closed') {
          scopeState.unsubscribe?.();
          scopeState.unsubscribe = null;
          scopeState.subscribedInstance = null;
          scopeState.snapshots.clear();
          scopeState.activeTabId = null;
        }
      });
    }
    return state;
  }

  private invalidateTab(state: ScopeState, targetId: string): void {
    const snap = state.snapshots.get(targetId);
    if (snap) snap.invalidated = true;
  }

  private async resolveActiveTab(browserId: string, inst: BrowserInstance): Promise<string> {
    const state = this.ensureScopeState(browserId, inst);
    if (state.activeTabId && inst.targets.has(state.activeTabId)) {
      return state.activeTabId;
    }
    const focus = inst.focusTargetId;
    const pick =
      focus && inst.targets.has(focus)
        ? focus
        : [...inst.targets.keys()].at(-1);
    if (pick) {
      state.activeTabId = pick;
      return pick;
    }
    const { targetId } = await inst.cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
    if (!inst.targets.has(targetId)) inst.targets.set(targetId, { url: 'about:blank', title: '' });
    state.activeTabId = targetId;
    return targetId;
  }

  private requireValidRef(
    state: ScopeState,
    targetId: string,
    ref: string,
  ): { snap: TabSnapshot; entry: SnapshotRefEntry } {
    const snap = state.snapshots.get(targetId);
    if (!snap) {
      throw new BrowserToolError(
        'No snapshot has been taken for this tab yet. Call browser_snapshot first to inspect the page and get element refs.',
        'no_snapshot',
      );
    }
    if (snap.invalidated) {
      throw new BrowserToolError(STALE_REFS_MESSAGE, 'stale_refs');
    }
    const entry = snap.refs.get(ref);
    if (!entry) {
      throw new BrowserToolError(
        `Unknown element ref "${ref}". Call browser_snapshot to see the current element refs.`,
        'unknown_ref',
      );
    }
    return { snap, entry };
  }

  private async withPageSession<T>(
    inst: BrowserInstance,
    targetId: string,
    fn: (sessionId: string) => Promise<T>,
  ): Promise<T> {
    const { sessionId } = await inst.cdp.send<{ sessionId: string }>('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    try {
      return await fn(sessionId);
    } finally {
      if (inst.cdp.isOpen) {
        void inst.cdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
      }
    }
  }

  private async waitForLoad(
    loadFired: Promise<void>,
    inst: BrowserInstance,
    sessionId: string,
  ): Promise<void> {
    let timer: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        loadFired,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.navigateTimeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    // Give the page a brief tick if readyState is still loading.
    const info = await inst.cdp
      .send<{ result?: { value?: { readyState?: string } } }>(
        'Runtime.evaluate',
        { expression: PAGE_INFO_SCRIPT, returnByValue: true, silent: true },
        sessionId,
      )
      .catch(() => null);
    if (info?.result?.value?.readyState === 'loading') {
      await this.settleAfterAction();
    }
  }

  private async readPageInfo(
    inst: BrowserInstance,
    targetId: string,
    sessionId: string,
    fallbackUrl: string,
  ): Promise<{ url: string; title: string }> {
    const res = await inst.cdp
      .send<{ result?: { value?: unknown } }>(
        'Runtime.evaluate',
        { expression: PAGE_INFO_SCRIPT, returnByValue: true, silent: true },
        sessionId,
      )
      .catch(() => null);
    const val = res?.result?.value as { url?: unknown; title?: unknown } | undefined;
    const target = inst.targets.get(targetId);
    const url =
      typeof val?.url === 'string' && val.url
        ? val.url
        : target?.url || fallbackUrl;
    const title =
      typeof val?.title === 'string'
        ? val.title
        : target?.title || '';
    return { url, title };
  }

  private async settleAfterAction(): Promise<void> {
    if (this.settleMs <= 0) return;
    await new Promise<void>((resolve) => setTimeout(resolve, this.settleMs));
  }
}

function validateRefFormat(ref: string): string {
  if (typeof ref !== 'string') {
    throw new BrowserToolError('ref must be a string like "e1" from browser_snapshot.', 'invalid_input');
  }
  const trimmed = ref.trim();
  if (!REF_PATTERN.test(trimmed)) {
    throw new BrowserToolError(
      `Invalid element ref "${trimmed}". Expected a ref like "e1" from browser_snapshot.`,
      'invalid_input',
    );
  }
  return trimmed;
}

function normalizeSnapshotPayload(
  raw: unknown,
  targetFallback: { url: string; title: string } | undefined,
  maxTextChars: number,
): {
  url: string;
  title: string;
  tree: string;
  text: string;
  refs: SnapshotRefEntry[];
  truncated: boolean;
} {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const url = typeof obj.url === 'string' && obj.url ? obj.url : (targetFallback?.url ?? '');
  const title = typeof obj.title === 'string' ? obj.title : (targetFallback?.title ?? '');
  let tree = typeof obj.tree === 'string' ? obj.tree : '';
  let text = typeof obj.text === 'string' ? obj.text : '';
  let truncated = obj.truncated === true;

  if (tree.length > BROWSER_MAX_TREE_CHARS) {
    tree = tree.slice(0, BROWSER_MAX_TREE_CHARS);
    truncated = true;
  }
  if (text.length > maxTextChars) {
    text = text.slice(0, maxTextChars);
    truncated = true;
  }

  const rawRefs = Array.isArray(obj.refs) ? obj.refs : [];
  const refs: SnapshotRefEntry[] = [];
  for (const item of rawRefs) {
    if (refs.length >= BROWSER_MAX_SNAPSHOT_ELEMENTS) {
      truncated = true;
      break;
    }
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    if (typeof r.ref !== 'string' || !REF_PATTERN.test(r.ref)) continue;
    const inputType = typeof r.inputType === 'string' ? r.inputType : undefined;
    refs.push({
      ref: r.ref,
      role: typeof r.role === 'string' ? r.role : 'generic',
      name: typeof r.name === 'string' ? r.name : '',
      tag: typeof r.tag === 'string' ? r.tag : 'div',
      ...(inputType ? { inputType } : {}),
      isPassword: r.isPassword === true || inputType === 'password',
    });
  }

  return { url, title, tree, text, refs, truncated };
}
