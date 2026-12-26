import { describe, expect, it } from 'vitest';
import { buildQrSvgPath, encodeQrCode } from './qr-code.js';
import {
  buildQrPairingUri,
  containsQrSecretPattern,
  defaultPairingLabelForOrigin,
  normalizePairingOrigin,
  parseQrPairingUri,
  sanitizePairingLabel,
} from './qr-pairing.js';

describe('zero-secret QR pairing payload builder (PA-357)', () => {
  it('encodes strictly origin + optional label with zero tokens, cookies, or credentials', () => {
    const httpsUri = buildQrPairingUri({
      origin: 'https://hub.example.com:443/settings?token=should-strip#frag',
      name: 'Home Hub',
    });
    expect(httpsUri).toBe('pocketagent://pair?url=https%3A%2F%2Fhub.example.com&name=Home%20Hub');
    expect(httpsUri).not.toContain('token');
    expect(httpsUri).not.toContain('settings');
    expect(httpsUri).not.toContain('frag');
    expect(httpsUri).not.toContain('pocketagent_sid');
    expect(httpsUri).not.toContain('pocketagent_hub_sid');

    expect(parseQrPairingUri(httpsUri!)).toEqual({
      origin: 'https://hub.example.com',
      name: 'Home Hub',
    });

    const lanHttpUri = buildQrPairingUri({
      origin: 'http://192.168.1.50:8787/',
      name: '',
    });
    expect(lanHttpUri).toBe('pocketagent://pair?url=http%3A%2F%2F192.168.1.50%3A8787');
    expect(parseQrPairingUri(lanHttpUri!)).toEqual({
      origin: 'http://192.168.1.50:8787',
      name: null,
    });
  });

  it('rejects non-http(s) origins and embedded credentials', () => {
    expect(normalizePairingOrigin('javascript:alert(1)')).toBeNull();
    expect(normalizePairingOrigin('file:///etc/passwd')).toBeNull();
    expect(normalizePairingOrigin('ftp://files.example.com')).toBeNull();
    expect(normalizePairingOrigin('https://user:pass@hub.example.com')).toBeNull();
    expect(buildQrPairingUri({ origin: 'https://admin:secret@hub.example.com' })).toBeNull();
    expect(buildQrPairingUri({ origin: 'javascript:alert(1)' })).toBeNull();
  });

  it('drops secret-like labels so tokens and cookies never appear in any QR URI', () => {
    const secretLabels = [
      'pah_1234567890abcdef',
      'pam_1234567890abcdef',
      'phm_1234567890abcdef',
      'Bearer abcdefgh12345678',
      'pocketagent_sid=secret_cookie_value',
      'pocketagent_hub_sid=hub_cookie_value',
      'sk-1234567890abcdefghijkl',
      '-----BEGIN PRIVATE KEY-----',
    ];

    for (const badLabel of secretLabels) {
      expect(containsQrSecretPattern(badLabel)).toBe(true);
      expect(sanitizePairingLabel(badLabel)).toBeNull();
      const uri = buildQrPairingUri({
        origin: 'https://hub.example.com',
        name: badLabel,
      });
      expect(uri).toBe('pocketagent://pair?url=https%3A%2F%2Fhub.example.com');
      expect(uri).not.toContain('name=');
      expect(uri).not.toContain(badLabel);
    }
  });

  it('rejects URIs containing forbidden secret/token/cookie query parameters', () => {
    const forbidden = [
      'pocketagent://pair?url=https%3A%2F%2Fhub.example.com&token=abc',
      'pocketagent://pair?url=https%3A%2F%2Fhub.example.com&secret=abc',
      'pocketagent://pair?url=https%3A%2F%2Fhub.example.com&cookie=pocketagent_sid%3D123',
      'pocketagent://pair?url=https%3A%2F%2Fhub.example.com&sid=abc',
      'pocketagent://pair?url=https%3A%2F%2Fhub.example.com&deviceSecret=abc',
      'pocketagent://pair?url=https%3A%2F%2Fhub.example.com&pocketagent_sid=abc',
      'pocketagent://pair?url=https%3A%2F%2Fhub.example.com&extra=1',
      'pocketagent://pair?url=https%3A%2F%2Fhub.example.com%2Fapi%2Flogin',
      'pocketagent://pair?url=https%3A%2F%2Fhub.example.com#frag',
    ];
    for (const uri of forbidden) {
      expect(parseQrPairingUri(uri)).toBeNull();
    }
  });

  it('suggests readable default labels without leaking tokens', () => {
    expect(defaultPairingLabelForOrigin('https://hub.example.com', 'hub')).toBe(
      'hub.example.com Hub',
    );
    expect(defaultPairingLabelForOrigin('http://192.168.1.50:8787', 'server')).toBe('192.168.1.50');
  });
});

describe('pure TypeScript ISO/IEC 18004 QR code encoder (PA-357)', () => {
  it('encodes pairing URIs into valid QR matrices with finder, timing, dark module, and SVG quiet zone', () => {
    const uri = buildQrPairingUri({
      origin: 'https://hub.example.com',
      name: 'Home Hub',
    })!;
    const matrix = encodeQrCode(uri);

    expect(matrix.version).toBeGreaterThanOrEqual(1);
    expect(matrix.version).toBeLessThanOrEqual(10);
    expect(matrix.size).toBe(matrix.version * 4 + 17);
    expect(matrix.modules).toHaveLength(matrix.size);

    // Top-left 7x7 finder border & 3x3 center are dark, ring is light.
    for (let i = 0; i < 7; i++) {
      expect(matrix.modules[0]![i]).toBe(true);
      expect(matrix.modules[6]![i]).toBe(true);
      expect(matrix.modules[i]![0]).toBe(true);
      expect(matrix.modules[i]![6]).toBe(true);
    }
    expect(matrix.modules[3]![3]).toBe(true);
    expect(matrix.modules[1]![1]).toBe(false);
    // White separator around top-left finder.
    for (let i = 0; i < 8; i++) {
      expect(matrix.modules[7]![i]).toBe(false);
      expect(matrix.modules[i]![7]).toBe(false);
    }
    // Fixed dark module at (size - 8, 8).
    expect(matrix.modules[matrix.size - 8]![8]).toBe(true);
    // Timing pattern alternates starting dark at index 8.
    for (let i = 8; i < matrix.size - 8; i++) {
      expect(matrix.modules[6]![i]).toBe(i % 2 === 0);
      expect(matrix.modules[i]![6]).toBe(i % 2 === 0);
    }

    const svg = buildQrSvgPath(matrix, 4);
    expect(svg.viewBoxSize).toBe(matrix.size + 8);
    expect(svg.pathData.startsWith('M')).toBe(true);
    expect(svg.pathData.length).toBeGreaterThan(100);
  });

  it('scales cleanly up to long Tailscale/FQDN pairing URIs (Versions 7+)', () => {
    const longUri = buildQrPairingUri({
      origin: 'https://pocketagent-production-hub-01.tail12345.ts.net:8443',
      name: 'Production Engineering Hub Cluster Primary',
    })!;
    const matrix = encodeQrCode(longUri);
    expect(matrix.version).toBeGreaterThanOrEqual(6);
    expect(matrix.size).toBe(matrix.version * 4 + 17);
  });
});
