import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  formatDeviceCodeInput,
  formatRemainingTime,
  formatUserAgentSummary,
  isCompleteDeviceCode,
} from '../agent/device-auth.js';
import { ApproveDevicePanel } from './ApproveDevicePanel.js';
import { AuthSessionsSection } from './AuthSessionsSection.js';
import { DeviceAuthSection } from './DeviceAuthSection.js';

describe('device-auth formatting helpers (PA-224)', () => {
  it('formats and validates 8-character device codes', () => {
    expect(formatDeviceCodeInput('k7m2p9qw')).toBe('K7M2-P9QW');
    expect(formatDeviceCodeInput('k7m2 - p9qw!!extra')).toBe('K7M2-P9QW');
    expect(formatDeviceCodeInput('ab12')).toBe('AB12');
    expect(isCompleteDeviceCode('K7M2-P9QW')).toBe(true);
    expect(isCompleteDeviceCode('k7m2p9qw')).toBe(true);
    expect(isCompleteDeviceCode('K7M2-P9Q')).toBe(false);
  });

  it('formats remaining TTL and browser User-Agent summaries', () => {
    expect(formatRemainingTime(100_000, 100_000)).toBe('Expired');
    expect(formatRemainingTime(165_000, 100_000)).toBe('1:05');
    expect(
      formatUserAgentSummary(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1',
      ),
    ).toBe('Safari on iPhone');
    expect(
      formatUserAgentSummary(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      ),
    ).toBe('Chrome on macOS');
    expect(
      formatUserAgentSummary('Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0'),
    ).toBe('Firefox on Linux');
    expect(formatUserAgentSummary(null)).toBe('Unknown browser');
  });
});

describe('ApproveDevicePanel & AuthSessionsSection rendering (PA-224)', () => {
  it('renders code entry step and review card with IP, User-Agent, and request time', () => {
    const entryHtml = renderToStaticMarkup(
      <ApproveDevicePanel onApiError={() => {}} scope="server" />,
    );
    expect(entryHtml).toContain('Device sign-in code');
    expect(entryHtml).toContain('Review device');
    expect(entryHtml).toContain('plain HTTP');

    const reviewHtml = renderToStaticMarkup(
      <ApproveDevicePanel
        onApiError={() => {}}
        scope="hub"
        pendingOverride={{
          userCode: 'K7M2-P9QW',
          userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1) Safari/604.1',
          ip: '100.64.0.42',
          createdAt: 1_700_000_000_000,
          expiresAt: Date.now() + 240_000,
        }}
      />,
    );
    expect(reviewHtml).toContain('K7M2-P9QW');
    expect(reviewHtml).toContain('100.64.0.42');
    expect(reviewHtml).toContain('Safari on iPhone');
    expect(reviewHtml).toContain('AppleWebKit'.slice(0, 0) + 'iPhone OS 18_1');
    expect(reviewHtml).toContain('Approve device');
    expect(reviewHtml).toContain('Deny');
    expect(reviewHtml).toContain('this Hub');
  });

  it('renders active login sessions with user agent, timestamps, This device badge, and Sign out buttons', () => {
    const html = renderToStaticMarkup(
      <AuthSessionsSection
        onApiError={() => {}}
        scope="server"
        sessionsOverride={[
          {
            id: 'aaaabbbbccccddddeeeeffff',
            idPrefix: 'aaaabbbbcccc',
            userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Chrome/131.0.0.0 Safari/537.36',
            createdAt: 1_700_000_000_000,
            lastSeenAt: 1_700_000_060_000,
            expiresAt: 1_702_592_000_000,
            current: true,
          },
          {
            id: '111122223333444455556666',
            idPrefix: '111122223333',
            userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1) Safari/604.1',
            createdAt: 1_700_000_010_000,
            lastSeenAt: 1_700_000_020_000,
            expiresAt: 1_702_592_010_000,
            current: false,
          },
        ]}
      />,
    );
    expect(html).toContain('Chrome on macOS');
    expect(html).toContain('This device');
    expect(html).toContain('Safari on iPhone');
    expect(html).toContain('aaaabbbbcccc…');
    expect(html).toContain('111122223333…');
    expect(html).toContain('Sign out');
  });

  it('renders DeviceAuthSection with zero-secret QR SVG and optional approval toggle (PA-357)', () => {
    const html = renderToStaticMarkup(
      <DeviceAuthSection
        onApiError={() => {}}
        scope="hub"
        originOverride="https://hub.example.com"
        defaultLabel="Home Hub"
      />,
    );
    expect(html).toContain('Pair iPhone or iPad via QR');
    expect(html).toContain('Zero secrets in QR');
    expect(html).toContain(
      'pocketagent://pair?url=https%3A%2F%2Fhub.example.com&amp;name=Home%20Hub',
    );
    expect(html).toContain('<svg');
    expect(html).toContain('Device sign-in code');
    expect(html).not.toContain('pocketagent_sid');
    expect(html).not.toContain('pocketagent_hub_sid');
    expect(html).not.toContain('deviceSecret');

    const collapsedHtml = renderToStaticMarkup(
      <DeviceAuthSection
        onApiError={() => {}}
        scope="server"
        originOverride="http://192.168.1.50:8787"
        defaultShowApprovalInput={false}
      />,
    );
    expect(collapsedHtml).toContain('Approve a device code');
    expect(collapsedHtml).not.toContain('Device sign-in code');
  });
});
