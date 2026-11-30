import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { agyOwesReaction } from '../src/sessions/agy-wake-state.js';

const CONV = '9dbb2111-7958-49b9-a096-7b6d460c5cd4';

function brain(): { brainDir: string; msgDir: string; logFile: string } {
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-brain-'));
  const root = path.join(brainDir, CONV, '.system_generated');
  const msgDir = path.join(root, 'messages');
  const logFile = path.join(root, 'logs', 'transcript.jsonl');
  fs.mkdirSync(msgDir, { recursive: true });
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  return { brainDir, msgDir, logFile };
}

const records = (...recs: object[]): string => recs.map((r) => JSON.stringify(r)).join('\n') + '\n';

describe('agyOwesReaction', () => {
  it('is false when agy keeps no state at all (fails open)', () => {
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-brain-'));
    expect(agyOwesReaction({ brainDir, conversationId: CONV, sinceMs: 0, checkTranscript: true })).toBe(false);
  });

  it('refuses a conversation id that could walk out of the brain directory', () => {
    const { brainDir } = brain();
    expect(agyOwesReaction({ brainDir, conversationId: '../../etc', sinceMs: 0, checkTranscript: true })).toBe(false);
  });

  it('sees an unread wake for this conversation, and ignores read, foreign and pre-spawn ones', () => {
    const { brainDir, msgDir } = brain();
    const opts = { brainDir, conversationId: CONV, sinceMs: 0, checkTranscript: false };
    fs.writeFileSync(path.join(msgDir, 'a.json'), JSON.stringify({ id: 'a', recipient: CONV }));
    expect(agyOwesReaction(opts)).toBe(true);

    fs.writeFileSync(path.join(msgDir, 'read.json'), JSON.stringify({ a: true }));
    expect(agyOwesReaction(opts)).toBe(false);

    fs.writeFileSync(path.join(msgDir, 'b.json'), JSON.stringify({ id: 'b', recipient: `${CONV}/subagent-1` }));
    expect(agyOwesReaction(opts)).toBe(false);

    fs.writeFileSync(path.join(msgDir, 'c.json'), JSON.stringify({ id: 'c', recipient: CONV }));
    expect(agyOwesReaction({ ...opts, sinceMs: Date.now() + 60_000 })).toBe(false);
    expect(agyOwesReaction(opts)).toBe(true);
  });

  it('reads the last transcript record: continues after input, a system message, a tool step or a tool-calling response', () => {
    const { brainDir, logFile } = brain();
    const owes = (): boolean =>
      agyOwesReaction({ brainDir, conversationId: CONV, sinceMs: 0, checkTranscript: true });
    const final = { type: 'PLANNER_RESPONSE', status: 'DONE' };

    for (const last of [
      { type: 'USER_INPUT' },
      { type: 'SYSTEM_MESSAGE' },
      { type: 'GENERIC', status: 'RUNNING' },
      { type: 'GENERIC', status: 'DONE' },
      { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'write_file' }] },
    ]) {
      fs.writeFileSync(logFile, records(final, last));
      expect(owes(), JSON.stringify(last)).toBe(true);
    }

    fs.writeFileSync(logFile, records({ type: 'SYSTEM_MESSAGE' }, final));
    expect(owes()).toBe(false);
    // A record type this code does not know is not evidence of more work.
    fs.writeFileSync(logFile, records({ type: 'SYSTEM_MESSAGE' }, { type: 'CHECKPOINT' }));
    expect(owes()).toBe(false);
  });

  it('skips a half-written final line and judges the last complete record', () => {
    const { brainDir, logFile } = brain();
    fs.writeFileSync(logFile, records({ type: 'SYSTEM_MESSAGE' }) + '{"type":"PLANNER_RESP');
    expect(agyOwesReaction({ brainDir, conversationId: CONV, sinceMs: 0, checkTranscript: true })).toBe(true);
  });
});
