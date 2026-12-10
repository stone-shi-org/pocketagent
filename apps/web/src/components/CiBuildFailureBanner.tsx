import type { AgentBuildWatch, SendCiFailureResponse } from '@pocketagent/protocol';
import { safeExternalCiUrl } from '../hosts/useCiBuilds.js';
import { CiBuildMark } from './CiBuildMark.js';

export interface CiBuildFailureBannerProps {
  /**
   * Latest CI build watch for this chat, or null when none.
   * Renders ONLY when `watch.state === 'failed'` — never on passing,
   * running, queued, waiting, cancelled, or no-build items.
   */
  watch: AgentBuildWatch | null;
  sending?: boolean;
  result?: SendCiFailureResponse | null;
  error?: string | null;
  onSendFailure: (watch: AgentBuildWatch) => void;
  onDismissResult?: () => void;
  onDismissError?: () => void;
}

/**
 * PA-262: In-chat failed CI build banner with an explicit human-pressed
 * "Send failure to agent" button.
 *
 * Pure presentational component (no network calls, no module-level `api`
 * singleton) so it works identically in coding sessions, saved transcripts,
 * Pocket Agent chats, and `renderToStaticMarkup` tests.
 */
export function CiBuildFailureBanner({
  watch,
  sending = false,
  result = null,
  error = null,
  onSendFailure,
  onDismissResult,
  onDismissError,
}: CiBuildFailureBannerProps): JSX.Element | null {
  if (!watch || watch.state !== 'failed') return null;

  const buildKey = watch.primaryBuildKey ?? watch.repoName;
  const extraPlans = Math.max(0, watch.builds.length - 1);
  const ciHref = safeExternalCiUrl(watch.primaryCiUrl);

  return (
    <div
      className="ci-failure-banner"
      role="region"
      aria-label="Failed CI build"
      data-ci-failure-banner-watch-id={watch.id}
      data-build-state={watch.state}
    >
      <div className="ci-failure-banner-top">
        <span className="ci-failure-banner-info">
          <CiBuildMark state="failed" unseen={watch.unseen} size="sm" />
          <span className="ci-failure-banner-key">{buildKey}</span>
          {extraPlans > 0 && <span className="agent-status-build-extra">+{extraPlans}</span>}
          <span className="ci-failure-banner-branch">{watch.branch}</span>
          <span className="ci-failure-banner-label">build failed</span>
          {ciHref && (
            <a
              className="agent-status-build-ext"
              href={ciHref}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`Open ${buildKey} in CI`}
              title={`Open ${buildKey} in CI`}
            >
              ↗
            </a>
          )}
        </span>
        <button
          type="button"
          className="ci-send-failure-btn"
          data-send-failure-watch-id={watch.id}
          disabled={sending}
          onClick={() => onSendFailure(watch)}
        >
          {sending ? 'Sending…' : 'Send failure to agent'}
        </button>
      </div>
      {result && (
        <div className="ci-failure-banner-feedback" role="status">
          <span>
            {result.delivery === 'queued'
              ? `Queued failure log tail for agent${result.position ? ` (#${result.position})` : ''}.`
              : 'Sent failure log tail to agent.'}
          </span>
          {onDismissResult && (
            <button type="button" className="link-btn" onClick={onDismissResult}>
              Dismiss
            </button>
          )}
        </div>
      )}
      {error && (
        <div className="ci-failure-banner-error" role="alert">
          <span>{error}</span>
          {onDismissError && (
            <button type="button" className="link-btn" onClick={onDismissError}>
              Dismiss
            </button>
          )}
        </div>
      )}
    </div>
  );
}
