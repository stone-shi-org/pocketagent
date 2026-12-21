import type { HubTranscriptSearchHit } from '@pocketagent/protocol';
import type { Route } from '../hooks/useHashRoute.js';
import type { HostRecord } from '../hosts/host-status.js';
import { Icon } from '../components/Icon.js';
import { HubTranscriptSearch } from '../components/HubTranscriptSearch.js';

export interface HubTranscriptSearchPageProps {
  hosts: readonly HostRecord[];
  initialQuery?: string;
  onOpenHit: (routingHostId: string, route: Route, hit: HubTranscriptSearchHit) => void;
  onQuerySubmitted?: (query: string) => void;
  onBack?: () => void;
  onApiError: (error: unknown) => void;
  focusSignal?: number;
}

/**
 * PA-324 (Epic PA-320): Full-pane Hub chat transcript search page
 * (`#/hub/chats`), searching Coding Agent and Pocket Agent conversations across
 * every bound machine behind the Hub, with links opening each chat on its host
 * through the Hub proxy and jumping to the matched turn.
 */
export function HubTranscriptSearchPage({
  hosts,
  initialQuery,
  onOpenHit,
  onQuerySubmitted,
  onBack,
  onApiError,
  focusSignal,
}: HubTranscriptSearchPageProps): JSX.Element {
  return (
    <div
      className="hub-page hub-transcript-search-page"
      data-testid="hub-transcript-search-page"
    >
      <header className="hub-header">
        <div className="hub-header-title-row">
          {onBack && (
            <button
              type="button"
              className="round-btn plain"
              onClick={onBack}
              aria-label="Back"
              title="Back"
            >
              <Icon name="chevron-left" size={20} />
            </button>
          )}
          <div>
            <h1>Search chats</h1>
            <p className="hub-subtitle">
              Read-only search across Coding Agents and Pocket Agents on every connected machine.
              Results open each chat on its host through the Hub proxy.
            </p>
          </div>
        </div>
      </header>

      <section className="hub-section">
        <HubTranscriptSearch
          hosts={hosts}
          {...(initialQuery !== undefined ? { initialQuery } : {})}
          onOpenHit={onOpenHit}
          {...(onQuerySubmitted ? { onQuerySubmitted } : {})}
          onApiError={onApiError}
          {...(focusSignal !== undefined ? { focusSignal } : {})}
        />
      </section>
    </div>
  );
}
