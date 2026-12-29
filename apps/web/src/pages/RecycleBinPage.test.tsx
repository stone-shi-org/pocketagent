import type { TrashedChatItem } from '@pocketagent/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DEFAULT_HOST } from '../api/host.js';
import { HomeFilterToggles } from '../components/ProjectList.js';
import { HostProvider } from '../hosts/HostContext.js';
import { RecycleBinPage } from './RecycleBinPage.js';

function renderBin(items: readonly TrashedChatItem[], opts?: { hostLabel?: string | null; onBack?: () => void }): string {
  return renderToStaticMarkup(
    <HostProvider endpoint={DEFAULT_HOST}>
      <RecycleBinPage
        initialItems={items}
        hostLabel={opts?.hostLabel ?? null}
        {...(opts?.onBack ? { onBack: opts.onBack } : {})}
        onApiError={() => undefined}
      />
    </HostProvider>,
  );
}

describe('RecycleBinPage', () => {
  it('renders an empty state when there are no deleted chats', () => {
    const html = renderBin([]);
    expect(html).toContain('Recycle bin');
    expect(html).toContain('Recycle bin is empty');
    expect(html).not.toContain('role="tablist"');
  });

  it('renders deleted Pocket Agent and coding agent chats with metadata and restore buttons', () => {
    const now = Date.now();
    const items: TrashedChatItem[] = [
      {
        key: 'planner:p1',
        kind: 'planner',
        id: 'p1',
        title: 'Sprint retro notes',
        deletedAt: now - 120_000,
        createdAt: now - 7_200_000,
        updatedAt: now - 3_600_000,
        agent: null,
        agentDisplayName: 'Pocket Agent',
        locationLabel: 'Default',
        cwd: null,
        workspaceId: 'ws-1',
        messageCount: null,
        cronJobId: 'cron-1',
        conversationId: null,
      },
      {
        key: 'conversation:c1',
        kind: 'conversation',
        id: 'c1',
        title: 'Fix auth timeout',
        deletedAt: now - 3_600_000,
        createdAt: null,
        updatedAt: now - 86_400_000,
        agent: 'claude',
        agentDisplayName: 'Claude Code',
        locationLabel: 'src/app',
        cwd: '/work/src/app',
        workspaceId: null,
        messageCount: 12,
        cronJobId: null,
        conversationId: 'c1',
      },
    ];

    const html = renderBin(items, { hostLabel: 'dev01', onBack: () => undefined });
    expect(html).toContain('Deleted chats on dev01.');
    expect(html).toContain('aria-label="Back"');
    expect(html).toContain('All (2)');
    expect(html).toContain('Pocket Agents (1)');
    expect(html).toContain('Coding Agents (1)');
    expect(html).toContain('Sprint retro notes');
    expect(html).toContain('Pocket Agent');
    expect(html).toContain('Scheduled');
    expect(html).toContain('Fix auth timeout');
    expect(html).toContain('Claude Code');
    expect(html).toContain('src/app');
    expect(html).toContain('12 messages');
    expect(html.match(/Restore<\/button>/g)).toHaveLength(2);
  });
});

describe('HomeFilterToggles recycle bin icon', () => {
  it('renders the recycle bin icon button only when onOpenTrash is provided', () => {
    const without = renderToStaticMarkup(
      <HomeFilterToggles
        liveOnly={false}
        onLiveOnlyChange={() => undefined}
        pinnedOnly={false}
        onPinnedOnlyChange={() => undefined}
      />,
    );
    expect(without).not.toContain('data-testid="recycle-bin-btn"');

    const withActive = renderToStaticMarkup(
      <HomeFilterToggles
        liveOnly={false}
        onLiveOnlyChange={() => undefined}
        pinnedOnly={false}
        onPinnedOnlyChange={() => undefined}
        onOpenTrash={() => undefined}
        trashActive
        trashTitle="Recycle bin (dev01)"
      />,
    );
    expect(withActive).toContain('data-testid="recycle-bin-btn"');
    expect(withActive).toContain('aria-label="Recycle bin"');
    expect(withActive).toContain('aria-pressed="true"');
    expect(withActive).toContain('title="Recycle bin (dev01)"');
  });
});
