import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { WebhookExportData, type WebhookHistoryEntry } from '@pocketagent/protocol';
import { DEFAULT_HOST } from '../api/host.js';
import { HostProvider } from '../hosts/HostContext.js';
import { WebhookCallDetailDialog } from './WebhookCallDetailDialog.js';

function makeDeliveryEntry(
  overrides: Partial<Extract<WebhookHistoryEntry, { kind: 'delivery' }>> = {},
): Extract<WebhookHistoryEntry, { kind: 'delivery' }> {
  return {
    kind: 'delivery',
    id: 'del-1',
    webhookId: 'wh-1',
    webhookName: 'Forgejo CI',
    agent: 'claude',
    status: 'succeeded',
    trigger: 'delivery',
    signatureState: 'valid',
    event: 'action_run_failure',
    eventType: 'Failed',
    issueKey: 'stoneshi/iqb:build.yml',
    projectKey: 'stoneshi/iqb',
    actor: 'stoneshi',
    reason: null,
    skipPermissionsEnabled: false,
    queueSkippedByLabel: false,
    payloadBytes: 512,
    payloadTruncated: false,
    receivedAt: Date.now() - 5_000,
    startedAt: Date.now() - 4_000,
    finishedAt: Date.now() - 1_000,
    sessionId: 'sess-1',
    agentSessionId: 'conv-1',
    plannerChatId: null,
    cwd: '/repos/iqb',
    error: null,
    queuedAt: null,
    queuePosition: null,
    queueKey: null,
    retryOf: null,
    retryProblem: null,
    remoteHostId: null,
    remoteRef: null,
    remoteState: null,
    routedToPushingSession: false,
    pushWatchId: null,
    pushRoutingFallbackReason: null,
    ...overrides,
  };
}

describe('PA-301: Webhook push-session routing UI observability & export round-trip', () => {
  it('renders push-session routing and push watch facts when routed to pushing session', () => {
    const html = renderToStaticMarkup(
      <HostProvider endpoint={DEFAULT_HOST}>
        <WebhookCallDetailDialog
          entry={makeDeliveryEntry({
            routedToPushingSession: true,
            pushWatchId: 'ciw-abc123',
            pushRoutingFallbackReason: null,
          })}
          onClose={() => {}}
          onApiError={() => {}}
          onRetried={() => {}}
        />
      </HostProvider>,
    );
    expect(html).toContain('Push-session routing:');
    expect(html).toContain('Routed to pushing coding session');
    expect(html).toContain('Push watch:');
    expect(html).toContain('ciw-abc123');
    expect(html).not.toContain('Push-routing fallback:');
  });

  it('renders fallback reason when push-session routing fell back to normal webhook session', () => {
    const html = renderToStaticMarkup(
      <HostProvider endpoint={DEFAULT_HOST}>
        <WebhookCallDetailDialog
          entry={makeDeliveryEntry({
            routedToPushingSession: false,
            pushWatchId: 'ciw-def456',
            pushRoutingFallbackReason: 'Pushing session moved on to newer user prompt',
          })}
          onClose={() => {}}
          onApiError={() => {}}
          onRetried={() => {}}
        />
      </HostProvider>,
    );
    expect(html).toContain('Fell back to normal webhook session');
    expect(html).toContain('Push-routing fallback:');
    expect(html).toContain('Pushing session moved on to newer user prompt');
  });

  it('round-trips forgejo-actions and bamboo pushSessionRouting in WebhookExportData', () => {
    const fj = WebhookExportData.safeParse({
      name: 'Forgejo CI',
      agent: 'claude',
      config: {
        type: 'forgejo-actions',
        filter: { buildStates: ['Failed', 'Recovered'] },
        repoMap: [],
        promptTemplateMap: [],
        pushSessionRouting: {
          enabled: true,
          maxAutoFixAttempts: 3,
          maxPushAgeMinutes: 90,
          attachFailureLogs: true,
          whenBusy: 'queue',
        },
      },
    });
    expect(fj.success).toBe(true);
    if (fj.success && fj.data.config.type === 'forgejo-actions') {
      expect(fj.data.config.pushSessionRouting).toEqual({
        enabled: true,
        maxAutoFixAttempts: 3,
        maxPushAgeMinutes: 90,
        attachFailureLogs: true,
        whenBusy: 'queue',
      });
    }

    const bamboo = WebhookExportData.safeParse({
      name: 'Bamboo CI',
      agent: 'claude',
      config: {
        type: 'bamboo',
        filter: { buildStates: ['Failed'] },
        planMap: [],
        promptTemplateMap: [],
        pushSessionRouting: { enabled: true },
      },
    });
    expect(bamboo.success).toBe(true);
    if (bamboo.success && bamboo.data.config.type === 'bamboo') {
      expect(bamboo.data.config.pushSessionRouting).toEqual({
        enabled: true,
        maxAutoFixAttempts: 2,
        maxPushAgeMinutes: 60,
        attachFailureLogs: true,
        whenBusy: 'fallback',
      });
    }
  });
});
