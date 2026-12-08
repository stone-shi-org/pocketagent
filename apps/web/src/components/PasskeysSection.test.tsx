import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { PasskeysSection } from './PasskeysSection.js';

describe('PasskeysSection rendering (PA-225)', () => {
  it('shows the "needs HTTPS" notice pointing to device approval and hides Add passkey over plain HTTP', () => {
    const html = renderToStaticMarkup(
      <PasskeysSection
        onApiError={() => {}}
        scope="server"
        passkeySupportOverride={{
          supported: false,
          reason: 'insecure_context',
          hostname: '192.168.1.50',
        }}
      />,
    );
    expect(html).toContain('Passkeys need HTTPS');
    expect(html).toContain('device approval');
    expect(html).not.toContain('Add passkey');
    expect(html).not.toContain('role="alert"');

    const linkedHtml = renderToStaticMarkup(
      <PasskeysSection
        onApiError={() => {}}
        scope="server"
        onJumpToDeviceApproval={() => {}}
        passkeySupportOverride={{
          supported: false,
          reason: 'insecure_context',
          hostname: '192.168.1.50',
        }}
      />,
    );
    expect(linkedHtml).toContain('inline-link-btn');
    expect(linkedHtml).toContain('Approve a device');
  });

  it('renders the Add passkey form and hostname-binding notice in a secure context', () => {
    const html = renderToStaticMarkup(
      <PasskeysSection
        onApiError={() => {}}
        scope="server"
        passkeySupportOverride={{ supported: true, hostname: 'agents.local.shifamily.com' }}
      />,
    );
    expect(html).toContain('Add passkey');
    expect(html).toContain('bound to the hostname');
  });

  it('clarifies Hub-origin scope when rendered behind a Hub', () => {
    const html = renderToStaticMarkup(
      <PasskeysSection
        onApiError={() => {}}
        scope="hub"
        passkeySupportOverride={{ supported: true, hostname: 'hub.local.shifamily.com' }}
      />,
    );
    expect(html).toContain('Hub origin');
    expect(html).toContain('hub.local.shifamily.com');
    expect(html).toContain('not used through the Hub');
    expect(html).toContain('Add passkey');
  });
});
