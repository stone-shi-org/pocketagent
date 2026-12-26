import { describe, expect, it } from 'vitest';
import {
  describeLiveTextScanError,
  extractLiveTextScanText,
  mergeLiveTextIntoDraft,
} from './live-text-scanner.js';
import { buildPiPStatusPayload } from './live-activity.js';

describe('live-text-scanner helpers (PA-358)', () => {
  it('merges scanned text cleanly into empty, single-line, and multi-line drafts', () => {
    expect(mergeLiveTextIntoDraft('', '  Error: ENOENT  ')).toBe('Error: ENOENT');
    expect(mergeLiveTextIntoDraft('Check this error:', 'Error: ENOENT')).toBe(
      'Check this error: Error: ENOENT',
    );
    expect(
      mergeLiveTextIntoDraft('Stack trace:', 'TypeError: x is null\r\n  at app.ts:10'),
    ).toBe('Stack trace:\nTypeError: x is null\n  at app.ts:10');
    expect(mergeLiveTextIntoDraft('Existing text', '   ')).toBe('Existing text');
  });

  it('extracts text only from done results and describes failures silently on user cancel', () => {
    expect(
      extractLiveTextScanText({
        requestId: 'lt_1',
        status: 'done',
        mode: 'all',
        kind: 'text',
        text: '  https://example.com  ',
        itemCount: 1,
        createdAt: '2026-12-25T16:00:00.000Z',
      }),
    ).toBe('https://example.com');

    expect(
      extractLiveTextScanText({
        requestId: 'lt_2',
        status: 'cancelled',
        reason: 'user',
      }),
    ).toBeNull();

    expect(describeLiveTextScanError({ reason: 'denied' })).toMatch(/Camera access was denied/);
    expect(describeLiveTextScanError({ reason: 'failed' })).toMatch(/Could not finish/);
    expect(describeLiveTextScanError({ reason: 'user' })).toBeNull();
    expect(describeLiveTextScanError({ reason: 'locked' })).toBeNull();
    expect(describeLiveTextScanError({ reason: 'unavailable' })).toBeNull();
  });
});

describe('buildPiPStatusPayload (PA-358)', () => {
  it('derives privacy-minimal generic payloads prioritizing approvals > running > CI > idle', () => {
    expect(
      buildPiPStatusPayload({
        runningAgents: 0,
        pendingApprovals: 0,
        ciItems: [],
      }),
    ).toEqual({
      activeKind: 'idle',
      agentKind: 'coding',
      phase: 'idle',
      pendingApprovals: 0,
      runningAgents: 0,
    });

    expect(
      buildPiPStatusPayload({
        runningAgents: 1,
        pendingApprovals: 2,
        codingNeedYou: 0,
        pocketNeedYou: 2,
        ciItems: [],
        startedAtEpochSec: 1735150000,
      }),
    ).toEqual({
      activeKind: 'agent',
      agentKind: 'pocket',
      phase: 'waiting_approval',
      pendingApprovals: 2,
      runningAgents: 1,
      startedAtEpochSec: 1735150000,
    });

    expect(
      buildPiPStatusPayload({
        runningAgents: 0,
        pendingApprovals: 0,
        ciItems: [
          {
            id: 'w1',
            state: 'failed',
            chatKind: 'session',
            sessionId: 's1',
            chatId: null,
            pushedAt: 1000,
            startedAt: 1000,
            builds: [],
          },
        ],
      }),
    ).toEqual({
      activeKind: 'ci',
      agentKind: 'coding',
      phase: 'failed',
      pendingApprovals: 0,
      runningAgents: 0,
      ciPhase: 'failed',
    });
  });
});
