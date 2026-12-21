import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  HOST_CAPABILITY_TAG_PATTERN,
  TRANSCRIPT_SEARCH_EMBEDDING_MAX_AGE_OPTIONS,
  type AutocompleteContextLevel,
  type HostInfo,
  type NoteAutocompleteMode,
  type SettingsResponse,
  type TranscriptSearchIndexMode,
  type TranscriptSearchStatus,
  type UpdateSettingsRequest,
} from '@pocketagent/protocol';
import { hashForCurrentHost } from '../hooks/useHashRoute.js';
import {
  hostLiteReasons,
  hostSupportsSystemdScope,
  hostSupportsTmux,
  hostSystemdScopeUnavailableReason,
  hostTmuxUnavailableReason,
  isLiteHost,
  type HostProfileFields,
} from '../hosts/host-profile.js';
import { ApiError, type ApiClient } from '../api/client.js';
import { Icon, type IconName } from '../components/Icon.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { CustomClaudeProvidersSection } from '../components/CustomClaudeProvidersSection.js';
import { CiServersSection } from '../components/CiServersSection.js';
import { CodingAgentsSection } from '../components/CodingAgentsSection.js';
import { TelegramSection } from '../components/TelegramSection.js';
import { HostAdminSection } from '../components/HostAdminSection.js';
import { HubsSection } from '../components/HubsSection.js';
import { McpClientsSection } from '../components/McpClientsSection.js';
import { PageWatchSection } from '../components/PageWatchSection.js';
import { PasskeysSection } from '../components/PasskeysSection.js';
import { ApproveDevicePanel } from '../components/ApproveDevicePanel.js';
import { AuthSessionsSection } from '../components/AuthSessionsSection.js';
import { ClientErrorsSection } from '../components/ClientErrorsSection.js';
import { PromptHistorySection } from '../components/PromptHistorySection.js';
import { StickerTray } from '../components/StickerTray.js';
import { getTerminalFontOverride, setTerminalFontOverride } from '../agent/terminal-font-pref.js';
import { parseLayoutMode } from '../agent/layout-mode-pref.js';
import { useLayoutMode } from '../hooks/useMediaQuery.js';
import { getVoiceDirectSendPref, setVoiceDirectSendPref } from '../agent/voice-prefs.js';
import {
  loadNoteInlineCompletionPref,
  saveNoteInlineCompletionPref,
  subscribeNoteInlineCompletionPref,
} from '../notes/inline-completion-pref.js';
import {
  getCachedAutocompleteModelId,
  getCachedNoteAutocompleteContextLevel,
  getCachedNoteAutocompleteMode,
  loadAutocompleteModelId,
  setCachedAutocompleteModelId,
  setCachedNoteAutocompleteContextLevel,
  setCachedNoteAutocompleteMode,
  subscribeAutocompleteModelChanged,
  subscribeNoteAutocompleteContextLevelChanged,
  subscribeNoteAutocompleteModeChanged,
} from '../agent/prompt-autocomplete.js';
import { formatBuildInfo } from '../version.js';
import { useHostApi, useHostEndpoint } from '../hosts/HostContext.js';
import { useAudioInputDevices } from '../audio/devices.js';
import { exportToJsonFile } from '../agent/json-transfer.js';
import { useJsonImport } from '../hooks/useJsonImport.js';


type Settings = SettingsResponse['settings'];

const DEBOUNCE_MS = 500;

interface Props {
  onApiError: (error: unknown) => void;
  /**
   * Present only on the phone route, which has no sidebar to fall back to —
   * `DesktopShell` renders this in its right pane with its own chrome already
   * on screen, so it passes nothing here. Same split as `AgentsFleetPage`.
   */
  onBack?: () => void;
  /**
   * The Hub's own version, or null standalone (PA-107). A prop rather than a
   * fetch because only the directory knows whether a Hub is present — this
   * page is host-scoped, and its `/health` would be that *host's*.
   */
  hubVersion?: string | null;
}

/**
 * Every server setting on one page: database-backed, seeded once from `.env`
 * on first boot, never re-read from it after (see CLAUDE.md and
 * `apps/server/src/settings/`). Replaces the old one-toggle `SettingsDialog`.
 *
 * Each row auto-saves — a toggle or a `<select>` immediately, a text/number
 * field after a short pause in typing — the same immediate-apply convention
 * the old dialog used for its one switch, just generalized. A row whose key
 * is in `restartRequiredKeys` still saves the same way; it's badged
 * "Applies after restart" because whatever consumes it (the agent registry,
 * the process backend, Fastify's own options, ...) captured the old value
 * into its own constructor closure at boot and won't notice until the next
 * one — see `settings/fields.ts` for exactly why each one is or isn't live.
 */
