import {
  Suspense,
  type KeyboardEventHandler,
  type MouseEventHandler,
  type MutableRefObject,
  type PointerEventHandler,
  type RefObject,
} from 'react';
import {
  extractFrontmatterFormatStamp,
  extractWidgetFormatStamp,
  VAULT_CONFIG_FORMAT_ID,
  VAULT_CONFIG_SUPPORTED_VERSION,
  type DocFileEntry,
  type FormatReleaseEntry,
  type VaultConfigResponse,
} from '@pocketagent/protocol';
import {
  FormatCompatibilityGate,
  NeedsNewerVersionCard,
  NewerVersionNotice,
} from './FormatVersionNotices.js';
import { NoteViewErrorBoundary } from './NoteViewErrorBoundary.js';
import { isChunkLoadError, reportClientError } from '../api/client-errors.js';
import type {
  BlockViewRegistration,
  NoteViewComponentProps,
  NoteViewRegistration,
  NoteViewRegistry,
  VirtualViewComponentProps,
  VirtualViewRegistration,
} from '../notes/view-registry.js';

/**
 * PA-203 (Notes v2 Foundation): Shared host components connecting
 * `NoteViewRegistry`, `NoteViewErrorBoundary`, `FormatCompatibilityGate`, and
 * `vault.json` status banners to `NotesVaultPage`.
 */

export interface VaultConfigStatusBannerProps {
  vaultConfig: VaultConfigResponse | null;
  releases?: readonly FormatReleaseEntry[];
}

export function VaultConfigStatusBanner({
  vaultConfig,
  releases,
}: VaultConfigStatusBannerProps): JSX.Element | null {
  if (!vaultConfig) return null;

  if (vaultConfig.malformed) {
    return (
      <div className="notes-config-banner malformed" role="alert" data-vault-config-status="malformed">
        <div className="notes-config-banner-text">
          <strong>Vault config malformed (read-only)</strong>
          <span>
            {vaultConfig.error ?? '.pocketagent-notes/vault.json could not be parsed.'} It will not be
            overwritten automatically.
          </span>
        </div>
      </div>
    );
  }

  if (vaultConfig.tier === 'refuse') {
    return (
      <div className="notes-config-banner refuse" data-vault-config-status="refuse">
        <NeedsNewerVersionCard
          formatId={VAULT_CONFIG_FORMAT_ID}
          requiredVersion={vaultConfig.requiredFormatVersion ?? vaultConfig.config.minReaderVersion}
          rawSource={vaultConfig.raw}
          subject="Vault config (.pocketagent-notes/vault.json)"
          releases={releases}
          compact
        />
      </div>
    );
  }

  if (vaultConfig.tier === 'notice') {
    return (
      <div className="notes-config-banner notice" data-vault-config-status="notice">
        <NewerVersionNotice
          formatId={VAULT_CONFIG_FORMAT_ID}
          writtenVersion={vaultConfig.config.formatVersion}
          supportedVersion={VAULT_CONFIG_SUPPORTED_VERSION}
          subject="Vault config (.pocketagent-notes/vault.json)"
          compact
        />
      </div>
    );
  }

  return null;
}

export interface RegisteredNoteViewHostProps {
  registry: NoteViewRegistry;
  registration: NoteViewRegistration;
  viewProps: NoteViewComponentProps;
  fallbackMarkdownHtml: string;
  onShowMarkdown: () => void;
  onShowSource: () => void;
}

export function RegisteredNoteViewHost({
  registry,
  registration,
  viewProps,
  fallbackMarkdownHtml,
  onShowMarkdown,
  onShowSource,
}: RegisteredNoteViewHostProps): JSX.Element {
  const ViewComponent = registry.getNoteComponent(registration);
  const stamp = registration.formatVersion
    ? extractFrontmatterFormatStamp(
        viewProps.frontmatter.raw,
        registration.formatVersion.frontmatterKey,
      )
    : null;

  const renderedView = (
    <NoteViewErrorBoundary
      viewLabel={registration.label}
      resetKey={`${registration.id}:${viewProps.path}:${viewProps.version}`}
      fallbackMarkdownHtml={fallbackMarkdownHtml}
      fallbackRaw={viewProps.content}
      onShowSource={onShowSource}
      onError={(error, info) =>
        reportClientError({
          kind: isChunkLoadError(error) ? 'chunk_load_error' : 'react_error',
          message: error.message || error.name || 'Note view render error',
          name: error.name || 'Error',
          stack: error.stack ?? null,
          componentStack: info.componentStack ?? null,
          boundary: `note-view:${registration.id}`,
        })
      }
    >
      <Suspense fallback={<div className="spinner">Loading {registration.label}…</div>}>
        <ViewComponent
          {...viewProps}
          onShowMarkdown={onShowMarkdown}
          onShowSource={onShowSource}
        />
      </Suspense>
    </NoteViewErrorBoundary>
  );

  const fullBleed = Boolean(registration.fullBleed);

  return (
    <div
      className={`notes-custom-view-host${fullBleed ? ' notes-custom-view-host--fullbleed' : ''}`}
      data-note-view-id={registration.id}
      data-full-bleed={fullBleed ? 'true' : undefined}
    >
      {!fullBleed && (
        <div className="notes-custom-view-bar">
          <span className="notes-custom-view-label">{registration.label}</span>
          <div className="notes-custom-view-actions" role="group" aria-label="View mode">
            <button type="button" className="notes-btn small active" aria-pressed="true">
              {registration.label}
            </button>
            <button type="button" className="notes-btn small" onClick={onShowMarkdown}>
              Markdown
            </button>
            <button type="button" className="notes-btn small" onClick={onShowSource}>
              Source
            </button>
          </div>
        </div>
      )}
      {registration.formatVersion && stamp ? (
        <FormatCompatibilityGate
          formatId={registration.formatVersion.formatId}
          supportedVersion={registration.formatVersion.supportedVersion}
          writtenVersion={stamp.v}
          minReaderVersion={stamp.min}
          rawSource={viewProps.content}
          subject={registration.label}
          releases={registration.formatVersion.releases}
          onShowSource={onShowSource}
        >
          {renderedView}
        </FormatCompatibilityGate>
      ) : (
        renderedView
      )}
    </div>
  );
}

