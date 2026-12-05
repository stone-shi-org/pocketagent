import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type {
  McpAuthKind,
  McpRegistrySummary,
  McpTransportKind,
  TestMcpRegistryResponse,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { listHubTemplates } from '../api/hub.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { ExportFromHostDialog } from './ExportFromHostDialog.js';
import { Icon } from './Icon.js';
import { useHostApi, useHostEndpoint } from '../hosts/HostContext.js';
import { exportMcpRegistryPayload } from '../agent/hub-template-export.js';
import { exportToJsonFile } from '../agent/json-transfer.js';
import { useJsonImport } from '../hooks/useJsonImport.js';

interface Props {
  onApiError: (error: unknown) => void;
  /** Called after a successful create/update/delete/test, so the parent's own
      `Tools` list (which merges in every registry's cached tools) reloads
      too — mirrors how every other mutation on this page already triggers
      `load()`. */
  onChanged: () => void;
}

interface FormState {
  name: string;
  description: string;
  transport: McpTransportKind;
  url: string;
  authKind: McpAuthKind;
  bearerToken: string;
  headerName: string;
  headerValue: string;
  enabled: boolean;
}

function blankForm(): FormState {
  return {
    name: '',
    description: '',
    transport: 'streamable_http',
    url: '',
    authKind: 'none',
    bearerToken: '',
    headerName: '',
    headerValue: '',
    enabled: true,
  };
}

function formFor(registry: McpRegistrySummary): FormState {
  return {
    name: registry.name,
    description: registry.description ?? '',
    transport: registry.transport,
    url: registry.url,
    authKind: registry.authKind,
    // Always empty: there is no reveal endpoint, so the editor genuinely does
    // not have the stored secret to prefill. Blank on save means "keep it".
    bearerToken: '',
    headerName: registry.headerName ?? '',
    headerValue: '',
    enabled: registry.enabled,
  };
}

/** Above this (or with a line break) a description is clamped to two lines
    with a "Show more" toggle — server-reported `instructions` routinely run to
    a couple of thousand characters and made the registry list very long. */
const CLAMP_THRESHOLD_CHARS = 160;

function needsClamp(text: string): boolean {
  return text.length > CLAMP_THRESHOLD_CHARS || text.includes('\n');
}

export function ClampedText({ text, className }: { text: string; className: string }): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const clampable = needsClamp(text);
  return (
    <div className={className}>
      <span className={clampable && !expanded ? 'mcp-registry-clamped' : 'mcp-registry-expanded'}>{text}</span>
      {clampable && (
        <button
          type="button"
          className="mcp-registry-more"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? 'Show less' : 'Show more'}
        </button>
      )}
    </div>
  );
}

/** The add/edit form as a modal — it used to render below the whole registry
    list, so "Edit" on the first card opened a form far off-screen. Escape
    closes it (not while saving); the backdrop does not, so a stray click
    can't throw away a half-typed URL or token. */
export function McpRegistryDialog({
  title,
  busy,
  onClose,
  children,
}: {
  title: string;
  busy: boolean;
  onClose: () => void;
  children: ReactNode;
}): JSX.Element {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, busy]);

  return (
    <div className="dialog-backdrop" role="presentation">
      <div className="dialog mcp-registry-dialog" role="dialog" aria-modal="true" aria-label={title}>
        <h2>{title}</h2>
        {children}
      </div>
    </div>
  );
}

/**
 * PA-37: manage MCP (Model Context Protocol) registries — remote servers
 * whose tools join the planner's own tool-calling loop through the
 * `list_mcp_tools`/`call_mcp_tool` meta-tools.
 *
 * Follow-up (reporter: "Let's not list the mcp tool as separate tools to
 * allow/disallow. Let's just enable/disable mcp as whole for global or each
 * agent. So mcp list will add something to enable or disable [...]"):
 * individual MCP tools are **not** listed in the global "Tools" settings
 * section the way native tools are — this section instead owns the one
 * global on/off switch for MCP as a whole (`PlannerSettingsDto.mcpEnabled`);
 * the per-agent half of that same switch lives on each agent's own editor
 * page, in its own "MCP" section that can flip the switch but cannot touch
 * any registry's settings.
 *
 * Registry CRUD itself is modeled directly on `CustomClaudeProvidersSection`:
 * an explicit **Save** rather than autosave (this is a live connection
 * target, not a preference — a half-typed URL must never be pushed into a
 * real connection attempt on every keystroke), a password-style secret field
 * with no reveal, and blank-on-edit meaning "keep the stored value".
 */
