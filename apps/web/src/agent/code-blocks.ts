import { loadCodeWrapPref, toggleCodeWrapPref } from '../notes/code-wrap-pref.js';
import { copyText } from './clipboard.js';

const COPY_SVG =
  '<svg class="copy-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg><span class="copy-label">Copy</span>';

const CHECK_SVG =
  '<svg class="copy-icon check" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg><span class="copy-label">Copied!</span>';

const WRAP_SVG =
  '<svg class="wrap-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="3" y1="6" x2="21" y2="6"></line><path d="M3 12h15a3 3 0 1 1 0 6h-4"></path><polyline points="16 16 14 18 16 20"></polyline><line x1="3" y1="18" x2="10" y2="18"></line></svg><span class="wrap-label">Wrap</span>';

export interface EnhanceCodeBlocksOptions {
  /** Include a line-wrap toggle button in `.code-block-header` (Notes Read/View mode). */
  wrapToggle?: boolean;
  /** Initial line-wrap state when `wrapToggle` is enabled. Defaults to `loadCodeWrapPref()`. */
  wrapped?: boolean;
}

function setElementClass(el: HTMLElement, cls: string, enabled: boolean): void {
  if (el.classList) {
    if (enabled) {
      if (typeof el.classList.add === 'function' && !el.classList.contains?.(cls)) {
        el.classList.add(cls);
      }
    } else if (typeof el.classList.remove === 'function') {
      el.classList.remove(cls);
    } else if (typeof el.className === 'string') {
      el.className = el.className
        .split(/\s+/)
        .filter((c) => c && c !== cls)
        .join(' ');
    }
    return;
  }
  const parts = (el.className || '').split(/\s+/).filter(Boolean);
  const has = parts.includes(cls);
  if (enabled && !has) {
    el.className = [...parts, cls].join(' ');
  } else if (!enabled && has) {
    el.className = parts.filter((c) => c !== cls).join(' ');
  }
}

function applyCodeBlockWrapState(
  wrapper: HTMLElement,
  wrapBtn: HTMLElement | null,
  wrapped: boolean,
): void {
  setElementClass(wrapper, 'code-block-wrap', wrapped);
  if (wrapBtn) {
    setElementClass(wrapBtn, 'active', wrapped);
    wrapBtn.setAttribute('aria-pressed', wrapped ? 'true' : 'false');
    wrapBtn.setAttribute('title', wrapped ? 'Disable line wrap' : 'Enable line wrap');
  }
}

function createWrapButton(wrapped: boolean): HTMLButtonElement {
  const wrapBtn = document.createElement('button');
  wrapBtn.type = 'button';
  wrapBtn.className = 'code-wrap-btn';
  wrapBtn.setAttribute('aria-label', 'Toggle line wrap');
  wrapBtn.innerHTML = WRAP_SVG;
  setElementClass(wrapBtn, 'active', wrapped);
  wrapBtn.setAttribute('aria-pressed', wrapped ? 'true' : 'false');
  wrapBtn.setAttribute('title', wrapped ? 'Disable line wrap' : 'Enable line wrap');
  return wrapBtn;
}

/**
 * Updates all wrap-enabled code block containers inside `container` to match `wrapped`.
 */
export function syncCodeBlockWrap(container: HTMLElement | null, wrapped: boolean): void {
  if (!container || typeof container.querySelectorAll !== 'function') return;
  const wrappers = container.querySelectorAll<HTMLElement>('.code-block-container');
  wrappers.forEach((wrapper) => {
    const wrapBtn = wrapper.querySelector?.<HTMLElement>('.code-wrap-btn') ?? null;
    if (!wrapBtn) return;
    applyCodeBlockWrapState(wrapper, wrapBtn, wrapped);
  });
}

/**
 * Enhances all `<pre>` code blocks inside a rendered markdown answer:
 * - Wraps `<pre>` in a `.code-block-container`
 * - Adds a `.code-block-header` with detected language badge and copy button
 * - Optionally adds a persisted line-wrap toggle button (for Notes Read/View mode)
 */
