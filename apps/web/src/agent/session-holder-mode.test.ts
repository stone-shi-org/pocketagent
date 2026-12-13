import { describe, expect, it } from 'vitest';
import { describeSessionHolderMode } from './session-holder-mode.js';

describe('describeSessionHolderMode (PA-290)', () => {
  it('returns null for terminal sessions', () => {
    expect(
      describeSessionHolderMode({
        transport: 'terminal',
        holderMode: 'direct',
        holderProcessId: null,
        holderDirectReason: 'terminal_transport',
      }),
    ).toBeNull();
  });

  it('shows Held when holderMode is held or holderProcessId is set', () => {
    const byMode = describeSessionHolderMode({
      transport: 'structured',
      holderMode: 'held',
      holderProcessId: 'hp-123',
      holderDirectReason: null,
    });
    expect(byMode?.mode).toBe('held');
    expect(byMode?.label).toBe('Held');
    expect(byMode?.tooltip).toMatch(/keeps running across PocketAgent restarts/i);

    const byLegacyId = describeSessionHolderMode({
      transport: 'structured',
      holderProcessId: 'hp-legacy',
    });
    expect(byLegacyId?.mode).toBe('held');
  });

  it('shows Direct with an honest reason tooltip for each direct reason', () => {
    const cases = [
      { reason: 'setting_disabled' as const, match: /Keep agents running across restarts/i },
      { reason: 'engine_unsupported' as const, match: /does not support the session holder yet/i },
      { reason: 'holder_not_configured' as const, match: /no session holder is configured/i },
      { reason: 'holder_unreachable' as const, match: /unreachable/i },
      { reason: 'holder_incompatible' as const, match: /incompatible/i },
      { reason: 'reattach_failed' as const, match: /could not reattach/i },
    ];
    for (const c of cases) {
      const res = describeSessionHolderMode({
        transport: 'structured',
        holderMode: 'direct',
        holderProcessId: null,
        holderDirectReason: c.reason,
      });
      expect(res?.mode).toBe('direct');
      expect(res?.label).toBe('Direct');
      expect(res?.tooltip).toMatch(c.match);
    }
  });
});
