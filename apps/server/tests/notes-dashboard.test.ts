import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildNewDashboardPath,
  createNewDashboardMarkdown,
  DASHBOARD_AGENT_FORMAT_GUIDE,
  DASHBOARD_WIDGET_TYPES,
  isSafeBookmarkUrl,
  normalizeVaultDashboardsConfig,
  parseDashboardDocument,
  parsePaWidgetBlock,
  spliceDashboardAddWidget,
  spliceDashboardMoveWidget,
  spliceDashboardRemoveWidget,
  spliceDashboardUpdateWidget,
  VAULT_CONFIG_REL_PATH,
  type NoteLocalLinksResponse,
  type NoteRenameResponse,
  type NoteVaultInfo,
  type VaultConfigResponse,
} from '@pocketagent/protocol';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

/**
 * PA-211 (Notes v2 9): Dashboards — protocol fixtures (every widget type,
 * unknown type, min > reader, v > reader, byte-preserving whole-block splicing),
 * vault.json pinned dashboards & landing page, git portability to another host,
 * rename + undo synchronization, local links API, and Pocket Agent format guide.
 */

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Dashboard Tester',
      GIT_AUTHOR_EMAIL: 'tester@example.com',
      GIT_COMMITTER_NAME: 'Dashboard Tester',
      GIT_COMMITTER_EMAIL: 'tester@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

const ALL_WIDGETS_FIXTURE = `---
pa-dashboard: "1.0"
pa-dashboard-min: "1.0"
tags:
  - dashboard
---

# Weekly Command Center

Hand-written **intro prose** with a [[Projects/Alpha]] wikilink.

\`\`\`tasks
not done
due before next week
sort by due
limit 10
\`\`\`

\`\`\`pa-widget
type: tasks
title: High Priority
layout:
  span: 6
  height: md
query: |
  not done
  priority is high
\`\`\`

\`\`\`pa-widget
type: day-planner
title: Today Timeline
layout:
  span: 6
date: today
\`\`\`

\`\`\`pa-widget
type: calendar
title: Month Overview
layout:
  span: 6
view: month
\`\`\`

\`\`\`pa-widget
type: kanban
title: Sprint Board
layout:
  span: 12
path: Projects/Board.md
\`\`\`

\`\`\`pa-widget
type: canvas
title: Architecture
layout:
  span: 12
path: Diagrams/System.canvas
mode: readonly
\`\`\`

Middle commentary between widgets — **must survive byte-for-byte**.

\`\`\`pa-widget
type: recent
title: Recently Touched
layout:
  span: 6
folder: Projects
tag: "#work"
limit: 8
\`\`\`

\`\`\`pa-widget
type: links
title: Alpha Neighborhood
layout:
  span: 6
path: Projects/Alpha.md
mode: both
includeUnlinked: true
\`\`\`

\`\`\`pa-widget
type: note
title: Weekly Goals
layout:
  span: 6
path: Goals/Q4.md
heading: This Week
\`\`\`

\`\`\`pa-widget
type: capture
title: Quick Capture
layout:
  span: 4
target: task
label: Add sprint task
taskDestination: board
boardPath: Projects/Board.md
boardLane: Todo
\`\`\`

\`\`\`pa-widget
type: bookmarks
title: Pinned Links
layout:
  span: 4
items:
  - label: Alpha Spec
    path: Projects/Alpha.md
  - label: PocketAgent Docs
    url: https://example.com/docs
\`\`\`

Closing footer prose.
`;

