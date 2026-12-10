import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * What a Claude session's system prompt is. Without one the SDK runs its own
 * minimal prompt, and Claude then tells a person it "can't show images in this
 * chat" although the UI renders local image references inline (session
 * 7qozmxo4XJdQ). The SDK is mocked so the options handed to `query()` can be
 * inspected.
 */

const seenOptions: Record<string, unknown>[] = [];

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({ options }: { options: Record<string, unknown> }) => {
    seenOptions.push(options);
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'system', subtype: 'init', session_id: 'sess_sp' };
      },
      interrupt: async () => {},
      setPermissionMode: async () => {},
      supportedModels: async () => [],
      supportedCommands: async () => [],
      setModel: async () => {},
      applyFlagSettings: async () => {},
    };
  },
}));

const { StructuredSession, CLAUDE_SESSION_UI_HINT } = await import('../src/sessions/structured-session.js');

afterEach(() => {
  seenOptions.length = 0;
});

describe('StructuredSession system prompt', () => {
  it("uses Claude Code's own prompt and tells it how images render here", async () => {
    const session = new StructuredSession({
      id: 's1',
      title: 'T',
      agent: 'claude',
      agentDisplayName: 'Claude Code',
      cwd: '/tmp',
      env: { HOME: '/tmp' },
      workspaceLabel: 'tmp',
      eventBufferBytes: 64 * 1024,
      createdAt: Date.now(),
    });
    await session.start();
    expect(seenOptions.at(-1)!.systemPrompt).toEqual({
      type: 'preset',
      preset: 'claude_code',
      append: CLAUDE_SESSION_UI_HINT,
    });
    // The route that serves the image only reads inside the session's cwd.
    expect(CLAUDE_SESSION_UI_HINT).toMatch(/working directory/);
    expect(CLAUDE_SESSION_UI_HINT).toContain('![caption](');
    session.terminate();
  });
});
