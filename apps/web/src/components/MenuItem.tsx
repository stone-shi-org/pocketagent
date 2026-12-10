/**
 * PA-204 (Notes v2): Shared single-line menu item and divider primitives.
 *
 * Keeps label and optional stateful value in separate elements so CSS renders
 * them on one non-wrapping row (label left, dim value right) with clean ellipsis
 * truncation when constrained by narrow viewports.
 */

export interface MenuItemProps {
  label: string;
  /** Optional dim right-aligned current value for stateful items (e.g. "Off", "Keyword"). */
  value?: string;
  danger?: boolean;
  disabled?: boolean;
  href?: string;
  target?: string;
  rel?: string;
  title?: string;
  onClick?: (e: React.MouseEvent<HTMLElement>) => void;
  onAuxClick?: (e: React.MouseEvent<HTMLElement>) => void;
  onMouseDown?: (e: React.MouseEvent<HTMLElement>) => void;
}

export function MenuItem({
  label,
  value,
  danger = false,
  disabled = false,
  href,
  target,
  rel,
  title,
  onClick,
  onAuxClick,
  onMouseDown,
}: MenuItemProps): JSX.Element {
  const className = `menu-item${danger ? ' danger' : ''}`;
  const content = (
    <>
      <span className="menu-item-label">{label}</span>
      {value !== undefined && <span className="menu-item-value">{value}</span>}
    </>
  );

  if (href) {
    return (
      <a
        role="menuitem"
        className={className}
        href={href}
        target={target}
        rel={rel}
        title={title}
        onClick={onClick}
        onAuxClick={onAuxClick}
        onMouseDown={onMouseDown}
      >
        {content}
      </a>
    );
  }

  return (
    <button
      type="button"
      role="menuitem"
      className={className}
      disabled={disabled}
      title={title}
      onClick={onClick}
      onAuxClick={onAuxClick}
      onMouseDown={onMouseDown}
    >
      {content}
    </button>
  );
}

export function MenuSeparator(): JSX.Element {
  return <div className="menu-separator" role="separator" />;
}