describe('PA-211 protocol: dashboard parsing, compatibility tiers, and byte-preserving splicing', () => {
  it('parses a dashboard fixture containing all 10 v1 widget types plus interleaved Markdown', () => {
    const parsed = parseDashboardDocument(ALL_WIDGETS_FIXTURE);
    expect(parsed.dashboardStamp).toEqual({ v: '1.0', min: '1.0' });
    expect(parsed.dashboardTier).toBe('full');
    expect(parsed.widgets).toHaveLength(11); // native ```tasks + all 10 pa-widget types

    const seenTypes = new Set(parsed.widgets.map((w) => w.widgetType));
    for (const t of DASHBOARD_WIDGET_TYPES) {
      expect(seenTypes.has(t)).toBe(true);
    }

    // Native Obsidian Tasks block
    const tasksFence = parsed.widgets[0]!;
    expect(tasksFence.fenceKind).toBe('tasks');
    expect(tasksFence.widgetType).toBe('tasks');
    expect(tasksFence.tier).toBe('full');
    expect(tasksFence.options.query).toContain('due before next week');

    // Multiline YAML block scalar in pa-widget tasks
    const paTasks = parsed.widgets[1]!;
    expect(paTasks.fenceKind).toBe('pa-widget');
    expect(paTasks.layout).toEqual({ span: 6, height: 'md' });
    expect(paTasks.options.query).toBe('not done\npriority is high');

    // Bookmarks list of objects
    const bookmarks = parsed.widgets[10]!;
    expect(bookmarks.widgetType).toBe('bookmarks');
    expect(bookmarks.options.items).toEqual([
      { label: 'Alpha Spec', path: 'Projects/Alpha.md' },
      { label: 'PocketAgent Docs', url: 'https://example.com/docs' },
    ]);

    // Interleaved Markdown segments preserved
    const mdSegments = parsed.segments.filter((s) => s.kind === 'markdown');
    expect(mdSegments.length).toBe(3);
    expect(mdSegments[0]!.source).toContain('Hand-written **intro prose**');
    expect(mdSegments[1]!.source).toContain('Middle commentary between widgets');
    expect(mdSegments[2]!.source).toContain('Closing footer prose.');
  });

  it('classifies unknown widget type, min above reader, and v above reader per widget without breaking siblings', () => {
    const fixture = `---
pa-dashboard: "1.0"
pa-dashboard-min: "1.0"
---

\`\`\`pa-widget
type: hologram-3d
title: Future Widget
v: "1.0"
min: "1.0"
\`\`\`

\`\`\`pa-widget
type: recent
title: Requires Newer
v: "2.0"
min: "2.0"
limit: 5
\`\`\`

\`\`\`pa-widget
type: recent
title: Newer Minor
v: "1.5"
min: "1.0"
limit: 5
futureFlag: true
\`\`\`

\`\`\`pa-widget
type: calendar
title: Healthy Calendar
view: week
\`\`\`
`;
    const parsed = parseDashboardDocument(fixture);
    expect(parsed.dashboardTier).toBe('full');
    expect(parsed.widgets).toHaveLength(4);

    // 1. Unknown widget type -> refuse + unknownType=true
    const unknownW = parsed.widgets[0]!;
    expect(unknownW.unknownType).toBe(true);
    expect(unknownW.rawType).toBe('hologram-3d');
    expect(unknownW.tier).toBe('refuse');

    // 2. min > reader -> refuse
    const minAboveW = parsed.widgets[1]!;
    expect(minAboveW.unknownType).toBe(false);
    expect(minAboveW.widgetType).toBe('recent');
    expect(minAboveW.tier).toBe('refuse');
    expect(minAboveW.stamp).toEqual({ v: '2.0', min: '2.0' });

    // 3. min <= reader < v -> notice (and unknown keys preserved in extraKeys)
    const vAboveW = parsed.widgets[2]!;
    expect(vAboveW.unknownType).toBe(false);
    expect(vAboveW.widgetType).toBe('recent');
    expect(vAboveW.tier).toBe('notice');
    expect(vAboveW.stamp).toEqual({ v: '1.5', min: '1.0' });
    expect(vAboveW.extraKeys).toEqual({ futureFlag: true });

    // 4. Healthy sibling still full tier
    const healthyW = parsed.widgets[3]!;
    expect(healthyW.tier).toBe('full');
    expect(healthyW.widgetType).toBe('calendar');
    expect(healthyW.options.view).toBe('week');
  });

  it('splices whole blocks on add, update, reorder, and remove while preserving hand-written Markdown byte-for-byte', () => {
    const intro = '---\r\npa-dashboard: "1.0"\r\npa-dashboard-min: "1.0"\r\n---\r\n\r\n# My Home\r\n\r\nKeep *exact* CRLF intro.\r\n\r\n';
    const w0 = '```pa-widget\r\ntype: recent\r\ntitle: Recent\r\nv: "1.4"\r\nmin: "1.0"\r\nfutureKey: keep-me\r\nlimit: 5\r\n```';
    const middle = '\r\n\r\n> Hand-written callout with weird   spacing!\r\n\r\n';
    const w1 = '```tasks\r\nnot done\r\nlimit 5\r\n```';
    const outro = '\r\n\r\nFooter notes — untouched.\r\n';
    const original = `${intro}${w0}${middle}${w1}${outro}`;

    // 1. Update widget 0: preserves intro, middle, w1, outro byte-for-byte AND preserves v: "1.4" + futureKey
    const updated = spliceDashboardUpdateWidget(original, 0, {
      fenceKind: 'pa-widget',
      config: {
        type: 'recent',
        title: 'Recent Updated',
        layout: { span: 8 },
        options: { limit: 12 },
      },
    });
    expect(updated.changed).toBe(true);
    expect(updated.content.startsWith(intro)).toBe(true);
    expect(updated.content.endsWith(`${middle}${w1}${outro}`)).toBe(true);
    expect(updated.content).toContain('v: "1.4"');
    expect(updated.content).toContain('min: "1.0"');
    expect(updated.content).toContain('futureKey: keep-me');
    expect(updated.content).toContain('limit: 12');

    // 2. Reorder widgets 0 <-> 1: swaps raw fences verbatim, keeping intro/middle/outro byte-for-byte
    const moved = spliceDashboardMoveWidget(original, 1, 0);
    expect(moved.changed).toBe(true);
    expect(moved.content).toBe(`${intro}${w1}${middle}${w0}${outro}`);

    // 3. Remove widget 0: preserves intro, middle prose, w1, outro
    const removed = spliceDashboardRemoveWidget(original, 0);
    expect(removed.changed).toBe(true);
    expect(removed.content).toContain('Keep *exact* CRLF intro.');
    expect(removed.content).toContain('> Hand-written callout with weird   spacing!');
    expect(removed.content).toContain(w1);
    expect(removed.content).toContain('Footer notes — untouched.');
    expect(removed.content).not.toContain('title: Recent');

    // 4. Add widget at end: original prefix is byte-for-byte intact
    const added = spliceDashboardAddWidget(original, {
      fenceKind: 'pa-widget',
      config: {
        type: 'capture',
        title: 'Capture',
        layout: { span: 4 },
        options: { target: 'inbox' },
      },
    });
    expect(added.changed).toBe(true);
    expect(added.content.startsWith(original)).toBe(true);
    expect(added.content).toContain('type: capture');
    expect(added.content).toContain('target: inbox');
  });

  it('produces valid starter dashboard template and validates safe bookmark URLs', () => {
    const md = createNewDashboardMarkdown('Weekly Review');
    const parsed = parseDashboardDocument(md);
    expect(parsed.dashboardStamp).toEqual({ v: '1.0', min: '1.0' });
    expect(parsed.dashboardTier).toBe('full');
    expect(parsed.widgets.some((w) => w.fenceKind === 'tasks')).toBe(true);
    expect(parsed.widgets.some((w) => w.widgetType === 'capture')).toBe(true);
    expect(buildNewDashboardPath('Dashboards/', 'Weekly')).toBe('Dashboards/Weekly.md');
    expect(buildNewDashboardPath('', 'Home.md')).toBe('Home.md');

    expect(isSafeBookmarkUrl('https://obsidian.md')).toBe(true);
    expect(isSafeBookmarkUrl('http://localhost:8787')).toBe(true);
    expect(isSafeBookmarkUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeBookmarkUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeBookmarkUrl('file:///etc/passwd')).toBe(false);

    // Malformed widget block degrades safely to refuse/unknown without throwing
    const bad = parsePaWidgetBlock('not valid yaml without colon', {
      widgetIndex: 0,
      startOffset: 0,
      endOffset: 28,
      startLine: 1,
      fenceChar: '`',
      fenceLength: 3,
      rawFence: '```pa-widget\nnot valid yaml without colon\n```',
    });
    expect(bad.tier).toBe('refuse');
    expect(bad.unknownType).toBe(true);
  });

  it('normalizes both object and bare-array vault.json dashboards shapes', () => {
    expect(
      normalizeVaultDashboardsConfig({
        landingPage: true,
        pinned: [
          { path: 'Dashboards/Home.md', icon: 'LiLayoutDashboard' },
          { path: 'Dashboards/Home.md', icon: 'duplicate-ignored' },
        ],
      }),
    ).toEqual({
      landingPage: true,
      pinned: [{ path: 'Dashboards/Home.md', icon: 'LiLayoutDashboard' }],
    });

    expect(
      normalizeVaultDashboardsConfig([{ path: 'Weekly.md', icon: '📅' }]),
    ).toEqual({
      landingPage: false,
      pinned: [{ path: 'Weekly.md', icon: '📅' }],
    });
  });

  it('exposes DASHBOARD_AGENT_FORMAT_GUIDE covering frontmatter and all 10 widget types', () => {
    expect(DASHBOARD_AGENT_FORMAT_GUIDE).toContain('pa-dashboard: "1.0"');
    expect(DASHBOARD_AGENT_FORMAT_GUIDE).toContain('pa-dashboard-min: "1.0"');
    for (const t of DASHBOARD_WIDGET_TYPES) {
      expect(DASHBOARD_AGENT_FORMAT_GUIDE).toContain(t);
    }
  });
});

