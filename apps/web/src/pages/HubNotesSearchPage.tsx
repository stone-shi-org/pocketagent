import { HubNotesSearch } from '../components/HubNotesSearch.js';
import { Icon } from '../components/Icon.js';
import type { HostRecord } from '../hosts/host-status.js';

interface Props {
  hosts: readonly HostRecord[];
  initialQuery?: string;
  onOpenNote: (routingHostId: string, vaultId: string, notePath: string) => void;
  onQuerySubmitted?: (query: string) => void;
  onBack?: () => void;
  onApiError: (error: unknown) => void;
}

/**
 * PA-196 (Notes 9): Full-pane Hub search page (`#/hub/notes`), searching
 * Notes vaults across every bound machine behind the Hub, grouped by host,
 * with links opening each note on its host through the Hub proxy.
 */
export function HubNotesSearchPage({
  hosts,
  initialQuery,
  onOpenNote,
  onQuerySubmitted,
  onBack,
  onApiError,
}: Props): JSX.Element {
  return (
    <div className="hub-page hub-notes-search-page">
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
            <h1>Search notes</h1>
            <p className="hub-subtitle">
              Read-only search across Notes vaults on every connected machine. Results open each note on its host through the Hub proxy.
            </p>
          </div>
        </div>
      </header>

      <section className="hub-section">
        <HubNotesSearch
          hosts={hosts}
          {...(initialQuery !== undefined ? { initialQuery } : {})}
          onOpenNote={onOpenNote}
          {...(onQuerySubmitted ? { onQuerySubmitted } : {})}
          onApiError={onApiError}
        />
      </section>
    </div>
  );
}
