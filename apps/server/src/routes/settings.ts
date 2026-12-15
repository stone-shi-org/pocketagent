import type { FastifyPluginAsync } from 'fastify';
import { UpdateSettingsRequest, type SettingsResponse } from '@pocketagent/protocol';
import {
  notesVaultsDirProblem,
  resolveNotesVaultsDir,
  tmuxSessionScopeSliceProblem,
} from '../config/index.js';
import {
  adoptTmuxSocketProblem,
  processBackendProblem,
} from '../capabilities/host-profile.js';
import { desktopControlSettingProblem } from '../desktop/service.js';
import { resolveExecutable } from '../agents/registry.js';
import type { PocketContext } from '../types.js';
import {
  SETTINGS_FIELDS,
  writeSettingsField,
  dtoKeyFor,
  fromDtoValue,
  buildRuntimeSettingsSnapshot,
} from '../settings/index.js';
import {
  readWebhookDispatchSkipApprovals,
  writeWebhookDispatchSkipApprovals,
} from '../webhooks/routing-store.js';
import {
  PLANNER_VOICE_STT_MODEL_ID_KEY,
  PLANNER_VOICE_TTS_MODEL_ID_KEY,
  readPlannerModelById,
  readPlannerProvider,
  writePlannerVoiceSttModelId,
  writePlannerVoiceTtsModelId,
} from '../planner/store.js';
import { readSetting } from '../db/index.js';
import {
  resolveVoiceSttTarget,
  resolveVoiceTtsTarget,
} from '../voice/voice-provider-client.js';
import { auditConfigChange } from './shared.js';

/**
 * The full settings resource: everything in `SETTINGS_FIELDS` (database-backed,
 * seeded once from `.env` — see `settings/index.ts` and CLAUDE.md) plus the
 * pre-existing `skipPermissionsEnabled` switch, plus a read-only block of
 * facts that are fixed at boot and never move here (`host`/`port`/
 * `databasePath`/`nodeEnv` — see `FixedServerInfo` in the protocol package for
 * why). The DTO-shaping helpers (`dtoKeyFor`/`toDtoValue`/`fromDtoValue`) and
 * the `SETTINGS_FIELDS`-projection loop now live in `settings/index.ts` — see
 * that module's own doc comment for why — so `skipPermissionsEnabled` plus
 * `fixed` is all that is specific to this route.
 */
function buildSettingsResponse(context: PocketContext): SettingsResponse {
  const { config, sessions, db } = context;
  const snapshot = buildRuntimeSettingsSnapshot(
    config,
    sessions.getGlobalSkipPermissions(),
    readWebhookDispatchSkipApprovals(db),
  );
  const settings = snapshot.settings as SettingsResponse['settings'];
  // PA-306: When voice is configured via catalogued `voiceSttModelId` / `voiceTtsModelId`
  // rather than legacy `liveSttUrl`, project the resolved provider baseUrl so pre-PA-307
  // UIs gating mic buttons on `settings.liveSttUrl !== ''` enable voice seamlessly.
  if (!settings.liveSttUrl) {
    const voiceTarget =
      resolveVoiceSttTarget(db, config.settingsEncKey, config) ??
      resolveVoiceTtsTarget(db, config.settingsEncKey, config);
    if (voiceTarget) {
      settings.liveSttUrl = voiceTarget.baseUrl;
    }
  }
  return {
    fixed: {
      host: config.host,
      port: config.port,
      databasePath: config.databasePath,
      nodeEnv: config.nodeEnv,
      isNetworkExposed: config.isNetworkExposed,
      codeServerProxyEnabled: config.codeServerTarget !== null,
      holderSocketConfigured: Boolean(config.holderSocket),
    },
    settings,
    restartRequiredKeys: snapshot.restartRequiredKeys,
  };
}