export function SettingsPage({ onApiError, onBack, hubVersion = null }: Props): JSX.Element {
  const api = useHostApi();
  const hostId = useHostEndpoint().id;
  // This host's own build (PA-107). `/api/hosts` rather than `/health`: behind
  // a Hub the default host is mounted at `/api/*` only, so a bare `/health`
  // there is the Hub's, not this host's.
  const [hostInfo, setHostInfo] = useState<HostInfo | null>(null);
  const serverVersion = hostInfo?.version ?? null;
  const refreshHostInfo = useCallback(async () => {
    try {
      const response = await api.listHosts();
      setHostInfo(response.hosts[0] ?? null);
    } catch {
      // Non-fatal; settings form can still load.
    }
  }, [api]);
  useEffect(() => {
    let cancelled = false;
    api
      .listHosts()
      .then((response) => {
        if (!cancelled) setHostInfo(response.hosts[0] ?? null);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [api]);
  const [data, setData] = useState<SettingsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [confirmingSkip, setConfirmingSkip] = useState(false);
  const [confirmingDispatchSkip, setConfirmingDispatchSkip] = useState(false);
  const [fontOverride, setFontOverride] = useState(() => getTerminalFontOverride() ?? '');
  const [layoutMode, setLayoutMode] = useLayoutMode();
  const [voiceDirectSend, setVoiceDirectSend] = useState(() => getVoiceDirectSendPref());
  const [noteInlineCompletion, setNoteInlineCompletion] = useState(() =>
    loadNoteInlineCompletionPref(),
  );
  useEffect(() => subscribeNoteInlineCompletionPref(setNoteInlineCompletion), []);
  const [autocompleteModelId, setAutocompleteModelId] = useState<string | null>(
    () => getCachedAutocompleteModelId(hostId) ?? null,
  );
  const [noteAutocompleteMode, setNoteAutocompleteMode] = useState<NoteAutocompleteMode>(() =>
    getCachedNoteAutocompleteMode(hostId),
  );
  const [noteAutocompleteContextLevel, setNoteAutocompleteContextLevel] =
    useState<AutocompleteContextLevel>(() => getCachedNoteAutocompleteContextLevel(hostId));
  const [noteAutocompleteBusy, setNoteAutocompleteBusy] = useState(false);
  const [noteAutocompleteContextBusy, setNoteAutocompleteContextBusy] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setAutocompleteModelId(getCachedAutocompleteModelId(hostId) ?? null);
    setNoteAutocompleteMode(getCachedNoteAutocompleteMode(hostId));
    setNoteAutocompleteContextLevel(getCachedNoteAutocompleteContextLevel(hostId));
    const unsubModel = subscribeAutocompleteModelChanged((changedHostId, next) => {
      if (changedHostId === hostId) setAutocompleteModelId(next);
    });
    const unsubMode = subscribeNoteAutocompleteModeChanged((changedHostId, next) => {
      if (changedHostId === hostId) setNoteAutocompleteMode(next);
    });
    const unsubCtx = subscribeNoteAutocompleteContextLevelChanged((changedHostId, next) => {
      if (changedHostId === hostId) setNoteAutocompleteContextLevel(next);
    });
    if (getCachedAutocompleteModelId(hostId) === undefined) {
      void loadAutocompleteModelId(api, hostId).then((id) => {
        if (!cancelled) {
          setAutocompleteModelId(id);
          setNoteAutocompleteMode(getCachedNoteAutocompleteMode(hostId));
          setNoteAutocompleteContextLevel(getCachedNoteAutocompleteContextLevel(hostId));
        }
      });
    }
    return () => {
      cancelled = true;
      unsubModel();
      unsubMode();
      unsubCtx();
    };
  }, [api, hostId]);
  const saveNoteAutocompleteMode = useCallback(
    async (next: NoteAutocompleteMode) => {
      setNoteAutocompleteBusy(true);
      try {
        const updated = await api.updatePlannerSettings({ noteAutocompleteMode: next });
        setCachedAutocompleteModelId(hostId, updated.autocompleteModelId ?? null);
        setCachedNoteAutocompleteMode(hostId, updated.noteAutocompleteMode ?? 'off');
        setAutocompleteModelId(updated.autocompleteModelId ?? null);
        setNoteAutocompleteMode(updated.noteAutocompleteMode ?? 'off');
        setError(null);
      } catch (err) {
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not update note autocomplete mode.');
      } finally {
        setNoteAutocompleteBusy(false);
      }
    },
    [api, hostId, onApiError],
  );
  const saveNoteAutocompleteContextLevel = useCallback(
    async (next: AutocompleteContextLevel) => {
      setNoteAutocompleteContextBusy(true);
      try {
        const updated = await api.updatePlannerSettings({ noteAutocompleteContextLevel: next });
        const level = updated.noteAutocompleteContextLevel ?? 'basic';
        setCachedNoteAutocompleteContextLevel(hostId, level);
        setNoteAutocompleteContextLevel(level);
        setError(null);
      } catch (err) {
        onApiError(err);
        setError(
          err instanceof ApiError
            ? err.message
            : 'Could not update note autocomplete context level.',
        );
      } finally {
        setNoteAutocompleteContextBusy(false);
      }
    },
    [api, hostId, onApiError],
  );
  const { devices: audioDevices, selectedDeviceId: micDeviceId, selectDevice: selectMicDevice } =
    useAudioInputDevices();
  const micOptions = useMemo(() => {
    const list = [
      { value: '', label: 'Default (System default)' },
      ...audioDevices.map((d) => ({ value: d.deviceId, label: d.label })),
    ];
    if (micDeviceId && !list.some((o) => o.value === micDeviceId)) {
      list.push({ value: micDeviceId, label: 'Previously selected device (disconnected)' });
    }
    return list;
  }, [audioDevices, micDeviceId]);
  const debounceTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const approveDeviceRef = useRef<HTMLDivElement>(null);
  const [sessionsRefreshTrigger, setSessionsRefreshTrigger] = useState(0);

  const jumpToDeviceApproval = useCallback(() => {
    approveDeviceRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    const input = approveDeviceRef.current?.querySelector('input');
    if (input instanceof HTMLInputElement) input.focus();
  }, []);

  const handleDeviceApproved = useCallback(() => {
    setSessionsRefreshTrigger((n) => n + 1);
    // Refresh again shortly after so the newly approved browser's session
    // appears once its next poll mints the cookie.
    window.setTimeout(() => setSessionsRefreshTrigger((n) => n + 1), 2500);
  }, []);

  const load = useCallback(async () => {
    try {
      const res = await api.getSettings();
      setData(res);
      setError(null);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not load settings.');
    }
  }, [onApiError]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = useCallback(
    async (patch: UpdateSettingsRequest, keys: string[]) => {
      setPending((prev) => new Set([...prev, ...keys]));
      try {
        const res = await api.updateSettings(patch);
        setData(res);
        setError(null);
      } catch (err) {
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not save.');
        // The optimistic edit above may already be reflected in the control;
        // re-fetching is the simplest way back to what the server actually has.
        void load();
      } finally {
        setPending((prev) => {
          const next = new Set(prev);
          for (const k of keys) next.delete(k);
          return next;
        });
      }
    },
    [onApiError, load],
  );

  /** Toggles and `<select>`s: no reason to wait, there's no typing to debounce. */
  const saveNow = useCallback(
    (key: keyof UpdateSettingsRequest, value: unknown) => {
      setData((prev) =>
        prev ? ({ ...prev, settings: { ...prev.settings, [key]: value } as Settings }) : prev,
      );
      void save({ [key]: value } as UpdateSettingsRequest, [key]);
    },
    [save],
  );

  /** Text/number fields: wait for a pause in typing before hitting the network. */
  const saveDebounced = useCallback(
    (key: keyof UpdateSettingsRequest, value: unknown) => {
      setData((prev) =>
        prev ? ({ ...prev, settings: { ...prev.settings, [key]: value } as Settings }) : prev,
      );
      const timers = debounceTimers.current;
      const existing = timers[key as string];
      if (existing) clearTimeout(existing);
      timers[key as string] = setTimeout(() => {
        void save({ [key]: value } as UpdateSettingsRequest, [key]);
      }, DEBOUNCE_MS);
    },
    [save],
  );

  useEffect(() => {
    const timers = debounceTimers.current;
    return () => {
      for (const t of Object.values(timers)) clearTimeout(t);
    };
  }, []);

  async function applySkipPermissions(next: boolean): Promise<void> {
    await save({ skipPermissionsEnabled: next }, ['skipPermissionsEnabled']);
    setConfirmingSkip(false);
  }

  async function applyDispatchSkip(next: boolean): Promise<void> {
    await save({ webhookDispatchSkipApprovals: next }, ['webhookDispatchSkipApprovals']);
    setConfirmingDispatchSkip(false);
  }

  const [importSuccess, setImportSuccess] = useState<string | null>(null);

  const handleExport = useCallback(() => {
    if (!data) return;
    exportToJsonFile('server-settings', data.settings, data.fixed.host);
  }, [data]);

  const { trigger: triggerImport, fileInputProps } = useJsonImport<UpdateSettingsRequest>({
    expectedKind: 'server-settings',
    onSuccess: async ({ data: importedSettings }) => {
      try {
        setError(null);
        setImportSuccess(null);
        await api.updateSettings(importedSettings);
        const reloaded = await api.getSettings();
        setData(reloaded);
        setImportSuccess('Server settings imported successfully.');
      } catch (err) {
        setError(err instanceof ApiError ? err.message : 'Failed to apply imported settings.');
      }
    },
    onError: (err) => {
      setError(err);
      setImportSuccess(null);
    },
  });

  if (error && !data) {
    return (
      <div className="settings-page">
        {onBack && (
          <div className="settings-header" style={{ borderBottom: 'none' }}>
            <div />
            <div className="settings-header-actions">
              <button type="button" className="settings-close-btn" onClick={onBack}>
                Close
              </button>
            </div>
          </div>
        )}
        <div className="error-box" role="alert">
          {error}
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="settings-page">
        <div className="spinner">Loading settings…</div>
      </div>
    );
  }

  const { fixed, settings, restartRequiredKeys } = data;
  const restart = new Set(restartRequiredKeys);
  const busy = (key: string) => pending.has(key);

  return (
    <div className="settings-page">
      <input {...fileInputProps} />
      {error && (
        <div className="error-box" role="alert">
          {error}
        </div>
      )}
      {importSuccess && (
        <div className="success-box" role="status">
          {importSuccess}
        </div>
      )}

      <div className="settings-header">
        <div className="settings-header-icon">
          <Icon name="terminal" size={26} />
        </div>
        <div className="settings-header-title">
          <h1>Settings</h1>
          <p className="settings-header-sub">
            Manage server configurations, agent execution paths, timeouts, and device preferences.
          </p>
        </div>
        <div className="settings-header-actions">
          <button
            type="button"
            className="settings-close-btn icon-only"
            onClick={handleExport}
            title="Export server settings to a JSON file"
            aria-label="Export server settings to a JSON file"
          >
            <Icon name="download" size={16} />
          </button>
          <button
            type="button"
            className="settings-close-btn icon-only"
            onClick={triggerImport}
            title="Import server settings from a JSON file"
            aria-label="Import server settings from a JSON file"
          >
            <Icon name="upload" size={16} />
          </button>
          {onBack && (
            <button type="button" className="settings-close-btn" onClick={onBack} aria-label="Close settings">
              Close
            </button>
          )}
        </div>
      </div>

      <div className="settings-grid">
        <div className="settings-col">

      <SectionCard title="This server" icon="laptop" desc="Environment and network configuration fixed at process launch.">
        <dl className="settings-fixed">
          <div className="settings-fixed-card">
            <dt>Address</dt>
            <dd>{fixed.host}:{fixed.port}</dd>
          </div>
          <div className="settings-fixed-card">
            <dt>Environment</dt>
            <dd>{fixed.nodeEnv}</dd>
          </div>
          <div className="settings-fixed-card">
            <dt>Database</dt>
            <dd className="settings-fixed-path">{fixed.databasePath}</dd>
          </div>
          <div className="settings-fixed-card">
            <dt>Network Exposure</dt>
            <dd>{fixed.isNetworkExposed ? 'Exposed beyond loopback' : 'Loopback only'}</dd>
          </div>
        </dl>
        <p className="transport-hint">
          Set via <code>.env</code> and fixed for this process. Edit <code>.env</code> and restart to change these. Everything below is stored in the database.
        </p>
      </SectionCard>

      <SectionCard
        title="Passkeys"
        icon="key"
        desc={
          hubVersion !== null
            ? 'WebAuthn passkeys (Face ID / Touch ID) for signing into this Hub origin.'
            : 'WebAuthn passkeys (Face ID / Touch ID) for signing into this server without typing the access token.'
        }
      >
        <PasskeysSection
          onApiError={onApiError}
          scope={hubVersion !== null ? 'hub' : 'server'}
          onJumpToDeviceApproval={jumpToDeviceApproval}
        />
      </SectionCard>

      <div ref={approveDeviceRef} id="approve-device-section">
        <SectionCard
          title="Approve a device"
          icon="laptop"
          desc={
            hubVersion !== null
              ? 'Approve another browser signing into this Hub using a short code (works over plain HTTP).'
              : 'Approve another browser signing into this server using a short code (works over plain HTTP).'
          }
        >
          <ApproveDevicePanel
            onApiError={onApiError}
            scope={hubVersion !== null ? 'hub' : 'server'}
            onApproved={handleDeviceApproved}
          />
        </SectionCard>
      </div>

      <SectionCard
        title="Active login sessions"
        icon="host"
        desc={
          hubVersion !== null
            ? 'Browsers currently signed into this Hub origin. Sign out any device individually.'
            : 'Browsers currently signed into this server. Sign out any device individually.'
        }
      >
        <AuthSessionsSection
          onApiError={onApiError}
          scope={hubVersion !== null ? 'hub' : 'server'}
          refreshTrigger={sessionsRefreshTrigger}
        />
      </SectionCard>

      <SectionCard
        title="Frontend crash logs"
        icon="info"
        desc="Trace browser errors, React render crashes, and stale-bundle reloads across desktop and iPhone."
      >
        <ClientErrorsSection
          onApiError={onApiError}
          scope={hubVersion !== null ? 'hub' : 'server'}
        />
      </SectionCard>

      <SectionCard title="Approvals & Security" icon="shield">
        {confirmingSkip ? (
          <div className="warn-callout" role="alert">
            <p className="confirm-body" style={{ fontWeight: 650, marginBottom: '6px' }}>
              Skip approvals everywhere?
            </p>
            <p className="confirm-body">
              Every session on this server — every agent, every directory — will run every tool call immediately, unattended. Nothing will be routed to you for approval.
            </p>
            <p className="confirm-body dim" style={{ fontSize: '12px', marginTop: '6px', color: 'var(--text-dim)' }}>
              Applies right away to any native chat session already running. A terminal session already open keeps asking until it is restarted.
            </p>
            <div className="dialog-actions" style={{ marginTop: '16px' }}>
              <button
                type="button"
                onClick={() => setConfirmingSkip(false)}
                disabled={busy('skipPermissionsEnabled')}
              >
                Back
              </button>
              <button
                type="button"
                className="danger primary-danger"
                onClick={() => void applySkipPermissions(true)}
                disabled={busy('skipPermissionsEnabled')}
              >
                {busy('skipPermissionsEnabled') ? 'Enabling…' : 'Skip approvals everywhere'}
              </button>
            </div>
          </div>
        ) : (
          <BoolRow
            label="Skip approvals for every session"
            help="Off by default. Overrides the per-session choice for every agent on this server, including sessions already running. Only turn this on if you fully accept that nothing here will ask before running a command or editing a file."
            checked={settings.skipPermissionsEnabled}
            busy={busy('skipPermissionsEnabled')}
            onChange={(next) => {
              if (next) setConfirmingSkip(true);
              else void applySkipPermissions(false);
            }}
          />
        )}
        {/*
          PA-171: a separate switch from the one above because the runs it
          covers are started by *another* server's webhook — a prompt this
          host's operator neither wrote nor configured. It lives here, on the
          target, so that no source machine can turn approvals off on this one.
        */}
        {confirmingDispatchSkip ? (
          <div className="warn-callout" role="alert">
            <p className="confirm-body" style={{ fontWeight: 650, marginBottom: '6px' }}>
              Skip approvals for webhook runs sent from other servers?
            </p>
            <p className="confirm-body">
              Runs other servers&rsquo; webhooks send to this host will not ask before using tools. Their prompts are
              built partly from text someone else wrote in Jira or a Bamboo build, on a machine you may not
              administer, and they will edit files and run commands here unattended.
            </p>
            <p className="confirm-body dim" style={{ fontSize: '12px', marginTop: '6px', color: 'var(--text-dim)' }}>
              Applies to runs started after you turn it on. A run started while it is on says so on every visit.
            </p>
            <div className="dialog-actions" style={{ marginTop: '16px' }}>
              <button
                type="button"
                onClick={() => setConfirmingDispatchSkip(false)}
                disabled={busy('webhookDispatchSkipApprovals')}
              >
                Back
              </button>
              <button
                type="button"
                className="danger primary-danger"
                onClick={() => void applyDispatchSkip(true)}
                disabled={busy('webhookDispatchSkipApprovals')}
              >
                {busy('webhookDispatchSkipApprovals') ? 'Enabling…' : 'Skip approvals for dispatched runs'}
              </button>
            </div>
          </div>
        ) : (
          <BoolRow
            label="Skip approvals for webhook runs from other servers"
            help="Off by default. Webhook runs another server dispatches to this host through the Hub then follow this host's own approvals, whatever that webhook's Skip permissions says. Turning this on lets those runs use tools here without asking."
            checked={settings.webhookDispatchSkipApprovals}
            busy={busy('webhookDispatchSkipApprovals')}
            onChange={(next) => {
              if (next) setConfirmingDispatchSkip(true);
              else void applyDispatchSkip(false);
            }}
          />
        )}
      </SectionCard>

      <SectionCard title="Sessions & Storage" icon="terminal">
        <NumberRow
          label="Max concurrent sessions"
          value={settings.maxSessions}
          min={1}
          max={200}
          busy={busy('maxSessions')}
          onChange={(v) => saveDebounced('maxSessions', v)}
        />
        <NumberRow
          label="Output buffer per session"
          help="Scrollback kept in memory for replay after a reconnect."
          unit="bytes"
          value={settings.outputBufferBytes}
          min={16 * 1024}
          max={64 * 1024 * 1024}
          step={1024}
          busy={busy('outputBufferBytes')}
          onChange={(v) => saveDebounced('outputBufferBytes', v)}
        />
        <NumberRow
          label="Idle session timeout"
          help="Seconds of no output and no attached client before a session is auto-killed. 0 disables it."
          unit="seconds"
          value={settings.sessionIdleTimeoutSeconds}
          min={0}
          max={30 * 24 * 3600}
          busy={busy('sessionIdleTimeoutSeconds')}
          onChange={(v) => saveDebounced('sessionIdleTimeoutSeconds', v)}
        />
        <NumberRow
          label="Login session idle timeout"
          help="Hours of inactivity before a browser session expires. Active sessions extend automatically."
          unit="hours"
          value={settings.sessionTtlHours}
          min={1}
          max={8760}
          busy={busy('sessionTtlHours')}
          onChange={(v) => saveDebounced('sessionTtlHours', v)}
        />
        <NumberRow
          label="Login session max lifetime"
          help="Absolute cap from login, even while active. 0 disables the cap."
          unit="hours"
          value={settings.sessionMaxLifetimeHours}
          min={0}
          max={87_600}
          busy={busy('sessionMaxLifetimeHours')}
          onChange={(v) => saveDebounced('sessionMaxLifetimeHours', v)}
        />
        <NumberRow
          label="Delete attached files after"
          help="Files attached to prompts (and their extracted text) older than this are deleted from .pocketagent/attachments/ and Pocket Agent uploads. A file a queued message still needs is kept. 0 keeps them forever."
          unit="days"
          value={settings.attachmentRetentionDays}
          min={0}
          max={3650}
          busy={busy('attachmentRetentionDays')}
          onChange={(v) => saveDebounced('attachmentRetentionDays', v)}
        />
        <BoolRow
          label="Resume interactive turns after restart"
          help="Automatically re-activate mid-turn structured coding sessions and Pocket Agent chats (web and Telegram) after a server restart or crash, up to two attempts. Parked approvals are never treated as granted."
          checked={settings.durableTurnsHumanEnabled}
          busy={busy('durableTurnsHumanEnabled')}
          onChange={(v) => saveNow('durableTurnsHumanEnabled', v)}
        />
        <BoolRow
          label="Resume unattended turns after restart"
          help="Automatically re-activate interrupted webhook, cron, MCP, and subagent turns after a server restart or crash, up to two attempts. Subagent mailboxes and check-back timers always persist across restarts."
          checked={settings.durableTurnsUnattendedEnabled}
          busy={busy('durableTurnsUnattendedEnabled')}
          onChange={(v) => saveNow('durableTurnsUnattendedEnabled', v)}
        />
      </SectionCard>

      <SectionCard
        title="Notes"
        icon="book"
        desc="Default vault location on this host and local note editor preferences."
      >
        <TextRow
          label="Default vaults folder"
          help="Directory on this host where new and cloned Notes vaults are created by default. Created automatically on first use if it does not exist yet."
          placeholder="~/Notes"
          mono
          value={settings.notesVaultsDir}
          busy={busy('notesVaultsDir')}
          onChange={(v) => saveDebounced('notesVaultsDir', v)}
        />
        <BoolRow
          label="Inline autocomplete"
          help="Show muted inline ghost-text completions in the desktop Markdown editor using local note vocabulary, vault titles, repeated phrases, and a bundled English word list. Press Tab to accept, Ctrl/Alt+→ for one word, or Esc to dismiss. Runs strictly in this browser with zero network requests while typing."
          checked={noteInlineCompletion}
          busy={false}
          onChange={(v) => {
            setNoteInlineCompletion(saveNoteInlineCompletionPref(v));
          }}
        />
        <SelectRow
          label="Notes model autocomplete"
          help={
            autocompleteModelId
              ? 'Opt-in model-backed prose/Markdown continuation inside the active note when local autocomplete has no suggestion. Reuses the Autocomplete model from Settings → Providers and Models. In Basic context mode only the active note around the cursor is sent; in Rich context mode bounded same-vault links and excerpts are also included; note text is never logged. Can be overridden to Off per vault in Vault Settings → Editor.'
              : 'Opt-in model-backed prose/Markdown continuation inside the active note. Off by default. Configure an Autocomplete model in Settings → Providers and Models first — zero requests are sent while no model is selected.'
          }
          value={noteAutocompleteMode}
          options={[
            { value: 'off', label: 'Off (local only)' },
            { value: 'manual', label: 'Manual (Alt+\\ only)' },
            { value: 'auto', label: 'Auto (after brief pause)' },
          ]}
          busy={noteAutocompleteBusy}
          testId="settings-note-autocomplete-mode"
          onChange={(v) => void saveNoteAutocompleteMode(v as NoteAutocompleteMode)}
        />
        <SelectRow
          label="Notes autocomplete context"
          help={
            'Server-authoritative context included in Notes model autocomplete requests. Basic (default) sends only the active note with zero cross-note reads. Rich adds bounded, section-cached 1-hop links, backlinks, the prior daily note (when editing a daily note), and top keyword (FTS5) excerpts from the same vault only — never crosses vaults, never queries embeddings, and never logs note text.' +
            (!autocompleteModelId || noteAutocompleteMode === 'off'
              ? ' Takes effect once an Autocomplete model is configured and Notes model autocomplete is Manual or Auto.'
              : '')
          }
          value={noteAutocompleteContextLevel}
          options={[
            { value: 'basic', label: 'Basic (active note only)' },
            { value: 'rich', label: 'Rich (same-vault links & excerpts)' },
          ]}
          busy={noteAutocompleteContextBusy}
          testId="settings-note-autocomplete-context-level"
          onChange={(v) => void saveNoteAutocompleteContextLevel(v as AutocompleteContextLevel)}
        />
      </SectionCard>

      <ChatTranscriptSearchSettingsCard onApiError={onApiError} />

      <SectionCard title="Network & Security" icon="shield">
        <BoolRow
          label="Secure cookie"
          help="Marks the auth cookie Secure. Required when this server is reached over HTTPS."
          checked={settings.cookieSecure}
          busy={busy('cookieSecure')}
          onChange={(v) => saveNow('cookieSecure', v)}
        />
        <BoolRow
          label="Trust proxy"
          help="Trust X-Forwarded-* headers from a reverse proxy in front of this server."
          checked={settings.trustProxy}
          restart={restart.has('trustProxy')}
          busy={busy('trustProxy')}
          onChange={(v) => saveNow('trustProxy', v)}
        />
        <TextRow
          label="Allowed origins"
          help="Comma-separated origins. Blank means same-origin only."
          placeholder="https://example.com"
          value={settings.allowedOrigins}
          busy={busy('allowedOrigins')}
          onChange={(v) => saveDebounced('allowedOrigins', v)}
        />
      </SectionCard>

          <ProcessBackendSection
            settings={settings}
            hostInfo={hostInfo}
            restart={restart}
            busy={busy}
            saveNow={saveNow}
            saveDebounced={saveDebounced}
          />

          <SessionHolderSection
            enabled={settings.keepAgentsRunningAcrossRestarts}
            autoUpgradeEnabled={settings.upgradeHolderAutomatically}
            hostInfo={hostInfo}
            busy={busy('keepAgentsRunningAcrossRestarts')}
            autoUpgradeBusy={busy('upgradeHolderAutomatically')}
            onToggle={(v) => saveNow('keepAgentsRunningAcrossRestarts', v)}
            onToggleAutoUpgrade={(v) => saveNow('upgradeHolderAutomatically', v)}
            onStopAllHeld={async () => {
              const res = await api.stopAllHeldAgents();
              await refreshHostInfo();
              return res;
            }}
            onApiError={onApiError}
          />

          <DesktopControlSection
            enabled={settings.desktopControlEnabled}
            hostInfo={hostInfo}
            busy={busy('desktopControlEnabled')}
            onToggle={(v) => saveNow('desktopControlEnabled', v)}
          />

          <SectionCard
            title="This Host"
            icon="laptop"
            desc="The build this host is running, its capability card description and tags, and asking it to drain and restart. The image it comes back on is fixed by its unit, never chosen here."
          >
            {isLiteHost(hostInfo) && (
              <div className="settings-row">
                <div className="settings-row-main">
                  <div className="settings-row-info">
                    <span className="settings-row-label">
                      Host profile{' '}
                      <span className="hub-pill hub-profile-pill lite">lite</span>
                    </span>
                    <p className="transport-hint">{hostLiteReasons(hostInfo).join(' ')}</p>
                  </div>
                </div>
              </div>
            )}
            <TextRow
              label="Host description"
              help="Free-text description published in this host’s capability card on the Hub and over MCP (e.g. hardware, signing certificates, or local archives)."
              placeholder="e.g. Mac mini with iOS distribution certs and Xcode 16"
              multiline
              rows={2}
              value={settings.hostDescription}
              busy={busy('hostDescription')}
              onChange={(v) => saveDebounced('hostDescription', v)}
            />
            <HostTagsRow
              tags={settings.hostTags}
              busy={busy('hostTags')}
              onChange={(nextTags) => saveDebounced('hostTags', nextTags)}
            />
            <HostAdminSection onApiError={onApiError} />
          </SectionCard>

          <SectionCard
            title="Prompt History"
            icon="clock"
            desc="Human-submitted prompts persisted in SQLite on this host for cross-device Up-arrow recall, recent prompts, and inline ghost-text autocomplete. Prompt text is never logged."
          >
            <PromptHistorySection onApiError={onApiError} />
          </SectionCard>

          <SectionCard title="Logging & Diagnostics" icon="compose">
            <SelectRow
              label="Log level"
              value={settings.logLevel}
              options={['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'].map((l) => ({
                value: l,
                label: l,
              }))}
              busy={busy('logLevel')}
              onChange={(v) => saveNow('logLevel', v)}
            />
          </SectionCard>
        </div>

        <div className="settings-col">
          <SectionCard title="Agent Executables" icon="code">
            <TextRow
              label="Shell binary"
              restart={restart.has('shell')}
              value={settings.shell}
              busy={busy('shell')}
              onChange={(v) => saveDebounced('shell', v)}
            />
            <TextRow
              label="Claude binary"
              restart={restart.has('claudeBin')}
              value={settings.claudeBin}
              busy={busy('claudeBin')}
              onChange={(v) => saveDebounced('claudeBin', v)}
            />
            <TextRow
              label="Gemini (agy) binary"
              restart={restart.has('agyBin')}
              value={settings.agyBin}
              busy={busy('agyBin')}
              onChange={(v) => saveDebounced('agyBin', v)}
            />
            <TextRow
              label="opencode binary"
              restart={restart.has('opencodeBin')}
              value={settings.opencodeBin}
              busy={busy('opencodeBin')}
              onChange={(v) => saveDebounced('opencodeBin', v)}
            />
            <TextRow
              label="Codex binary"
              restart={restart.has('codexBin')}
              value={settings.codexBin}
              busy={busy('codexBin')}
              onChange={(v) => saveDebounced('codexBin', v)}
            />
            <TextRow
              label="pi binary"
              restart={restart.has('piBin')}
              value={settings.piBin}
              busy={busy('piBin')}
              onChange={(v) => saveDebounced('piBin', v)}
            />
            {/* PA-68, narrowed by PA-104. Since PA-104 every catalogued agent
                is installed by its vendor's official installer into its
                official location, so this prefix is only where an npm-method
                (fallback) install would write — and where pre-PA-104 installs
                left copies, which the server searches *last* and reports as
                leftovers rather than running. */}
            <TextRow
              label="Agent install prefix"
              restart={restart.has('agentInstallPrefix')}
              value={settings.agentInstallPrefix}
              busy={busy('agentInstallPrefix')}
              onChange={(v) => saveDebounced('agentInstallPrefix', v)}
            />
          </SectionCard>

          <SectionCard
            title="Coding Agents"
            icon="code"
            desc="Whether each coding agent CLI is installed and signed in, its model catalog as last observed, and on-demand installation."
          >
            <CodingAgentsSection onApiError={onApiError} />
          </SectionCard>

          <SectionCard
            title="Custom Claude Providers"
            icon="code"
            desc="Claude Code driven against a third-party Anthropic-compatible endpoint."
          >
            <CustomClaudeProvidersSection onApiError={onApiError} />
          </SectionCard>

          <SectionCard
            title="Hubs"
            icon="laptop"
            desc="Hubs bound to this backend, and revoking one. A Hub stores a credential minted here, never this server's access token."
          >
            <HubsSection onApiError={onApiError} />
          </SectionCard>

          <SectionCard
            title="MCP clients"
            icon="code"
            desc="Tokens that let another agent use this machine over MCP: browse projects, run coding agents and Pocket Agents, read their answers."
          >
            <McpClientsSection onApiError={onApiError} />
          </SectionCard>

          <SectionCard
            title="Browser Context & Audio Bridge (Chrome extension)"
            icon="eye"
            desc="Pair the Chrome extension to let AI read open websites on demand, inspect live CoderPad.io code, and transcribe optional tab/mic audio."
          >
            <PageWatchSection onApiError={onApiError} />
          </SectionCard>

          {/* PA-110: the Hub's config-templates card used to sit here, on a
              *host's* Settings page, which mixed a Hub feature into server
              settings. It lives on the Hub's own page now (`HubPage`). "Hubs"
              above stays: it is this backend's list of Hubs bound to it. */}

          <SectionCard
            title="Telegram"
            icon="compose"
            desc="Pair a Telegram bot's chats to a Pocket Agent so it can be reached from Telegram."
          >
            <TelegramSection onApiError={onApiError} />
          </SectionCard>

          <SectionCard
            title="CI servers"
            icon="server"
            desc="Track CI builds for commits agents push and notify when they finish. Access tokens are stored encrypted and never revealed."
          >
            <CiServersSection onApiError={onApiError} />
          </SectionCard>

          <SectionCard title="Integrations" icon="attach">
            <TextRow
              label="code-server URL"
              help={
                fixed.codeServerProxyEnabled
                  ? 'Built-in SSO proxy is active at /code/ via POCKETAGENT_CODE_SERVER_SOCKET. This external URL is ignored while the proxy is enabled.'
                  : "Base URL of an external code-server instance reachable from the browser. Blank hides the 'Open in code-server' action unless POCKETAGENT_CODE_SERVER_SOCKET is set."
              }
              placeholder="https://host/code/"
              value={settings.codeServerUrl}
              busy={busy('codeServerUrl')}
              onChange={(v) => saveDebounced('codeServerUrl', v)}
            />
            <TextRow
              label="Push contact"
              help="VAPID sub claim: a mailto: or https: URL identifying this deployment."
              restart={restart.has('pushContact')}
              value={settings.pushContact}
              busy={busy('pushContact')}
              onChange={(v) => saveDebounced('pushContact', v)}
            />
          </SectionCard>

          <SectionCard title="Device Options" icon="laptop">
            <SelectRow
              label="Layout mode"
              help="Choose how the UI adapts to this window. Auto uses Desktop on pointer devices ≥ 500px and tablets (auto-collapsing the sidebar below 900px) while keeping phones on the single-pane mobile layout. Stored locally in this browser."
              value={layoutMode}
              options={[
                { value: 'auto', label: 'Auto (by screen & pointer)' },
                { value: 'desktop', label: 'Desktop (tabs & floating sidebar)' },
                { value: 'mobile', label: 'Mobile (single-pane)' },
              ]}
              busy={false}
              onChange={(next) => {
                setLayoutMode(parseLayoutMode(next));
              }}
            />
            <SelectRow
              label="Microphone"
              help="Default audio input device for push-to-talk and live stream."
              value={micDeviceId}
              options={micOptions}
              busy={false}
              onChange={(deviceId) => {
                selectMicDevice(deviceId);
              }}
            />
            <BoolRow
              label="Directly send voice prompt"
              help="When enabled, push-to-talk voice recordings are sent immediately upon release. When disabled (default), transcribed text appears in the prompt box for review."
              checked={voiceDirectSend}
              busy={false}
              onChange={(v) => {
                setVoiceDirectSend(v);
                setVoiceDirectSendPref(v);
              }}
            />
            <div className="settings-row settings-row-stacked">
              <div className="settings-row-info">
                <label className="settings-row-label" htmlFor="terminal-font">
                  Terminal font
                </label>
              </div>
              <div className="settings-row-control">
                <input
                  id="terminal-font"
                  type="text"
                  className="settings-input"
                  value={fontOverride}
                  placeholder='Bundled default: "JetBrainsMono Nerd Font Mono"'
                  onChange={(e) => {
                    setFontOverride(e.target.value);
                    setTerminalFontOverride(e.target.value);
                  }}
                />
              </div>
              <p className="transport-hint">
                Terminals render Powerline and Nerd Font glyphs using a font bundled with the app. Set this only if you have a custom font installed on <strong>this device</strong>. Stored locally in this browser.
              </p>
            </div>
          </SectionCard>
        </div>
      </div>

      <div id="stickers-section" className="settings-full-row" data-testid="settings-stickers-section">
        <SectionCard
          title="Stickers & Clipart"
          icon="sparkles"
          desc="Shared sticker library for Ink Notebooks and Markdown notes — upload SVG/PNG, import ZIP packs, extract from PDF, download, or generate with AI."
        >
          <StickerTray mode="manager" variant="manager" open={true} />
        </SectionCard>
      </div>

      <p className="version-footer">
        <span className="build-version-line">Server {serverVersion ?? '…'}</span>
        {hubVersion !== null && <span className="build-version-line">Hub {hubVersion}</span>}
        <span className="build-version-line">Web UI {formatBuildInfo()}</span>
      </p>
    </div>
  );
}

/**
 * The card shell every settings section (and, by extension, the cron job
 * editor — see `CronJobEditorPage`) is built from. Exported the same way
 * `ProjectsPage` exports `OverflowMenu` for `DesktopShell`: a presentational
 * piece one other page needs verbatim, not a general-purpose component
 * library.
 */
export function SectionCard({
  title,
  icon,
  desc,
  children,
}: {
  title: string;
  icon: IconName;
  desc?: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <section className="settings-section">
      <div className="settings-section-head">
        <Icon name={icon} size={18} className="settings-section-icon" />
        <div>
          <h2>{title}</h2>
          {desc && <p className="settings-section-desc">{desc}</p>}
        </div>
      </div>
      {children}
    </section>
  );
}

export function RestartBadge({ show }: { show?: boolean }): JSX.Element | null {
  if (!show) return null;
  return <span className="settings-badge">Applies after restart</span>;
}

export function TextRow({
  label,
  help,
  placeholder,
  value,
  restart,
  /** Fixed-width font — for a value that is itself syntax, e.g. a cron expression. */
  mono,
  /** Renders a `<textarea>` instead of a single-line `<input>`, for a value with no useful line length. */
  multiline,
  rows,
  /** Wires up an HTML `list` attribute; pair with a `<datalist>` passed as `children`. */
  listId,
  children,
  onChange,
}: {
  label: string;
  help?: string;
  placeholder?: string;
  value: string;
  busy: boolean;
  restart?: boolean;
  mono?: boolean;
  multiline?: boolean;
  rows?: number;
  listId?: string;
  children?: ReactNode;
  onChange: (value: string) => void;
}): JSX.Element {
  const inputClassName = `settings-input${mono ? ' mono' : ''}`;
  return (
    <div className="settings-row settings-row-stacked">
      <div className="settings-row-info">
        <label className="settings-row-label">
          {label}
          <RestartBadge show={restart} />
        </label>
      </div>
      <div className="settings-row-control">
        {multiline ? (
          <textarea
            className={`${inputClassName} settings-textarea`}
            value={value}
            placeholder={placeholder}
            rows={rows ?? 4}
            onChange={(e) => onChange(e.target.value)}
          />
        ) : (
          <input
            type="text"
            className={inputClassName}
            value={value}
            placeholder={placeholder}
            list={listId}
            spellCheck={mono ? false : undefined}
            onChange={(e) => onChange(e.target.value)}
          />
        )}
        {children}
      </div>
      {help && <p className="transport-hint">{help}</p>}
    </div>
  );
}

export function NumberRow({
  label,
  help,
  unit,
  value,
  min,
  max,
  step,
  restart,
  onChange,
}: {
  label: string;
  help?: string;
  unit?: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  busy: boolean;
  restart?: boolean;
  onChange: (value: number) => void;
}): JSX.Element {
  return (
    <div className="settings-row">
      <div className="settings-row-main">
        <div className="settings-row-info">
          <label className="settings-row-label">
            {label}
            {unit && <span className="settings-unit">({unit})</span>}
            <RestartBadge show={restart} />
          </label>
          {help && <p className="transport-hint">{help}</p>}
        </div>
        <div className="settings-row-control settings-number-control">
          <input
            type="number"
            className="settings-input settings-number-input"
            value={value}
            min={min}
            max={max}
            step={step ?? 1}
            onChange={(e) => {
              const n = Number(e.target.value);
              if (Number.isFinite(n)) onChange(Math.min(max, Math.max(min, Math.round(n))));
            }}
          />
        </div>
      </div>
    </div>
  );
}

export function BoolRow({
  label,
  help,
  checked,
  busy,
  disabled,
  restart,
  onChange,
}: {
  label: string;
  help?: string;
  checked: boolean;
  busy: boolean;
  disabled?: boolean;
  restart?: boolean;
  onChange: (value: boolean) => void;
}): JSX.Element {
  return (
    <div className="settings-row">
      <div className="settings-row-main">
        <div className="settings-row-info">
          <label className="settings-row-label">
            {label}
            <RestartBadge show={restart} />
          </label>
          {help && <p className="transport-hint">{help}</p>}
        </div>
        <div className="settings-row-control">
          <label className="switch">
            <input
              type="checkbox"
              checked={checked}
              disabled={busy || disabled}
              onChange={(e) => onChange(e.target.checked)}
            />
            <span className="switch-track" />
          </label>
        </div>
      </div>
    </div>
  );
}

/**
 * PA-289: Session Holder (`pa-holder`) status, runtime mode toggle
 * ("Keep agents running across restarts"), held vs direct live session counts,
 * and confirmed "Stop all held agents" action.
 *
 * Exported standalone so SettingsPage.test.tsx can verify unconfigured,
 * reachable, unreachable, and incompatible states directly.
 */
export function SessionHolderSection({
  enabled,
  autoUpgradeEnabled = true,
  hostInfo,
  busy,
  autoUpgradeBusy = false,
  onToggle,
  onToggleAutoUpgrade,
  onStopAllHeld,
  onApiError,
}: {
  enabled: boolean;
  autoUpgradeEnabled?: boolean;
  hostInfo: { holder?: HostInfo['holder'] } | null | undefined;
  busy: boolean;
  autoUpgradeBusy?: boolean;
  onToggle: (value: boolean) => void;
  onToggleAutoUpgrade?: (value: boolean) => void;
  onStopAllHeld: () => Promise<{ stoppedCount: number; processIds: string[] }>;
  onApiError: (error: unknown) => void;
}): JSX.Element {
  const holder = hostInfo?.holder;
  const [confirmingStopAll, setConfirmingStopAll] = useState(false);
  const [stoppingAll, setStoppingAll] = useState(false);
  const [stopMessage, setStopMessage] = useState<string | null>(null);
  const [stopError, setStopError] = useState<string | null>(null);

  const protocolLabel = holder?.protocol
    ? holder.protocol.min === holder.protocol.max
      ? `v${holder.protocol.min}`
      : `v${holder.protocol.min}–v${holder.protocol.max}`
    : null;

  let statusLabel = 'Not configured';
  let statusDetail =
    'POCKETAGENT_HOLDER_SOCKET is unset. Every session spawns directly under PocketAgent.';
  if (holder?.configured) {
    if (holder.reachable && holder.compatible) {
      statusLabel = `Connected (${holder.version ?? 'unknown'}, protocol ${protocolLabel ?? '?'})`;
      statusDetail = `${holder.processCount} ${holder.processCount === 1 ? 'process' : 'processes'} owned by pa-holder.`;
    } else if (holder.reachable && !holder.compatible) {
      statusLabel = 'Protocol incompatible';
      statusDetail =
        holder.error ??
        'pa-holder is running an incompatible wire protocol version. New sessions fall back to direct spawn.';
    } else {
      statusLabel = 'Unreachable';
      statusDetail =
        holder.error ??
        'Could not reach pa-holder over its Unix socket. New sessions fall back to direct spawn.';
    }
  }

  const heldSessions = holder?.heldSessions ?? 0;
  const directSessions = holder?.directSessions ?? 0;
  const holderReady = Boolean(holder?.configured && holder.reachable && holder.compatible);
  const upgrade = holder?.upgrade;
  const lastUpgrade = upgrade?.lastUpgrade ?? null;
  const lastUpgradeSummary = lastUpgrade
    ? `${lastUpgrade.fromVersion} → ${lastUpgrade.toVersion}, ${lastUpgrade.processesKept} ${
        lastUpgrade.processesKept === 1 ? 'process' : 'processes'
      } kept`
    : null;
  const runnerImageVersion = holder?.runnerImageVersion ?? null;
  const runnerImageBehind = holder?.runnerImageReleasesBehind ?? null;

  async function confirmStopAll(): Promise<void> {
    setStoppingAll(true);
    setStopError(null);
    setStopMessage(null);
    try {
      const res = await onStopAllHeld();
      setConfirmingStopAll(false);
      setStopMessage(
        res.stoppedCount === 0
          ? 'No running held processes were found.'
          : `Stopped ${res.stoppedCount} held ${res.stoppedCount === 1 ? 'process' : 'processes'}. Direct sessions were not affected.`,
      );
    } catch (err) {
      onApiError(err);
      setStopError(err instanceof ApiError ? err.message : 'Could not stop held agents.');
      setConfirmingStopAll(false);
    } finally {
      setStoppingAll(false);
    }
  }

  return (
    <SectionCard
      title="Session Holder"
      icon="server"
      desc="Keeps supported coding agent processes running inside pa-holder across PocketAgent restarts. Stopping PocketAgent does not stop held agents — stop the holder too (systemctl --user stop pocketagent-holder, or docker compose down) to stop everything."
    >
      <div className="settings-row">
        <div className="settings-row-main">
          <div className="settings-row-info">
            <span className="settings-row-label">Holder status</span>
            <p className="transport-hint">
              <strong>{statusLabel}</strong> — {statusDetail}
            </p>
            <p className="transport-hint">
              Live sessions: <strong>{heldSessions} held</strong> ·{' '}
              <strong>{directSessions} direct</strong>
            </p>
            {lastUpgradeSummary && (
              <p className="transport-hint">
                Last upgrade: <strong>{lastUpgradeSummary}</strong>
              </p>
            )}
            {runnerImageVersion && runnerImageBehind !== null && runnerImageBehind > 0 && (
              <p className="transport-hint">
                <strong>
                  Runner image {runnerImageBehind}{' '}
                  {runnerImageBehind === 1 ? 'release' : 'releases'} behind
                </strong>{' '}
                (<code>{runnerImageVersion}</code>) — informational only; recreate the runner
                container manually when convenient to refresh image-baked tools.
              </p>
            )}
            {runnerImageVersion && (runnerImageBehind === null || runnerImageBehind === 0) && (
              <p className="transport-hint">
                Runner image: <code>{runnerImageVersion}</code>
                {runnerImageBehind === 0 ? ' (up to date)' : ''}
              </p>
            )}
            {upgrade?.pending && (
              <p className="transport-hint" role="status">
                <strong>
                  {upgrade.pendingState === 'pending_until_idle'
                    ? 'Holder upgrade pending until idle'
                    : 'Holder upgrade pending'}
                </strong>
                {upgrade.pendingReason ? ` — ${upgrade.pendingReason}` : ''}
              </p>
            )}
          </div>
        </div>
      </div>

      <BoolRow
        label="Keep agents running across restarts"
        help="Default on when a session holder is available. Turning this off forces new sessions to spawn directly under PocketAgent even with a holder running (already-running sessions keep the mode they started with). Engines join held mode as their reattach support lands; native terminal sessions stay on tmux."
        checked={enabled}
        busy={busy}
        onChange={onToggle}
      />

      <BoolRow
        label="Upgrade holder automatically"
        help="Default on. On boot, PocketAgent compares the shipped pa-holder version against the running holder and upgrades in place via execve without killing held agents, falling back to an idle restart when in-place upgrade is unavailable."
        checked={autoUpgradeEnabled}
        busy={autoUpgradeBusy}
        onChange={(v) => onToggleAutoUpgrade?.(v)}
      />

      {stopError && (
        <div className="error-box" role="alert">
          {stopError}
        </div>
      )}
      {stopMessage && (
        <div className="notice inline info" role="status">
          {stopMessage}
        </div>
      )}

      {holderReady && (
        <div className="settings-row">
          <div className="settings-row-main">
            <div className="settings-row-info">
              <span className="settings-row-label">Stop all held agents</span>
              <p className="transport-hint">
                Sends SIGTERM (then SIGKILL) to every live process owned by <code>pa-holder</code>.
                Direct PocketAgent sessions are not touched.
              </p>
            </div>
            <div className="settings-row-control">
              <button
                type="button"
                className="danger"
                disabled={stoppingAll || (holder?.processCount ?? 0) === 0}
                onClick={() => setConfirmingStopAll(true)}
              >
                {stoppingAll ? 'Stopping…' : 'Stop all held agents'}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmingStopAll && (
        <ConfirmDialog
          title="Stop all held agents?"
          body={`This will terminate ${holder?.processCount ?? 0} live process${(holder?.processCount ?? 0) === 1 ? '' : 'es'} currently owned by pa-holder. Direct PocketAgent sessions will keep running.`}
          confirmLabel={stoppingAll ? 'Stopping…' : 'Stop all held agents'}
          danger
          busy={stoppingAll}
          onConfirm={() => void confirmStopAll()}
          onCancel={() => setConfirmingStopAll(false)}
        />
      )}
    </SectionCard>
  );
}

/**
 * PA-278 / PA-279: Host-level Desktop Control opt-in card (off by default).
 *
 * Exported standalone so SettingsPage.test.tsx can verify unsupported,
 * not-installed (showing the build command), disabled, and ready states.
 */
export function DesktopControlSection({
  enabled,
  hostInfo,
  busy,
  onToggle,
}: {
  enabled: boolean;
  hostInfo: (HostProfileFields & { desktopControl?: HostInfo['desktopControl'] }) | null | undefined;
  busy: boolean;
  onToggle: (value: boolean) => void;
}): JSX.Element {
  const dc = hostInfo?.desktopControl;
  const blocked =
    !enabled &&
    dc !== undefined &&
    (dc.state === 'unsupported' || dc.state === 'not-installed');
  const missingPermissions = dc?.missingPermissions ?? [];
  const statusLine =
    dc && dc.state !== 'ready' && dc.state !== 'disabled' && dc.reason
      ? dc.reason
      : null;

  return (
    <SectionCard
      title="Desktop Control"
      icon="laptop"
      desc="Off by default. Allows opt-in sessions and Pocket Agents to capture the screen, inspect UI Automation / Accessibility, and send approval-gated mouse and keyboard input through the native desktop helper inside your interactive session. Never handles UAC prompts, never auto-grants macOS permissions, refuses password fields, and never logs frames or typed text."
    >
      <BoolRow
        label="Enable desktop control on this host"
        help={
          statusLine ??
          'When enabled, coding sessions still require explicit per-session opt-in (Attach Desktop MCP) and every input action goes through approvals.'
        }
        checked={enabled}
        busy={busy}
        disabled={blocked}
        onChange={onToggle}
      />
      {(dc?.state === 'permission_missing' || dc?.state === 'permission-required') &&
        missingPermissions.length > 0 && (
          <div className="settings-row">
            <div className="settings-row-main">
              <div className="settings-row-info">
                <span className="settings-row-label">
                  Missing macOS permission{missingPermissions.length === 1 ? '' : 's'}
                </span>
                {dc?.responsibleBinary && (
                  <p className="transport-hint">
                    Grant access to <code>{dc.responsibleBinary}</code> (the responsible process run by
                    the LaunchAgent — macOS evaluates TCC permissions against that binary, which grants
                    the same access to every process or script run by it).
                  </p>
                )}
                {missingPermissions.map((perm) => (
                  <p key={perm.id} className="transport-hint">
                    <strong>{perm.label}:</strong>{' '}
                    {dc?.responsibleBinary ? `Add ${dc.responsibleBinary} in ` : 'Grant access in '}
                    {perm.settingsPath}
                  </p>
                ))}
              </div>
            </div>
          </div>
        )}
    </SectionCard>
  );
}

/**
 * PA-275: Process Backend settings card.
 *
 * Exported as a standalone component so `.test.tsx` render tests can assert
 * that a `lite` host hides `tmux` and tmux-specific rows (binary, socket,
 * adoption, systemd scope slice) with a one-line reason while a `full` or
 * legacy host renders all of them unchanged.
 */
export function ProcessBackendSection({
  settings,
  hostInfo,
  restart,
  busy,
  saveNow,
  saveDebounced,
}: {
  settings: Pick<
    Settings,
    'backend' | 'tmuxBin' | 'tmuxSocket' | 'adoptTmuxSocket' | 'tmuxSessionScopeSlice'
  >;
  hostInfo: HostProfileFields | null | undefined;
  restart: ReadonlySet<string>;
  busy: (key: string) => boolean;
  saveNow: (key: keyof UpdateSettingsRequest, value: unknown) => void;
  saveDebounced: (key: keyof UpdateSettingsRequest, value: unknown) => void;
}): JSX.Element {
  const tmuxSupported = hostSupportsTmux(hostInfo);
  const systemdScopeSupported = hostSupportsSystemdScope(hostInfo);
  const backendOptions = tmuxSupported
    ? [
        { value: 'direct', label: 'direct — child of this process' },
        { value: 'tmux', label: 'tmux — survives server restarts' },
      ]
    : [{ value: 'direct', label: 'direct — child of this process' }];

  return (
    <SectionCard
      title="Process Backend"
      icon="agents"
      desc={
        tmuxSupported
          ? 'Changing options while sessions run applies to new sessions after restart.'
          : hostTmuxUnavailableReason(hostInfo)
      }
    >
      <SelectRow
        label="Backend"
        help={tmuxSupported ? undefined : hostTmuxUnavailableReason(hostInfo)}
        restart={tmuxSupported}
        value={tmuxSupported ? settings.backend : 'direct'}
        options={backendOptions}
        busy={busy('backend')}
        disabled={!tmuxSupported}
        onChange={(v) => saveNow('backend', v)}
      />
      {tmuxSupported && (
        <>
          <TextRow
            label="tmux binary"
            restart={restart.has('tmuxBin')}
            value={settings.tmuxBin}
            busy={busy('tmuxBin')}
            onChange={(v) => saveDebounced('tmuxBin', v)}
          />
          <TextRow
            label="tmux socket"
            restart={restart.has('tmuxSocket')}
            value={settings.tmuxSocket}
            busy={busy('tmuxSocket')}
            onChange={(v) => saveDebounced('tmuxSocket', v)}
          />
          <TextRow
            label="Adopt tmux socket"
            help="A foreign tmux socket whose panes may be adopted. Blank disables adoption."
            restart={restart.has('adoptTmuxSocket')}
            value={settings.adoptTmuxSocket}
            busy={busy('adoptTmuxSocket')}
            onChange={(v) => saveDebounced('adoptTmuxSocket', v)}
          />
          {systemdScopeSupported ? (
            <TextRow
              label="tmux systemd scope slice"
              help="Runs the tmux server's own scope under this systemd --user slice. Blank disables it."
              restart={restart.has('tmuxSessionScopeSlice')}
              value={settings.tmuxSessionScopeSlice}
              busy={busy('tmuxSessionScopeSlice')}
              onChange={(v) => saveDebounced('tmuxSessionScopeSlice', v)}
            />
          ) : (
            <div className="settings-row">
              <div className="settings-row-main">
                <div className="settings-row-info">
                  <span className="settings-row-label">tmux systemd scope slice</span>
                  <p className="transport-hint">{hostSystemdScopeUnavailableReason(hostInfo)}</p>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </SectionCard>
  );
}

export interface ChatTranscriptSearchSectionProps {
  mode: TranscriptSearchIndexMode;
  maxAgeDays: number | null;
  status: TranscriptSearchStatus | null;
  busyMode?: boolean;
  busyMaxAge?: boolean;
  reindexing?: boolean;
  retryingEmbeddings?: boolean;
  actionNotice?: string | null;
  actionError?: string | null;
  providersHref?: string;
  onChangeMode: (mode: TranscriptSearchIndexMode) => void;
  onChangeMaxAge: (maxAgeDays: number | null) => void;
  onReindex: () => void;
  onRetryEmbeddings: () => void;
}

export function formatTranscriptSearchMaxAgeLabel(days: number): string {
  if (days === 365) return 'Last 1 year';
  return `Last ${days} days`;
}

export function buildTranscriptSearchMaxAgeOptions(
  currentMaxAgeDays: number | null,
): Array<{ value: string; label: string }> {
  const options: Array<{ value: string; label: string }> = [
    { value: '', label: 'All history' },
    ...TRANSCRIPT_SEARCH_EMBEDDING_MAX_AGE_OPTIONS.map((days) => ({
      value: String(days),
      label: formatTranscriptSearchMaxAgeLabel(days),
    })),
  ];
  if (
    currentMaxAgeDays !== null &&
    !options.some((o) => o.value === String(currentMaxAgeDays))
  ) {
    options.push({
      value: String(currentMaxAgeDays),
      label: `Last ${currentMaxAgeDays} days`,
    });
  }
  return options;
}

/**
 * PA-322: Presentational "Chat Transcript Search" Settings section.
 *
 * Exported standalone so SettingsPage.test.tsx can verify mode toggle rendering,
 * endpoint disclosure, unconfigured prompt linking to Providers & Models,
 * embedding max-age selector, live status counts (sources, chunks embedded/total,
 * Codex/Opencode backfill, degraded notice), and Reindex / Retry triggers.
 */
export function ChatTranscriptSearchSection({
  mode,
  maxAgeDays,
  status,
  busyMode = false,
  busyMaxAge = false,
  reindexing = false,
  retryingEmbeddings = false,
  actionNotice = null,
  actionError = null,
  providersHref = hashForCurrentHost({ name: 'providers' }),
  onChangeMode,
  onChangeMaxAge,
  onReindex,
  onRetryEmbeddings,
}: ChatTranscriptSearchSectionProps): JSX.Element {
  const maxAgeOptions = buildTranscriptSearchMaxAgeOptions(maxAgeDays);
  const totalChunks = status?.chunkCount ?? 0;
  const embeddedChunks = status?.embeddedCount ?? 0;
  const pendingEmbeddings = status?.pendingEmbeddings ?? 0;
  const sourceCount = status?.sourceCount ?? 0;
  const backfill = status?.backfill ?? null;
  const progressTotal = Math.max(totalChunks, embeddedChunks + pendingEmbeddings);
  const progressPct =
    progressTotal > 0 ? Math.min(100, Math.round((embeddedChunks / progressTotal) * 100)) : 0;

  let pillTone: 'muted' | 'info' | 'warn' | 'ok' = 'info';
  let pillLabel = 'Keyword only';
  if (mode === 'off' || status?.state === 'disabled') {
    pillTone = 'muted';
    pillLabel = 'Off';
  } else if (status?.state === 'degraded') {
    pillTone = 'warn';
    pillLabel = 'Degraded';
  } else if (status?.state === 'backfilling' || backfill?.running) {
    pillTone = 'info';
    pillLabel = 'Backfilling…';
  } else if (
    status?.state === 'indexing' ||
    (mode === 'embeddings' && pendingEmbeddings > 0)
  ) {
    pillTone = 'info';
    pillLabel = 'Indexing…';
  } else if (mode === 'embeddings') {
    pillTone = 'ok';
    pillLabel = 'Hybrid ready';
  }

  const actionsDisabled = busyMode || busyMaxAge || reindexing || retryingEmbeddings;
  const backfillTotal =
    backfill ? backfill.completed + backfill.pending + backfill.failed : 0;
  const showBackfillDetails = backfill !== null && (backfillTotal > 0 || backfill.running);

  return (
    <SectionCard
      title="Chat Transcript Search"
      icon="search"
      desc="Indexes coding-agent and Pocket Agent chat transcripts on this host. Keyword search (SQLite FTS5) stays strictly local; semantic embeddings are opt-in and never contact any external endpoint until enabled."
    >
      <SelectRow
        label="Search index mode"
        help={
          mode === 'off'
            ? 'Transcript search is disabled. No new turns are indexed and zero embedding requests are made.'
            : mode === 'keyword'
              ? '100% local SQLite FTS5 keyword search. Zero external embedding requests are ever sent.'
              : 'Blends local keyword ranking (BM25) with semantic cosine similarity using your shared Embeddings model.'
        }
        value={mode}
        options={[
          { value: 'off', label: 'Off' },
          { value: 'keyword', label: 'Keyword only (local)' },
          { value: 'embeddings', label: 'Keyword + Semantic embeddings' },
        ]}
        busy={busyMode}
        testId="settings-transcript-search-mode"
        onChange={(v) => onChangeMode(v as TranscriptSearchIndexMode)}
      />

      {mode === 'embeddings' && (
        <>
          <div className="settings-row">
            <div
              className={`ts-settings-disclosure${status?.embeddingConfigured ? '' : ' ts-settings-disclosure--unconfigured'}`}
              data-testid="settings-transcript-search-disclosure"
            >
              {status?.embeddingConfigured && status.embeddingBaseUrl && status.embeddingModelId ? (
                <p className="transport-hint" style={{ margin: 0 }}>
                  Semantic indexing sends eligible chat turns and search queries to{' '}
                  {status.embeddingProviderLabel ? (
                    <>
                      <strong>{status.embeddingProviderLabel}</strong> (
                      <code>{status.embeddingBaseUrl}</code>)
                    </>
                  ) : (
                    <code>{status.embeddingBaseUrl}</code>
                  )}{' '}
                  using model <code>{status.embeddingModelId}</code>. Raw queries and transcript
                  content are never written to server logs. Configure in{' '}
                  <a
                    href={providersHref}
                    data-testid="settings-transcript-search-providers-link"
                  >
                    Providers and Models
                  </a>
                  .
                </p>
              ) : (
                <p className="transport-hint" style={{ margin: 0 }}>
                  No embedding model is configured yet — keyword search continues working locally.
                  Choose an embedding model in{' '}
                  <a
                    href={providersHref}
                    data-testid="settings-transcript-search-providers-link"
                  >
                    Settings → Providers and Models
                  </a>{' '}
                  to enable semantic ranking.
                </p>
              )}
            </div>
          </div>

          <SelectRow
            label="Embedding max age"
            help="Caps how far back background semantic embedding reaches to bound API volume and cost. Local keyword search still covers all indexed transcripts."
            value={maxAgeDays === null ? '' : String(maxAgeDays)}
            options={maxAgeOptions}
            busy={busyMaxAge}
            testId="settings-transcript-search-max-age"
            onChange={(v) => onChangeMaxAge(v === '' ? null : Number(v))}
          />
        </>
      )}

      <div className="settings-row">
        <div className="vault-settings-status-card" data-testid="settings-transcript-search-status">
          <div className="vault-settings-status-head">
            <span className={`vault-settings-pill tone-${pillTone}`} data-testid="settings-transcript-search-pill">
              {pillLabel}
            </span>
            <span className="vault-settings-status-counts" data-testid="settings-transcript-search-counts">
              {status === null
                ? 'Loading status…'
                : mode === 'off'
                  ? `${sourceCount} ${sourceCount === 1 ? 'source' : 'sources'} stored · indexing off`
                  : mode === 'embeddings'
                    ? `${sourceCount} ${sourceCount === 1 ? 'source' : 'sources'} · ${embeddedChunks} / ${totalChunks} chunks embedded${pendingEmbeddings > 0 ? ` (${pendingEmbeddings} pending)` : ''}`
                    : `${sourceCount} ${sourceCount === 1 ? 'source' : 'sources'} · ${totalChunks} ${totalChunks === 1 ? 'chunk' : 'chunks'} (FTS5)`}
            </span>
          </div>

          {mode === 'embeddings' && status !== null && totalChunks > 0 && (
            <div
              className="vault-settings-progress-track"
              role="progressbar"
              aria-valuenow={progressPct}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Transcript embedding progress"
            >
              <div
                className={`vault-settings-progress-fill${status.state === 'degraded' ? ' warn' : ''}`}
                style={{ width: `${progressPct}%` }}
              />
            </div>
          )}

          {status !== null && (
            <p className="transport-hint ts-settings-status-meta" data-testid="settings-transcript-search-backfill">
              {showBackfillDetails ? (
                <>
                  Codex/Opencode backfill: <strong>{backfill.completed}</strong> indexed
                  {backfill.pending > 0 ? ` · ${backfill.pending} pending` : ''}
                  {backfill.failed > 0 ? ` · ${backfill.failed} failed` : ''}
                  {backfill.failed > 0 && backfill.lastError ? ` (${backfill.lastError})` : ''}
                </>
              ) : (
                <>Codex/Opencode backfill: 0 pending</>
              )}
            </p>
          )}

          {status?.degradedError && mode !== 'off' && (
            <div
              className="vault-settings-degraded-box"
              role="status"
              data-testid="settings-transcript-search-degraded"
            >
              {status.degradedError}
            </div>
          )}

          {actionError && (
            <div className="error-box" role="alert" style={{ marginTop: 10 }}>
              {actionError}
            </div>
          )}

          {actionNotice && !actionError && (
            <div className="notice inline info" role="status" style={{ marginTop: 10, padding: '8px 10px' }}>
              {actionNotice}
            </div>
          )}

          {mode !== 'off' && (
            <div className="vault-settings-status-actions">
              <button
                type="button"
                className="ts-settings-action-btn"
                data-testid="settings-transcript-search-reindex"
                disabled={actionsDisabled}
                onClick={onReindex}
              >
                <Icon name="rotate" size={13} className={reindexing ? 'spin' : undefined} />
                <span>{reindexing ? 'Reindexing…' : 'Reindex'}</span>
              </button>
              {mode === 'embeddings' && (
                <button
                  type="button"
                  className={`ts-settings-action-btn${status?.state === 'degraded' || pendingEmbeddings > 0 ? ' primary' : ''}`}
                  data-testid="settings-transcript-search-retry-embeddings"
                  disabled={actionsDisabled || !status?.embeddingConfigured}
                  onClick={onRetryEmbeddings}
                >
                  <Icon
                    name="rotate"
                    size={13}
                    className={retryingEmbeddings ? 'spin' : undefined}
                  />
                  <span>{retryingEmbeddings ? 'Retrying…' : 'Retry embeddings'}</span>
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </SectionCard>
  );
}

/**
 * PA-322: Stateful wrapper wired to the host API client for SettingsPage (and
 * directly testable with an injected mock API client in SettingsPage.test.tsx).
 */
export function ChatTranscriptSearchSettingsCard({
  onApiError,
  apiOverride,
  providersHref,
}: {
  onApiError: (error: unknown) => void;
  apiOverride?: Pick<
    ApiClient,
    'getPlannerSettings' | 'updatePlannerSettings' | 'getTranscriptSearchStatus' | 'reindexTranscripts'
  >;
  providersHref?: string;
}): JSX.Element {
  const hostApi = useHostApi();
  const api = apiOverride ?? hostApi;

  const [mode, setMode] = useState<TranscriptSearchIndexMode>('keyword');
  const [maxAgeDays, setMaxAgeDays] = useState<number | null>(null);
  const [status, setStatus] = useState<TranscriptSearchStatus | null>(null);
  const [busyMode, setBusyMode] = useState(false);
  const [busyMaxAge, setBusyMaxAge] = useState(false);
  const [reindexing, setReindexing] = useState(false);
  const [retryingEmbeddings, setRetryingEmbeddings] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const refreshStatus = useCallback(async () => {
    try {
      const nextStatus = await api.getTranscriptSearchStatus();
      setStatus(nextStatus);
    } catch {
      // Non-fatal; settings controls remain usable.
    }
  }, [api]);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      api.getPlannerSettings().catch(() => null),
      api.getTranscriptSearchStatus().catch(() => null),
    ]).then(([plannerSettings, searchStatus]) => {
      if (cancelled) return;
      if (plannerSettings) {
        setMode(plannerSettings.transcriptSearchIndexMode ?? 'keyword');
        setMaxAgeDays(plannerSettings.transcriptSearchEmbeddingMaxAgeDays ?? null);
      } else if (searchStatus) {
        setMode(searchStatus.mode);
        if (searchStatus.embeddingMaxAgeDays !== undefined) {
          setMaxAgeDays(searchStatus.embeddingMaxAgeDays);
        }
      }
      if (searchStatus) {
        setStatus(searchStatus);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [api]);

  const shouldPoll =
    status !== null &&
    (status.state === 'indexing' ||
      status.state === 'backfilling' ||
      status.backfill.running ||
      (mode === 'embeddings' && status.pendingEmbeddings > 0));

  useEffect(() => {
    if (!shouldPoll) return;
    const timer = window.setInterval(() => {
      void refreshStatus();
    }, 4_000);
    return () => window.clearInterval(timer);
  }, [shouldPoll, refreshStatus]);

  const handleChangeMode = useCallback(
    async (nextMode: TranscriptSearchIndexMode) => {
      setBusyMode(true);
      setActionError(null);
      setActionNotice(null);
      try {
        const updated = await api.updatePlannerSettings({
          transcriptSearchIndexMode: nextMode,
        });
        setMode(updated.transcriptSearchIndexMode ?? nextMode);
        await refreshStatus();
      } catch (err) {
        onApiError(err);
        setActionError(
          err instanceof ApiError
            ? err.message
            : 'Could not update chat transcript search mode.',
        );
      } finally {
        setBusyMode(false);
      }
    },
    [api, onApiError, refreshStatus],
  );

  const handleChangeMaxAge = useCallback(
    async (nextMaxAgeDays: number | null) => {
      setBusyMaxAge(true);
      setActionError(null);
      setActionNotice(null);
      try {
        const updated = await api.updatePlannerSettings({
          transcriptSearchEmbeddingMaxAgeDays: nextMaxAgeDays,
        });
        setMaxAgeDays(updated.transcriptSearchEmbeddingMaxAgeDays ?? null);
        await refreshStatus();
      } catch (err) {
        onApiError(err);
        setActionError(
          err instanceof ApiError ? err.message : 'Could not update embedding max age.',
        );
      } finally {
        setBusyMaxAge(false);
      }
    },
    [api, onApiError, refreshStatus],
  );

  const handleReindex = useCallback(async () => {
    setReindexing(true);
    setActionError(null);
    setActionNotice(null);
    try {
      const res = await api.reindexTranscripts('incremental');
      setStatus(res.status);
      setActionNotice('Transcript search index refreshed.');
    } catch (err) {
      onApiError(err);
      setActionError(err instanceof ApiError ? err.message : 'Could not reindex transcripts.');
    } finally {
      setReindexing(false);
    }
  }, [api, onApiError]);

  const handleRetryEmbeddings = useCallback(async () => {
    setRetryingEmbeddings(true);
    setActionError(null);
    setActionNotice(null);
    try {
      const res = await api.reindexTranscripts('embeddings');
      setStatus(res.status);
      setActionNotice(
        res.status.state === 'degraded'
          ? null
          : res.status.pendingEmbeddings > 0
            ? 'Resumed background semantic embeddings.'
            : 'Semantic embeddings are up to date.',
      );
    } catch (err) {
      onApiError(err);
      setActionError(err instanceof ApiError ? err.message : 'Could not retry embeddings.');
    } finally {
      setRetryingEmbeddings(false);
    }
  }, [api, onApiError]);

  return (
    <ChatTranscriptSearchSection
      mode={mode}
      maxAgeDays={maxAgeDays}
      status={status}
      busyMode={busyMode}
      busyMaxAge={busyMaxAge}
      reindexing={reindexing}
      retryingEmbeddings={retryingEmbeddings}
      actionNotice={actionNotice}
      actionError={actionError}
      {...(providersHref !== undefined ? { providersHref } : {})}
      onChangeMode={(next) => void handleChangeMode(next)}
      onChangeMaxAge={(next) => void handleChangeMaxAge(next)}
      onReindex={() => void handleReindex()}
      onRetryEmbeddings={() => void handleRetryEmbeddings()}
    />
  );
}

export function SelectRow({
  label,
  help,
  value,
  options,
  busy,
  disabled,
  restart,
  testId,
  onChange,
}: {
  label: string;
  help?: string;
  value: string;
  options: { value: string; label: string }[];
  busy: boolean;
  disabled?: boolean;
  restart?: boolean;
  testId?: string;
  onChange: (value: string) => void;
}): JSX.Element {
  return (
    <div className="settings-row">
      <div className="settings-row-main">
        <div className="settings-row-info">
          <label className="settings-row-label">
            {label}
            <RestartBadge show={restart} />
          </label>
          {help && <p className="transport-hint">{help}</p>}
        </div>
        <div className="settings-row-control settings-select-control">
          <select
            className="settings-select"
            data-testid={testId}
            value={value}
            disabled={busy || disabled}
            onChange={(e) => onChange(e.target.value)}
          >
            {options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </div>
      </div>
    </div>
  );
}

function HostTagsRow({
  tags,
  onChange,
}: {
  tags: string[];
  busy: boolean;
  onChange: (next: string[]) => void;
}): JSX.Element {
  const joined = tags.join(', ');
  const [draft, setDraft] = useState(joined);
  const [tagError, setTagError] = useState<string | null>(null);
  const lastCommittedRef = useRef(joined);

  useEffect(() => {
    if (joined !== lastCommittedRef.current) {
      lastCommittedRef.current = joined;
      setDraft(joined);
      setTagError(null);
    }
  }, [joined]);

  const handleInputChange = (raw: string): void => {
    setDraft(raw);
    const parts = Array.from(
      new Set(
        raw
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean),
      ),
    );
    const invalid = parts.find((item) => !HOST_CAPABILITY_TAG_PATTERN.test(item));
    if (invalid !== undefined) {
      setTagError(
        `Invalid tag "${invalid}": use 1–40 lowercase letters, digits, hyphens or underscores.`,
      );
      return;
    }
    if (parts.length > 32) {
      setTagError('At most 32 tags are allowed.');
      return;
    }
    setTagError(null);
    lastCommittedRef.current = parts.join(', ');
    onChange(parts);
  };

  return (
    <div className="settings-row settings-row-stacked">
      <div className="settings-row-info">
        <label className="settings-row-label" htmlFor="host-tags-input">
          Host tags
        </label>
      </div>
      <div className="settings-row-control">
        <input
          id="host-tags-input"
          type="text"
          className="settings-input mono"
          value={draft}
          placeholder="ios-signing, gpu, photo-archive"
          spellCheck={false}
          onChange={(e) => handleInputChange(e.target.value)}
        />
      </div>
      {tags.length > 0 && (
        <div className="hub-host-cap-tags" aria-label="Configured host tags">
          {tags.map((tag) => (
            <span key={tag} className="hub-pill hub-tag-pill">
              {tag}
            </span>
          ))}
        </div>
      )}
      {tagError ? (
        <p className="transport-hint" style={{ color: 'var(--danger)' }} role="alert">
          {tagError}
        </p>
      ) : (
        <p className="transport-hint">
          Comma-separated short slugs (lowercase letters, digits, hyphens or underscores) shown on
          this host’s capability card.
        </p>
      )}
    </div>
  );
}
