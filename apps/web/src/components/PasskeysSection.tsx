import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
} from '@simplewebauthn/browser';
import { PASSKEY_LABEL_MAX_LENGTH, type PasskeySummary } from '@pocketagent/protocol';
import { api, ApiError } from '../api/client.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { Icon } from './Icon.js';
import {
  detectPasskeySupport,
  isPasskeyAbortOrCancel,
  suggestPasskeyLabel,
  type PasskeySupport,
} from '../agent/passkeys.js';

interface Props {
  onApiError: (error: unknown) => void;
  /** Whether this bundle is currently served by a Hub or directly by a backend. */
  scope?: 'server' | 'hub';
  /** PA-224: jump directly to the "Approve a device" section from plain-HTTP notices. */
  onJumpToDeviceApproval?: () => void;
  /** Test seam for SSR rendering without jsdom. */
  passkeySupportOverride?: PasskeySupport;
}

/**
 * PA-225: Manage WebAuthn passkeys for the origin the browser signs into.
 *
 * Uses the origin-level `api` singleton (like `LoginPage` and `PushToggle`)
 * rather than `useHostApi()`: a passkey's RP ID is `window.location.hostname`,
 * so behind a Hub it signs you into the Hub origin and never reaches `/h/<id>/`.
 *
 * Registration requires a real browser cookie session (enforced server-side)
 * and a WebAuthn-eligible secure context (HTTPS on a domain name, or
 * `localhost`). Over plain HTTP or an IP address, this section explains the
 * constraint and points to device approval instead of rendering a broken button.
 */
