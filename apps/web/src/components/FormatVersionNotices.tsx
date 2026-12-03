import type { ReactNode } from 'react';
import {
  describeRequiredFormatRelease,
  FORMAT_RELEASES,
  readerTier,
  type FormatReleaseEntry,
  type ReaderTier,
} from '@pocketagent/protocol';

/**
 * PA-203 (Notes v2 Foundation): Shared two-version compatibility UI components.
 *
 * Used by vault.json config banners, PocketAgent-defined note views
 * (e.g. `pa-dashboard`), and PocketAgent-defined fenced widget blocks.
 */

export interface NewerVersionNoticeProps {
  formatId: string;
  writtenVersion?: string | null;
  supportedVersion?: string;
  subject?: string;
  compact?: boolean;
}

export function NewerVersionNotice({
  formatId,
  writtenVersion,
  supportedVersion,
  subject,
  compact = false,
}: NewerVersionNoticeProps): JSX.Element {
  const label = subject ?? formatId;
  const versionDetail = writtenVersion
    ? supportedVersion
      ? ` (format ${writtenVersion}, this reader supports ${supportedVersion})`
      : ` (format ${writtenVersion})`
    : '';
  return (
    <div
      className={`notes-format-notice${compact ? ' compact' : ''}`}
      role="status"
      data-format-id={formatId}
      data-reader-tier="notice"
    >
      <span className="notes-format-notice-badge">Newer format</span>
      <span className="notes-format-notice-text">
        {label} was written by a newer version{versionDetail}; some features may not show.
      </span>
    </div>
  );
}

export interface NeedsNewerVersionCardProps {
  formatId: string;
  requiredVersion: string;
  rawSource?: string | null;
  subject?: string;
  releases?: readonly FormatReleaseEntry[];
  onShowSource?: () => void;
  compact?: boolean;
}

export function NeedsNewerVersionCard({
  formatId,
  requiredVersion,
  rawSource,
  subject,
  releases = FORMAT_RELEASES,
  onShowSource,
  compact = false,
}: NeedsNewerVersionCardProps): JSX.Element {
  const requirement = describeRequiredFormatRelease(formatId, requiredVersion, releases);
  const titleSubject = subject ? `${subject} needs` : 'Needs';
  return (
    <section
      className={`notes-format-refuse-card${compact ? ' compact' : ''}`}
      role="region"
      aria-label={`${titleSubject} newer PocketAgent`}
      data-format-id={formatId}
      data-reader-tier="refuse"
    >
      <div className="notes-format-refuse-head">
        <div>
          <strong>
            {titleSubject} newer PocketAgent ({requirement.text})
          </strong>
          <p className="notes-format-refuse-desc">
            This content uses a newer format ({formatId} {requirement.formatVersion}
            {requirement.appRelease ? `, introduced in PocketAgent ${requirement.appRelease}` : ''}) that
            this version of PocketAgent cannot safely render. Showing raw text read-only.
          </p>
        </div>
        {onShowSource && (
          <button type="button" className="notes-btn small" onClick={onShowSource}>
            Source
          </button>
        )}
      </div>
      {rawSource !== null && rawSource !== undefined && (
        <pre className="notes-format-refuse-raw">
          <code>{rawSource}</code>
        </pre>
      )}
    </section>
  );
}

export interface FormatCompatibilityGateProps {
  formatId: string;
  supportedVersion: string;
  writtenVersion?: string | null;
  minReaderVersion?: string | null;
  rawSource: string;
  subject?: string;
  releases?: readonly FormatReleaseEntry[];
  compact?: boolean;
  onShowSource?: () => void;
  children: ReactNode;
}

/**
 * Evaluates `readerTier(supportedVersion, writtenVersion, minReaderVersion)`
 * and renders:
 * - `'full'`: `children`
 * - `'notice'`: `<NewerVersionNotice />` + `children`
 * - `'refuse'`: `<NeedsNewerVersionCard />` with raw source (never mounts `children`)
 */
export function FormatCompatibilityGate({
  formatId,
  supportedVersion,
  writtenVersion,
  minReaderVersion,
  rawSource,
  subject,
  releases = FORMAT_RELEASES,
  compact = false,
  onShowSource,
  children,
}: FormatCompatibilityGateProps): JSX.Element {
  const tier: ReaderTier = readerTier(supportedVersion, writtenVersion, minReaderVersion);
  if (tier === 'refuse') {
    const required =
      (minReaderVersion && minReaderVersion.trim()) ||
      (writtenVersion && writtenVersion.trim()) ||
      'unknown';
    return (
      <NeedsNewerVersionCard
        formatId={formatId}
        requiredVersion={required}
        rawSource={rawSource}
        subject={subject}
        releases={releases}
        compact={compact}
        onShowSource={onShowSource}
      />
    );
  }
  if (tier === 'notice') {
    return (
      <>
        <NewerVersionNotice
          formatId={formatId}
          writtenVersion={writtenVersion}
          supportedVersion={supportedVersion}
          subject={subject}
          compact={compact}
        />
        {children}
      </>
    );
  }
  return <>{children}</>;
}
