import { describe, expect, it } from 'vitest';
import {
  computeMediaKey,
  isAllowedZhihuMediaUrl,
  normalizeZhihuHtml,
  normalizeZhihuItem,
} from '../src/normalizer.js';

const COLLECTION = { id: '9001', title: 'AI Systems' };

describe('Zhihu normalizer', () => {
  it('normalizes an answer combining question title, body, author, and vote count', () => {
    const res = normalizeZhihuItem(
      {
        type: 'collection_item',
        created: 1735000000,
        content: {
          type: 'answer',
          id: 555001,
          url: 'https://api.zhihu.com/answers/555001',
          question: {
            id: 123456,
            title: 'How does KV cache quantization work?',
          },
          author: {
            name: 'Alice Chen',
            url_token: 'alice-chen',
          },
          voteup_count: 1280,
          created_time: 1734000000,
          content: '<p>KV cache stores keys and values per layer.</p>',
          excerpt: 'KV cache stores keys and values per layer.',
        },
      },
      COLLECTION,
    );

    expect(res.item.externalId).toBe('zhihu:answer:555001');
    expect(res.item.canonicalUrl).toBe('https://www.zhihu.com/question/123456/answer/555001');
    expect(res.item.itemType).toBe('answer');
    expect(res.item.title).toBe('How does KV cache quantization work?');
    expect(res.item.author).toBe('Alice Chen');
    expect(res.item.authorUrl).toBe('https://www.zhihu.com/people/alice-chen');
    expect(res.item.voteupCount).toBe(1280);
    expect(res.item.deletedUpstream).toBe(false);
    expect(res.item.contentHtml).toContain('How does KV cache quantization work?');
    expect(res.item.contentHtml).toContain('Alice Chen');
    expect(res.item.contentHtml).toContain('1280 votes');
    expect(res.item.contentHtml).toContain('KV cache stores keys and values per layer.');
  });

  it('normalizes an article (专栏) with cover image rewritten to /media/<key>', () => {
    const coverUrl = 'https://picx.zhimg.com/v2-cover123_r.jpg';
    const res = normalizeZhihuItem(
      {
        created: 1735100000,
        content: {
          type: 'article',
          id: 777002,
          title: 'Deep Dive into FlashAttention',
          author: { name: 'Bob Lin', url_token: 'bob-lin' },
          voteup_count: 450,
          created: 1734500000,
          image_url: coverUrl,
          content: '<p>Tiling keeps SRAM hot.</p>',
        },
      },
      COLLECTION,
    );

    const coverKey = computeMediaKey(coverUrl);
    expect(res.item.externalId).toBe('zhihu:article:777002');
    expect(res.item.canonicalUrl).toBe('https://zhuanlan.zhihu.com/p/777002');
    expect(res.item.itemType).toBe('article');
    expect(res.item.title).toBe('Deep Dive into FlashAttention');
    expect(res.item.contentHtml).toContain(`/media/${coverKey}`);
    expect(res.mediaRefs).toEqual([{ key: coverKey, upstreamUrl: coverUrl }]);
  });

  it('normalizes a pin (想法) with structured blocks (text, quote, image, link)', () => {
    const imgUrl = 'https://pic1.zhimg.com/v2-pin-img.png';
    const res = normalizeZhihuItem(
      {
        created: 1735200000,
        content: {
          type: 'pin',
          id: 888003,
          author: { name: 'Carol Wu' },
          like_count: 42,
          content: [
            { type: 'text', content: 'Short thought on Rust async runtimes.' },
            { type: 'quote', content: 'Zero-cost abstractions matter.' },
            { type: 'image', original_url: imgUrl },
            { type: 'link', title: 'Tokio repo', url: 'https://github.com/tokio-rs/tokio' },
          ],
        },
      },
      COLLECTION,
    );

    const imgKey = computeMediaKey(imgUrl);
    expect(res.item.externalId).toBe('zhihu:pin:888003');
    expect(res.item.canonicalUrl).toBe('https://www.zhihu.com/pin/888003');
    expect(res.item.itemType).toBe('pin');
    expect(res.item.voteupCount).toBe(42);
    expect(res.item.title).toContain('Short thought on Rust async runtimes.');
    expect(res.item.contentHtml).toContain('<blockquote>');
    expect(res.item.contentHtml).toContain(`/media/${imgKey}`);
    expect(res.item.contentHtml).toContain('https://github.com/tokio-rs/tokio');
    expect(res.mediaRefs).toEqual([{ key: imgKey, upstreamUrl: imgUrl }]);
  });

  it('normalizes a zvideo item with thumbnail, duration, description, and canonical link', () => {
    const thumb = 'https://pic3.zhimg.com/v2-video-poster.jpg';
    const res = normalizeZhihuItem(
      {
        created: 1735300000,
        content: {
          type: 'zvideo',
          id: 999004,
          title: 'GPU Warp Scheduling Explained',
          description: 'Walkthrough of SIMT warp execution.',
          author: { name: 'Dave Sun' },
          voteup_count: 310,
          video: {
            thumbnail: thumb,
            duration: 185,
          },
        },
      },
      COLLECTION,
    );

    const thumbKey = computeMediaKey(thumb);
    expect(res.item.externalId).toBe('zhihu:zvideo:999004');
    expect(res.item.canonicalUrl).toBe('https://www.zhihu.com/zvideo/999004');
    expect(res.item.itemType).toBe('zvideo');
    expect(res.item.contentHtml).toContain(`/media/${thumbKey}`);
    expect(res.item.contentHtml).toContain('Duration: 3:05');
    expect(res.item.contentHtml).toContain('Walkthrough of SIMT warp execution.');
    expect(res.mediaRefs).toEqual([{ key: thumbKey, upstreamUrl: thumb }]);
  });

  it('flags deleted and 404 items cleanly without failing', () => {
    const deletedFlag = normalizeZhihuItem(
      {
        id: 40401,
        created: 1735400000,
        content: {
          type: 'answer',
          id: 40401,
          title: 'Gone Answer',
          is_deleted: true,
        },
      },
      COLLECTION,
    );
    expect(deletedFlag.item.deletedUpstream).toBe(true);
    expect(deletedFlag.item.itemType).toBe('deleted');
    expect(deletedFlag.item.externalId).toBe('zhihu:deleted:40401');
    expect(deletedFlag.mediaRefs).toEqual([]);

    const status404 = normalizeZhihuItem(
      {
        id: 40402,
        status: 404,
        created: 1735400001,
        content: null,
      },
      COLLECTION,
    );
    expect(status404.item.deletedUpstream).toBe(true);
    expect(status404.item.itemType).toBe('deleted');
    expect(status404.item.contentHtml).toContain('404');
  });

  it('converts Zhihu LaTeX (ztext-math and eeimg) to $...$ / $$...$$ BEFORE media rewriting', () => {
    const html = `
      <p>Inline math <span class="ztext-math" data-tex="a &lt; b &amp; c"><span>rendered</span></span> here.</p>
      <p><span class="ztext-math" data-tex="E = mc^2 \\\\">block</span></p>
      <p>Old inline <img eeimg="1" alt="x_i + y_i" src="https://www.zhihu.com/equation?tex=x_i%2By_i" /> and
         block <img eeimg="2" alt="\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}" src="https://www.zhihu.com/equation?tex=sum" />.</p>
      <p>Equation without alt: <img eeimg="1" src="https://www.zhihu.com/equation?tex=%5Calpha%2B%5Cbeta" /></p>
    `;
    const res = normalizeZhihuHtml(html);

    expect(res.html).toContain('$a &lt; b &amp; c$');
    expect(res.html).toContain('$$E = mc^2$$');
    expect(res.html).toContain('$x_i + y_i$');
    expect(res.html).toContain('$$\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}$$');
    expect(res.html).toContain('$\\alpha+\\beta$');
    // Crucial invariant: equations must NEVER become /media/ references!
    expect(res.html).not.toContain('/media/');
    expect(res.mediaRefs).toEqual([]);
  });

  it('resolves lazy data-original / data-actualsrc images, deduplicates noscript, and enforces host allowlist', () => {
    const orig1 = 'https://pic1.zhimg.com/v2-fullres-1_r.jpg';
    const actual2 = 'https://pic2.zhimg.com/v2-actual-2_b.png';
    const externalUrl = 'https://cdn.example.com/untrusted.png';

    const html = `
      <figure>
        <noscript><img src="https://pic1.zhimg.com/v2-fullres-1_b.jpg" /></noscript>
        <img
          src="data:image/svg+xml;utf8,<svg></svg>"
          data-original="${orig1}"
          data-actualsrc="https://pic1.zhimg.com/v2-small-1_b.jpg"
          data-rawwidth="2000"
          loading="lazy"
        />
      </figure>
      <p>
        <img src="data:image/svg+xml;base64,AAAA" data-actualsrc="//pic2.zhimg.com/v2-actual-2_b.png" />
        <img src="data:image/svg+xml;base64,ONLYPLACEHOLDER" />
        <img src="${externalUrl}" onclick="alert(1)" />
      </p>
      <script>alert('xss')</script>
    `;

    const res = normalizeZhihuHtml(html);
    const key1 = computeMediaKey(orig1);
    const key2 = computeMediaKey(actual2);

    expect(res.html).toContain(`src="/media/${key1}"`);
    expect(res.html).toContain(`src="/media/${key2}"`);
    expect(res.html).not.toContain('data-original');
    expect(res.html).not.toContain('data-actualsrc');
    expect(res.html).not.toContain('data:image/svg+xml');
    expect(res.html).not.toContain('<noscript>');
    expect(res.html).not.toContain('<script>');
    expect(res.html).not.toContain('onclick');
    // Non-Zhihu external image stays external and is NOT registered in mediaRefs.
    expect(res.html).toContain(`src="${externalUrl}"`);
    expect(res.mediaRefs).toHaveLength(2);
    expect(res.mediaRefs).toEqual([
      { key: key1, upstreamUrl: orig1 },
      { key: key2, upstreamUrl: actual2 },
    ]);
  });

  it('enforces strict Zhihu media URL host allowlist', () => {
    expect(isAllowedZhihuMediaUrl('https://pic1.zhimg.com/v2-abc.jpg')).toBe(true);
    expect(isAllowedZhihuMediaUrl('https://picx.zhimg.com/80/v2-abc.webp')).toBe(true);
    expect(isAllowedZhihuMediaUrl('https://www.zhihu.com/img/foo.png')).toBe(true);
    expect(isAllowedZhihuMediaUrl('https://evil-zhimg.com/a.jpg')).toBe(false);
    expect(isAllowedZhihuMediaUrl('https://pic1.zhimg.com.evil.com/a.jpg')).toBe(false);
    expect(isAllowedZhihuMediaUrl('http://169.254.169.254/latest/meta-data')).toBe(false);
    expect(isAllowedZhihuMediaUrl('http://127.0.0.1:8080/secret')).toBe(false);
    expect(isAllowedZhihuMediaUrl('https://user:pass@pic1.zhimg.com/a.jpg')).toBe(false);
    expect(isAllowedZhihuMediaUrl('file:///etc/passwd')).toBe(false);
    expect(isAllowedZhihuMediaUrl('https://pic1.zhimg.com:8443/a.jpg')).toBe(false);
  });

  it('uses fallbackNowIso for savedAt when collection save time is absent instead of old publication date', () => {
    const fetchTimeIso = '2026-12-24T20:00:00.000Z';
    const res = normalizeZhihuItem(
      {
        type: 'collection_item',
        // No entry.created / entry.saved_at (e.g. SSR fallback without collection timestamp).
        content: {
          type: 'answer',
          id: 2019001,
          question: { id: 99, title: 'Classic 2019 Answer Newly Saved Today' },
          author: { name: 'Old Author' },
          created_time: 1550000000, // 2019-02-12
          updated_time: 1560000000, // 2019-06-08
          content: '<p>Timeless explanation.</p>',
        },
      },
      COLLECTION,
      fetchTimeIso,
    );

    expect(res.item.savedAt).toBe(fetchTimeIso);
    expect(res.item.publishedAt).toBe(new Date(1550000000 * 1000).toISOString());
  });
});
