import type { TranscriptSearchHit } from '@pocketagent/protocol';
import type { Route } from '../hooks/useHashRoute.js';
import { Icon } from '../components/Icon.js';
import {
  TranscriptSearch,
  type TranscriptSearchProjectOption,
  type TranscriptSearchWorkspaceOption,
} from '../components/TranscriptSearch.js';

export interface TranscriptSearchPageProps {
  initialQuery?: string;
  hostId?: string | null;
  projects?: readonly TranscriptSearchProjectOption[];
  plannerWorkspaces?: readonly TranscriptSearchWorkspaceOption[];
  onOpenHit: (route: Route, hit: TranscriptSearchHit) => void;
  onQuerySubmitted?: (query: string) => void;
  onOpenSettings?: () => void;
  onBack?: () => void;
  onApiError: (error: unknown) => void;
  focusSignal?: number;
}

/**
 * PA-323 (Epic PA-320): Standalone Chat Transcript Search page (`#/search/chats`),
 * rendered full-screen on phone (with Back button) and inside a dedicated desktop
 * tab in `DesktopShell`. Strictly separate from Notes Search (`#/hub/notes`).
 */
export function TranscriptSearchPage({
  initialQuery,
  hostId,
  projects,
  plannerWorkspaces,
  onOpenHit,
  onQuerySubmitted,
  onOpenSettings,
  onBack,
  onApiError,
  focusSignal,
}: TranscriptSearchPageProps): JSX.Element {
  return (
    <div className="transcript-search-page" data-testid="transcript-search-page">
      <header className="ts-page-header">
        <div className="ts-page-title-row">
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
          <div className="ts-page-heading">
            <h1>Search chats</h1>
            <p className="ts-page-subtitle">
              Unified search across Coding Agents and Pocket Agents on this host.
            </p>
          </div>
        </div>
      </header>

      <div className="ts-page-body">
        <TranscriptSearch
          {...(initialQuery !== undefined ? { initialQuery } : {})}
          {...(hostId !== undefined ? { hostId } : {})}
          {...(projects !== undefined ? { projects } : {})}
          {...(plannerWorkspaces !== undefined ? { plannerWorkspaces } : {})}
          onOpenHit={onOpenHit}
          {...(onQuerySubmitted ? { onQuerySubmitted } : {})}
          {...(onOpenSettings ? { onOpenSettings } : {})}
          onApiError={onApiError}
          {...(focusSignal !== undefined ? { focusSignal } : {})}
        />
      </div>
    </div>
  );
}
