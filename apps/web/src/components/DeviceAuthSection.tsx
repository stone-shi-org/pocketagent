import { useMemo, useState } from 'react';
import type { DeviceAuthPendingInfo } from '@pocketagent/protocol';
import { copyText } from '../agent/clipboard.js';
import { buildQrSvgPath, encodeQrCode } from '../agent/qr-code.js';
import {
  buildQrPairingUri,
  defaultPairingLabelForOrigin,
  MAX_QR_PAIRING_LABEL_CODEPOINTS,
} from '../agent/qr-pairing.js';
import { ApproveDevicePanel } from './ApproveDevicePanel.js';
import { Icon } from './Icon.js';

interface Props {
  onApiError: (error: unknown) => void;
  /** Whether this bundle is served by a Hub or directly by a backend. */
  scope?: 'server' | 'hub';
  /** Called after a device sign-in request is approved so sibling session lists can refresh. */
  onApproved?: () => void;
  /** Optional override for the pairing origin (primarily for SSR / unit tests). */
  originOverride?: string;
  /** Initial server label included in the zero-secret QR code. */
  defaultLabel?: string;
  /** Whether the PA-224 approval code input panel is expanded initially (default true). */
  defaultShowApprovalInput?: boolean;
  /** Test seam forwarded to `ApproveDevicePanel` for SSR rendering without jsdom. */
  pendingOverride?: DeviceAuthPendingInfo | null;
}

/**
 * PA-357 / PA-224: Zero-secret QR code pairing paired with the PA-224 Device Auth
 * approval panel (`Settings → Approve a device` & `Hub → Approve a device`).
 *
 * Strict zero-secret QR invariant:
 * - Renders an inline SVG QR encoding ONLY
 *   `pocketagent://pair?url=<encoded_origin>&name=<optional_label>`.
 * - Never reads or embeds master tokens, bearer credentials, or session cookies.
 * - Authentication always completes via the short PA-224 verification code entered
 *   into `ApproveDevicePanel` alongside the QR code.
 */
export function DeviceAuthSection({
  onApiError,
  scope = 'server',
  onApproved,
  originOverride,
  defaultLabel,
  defaultShowApprovalInput = true,
  pendingOverride = null,
}: Props): JSX.Element {
  const resolvedOrigin = useMemo(() => {
    if (originOverride) return originOverride;
    if (typeof window !== 'undefined' && window.location?.origin) {
      return window.location.origin;
    }
    return '';
  }, [originOverride]);

  const [label, setLabel] = useState<string>(
    () => defaultLabel ?? defaultPairingLabelForOrigin(resolvedOrigin, scope),
  );
  const [showApprovalInput, setShowApprovalInput] = useState<boolean>(defaultShowApprovalInput);
  const [copiedUri, setCopiedUri] = useState(false);

  const pairingUri = useMemo(
    () => (resolvedOrigin ? buildQrPairingUri({ origin: resolvedOrigin, name: label }) : null),
    [resolvedOrigin, label],
  );

  const qrSvg = useMemo(() => {
    if (!pairingUri) return null;
    try {
      const matrix = encodeQrCode(pairingUri);
      return buildQrSvgPath(matrix, 4);
    } catch {
      return null;
    }
  }, [pairingUri]);

  async function handleCopyUri(): Promise<void> {
    if (!pairingUri) return;
    const ok = await copyText(pairingUri);
    if (ok) {
      setCopiedUri(true);
      window.setTimeout(() => setCopiedUri(false), 1800);
    }
  }

  return (
    <div className="device-auth-section" data-testid="device-auth-section">
      {pairingUri && qrSvg && (
        <div className="device-qr-card" data-testid="device-qr-pairing-card">
          <div className="device-qr-visual">
            <svg
              className="device-qr-svg"
              viewBox={`0 0 ${qrSvg.viewBoxSize} ${qrSvg.viewBoxSize}`}
              width={168}
              height={168}
              role="img"
              aria-label={`QR code to pair PocketAgent iOS with ${resolvedOrigin}`}
              shapeRendering="crispEdges"
            >
              <rect width={qrSvg.viewBoxSize} height={qrSvg.viewBoxSize} fill="var(--bg)" />
              <path d={qrSvg.pathData} fill="var(--text)" />
            </svg>
          </div>

          <div className="device-qr-body">
            <div className="device-qr-head">
              <Icon name="qr-code" size={16} />
              <strong>Pair iPhone or iPad via QR</strong>
              <span className="settings-badge">Zero secrets in QR</span>
            </div>
            <p className="transport-hint" style={{ margin: '4px 0 10px' }}>
              In the PocketAgent iOS/iPadOS app, tap <strong>Scan QR from Desktop</strong>. The QR
              contains only this {scope === 'hub' ? 'Hub' : 'server'} URL and optional label — never
              a token or cookie. After scanning, enter the 8-character code shown on your phone below.
            </p>

            <div className="device-qr-controls">
              <label className="device-qr-label-field">
                <span className="device-qr-field-caption">Optional label</span>
                <input
                  type="text"
                  className="settings-input"
                  value={label}
                  maxLength={MAX_QR_PAIRING_LABEL_CODEPOINTS}
                  placeholder={scope === 'hub' ? 'Home Hub' : 'My Server'}
                  onChange={(e) => setLabel(e.target.value)}
                />
              </label>

              <div className="device-qr-actions">
                <button type="button" className="planner-btn" onClick={() => void handleCopyUri()}>
                  <Icon name={copiedUri ? 'check' : 'copy'} size={14} />
                  <span>{copiedUri ? 'Copied link' : 'Copy pairing link'}</span>
                </button>
                <button
                  type="button"
                  className="planner-btn"
                  aria-expanded={showApprovalInput}
                  onClick={() => setShowApprovalInput((open) => !open)}
                >
                  <Icon name="laptop" size={14} />
                  <span>{showApprovalInput ? 'Hide code approval' : 'Approve a device code'}</span>
                </button>
              </div>
            </div>

            <code className="device-qr-uri" data-testid="device-qr-uri">
              {pairingUri}
            </code>
          </div>
        </div>
      )}

      {showApprovalInput && (
        <ApproveDevicePanel
          onApiError={onApiError}
          scope={scope}
          onApproved={onApproved}
          pendingOverride={pendingOverride}
        />
      )}
    </div>
  );
}