export const settingsRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/settings', async () => buildSettingsResponse(app.pocket));

  /**
   * Partial update: only the keys present in the body are touched. Every
   * `SETTINGS_FIELDS` key persists to the `settings` table and mutates the
   * shared `config` object in place, so "live" fields (see
   * `settings/fields.ts`) take effect immediately for anything that reads
   * `config.<field>` at the point of use — several routes and `SessionManager`
   * already do. "Restart-required" fields still persist; whatever captured
   * the old value into its own constructor closure just doesn't notice until
   * the next boot.
   *
   * `skipPermissionsEnabled` is not one of `SETTINGS_FIELDS` — it keeps going
   * through `SessionManager`, which also has to reach into every currently
   * running structured session. See the "global skip-permissions switch"
   * invariant in CLAUDE.md before changing this.
   */
  app.patch('/api/settings', async (request, reply) => {
    const parsed = UpdateSettingsRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Invalid body.' },
      });
    }
    const patch = parsed.data as Record<string, unknown>;
    const { config, sessions, db, hostPlatform, hostProfileLookupOpts, findSystemdRunFn } = app.pocket;
    const effectiveTmuxBin =
      typeof patch.tmuxBin === 'string' && patch.tmuxBin.trim() ? patch.tmuxBin.trim() : config.tmuxBin;
    if (typeof patch.backend === 'string') {
      const backendProblem = processBackendProblem(patch.backend, {
        platform: hostPlatform,
        tmuxBin: effectiveTmuxBin,
        lookupOpts: hostProfileLookupOpts,
      });
      if (backendProblem !== null) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: backendProblem },
        });
      }
    }
    if (typeof patch.adoptTmuxSocket === 'string') {
      const adoptProblem = adoptTmuxSocketProblem(patch.adoptTmuxSocket, {
        platform: hostPlatform,
        tmuxBin: effectiveTmuxBin,
        lookupOpts: hostProfileLookupOpts,
      });
      if (adoptProblem !== null) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: adoptProblem },
        });
      }
    }
    if (typeof patch.tmuxSessionScopeSlice === 'string') {
      const sliceProblem = tmuxSessionScopeSliceProblem(
        patch.tmuxSessionScopeSlice,
        hostPlatform,
        findSystemdRunFn,
      );
      if (sliceProblem !== null) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: sliceProblem },
        });
      }
    }
    if (typeof patch.notesVaultsDir === 'string') {
      const notesDirProblem = notesVaultsDirProblem(patch.notesVaultsDir, config.dataDir);
      if (notesDirProblem !== null) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: notesDirProblem },
        });
      }
      patch.notesVaultsDir = resolveNotesVaultsDir(patch.notesVaultsDir);
    }

    // PA-171: an approval switch, so only a person (or the operator's Hub) may
    // flip it — never an MCP client, which is exactly whose runs it would bypass.
    if (patch.webhookDispatchSkipApprovals !== undefined && request.mcpPrincipal) {
      return reply.code(403).send({
        error: {
          code: 'forbidden',
          message: 'An MCP client cannot change whether dispatched webhook runs skip approvals on this host.',
        },
      });
    }

    // PA-278: enabling desktop control grants native OS capture/input on this
    // host; refuse MCP clients (403) and validate platform + helper binary (400).
    if (patch.desktopControlEnabled !== undefined) {
      if (request.mcpPrincipal) {
        return reply.code(403).send({
          error: {
            code: 'forbidden',
            message: 'An MCP client cannot change whether desktop control is enabled on this host.',
          },
        });
      }
      const desktopProblem = desktopControlSettingProblem(patch.desktopControlEnabled as boolean, {
        platform: hostPlatform,
        configuredBin: config.desktopHelperBin ?? null,
        spawnCommand: app.pocket.desktop.resolveSpawnCommand(),
      });
      if (desktopProblem !== null) {
        return reply.code(400).send({
          error: { code: 'bad_request', message: desktopProblem },
        });
      }
    }

    // PA-289: changing whether agents survive restarts is a host lifecycle
    // decision a human must make from Settings — never an MCP principal.
    if (patch.keepAgentsRunningAcrossRestarts !== undefined && request.mcpPrincipal) {
      return reply.code(403).send({
        error: {
          code: 'forbidden',
          message:
            'An MCP client cannot change whether agents keep running across restarts on this host.',
        },
      });
    }

    // PA-292: changing whether `pa-holder` upgrades automatically is a human
    // operational decision — never an MCP principal.
    if (patch.upgradeHolderAutomatically !== undefined && request.mcpPrincipal) {
      return reply.code(403).send({
        error: {
          code: 'forbidden',
          message:
            'An MCP client cannot change whether the session holder upgrades automatically on this host.',
        },
      });
    }

    if (patch.skipPermissionsEnabled !== undefined) {
      await sessions.setGlobalSkipPermissions(patch.skipPermissionsEnabled as boolean);
    }
    if (patch.webhookDispatchSkipApprovals !== undefined) {
      writeWebhookDispatchSkipApprovals(db, patch.webhookDispatchSkipApprovals as boolean);
    }

    const updatedFields: string[] = [];
    for (const field of SETTINGS_FIELDS) {
      const dtoKey = dtoKeyFor(field);
      if (!(dtoKey in patch)) continue;
      const value = fromDtoValue(field, patch[dtoKey]);
      writeSettingsField(db, config, field, value);
      updatedFields.push(dtoKey);
      // Pino's level is a live setter; nothing else re-reads `config.logLevel`
      // after Fastify's own construction, so this is the one field that needs
      // an explicit push alongside the generic mutate-and-persist above.
      if (field.key === 'logLevel') app.log.level = value as string;
      // PA-306: If a legacy caller explicitly clears `liveSttUrl` to `''`, also
      // unassign any `live-stt` catalog pointers so clearing voice via the
      // legacy settings endpoint disables voice cleanly.
      if (field.key === 'liveSttUrl' && value === null) {
        for (const [settingKey, clearFn] of [
          [PLANNER_VOICE_STT_MODEL_ID_KEY, writePlannerVoiceSttModelId],
          [PLANNER_VOICE_TTS_MODEL_ID_KEY, writePlannerVoiceTtsModelId],
        ] as const) {
          const rowId = readSetting(db, settingKey)?.trim();
          if (!rowId) continue;
          const model = readPlannerModelById(db, rowId);
          const provider = model ? readPlannerProvider(db, model.providerId) : null;
          if (provider?.kind === 'live-stt') {
            clearFn(db, null);
          }
        }
      }
      if (field.key === 'shell' && resolveExecutable(value as string) === null) {
        request.log.warn(
          { shell: value },
          `Configured shell (${String(value)}) was not found or is not executable.`,
        );
      }
    }

    if (patch.skipPermissionsEnabled !== undefined) {
      updatedFields.push('skipPermissionsEnabled');
    }
    if (patch.webhookDispatchSkipApprovals !== undefined) {
      updatedFields.push('webhookDispatchSkipApprovals');
      // Always `warn`, whoever asked: it decides whether runs another machine
      // sends here are supervised at all.
      request.log.warn(
        { webhookDispatchSkipApprovals: patch.webhookDispatchSkipApprovals },
        'webhook-dispatch skip-approvals switch changed',
      );
    }
    if (patch.desktopControlEnabled !== undefined) {
      if (patch.desktopControlEnabled === false) {
        const revoked = app.pocket.desktopMcpAttach.revokeAll();
        await Promise.allSettled(revoked.map((pid) => app.pocket.desktopMcpServer.revoke(pid)));
        await app.pocket.desktop.onDisabled();
      } else {
        await app.pocket.desktop.probeStatus(true);
      }
      request.log.warn(
        { desktopControlEnabled: patch.desktopControlEnabled },
        'desktop control switch changed',
      );
    }
    if (patch.keepAgentsRunningAcrossRestarts !== undefined) {
      request.log.warn(
        { keepAgentsRunningAcrossRestarts: patch.keepAgentsRunningAcrossRestarts },
        'session holder keep-running-across-restarts switch changed',
      );
    }
    if (patch.upgradeHolderAutomatically !== undefined) {
      request.log.warn(
        { upgradeHolderAutomatically: patch.upgradeHolderAutomatically },
        'session holder auto-upgrade switch changed',
      );
      await app.pocket.holder.onAutoUpgradeSettingChanged(
        patch.upgradeHolderAutomatically as boolean,
        sessions.sessionModeCounts().held,
      );
    }
    if (updatedFields.length > 0) {
      auditConfigChange(request, 'settings updated', {
        fields: updatedFields,
        ...(patch.hostDescription !== undefined ? { hostDescription: config.hostDescription } : {}),
        ...(patch.hostTags !== undefined ? { hostTags: config.hostTags } : {}),
      });
    }

    return reply.send(buildSettingsResponse(app.pocket));
  });
};
