import { lazy } from 'react';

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
export const SettingsPage = lazy(() =>
  import('./pages/SettingsPage.js').then((m) => ({ default: m.SettingsPage })),
);

export const ProvidersAndModelsPage = lazy(() =>
  import('./pages/ProvidersAndModelsPage.js').then((m) => ({ default: m.ProvidersAndModelsPage })),
);

export const AgentsFleetPage = lazy(() =>
  import('./pages/AgentsFleetPage.js').then((m) => ({ default: m.AgentsFleetPage })),
);

export const CronJobsPage = lazy(() =>
  import('./pages/CronJobsPage.js').then((m) => ({ default: m.CronJobsPage })),
);

export const CronJobEditorPage = lazy(() =>
  import('./pages/CronJobEditorPage.js').then((m) => ({ default: m.CronJobEditorPage })),
);

export const WebhooksPage = lazy(() =>
  import('./pages/WebhooksPage.js').then((m) => ({ default: m.WebhooksPage })),
);

export const WebhookEditorPage = lazy(() =>
  import('./pages/WebhookEditorPage.js').then((m) => ({ default: m.WebhookEditorPage })),
);

export const PlannerPage = lazy(() =>
  import('./pages/PlannerPage.js').then((m) => ({ default: m.PlannerPage })),
);

export const PlannerChatPage = lazy(() =>
  import('./pages/PlannerChatPage.js').then((m) => ({ default: m.PlannerChatPage })),
);

export const PlannerAgentEditorPage = lazy(() =>
  import('./pages/PlannerAgentEditorPage.js').then((m) => ({ default: m.PlannerAgentEditorPage })),
);

/** PA-70. Rendered only where the host directory's source is `hub`, so on a
    standalone install these chunks are never fetched at all. */
export const HubTemplatesPage = lazy(() =>
  import('./pages/HubTemplatesPage.js').then((m) => ({ default: m.HubTemplatesPage })),
);

export const HubTemplateEditorPage = lazy(() =>
  import('./pages/HubTemplateEditorPage.js').then((m) => ({ default: m.HubTemplateEditorPage })),
);

/** PA-110. The Hub's own home; like the template pages, fetched only behind a Hub. */
export const HubPage = lazy(() => import('./pages/HubPage.js').then((m) => ({ default: m.HubPage })));

/** PA-178: the live browser view — reached from a chat header or a push, never on first paint. */
export const BrowsersPage = lazy(() =>
  import('./pages/BrowsersPage.js').then((m) => ({ default: m.BrowsersPage })),
);

export const BrowserPage = lazy(() =>
  import('./pages/BrowserPage.js').then((m) => ({ default: m.BrowserPage })),
);

/** PA-188: Notes vault view (file tree, read mode, plain editor). */
export const NotesVaultPage = lazy(() =>
  import('./pages/NotesVaultPage.js').then((m) => ({ default: m.NotesVaultPage })),
);

/** PA-196 (Notes 9): Hub cross-machine Notes search page — fetched only behind a Hub. */
export const HubNotesSearchPage = lazy(() =>
  import('./pages/HubNotesSearchPage.js').then((m) => ({ default: m.HubNotesSearchPage })),
);

/** PA-251 (Epic PA-249): Hub live Agents dashboard — fetched only behind a Hub. */
export const HubAgentsDashboardPage = lazy(() =>
  import('./pages/HubAgentsDashboardPage.js').then((m) => ({ default: m.HubAgentsDashboardPage })),
);
