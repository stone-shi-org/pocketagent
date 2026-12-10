import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DisclosureDrawer,
  DisclosurePillButton,
  TopbarDisclosureBadge,
  sortDisclosures,
  type DisclosureItem,
} from './TopbarDisclosureBadge.js';

describe('TopbarDisclosureBadge', () => {
  it('renders danger auto-approve badge with hover tooltip text', () => {
    const html = renderToStaticMarkup(
      <TopbarDisclosureBadge
        variant="danger"
        icon="shield"
        label="Auto-approve"
        tooltip="Approvals are bypassed for this session — tool calls run unattended."
      />,
    );

    expect(html).toContain('topbar-badge--danger');
    expect(html).toContain('Auto-approve');
    expect(html).toContain('role="tooltip"');
    expect(html).toContain('Approvals are bypassed for this session — tool calls run unattended.');
  });

  it('renders warn disclosure badge with hover tooltip text', () => {
    const disclosure =
      'Antigravity CLI (agy) auto-approves file edits inside the project folder; terminal commands ask for approval unless skip-permissions or ~/.gemini/antigravity-cli/settings.json toolPermission overrides it.';
    const html = renderToStaticMarkup(
      <TopbarDisclosureBadge variant="warn" icon="info" label="Notice" tooltip={disclosure} />,
    );

    expect(html).toContain('topbar-badge--warn');
    expect(html).toContain('Notice');
    expect(html).toContain('role="tooltip"');
    expect(html).toContain(disclosure);
  });

  it('renders info Notes search disclosure badge with hover tooltip text', () => {
    const disclosure =
      'Notes search MCP is attached (read-only): this session can list vaults, search across all Notes vaults, and read notes.';
    const html = renderToStaticMarkup(
      <TopbarDisclosureBadge variant="info" icon="search" label="Notes search" tooltip={disclosure} />,
    );

    expect(html).toContain('topbar-badge--info');
    expect(html).not.toContain('topbar-badge--keep-label');
    expect(html).toContain('Notes search');
    expect(html).toContain('role="tooltip"');
    expect(html).toContain(disclosure);
  });

  it('adds topbar-badge--keep-label when keepLabel is set', () => {
    const html = renderToStaticMarkup(
      <TopbarDisclosureBadge
        variant="warn"
        icon="info"
        label="Subscription"
        tooltip="Uses a subscription OAuth token."
        keepLabel
      />,
    );

    expect(html).toContain('topbar-badge--keep-label');
    expect(html).toContain('>Subscription<');
  });
});

describe('DisclosurePillButton and DisclosureDrawer', () => {
  const sampleItems: DisclosureItem[] = [
    {
      id: 'notes-mcp',
      variant: 'info',
      icon: 'search',
      label: 'Notes search',
      detail: 'Read-only Notes search MCP is attached.',
    },
    {
      id: 'edits-auto',
      variant: 'warn',
      icon: 'info',
      label: 'Edits auto-approved',
      detail: 'File edits inside the workspace run without asking.',
    },
    {
      id: 'auto-approve',
      variant: 'danger',
      icon: 'shield',
      label: 'Auto-approve',
      detail: 'Approvals are bypassed for this session — tool calls run unattended.',
    },
  ];

  it('sorts disclosures by severity (danger -> warn -> info)', () => {
    const sorted = sortDisclosures(sampleItems);
    expect(sorted.map((i) => i.id)).toEqual(['auto-approve', 'edits-auto', 'notes-mcp']);
  });

  it('renders nothing when empty', () => {
    expect(
      renderToStaticMarkup(<DisclosurePillButton items={[]} open={false} onToggle={() => {}} />),
    ).toBe('');
  });

  it('renders a single compact grouped pill styled in the highest severity with counts and full aria-label', () => {
    const html = renderToStaticMarkup(
      <DisclosurePillButton
        items={sampleItems}
        open={false}
        onToggle={() => {}}
        drawerId="drawer-1"
      />,
    );

    expect(html).toContain('disclosure-pill--danger');
    expect(html).toContain('Auto-approve');
    expect(html).toContain('+2');
    expect(html).toContain('>3<');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-controls="drawer-1"');
    expect(html).toContain('File edits inside the workspace run without asking.');
    expect(html).toContain('Read-only Notes search MCP is attached.');
  });

  it('omits extra-count badges when only one disclosure is active', () => {
    const html = renderToStaticMarkup(
      <DisclosurePillButton items={[sampleItems[1]!]} open={true} onToggle={() => {}} />,
    );

    expect(html).toContain('disclosure-pill--warn');
    expect(html).toContain(' open');
    expect(html).toContain('Edits auto-approved');
    expect(html).not.toContain('disclosure-pill-more');
    expect(html).not.toContain('disclosure-pill-total');
  });

  it('renders DisclosureDrawer only when open, with all sorted items and details', () => {
    expect(
      renderToStaticMarkup(<DisclosureDrawer items={sampleItems} open={false} onClose={() => {}} />),
    ).toBe('');

    const html = renderToStaticMarkup(
      <DisclosureDrawer items={sampleItems} open={true} onClose={() => {}} id="drawer-1" />,
    );

    expect(html).toContain('id="drawer-1"');
    expect(html).toContain('Active notices (3)');
    expect(html).toContain('disclosure-drawer-item--danger');
    expect(html).toContain('disclosure-drawer-item--warn');
    expect(html).toContain('disclosure-drawer-item--info');
    expect(html).toContain('Approvals are bypassed for this session');
    expect(html).toContain('File edits inside the workspace run without asking.');
    expect(html).toContain('Read-only Notes search MCP is attached.');
  });
});
