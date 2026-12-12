import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  INSTALLABLE_AGENT_IDS,
  detectVersionDrift,
  type AgentInstallEvent,
  type InstallableAgentId,
} from '@pocketagent/protocol';
import { ApiError, type ApiClient } from '../api/client.js';
import { hostEndpoint } from '../api/host.js';
import {
  FLEET_INSTALLABLE_AGENT_LABELS,
  forceRestartHost,
  restartDrainedHosts,
  summarizeHostAgentUpdate,
  updateAgentOnHosts,
  updateAgentsOnHosts,
} from '../components/FleetMaintenanceSection.js';
import type { HostDirectory } from '../hosts/directory.js';
import type { HostRecord } from '../hosts/host-status.js';
import { HubPage } from './HubPage.js';

function makeHostRecord(overrides: Partial<HostRecord> & { id: string; label: string }): HostRecord {
  const { id, label, ...rest } = overrides;
  return {
    endpoint: hostEndpoint(id, `/h/${id}`),
    label,
    reportedName: label,
    status: 'online',
    compatibility: null,
    message: null,
    runningSessions: 0,
    version: '1.5.0',
    aliases: [],
    isDefault: false,
    canRemove: true,
    hubBound: true,
    hubHostId: id,
    hubBaseUrl: `http://${id}:8787`,
    drift: detectVersionDrift('1.5.0', '1.5.0'),
    capabilities: null,
    ...rest,
  };
}

function makeDirectory(hosts: readonly HostRecord[]): HostDirectory {
  return {
    source: 'hub',
    ready: true,
    hosts,
    canManage: true,
    manageHint: 'Added to the Hub registry.',
    proposeId: (l) => l,
    add: vi.fn(),
    hubVersion: '1.5.0',
    remove: vi.fn(),
    bind: vi.fn(),
    update: vi.fn(),
    refresh: vi.fn(),
    defaultBasePathFor: (id) => `/h/${id}`,
  };
}