export interface RegisteredVirtualViewHostProps {
  registry: NoteViewRegistry;
  registration: VirtualViewRegistration;
  viewProps: VirtualViewComponentProps;
}

/**
 * PA-207: Mounts a registered virtual vault view (e.g. `#/notes/<vaultId>/calendar`)
 * lazily behind `NoteViewErrorBoundary` so a render error never crashes the vault shell.
 */
export function RegisteredVirtualViewHost({
  registry,
  registration,
  viewProps,
}: RegisteredVirtualViewHostProps): JSX.Element {
  const ViewComponent = registry.getVirtualComponent(registration);
  return (
    <div className="notes-virtual-view-host" data-virtual-view-id={registration.id}>
      <NoteViewErrorBoundary
        viewLabel={registration.label}
        resetKey={`${registration.id}:${viewProps.vaultId}:${viewProps.refreshNonce}`}
        onError={(error, info) =>
          reportClientError({
            kind: isChunkLoadError(error) ? 'chunk_load_error' : 'react_error',
            message: error.message || error.name || 'Virtual note view render error',
            name: error.name || 'Error',
            stack: error.stack ?? null,
            componentStack: info.componentStack ?? null,
            boundary: `note-virtual:${registration.id}`,
          })
        }
      >
        <Suspense fallback={<div className="spinner">Loading {registration.label}…</div>}>
          <ViewComponent {...viewProps} />
        </Suspense>
      </NoteViewErrorBoundary>
    </div>
  );
}

export interface RegisteredBlockViewHostProps {
  registry: NoteViewRegistry;
  registration: BlockViewRegistration;
  vaultId: string;
  path: string;
  language: string;
  source: string;
  rawFence: string;
  startLine: number;
  /** Optional 1-based line number in the full note (including frontmatter) for mode-switch sync. */
  sourceLine?: number;
  vaultConfig: VaultConfigResponse | null;
  entries?: readonly DocFileEntry[];
  fallbackMarkdownHtml: string;
  onNavigateNote?: (targetPath: string, heading?: string, opts?: { newTab?: boolean }) => void;
}

export function RegisteredBlockViewHost({
  registry,
  registration,
  vaultId,
  path,
  language,
  source,
  rawFence,
  startLine,
  sourceLine,
  vaultConfig,
  entries,
  fallbackMarkdownHtml,
  onNavigateNote,
}: RegisteredBlockViewHostProps): JSX.Element {
  const BlockComponent = registry.getBlockComponent(registration);
  const stamp = registration.formatVersion ? extractWidgetFormatStamp(source) : null;

  const renderedBlock = (
    <NoteViewErrorBoundary
      viewLabel={registration.label}
      resetKey={`${registration.id}:${path}:${startLine}:${source}`}
      fallbackMarkdownHtml={fallbackMarkdownHtml}
      fallbackRaw={rawFence}
      compact
      onError={(error, info) =>
        reportClientError({
          kind: isChunkLoadError(error) ? 'chunk_load_error' : 'react_error',
          message: error.message || error.name || 'Note block render error',
          name: error.name || 'Error',
          stack: error.stack ?? null,
          componentStack: info.componentStack ?? null,
          boundary: `note-block:${registration.id}`,
        })
      }
    >
      <Suspense fallback={<div className="notes-block-loading">Loading {registration.label}…</div>}>
        <BlockComponent
          vaultId={vaultId}
          path={path}
          language={language}
          source={source}
          rawFence={rawFence}
          startLine={startLine}
          vaultConfig={vaultConfig}
          entries={entries}
          onNavigateNote={onNavigateNote}
        />
      </Suspense>
    </NoteViewErrorBoundary>
  );

  return (
    <div
      className="notes-block-view-host"
      data-block-view-id={registration.id}
      data-block-language={language}
      data-source-line={sourceLine ?? startLine}
    >
      {registration.formatVersion && stamp ? (
        <FormatCompatibilityGate
          formatId={registration.formatVersion.formatId}
          supportedVersion={registration.formatVersion.supportedVersion}
          writtenVersion={stamp.v}
          minReaderVersion={stamp.min}
          rawSource={rawFence}
          subject={registration.label}
          releases={registration.formatVersion.releases}
          compact
        >
          {renderedBlock}
        </FormatCompatibilityGate>
      ) : (
        renderedBlock
      )}
    </div>
  );
}

