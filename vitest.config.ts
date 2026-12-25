import os from 'node:os';
import { configDefaults, defineConfig } from 'vitest/config';

const envMaxForks = Number(process.env.VITEST_MAX_FORKS);
const maxForks =
  Number.isInteger(envMaxForks) && envMaxForks > 0
    ? envMaxForks
    : Math.max(1, Math.min(os.availableParallelism?.() ?? os.cpus().length, 6));

export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, 'helpers/**', 'holder/**', 'services/**'],
    poolOptions: {
      forks: { maxForks },
      threads: { maxThreads: maxForks },
    },
    projects: [
      {
        test: {
          name: 'server',
          root: './apps/server',
          environment: 'node',
          include: ['tests/**/*.test.ts'],
          // PTY tests spawn real processes; give them room on a loaded machine.
          testTimeout: 20_000,
          hookTimeout: 20_000,
          // Each file gets a fresh process so node-pty and SQLite handles do not
          // leak between suites.
          pool: 'forks',
        },
      },
      {
        test: {
          name: 'hub',
          root: './apps/hub',
          environment: 'node',
          include: ['tests/**/*.test.ts'],
          // The proxy suites bind real sockets and open real SQLite handles —
          // a splice cannot be exercised through `app.inject()` — so each file
          // gets its own process for the same reason the server's do.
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
          // Pure Node tests (no node-pty, SQLite, or listening sockets), so
          // worker threads avoid per-file fork overhead across 170+ suites.
          pool: 'threads',
          // `.tsx` too, for the one component test (PA-84's spoken-summary
          // disclosure): it renders through `react-dom/server`, which needs
          // no jsdom, but a file holding JSX cannot be named `.test.ts`. A
          // `.tsx` test that silently never runs is the failure this avoids.
          include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
        },
      },
      {
        test: {
          name: 'extension',
          root: './apps/extension',
          environment: 'node',
          pool: 'threads',
          include: ['src/**/*.test.ts'],
        },
      },
    ],
  },
});
