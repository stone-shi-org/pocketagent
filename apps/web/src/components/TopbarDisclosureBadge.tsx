import { useEffect, useState } from 'react';
import { Icon, type IconName } from './Icon.js';

export type DisclosureVariant = 'danger' | 'warn' | 'info';

export interface DisclosureItem {
  id: string;
  variant: DisclosureVariant;
  icon: IconName;
  /** Short pill label (e.g. "Auto-approve", "Edits auto-approved", "Notes search"). */
  label: string;
  /** Full standing explanation shown in the expandable drawer and accessible labels. */
  detail: string;
}

const VARIANT_PRIORITY: Record<DisclosureVariant, number> = {
  danger: 0,
  warn: 1,
  info: 2,
};

/**
 * Sorts disclosures by severity (danger -> warn -> info) while preserving
 * caller order within the same severity, so the grouped header pill always
 * carries the highest-severity visual cue (e.g. red shield for Auto-approve).
 */
export function sortDisclosures(items: readonly DisclosureItem[]): DisclosureItem[] {
  return [...items].sort((a, b) => VARIANT_PRIORITY[a.variant] - VARIANT_PRIORITY[b.variant]);
}

interface PillProps {
  items: readonly DisclosureItem[];
  open: boolean;
  onToggle: () => void;
  drawerId?: string;
}

/**
 * Compact, grouped standing disclosure pill for session/chat headers
 * (`AgentPane`, `TerminalPage`, `PlannerChatPane`).
 *
 * Keeps standing security/behavior notices persistently visible on every visit
 * while spending minimal horizontal space: multiple active notices fold into a
 * single pill styled in the highest severity (`Auto-approve +1 ▾` on desktop,
 * collapsing to `[icon] 2 ▾` on mobile and embedded narrow panes). Tapping
 * toggles `<DisclosureDrawer>` directly below the header so explanations never
 * clip off-screen on mobile.
 */
export function DisclosurePillButton({ items, open, onToggle, drawerId }: PillProps): JSX.Element | null {
  if (items.length === 0) return null;

  const sorted = sortDisclosures(items);
  const primary = sorted[0]!;
  const extraCount = sorted.length - 1;
  const fullSummary = sorted.map((item) => `${item.label}: ${item.detail}`).join(' · ');
  const hoverTitle = sorted.map((item) => `${item.label} — ${item.detail}`).join('\n');

  return (
    <button
      type="button"
      className={`disclosure-pill disclosure-pill--${primary.variant}${open ? ' open' : ''}`}
      aria-label={fullSummary}
      aria-expanded={open}
      aria-controls={drawerId}
      title={hoverTitle}
      onClick={onToggle}
    >
      <Icon name={primary.icon} size={12} />
      <span className="disclosure-pill-label">{primary.label}</span>
      {extraCount > 0 && (
        <>
          <span className="disclosure-pill-more" aria-hidden="true">
            +{extraCount}
          </span>
          <span className="disclosure-pill-total" aria-hidden="true">
            {sorted.length}
          </span>
        </>
      )}
      <Icon name="chevron-down" size={11} className="disclosure-pill-chev" />
    </button>
  );
}

interface DrawerProps {
  items: readonly DisclosureItem[];
  open: boolean;
  onClose: () => void;
  id?: string;
}

/**
 * Expandable panel rendered directly below the topbar when the user taps
 * `<DisclosurePillButton>`. Lists every active disclosure with its severity
 * accent and full explanation.
 */
export function DisclosureDrawer({ items, open, onClose, id }: DrawerProps): JSX.Element | null {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open || items.length === 0) return null;
  const sorted = sortDisclosures(items);

  return (
    <div
      id={id}
      className="disclosure-drawer"
      role="region"
      aria-label={sorted.length === 1 ? 'Active notice' : `Active notices (${sorted.length})`}
    >
      <div className="disclosure-drawer-head">
        <span className="disclosure-drawer-heading">
          {sorted.length === 1 ? 'Active notice' : `Active notices (${sorted.length})`}
        </span>
        <button
          type="button"
          className="disclosure-drawer-close"
          onClick={onClose}
          aria-label="Close notices"
          title="Close"
        >
          <Icon name="close" size={13} />
        </button>
      </div>
      <ul className="disclosure-drawer-list">
        {sorted.map((item) => (
          <li key={item.id} className={`disclosure-drawer-item disclosure-drawer-item--${item.variant}`}>
            <div className="disclosure-drawer-title">
              <span className={`disclosure-drawer-tag disclosure-drawer-tag--${item.variant}`}>
                <Icon name={item.icon} size={12} />
                <span>{item.label}</span>
              </span>
            </div>
            <p className="disclosure-drawer-detail">{item.detail}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}

interface LegacyProps {
  variant: DisclosureVariant;
  icon: IconName;
  label: string;
  tooltip: string;
  /** Keep the text label visible on narrow screens instead of collapsing to icon-only. */
  keepLabel?: boolean;
}

/**
 * Single standalone disclosure badge with an inline hover/tap tooltip. Kept
 * for isolated call sites and tests; session/chat headers prefer the grouped
 * `<DisclosurePillButton>` + `<DisclosureDrawer>` pair above.
 */
export function TopbarDisclosureBadge({
  variant,
  icon,
  label,
  tooltip,
  keepLabel = false,
}: LegacyProps): JSX.Element {
  const [open, setOpen] = useState(false);

  return (
    <button
      type="button"
      className={`topbar-badge topbar-badge--${variant}${keepLabel ? ' topbar-badge--keep-label' : ''}${open ? ' open' : ''}`}
      aria-label={`${label}: ${tooltip}`}
      aria-expanded={open}
      onClick={() => setOpen((v) => !v)}
      onBlur={() => setOpen(false)}
      onKeyDown={(e) => {
        if (e.key === 'Escape') setOpen(false);
      }}
    >
      <Icon name={icon} size={13} />
      <span className="topbar-badge-label">{label}</span>
      <span className="topbar-badge-tooltip" role="tooltip">
        {tooltip}
      </span>
    </button>
  );
}