describe('HubPage capability cards (PA-133)', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { location: { origin: 'http://hub.test:8788' } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders platform badge, description, tags, agents, tools, projects and Pocket Agents for a host with capabilities', () => {
    const macHost = makeHostRecord({
      id: 'mac01',
      label: 'mac-studio',
      isDefault: true,
      capabilities: {
        status: 'ok',
        fetchedAt: Date.now(),
        card: {
          capabilitiesVersion: 1,
          platform: 'darwin',
          arch: 'arm64',
          osVersion: '24.1.0',
          description: 'Has iOS distribution certificates and photo archive',
          tags: ['ios-signing', 'photo-archive'],
          agents: [
            {
              id: 'claude',
              displayName: 'Claude Code',
              available: true,
              setupState: 'ready',
              setupDetail: null,
              transports: ['terminal', 'structured'],
              structured: true,
            },
            {
              id: 'codex',
              displayName: 'Codex',
              available: true,
              setupState: 'signed-out',
              setupDetail: 'Run codex login',
              transports: ['terminal', 'structured'],
              structured: true,
            },
          ],
          executables: ['xcodebuild', 'swift', 'git'],
          projects: [
            {
              path: '/Users/dev/ios-app',
              name: 'ios-app',
              label: 'ios-app',
              gitRemoteUrl: 'https://github.com/acme/ios-app.git',
            },
          ],
          pocketAgents: [
            {
              id: 'pa-1',
              name: 'iOS Release Manager',
              defaultModelId: 'claude-sonnet-4-5',
              identityPrompt: 'Signs and uploads builds',
              enabledTools: ['bash'],
              skills: ['testflight'],
            },
          ],
          hasWorkspaceIndex: true,
          hardware: {
            cpu: { model: 'Apple M2 Max', threads: 12, limitThreads: null },
            memory: { totalBytes: 64 * 1024 ** 3, limitBytes: null },
            gpus: [{ vendor: 'apple', model: 'Apple M2 Max', vramBytes: null, source: 'sysfs' }],
            containerized: false,
          },
        },
      },
    });

    const html = renderToStaticMarkup(
      <HubPage
        directory={makeDirectory([macHost])}
        onOpenHost={vi.fn()}
        onOpenTemplates={vi.fn()}
        onOpenTemplate={vi.fn()}
        onOpenFleetChat={vi.fn()}
        onApiError={vi.fn()}
      />,
    );

    expect(html).toContain('macOS · arm64');
    expect(html).toContain('Has iOS distribution certificates and photo archive');
    expect(html).toContain('ios-signing');
    expect(html).toContain('photo-archive');
    expect(html).toContain('Hardware');
    expect(html).toContain('Apple M2 Max (12 threads) · 64 GB RAM · Apple M2 Max GPU');
    expect(html).toContain('Claude Code (ready)');
    expect(html).toContain('Codex (sign in needed)');
    expect(html).toContain('xcodebuild');
    expect(html).toContain('swift');
    expect(html).toContain('ios-app');
    expect(html).toContain('iOS Release Manager');
    expect(html).toContain('Workspace index');
    expect(html).toContain('Available');
  });

  it('renders containerized GPU/cgroup hardware summary on HubPage and supports older cards without hardware (PA-174)', () => {
    const gpuContainerHost = makeHostRecord({
      id: 'dev01',
      label: 'stone-dev01',
      capabilities: {
        status: 'ok',
        fetchedAt: Date.now(),
        card: {
          capabilitiesVersion: 1,
          platform: 'linux',
          arch: 'x64',
          osVersion: '6.8.0',
          description: '',
          tags: [],
          agents: [],
          executables: ['docker'],
          projects: [],
          pocketAgents: [],
          hardware: {
            cpu: { model: 'Intel Xeon', threads: 32, limitThreads: 8 },
            memory: { totalBytes: 128 * 1024 ** 3, limitBytes: 8 * 1024 ** 3 },
            gpus: [
              {
                vendor: 'nvidia',
                model: 'Quadro P1000',
                vramBytes: 4 * 1024 ** 3,
                source: 'smi',
              },
            ],
            containerized: true,
          },
        },
      },
    });
    const prePa174Host = makeHostRecord({
      id: 'old-cap',
      label: 'old-cap-host',
      capabilities: {
        status: 'ok',
        fetchedAt: Date.now(),
        card: {
          capabilitiesVersion: 1,
          platform: 'linux',
          arch: 'x64',
          osVersion: '6.1.0',
          description: '',
          tags: [],
          agents: [],
          executables: ['git'],
          projects: [],
          pocketAgents: [],
        },
      },
    });

    const html = renderToStaticMarkup(
      <HubPage
        directory={makeDirectory([gpuContainerHost, prePa174Host])}
        onOpenHost={vi.fn()}
        onOpenTemplates={vi.fn()}
        onOpenTemplate={vi.fn()}
        onOpenFleetChat={vi.fn()}
        onApiError={vi.fn()}
      />,
    );

    expect(html).toContain(
      'Intel Xeon (8/32 threads) · 8 GB / 128 GB RAM · Quadro P1000 (4 GB VRAM) · container',
    );
    expect(html).toContain('old-cap-host');
  });

  it('shows "Capabilities unavailable (upgrade host)" rather than an error when an older host answers 404', () => {
    const legacyHost = makeHostRecord({
      id: 'legacy01',
      label: 'legacy-linux',
      capabilities: {
        status: 'unavailable',
        fetchedAt: Date.now(),
      },
    });

    const html = renderToStaticMarkup(
      <HubPage
        directory={makeDirectory([legacyHost])}
        onOpenHost={vi.fn()}
        onOpenTemplates={vi.fn()}
        onOpenTemplate={vi.fn()}
        onOpenFleetChat={vi.fn()}
        onApiError={vi.fn()}
      />,
    );

    expect(html).toContain('Capabilities unavailable (upgrade host)');
    expect(html).not.toContain('hub-host-problem');
  });

  it('renders a "lite" badge and profile reason on a Windows lite host card, and omits it on a full Linux host (PA-275)', () => {
    const winLiteHost = makeHostRecord({
      id: 'win01',
      label: 'win-desktop',
      capabilities: {
        status: 'ok',
        fetchedAt: Date.now(),
        card: {
          capabilitiesVersion: 1,
          platform: 'win32',
          arch: 'x64',
          osVersion: '10.0.26200',
          description: '',
          tags: [],
          agents: [],
          executables: ['git', 'node'],
          projects: [],
          pocketAgents: [],
          profile: 'lite',
          profileReasons: ['Terminal sessions on this host end when the server restarts — no tmux on Windows'],
          processBackends: ['direct'],
          tmuxAdoption: false,
          systemdScope: false,
        },
      },
    });
    const linuxFullHost = makeHostRecord({
      id: 'lin01',
      label: 'linux-box',
      capabilities: {
        status: 'ok',
        fetchedAt: Date.now(),
        card: {
          capabilitiesVersion: 1,
          platform: 'linux',
          arch: 'x64',
          osVersion: '6.8.0',
          description: '',
          tags: [],
          agents: [],
          executables: ['git'],
          projects: [],
          pocketAgents: [],
          profile: 'full',
          profileReasons: [],
          processBackends: ['direct', 'tmux'],
          tmuxAdoption: true,
          systemdScope: true,
        },
      },
    });

    const winHtml = renderToStaticMarkup(
      <HubPage
        directory={makeDirectory([winLiteHost])}
        onOpenHost={vi.fn()}
        onOpenTemplates={vi.fn()}
        onOpenTemplate={vi.fn()}
        onOpenFleetChat={vi.fn()}
        onApiError={vi.fn()}
      />,
    );
    expect(winHtml).toContain('Windows · x64');
    expect(winHtml).toContain('hub-profile-pill lite');
    expect(winHtml).toContain('>lite<');
    expect(winHtml).toContain('<dt>Profile</dt>');
    expect(winHtml).toContain('Terminal sessions on this host end when the server restarts — no tmux on Windows');

    const linuxHtml = renderToStaticMarkup(
      <HubPage
        directory={makeDirectory([linuxFullHost])}
        onOpenHost={vi.fn()}
        onOpenTemplates={vi.fn()}
        onOpenTemplate={vi.fn()}
        onOpenFleetChat={vi.fn()}
        onApiError={vi.fn()}
      />,
    );
    expect(linuxHtml).toContain('Linux · x64');
    expect(linuxHtml).not.toContain('hub-profile-pill lite');
    expect(linuxHtml).not.toContain('<dt>Profile</dt>');
  });

  it('renders Tier 3 human-only maintenance controls with multi-select coding agent checkboxes, "Update Selected" and "Update All" on HubPage (PA-135, PA-180)', () => {
    const dev01 = makeHostRecord({ id: 'dev01', label: 'dev01' });
    const html = renderToStaticMarkup(
      <HubPage
        directory={makeDirectory([dev01])}
        onOpenHost={vi.fn()}
        onOpenTemplates={vi.fn()}
        onOpenTemplate={vi.fn()}
        onOpenFleetChat={vi.fn()}
        onApiError={vi.fn()}
      />,
    );

    expect(html).toContain('Host maintenance');
    expect(html).toContain('Coding agents to update');
    for (const id of INSTALLABLE_AGENT_IDS) {
      expect(html).toContain(FLEET_INSTALLABLE_AGENT_LABELS[id]);
    }
    expect(html).not.toContain('<select aria-label="Coding agent to update"');
    expect(html).toContain('Restart drained hosts');
    expect(html).toContain('id="hub-update-selected-agents-btn"');
    expect(html).toContain('>Update Selected<');
    expect(html).toContain('id="hub-update-all-agents-btn"');
    expect(html).toContain('>Update All<');
    // With no coding agent ticked yet, Update Selected starts disabled while Update All is enabled.
    expect(html).toMatch(/id="hub-update-selected-agents-btn"[^>]*disabled/);
    expect(html).not.toMatch(/id="hub-update-all-agents-btn"[^>]*disabled/);
  });

  it('restartDrainedHosts never sends force: true and reports 409 drain_blocked with blockers per host; forceRestartHost sends force: true for the single confirmed host (PA-135)', async () => {
    const dev01 = makeHostRecord({ id: 'dev01', label: 'dev01' });
    const dev02 = makeHostRecord({ id: 'dev02', label: 'dev02' });
    const calls: Array<{ hostId: string; force: boolean }> = [];

    const clientFactory = (host: HostRecord): ApiClient =>
      ({
        restartServer: async (force = false) => {
          calls.push({ hostId: host.hubHostId ?? host.endpoint.id, force });
          if ((host.hubHostId ?? host.endpoint.id) === 'dev02' && !force) {
            throw new ApiError('1 thing is mid-turn', 409, 'drain_blocked', [
              {
                kind: 'session',
                id: 'sess-99',
                title: 'Fix tests',
                agentDisplayName: 'Claude Code',
                cwd: '/repo',
                reason: 'mid_turn',
                since: 1_700_000_000_000,
              },
            ]);
          }
          return { restarting: true as const };
        },
      }) as unknown as ApiClient;

    const outcomes = await restartDrainedHosts([dev01, dev02], undefined, clientFactory);

    expect(calls).toEqual([
      { hostId: 'dev01', force: false },
      { hostId: 'dev02', force: false },
    ]);
    expect(outcomes.dev01?.status).toBe('restarting');
    expect(outcomes.dev02?.status).toBe('blocked');
    expect(outcomes.dev02?.blockers).toHaveLength(1);
    expect(outcomes.dev02?.blockers[0]?.id).toBe('sess-99');

    // Separate, explicit per-host force confirmation sends force: true for dev02 only.
    const forced = await forceRestartHost(dev02, clientFactory);
    expect(forced.status).toBe('restarting');
    expect(calls).toEqual([
      { hostId: 'dev01', force: false },
      { hostId: 'dev02', force: false },
      { hostId: 'dev02', force: true },
    ]);
  });

  it('updateAgentOnHosts updates one host at a time sequentially with action: update and streams each log (PA-135)', async () => {
    const dev01 = makeHostRecord({ id: 'dev01', label: 'dev01' });
    const dev02 = makeHostRecord({ id: 'dev02', label: 'dev02' });
    const eventsOrder: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const clientFactory = (host: HostRecord): ApiClient =>
      ({
        installAgent: async (
          id: string,
          onEvent: (event: AgentInstallEvent) => void,
          _afterSeq?: number,
          action?: string,
        ) => {
          const hostId = host.hubHostId ?? host.endpoint.id;
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          eventsOrder.push(`start:${hostId}:${id}:${action}`);
          onEvent({
            kind: 'install_started',
            id: 'claude',
            action: 'update',
            source: 'official',
            packageName: '@anthropic-ai/claude-code',
            version: null,
            attached: false,
          });
          onEvent({
            kind: 'install_log',
            seq: 2,
            text: `Updating on ${hostId}...\n`,
            truncated: false,
          });
          await new Promise((r) => setTimeout(r, 10));
          onEvent({ kind: 'install_finished', ok: true, error: null, setupState: 'ready' });
          eventsOrder.push(`end:${hostId}`);
          inFlight -= 1;
        },
      }) as unknown as ApiClient;

    const outcomes = await updateAgentOnHosts('claude', [dev01, dev02], undefined, clientFactory);

    expect(maxInFlight).toBe(1);
    expect(eventsOrder).toEqual([
      'start:dev01:claude:update',
      'end:dev01',
      'start:dev02:claude:update',
      'end:dev02',
    ]);
    expect(outcomes.dev01?.progress.status).toBe('succeeded');
    expect(outcomes.dev01?.progress.lines.join('\n')).toContain('Updating on dev01...');
    expect(outcomes.dev02?.progress.status).toBe('succeeded');
    expect(outcomes.dev02?.progress.lines.join('\n')).toContain('Updating on dev02...');
  });

  it('updateAgentsOnHosts updates multiple selected coding agents (or all coding agents) sequentially per host and isolates per-agent failures (PA-180)', async () => {
    const dev01 = makeHostRecord({ id: 'dev01', label: 'dev01' });
    const dev02 = makeHostRecord({ id: 'dev02', label: 'dev02' });
    const eventsOrder: string[] = [];
    const progressSummaries: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const clientFactory = (host: HostRecord): ApiClient =>
      ({
        installAgent: async (
          id: InstallableAgentId,
          onEvent: (event: AgentInstallEvent) => void,
          _afterSeq?: number,
          action?: string,
        ) => {
          const hostId = host.hubHostId ?? host.endpoint.id;
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          eventsOrder.push(`start:${hostId}:${id}:${action}`);
          onEvent({
            kind: 'install_started',
            id,
            action: 'update',
            source: 'official',
            packageName: id,
            version: null,
            attached: false,
          });
          onEvent({
            kind: 'install_log',
            seq: 1,
            text: `Updating ${id} on ${hostId}\n`,
            truncated: false,
          });
          await new Promise((r) => setTimeout(r, 5));
          if (hostId === 'dev01' && id === 'codex') {
            onEvent({
              kind: 'install_finished',
              ok: false,
              error: 'codex installer exited 1',
              setupState: 'not-installed',
            });
          } else {
            onEvent({ kind: 'install_finished', ok: true, error: null, setupState: 'ready' });
          }
          eventsOrder.push(`end:${hostId}:${id}`);
          inFlight -= 1;
        },
      }) as unknown as ApiClient;

    // Deliberately pass out-of-order and duplicate selection to verify canonical catalog order + deduplication.
    const selectedOutcomes = await updateAgentsOnHosts(
      ['agy', 'claude', 'codex', 'claude'],
      [dev01, dev02],
      (snap) => {
        if (snap.dev01) progressSummaries.push(`dev01:${summarizeHostAgentUpdate(snap.dev01)}`);
      },
      clientFactory,
    );

    expect(maxInFlight).toBe(1);
    expect(eventsOrder).toEqual([
      'start:dev01:claude:update',
      'end:dev01:claude',
      'start:dev01:codex:update',
      'end:dev01:codex',
      'start:dev01:agy:update',
      'end:dev01:agy',
      'start:dev02:claude:update',
      'end:dev02:claude',
      'start:dev02:codex:update',
      'end:dev02:codex',
      'start:dev02:agy:update',
      'end:dev02:agy',
    ]);

    expect(progressSummaries).toContain('dev01:Queued');
    expect(progressSummaries).toContain('dev01:Updating Claude Code (1/3)…');
    expect(progressSummaries).toContain('dev01:Updating Codex (2/3)…');
    expect(progressSummaries).toContain('dev01:Updating Antigravity (3/3)…');

    // dev01 had 1 failed agent (codex) and 2 succeeded (claude, agy) — failure is preserved rather than overwritten.
    expect(selectedOutcomes.dev01?.progress.status).toBe('failed');
    expect(selectedOutcomes.dev01?.progress.error).toContain('Codex: codex installer exited 1');
    expect(summarizeHostAgentUpdate(selectedOutcomes.dev01!)).toBe('2 updated, 1 failed');
    expect(selectedOutcomes.dev01?.agents.map((a) => `${a.agentId}:${a.progress.status}`)).toEqual([
      'claude:succeeded',
      'codex:failed',
      'agy:succeeded',
    ]);

    // dev02 succeeded on all 3 selected agents.
    expect(selectedOutcomes.dev02?.progress.status).toBe('succeeded');
    expect(summarizeHostAgentUpdate(selectedOutcomes.dev02!)).toBe('Updated (3/3)');

    // "Update All" passes INSTALLABLE_AGENT_IDS and updates all 5 coding agents on the target host.
    eventsOrder.length = 0;
    const allOutcomes = await updateAgentsOnHosts(INSTALLABLE_AGENT_IDS, [dev02], undefined, clientFactory);
    expect(eventsOrder).toEqual(
      INSTALLABLE_AGENT_IDS.flatMap((id) => [`start:dev02:${id}:update`, `end:dev02:${id}`]),
    );
    expect(allOutcomes.dev02?.agents).toHaveLength(INSTALLABLE_AGENT_IDS.length);
    expect(summarizeHostAgentUpdate(allOutcomes.dev02!)).toBe(
      `Updated (${INSTALLABLE_AGENT_IDS.length}/${INSTALLABLE_AGENT_IDS.length})`,
    );
  });

  it('shows Host vs Docker header badge, collapses long capability lists with +N more, and unifies Hub section cards (PA-179)', () => {
    const dockerHost = makeHostRecord({
      id: 'docker01',
      label: 'docker-worker',
      capabilities: {
        status: 'ok',
        fetchedAt: Date.now(),
        card: {
          capabilitiesVersion: 1,
          platform: 'linux',
          arch: 'x64',
          osVersion: '6.8.0',
          description: '',
          tags: [],
          agents: [
            { id: 'claude', displayName: 'Claude Code', available: true, setupState: 'ready', setupDetail: null, transports: ['terminal', 'structured'], structured: true },
            { id: 'codex', displayName: 'Codex', available: true, setupState: 'ready', setupDetail: null, transports: ['terminal', 'structured'], structured: true },
            { id: 'agy', displayName: 'Antigravity', available: true, setupState: 'ready', setupDetail: null, transports: ['terminal', 'structured'], structured: true },
            { id: 'opencode', displayName: 'Opencode', available: true, setupState: 'ready', setupDetail: null, transports: ['terminal', 'structured'], structured: true },
            { id: 'pi', displayName: 'Pi', available: true, setupState: 'ready', setupDetail: null, transports: ['terminal', 'structured'], structured: true },
          ],
          executables: ['docker', 'git', 'node', 'python3', 'cargo', 'go', 'playwright-cli'],
          projects: [
            { path: '/work/p1', name: 'p1', label: 'proj-alpha', gitRemoteUrl: null },
            { path: '/work/p2', name: 'p2', label: 'proj-beta', gitRemoteUrl: null },
            { path: '/work/p3', name: 'p3', label: 'proj-gamma', gitRemoteUrl: null },
            { path: '/work/p4', name: 'p4', label: 'proj-delta', gitRemoteUrl: null },
            { path: '/work/p5', name: 'p5', label: 'proj-epsilon', gitRemoteUrl: null },
          ],
          pocketAgents: [
            { id: 'pa-1', name: 'Agent One', defaultModelId: null, identityPrompt: null, enabledTools: [], skills: [] },
            { id: 'pa-2', name: 'Agent Two', defaultModelId: null, identityPrompt: null, enabledTools: [], skills: [] },
            { id: 'pa-3', name: 'Agent Three', defaultModelId: null, identityPrompt: null, enabledTools: [], skills: [] },
            { id: 'pa-4', name: 'Agent Four', defaultModelId: null, identityPrompt: null, enabledTools: [], skills: [] },
          ],
          hardware: {
            cpu: { model: 'AMD EPYC', threads: 16, limitThreads: 4 },
            memory: { totalBytes: 64 * 1024 ** 3, limitBytes: 16 * 1024 ** 3 },
            gpus: [],
            containerized: true,
          },
        },
      },
    });
    const bareMetalHost = makeHostRecord({
      id: 'bare01',
      label: 'bare-host',
      capabilities: {
        status: 'ok',
        fetchedAt: Date.now(),
        card: {
          capabilitiesVersion: 1,
          platform: 'linux',
          arch: 'x64',
          osVersion: '6.8.0',
          description: '',
          tags: [],
          agents: [],
          executables: [],
          projects: [],
          pocketAgents: [],
          hardware: {
            cpu: { model: 'AMD Ryzen', threads: 16, limitThreads: null },
            memory: { totalBytes: 64 * 1024 ** 3, limitBytes: null },
            gpus: [],
            containerized: false,
          },
        },
      },
    });

    const html = renderToStaticMarkup(
      <HubPage
        directory={makeDirectory([dockerHost, bareMetalHost])}
        onOpenHost={vi.fn()}
        onOpenTemplates={vi.fn()}
        onOpenTemplate={vi.fn()}
        onOpenFleetChat={vi.fn()}
        onApiError={vi.fn()}
      />,
    );

    // Host vs. Docker header pills
    expect(html).toContain('hub-env-pill docker');
    expect(html).toContain('>Docker<');
    expect(html).toContain('hub-env-pill host');
    expect(html).toContain('>Host<');

    // Long lists are truncated to their initial chip limit with "+N more" disclosure buttons
    expect(html).toContain('proj-alpha');
    expect(html).toContain('proj-beta');
    expect(html).toContain('proj-gamma');
    expect(html).not.toContain('proj-delta');
    expect(html).not.toContain('proj-epsilon');
    expect(html).toContain('Show 2 more agents');
    expect(html).toContain('Show 2 more tools');
    expect(html).toContain('Show 2 more projects');
    expect(html).toContain('Show 1 more Pocket Agents');

    // Unified card wrappers and typed URL inputs across MCP clients, Webhook routing, and Discovery
    expect(html).toContain('id="hub-mcp-url" type="url" class="settings-input"');
    expect(html).toContain('id="hub-webhook-routing-url" type="url" class="settings-input"');
    expect(html).toContain('hub-checkbox-inline');
  });

  it('renders Desktop control capability status on host cards (PA-278)', () => {
    const winHost = makeHostRecord({
      id: 'win01',
      label: 'win11-workstation',
      capabilities: {
        status: 'ok',
        fetchedAt: Date.now(),
        card: {
          capabilitiesVersion: 1,
          platform: 'win32',
          arch: 'x64',
          osVersion: '10.0.26200',
          description: 'Windows 11 desktop workstation',
          tags: ['windows'],
          agents: [],
          executables: ['git', 'node'],
          projects: [],
          pocketAgents: [],
          desktopControl: {
            available: false,
            enabled: true,
            state: 'secure-desktop',
            reason: 'A UAC prompt or lock screen is active on the Windows secure desktop.',
          },
        },
      },
    });

    const html = renderToStaticMarkup(
      <HubPage
        directory={makeDirectory([winHost])}
        onOpenHost={vi.fn()}
        onOpenTemplates={vi.fn()}
        onOpenTemplate={vi.fn()}
        onOpenFleetChat={vi.fn()}
        onApiError={vi.fn()}
      />,
    );

    expect(html).toContain('<dt>Desktop control</dt>');
    expect(html).toContain('Secure desktop (UAC / locked)');
    expect(html).toContain('A UAC prompt or lock screen is active');
  });

  it('renders macOS permission_missing state with exact System Settings paths on Hub host cards (PA-279)', () => {
    const macHost = makeHostRecord({
      id: 'mbp01',
      label: 'mbp',
      capabilities: {
        status: 'ok',
        fetchedAt: Date.now(),
        card: {
          capabilitiesVersion: 1,
          platform: 'darwin',
          arch: 'arm64',
          osVersion: '24.1.0',
          description: 'MacBook Pro',
          tags: ['macos'],
          agents: [],
          executables: ['swift', 'git'],
          projects: [],
          pocketAgents: [],
          desktopControl: {
            available: false,
            enabled: true,
            state: 'permission_missing',
            responsibleBinary: '/opt/homebrew/bin/node',
            reason:
              'macOS Accessibility permission is missing. Add /opt/homebrew/bin/node in System Settings > Privacy & Security > Accessibility.',
            missingPermissions: [
              {
                id: 'accessibility',
                label: 'Accessibility',
                settingsPath: 'System Settings > Privacy & Security > Accessibility',
              },
            ],
          },
        },
      },
    });

    const html = renderToStaticMarkup(
      <HubPage
        directory={makeDirectory([macHost])}
        onOpenHost={vi.fn()}
        onOpenTemplates={vi.fn()}
        onOpenTemplate={vi.fn()}
        onOpenFleetChat={vi.fn()}
        onApiError={vi.fn()}
      />,
    );

    expect(html).toContain('<dt>Desktop control</dt>');
    expect(html).toContain('Missing permission');
    expect(html).toContain('/opt/homebrew/bin/node');
    expect(html).toContain('Accessibility (System Settings &gt; Privacy &amp; Security &gt; Accessibility)');
    expect(html).not.toContain('Unavailable');
  });
});