export function enhanceCodeBlocks(
  container: HTMLElement | null,
  options?: EnhanceCodeBlocksOptions,
): void {
  if (!container || typeof document === 'undefined') return;
  const wrapToggle = options?.wrapToggle === true;
  const wrapped = wrapToggle ? (options?.wrapped ?? loadCodeWrapPref()) : false;
  const pres = container.querySelectorAll('pre');
  pres.forEach((pre) => {
    if (pre.parentElement?.classList?.contains('code-block-container')) {
      if (wrapToggle) {
        const wrapper = pre.parentElement;
        let wrapBtn = wrapper.querySelector?.<HTMLElement>('.code-wrap-btn') ?? null;
        if (!wrapBtn) {
          const header = wrapper.querySelector?.<HTMLElement>('.code-block-header') ?? null;
          if (header) {
            wrapBtn = createWrapButton(wrapped);
            const existingActions = header.querySelector?.<HTMLElement>('.code-block-actions') ?? null;
            if (existingActions) {
              existingActions.insertBefore(wrapBtn, existingActions.firstChild);
            } else {
              const actions = document.createElement('div');
              actions.className = 'code-block-actions';
              const copyBtn = header.querySelector?.<HTMLElement>('.code-copy-btn') ?? null;
              actions.appendChild(wrapBtn);
              if (copyBtn) actions.appendChild(copyBtn);
              header.appendChild(actions);
            }
          }
        }
        applyCodeBlockWrapState(wrapper, wrapBtn, wrapped);
      }
      return;
    }
    if (pre.getAttribute?.('data-mermaid-hydrated') === '1') return;
    if (pre.classList?.contains('dg-mermaid-source') || pre.closest?.('.dg-mermaid-host')) return;
    if (pre.closest?.('.notes-block-view-host')) return;

    const codeEl = pre.querySelector('code');
    const langMatch = codeEl?.className.match(/language-([a-zA-Z0-9_+-]+)/);
    const lang = langMatch ? langMatch[1] : '';

    const wrapper = document.createElement('div');
    wrapper.className = 'code-block-container';

    const header = document.createElement('div');
    header.className = 'code-block-header';

    const langSpan = document.createElement('span');
    langSpan.className = 'code-block-lang';
    langSpan.textContent = lang || 'code';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'code-copy-btn';
    copyBtn.setAttribute('aria-label', 'Copy code block');
    copyBtn.setAttribute('title', 'Copy code');
    copyBtn.innerHTML = COPY_SVG;

    header.appendChild(langSpan);
    if (wrapToggle) {
      const actions = document.createElement('div');
      actions.className = 'code-block-actions';
      const wrapBtn = createWrapButton(wrapped);
      actions.appendChild(wrapBtn);
      actions.appendChild(copyBtn);
      header.appendChild(actions);
      applyCodeBlockWrapState(wrapper, wrapBtn, wrapped);
    } else {
      header.appendChild(copyBtn);
    }

    pre.parentNode?.insertBefore(wrapper, pre);
    wrapper.appendChild(header);
    wrapper.appendChild(pre);
  });
}

/**
 * Handles clicks on wrap and copy buttons within an enhanced code block container via event delegation.
 */
export function handleCodeBlockClick(e: React.MouseEvent<HTMLElement> | MouseEvent): void {
  const target = e.target as HTMLElement | null;
  const noteLink = target?.closest?.<HTMLAnchorElement>('a[href^="#/notes/"], a[href^="#/breakout/notes/"]');
  if (noteLink && typeof window !== 'undefined') {
    const rawHref = noteLink.getAttribute('href') ?? '';
    const hostMatch = /^#\/h\/([^/]+)(?:\/|$)/.exec(window.location.hash);
    if (hostMatch?.[1] && rawHref.startsWith('#/') && !rawHref.startsWith('#/h/')) {
      e.preventDefault();
      window.location.hash = `#/h/${hostMatch[1]}${rawHref.slice(1)}`;
      return;
    }
  }

  const wrapBtn = target?.closest?.<HTMLButtonElement>('.code-wrap-btn');
  if (wrapBtn) {
    e.preventDefault?.();
    e.stopPropagation?.();
    const wrapper = wrapBtn.closest?.<HTMLElement>('.code-block-container') ?? null;
    const currentWrapped =
      wrapper?.classList?.contains?.('code-block-wrap') ??
      wrapBtn.getAttribute?.('aria-pressed') === 'true';
    const next = toggleCodeWrapPref(currentWrapped);
    const scope =
      wrapBtn.closest?.<HTMLElement>('.notes-reader') ??
      (wrapper?.parentElement as HTMLElement | null) ??
      null;
    if (scope && typeof scope.querySelectorAll === 'function') {
      syncCodeBlockWrap(scope, next);
    } else if (wrapper) {
      applyCodeBlockWrapState(wrapper, wrapBtn, next);
    }
    return;
  }

  const btn = target?.closest?.<HTMLButtonElement>('.code-copy-btn');
  if (!btn) return;

  const wrapper = btn.closest('.code-block-container');
  const pre = wrapper?.querySelector('pre');
  if (!pre) return;

  const code = pre.querySelector('code')?.textContent ?? pre.textContent ?? '';
  void copyText(code).then((ok) => {
    if (ok) {
      btn.classList.add('copied');
      btn.innerHTML = CHECK_SVG;
      setTimeout(() => {
        btn.classList.remove('copied');
        btn.innerHTML = COPY_SVG;
      }, 1600);
    }
  });
}