export function McpRegistriesSection({ onApiError, onChanged }: Props): JSX.Element {
  const api = useHostApi();
  const [registries, setRegistries] = useState<McpRegistrySummary[] | null>(null);
  const [encryptionAvailable, setEncryptionAvailable] = useState(true);
  const [mcpEnabled, setMcpEnabledState] = useState(true);
  const [togglingMcpEnabled, setTogglingMcpEnabled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const endpoint = useHostEndpoint();
  const [hubAvailable, setHubAvailable] = useState(false);
  const [exportTemplateOpen, setExportTemplateOpen] = useState(false);
  const [importSuccess, setImportSuccess] = useState<string | null>(null);
  /** `null` = closed, `'new'` = create, otherwise the id being edited. */
  const [editing, setEditing] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(blankForm);
  const [confirmingDelete, setConfirmingDelete] = useState<McpRegistrySummary | null>(null);
  const [testResults, setTestResults] = useState<Record<string, TestMcpRegistryResponse | 'testing'>>({});
  const editingRegistry = editing && editing !== 'new' ? registries?.find((x) => x.id === editing) ?? null : null;

  useEffect(() => {
    let cancelled = false;
    listHubTemplates()
      .then(() => {
        if (!cancelled) setHubAvailable(true);
      })
      .catch(() => {
        if (!cancelled) setHubAvailable(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const { trigger: triggerImport, fileInputProps } = useJsonImport({
    expectedKind: 'mcp-registry',
    onSuccess: async ({ data }) => {
      setError(null);
      setImportSuccess(null);
      setBusy(true);
      try {
        const list = Array.isArray(data) ? data : [data];
        let importedCount = 0;
        for (const rawItem of list) {
          const item = rawItem as {
            name: string;
            transport: McpTransportKind;
            url: string;
            authKind: McpAuthKind;
            headerName?: string | null;
            description?: string | null;
            enabled?: boolean;
          };
          await api.createMcpRegistry({
            name: item.name,
            transport: item.transport,
            url: item.url,
            authKind: 'none',
            description: item.description ?? undefined,
            enabled: item.enabled ?? true,
          });
          importedCount++;
        }
        await load();
        onChanged();
        setImportSuccess(
          importedCount === 1
            ? 'Imported 1 MCP registry successfully.'
            : `Imported ${importedCount} MCP registries successfully.`,
        );
      } catch (err) {
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not import MCP registry.');
      } finally {
        setBusy(false);
      }
    },
    onError: (err) => {
      setError(err);
      setImportSuccess(null);
    },
  });

  const exportRegistry = (r: McpRegistrySummary): void => {
    const payload = exportMcpRegistryPayload(r);
    exportToJsonFile('mcp-registry', payload, r.name);
  };

  const exportAllRegistries = (): void => {
    if (!registries || registries.length === 0) return;
    const payloads = registries.map(exportMcpRegistryPayload);
    exportToJsonFile('mcp-registry', payloads, 'all');
  };

  const load = useCallback(async () => {
    try {
      const [registriesRes, settings] = await Promise.all([api.listMcpRegistries(), api.getPlannerSettings()]);
      setRegistries(registriesRes.registries);
      setEncryptionAvailable(registriesRes.encryptionAvailable);
      setMcpEnabledState(settings.mcpEnabled);
      setError(null);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not load MCP registries.');
    }
  }, [onApiError]);

  useEffect(() => {
    void load();
  }, [load]);

  async function toggleMcpEnabled(next: boolean): Promise<void> {
    setTogglingMcpEnabled(true);
    try {
      const settings = await api.updatePlannerSettings({ mcpEnabled: next });
      setMcpEnabledState(settings.mcpEnabled);
      onChanged();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not update the MCP switch.');
    } finally {
      setTogglingMcpEnabled(false);
    }
  }

  function patch(next: Partial<FormState>): void {
    setForm((prev) => ({ ...prev, ...next }));
  }

  function openCreate(): void {
    setForm(blankForm());
    setEditing('new');
    setError(null);
  }

  function openEdit(registry: McpRegistrySummary): void {
    setForm(formFor(registry));
    setEditing(registry.id);
    setError(null);
  }

  const problem = ((): string | null => {
    if (form.name.trim().length === 0) return 'A name is required.';
    if (form.url.trim().length === 0) return 'A URL is required.';
    if (form.authKind === 'bearer' && editing === 'new' && form.bearerToken.trim().length === 0) {
      return 'A bearer token is required.';
    }
    if (form.authKind === 'header') {
      if (form.headerName.trim().length === 0) return 'A header name is required.';
      if (editing === 'new' && form.headerValue.trim().length === 0) return 'A header value is required.';
    }
    return null;
  })();

  async function save(): Promise<void> {
    if (problem !== null || editing === null) return;
    setBusy(true);
    try {
      const common = {
        name: form.name.trim(),
        // Sent even when blank — an empty string is how an edit clears a
        // previously-written description back to `null` (create has nothing
        // to clear, so this is a no-op there beyond "leave it unset").
        description: form.description.trim(),
        transport: form.transport,
        url: form.url.trim(),
        authKind: form.authKind,
        enabled: form.enabled,
        ...(form.authKind === 'header' ? { headerName: form.headerName.trim() } : {}),
      };
      if (editing === 'new') {
        await api.createMcpRegistry({
          ...common,
          ...(form.authKind === 'bearer' ? { bearerToken: form.bearerToken } : {}),
          ...(form.authKind === 'header' ? { headerValue: form.headerValue } : {}),
        });
      } else {
        await api.updateMcpRegistry(editing, {
          ...common,
          // Omitted entirely when blank, so the server's "keep the stored
          // secret" path is taken rather than relying on it to re-check.
          ...(form.authKind === 'bearer' && form.bearerToken.trim() ? { bearerToken: form.bearerToken } : {}),
          ...(form.authKind === 'header' && form.headerValue.trim() ? { headerValue: form.headerValue } : {}),
        });
      }
      setEditing(null);
      await load();
      onChanged();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not save the MCP registry.');
    } finally {
      setBusy(false);
    }
  }

  async function remove(registry: McpRegistrySummary): Promise<void> {
    setBusy(true);
    try {
      await api.deleteMcpRegistry(registry.id);
      setConfirmingDelete(null);
      if (editing === registry.id) setEditing(null);
      await load();
      onChanged();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not delete the MCP registry.');
    } finally {
      setBusy(false);
    }
  }

  // PA-37 follow-up round two: a quick inline toggle for the registry's own
  // *global* switch — "we can globally disable bamboo mcp but allow Jira
  // mcp" — right on the row, rather than requiring Edit -> uncheck Enabled
  // -> Save for what is otherwise a one-field, no-secret-touching change.
  // A one-click adoption of the server's own reported `instructions` (most
  // servers don't set one — arr-mcp does, as of this deployment) into the
  // user-authored `description` column. Never automatic: overwriting a
  // human's own wording on every reconnect the moment a server started
  // reporting something would be surprising, so this is the only path that
  // writes it.
  async function useReportedInstructions(registry: McpRegistrySummary): Promise<void> {
    if (!registry.reportedInstructions) return;
    setBusy(true);
    try {
      await api.updateMcpRegistry(registry.id, { description: registry.reportedInstructions });
      await load();
      onChanged();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not update the registry.');
    } finally {
      setBusy(false);
    }
  }

  async function toggleRegistryEnabled(registry: McpRegistrySummary, enabled: boolean): Promise<void> {
    setBusy(true);
    try {
      await api.updateMcpRegistry(registry.id, { enabled });
      await load();
      onChanged();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not update the registry.');
    } finally {
      setBusy(false);
    }
  }

  async function test(registry: McpRegistrySummary, refresh: boolean): Promise<void> {
    setTestResults((prev) => ({ ...prev, [registry.id]: 'testing' }));
    try {
      const result = refresh ? await api.refreshMcpRegistryTools(registry.id) : await api.testMcpRegistry(registry.id);
      setTestResults((prev) => ({ ...prev, [registry.id]: result }));
      await load();
      onChanged();
    } catch (err) {
      onApiError(err);
      setTestResults((prev) => ({
        ...prev,
        [registry.id]: { ok: false, message: err instanceof ApiError ? err.message : 'Test failed.', latencyMs: 0, toolCount: null },
      }));
    }
  }

  return (
    <>
      <p className="transport-hint" style={{ marginBottom: 10 }}>
        Remote MCP (Model Context Protocol) servers. Their tools are not listed individually — an
        agent either has MCP access or it doesn't, switched on below globally and per agent (each
        agent's own editor page has its own "MCP" section with just this one switch — it cannot
        change what a registry is). A new registry is connected to once immediately on save; if
        that fails (a wrong URL, an unreachable host), it's still saved so you can fix it and use
        "Test connection" to retry.
      </p>

      <label className="planner-checkbox-row" style={{ marginBottom: 14 }}>
        <input
          type="checkbox"
          checked={mcpEnabled}
          disabled={togglingMcpEnabled}
          onChange={(e) => void toggleMcpEnabled(e.target.checked)}
        />
        <span>
          <strong>Enable MCP</strong> — the global switch. Off hides every registry's tools from
          every agent, even one with its own per-agent switch on, and even a fully configured,
          reachable registry.
        </span>
      </label>

      {!encryptionAvailable && (
        <div className="warn-callout" role="alert">
          Set <code>POCKETAGENT_SETTINGS_ENC_KEY</code> in <code>.env</code> and restart to enable
          bearer/header auth for an MCP registry — a token is stored encrypted, and there is no key to
          encrypt it with yet. A registry with no auth still works.
        </div>
      )}

      {error && editing === null && (
        <div className="error-box" role="alert">
          {error}
        </div>
      )}

      {importSuccess !== null && (
        <div className="success-box" role="status">
          {importSuccess}
        </div>
      )}

      <input {...fileInputProps} />

      {registries === null ? (
        <div className="spinner">Loading…</div>
      ) : registries.length === 0 ? (
        <p className="planner-row-meta">No MCP registries yet.</p>
      ) : (
        <div className="mcp-registry-list">
          {registries.map((r) => {
            const result = testResults[r.id];
            return (
              <div key={r.id} className={`mcp-registry-card${r.enabled ? '' : ' disabled'}`}>
                <div className="mcp-registry-card-header">
                  <div className="mcp-registry-card-title">
                    <label className="planner-checkbox-row" style={{ display: 'inline-flex', marginRight: 4 }}>
                      <input
                        type="checkbox"
                        checked={r.enabled}
                        disabled={busy}
                        aria-label={`Enable ${r.name} globally`}
                        onChange={(e) => void toggleRegistryEnabled(r, e.target.checked)}
                      />
                    </label>
                    <strong>{r.name}</strong>
                    <span className="planner-row-meta">
                      ({r.transport === 'streamable_http' ? 'Streamable HTTP' : 'HTTP+SSE'})
                    </span>
                    {!r.enabled && <span className="settings-badge">Disabled</span>}
                    {r.cooldownUntil && r.cooldownUntil > Date.now() && (
                      <span className="settings-badge" style={{ color: 'var(--warn)' }}>
                        Cooling down until {new Date(r.cooldownUntil).toLocaleTimeString()}
                      </span>
                    )}
                  </div>
                  <div className="mcp-registry-card-header-actions">
                    <button
                      type="button"
                      className="planner-btn"
                      disabled={busy}
                      onClick={() => openEdit(r)}
                      title={`Edit ${r.name}`}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className="planner-btn danger"
                      disabled={busy}
                      onClick={() => setConfirmingDelete(r)}
                      aria-label={`Delete ${r.name}`}
                      title={`Delete ${r.name}`}
                    >
                      <Icon name="trash" size={14} />
                    </button>
                  </div>
                </div>

                <div className="mcp-registry-card-body">
                  {r.description && <ClampedText className="mcp-registry-description" text={r.description} />}
                  {!r.description && r.reportedInstructions && (
                    <div className="mcp-registry-suggestion">
                      <div className="mcp-registry-suggestion-text">
                        <span className="mcp-registry-suggestion-label">Server suggestion</span>
                        <ClampedText className="mcp-registry-description" text={r.reportedInstructions} />
                      </div>
                      <button
                        type="button"
                        className="planner-btn"
                        style={{ padding: '1px 6px', fontSize: '11px', flexShrink: 0 }}
                        disabled={busy}
                        onClick={() => void useReportedInstructions(r)}
                      >
                        Use as description
                      </button>
                    </div>
                  )}

                  <div className="mcp-registry-url">
                    <code>{r.url}</code>
                  </div>

                  <div className="mcp-registry-status">
                    <span>
                      {r.lastConnectedAt
                        ? `${r.toolCount} tool(s), last connected ${new Date(r.lastConnectedAt).toLocaleString()}`
                        : 'Never connected'}
                      {/* PA-118: the protocol revision the last connection agreed
                          on — 2026-07-28 (stateless) or a 2025-era handshake. */}
                      {r.protocolVersion && ` · MCP ${r.protocolVersion}`}
                      {r.lastError && <span className="mcp-registry-error"> — last error: {r.lastError}</span>}
                    </span>
                  </div>

                  {result && result !== 'testing' && (
                    <div className={`mcp-registry-test-result ${result.ok ? 'ok' : 'fail'}`}>
                      <span>
                        {result.ok ? '✓' : '✗'} {result.message} ({result.latencyMs}ms)
                      </span>
                    </div>
                  )}
                </div>

                <div className="mcp-registry-card-footer">
                  <button
                    type="button"
                    className="planner-btn"
                    disabled={busy || result === 'testing'}
                    onClick={() => void test(r, false)}
                  >
                    {result === 'testing' ? 'Testing…' : 'Test connection'}
                  </button>
                  <button
                    type="button"
                    className="planner-btn"
                    disabled={busy || result === 'testing'}
                    onClick={() => void test(r, true)}
                  >
                    Refresh tools
                  </button>
                  <button
                    type="button"
                    className="planner-btn"
                    disabled={busy}
                    title="Export to JSON"
                    onClick={() => exportRegistry(r)}
                  >
                    <Icon name="download" size={14} /> Export
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="planner-inline" style={{ marginTop: 12, display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <button type="button" className="planner-btn" disabled={busy} onClick={openCreate}>
          <Icon name="plus" size={14} /> Add MCP registry
        </button>
        <button
          type="button"
          className="planner-btn"
          disabled={busy || !registries || registries.length === 0}
          onClick={exportAllRegistries}
        >
          <Icon name="download" size={14} /> Export all JSON
        </button>
        <button
          type="button"
          className="planner-btn"
          disabled={busy}
          onClick={triggerImport}
        >
          <Icon name="upload" size={14} /> Import JSON
        </button>
        {hubAvailable && (
          <button
            type="button"
            className="planner-btn"
            disabled={busy || !registries || registries.length === 0}
            onClick={() => setExportTemplateOpen(true)}
          >
            <Icon name="template" size={14} /> Export to template…
          </button>
        )}
      </div>

      {editing !== null && (
        <McpRegistryDialog
          title={editing === 'new' ? 'New MCP registry' : `Edit ${editingRegistry?.name ?? 'MCP registry'}`}
          busy={busy}
          onClose={() => setEditing(null)}
        >
          {error && (
            <div className="error-box" role="alert">
              {error}
            </div>
          )}

          <div className="planner-field">
            <label htmlFor="mcp-name">Name</label>
            <input
              id="mcp-name"
              type="text"
              placeholder="Jira MCP"
              value={form.name}
              disabled={busy}
              onChange={(e) => patch({ name: e.target.value })}
            />
          </div>

          <div className="planner-field">
            <label htmlFor="mcp-description">Description</label>
            <textarea
              id="mcp-description"
              rows={4}
              placeholder="Manages the *arr stack (Sonarr/Radarr/Lidarr) — TV, movie, and music downloads"
              value={form.description}
              disabled={busy}
              onChange={(e) => patch({ description: e.target.value })}
            />
            <p className="planner-row-meta">
              What this server is *for* — every agent's <code>list_mcp_tools</code> reads this to decide
              whether to load this registry's tools at all, before ever seeing one of their schemas.
              Leave it blank to use the server's own instructions (when it reports any); anything
              written here replaces them.
            </p>
            {editingRegistry?.reportedInstructions && form.description.trim() !== '' && (
              <button
                type="button"
                className="planner-btn"
                style={{ padding: '1px 6px', fontSize: '11px', alignSelf: 'flex-start' }}
                disabled={busy}
                onClick={() => patch({ description: '' })}
              >
                Clear (use the server's instructions)
              </button>
            )}
          </div>

          <div className="planner-field">
            <label htmlFor="mcp-transport">Transport</label>
            <select
              id="mcp-transport"
              value={form.transport}
              disabled={busy}
              onChange={(e) => patch({ transport: e.target.value as McpTransportKind })}
            >
              <option value="streamable_http">Streamable HTTP (recommended)</option>
              <option value="sse">HTTP + SSE (legacy)</option>
            </select>
          </div>

          <div className="planner-field">
            <label htmlFor="mcp-url">URL</label>
            <input
              id="mcp-url"
              type="text"
              placeholder="https://mcp.example.com/jira"
              value={form.url}
              disabled={busy}
              onChange={(e) => patch({ url: e.target.value })}
            />
          </div>

          <div className="planner-field">
            <label htmlFor="mcp-auth">Authentication</label>
            <select
              id="mcp-auth"
              value={form.authKind}
              disabled={busy}
              onChange={(e) => patch({ authKind: e.target.value as McpAuthKind })}
            >
              <option value="none">None</option>
              <option value="bearer">Bearer token</option>
              <option value="header">Custom header</option>
            </select>
          </div>

          {form.authKind === 'bearer' && (
            <div className="planner-field">
              <label htmlFor="mcp-bearer">Bearer token</label>
              <input
                id="mcp-bearer"
                type="password"
                autoComplete="new-password"
                placeholder={editing === 'new' ? 'token…' : '••••••••  (leave blank to keep)'}
                value={form.bearerToken}
                disabled={busy || !encryptionAvailable}
                onChange={(e) => patch({ bearerToken: e.target.value })}
              />
              <p className="planner-row-meta">
                Sent as <code>Authorization: Bearer &lt;token&gt;</code>. Stored encrypted, never sent
                back to this page.
              </p>
            </div>
          )}

          {form.authKind === 'header' && (
            <>
              <div className="planner-field">
                <label htmlFor="mcp-header-name">Header name</label>
                <input
                  id="mcp-header-name"
                  type="text"
                  placeholder="X-API-Key"
                  value={form.headerName}
                  disabled={busy || !encryptionAvailable}
                  onChange={(e) => patch({ headerName: e.target.value })}
                />
              </div>
              <div className="planner-field">
                <label htmlFor="mcp-header-value">Header value</label>
                <input
                  id="mcp-header-value"
                  type="password"
                  autoComplete="new-password"
                  placeholder={editing === 'new' ? 'value…' : '••••••••  (leave blank to keep)'}
                  value={form.headerValue}
                  disabled={busy || !encryptionAvailable}
                  onChange={(e) => patch({ headerValue: e.target.value })}
                />
                <p className="planner-row-meta">Stored encrypted, never sent back to this page.</p>
              </div>
            </>
          )}

          <label className="planner-checkbox-row" style={{ margin: '10px 0' }}>
            <input
              type="checkbox"
              checked={form.enabled}
              disabled={busy}
              onChange={(e) => patch({ enabled: e.target.checked })}
            />
            <span>
              <strong>Enabled</strong> — off hides every one of this registry's tools from every agent
              without deleting it or its stored secret.
            </span>
          </label>

          {problem !== null && <p className="planner-row-meta">{problem}</p>}

          <div className="dialog-actions">
            <button type="button" disabled={busy} onClick={() => setEditing(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy || problem !== null}
              onClick={() => void save()}
            >
              {busy ? 'Saving…' : 'Save registry'}
            </button>
          </div>
        </McpRegistryDialog>
      )}

      {confirmingDelete && (
        <ConfirmDialog
          title={`Delete ${confirmingDelete.name}?`}
          body={
            'The stored secret is deleted with it, along with any per-agent or global enable/disable ' +
            'decisions recorded for its tools.'
          }
          confirmLabel="Delete"
          busy={busy}
          onConfirm={() => void remove(confirmingDelete)}
          onCancel={() => setConfirmingDelete(null)}
        />
      )}

      {exportTemplateOpen && (
        <ExportFromHostDialog
          preselectedHostId={endpoint.id}
          initialKind="mcp-registry"
          onClose={() => setExportTemplateOpen(false)}
          onExported={() => {
            setImportSuccess('Exported MCP registry template(s) to Hub successfully.');
          }}
          onApiError={onApiError}
        />
      )}
    </>
  );
}
