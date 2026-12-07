import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  createIconPackPrefix,
  getNormalizedIconName,
  isEmojiIcon,
  lucidePascalToKebab,
  sanitizeIconSvg,
  spliceFrontmatterIcon,
  splitIconizeName,
  svgToDataUrl,
  type VaultIconsResponse,
} from '@pocketagent/protocol';
import { ensureLucideLoaded, getLucideIconDataUrl, searchLucideIcons } from '../notes/lucide-icons.js';
import {
  ensureBundledPackLoaded,
  getBundledIconDataUrl,
  searchBundledIcons,
} from '../notes/bundled-icons.js';
import { VaultIcon } from './VaultIcon.js';
import { VaultQuickSwitcher } from './VaultQuickSwitcher.js';
import { VaultBacklinksPanel } from './VaultBacklinksPanel.js';

describe('Iconize helpers, SVG sanitizer & frontmatter splicer (PA-205)', () => {
  it('matches Iconize v2.14.7 prefixing and icon name normalization', () => {
    expect(createIconPackPrefix('lucide-icons')).toBe('Li');
    expect(createIconPackPrefix('simple-icons')).toBe('Si');
    expect(createIconPackPrefix('font-awesome-solid')).toBe('Fas');
    expect(createIconPackPrefix('font-awesome-brands')).toBe('Fab');
    expect(createIconPackPrefix('remix-icons')).toBe('Ri');
    expect(createIconPackPrefix('boxicons')).toBe('Bo');

    expect(getNormalizedIconName('arrow-up-right.svg')).toBe('ArrowUpRight');
    expect(getNormalizedIconName('google.svg')).toBe('Google');

    expect(splitIconizeName('LiArchive')).toEqual({ prefix: 'Li', name: 'Archive' });
    expect(splitIconizeName('FasHashtag')).toEqual({ prefix: 'Fas', name: 'Hashtag' });
    expect(splitIconizeName('Si3m')).toEqual({ prefix: 'Si', name: '3m' });

    expect(lucidePascalToKebab('ArrowUpRight')).toBe('arrow-up-right');
    expect(lucidePascalToKebab('Heading1')).toBe('heading-1');

    expect(isEmojiIcon('🚀')).toBe(true);
    expect(isEmojiIcon('🗂️')).toBe(true);
    expect(isEmojiIcon('LiArchive')).toBe(false);
    expect(isEmojiIcon('custom:logo')).toBe(false);
  });

  it('sanitizes malicious SVGs by stripping script, onload, foreignObject, and external href', () => {
    const malicious =
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script><foreignObject><img src="x" onerror="alert(3)"/></foreignObject><use href="https://evil.example/a.svg#b"/><path d="M2 2h20" onclick="alert(4)"/></svg>';
    const res = sanitizeIconSvg(malicious);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.svg).not.toMatch(/<script|onload|onerror|onclick|foreignobject|evil\.example/i);
    expect(res.svg).toContain('<path d="M2 2h20"');
  });

  it('splices frontmatter icon/iconColor byte-preservingly with and without existing frontmatter', () => {
    const noFm = '# Hello\nBody text.\n';
    const added = spliceFrontmatterIcon(noFm, { icon: 'LiRocket', color: '#3b82f6' });
    expect(added).toBe('---\nicon: LiRocket\niconColor: "#3b82f6"\n---\n# Hello\nBody text.\n');
    // Removing restores no-frontmatter note cleanly
    expect(spliceFrontmatterIcon(added, { icon: null, color: null })).toBe(noFm);

    const existing = '---\r\n# comment\r\naliases: [A, B]\r\n---\r\nBody\r\n';
    const updated = spliceFrontmatterIcon(existing, { icon: '🚀', color: null });
    expect(updated).toBe('---\r\n# comment\r\naliases: [A, B]\r\nicon: "🚀"\r\n---\r\nBody\r\n');
    expect(spliceFrontmatterIcon(updated, { icon: null })).toBe(existing);
  });
});

