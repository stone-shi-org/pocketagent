import { useMemo, useState } from 'react';
import { parseMindMap } from '@pocketagent/protocol';
import type { NoteRenderContext } from '../agent/markdown.js';
import { useHostApi } from '../hosts/HostContext.js';
import type { BlockViewComponentProps } from '../notes/view-registry.js';
import { MindMapCanvas } from './MindMapCanvas.js';

/**
 * PA-208 (Notes v2 6): Read-only fenced code block view for `mindmap` and
 * `markmap` code fences anywhere in a Markdown note.
 */
export default function MindMapBlockView({
  vaultId,
  path,
  language,
  source,
  entries,
  onNavigateNote,
}: BlockViewComponentProps): JSX.Element {
  const api = useHostApi();
  const [showSource, setShowSource] = useState(false);

  const parsed = useMemo(
    () =>
      parseMindMap(source, {
        ignoreFrontmatter: true,
        fallbackTitle: language || 'Mind Map',
      }),
    [language, source],
  );

  const noteRenderContext = useMemo<NoteRenderContext>(
    () => ({
      entries: entries ?? [],
      sourcePath: path,
      resolveDownloadUrl: (relPath, inline) => api.docWorkspaceFileDownloadUrl(vaultId, relPath, inline),
    }),
    [api, entries, path, vaultId],
  );

  if (!parsed.hasTree || !parsed.root) {
    return (
      <div className="mm-block-card mm-block-fallback" data-mindmap-block-fallback="true">
        <div className="mm-block-header">
          <span className="mm-block-lang">{language}</span>
          <span className="mm-block-note">No headings or lists found — showing source</span>
        </div>
        <pre className="mm-block-source">
          <code>{source}</code>
        </pre>
      </div>
    );
  }

  return (
    <div className="mm-block-card" data-mindmap-block-language={language}>
      {showSource ? (
        <>
          <div className="mm-block-header">
            <span className="mm-block-lang">{language}</span>
            <button
              type="button"
              className="notes-btn small"
              onClick={() => setShowSource(false)}
            >
              Mind Map
            </button>
          </div>
          <pre className="mm-block-source">
            <code>{source}</code>
          </pre>
        </>
      ) : (
        <MindMapCanvas
          parsed={parsed}
          noteRenderContext={noteRenderContext}
          editable={false}
          compact
          badge={language}
          onNavigateNote={onNavigateNote}
          extraToolbarActions={
            <button
              type="button"
              className="notes-btn small"
              onClick={() => setShowSource(true)}
            >
              Source
            </button>
          }
        />
      )}
    </div>
  );
}
