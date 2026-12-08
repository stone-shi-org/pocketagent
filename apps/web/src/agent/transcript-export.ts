import type { TranscriptItem } from './transcript.js';

export interface TranscriptExportInput {
  readonly title: string;
  readonly agentDisplayName: string;
  readonly workspaceLabel?: string | null;
  readonly sessionId?: string | null;
  readonly agentSessionId?: string | null;
  readonly history?: readonly TranscriptItem[];
  readonly items: readonly TranscriptItem[];
}

function formatTranscriptItem(item: TranscriptItem): string | null {
  switch (item.type) {
    case 'text':
      return item.role === 'user'
        ? `## User\n\n${item.text}`
        : `## Assistant\n\n${item.text}`;
    case 'thinking':
      return item.text.trim()
        ? `<details>\n<summary>Thinking</summary>\n\n${item.text}\n\n</details>`
        : null;
    case 'tool': {
      const status = item.denied
        ? 'denied'
        : item.awaitingApproval
          ? 'awaiting approval'
          : item.result === null
            ? 'running'
            : item.isError
              ? 'error'
              : 'ok';
      const lines = [`### Tool: \`${item.name}\` — ${item.summary} (${status})`];
      if (item.result !== null && item.result.trim().length > 0) {
        const preview =
          item.result.length > 4000 ? `${item.result.slice(0, 4000)}\n…(truncated)` : item.result;
        lines.push('', '```text', preview, '```');
      }
      return lines.join('\n');
    }
    case 'command_output':
      return `### Command Output\n\n${item.text}`;
    case 'notice':
      return `> **${item.level.toUpperCase()}**: ${item.text}`;
    case 'compaction':
      return `> **Context compacted** (${item.tokensBefore} → ${item.tokensAfter} tokens): ${item.summary}`;
    case 'turn':
    case 'page_delta':
      return null;
  }
}

/**
 * Format a PocketAgent structured session transcript (history + live items)
 * into a standalone Markdown document for `/export` (PA-233).
 */
export function formatTranscriptMarkdown(input: TranscriptExportInput): string {
  const header: string[] = [
    `# ${input.title || 'Session Transcript'}`,
    '',
    `- **Agent:** ${input.agentDisplayName}`,
    ...(input.workspaceLabel ? [`- **Workspace:** ${input.workspaceLabel}`] : []),
    ...(input.sessionId ? [`- **Session ID:** \`${input.sessionId}\``] : []),
    ...(input.agentSessionId ? [`- **Conversation ID:** \`${input.agentSessionId}\``] : []),
    `- **Exported:** ${new Date().toISOString()}`,
  ];

  const allItems = [...(input.history ?? []), ...input.items];
  const sections: string[] = [];
  for (const item of allItems) {
    const formatted = formatTranscriptItem(item);
    if (formatted) sections.push(formatted);
  }

  if (sections.length === 0) {
    return `${header.join('\n')}\n\n*(No conversation messages yet.)*\n`;
  }
  return `${header.join('\n')}\n\n---\n\n${sections.join('\n\n')}\n`;
}

/**
 * Build a safe download filename from an optional `/export [filename]` arg or
 * the session title. Strips directory separators and control characters.
 */
export function buildExportFilename(rawArg: string, title: string, now = new Date()): string {
  const cleanedArg = rawArg
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .split(/[\\/]/)
    .pop()
    ?.replace(/[\x00-\x1f\x7f<>:"|?*]+/g, '')
    .trim();

  if (cleanedArg && cleanedArg !== '.' && cleanedArg !== '..') {
    return cleanedArg.includes('.') ? cleanedArg : `${cleanedArg}.md`;
  }

  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const date = now.toISOString().slice(0, 10);
  return `${slug || 'transcript'}-${date}.md`;
}

/** Trigger a client-side file download for exported Markdown content. */
export function downloadMarkdownFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  // Defer revocation briefly so Safari/Firefox finish initiating the download.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
