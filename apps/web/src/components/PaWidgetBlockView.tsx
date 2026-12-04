import { useMemo } from 'react';
import { parsePaWidgetBlock } from '@pocketagent/protocol';
import { useHostApi, useHostEndpoint } from '../hosts/HostContext.js';
import { useVaultIcons } from '../notes/vault-icons-store.js';
import type { BlockViewComponentProps } from '../notes/view-registry.js';
import { DashboardWidgetCard } from './DashboardWidgets.js';

/**
 * PA-211 (Notes v2 9): Registered fenced-block view for ` ```pa-widget ` blocks
 * inside ordinary Markdown notes, reusing `DashboardWidgetCard` (including
 * per-widget version tiers and unknown-type upgrade card).
 */
export default function PaWidgetBlockView({
  vaultId,
  path,
  language,
  source,
  rawFence,
  startLine,
  vaultConfig,
  entries = [],
  onNavigateNote,
}: BlockViewComponentProps): JSX.Element {
  const api = useHostApi();
  const endpoint = useHostEndpoint();
  const { iconsData } = useVaultIcons(api, endpoint.id, vaultId);

  const widget = useMemo(
    () =>
      parsePaWidgetBlock(source, {
        widgetIndex: 0,
        startOffset: 0,
        endOffset: rawFence.length,
        startLine,
        fenceChar: rawFence.startsWith('~') ? '~' : '`',
        fenceLength: 3,
        rawFence,
        language,
      }),
    [source, rawFence, startLine, language],
  );

  return (
    <DashboardWidgetCard
      widget={widget}
      ctx={{
        vaultId,
        dashboardPath: path,
        entries,
        vaultConfig,
        iconsData,
        onNavigateNote,
      }}
    />
  );
}
