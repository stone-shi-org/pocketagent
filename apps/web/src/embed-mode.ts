/**
 * PA-214: Detects when the web UI is served from `/embed/` inside the Chrome
 * extension's side-panel iframe and toggles the `embed-mode` class on `<html>`.
 *
 * The side panel is narrow (~360-420px) and explicitly opts out of
 * `DesktopShell` (`desktop = useIsDesktop() && !embedMode`), which otherwise
 * leaves it with mobile/touch typography (`26px` section headings, `18px`
 * folders, `16.5px` chat rows, `16px` iOS anti-zoom inputs). Tagging `<html>`
 * lets `styles.css` apply desktop-compact sizing across every embedded route
 * and portaled overlay without affecting normal phone or desktop browser tabs.
 */
export const EMBED_MODE_CLASS = 'embed-mode';

export function isEmbedPath(
  pathname: string = typeof window === 'undefined' ? '' : window.location.pathname,
): boolean {
  return pathname === '/embed' || pathname === '/embed/';
}

export function syncEmbedModeClass(
  doc: Document | null = typeof document === 'undefined' ? null : document,
  pathname?: string,
): boolean {
  const active = isEmbedPath(pathname);
  doc?.documentElement?.classList.toggle(EMBED_MODE_CLASS, active);
  return active;
}