describe('VaultIcon safe rendering & UI integration (PA-205)', () => {
  it('renders bundled Lucide icons via CSS mask-image data URL with ZERO inline SVG injection', async () => {
    await ensureLucideLoaded();
    const url = getLucideIconDataUrl('LiArchive');
    expect(url).toMatch(/^data:image\/svg\+xml;base64,/);

    const matches = searchLucideIcons('archive', 10);
    expect(matches.some((m) => m.iconId === 'LiArchive')).toBe(true);

    const html = renderToStaticMarkup(
      <VaultIcon
        icon={{
          icon: 'LiArchive',
          color: '#3b82f6',
          source: 'iconize',
          kind: 'lucide',
          pack: 'lucide-icons',
        }}
        size={16}
      />,
    );
    expect(html).toContain('vault-icon--mask');
    expect(html).toContain('data:image/svg+xml;base64,');
    expect(html).toContain('background-color:#3b82f6');
    // Untrusted/icon SVG markup is NEVER injected into the DOM.
    expect(html).not.toContain('<svg');
  });

  it('renders a sanitized malicious pack/custom SVG inert via mask-image or img data: URL with ZERO DOM SVG markup', () => {
    const malicious =
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script><path d="M1 1h10" fill="#ff0000"/><circle cx="12" cy="12" r="5" fill="#00ff00"/></svg>';
    const cleaned = sanitizeIconSvg(malicious);
    expect(cleaned.ok).toBe(true);
    if (!cleaned.ok) return;
    const dataUrl = svgToDataUrl(cleaned.svg);

    // Monochrome/tinted renders via CSS mask-image
    const maskHtml = renderToStaticMarkup(
      <VaultIcon
        icon={{
          icon: 'custom:evil',
          color: '#12a594',
          source: 'vault_config',
          kind: 'custom',
          pack: null,
        }}
        svgs={{ 'custom:evil': { dataUrl, isMulticolor: cleaned.isMulticolor } }}
        size={16}
      />,
    );
    expect(maskHtml).toContain('vault-icon--mask');
    expect(maskHtml).toContain('data:image/svg+xml;base64,');
    expect(maskHtml).not.toContain('<svg');
    expect(maskHtml).not.toContain('<script');
    expect(maskHtml).not.toContain('onload');

    // Multicolor with no tint color renders via `<img src="data:image/svg+xml;base64,..." />`
    const imgHtml = renderToStaticMarkup(
      <VaultIcon
        icon={{
          icon: 'custom:evil',
          color: null,
          source: 'vault_config',
          kind: 'custom',
          pack: null,
        }}
        svgs={{ 'custom:evil': { dataUrl, isMulticolor: true } }}
        size={16}
      />,
    );
    expect(imgHtml).toContain('<img ');
    expect(imgHtml).toContain('src="data:image/svg+xml;base64,');
    expect(imgHtml).not.toContain('<svg');
    expect(imgHtml).not.toContain('<script');
    expect(imgHtml).not.toContain('onload');
  });

  it('renders a quiet generic fallback icon when a pack is missing (never an error)', () => {
    const html = renderToStaticMarkup(
      <VaultIcon
        icon={{
          icon: 'TiMissing',
          color: null,
          source: 'iconize',
          kind: 'missing',
          pack: null,
        }}
        fallback="folder"
        size={15}
      />,
    );
    expect(html).toContain('data-vault-icon-kind="missing"');
    expect(html).not.toContain('error');
    expect(html).not.toContain('<img');
  });

  it('renders resolved icons inside Quick Switcher and Backlinks panel', () => {
    const iconsData: VaultIconsResponse = {
      vaultId: 'v1',
      icons: {
        'Notes/rocket.md': {
          icon: '🚀',
          color: null,
          source: 'frontmatter',
          kind: 'emoji',
          pack: null,
        },
      },
      svgs: {},
      packs: [],
      customIcons: [],
      frontmatterFields: { icon: 'icon', color: 'iconColor' },
      iconizeRecent: [],
      hasIconizeConfig: false,
    };

    const switcherHtml = renderToStaticMarkup(
      <VaultQuickSwitcher
        vaultName="My Vault"
        notes={[
          {
            path: 'Notes/rocket.md',
            title: 'rocket',
            aliases: [],
            tags: [],
            isMarkdown: true,
            mtimeMs: Date.now(),
          },
        ]}
        loading={false}
        recentPaths={[]}
        obsidianConfig={{
          newFileLocation: 'root',
          newFileFolderPath: '',
          attachmentFolderPath: '',
          linkStyle: 'wikilink',
          dailyNotes: null,
        }}
        currentNotePath={null}
        iconsData={iconsData}
        onSelectNote={vi.fn()}
        onCreateNote={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(switcherHtml).toContain('data-vault-icon-kind="emoji"');
    expect(switcherHtml).toContain('🚀');

    const backlinksHtml = renderToStaticMarkup(
      <VaultBacklinksPanel
        backlinks={{
          vaultId: 'v1',
          targetPath: 'Notes/target.md',
          targetTitle: 'target',
          aliases: [],
          linked: [
            {
              sourcePath: 'Notes/rocket.md',
              sourceTitle: 'rocket',
              sourceVersion: 'v1',
              matches: [
                {
                  line: 3,
                  context: 'See [[target]] for details',
                  matchStart: 4,
                  matchEnd: 14,
                  syntax: 'wikilink',
                  isEmbed: false,
                  rawText: '[[target]]',
                  heading: null,
                  blockRef: null,
                  displayText: null,
                },
              ],
            },
          ],
          unlinked: [],
          linkedCount: 1,
          linkedFileCount: 1,
          unlinkedCount: 0,
          unlinkedFileCount: 0,
        }}
        loading={false}
        error={null}
        open
        iconsData={iconsData}
        onToggleOpen={vi.fn()}
        onOpenNote={vi.fn()}
      />,
    );
    expect(backlinksHtml).toContain('data-vault-icon-kind="emoji"');
    expect(backlinksHtml).toContain('🚀');
  });

  it('renders Phosphor, Remix, and Simple Icons collections via CSS mask-image with zero inline SVG', async () => {
    await Promise.all([
      ensureBundledPackLoaded('phosphor'),
      ensureBundledPackLoaded('remix'),
      ensureBundledPackLoaded('simple'),
    ]);

    expect(getBundledIconDataUrl('phosphor', 'PhRocketLaunchDuotone')).toMatch(
      /^data:image\/svg\+xml;base64,/,
    );
    expect(getBundledIconDataUrl('remix', 'RiHome4Line')).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(getBundledIconDataUrl('simple', 'SiGithub')).toMatch(/^data:image\/svg\+xml;base64,/);

    expect(searchBundledIcons('phosphor', 'rocket', 10).some((i) => i.iconId === 'PhRocketLaunchDuotone')).toBe(true);
    expect(searchBundledIcons('remix', 'home', 10).some((i) => i.iconId === 'RiHome4Line')).toBe(true);
    expect(searchBundledIcons('simple', 'github', 10).some((i) => i.iconId === 'SiGithub')).toBe(true);

    const phHtml = renderToStaticMarkup(
      <VaultIcon iconId="PhRocketLaunchDuotone" color="#6366f1" size={16} />,
    );
    expect(phHtml).toContain('data-vault-icon-kind="phosphor"');
    expect(phHtml).toContain('vault-icon--mask');
    expect(phHtml).not.toContain('<svg');

    const riHtml = renderToStaticMarkup(<VaultIcon iconId="RiHome4Line" size={16} />);
    expect(riHtml).toContain('data-vault-icon-kind="remix"');
    expect(riHtml).toContain('vault-icon--mask');
    expect(riHtml).not.toContain('<svg');

    const siHtml = renderToStaticMarkup(<VaultIcon iconId="SiGithub" size={16} />);
    expect(siHtml).toContain('data-vault-icon-kind="simple"');
    expect(siHtml).toContain('vault-icon--mask');
    expect(siHtml).not.toContain('<svg');
  });
});
