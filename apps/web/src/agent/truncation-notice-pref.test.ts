import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  dismissTruncationNotice,
  truncationNoticeKey,
  wasTruncationNoticeDismissed,
} from './truncation-notice-pref.js';

function fakeStorage(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => void store.set(key, value),
    removeItem: (key) => void store.delete(key),
    clear: () => store.clear(),
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

describe('truncation notice dismissal preference', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports not dismissed until explicitly dismissed', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    const key = truncationNoticeKey('local', 's1');
    expect(wasTruncationNoticeDismissed(key, 10)).toBe(false);
  });

  it('suppresses repeated notices at the same or lower fromSeq and re-shows when eviction advances', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    const key = truncationNoticeKey('local', 's1');

    dismissTruncationNotice(key, 42, 1000);
    expect(wasTruncationNoticeDismissed(key, 42)).toBe(true);
    expect(wasTruncationNoticeDismissed(key, 10)).toBe(true);
    expect(wasTruncationNoticeDismissed(key, 43)).toBe(false);

    dismissTruncationNotice(key, 100, 2000);
    expect(wasTruncationNoticeDismissed(key, 100)).toBe(true);
    // A lower watermark write never regresses an already-higher dismissal.
    dismissTruncationNotice(key, 50, 3000);
    expect(wasTruncationNoticeDismissed(key, 100)).toBe(true);
  });

  it('isolates dismissals across hosts and sessions', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    dismissTruncationNotice(truncationNoticeKey('host-a', 's1'), 20);

    expect(wasTruncationNoticeDismissed(truncationNoticeKey('host-a', 's1'), 20)).toBe(true);
    expect(wasTruncationNoticeDismissed(truncationNoticeKey('host-b', 's1'), 20)).toBe(false);
    expect(wasTruncationNoticeDismissed(truncationNoticeKey('host-a', 's2'), 20)).toBe(false);
  });

  it('prunes oldest entries beyond the cap', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    for (let i = 0; i < 120; i++) {
      dismissTruncationNotice(truncationNoticeKey('local', `s${i}`), 1, i);
    }

    expect(wasTruncationNoticeDismissed(truncationNoticeKey('local', 's119'), 1)).toBe(true);
    expect(wasTruncationNoticeDismissed(truncationNoticeKey('local', 's0'), 1)).toBe(false);
  });

  it('handles unavailable or malformed localStorage gracefully', () => {
    vi.stubGlobal('localStorage', undefined);
    const key = truncationNoticeKey('local', 's1');
    expect(() => dismissTruncationNotice(key, 5)).not.toThrow();
    expect(wasTruncationNoticeDismissed(key, 5)).toBe(false);

    const storage = fakeStorage();
    storage.setItem('pocketagent:dismissed-truncation-notices', '{not-json');
    vi.stubGlobal('localStorage', storage);
    expect(wasTruncationNoticeDismissed(key, 5)).toBe(false);
  });
});
