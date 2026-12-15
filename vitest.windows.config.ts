import os from 'node:os';
import { defineConfig } from 'vitest/config';

const maxForks = Math.max(1, Math.min(os.availableParallelism?.() ?? os.cpus().length, 4));

/**
 * Explicit, conservative Windows CI server test subset (PA-276).
 *
 * Kept as a flat, readable list so growing coverage on real Windows is a
 * one-line addition. Suites that spawn `/bin/bash`, rely on `tmux`, bind POSIX
 * Unix domain sockets, assert POSIX `0o700`/`0o600` mode bits, or create
 * unprivileged file symlinks are intentionally excluded until verified or
 * adapted for Windows.
 *
 * Note on `packages/protocol` and `packages/node-kit`: neither workspace
 * currently carries standalone `*.test.ts` files; both are built by
 * `pnpm protocol`, typechecked by `pnpm typecheck`, linted by `pnpm lint`,
 * and exercised at runtime by the server, hub, and web suites below.
 */
export const WINDOWS_SERVER_TESTS: readonly string[] = [
  // ---- Windows & cross-platform regression suites (PA-265..PA-276) ----------
  'tests/windows-invariants.test.ts',
  'tests/windows-real.test.ts',
  'tests/fs-safe.test.ts',
  'tests/windows-acl.test.ts',
  'tests/windows-task.test.ts',
  'tests/deploy-scripts.test.ts',
  'tests/windows-console.test.ts',
  'tests/path-identity.test.ts',
  'tests/process-tree.test.ts',
  'tests/shell.test.ts',
  'tests/conversations.test.ts',
  'tests/host-profile.test.ts',
  'tests/browser-service.test.ts',
  'tests/browser-tools.test.ts',
  'tests/desktop-helper.test.ts',

  // ---- Pure unit suites (no tmux, PTY, bash/sh, or POSIX symlinks) ----------
  'tests/agent-version-probe.test.ts',
  'tests/agy-wake-state.test.ts',
  'tests/attachments-extract.test.ts',
  'tests/ci-build-tracker.test.ts',
  'tests/ci-push-detector.test.ts',
  'tests/classifier.test.ts',
  'tests/codex-prompts.test.ts',
  'tests/cron-schedule.test.ts',
  'tests/embed-framing.test.ts',
  'tests/event-buffer.test.ts',
  'tests/jira-change-headline.test.ts',
  'tests/mdns-advertise.test.ts',
  'tests/note-context.test.ts',
  'tests/notes-canvas.test.ts',
  'tests/notes-daily.test.ts',
  'tests/notes-excalidraw.test.ts',
  'tests/notes-mindmap.test.ts',
  'tests/output-buffer.test.ts',
  'tests/planner-llm-retry.test.ts',
  'tests/planner-token-estimate.test.ts',
  'tests/planner-tool-args.test.ts',
  'tests/planner-tool-images.test.ts',
  'tests/prompt-chokepoint.test.ts',
  'tests/pty-session.test.ts',
  'tests/release-tags.test.ts',
  'tests/run-queue.test.ts',
  'tests/sse-stream.test.ts',
  'tests/telegram-format.test.ts',
  'tests/telegram-send.test.ts',
  'tests/voice-live-stt-client.test.ts',
  'tests/voice-sentence-chunker.test.ts',
  'tests/voice-spoken-text-extractor.test.ts',
  'tests/voice-spoken-text.test.ts',
  'tests/voice-tts-service.test.ts',
  'tests/voice-turn-tts-pump.test.ts',
  'tests/webhook-bamboo-filter.test.ts',
  'tests/webhook-bamboo-template.test.ts',
  'tests/webhook-filter.test.ts',
  'tests/webhook-forgejo.test.ts',
  'tests/webhook-template.test.ts',

  // ---- Core HTTP / DB server suites (no tmux, PTY, bash/sh, or symlinks) ----
  'tests/admin-restart.test.ts',
  'tests/agent-summary.test.ts',
  'tests/auth.test.ts',
  'tests/client-errors.test.ts',
  'tests/device-auth.test.ts',
  'tests/health.test.ts',
  'tests/hub-audit.test.ts',
  'tests/hub-credentials.test.ts',
  'tests/mcp-client-negotiation.test.ts',
  'tests/mcp-registries.test.ts',
  'tests/passkeys.test.ts',
  'tests/prompt-queue.test.ts',
  'tests/push-events.test.ts',
  'tests/settings-fields.test.ts',
  'tests/webhooks-bamboo.test.ts',
  'tests/webhooks-forgejo.test.ts',
];

export default defineConfig({
  test: {
    poolOptions: {
      forks: { maxForks },
    },
    projects: [
      {
        test: {
          name: 'server-windows',
          root: './apps/server',
          environment: 'node',
          include: [...WINDOWS_SERVER_TESTS],
          testTimeout: 20_000,
          hookTimeout: 20_000,
          pool: 'forks',
        },
      },
      {
        test: {
          name: 'hub',
          root: './apps/hub',
          environment: 'node',
          include: ['tests/**/*.test.ts'],
          pool: 'forks',
          testTimeout: 20_000,
          hookTimeout: 20_000,
        },
      },
      {
        test: {
          name: 'web',
          root: './apps/web',
          environment: 'node',
          include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
        },
      },
      {
        test: {
          name: 'extension',
          root: './apps/extension',
          environment: 'node',
          include: ['src/**/*.test.ts'],
        },
      },
    ],
  },
});
