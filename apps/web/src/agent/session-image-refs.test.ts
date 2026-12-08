import { describe, expect, it } from 'vitest';
import { parseLocalImageRef } from './session-image-refs.js';
import { markdownToHtml } from './markdown.js';

const resolveSession = (filePath: string) =>
  `/h/agent-02/api/sessions/QCwi4qPCAp11/file?path=${encodeURIComponent(filePath)}`;

const resolveArtifact = (name: string) =>
  `/h/homesrv/api/planner/chats/c1/artifacts/file?name=${encodeURIComponent(name)}`;

describe('parseLocalImageRef', () => {
  it('parses absolute, file://, and relative local image paths', () => {
    expect(
      parseLocalImageRef('/home/pocketagent/.gemini/antigravity-cli/brain/abc/choice-a.png'),
    ).toEqual({
      path: '/home/pocketagent/.gemini/antigravity-cli/brain/abc/choice-a.png',
      fromFileUrl: false,
    });
    expect(
      parseLocalImageRef('file:///home/pocketagent/brain/abc/choice%20a.png'),
    ).toEqual({
      path: '/home/pocketagent/brain/abc/choice a.png',
      fromFileUrl: true,
    });
    expect(parseLocalImageRef('file://localhost/tmp/out.webp#zoom=1')).toEqual({
      path: '/tmp/out.webp',
      fromFileUrl: true,
    });
    expect(parseLocalImageRef('./docs/shot.jpg')).toEqual({
      path: './docs/shot.jpg',
      fromFileUrl: false,
    });
  });

  it('ignores remote URLs, already-routed API paths, artifact: refs, and non-images', () => {
    expect(parseLocalImageRef('https://example.com/a.png')).toBeNull();
    expect(parseLocalImageRef('data:image/png;base64,AAAA')).toBeNull();
    expect(parseLocalImageRef('artifact:diagram.svg')).toBeNull();
    expect(parseLocalImageRef('/api/sessions/s1/file?path=a.png')).toBeNull();
    expect(parseLocalImageRef('/h/agent-02/api/sessions/s1/file?path=a.png')).toBeNull();
    expect(parseLocalImageRef('file:///repo/apps/web/src/styles.css#L10-L20')).toBeNull();
    expect(parseLocalImageRef('README.md')).toBeNull();
  });

  it('flags traversal, backslashes, and malformed encodings as invalid', () => {
    expect(parseLocalImageRef('../../etc/secret.png')).toEqual({ invalid: true });
    expect(parseLocalImageRef('/home/../etc/secret.png')).toEqual({ invalid: true });
    expect(parseLocalImageRef('docs\\shot.png')).toEqual({ invalid: true });
    expect(parseLocalImageRef('/tmp/%zz.png')).toEqual({ invalid: true });
    expect(parseLocalImageRef('file://other-host/share/a.png')).toEqual({ invalid: true });
  });
});

describe('markdownToHtml with session image references', () => {
  it('rewrites agy absolute image embeds and companion file:// links to the host-scoped endpoint', () => {
    const imgPath =
      '/home/pocketagent/.gemini/antigravity-cli/brain/424134f9-59e4-4f03-93c4-75b73e485d04/choice-a-sticky-bars.png';
    const md = [
      `![Choice A — Sticky Section Bars](${imgPath})`,
      `- File: [choice-a-sticky-bars.png](file://${imgPath})`,
    ].join('\n');
    const html = markdownToHtml(md, null, null, resolveSession);
    const expectedUrl = resolveSession(imgPath).replace(/&/g, '&amp;');

    expect(html).toContain(
      `<img class="artifact-image" src="${expectedUrl}" alt="Choice A — Sticky Section Bars" loading="lazy">`,
    );
    expect(html).toContain(
      `<a class="artifact-link" href="${expectedUrl}" target="_blank" rel="noopener noreferrer">choice-a-sticky-bars.png</a>`,
    );
  });

  it('leaves non-image file:// links and remote images untouched', () => {
    const html = markdownToHtml(
      'See [styles.css](file:///repo/styles.css#L10) and ![Remote](https://example.com/pic.png)',
      null,
      null,
      resolveSession,
    );
    expect(html).toContain('href="file:///repo/styles.css#L10"');
    expect(html).toContain('<img src="https://example.com/pic.png" alt="Remote">');
  });

  it('resolves relative artifacts/ images via session resolver when no artifact resolver is present', () => {
    const html = markdownToHtml('![Shot](artifacts/ui.png)', null, null, resolveSession);
    const expectedUrl = resolveSession('artifacts/ui.png').replace(/&/g, '&amp;');
    expect(html).toContain(`<img class="artifact-image" src="${expectedUrl}" alt="Shot"`);
  });

  it('keeps artifact: and Pocket Agent artifacts/ routed to ArtifactResolver', () => {
    const pocketHtml = markdownToHtml('![Shot](artifacts/ui.png)', resolveArtifact, null, null);
    expect(pocketHtml).toContain(resolveArtifact('ui.png'));

    const schemeHtml = markdownToHtml('![Shot](artifact:ui.png)', null, null, resolveSession);
    expect(schemeHtml).not.toContain('<img');
    expect(schemeHtml).toContain('<code>ui.png</code>');
  });

  it('renders a placeholder instead of a broken root-relative img when no resolver is active', () => {
    const html = markdownToHtml('![Mockup](/home/pocketagent/brain/x/pic.png)', null, null, null);
    expect(html).not.toContain('<img');
    expect(html).toContain('<code>pic.png</code>');
  });

  it('escapes hostile alt text', () => {
    const html = markdownToHtml('![a" onerror="x](/tmp/pic.png)', null, null, resolveSession);
    expect(html).not.toContain('" onerror="');
  });
});
