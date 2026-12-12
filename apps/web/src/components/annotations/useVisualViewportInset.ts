import { useEffect, useState } from 'react';

export interface VisualViewportMetrics {
  kbInset: number;
  vvHeight: number;
}

export interface VisualViewportLike {
  height: number;
  offsetTop: number;
}

/**
 * Computes keyboard inset and visible viewport height from `window.visualViewport`.
 * Clamps negative bounce values to 0.
 */
export function computeVisualViewportMetrics(
  innerHeight: number,
  vv?: VisualViewportLike | null,
): VisualViewportMetrics {
  const safeInner = Number.isFinite(innerHeight) && innerHeight > 0 ? innerHeight : 0;
  if (!vv || !Number.isFinite(vv.height) || vv.height <= 0) {
    return { kbInset: 0, vvHeight: Math.round(safeInner) };
  }
  const vvHeight = Math.round(vv.height);
  const offsetTop = Number.isFinite(vv.offsetTop) ? vv.offsetTop : 0;
  const kbInset = Math.max(0, Math.round(safeInner - (vv.height + offsetTop)));
  return { kbInset, vvHeight };
}

/**
 * Tracks `window.visualViewport` (`resize` / `scroll`) to maintain `--vv-kb-inset`
 * and `--vv-height` on `document.documentElement` so bottom sheets and inputs stay
 * cleanly above the iOS software keyboard and Home Indicator.
 */
export function useVisualViewportInset(active = true): VisualViewportMetrics {
  const [metrics, setMetrics] = useState<VisualViewportMetrics>(() => {
    if (typeof window === 'undefined') return { kbInset: 0, vvHeight: 0 };
    return computeVisualViewportMetrics(window.innerHeight, window.visualViewport);
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const rootStyle = document.documentElement.style;

    if (!active) {
      rootStyle.setProperty('--vv-kb-inset', '0px');
      return;
    }

    let rafId: number | null = null;
    const sync = (): void => {
      rafId = null;
      const next = computeVisualViewportMetrics(window.innerHeight, window.visualViewport);
      rootStyle.setProperty('--vv-kb-inset', `${next.kbInset}px`);
      if (next.vvHeight > 0) {
        rootStyle.setProperty('--vv-height', `${next.vvHeight}px`);
      }
      setMetrics((prev) =>
        prev.kbInset === next.kbInset && prev.vvHeight === next.vvHeight ? prev : next,
      );
    };

    const scheduleSync = (): void => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(sync);
    };

    sync();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', scheduleSync);
    vv?.addEventListener('scroll', scheduleSync);
    window.addEventListener('resize', scheduleSync);

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      vv?.removeEventListener('resize', scheduleSync);
      vv?.removeEventListener('scroll', scheduleSync);
      window.removeEventListener('resize', scheduleSync);
      rootStyle.setProperty('--vv-kb-inset', '0px');
    };
  }, [active]);

  return metrics;
}