export interface NoteReadContentProps {
  registry: NoteViewRegistry;
  vaultId: string;
  path: string;
  markdownBody: string;
  /** 1-based line number in the full note where `markdownBody` begins (1 without frontmatter). */
  bodyStartLine?: number;
  renderedFullHtml: string;
  renderMarkdownHtml: (markdown: string, sourceLineOffset?: number) => string;
  vaultConfig: VaultConfigResponse | null;
  entries?: readonly DocFileEntry[];
  articleRef?: RefObject<HTMLElement> | MutableRefObject<HTMLElement | null>;
  onArticleClick?: MouseEventHandler<HTMLElement>;
  onArticleAuxClick?: MouseEventHandler<HTMLElement>;
  onArticleMouseDown?: MouseEventHandler<HTMLElement>;
  onArticleKeyDown?: KeyboardEventHandler<HTMLElement>;
  onArticlePointerOver?: PointerEventHandler<HTMLElement>;
  onArticlePointerOut?: PointerEventHandler<HTMLElement>;
  onMouseUp?: MouseEventHandler<HTMLElement>;
  onKeyUp?: KeyboardEventHandler<HTMLElement>;
  onNavigateNote?: (targetPath: string, heading?: string, opts?: { newTab?: boolean }) => void;
}

/**
 * Renders a Markdown note's body in Read mode.
 *
 * Uses the single-`<article>` fast path when no fenced code blocks match the
 * view registry, and splits into interleaved Markdown + per-block error-bounded
 * custom views when registered fenced-block views are present.
 */
export function NoteReadContent({
  registry,
  vaultId,
  path,
  markdownBody,
  bodyStartLine = 1,
  renderedFullHtml,
  renderMarkdownHtml,
  vaultConfig,
  entries,
  articleRef,
  onArticleClick,
  onArticleAuxClick,
  onArticleMouseDown,
  onArticleKeyDown,
  onArticlePointerOver,
  onArticlePointerOut,
  onMouseUp,
  onKeyUp,
  onNavigateNote,
}: NoteReadContentProps): JSX.Element {
  const segments = registry.splitMarkdownByRegisteredBlocks(markdownBody);

  if (!segments) {
    return (
      <article
        ref={articleRef}
        className="notes-reader answer"
        onClick={onArticleClick}
        onAuxClick={onArticleAuxClick}
        onMouseDown={onArticleMouseDown}
        onKeyDown={onArticleKeyDown}
        onPointerOver={onArticlePointerOver}
        onPointerOut={onArticlePointerOut}
        onMouseUp={onMouseUp}
        onKeyUp={onKeyUp}
        dangerouslySetInnerHTML={{ __html: renderedFullHtml }}
      />
    );
  }

  return (
    <article
      ref={articleRef}
      className="notes-reader answer"
      onClick={onArticleClick}
      onAuxClick={onArticleAuxClick}
      onMouseDown={onArticleMouseDown}
      onMouseUp={onMouseUp}
      onKeyUp={onKeyUp}
    >
      {segments.map((seg, idx) =>
        seg.kind === 'markdown' ? (
          <div
            key={`md-${idx}`}
            className="notes-reader-segment"
            dangerouslySetInnerHTML={{
              __html: renderMarkdownHtml(seg.source, bodyStartLine + seg.startLine - 1),
            }}
          />
        ) : (
          <RegisteredBlockViewHost
            key={`blk-${seg.registration.id}-${seg.startLine}-${idx}`}
            registry={registry}
            registration={seg.registration}
            vaultId={vaultId}
            path={path}
            language={seg.language}
            source={seg.source}
            rawFence={seg.rawFence}
            startLine={seg.startLine}
            sourceLine={bodyStartLine + seg.startLine - 1}
            vaultConfig={vaultConfig}
            entries={entries}
            fallbackMarkdownHtml={renderMarkdownHtml(seg.rawFence, bodyStartLine + seg.startLine - 1)}
            onNavigateNote={onNavigateNote}
          />
        ),
      )}
    </article>
  );
}
