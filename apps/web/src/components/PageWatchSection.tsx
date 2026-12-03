import { useCallback, useEffect, useState } from 'react';
import {
  PAGE_WATCH_PRESET_MAX_DESCRIPTION_CHARS,
  PAGE_WATCH_PRESET_MAX_NAME_CHARS,
  PAGE_WATCH_PRESET_MAX_SECTION_CHARS,
  PAGE_WATCH_PRESET_MIN_SECTION_CHARS,
  PAGE_WATCH_PRESET_SLUG_RE,
  type PageWatchPresetDetail,
  type PageWatchSpeechMode,
  type PageWatchTokenSummary,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { CopyButton } from './CopyButton.js';
import { useHostApi, useHostEndpoint } from '../hosts/HostContext.js';

interface Props {
  onApiError: (error: unknown) => void;
}

interface PresetFormState {
  mode: 'create' | 'edit';
  slug: string;
  name: string;
  description: string;
  speechMode: PageWatchSpeechMode;
  extractionPrompt: string;
  answerPrompt: string;
}

function emptyPresetForm(): PresetFormState {
  return {
    mode: 'create',
    slug: '',
    name: '',
    description: '',
    speechMode: 'single-call',
    extractionPrompt: '',
    answerPrompt: '',
  };
}

function validatePresetForm(form: PresetFormState): string | null {
  const name = form.name.trim();
  const description = form.description.trim();
  const extraction = form.extractionPrompt.trim();
  const answer = form.answerPrompt.trim();
  const slug = form.slug.trim();

  if (!name) return 'Preset name is required.';
  if (name.length > PAGE_WATCH_PRESET_MAX_NAME_CHARS) {
    return `Preset name must be at most ${PAGE_WATCH_PRESET_MAX_NAME_CHARS} characters.`;
  }
  if (!description) return 'Preset description is required.';
  if (description.length > PAGE_WATCH_PRESET_MAX_DESCRIPTION_CHARS) {
    return `Preset description must be at most ${PAGE_WATCH_PRESET_MAX_DESCRIPTION_CHARS} characters.`;
  }
  if (slug && !PAGE_WATCH_PRESET_SLUG_RE.test(slug)) {
    return 'Slug must start with a lowercase letter or digit and use only lowercase letters, digits, and hyphens.';
  }
  if (extraction.length < PAGE_WATCH_PRESET_MIN_SECTION_CHARS) {
    return `Extraction section must be at least ${PAGE_WATCH_PRESET_MIN_SECTION_CHARS} characters.`;
  }
  if (extraction.length > PAGE_WATCH_PRESET_MAX_SECTION_CHARS) {
    return `Extraction section must be at most ${PAGE_WATCH_PRESET_MAX_SECTION_CHARS} characters.`;
  }
  if (answer.length < PAGE_WATCH_PRESET_MIN_SECTION_CHARS) {
    return `Answer section must be at least ${PAGE_WATCH_PRESET_MIN_SECTION_CHARS} characters.`;
  }
  if (answer.length > PAGE_WATCH_PRESET_MAX_SECTION_CHARS) {
    return `Answer section must be at most ${PAGE_WATCH_PRESET_MAX_SECTION_CHARS} characters.`;
  }
  return null;
}

/**
 * PA-215 / PA-217: Page Watch Chrome extension pairing (`pax_` tokens) and
 * custom preset skill editor (Extraction + Answer sections).
 *
 * Pairing uses a short-lived one-time code minted exclusively by a browser
 * cookie session (`POST /api/auth/page-watch/pair-code`). The pinned Chrome
 * extension exchanges it once for a `pax_` token accepted only on
 * `/api/page-watch/*`. Presets are saved as global Pocket Agent skills with
 * `## Extraction` and `## Answer` sections and appear immediately in the
 * extension's preset picker.
 */
export function PageWatchSection({ onApiError }: Props): JSX.Element {
  const api = useHostApi();
  const endpoint = useHostEndpoint();
  const [tokens, setTokens] = useState<PageWatchTokenSummary[] | null>(null);
  const [extensionId, setExtensionId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [label, setLabel] = useState('');
  const [pairing, setPairing] = useState<{ code: string; label: string; expiresAt: number } | null>(null);
  const [confirming, setConfirming] = useState<PageWatchTokenSummary | null>(null);

  // PA-217: Custom presets state
  const [presets, setPresets] = useState<PageWatchPresetDetail[] | null>(null);
  const [presetError, setPresetError] = useState<string | null>(null);
  const [presetBusy, setPresetBusy] = useState(false);
  const [editingPreset, setEditingPreset] = useState<PresetFormState | null>(null);
  const [confirmDeletePreset, setConfirmDeletePreset] = useState<PageWatchPresetDetail | null>(null);

  const remoteHost = endpoint.basePath !== '';

  const load = useCallback(async () => {
    try {
      const [tokRes, presetRes] = await Promise.all([
        api.listPageWatchTokens(),
        api.listPageWatchPresets(),
      ]);
      setTokens(tokRes.tokens);
      setExtensionId(tokRes.extensionId);
      setPresets(presetRes.presets);
      setError(null);
      setPresetError(null);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not load Page Watch settings.');
    }
  }, [api, onApiError]);

  useEffect(() => {
    void load();
  }, [load]);

  async function generateCode(): Promise<void> {
    setBusy(true);
    try {
      const res = await api.createPageWatchPairingCode({ label: label.trim() || 'Chrome Extension' });
      setPairing(res);
      setLabel('');
      setError(null);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not create pairing code.');
    } finally {
      setBusy(false);
    }
  }

  async function revoke(token: PageWatchTokenSummary): Promise<void> {
    setBusy(true);
    try {
      await api.revokePageWatchToken(token.id);
      setConfirming(null);
      await load();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not revoke that extension token.');
    } finally {
      setBusy(false);
    }
  }

  function startEditPreset(preset: PageWatchPresetDetail): void {
    setPresetError(null);
    setEditingPreset({
      mode: 'edit',
      slug: preset.slug,
      name: preset.name,
      description: preset.description,
      speechMode: preset.speechMode,
      extractionPrompt: preset.extractionPrompt,
      answerPrompt: preset.answerPrompt,
    });
  }

  function startCreatePreset(): void {
    setPresetError(null);
    setEditingPreset(emptyPresetForm());
  }

  async function savePreset(): Promise<void> {
    if (!editingPreset) return;
    const validationError = validatePresetForm(editingPreset);
    if (validationError) {
      setPresetError(validationError);
      return;
    }

    setPresetBusy(true);
    setPresetError(null);
    try {
      if (editingPreset.mode === 'create') {
        await api.createPageWatchPreset({
          ...(editingPreset.slug.trim() ? { slug: editingPreset.slug.trim() } : {}),
          name: editingPreset.name.trim(),
          description: editingPreset.description.trim(),
          speechMode: editingPreset.speechMode,
          extractionPrompt: editingPreset.extractionPrompt.trim(),
          answerPrompt: editingPreset.answerPrompt.trim(),
        });
      } else {
        await api.updatePageWatchPreset(editingPreset.slug, {
          name: editingPreset.name.trim(),
          description: editingPreset.description.trim(),
          speechMode: editingPreset.speechMode,
          extractionPrompt: editingPreset.extractionPrompt.trim(),
          answerPrompt: editingPreset.answerPrompt.trim(),
        });
      }
      setEditingPreset(null);
      const res = await api.listPageWatchPresets();
      setPresets(res.presets);
    } catch (err) {
      onApiError(err);
      setPresetError(err instanceof ApiError ? err.message : 'Could not save Page Watch preset.');
    } finally {
      setPresetBusy(false);
    }
  }

  async function removePreset(preset: PageWatchPresetDetail): Promise<void> {
    setPresetBusy(true);
    setPresetError(null);
    try {
      await api.deletePageWatchPreset(preset.slug);
      setConfirmDeletePreset(null);
      if (editingPreset?.slug === preset.slug) {
        setEditingPreset(null);
      }
      const res = await api.listPageWatchPresets();
      setPresets(res.presets);
    } catch (err) {
      onApiError(err);
      setPresetError(err instanceof ApiError ? err.message : 'Could not delete Page Watch preset.');
    } finally {
      setPresetBusy(false);
    }
  }

  return (
    <>
      <p className="transport-hint" style={{ marginBottom: 10 }}>
        Pair the PocketAgent Page Watch Chrome extension to stream watched-tab DOM changes and speech
        into a read-only Pocket Agent chat. Extension tokens (<code>pax_…</code>) work only on{' '}
        <code>/api/page-watch/*</code> from the pinned extension ID.
      </p>

      {extensionId ? (
        <p className="planner-row-meta" style={{ marginBottom: 10 }}>
          Pinned extension ID: <code>{extensionId}</code>
        </p>
      ) : (
        <p className="warn-callout" role="status" style={{ marginBottom: 10 }}>
          <code>POCKETAGENT_EXTENSION_ID</code> is not set. Set it to your unpacked Chrome extension
          ID and restart before pairing or opening the side panel.
        </p>
      )}

      {remoteHost && (
        <p className="transport-hint" style={{ marginBottom: 10 }}>
          This host is reached through a Hub. Page Watch v1 connects directly to the backend, so
          open this backend directly in your browser to mint a pairing code.
        </p>
      )}

      {error && (
        <div className="error-box" role="alert">
          {error}
        </div>
      )}

      {pairing && (
        <div className="settings-row settings-row-stacked" role="status" data-testid="page-watch-pairing-code">
          <div className="settings-row-info">
            <label className="settings-row-label">Pairing code for {pairing.label}</label>
            <p className="transport-hint">
              Enter this one-time code in the Page Watch Chrome extension before{' '}
              {new Date(pairing.expiresAt).toLocaleTimeString()}. Once exchanged, the extension
              token is never shown again.
            </p>
          </div>
          <div className="settings-row-control">
            <div className="endpoint-url">
              <code data-testid="page-watch-code-value">{pairing.code}</code>
              <CopyButton text={pairing.code} label="Copy code" />
            </div>
          </div>
          <button
            type="button"
            className="planner-btn"
            onClick={() => {
              setPairing(null);
              void load();
            }}
          >
            Done
          </button>
        </div>
      )}

      {tokens === null ? (
        <div className="spinner">Loading…</div>
      ) : tokens.length === 0 ? (
        <p className="planner-row-meta">No paired Chrome extensions.</p>
      ) : (
        tokens.map((tok) => (
          <div key={tok.id} className="planner-model-row">
            <span>
              <strong>{tok.label}</strong>
              <br />
              <span className="planner-row-meta">
                <code>{tok.tokenPrefix}…</code> · Paired {new Date(tok.createdAt).toLocaleString()}
              </span>
              <br />
              <span className="planner-row-meta">
                {tok.lastSeenAt === null
                  ? 'Never used'
                  : `Last seen ${new Date(tok.lastSeenAt).toLocaleString()}${
                      tok.lastSeenIp === null ? '' : ` from ${tok.lastSeenIp}`
                    }`}
              </span>
            </span>
            <button type="button" className="planner-btn" disabled={busy} onClick={() => setConfirming(tok)}>
              Revoke
            </button>
          </div>
        ))
      )}

      <div className="settings-row settings-row-stacked">
        <div className="settings-row-info">
          <label className="settings-row-label" htmlFor="page-watch-label">
            Pair a Chrome extension
          </label>
        </div>
        <div className="settings-row-control">
          <input
            id="page-watch-label"
            type="text"
            className="settings-input"
            placeholder="Name, e.g. Work Chrome"
            value={label}
            maxLength={80}
            onChange={(e) => setLabel(e.target.value)}
          />
          <button
            type="button"
            className="planner-btn"
            style={{ marginTop: 8 }}
            disabled={busy || remoteHost || label.trim() === ''}
            onClick={() => void generateCode()}
          >
            Generate pairing code
          </button>
        </div>
      </div>

      {/* PA-217: Custom Page Watch presets (stored as global skills with ## Extraction and ## Answer) */}
      <div className="page-watch-presets" data-testid="page-watch-presets-section">
        <div className="page-watch-presets-header">
          <div>
            <strong className="settings-row-label">Watch Presets</strong>
            <p className="transport-hint">
              Presets are Pocket Agent skills with <code>## Extraction</code> and{' '}
              <code>## Answer</code> sections. Changes take effect immediately in the extension
              preset picker.
            </p>
          </div>
          {!editingPreset && (
            <button
              type="button"
              className="planner-btn"
              data-testid="page-watch-new-preset-btn"
              disabled={presetBusy}
              onClick={startCreatePreset}
            >
              New preset
            </button>
          )}
        </div>

        {presetError && (
          <div className="error-box" role="alert" data-testid="page-watch-preset-error">
            {presetError}
          </div>
        )}

        {editingPreset && (
          <div className="page-watch-preset-editor" data-testid="page-watch-preset-editor">
            <div className="page-watch-preset-field">
              <label htmlFor="pw-preset-name">Name</label>
              <input
                id="pw-preset-name"
                type="text"
                className="settings-input"
                placeholder="e.g. Support Reply"
                maxLength={PAGE_WATCH_PRESET_MAX_NAME_CHARS}
                value={editingPreset.name}
                onChange={(e) => setEditingPreset({ ...editingPreset, name: e.target.value })}
              />
            </div>

            <div className="page-watch-preset-field">
              <label htmlFor="pw-preset-slug">
                Slug {editingPreset.mode === 'create' ? '(optional — derived from name)' : '(immutable)'}
              </label>
              <input
                id="pw-preset-slug"
                type="text"
                className="settings-input"
                placeholder="page-watch-support-reply"
                maxLength={63}
                disabled={editingPreset.mode === 'edit'}
                value={editingPreset.slug}
                onChange={(e) => setEditingPreset({ ...editingPreset, slug: e.target.value })}
              />
            </div>

            <div className="page-watch-preset-field">
              <label htmlFor="pw-preset-description">Description</label>
              <input
                id="pw-preset-description"
                type="text"
                className="settings-input"
                placeholder="Short summary of when to use this preset"
                maxLength={PAGE_WATCH_PRESET_MAX_DESCRIPTION_CHARS}
                value={editingPreset.description}
                onChange={(e) => setEditingPreset({ ...editingPreset, description: e.target.value })}
              />
            </div>

            <div className="page-watch-preset-field">
              <label htmlFor="pw-preset-speech-mode">Speech mode</label>
              <select
                id="pw-preset-speech-mode"
                className="settings-input"
                value={editingPreset.speechMode}
                onChange={(e) =>
                  setEditingPreset({
                    ...editingPreset,
                    speechMode: e.target.value === 'two-stage' ? 'two-stage' : 'single-call',
                  })
                }
              >
                <option value="single-call">Single-call (low latency, NO_QUESTION sentinel)</option>
                <option value="two-stage">Two-stage (fast extraction then main answer)</option>
              </select>
            </div>

            <div className="page-watch-preset-field">
              <label htmlFor="pw-preset-extraction">
                Extraction instructions (<code>## Extraction</code>) · {editingPreset.extractionPrompt.length}/
                {PAGE_WATCH_PRESET_MAX_SECTION_CHARS}
              </label>
              <textarea
                id="pw-preset-extraction"
                className="settings-input page-watch-preset-textarea"
                rows={4}
                maxLength={PAGE_WATCH_PRESET_MAX_SECTION_CHARS}
                placeholder="Describe what counts as a question to extract and what page chrome to ignore…"
                value={editingPreset.extractionPrompt}
                onChange={(e) => setEditingPreset({ ...editingPreset, extractionPrompt: e.target.value })}
              />
            </div>

            <div className="page-watch-preset-field">
              <label htmlFor="pw-preset-answer">
                Answer instructions (<code>## Answer</code>) · {editingPreset.answerPrompt.length}/
                {PAGE_WATCH_PRESET_MAX_SECTION_CHARS}
              </label>
              <textarea
                id="pw-preset-answer"
                className="settings-input page-watch-preset-textarea"
                rows={4}
                maxLength={PAGE_WATCH_PRESET_MAX_SECTION_CHARS}
                placeholder="Describe the tone, structure, and length of answers in the side panel…"
                value={editingPreset.answerPrompt}
                onChange={(e) => setEditingPreset({ ...editingPreset, answerPrompt: e.target.value })}
              />
            </div>

            <div className="page-watch-preset-actions">
              <button
                type="button"
                className="planner-btn"
                data-testid="page-watch-preset-save-btn"
                disabled={presetBusy}
                onClick={() => void savePreset()}
              >
                {editingPreset.mode === 'create' ? 'Create preset' : 'Save changes'}
              </button>
              <button
                type="button"
                className="planner-btn"
                disabled={presetBusy}
                onClick={() => {
                  setEditingPreset(null);
                  setPresetError(null);
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {presets === null ? (
          <div className="spinner">Loading presets…</div>
        ) : presets.length === 0 ? (
          <p className="planner-row-meta">No Page Watch presets configured.</p>
        ) : (
          presets.map((p) => (
            <div key={p.id} className="planner-model-row" data-testid={`page-watch-preset-row-${p.slug}`}>
              <span>
                <strong>{p.name}</strong>{' '}
                <span className="planner-row-meta">
                  <code>{p.slug}</code> · {p.speechMode}
                  {p.builtIn ? ' · built-in' : ''}
                </span>
                <br />
                <span className="planner-row-meta">{p.description}</span>
              </span>
              <span className="page-watch-preset-row-btns">
                <button
                  type="button"
                  className="planner-btn"
                  disabled={presetBusy}
                  onClick={() => startEditPreset(p)}
                >
                  Edit
                </button>
                {p.source === 'global' && (
                  <button
                    type="button"
                    className="planner-btn"
                    disabled={presetBusy}
                    onClick={() => setConfirmDeletePreset(p)}
                  >
                    Delete
                  </button>
                )}
              </span>
            </div>
          ))
        )}
      </div>

      {confirming && (
        <ConfirmDialog
          title={`Revoke ${confirming.label}?`}
          body="That Chrome extension stops reaching /api/page-watch/* on its very next request. Existing chats stay in your Pocket Agent history."
          confirmLabel="Revoke"
          busy={busy}
          onConfirm={() => void revoke(confirming)}
          onCancel={() => setConfirming(null)}
        />
      )}

      {confirmDeletePreset && (
        <ConfirmDialog
          title={`Delete preset "${confirmDeletePreset.name}"?`}
          body={`This removes the global skill "${confirmDeletePreset.slug}" from the Pocket Agent catalog.`}
          confirmLabel="Delete"
          busy={presetBusy}
          onConfirm={() => void removePreset(confirmDeletePreset)}
          onCancel={() => setConfirmDeletePreset(null)}
        />
      )}
    </>
  );
}
