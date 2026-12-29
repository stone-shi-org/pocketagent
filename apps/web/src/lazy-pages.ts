import { lazyWithRetry } from './lazy-with-retry.js';

/**
 * Route-level code splitting for the pages a session doesn't need on first
 * paint. `App.tsx` and `DesktopShell.tsx` both render the full route table,
 * so importing these here once (instead of directly in each) keeps the
 * dynamic-import call sites — and therefore the emitted chunks — identical
 * between the phone and desktop layouts.
 *
 * Login/Projects/Composer/SessionRoute/ChatPreview stay eager: they're on
 * the path from "open the app" to "read or send a message", the app's core
 * loop. Settings, Agents fleet, and the cron/webhook admin screens are
 * reached from an overflow menu and are comparatively heavy (forms, editors,
 * history tables) — deferring them is what actually shrinks the bundle a
 * phone has to parse before it can show a chat.
 */
export const DesktopShell = lazyWithRetry(
  () => import('./pages/DesktopShell.js').then((m) => ({ default: m.DesktopShell })),
  'DesktopShell',
);

export const SessionRoute = lazyWithRetry(
  () => import('./pages/SessionRoute.js').then((m) => ({ default: m.SessionRoute })),
  'SessionRoute',
);

export const ChatPreviewPage = lazyWithRetry(
  () => import('./pages/ChatPreviewPage.js').then((m) => ({ default: m.ChatPreviewPage })),
  'ChatPreviewPage',
);

export const ComposerPage = lazyWithRetry(
  () => import('./pages/ComposerPage.js').then((m) => ({ default: m.ComposerPage })),
  'ComposerPage',
);

export const TerminalPage = lazyWithRetry(
  () => import('./pages/TerminalPage.js').then((m) => ({ default: m.TerminalPage })),
  'TerminalPage',
);

export const SettingsPage = lazyWithRetry(
  () => import('./pages/SettingsPage.js').then((m) => ({ default: m.SettingsPage })),
  'SettingsPage',
);

export const ProvidersAndModelsPage = lazyWithRetry(
  () =>
    import('./pages/ProvidersAndModelsPage.js').then((m) => ({
      default: m.ProvidersAndModelsPage,
    })),
  'ProvidersAndModelsPage',
);

export const AgentsFleetPage = lazyWithRetry(
  () => import('./pages/AgentsFleetPage.js').then((m) => ({ default: m.AgentsFleetPage })),
  'AgentsFleetPage',
);

export const CronJobsPage = lazyWithRetry(
  () => import('./pages/CronJobsPage.js').then((m) => ({ default: m.CronJobsPage })),
  'CronJobsPage',
);

export const CronJobEditorPage = lazyWithRetry(
  () => import('./pages/CronJobEditorPage.js').then((m) => ({ default: m.CronJobEditorPage })),
  'CronJobEditorPage',
);

export const WebhooksPage = lazyWithRetry(
  () => import('./pages/WebhooksPage.js').then((m) => ({ default: m.WebhooksPage })),
  'WebhooksPage',
);

export const WebhookEditorPage = lazyWithRetry(
  () => import('./pages/WebhookEditorPage.js').then((m) => ({ default: m.WebhookEditorPage })),
  'WebhookEditorPage',
);

export const PlannerPage = lazyWithRetry(
  () => import('./pages/PlannerPage.js').then((m) => ({ default: m.PlannerPage })),
  'PlannerPage',
);

export const PlannerChatPage = lazyWithRetry(
  () => import('./pages/PlannerChatPage.js').then((m) => ({ default: m.PlannerChatPage })),
  'PlannerChatPage',
);

export const PlannerAgentEditorPage = lazyWithRetry(
  () =>
    import('./pages/PlannerAgentEditorPage.js').then((m) => ({
      default: m.PlannerAgentEditorPage,
    })),
  'PlannerAgentEditorPage',
);

/** PA-70. Rendered only where the host directory's source is `hub`, so on a
    standalone install these chunks are never fetched at all. */
export const HubTemplatesPage = lazyWithRetry(
  () => import('./pages/HubTemplatesPage.js').then((m) => ({ default: m.HubTemplatesPage })),
  'HubTemplatesPage',
);

export const HubTemplateEditorPage = lazyWithRetry(
  () =>
    import('./pages/HubTemplateEditorPage.js').then((m) => ({
      default: m.HubTemplateEditorPage,
    })),
  'HubTemplateEditorPage',
);

/** PA-110. The Hub's own home; like the template pages, fetched only behind a Hub. */
export const HubPage = lazyWithRetry(
  () => import('./pages/HubPage.js').then((m) => ({ default: m.HubPage })),
  'HubPage',
);

/** PA-178: the live browser view — reached from a chat header or a push, never on first paint. */
export const BrowsersPage = lazyWithRetry(
  () => import('./pages/BrowsersPage.js').then((m) => ({ default: m.BrowsersPage })),
  'BrowsersPage',
);

export const BrowserPage = lazyWithRetry(
  () => import('./pages/BrowserPage.js').then((m) => ({ default: m.BrowserPage })),
  'BrowserPage',
);

/** PA-188: Notes vault view (file tree, read mode, plain editor). */
export const NotesVaultPage = lazyWithRetry(
  () => import('./pages/NotesVaultPage.js').then((m) => ({ default: m.NotesVaultPage })),
  'NotesVaultPage',
);

/** PA-196 (Notes 9): Hub cross-machine Notes search page — fetched only behind a Hub. */
export const HubNotesSearchPage = lazyWithRetry(
  () =>
    import('./pages/HubNotesSearchPage.js').then((m) => ({ default: m.HubNotesSearchPage })),
  'HubNotesSearchPage',
);

/** PA-251 (Epic PA-249): Hub live Agents dashboard — fetched only behind a Hub. */
export const HubAgentsDashboardPage = lazyWithRetry(
  () =>
    import('./pages/HubAgentsDashboardPage.js').then((m) => ({
      default: m.HubAgentsDashboardPage,
    })),
  'HubAgentsDashboardPage',
);

/** PA-323 (Epic PA-320): Standalone chat transcript search page (coding agents + Pocket Agents). */
export const TranscriptSearchPage = lazyWithRetry(
  () =>
    import('./pages/TranscriptSearchPage.js').then((m) => ({
      default: m.TranscriptSearchPage,
    })),
  'TranscriptSearchPage',
);

/** PA-324 (Epic PA-320): Hub cross-machine chat transcript search page — fetched only behind a Hub. */
export const HubTranscriptSearchPage = lazyWithRetry(
  () =>
    import('./pages/HubTranscriptSearchPage.js').then((m) => ({
      default: m.HubTranscriptSearchPage,
    })),
  'HubTranscriptSearchPage',
);

/** Per-host chat recycle bin page (Pocket Agents + coding agents). */
export const RecycleBinPage = lazyWithRetry(
  () =>
    import('./pages/RecycleBinPage.js').then((m) => ({
      default: m.RecycleBinPage,
    })),
  'RecycleBinPage',
);
