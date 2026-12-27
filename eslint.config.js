import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    // `.worktrees/**` holds nested git checkouts of this same repo — per-run
    // worktrees a cron job or webhook delivery minted, plus any created by
    // hand. They are ignored by git (via `.git/info/exclude`, which eslint
    // does not read) and each one has its own copy of this config, so linting
    // them from the root both duplicates work and gets it wrong: the `files:`
    // overrides below are root-relative, so a script under a worktree matches
    // none of them and is linted without the Node or browser globals it
    // declares — 1700+ bogus `no-undef` errors. Their count also varies with
    // whatever runs happened to leave a tree behind, which made `pnpm lint`
    // nondeterministic on a machine that runs its own jobs.
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/.worktrees/**',
      '**/*.d.ts',
      'apps/ios/.build/**',
      'apps/ios/build/**',
      'apps/ios/xtool/**',
      'apps/ios/PocketAgent.xcodeproj/**',
      'apps/android/.gradle/**',
      'apps/android/.kotlin/**',
      'apps/android/**/build/**',
      'helpers/**',
      'holder/**',
      'holder-artifacts/**',
      'services/**',
      'smoke.mts',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'separate-type-imports' },
      ],
      // Terminal code deals in control characters by nature.
      'no-control-regex': 'off',
      eqeqeq: ['error', 'smart'],
      'no-console': ['warn', { allow: ['warn', 'error'] }],
      // PA-271: `fs.constants.O_NOFOLLOW` is undefined on Windows, so `flags | O_NOFOLLOW`
      // silently drops symlink protection. Always use `openNoFollow` / `openNoFollowAsync`
      // from `apps/server/src/fs-safe.ts`.
      'no-restricted-properties': [
        'error',
        {
          property: 'O_NOFOLLOW',
          message:
            'Use openNoFollow / openNoFollowAsync from apps/server/src/fs-safe.ts instead of raw O_NOFOLLOW (PA-271).',
        },
      ],
    },
  },
  {
    files: ['apps/server/src/fs-safe.ts', '**/*.test.ts', 'apps/server/tests/**'],
    rules: {
      'no-restricted-properties': 'off',
    },
  },
  {
    files: ['**/*.test.ts', '**/*.test.tsx', 'apps/server/tests/**'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
    },
  },
  {
    files: [
      'apps/server/scripts/**',
      'apps/hub/scripts/**',
      'apps/extension/scripts/**',
      'apps/extension/vite.config.ts',
      'apps/ios/scripts/**/*.mjs',
      'apps/android/scripts/**/*.mjs',
      'scripts/**',
      '*.config.js',
      '*.config.ts',
    ],
    languageOptions: { globals: globals.node },
    rules: { 'no-console': 'off' },
  },
  {
    // Plain-JS process fixtures spawned by tests (e.g. a fake `agy` CLI) —
    // not TypeScript, so they need `no-undef`'s Node globals spelled out
    // explicitly the same way the scripts above do.
    files: ['apps/server/tests/fixtures/**/*.mjs'],
    languageOptions: { globals: globals.node },
  },
  {
    // The callbacks passed to page.evaluate() are serialized and run inside the
    // browser, so DOM globals are legitimately in scope there.
    files: [
      'apps/server/scripts/browser-demo.mjs',
      'apps/hub/scripts/hub-ui-demo.mjs',
      'apps/hub/scripts/fleet-demo.mjs',
      'apps/hub/scripts/build-watch-demo.mjs',
      'apps/server/scripts/gemini-live-ui-demo.mjs',
      'apps/server/scripts/native-ui-demo.mjs',
      'apps/server/scripts/resume-adopt-ui-demo.mjs',
      'apps/server/scripts/home-ui-demo.mjs',
      'apps/server/scripts/resume-history-demo.mjs',
      'apps/server/scripts/desktop-ui-demo.mjs',
      'apps/server/scripts/copy-ui-demo.mjs',
      'apps/server/scripts/cron-ui-demo.mjs',
      'apps/server/scripts/webhook-ui-demo.mjs',
      'apps/server/scripts/provider-ui-demo.mjs',
      'apps/server/scripts/agent-install-ui-demo.mjs',
      'apps/server/scripts/multi-host-ui-demo.mjs',
      'apps/server/scripts/attachments-ui-demo.mjs',
      'apps/server/scripts/browser-view-ui-demo.mjs',
      'apps/hub/scripts/hub-demo.mjs',
      'apps/server/scripts/page-watch-demo.mjs',
      'apps/server/scripts/passkeys-ui-demo.mjs',
      'apps/server/scripts/device-auth-ui-demo.mjs',
      'apps/server/scripts/code-server-ui-demo.mjs',
      'apps/server/scripts/knowledge-import-demo.mjs',
      'apps/extension/scripts/spike-bench.mjs',
    ],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
  {
    // The Hub and the shared Node package run under Node. There is no default
    // Node-globals block in this config, so without this every `process`,
    // `Buffer` and `console` in them is a `no-undef`.
    files: ['apps/hub/src/**/*.ts', 'apps/hub/tests/**/*.ts', 'packages/node-kit/src/**/*.ts'],
    languageOptions: { globals: globals.node },
  },
  {
    // Frontend source runs in the browser.
    files: ['apps/web/src/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.browser },
  },
  {
    // PA-335 / PA-368: Document-start bridge scripts injected into iOS WKWebView and Android WebView main frames.
    files: ['apps/ios/Sources/**/*.js', 'apps/android/app/src/main/assets/**/*.js'],
    languageOptions: { globals: globals.browser },
  },
  {
    // The service worker has its own global scope (`self`, no `window`).
    files: ['apps/web/public/sw.js'],
    languageOptions: { globals: globals.serviceworker },
  },
  {
    // PA-20 / PA-214: AudioWorklet processors have their own global scope.
    files: ['apps/web/public/pcm-worklet-processor.js', 'apps/extension/public/pcm-worklet-processor.js'],
    languageOptions: {
      globals: { AudioWorkletProcessor: 'readonly', registerProcessor: 'readonly', sampleRate: 'readonly' },
    },
  },
  {
    // PA-214: Chrome MV3 extension browser/sidepanel/content/offscreen source.
    files: ['apps/extension/src/**/*.ts'],
    languageOptions: {
      globals: { ...globals.browser, chrome: 'readonly' },
    },
  },
  {
    files: ['apps/extension/src/background.ts'],
    languageOptions: {
      globals: { ...globals.serviceworker, chrome: 'readonly' },
    },
  },
);
