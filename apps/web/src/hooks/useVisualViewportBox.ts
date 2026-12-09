import { useEffect, useState } from 'react';

export interface VisualViewportBox {
  top: number;
  height: number;
}

export interface VisualViewportMetrics {
  height: number;
  offsetTop: number;
  scale?: number;
}

/**
 * Compute the fixed overlay box covering a phone's visible area when the soft
 * keyboard shrinks the visual viewport without shrinking `100dvh` (iOS Safari
 * ignores `interactive-widget=resizes-content`). Returns `null` when nothing
 * covers the layout viewport so normal CSS height stays untouched.
 */
export function computeVisualViewportBox(
  vv: VisualViewportMetrics | null | undefined,
  innerHeight: number,
): VisualViewportBox | null {
  if (!vv) return null;
  // Ignore pinch-zoomed viewports where visualViewport shrinks due to zoom
  // rather than an on-screen keyboard.
  if (typeof vv.scale === 'number' && Math.abs(vv.scale - 1) > 0.05) return null;
  const covered = vv.height < innerHeight - 1 || vv.offsetTop > 0;
  if (!covered) return null;
  return {
    top: Math.max(0, Math.round(vv.offsetTop)),
    height: Math.max(0, Math.round(vv.height)),
  };
}

/** A phone's visible area while its keyboard is up — iOS shrinks only the visual viewport. */
export function useVisualViewportBox(enabled: boolean): VisualViewportBox | null {
  const [box, setBox] = useState<VisualViewportBox | null>(null);
  useEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    if (!enabled || !vv) {
      setBox(null);
      return;
    }
    const update = (): void => {
      const next = computeVisualViewportBox(vv, window.innerHeight);
      setBox((prev) => {
        if (prev === next) return prev;
        if (prev && next && prev.top === next.top && prev.height === next.height) return prev;
        return next;
      });
    };
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [enabled]);
  return box;
}
