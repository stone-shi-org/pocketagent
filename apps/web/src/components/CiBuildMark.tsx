import { CI_BUILD_STATE_LABELS, type CiBuildState } from '@pocketagent/protocol';

export interface CiBuildMarkProps {
  state: CiBuildState;
  /** True when the build finished and has not been seen yet (renders corner pip). */
  unseen?: boolean;
  /** Accessible label override; always paired with `role="img"`, `aria-label`, and `title`. */
  label?: string;
  /** Visual scale: `sm` for chat rows & summary strip, `md` for Live Panel rows. */
  size?: 'sm' | 'md';
  /** When true, marks the indicator decorative (only when adjacent text already carries the full label). */
  decorative?: boolean;
  className?: string;
}

/**
 * PA-257 / PA-259: Shape-coded CI build status marker.
 *
 * Shape carries the meaning so colour is never the only signal:
 * - `passed`:    ▲ green filled
 * - `failed`:    ▼ red filled
 * - `running`:   ▶ blue filled, pulsing (respects `prefers-reduced-motion`)
 * - `queued` /
 *   `waiting`:   △ hollow outline
 * - `cancelled` /
 *   `no-build`:  ◆ grey filled diamond
 *
 * When `unseen` is true, a blue pip sits just off the marker's top-right
 * corner — never on top of the glyph.
 */
export function CiBuildMark({
  state,
  unseen = false,
  label,
  size = 'md',
  decorative = false,
  className,
}: CiBuildMarkProps): JSX.Element {
  const baseLabel = label ?? CI_BUILD_STATE_LABELS[state];
  const fullLabel = unseen && !baseLabel.toLowerCase().includes('unseen')
    ? `${baseLabel} (unseen)`
    : baseLabel;

  const shapeVariant = shapeVariantFor(state);
  const px = size === 'sm' ? 10 : 12;
  const classes = [
    'ci-build-mark',
    `ci-build-mark--${shapeVariant}`,
    `ci-build-mark--${size}`,
    state === 'running' ? 'is-pulsing' : '',
    unseen ? 'is-unseen' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span
      className={classes}
      data-ci-state={state}
      data-ci-shape={shapeVariant}
      data-ci-unseen={unseen ? 'true' : undefined}
      {...(decorative
        ? { 'aria-hidden': true }
        : { role: 'img', 'aria-label': fullLabel, title: fullLabel })}
    >
      <svg
        className="ci-build-mark-svg"
        width={px}
        height={px}
        viewBox="0 0 12 12"
        aria-hidden="true"
        focusable="false"
      >
        {renderShape(shapeVariant)}
      </svg>
      {unseen && <span className="ci-build-mark-pip" aria-hidden="true" />}
    </span>
  );
}

type ShapeVariant = 'passed' | 'failed' | 'running' | 'pending' | 'neutral';

function shapeVariantFor(state: CiBuildState): ShapeVariant {
  switch (state) {
    case 'passed':
      return 'passed';
    case 'failed':
      return 'failed';
    case 'running':
      return 'running';
    case 'queued':
    case 'waiting':
      return 'pending';
    case 'cancelled':
    case 'no-build':
      return 'neutral';
  }
}

function renderShape(variant: ShapeVariant): JSX.Element {
  switch (variant) {
    case 'passed':
      // ▲ filled upward triangle
      return <polygon points="6,1.5 11,10.5 1,10.5" fill="currentColor" />;
    case 'failed':
      // ▼ filled downward triangle
      return <polygon points="1,1.5 11,1.5 6,10.5" fill="currentColor" />;
    case 'running':
      // ▶ filled right-pointing triangle
      return <polygon points="2,1.2 10.8,6 2,10.8" fill="currentColor" />;
    case 'pending':
      // △ hollow upward triangle (transparent interior works on any surface)
      return (
        <polygon
          points="6,1.8 10.6,10.2 1.4,10.2"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.5}
          strokeLinejoin="round"
        />
      );
    case 'neutral':
      // ◆ filled diamond
      return <polygon points="6,1.2 10.8,6 6,10.8 1.2,6" fill="currentColor" />;
  }
}