export function PasskeysSection({
  onApiError,
  scope = 'server',
  onJumpToDeviceApproval,
  passkeySupportOverride,
}: Props): JSX.Element {
  const [passkeys, setPasskeys] = useState<PasskeySummary[] | null>(null);
  const [label, setLabel] = useState(() => suggestPasskeyLabel());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [confirming, setConfirming] = useState<PasskeySummary | null>(null);

  const support = useMemo(
    () => passkeySupportOverride ?? detectPasskeySupport(),
    [passkeySupportOverride],
  );

  const load = useCallback(async () => {
    try {
      const res = await api.listPasskeys();
      setPasskeys(res.passkeys);
      setError(null);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not load passkeys.');
    }
  }, [onApiError]);

  useEffect(() => {
    void load();
  }, [load]);

  async function addPasskey(event: FormEvent): Promise<void> {
    event.preventDefault();
    const trimmed = label.trim();
    if (busy || !support.supported || trimmed.length === 0) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const started = await api.startPasskeyRegistration({ label: trimmed });
      const attestation = await startRegistration({
        optionsJSON: started.options as unknown as PublicKeyCredentialCreationOptionsJSON,
      });
      const verified = await api.verifyPasskeyRegistration({
        challengeId: started.challengeId,
        label: trimmed,
        response: {
          ...attestation,
          clientExtensionResults: { ...(attestation.clientExtensionResults as Record<string, unknown>) },
        },
      });
      setNotice(`Passkey "${verified.passkey.label}" added for ${verified.passkey.rpId}.`);
      setLabel(suggestPasskeyLabel());
      await load();
    } catch (err) {
      if (isPasskeyAbortOrCancel(err)) {
        setNotice('Passkey registration was cancelled.');
        return;
      }
      onApiError(err);
      setError(
        err instanceof ApiError
          ? err.message
          : 'Could not register passkey on this device.',
      );
    } finally {
      setBusy(false);
    }
  }

  async function saveRename(passkey: PasskeySummary): Promise<void> {
    const trimmed = editLabel.trim();
    if (busy || trimmed.length === 0) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.renamePasskey(passkey.id, { label: trimmed });
      setEditingId(null);
      setEditLabel('');
      await load();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not rename passkey.');
    } finally {
      setBusy(false);
    }
  }

  async function removePasskey(passkey: PasskeySummary): Promise<void> {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.deletePasskey(passkey.id);
      setConfirming(null);
      setNotice(`Passkey "${passkey.label}" removed.`);
      await load();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not delete passkey.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <p className="transport-hint" style={{ marginBottom: 10 }}>
        {scope === 'hub' ? (
          <>
            Passkeys sign you into this Hub origin (<code>{support.hostname || 'this host'}</code>)
            using Face ID, Touch ID, or a security key instead of the Hub access token. Backend
            passkeys are managed on each backend directly and are not used through the Hub.
          </>
        ) : (
          <>
            Sign in with Face ID, Touch ID, or a security key instead of typing your access token.
            The access token remains available as break-glass login.
          </>
        )}{' '}
        Each passkey is bound to the hostname it was registered on — reaching this{' '}
        {scope === 'hub' ? 'Hub' : 'server'} by a different hostname needs another passkey.
      </p>

      {error && (
        <div className="error-box" role="alert">
          {error}
        </div>
      )}

      {notice && (
        <div className="passkey-note" role="status">
          {notice}
        </div>
      )}

      {!support.supported && support.reason === 'insecure_context' && (
        <div className="passkey-note" role="note">
          <strong>Passkeys need HTTPS.</strong> WebAuthn requires HTTPS (such as your reverse-proxy
          domain) or <code>localhost</code>, and is not available over plain HTTP on a LAN or
          Tailscale IP. To sign in a new browser over plain HTTP without typing your access token,
          use{' '}
          {onJumpToDeviceApproval ? (
            <button
              type="button"
              className="inline-link-btn"
              onClick={onJumpToDeviceApproval}
            >
              device approval (Approve a device)
            </button>
          ) : (
            'device approval (Approve a device)'
          )}{' '}
          instead.
        </div>
      )}

      {!support.supported && support.reason === 'ip_hostname' && (
        <div className="passkey-note" role="note">
          <strong>Passkeys need a hostname.</strong> Browsers do not allow passkeys bound to an IP
          address (<code>{support.hostname}</code>). Open PocketAgent over HTTPS on a hostname (or{' '}
          <code>localhost</code>) to add a passkey, or use{' '}
          {onJumpToDeviceApproval ? (
            <button
              type="button"
              className="inline-link-btn"
              onClick={onJumpToDeviceApproval}
            >
              device approval (Approve a device)
            </button>
          ) : (
            'device approval (Approve a device)'
          )}{' '}
          over plain HTTP.
        </div>
      )}

      {!support.supported && support.reason === 'unsupported_browser' && (
        <div className="passkey-note" role="note">
          This browser does not support WebAuthn passkeys.
        </div>
      )}

      {support.supported && (
        <form className="passkey-add-form" onSubmit={(e) => void addPasskey(e)}>
          <input
            type="text"
            className="settings-input"
            value={label}
            maxLength={PASSKEY_LABEL_MAX_LENGTH}
            placeholder="Passkey name (e.g. iPhone, MacBook)"
            aria-label="Passkey name"
            disabled={busy}
            onChange={(e) => setLabel(e.target.value)}
          />
          <button
            type="submit"
            className="primary"
            disabled={busy || label.trim().length === 0}
          >
            <Icon name="key" size={15} />
            <span>{busy ? 'Registering…' : 'Add passkey'}</span>
          </button>
        </form>
      )}

      {passkeys === null ? (
        <div className="spinner">Loading…</div>
      ) : passkeys.length === 0 ? (
        <p className="planner-row-meta">No passkeys registered yet.</p>
      ) : (
        passkeys.map((pk) => {
          const isEditing = editingId === pk.id;
          return (
            <div key={pk.id} className="planner-model-row">
              {isEditing ? (
                <div className="passkey-rename-row">
                  <input
                    type="text"
                    className="settings-input"
                    value={editLabel}
                    maxLength={PASSKEY_LABEL_MAX_LENGTH}
                    aria-label="New passkey name"
                    disabled={busy}
                    onChange={(e) => setEditLabel(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void saveRename(pk);
                      } else if (e.key === 'Escape') {
                        setEditingId(null);
                        setEditLabel('');
                      }
                    }}
                  />
                  <div className="passkey-row-actions">
                    <button
                      type="button"
                      className="planner-btn"
                      disabled={busy || editLabel.trim().length === 0}
                      onClick={() => void saveRename(pk)}
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      className="planner-btn"
                      disabled={busy}
                      onClick={() => {
                        setEditingId(null);
                        setEditLabel('');
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <span>
                    <strong>{pk.label}</strong>
                    {pk.backedUp && <span className="settings-badge">Synced</span>}
                    <br />
                    <span className="planner-row-meta">
                      <code>{pk.credentialIdPrefix}…</code> · <code>{pk.rpId}</code> · added{' '}
                      {new Date(pk.createdAt).toLocaleString()}
                    </span>
                    <br />
                    <span className="planner-row-meta">
                      {pk.lastUsedAt === null
                        ? 'Never used'
                        : `Last used ${new Date(pk.lastUsedAt).toLocaleString()}`}
                    </span>
                  </span>
                  <div className="passkey-row-actions">
                    <button
                      type="button"
                      className="planner-btn"
                      disabled={busy}
                      onClick={() => {
                        setEditingId(pk.id);
                        setEditLabel(pk.label);
                      }}
                    >
                      Rename
                    </button>
                    <button
                      type="button"
                      className="planner-btn"
                      disabled={busy}
                      onClick={() => setConfirming(pk)}
                    >
                      Delete
                    </button>
                  </div>
                </>
              )}
            </div>
          );
        })
      )}

      {confirming && (
        <ConfirmDialog
          title={`Delete passkey "${confirming.label}"?`}
          body={
            'This passkey will stop working on its very next login. Already signed-in sessions ' +
            'stay active, and you can still sign in with your access token or another passkey.'
          }
          confirmLabel="Delete passkey"
          busy={busy}
          onConfirm={() => void removePasskey(confirming)}
          onCancel={() => setConfirming(null)}
        />
      )}
    </>
  );
}
