import { describe, expect, it, vi } from 'vitest';
import {
  emitVaultTagFilter,
  emitVaultTreeChanged,
  subscribeVaultTagFilter,
  subscribeVaultTreeChanged,
} from './vault-sidebar-bus.js';

describe('vault-sidebar-bus (PA-201)', () => {
  it('delivers tag filter and tree change notifications and cleans up on unsubscribe', () => {
    const tagFn = vi.fn();
    const treeFn = vi.fn();

    const unsubTag = subscribeVaultTagFilter(tagFn);
    const unsubTree = subscribeVaultTreeChanged(treeFn);

    emitVaultTagFilter({ hostId: 'h1', vaultId: 'v1', tag: 'design' });
    emitVaultTreeChanged({ hostId: 'h1', vaultId: 'v1' });

    expect(tagFn).toHaveBeenCalledWith({ hostId: 'h1', vaultId: 'v1', tag: 'design' });
    expect(treeFn).toHaveBeenCalledWith({ hostId: 'h1', vaultId: 'v1' });

    unsubTag();
    unsubTree();

    emitVaultTagFilter({ hostId: 'h1', vaultId: 'v1', tag: 'other' });
    emitVaultTreeChanged({ hostId: 'h1', vaultId: 'v1' });

    expect(tagFn).toHaveBeenCalledTimes(1);
    expect(treeFn).toHaveBeenCalledTimes(1);
  });
});
