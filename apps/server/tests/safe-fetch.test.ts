import http from 'node:http';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SafeFetchError,
  isBlockedIp,
  normalizeTrustedOrigin,
  parseTrustedFeedOrigins,
  resolveAndValidateUrl,
  safeFetch,
  validatePublicIp,
  type SafeFetchDnsLookup,
  type SafeFetchRequestContext,
  type SafeFetchRequestFactory,
} from '../src/net/safe-fetch.js';

/**
 * PA-330 (Notes Knowledge Studio, Phase 4): Unit & integration tests for the
 * shared SSRF-safe HTTP client (`apps/server/src/net/safe-fetch.ts`).
 */

interface TestServer {
  port: number;
  close: () => Promise<void>;
}

async function startLocalHttpServer(
  handler: http.RequestListener,
): Promise<TestServer> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral local test server');
  }
  return {
    port: addr.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/**
 * Routes a validated public-IP request from `safeFetch` to a local ephemeral
 * HTTP server while asserting that `safeFetch` actually performed full SSRF
 * validation and pinned a public IP before calling the transport.
 */
function makeLocalTestRequestFactory(
  port: number,
  observed?: SafeFetchRequestContext[],
): SafeFetchRequestFactory {
  return (ctx, onResponse) => {
    observed?.push(ctx);
    return http.request(
      {
        host: '127.0.0.1',
        port,
        path: `${ctx.url.pathname || '/'}${ctx.url.search}`,
        method: ctx.method,
        headers: ctx.headers,
        agent: false,
        timeout: ctx.timeoutMs,
      },
      onResponse,
    );
  };
}

describe('PA-330 safe-fetch: IP and scheme validation', () => {
  const servers: TestServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it('rejects non-http(s) URL schemes and embedded credentials before DNS', async () => {
    let dnsCalls = 0;
    const dnsLookup: SafeFetchDnsLookup = async () => {
      dnsCalls++;
      return [{ address: '93.184.216.34', family: 4 }];
    };

    const blockedSchemes = [
      'file:///etc/passwd',
      'ftp://example.com/file.txt',
      'data:text/html,<h1>hi</h1>',
      'javascript:alert(1)',
      'gopher://example.com/1',
      'ws://example.com/ws',
      'wss://example.com/ws',
    ];
    for (const url of blockedSchemes) {
      await expect(safeFetch(url, { dnsLookup })).rejects.toMatchObject({
        name: 'SafeFetchError',
        code: 'blocked_scheme',
      });
    }

    await expect(safeFetch('not-a-url', { dnsLookup })).rejects.toMatchObject({
      name: 'SafeFetchError',
      code: 'invalid_url',
    });
    await expect(safeFetch('https://user:pass@example.com/secret', { dnsLookup })).rejects.toMatchObject({
      name: 'SafeFetchError',
      code: 'invalid_url',
    });
    expect(dnsCalls).toBe(0);
  });

  it('blocks IPv4 loopback, RFC1918, CGNAT, link-local/metadata, unspecified, multicast, and reserved ranges', () => {
    const blockedIpv4 = [
      '0.0.0.0',
      '0.12.34.56',
      '10.0.0.1',
      '10.255.255.254',
      '100.64.0.1',
      '100.127.255.254',
      '127.0.0.1',
      '127.0.0.2',
      '127.255.255.254',
      '169.254.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.0.0.1',
      '192.0.2.1',
      '192.88.99.1',
      '192.168.0.1',
      '192.168.1.42',
      '198.18.0.1',
      '198.19.255.254',
      '198.51.100.5',
      '203.0.113.9',
      '224.0.0.1',
      '239.255.255.250',
      '240.0.0.1',
      '255.255.255.255',
    ];
    for (const ip of blockedIpv4) {
      expect(isBlockedIp(ip), `expected IPv4 ${ip} to be blocked`).toBe(true);
    }

    const allowedIpv4 = [
      '1.1.1.1',
      '8.8.8.8',
      '93.184.216.34',
      '100.63.255.254',
      '100.128.0.1',
      '172.15.255.254',
      '172.32.0.1',
      '192.167.1.1',
      '192.169.1.1',
    ];
    for (const ip of allowedIpv4) {
      expect(validatePublicIp(ip), `expected IPv4 ${ip} to be allowed`).toEqual({
        ok: true,
        family: 4,
        address: ip,
      });
    }
  });

  it('blocks IPv6 loopback, unspecified, link-local, ULA, multicast, documentation, NAT64, and IPv4-mapped metadata IPs', () => {
    const blockedIpv6 = [
      '::',
      '::1',
      'fe80::1',
      'febf::ffff',
      'fc00::1',
      'fd12:3456:789a::1',
      'ff02::1',
      '2001:db8::1',
      '2001::1',
      '2002:7f00:0001::1',
      '64:ff9b::169.254.169.254',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:a9fe:a9fe',
      '::ffff:7f00:1',
      'fe80::1%eth0',
    ];
    for (const ip of blockedIpv6) {
      expect(isBlockedIp(ip), `expected IPv6 ${ip} to be blocked`).toBe(true);
    }

    const allowedIpv6 = [
      '2606:2800:220:1:248:1893:25c8:1946',
      '2606:4700:4700::1111',
      '2001:4860:4860::8888',
    ];
    for (const ip of allowedIpv6) {
      expect(validatePublicIp(ip).ok, `expected IPv6 ${ip} to be allowed`).toBe(true);
    }
  });

  it('blocks literal private/metadata URLs including decimal, hex, and IPv4-mapped IPv6 forms', async () => {
    const urls = [
      'http://127.0.0.1:8787/api/settings',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]:8787/',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[::ffff:127.0.0.1]/',
      'http://[fe80::1]/',
      'http://[fd00::1]/',
      'http://2130706433/', // decimal 127.0.0.1
      'http://0x7f000001/', // hex 127.0.0.1
      'http://0xa9fea9fe/', // hex 169.254.169.254
    ];
    for (const url of urls) {
      await expect(safeFetch(url)).rejects.toMatchObject({
        name: 'SafeFetchError',
        code: 'blocked_ip',
      });
    }
  });

  it('rejects hostnames when ANY resolved DNS record is private/non-global (split-horizon defense)', async () => {
    const dnsLookup: SafeFetchDnsLookup = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ];
    await expect(
      resolveAndValidateUrl('https://dual.example.com/article', { dnsLookup }),
    ).rejects.toMatchObject({
      name: 'SafeFetchError',
      code: 'blocked_ip',
    });
  });

  it('pins the validated IP on connection and prevents DNS rebinding between lookup and connect', async () => {
    const srv = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('hello pinned world');
    });
    servers.push(srv);

    let lookupCount = 0;
    const dnsLookup: SafeFetchDnsLookup = async () => {
      lookupCount++;
      // If safeFetch ever re-queried DNS for the same hop, the 2nd answer would be loopback.
      if (lookupCount === 1) return [{ address: '93.184.216.34', family: 4 }];
      return [{ address: '127.0.0.1', family: 4 }];
    };

    const observed: SafeFetchRequestContext[] = [];
    const res = await safeFetch('http://rebind.example.com/post', {
      dnsLookup,
      requestFactory: makeLocalTestRequestFactory(srv.port, observed),
    });

    expect(lookupCount).toBe(1);
    expect(observed).toHaveLength(1);
    expect(observed[0]!.pinned).toEqual({ address: '93.184.216.34', family: 4 });
    expect(observed[0]!.headers.host).toBe('rebind.example.com');
    expect(res.status).toBe(200);
    expect(res.pinnedAddress).toBe('93.184.216.34');
    expect(res.body.toString('utf8')).toBe('hello pinned world');
  });

  it('follows valid public redirects and blocks redirect chains pointing to private/metadata IPs or exceeding hop limit', async () => {
    const srv = await startLocalHttpServer((req, res) => {
      if (req.url === '/hop1') {
        res.writeHead(302, { location: 'http://target.example.com/final' });
        res.end();
        return;
      }
      if (req.url === '/final') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<h1>Arrived</h1>');
        return;
      }
      if (req.url === '/to-metadata') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      if (req.url === '/to-internal-host') {
        res.writeHead(301, { location: 'http://internal.corp/secret' });
        res.end();
        return;
      }
      if (req.url === '/to-file') {
        res.writeHead(302, { location: 'file:///etc/passwd' });
        res.end();
        return;
      }
      if (req.url?.startsWith('/loop/')) {
        const n = Number(req.url.slice('/loop/'.length));
        res.writeHead(302, { location: `/loop/${n + 1}` });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(srv);

    const dnsLookup: SafeFetchDnsLookup = async (host) => {
      if (host === 'internal.corp') return [{ address: '10.0.0.5', family: 4 }];
      return [{ address: '93.184.216.34', family: 4 }];
    };

    const observed: SafeFetchRequestContext[] = [];
    const okRes = await safeFetch('http://start.example.com/hop1', {
      dnsLookup,
      requestFactory: makeLocalTestRequestFactory(srv.port, observed),
    });
    expect(okRes.status).toBe(200);
    expect(okRes.finalUrl).toBe('http://target.example.com/final');
    expect(okRes.body.toString('utf8')).toBe('<h1>Arrived</h1>');
    expect(observed).toHaveLength(2);

    // Redirect to link-local metadata IP must fail BEFORE connecting to hop 2.
    const metaObserved: SafeFetchRequestContext[] = [];
    await expect(
      safeFetch('http://start.example.com/to-metadata', {
        dnsLookup,
        requestFactory: makeLocalTestRequestFactory(srv.port, metaObserved),
      }),
    ).rejects.toMatchObject({ name: 'SafeFetchError', code: 'blocked_ip' });
    expect(metaObserved).toHaveLength(1);

    // Redirect to hostname resolving to RFC1918 must fail BEFORE connecting to hop 2.
    const corpObserved: SafeFetchRequestContext[] = [];
    await expect(
      safeFetch('http://start.example.com/to-internal-host', {
        dnsLookup,
        requestFactory: makeLocalTestRequestFactory(srv.port, corpObserved),
      }),
    ).rejects.toMatchObject({ name: 'SafeFetchError', code: 'blocked_ip' });
    expect(corpObserved).toHaveLength(1);

    // Redirect to file:// scheme blocked immediately.
    await expect(
      safeFetch('http://start.example.com/to-file', {
        dnsLookup,
        requestFactory: makeLocalTestRequestFactory(srv.port),
      }),
    ).rejects.toMatchObject({ name: 'SafeFetchError', code: 'blocked_scheme' });

    // > 5 redirects fails with `too_many_redirects`.
    await expect(
      safeFetch('http://start.example.com/loop/0', {
        dnsLookup,
        maxRedirects: 5,
        requestFactory: makeLocalTestRequestFactory(srv.port),
      }),
    ).rejects.toMatchObject({ name: 'SafeFetchError', code: 'too_many_redirects' });
  });

  it('enforces streaming byte caps (declared Content-Length, chunked stream, and gzip decompression bomb)', async () => {
    const srv = await startLocalHttpServer((req, res) => {
      if (req.url === '/declared-big') {
        res.writeHead(200, {
          'content-type': 'text/html',
          'content-length': String(100_000),
        });
        res.end('x'.repeat(100_000));
        return;
      }
      if (req.url === '/chunked-big') {
        res.writeHead(200, { 'content-type': 'text/html' });
        for (let i = 0; i < 20; i++) {
          res.write(Buffer.alloc(1024, 0x61));
        }
        res.end();
        return;
      }
      if (req.url === '/gzip-bomb') {
        const big = Buffer.alloc(64 * 1024, 0x41);
        const compressed = zlib.gzipSync(big);
        // Compressed is tiny (~100 bytes), decompressed is 64 KiB (> 4 KiB cap).
        res.writeHead(200, {
          'content-type': 'text/html',
          'content-encoding': 'gzip',
          'content-length': String(compressed.length),
        });
        res.end(compressed);
        return;
      }
      if (req.url === '/pdf-ok') {
        const body = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(8 * 1024, 0x20)]);
        res.writeHead(200, { 'content-type': 'application/pdf' });
        res.end(body);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(srv);

    const dnsLookup: SafeFetchDnsLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const factory = makeLocalTestRequestFactory(srv.port);

    await expect(
      safeFetch('http://cap.example.com/declared-big', {
        dnsLookup,
        maxBytes: 4096,
        requestFactory: factory,
      }),
    ).rejects.toMatchObject({ name: 'SafeFetchError', code: 'response_too_large' });

    await expect(
      safeFetch('http://cap.example.com/chunked-big', {
        dnsLookup,
        maxBytes: 4096,
        requestFactory: factory,
      }),
    ).rejects.toMatchObject({ name: 'SafeFetchError', code: 'response_too_large' });

    await expect(
      safeFetch('http://cap.example.com/gzip-bomb', {
        dnsLookup,
        maxBytes: 4096,
        requestFactory: factory,
      }),
    ).rejects.toMatchObject({ name: 'SafeFetchError', code: 'response_too_large' });

    // Dynamic cap raises allowance for application/pdf while keeping HTML tighter.
    const pdfRes = await safeFetch('http://cap.example.com/pdf-ok', {
      dnsLookup,
      maxBytes: 4096,
      maxBytesForContentType: (ct) => (ct === 'application/pdf' ? 32 * 1024 : 4096),
      requestFactory: factory,
    });
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.contentType).toBe('application/pdf');
    expect(pdfRes.body.length).toBeGreaterThan(8 * 1024);
  });

  it('enforces connect/read timeout and caller AbortSignal', async () => {
    const srv = await startLocalHttpServer((req, res) => {
      if (req.url === '/slow') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('partial');
        // Never ends — forces timeout.
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });
    servers.push(srv);

    const dnsLookup: SafeFetchDnsLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const factory = makeLocalTestRequestFactory(srv.port);

    await expect(
      safeFetch('http://slow.example.com/slow', {
        dnsLookup,
        timeoutMs: 120,
        requestFactory: factory,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof SafeFetchError && err.code === 'timeout');

    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 50);
    await expect(
      safeFetch('http://slow.example.com/slow', {
        dnsLookup,
        timeoutMs: 5_000,
        signal: ctrl.signal,
        requestFactory: factory,
      }),
    ).rejects.toMatchObject({ name: 'SafeFetchError', code: 'aborted' });
  });
});

describe('PA-340 safe-fetch: trusted feed origin allowlist and redirect header hygiene', () => {
  const servers: TestServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it('validates and normalizes exact trusted origins while rejecting wildcards, paths, credentials, and non-http(s) schemes', () => {
    expect(parseTrustedFeedOrigins(undefined)).toEqual([]);
    expect(parseTrustedFeedOrigins('   ')).toEqual([]);
    expect(
      parseTrustedFeedOrigins(
        'http://zhihu-bridge:8090, HTTPS://Feeds.LAN:443, http://zhihu-bridge:8090, http://[::1]:8090, http://127.0.0.1:80',
      ),
    ).toEqual([
      'http://zhihu-bridge:8090',
      'https://feeds.lan',
      'http://[::1]:8090',
      'http://127.0.0.1',
    ]);

    const invalid = [
      '*',
      'http://*',
      'http://*.local:8090',
      'http://zhihu-bridge:*',
      'http://zhihu-bridge:8090/',
      'http://zhihu-bridge:8090/feeds/all.json',
      'http://zhihu-bridge:8090?token=1',
      'http://zhihu-bridge:8090#frag',
      'http://user:pass@zhihu-bridge:8090',
      'http://token@zhihu-bridge:8090',
      'ftp://zhihu-bridge:8090',
      'file:///etc/passwd',
      'ws://zhihu-bridge:8090',
      'zhihu-bridge:8090',
      'http://zhihu-bridge:',
      'http://[fe80::1%25eth0]:8090',
      'http://zhihu-bridge:8090\nhttp://evil:80',
    ];
    for (const bad of invalid) {
      expect(() => normalizeTrustedOrigin(bad), `expected ${bad} to be rejected`).toThrow();
      expect(() => parseTrustedFeedOrigins(bad), `expected ${bad} to be rejected`).toThrow();
    }
  });

  it('allows private/loopback IPs ONLY for exact allowlisted origins while keeping non-allowlisted private IPs and link-local metadata blocked', async () => {
    const srv = await startLocalHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/feed+json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, host: req.headers.host, path: req.url }));
    });
    servers.push(srv);

    const trustedOrigins = new Set([
      'http://zhihu-bridge:8090',
      `http://127.0.0.1:${srv.port}`,
      'http://tailscale-bridge:8090',
      'http://ipv6-bridge:8090',
    ]);

    const dnsLookup: SafeFetchDnsLookup = async (host) => {
      if (host === 'zhihu-bridge') return [{ address: '172.18.0.5', family: 4 }];
      if (host === 'tailscale-bridge') return [{ address: '100.64.12.34', family: 4 }];
      if (host === 'ipv6-bridge') return [{ address: 'fd00::42', family: 6 }];
      if (host === 'metadata-spoof') return [{ address: '169.254.169.254', family: 4 }];
      if (host === 'other-lan') return [{ address: '192.168.1.20', family: 4 }];
      return [{ address: '10.0.0.5', family: 4 }];
    };

    // 1) Exact allowlisted Docker sidecar hostname resolving to RFC1918 succeeds with IP pinning.
    const observed: SafeFetchRequestContext[] = [];
    const res = await safeFetch('http://zhihu-bridge:8090/feeds/all.json', {
      dnsLookup,
      trustedOrigins,
      requestFactory: makeLocalTestRequestFactory(srv.port, observed),
    });
    expect(res.status).toBe(200);
    expect(res.pinnedAddress).toBe('172.18.0.5');
    expect(observed).toHaveLength(1);
    expect(observed[0]!.pinned).toEqual({ address: '172.18.0.5', family: 4 });
    expect(observed[0]!.headers.host).toBe('zhihu-bridge:8090');

    // 2) Real loopback socket against an exact allowlisted literal origin succeeds without requestFactory seam!
    const realLoopbackRes = await safeFetch(`http://127.0.0.1:${srv.port}/feeds/all.json`, {
      trustedOrigins,
    });
    expect(realLoopbackRes.status).toBe(200);
    expect(realLoopbackRes.pinnedAddress).toBe('127.0.0.1');
    expect(JSON.parse(realLoopbackRes.body.toString('utf8'))).toMatchObject({
      ok: true,
      path: '/feeds/all.json',
    });

    // 3) Tailscale CGNAT and IPv6 ULA on exact trusted origins resolve cleanly.
    const tsResolved = await resolveAndValidateUrl('http://tailscale-bridge:8090/feed', {
      dnsLookup,
      trustedOrigins,
    });
    expect(tsResolved.pinned).toEqual({ address: '100.64.12.34', family: 4 });

    const v6Resolved = await resolveAndValidateUrl('http://ipv6-bridge:8090/feed', {
      dnsLookup,
      trustedOrigins,
    });
    expect(v6Resolved.pinned).toEqual({ address: 'fd00::42', family: 6 });

    // 4) Non-allowlisted origins (different port, different scheme, different private host, or no trustedOrigins) stay BLOCKED.
    const blockedUrls = [
      'http://zhihu-bridge:9090/feeds/all.json', // wrong port
      'https://zhihu-bridge:8090/feeds/all.json', // wrong scheme
      'http://other-lan:8090/feeds/all.json', // non-allowlisted host
      'http://127.0.0.1:9999/secret', // wrong loopback port
      'http://10.0.0.1/admin',
      'http://169.254.169.254/latest/meta-data/',
    ];
    for (const url of blockedUrls) {
      await expect(
        safeFetch(url, { dnsLookup, trustedOrigins }),
        `expected ${url} to be blocked`,
      ).rejects.toMatchObject({ name: 'SafeFetchError', code: 'blocked_ip' });
    }

    // Without `trustedOrigins`, the sidecar private IP is strictly blocked.
    await expect(
      safeFetch('http://zhihu-bridge:8090/feeds/all.json', { dnsLookup }),
    ).rejects.toMatchObject({ name: 'SafeFetchError', code: 'blocked_ip' });

    // Even if a trusted origin's DNS resolves to cloud metadata (169.254.169.254), it remains blocked!
    await expect(
      resolveAndValidateUrl('http://metadata-spoof:8090/feed', {
        dnsLookup,
        trustedOrigins: new Set(['http://metadata-spoof:8090']),
      }),
    ).rejects.toMatchObject({ name: 'SafeFetchError', code: 'blocked_ip' });
  });

  it('re-evaluates trustedOrigins on every redirect hop and blocks redirects from allowlisted origin to private/metadata IPs', async () => {
    const srv = await startLocalHttpServer((req, res) => {
      if (req.url === '/to-metadata') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      if (req.url === '/to-lan') {
        res.writeHead(302, { location: 'http://internal-db.lan:5432/' });
        res.end();
        return;
      }
      if (req.url === '/to-wrong-port') {
        res.writeHead(302, { location: 'http://zhihu-bridge:9000/admin' });
        res.end();
        return;
      }
      if (req.url === '/to-loopback') {
        res.writeHead(302, { location: 'http://127.0.0.1:8787/api/settings' });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });
    servers.push(srv);

    const trustedOrigins = new Set(['http://zhihu-bridge:8090']);
    const dnsLookup: SafeFetchDnsLookup = async (host) => {
      if (host === 'zhihu-bridge') return [{ address: '172.18.0.5', family: 4 }];
      if (host === 'internal-db.lan') return [{ address: '10.0.0.8', family: 4 }];
      return [{ address: '93.184.216.34', family: 4 }];
    };

    for (const redirectPath of ['/to-metadata', '/to-lan', '/to-wrong-port', '/to-loopback']) {
      const observed: SafeFetchRequestContext[] = [];
      await expect(
        safeFetch(`http://zhihu-bridge:8090${redirectPath}`, {
          dnsLookup,
          trustedOrigins,
          requestFactory: makeLocalTestRequestFactory(srv.port, observed),
        }),
        `expected redirect ${redirectPath} to be blocked`,
      ).rejects.toMatchObject({ name: 'SafeFetchError', code: 'blocked_ip' });
      // Must fail BEFORE dialing hop 2!
      expect(observed).toHaveLength(1);
    }
  });

  it('preserves Authorization/Cookie on same-origin redirects and strips them on cross-origin redirects', async () => {
    const srv = await startLocalHttpServer((req, res) => {
      if (req.url === '/same-origin-start') {
        res.writeHead(302, { location: '/same-origin-end' });
        res.end();
        return;
      }
      if (req.url === '/cross-to-public') {
        res.writeHead(302, { location: 'http://public.example.com/landing' });
        res.end();
        return;
      }
      if (req.url === '/cross-to-other-trusted') {
        res.writeHead(302, { location: 'http://other-bridge:8091/landing' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          authorization: req.headers.authorization ?? null,
          cookie: req.headers.cookie ?? null,
        }),
      );
    });
    servers.push(srv);

    const trustedOrigins = new Set(['http://zhihu-bridge:8090', 'http://other-bridge:8091']);
    const dnsLookup: SafeFetchDnsLookup = async (host) => {
      if (host === 'zhihu-bridge') return [{ address: '172.18.0.5', family: 4 }];
      if (host === 'other-bridge') return [{ address: '172.18.0.6', family: 4 }];
      return [{ address: '93.184.216.34', family: 4 }];
    };

    const sensitiveHeaders = {
      Authorization: 'Bearer super-secret-feed-token',
      Cookie: 'sid=secret-cookie',
      'X-Custom': 'kept-across-redirect',
    };

    // Same-origin redirect keeps Authorization and Cookie.
    const sameObserved: SafeFetchRequestContext[] = [];
    const sameRes = await safeFetch('http://zhihu-bridge:8090/same-origin-start', {
      headers: sensitiveHeaders,
      dnsLookup,
      trustedOrigins,
      requestFactory: makeLocalTestRequestFactory(srv.port, sameObserved),
    });
    expect(sameObserved).toHaveLength(2);
    expect(sameObserved[0]!.headers.authorization).toBe('Bearer super-secret-feed-token');
    expect(sameObserved[1]!.headers.authorization).toBe('Bearer super-secret-feed-token');
    expect(sameObserved[1]!.headers.cookie).toBe('sid=secret-cookie');
    expect(JSON.parse(sameRes.body.toString('utf8'))).toEqual({
      authorization: 'Bearer super-secret-feed-token',
      cookie: 'sid=secret-cookie',
    });

    // Cross-origin redirect to public host MUST strip Authorization and Cookie.
    const crossPublicObserved: SafeFetchRequestContext[] = [];
    const crossPublicRes = await safeFetch('http://zhihu-bridge:8090/cross-to-public', {
      headers: sensitiveHeaders,
      dnsLookup,
      trustedOrigins,
      requestFactory: makeLocalTestRequestFactory(srv.port, crossPublicObserved),
    });
    expect(crossPublicObserved).toHaveLength(2);
    expect(crossPublicObserved[0]!.headers.authorization).toBe('Bearer super-secret-feed-token');
    expect(crossPublicObserved[1]!.headers.authorization).toBeUndefined();
    expect(crossPublicObserved[1]!.headers.cookie).toBeUndefined();
    expect(crossPublicObserved[1]!.headers['x-custom']).toBe('kept-across-redirect');
    expect(JSON.parse(crossPublicRes.body.toString('utf8'))).toEqual({
      authorization: null,
      cookie: null,
    });

    // Cross-origin redirect even to ANOTHER trusted origin MUST STILL strip Authorization and Cookie!
    const crossTrustedObserved: SafeFetchRequestContext[] = [];
    const crossTrustedRes = await safeFetch('http://zhihu-bridge:8090/cross-to-other-trusted', {
      headers: sensitiveHeaders,
      dnsLookup,
      trustedOrigins,
      requestFactory: makeLocalTestRequestFactory(srv.port, crossTrustedObserved),
    });
    expect(crossTrustedObserved).toHaveLength(2);
    expect(crossTrustedObserved[1]!.headers.authorization).toBeUndefined();
    expect(crossTrustedObserved[1]!.headers.cookie).toBeUndefined();
    expect(JSON.parse(crossTrustedRes.body.toString('utf8'))).toEqual({
      authorization: null,
      cookie: null,
    });
  });
});