describe('PA-211 server: pinned dashboards in vault.json, git portability, rename sync, and local links', () => {
  let t: TestApp;
  let rootsDir: string;

  beforeEach(async () => {
    rootsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-211-roots-'));
    t = await createTestApp({ workspaceRoots: [rootsDir] });
  });

  afterEach(async () => {
    await t.cleanup();
    fs.rmSync(rootsDir, { recursive: true, force: true });
  });

  async function createVault(name: string): Promise<NoteVaultInfo> {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/notes/vaults',
      headers: authHeaders(t.cookie),
      payload: { mode: 'new', name, parentDir: rootsDir },
    });
    expect(res.statusCode).toBe(201);
    return res.json<NoteVaultInfo>();
  }

  it('pins dashboards in vault.json, follows the vault to another host via git, and syncs on rename + undo', async () => {
    const vault = await createVault('DashVault');

    // Create a dashboard note via notes API
    const createRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/note`,
      headers: authHeaders(t.cookie),
      payload: {
        path: 'Dashboards/Home.md',
        content: createNewDashboardMarkdown('Home'),
      },
    });
    expect(createRes.statusCode).toBe(201);

    // Pin dashboard + set landingPage in vault.json via config API
    const initialCfg = (
      await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${vault.id}/config`,
        headers: authHeaders(t.cookie),
      })
    ).json<VaultConfigResponse>();

    const pinRes = await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/config`,
      headers: authHeaders(t.cookie),
      payload: {
        baseVersion: initialCfg.version,
        patch: {
          dashboards: {
            pinned: [{ path: 'Dashboards/Home.md', icon: 'LiLayoutDashboard', color: '#0a66ff' }],
            landingPage: true,
          },
        },
      },
    });
    expect(pinRes.statusCode).toBe(200);
    const pinnedCfg = pinRes.json<VaultConfigResponse>();
    expect(normalizeVaultDashboardsConfig(pinnedCfg.config.dashboards)).toEqual({
      landingPage: true,
      pinned: [{ path: 'Dashboards/Home.md', icon: 'LiLayoutDashboard', color: '#0a66ff' }],
    });

    // Reject invalid pinned entry payload
    const badPatch = await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/config`,
      headers: authHeaders(t.cookie),
      payload: {
        baseVersion: pinnedCfg.version,
        patch: {
          dashboards: {
            pinned: [{ path: '', icon: 'LiHome' }],
          },
        },
      },
    });
    expect(badPatch.statusCode).toBe(400);

    // Verify pinned dashboards follow the vault to another host via git clone
    const bareRemote = path.join(os.tmpdir(), `pa-211-remote-${Date.now()}-${Math.random().toString(36).slice(2)}.git`);
    const hostBDir = path.join(os.tmpdir(), `pa-211-hostb-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    try {
      git(vault.path, ['init', '--bare', bareRemote]);
      git(vault.path, ['add', '-A']);
      git(vault.path, ['commit', '-m', 'Add pinned dashboard']);
      git(vault.path, ['remote', 'add', 'origin', bareRemote]);
      const branch = git(vault.path, ['rev-parse', '--abbrev-ref', 'HEAD']);
      git(vault.path, ['push', '-u', 'origin', branch]);

      git(os.tmpdir(), ['clone', bareRemote, hostBDir]);
      const clonedConfigPath = path.join(hostBDir, VAULT_CONFIG_REL_PATH);
      expect(fs.existsSync(clonedConfigPath)).toBe(true);
      const clonedConfig = JSON.parse(fs.readFileSync(clonedConfigPath, 'utf8')) as {
        dashboards: unknown;
      };
      expect(normalizeVaultDashboardsConfig(clonedConfig.dashboards)).toEqual({
        landingPage: true,
        pinned: [{ path: 'Dashboards/Home.md', icon: 'LiLayoutDashboard', color: '#0a66ff' }],
      });
    } finally {
      fs.rmSync(bareRemote, { recursive: true, force: true });
      fs.rmSync(hostBDir, { recursive: true, force: true });
    }

    // Rename pinned dashboard note -> vault.json pinned path updates atomically
    const renameRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/rename`,
      headers: authHeaders(t.cookie),
      payload: {
        fromPath: 'Dashboards/Home.md',
        toPath: 'Dashboards/Command.md',
        updateLinks: true,
      },
    });
    expect(renameRes.statusCode).toBe(200);
    const renameData = renameRes.json<NoteRenameResponse>();

    const afterRenameCfg = (
      await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${vault.id}/config`,
        headers: authHeaders(t.cookie),
      })
    ).json<VaultConfigResponse>();
    expect(normalizeVaultDashboardsConfig(afterRenameCfg.config.dashboards)).toEqual({
      landingPage: true,
      pinned: [{ path: 'Dashboards/Command.md', icon: 'LiLayoutDashboard', color: '#0a66ff' }],
    });

    // Undo rename reverts both the file and vault.json pinned path
    const undoRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/changes/${encodeURIComponent(renameData.changeId)}/undo`,
      headers: authHeaders(t.cookie),
      payload: { confirmConflicts: false },
    });
    expect(undoRes.statusCode).toBe(200);

    const afterUndoCfg = (
      await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${vault.id}/config`,
        headers: authHeaders(t.cookie),
      })
    ).json<VaultConfigResponse>();
    expect(normalizeVaultDashboardsConfig(afterUndoCfg.config.dashboards).pinned[0]?.path).toBe(
      'Dashboards/Home.md',
    );
  });

  it('serves incoming and outgoing links for a note via GET /api/notes/vaults/:id/links', async () => {
    const vault = await createVault('LinksVault');
    fs.mkdirSync(path.join(vault.path, 'Projects'), { recursive: true });
    fs.writeFileSync(
      path.join(vault.path, 'Projects/Center.md'),
      '# Center\n\nLinks out to [[Projects/TargetA]] and [[Projects/TargetB]].\n',
    );
    fs.writeFileSync(
      path.join(vault.path, 'Projects/Source1.md'),
      '# Source 1\n\nReferences [[Projects/Center]] twice: [[Center]].\n',
    );
    fs.writeFileSync(path.join(vault.path, 'Projects/TargetA.md'), '# Target A\n');
    fs.writeFileSync(path.join(vault.path, 'Projects/TargetB.md'), '# Target B\n');

    const res = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/links?path=${encodeURIComponent('Projects/Center.md')}`,
      headers: authHeaders(t.cookie),
    });
    expect(res.statusCode).toBe(200);
    const data = res.json<NoteLocalLinksResponse>();
    expect(data.targetPath).toBe('Projects/Center.md');
    expect(data.incoming).toEqual([
      { path: 'Projects/Source1.md', title: 'Source1', count: 2 },
    ]);
    expect(data.outgoing.map((n) => n.path).sort()).toEqual([
      'Projects/TargetA.md',
      'Projects/TargetB.md',
    ]);
  });

  it('injects dashboard format guide into vault-attached Pocket Agent system prompt', async () => {
    const vault = await createVault('AgentVault');
    const chatRes = await t.app.inject({
      method: 'POST',
      url: '/api/planner/chats',
      headers: authHeaders(t.cookie),
      payload: { docWorkspaceId: vault.id },
    });
    expect(chatRes.statusCode).toBe(201);
    const chat = chatRes.json<{ id: string }>();

    const previewRes = await t.app.inject({
      method: 'GET',
      url: `/api/planner/chats/${encodeURIComponent(chat.id)}/context-preview`,
      headers: authHeaders(t.cookie),
    });
    expect(previewRes.statusCode).toBe(200);
    const preview = previewRes.json<{
      systemPrompt: Array<{ id: string; text: string }>;
    }>();
    const fullSystemText = preview.systemPrompt.map((s) => s.text).join('\n');
    expect(fullSystemText).toContain('pa-dashboard: "1.0"');
    expect(fullSystemText).toContain('pa-widget');
    expect(fullSystemText).toContain('day-planner');
    expect(fullSystemText).toContain('bookmarks');
  });
});
