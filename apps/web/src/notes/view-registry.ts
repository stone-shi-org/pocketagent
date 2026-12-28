import { type ComponentType, type LazyExoticComponent } from 'react';
import { lazyWithRetry } from '../lazy-with-retry.js';
import type {
  DocFileEntry,
  FormatReleaseEntry,
  NotebookPagePromptContext,
  NoteVaultInfo,
  VaultConfigResponse,
  VaultWorktreeInfo,
} from '@pocketagent/protocol';
import type { IconName } from '../components/Icon.js';
import type { FrontmatterProperty, ParsedFrontmatter } from './frontmatter.js';

/**
 * PA-203 (Notes v2 Foundation): Client view registry.
 *
 * Features in stories 4–9 register themselves here by file extension,
 * frontmatter key, or fenced-block language rather than adding special-case
 * branches to `NotesVaultPage`. Each registered view is lazily loaded and
 * rendered inside `NoteViewErrorBoundary` (+ `FormatCompatibilityGate` when
 * the view declares a PocketAgent format version stamp).
 */

export interface NoteViewComponentProps {
  vaultId: string;
  path: string;
  content: string;
  version: string;
  frontmatter: ParsedFrontmatter;
  entries: readonly DocFileEntry[];
  vaultConfig: VaultConfigResponse | null;
  vault?: NoteVaultInfo | null;
  onChangeContent?: (nextContent: string) => void;
  /**
   * PA-206: Called when a structured view commits an explicit `baseVersion`
   * save directly via `api.saveNote`, syncing the parent page's saved snapshot
   * without triggering a redundant debounced write.
   */
  onNoteSaved?: (saved: { content: string; version: string }) => void;
  /** PA-206: Reloads the active note from disk (e.g. after conflict or quick task capture). */
  onReloadNote?: () => Promise<void>;
  onNavigateNote?: (targetPath: string, heading?: string, opts?: { newTab?: boolean }) => void;
  onShowMarkdown?: () => void;
  onShowSource?: () => void;
  /** PA-297 / PA-298: Optional initial page, date, or highlighted ink group deep link (`?page=3&highlight=g_...`). */
  initialPage?: number;
  initialDate?: string;
  initialHighlightGroupId?: string;
  /** Monotonic sequence bumped on repeated search-hit jumps to the same notebook/group. */
  notebookJumpSeq?: number;
  /** PA-297: Reports active ink page metadata/date/view to the Vault AI composer chip. */
  onNotebookPageContextChange?: (ctx: NotebookPagePromptContext | null) => void;
  /** PA-297: Opens Vault Ask AI panel with a cropped lasso image staged cleanly. */
  onAskAiWithImage?: (file: File, promptHint: string) => void;
  /** PA-355: Opens Fast AI Translate popover with extracted text from a PDF/ink region. */
  onTranslateText?: (text: string, opts?: { title?: string; heading?: string }) => void;
  /**
   * PA-302: Optional portal mount target inside `.notes-status-bar-left` when
   * the registered view declares `ownsStatusBarLeft: true` (replaces breadcrumbs).
   */
  statusBarLeftSlot?: HTMLElement | null;
  /**
   * PA-303: Optional external Pages panel open control used by dedicated Ink
   * Breakout mode so Row 1's `dock-left` button drives the Ink Notebook Pages
   * panel without duplicating the toggle inside the ink toolbar.
   */
  pagesPanelOpen?: boolean;
  onPagesPanelOpenChange?: (open: boolean) => void;
  hideToolbarPagesToggle?: boolean;
}

export interface BlockViewComponentProps {
  vaultId: string;
  path: string;
  language: string;
  /** Content inside the fenced code block (excluding the opening and closing fence lines). */
  source: string;
  /** Complete fenced block including opening and closing fence lines, for fallback rendering. */
  rawFence: string;
  /** 1-based line number of the opening fence within the note body. */
  startLine: number;
  vaultConfig: VaultConfigResponse | null;
  /** Vault file entries for wikilink and relative link resolution inside custom block views. */
  entries?: readonly DocFileEntry[];
  onNavigateNote?: (targetPath: string, heading?: string, opts?: { newTab?: boolean }) => void;
}

/**
 * PA-207 (Notes v2 5): Props passed to virtual vault views registered under a
 * virtual route segment such as `#/notes/<vaultId>/calendar`.
 */
export interface VirtualViewComponentProps {
  vaultId: string;
  vault: NoteVaultInfo | null;
  entries: readonly DocFileEntry[];
  vaultConfig: VaultConfigResponse | null;
  /** Monotonically incremented when vault files or config change over SSE. */
  refreshNonce: number;
  onVaultConfigUpdated?: (next: VaultConfigResponse) => void;
  /** Called when a virtual view (such as Vault Settings) updates vault metadata, sync, or index settings. */
  onVaultUpdated?: (next: NoteVaultInfo) => void;
  /** Optional callback to open the Git sync conflict resolution dialog from Vault Settings. */
  onOpenConflictDialog?: () => void;
  /** PA-332: Optional active vault worktrees snapshot (e.g. for Knowledge Hub Health lint). */
  worktrees?: readonly VaultWorktreeInfo[];
  /** PA-332: Opens Vault AI Chat with a pre-filled or auto-sent prompt. */
  onTriggerChatPrompt?: (
    prompt: string,
    opts?: { mode?: 'send' | 'prefill'; kind?: 'pocket' | 'coding'; cwd?: string },
  ) => void;
  /** PA-332: Creates/reuses a `.worktrees/wiki-lint-<date>` worktree and opens an AI lint session. */
  onStartWorktreeLint?: (opts?: { branchName?: string; prompt?: string }) => Promise<void> | void;
  /** PA-332: Opens `VaultWorktreeMergeDialog` for a given worktree branch. */
  onOpenWorktreeMerge?: (branch: string) => void;
  onNavigateNote: (targetPath: string, heading?: string, opts?: { newTab?: boolean }) => void;
  onRefreshTree?: () => Promise<void>;
  onApiError: (error: unknown) => void;
}

export interface VirtualViewRegistration {
  id: string;
  label: string;
  /** Optional icon rendered in the virtual tab and page header (defaults to `'calendar'`). */
  icon?: IconName;
  /** Virtual segment after `#/notes/<vaultId>/` (e.g. `'calendar'`, `'settings'`). */
  virtualPath: string;
  loader: () => Promise<{ default: ComponentType<VirtualViewComponentProps> }>;
  component?: ComponentType<VirtualViewComponentProps>;
}

export interface NoteFormatVersionSpec {
  formatId: string;
  /** Frontmatter key prefix (e.g. `'pa-dashboard'` reads `pa-dashboard` and `pa-dashboard-min`). */
  frontmatterKey: string;
  supportedVersion: string;
  releases?: readonly FormatReleaseEntry[];
}

export interface BlockFormatVersionSpec {
  formatId: string;
  supportedVersion: string;
  releases?: readonly FormatReleaseEntry[];
}

export type NoteViewMatch =
  | {
      kind: 'extension';
      /** Dot-prefixed lowercase suffixes (e.g. `['.canvas']`, `['.excalidraw.md', '.excalidraw']`). */
      extensions: readonly string[];
    }
  | {
      kind: 'frontmatter';
      /** Frontmatter key to match (case-insensitive). */
      key: string;
      /** Optional value predicate; if omitted, presence of the key is sufficient. */
      matchValue?: (prop: FrontmatterProperty, allProps: readonly FrontmatterProperty[]) => boolean;
    };

export interface NoteViewRegistration {
  id: string;
  label: string;
  match: NoteViewMatch;
  /** Higher priority wins when multiple views match; defaults to frontmatter=20, extension=10. */
  priority?: number;
  /**
   * When true, omit the generic View/Markdown/Source header bar and outer reader
   * padding so the view fills 100% of the note area edge-to-edge (e.g. Ink Notebook).
   */
  fullBleed?: boolean;
  /**
   * PA-302: When true, the view replaces the default note breadcrumb trail in
   * `.notes-status-bar-left` by portaling its own compact controls into `statusBarLeftSlot`.
   */
  ownsStatusBarLeft?: boolean;
  /** Optional PocketAgent two-version format stamp config (omitted for borrowed plugin formats). */
  formatVersion?: NoteFormatVersionSpec;
  /** Lazy component loader (`() => import('./MyView.js')`). */
  loader: () => Promise<{ default: ComponentType<NoteViewComponentProps> }>;
  /** Optional direct synchronous component (useful in tests or lightweight built-ins). */
  component?: ComponentType<NoteViewComponentProps>;
}

export interface BlockViewRegistration {
  id: string;
  label: string;
  match: {
    kind: 'fenced-block';
    /** Fenced info-string language identifiers matched case-insensitively (e.g. `['tasks']`, `['pa-widget']`). */
    languages: readonly string[];
  };
  /** Optional PocketAgent two-version format stamp config (omitted for borrowed plugin formats). */
  formatVersion?: BlockFormatVersionSpec;
  loader: () => Promise<{ default: ComponentType<BlockViewComponentProps> }>;
  /** Optional direct synchronous component (useful in tests or lightweight built-ins). */
  component?: ComponentType<BlockViewComponentProps>;
}

export type MarkdownBodySegment =
  | { kind: 'markdown'; source: string; startLine: number }
  | {
      kind: 'block';
      language: string;
      source: string;
      rawFence: string;
      startLine: number;
      registration: BlockViewRegistration;
    };

function normalizeExt(ext: string): string {
  const lower = ext.trim().toLowerCase();
  return lower.startsWith('.') ? lower : `.${lower}`;
}

export class NoteViewRegistry {
  private readonly noteViews = new Map<string, NoteViewRegistration>();
  private readonly blockViews = new Map<string, BlockViewRegistration>();
  private readonly virtualViews = new Map<string, VirtualViewRegistration>();
  private readonly lazyNoteCache = new WeakMap<
    NoteViewRegistration,
    LazyExoticComponent<ComponentType<NoteViewComponentProps>>
  >();
  private readonly lazyBlockCache = new WeakMap<
    BlockViewRegistration,
    LazyExoticComponent<ComponentType<BlockViewComponentProps>>
  >();
  private readonly lazyVirtualCache = new WeakMap<
    VirtualViewRegistration,
    LazyExoticComponent<ComponentType<VirtualViewComponentProps>>
  >();

  registerNoteView(registration: NoteViewRegistration): () => void {
    this.noteViews.set(registration.id, registration);
    return () => {
      if (this.noteViews.get(registration.id) === registration) {
        this.noteViews.delete(registration.id);
      }
    };
  }

  registerBlockView(registration: BlockViewRegistration): () => void {
    this.blockViews.set(registration.id, registration);
    return () => {
      if (this.blockViews.get(registration.id) === registration) {
        this.blockViews.delete(registration.id);
      }
    };
  }

  registerVirtualView(registration: VirtualViewRegistration): () => void {
    this.virtualViews.set(registration.id, registration);
    return () => {
      if (this.virtualViews.get(registration.id) === registration) {
        this.virtualViews.delete(registration.id);
      }
    };
  }

  listNoteViews(): NoteViewRegistration[] {
    return [...this.noteViews.values()];
  }

  listBlockViews(): BlockViewRegistration[] {
    return [...this.blockViews.values()];
  }

  listVirtualViews(): VirtualViewRegistration[] {
    return [...this.virtualViews.values()];
  }

  /** Resolves a registered virtual vault view matching `notePath` (e.g. `'calendar'`). */
  matchVirtualView(notePath: string | undefined | null): VirtualViewRegistration | null {
    const norm = (notePath ?? '').trim().replace(/^\/+|\/+$/g, '').toLowerCase();
    if (!norm) return null;
    for (const reg of this.virtualViews.values()) {
      if (reg.virtualPath.trim().toLowerCase() === norm) {
        return reg;
      }
    }
    return null;
  }

  getVirtualComponent(
    reg: VirtualViewRegistration,
  ):
    | ComponentType<VirtualViewComponentProps>
    | LazyExoticComponent<ComponentType<VirtualViewComponentProps>> {
    if (reg.component) return reg.component;
    let cached = this.lazyVirtualCache.get(reg);
    if (!cached) {
      cached = lazyWithRetry(reg.loader, `note-virtual:${reg.id}`);
      this.lazyVirtualCache.set(reg, cached);
    }
    return cached;
  }

  /** True when any registered extension view claims `filePath` (e.g. `.canvas`, `.excalidraw`). */
  hasExtensionMatch(filePath: string): boolean {
    const lowerPath = filePath.trim().toLowerCase();
    for (const reg of this.noteViews.values()) {
      if (reg.match.kind !== 'extension') continue;
      for (const ext of reg.match.extensions) {
        if (lowerPath.endsWith(normalizeExt(ext))) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Resolves the highest-priority registered note view matching `filePath` and
   * `frontmatter`. Longer extension suffixes (e.g. `.excalidraw.md`) win over
   * shorter suffixes at equal priority.
   */
  matchNoteView(filePath: string, frontmatter: ParsedFrontmatter): NoteViewRegistration | null {
    const lowerPath = filePath.trim().toLowerCase();
    let best: { reg: NoteViewRegistration; priority: number; specificity: number } | null = null;

    for (const reg of this.noteViews.values()) {
      let matched = false;
      let specificity = 0;
      const defaultPriority = reg.match.kind === 'frontmatter' ? 20 : 10;
      const priority = reg.priority ?? defaultPriority;

      if (reg.match.kind === 'extension') {
        for (const ext of reg.match.extensions) {
          const norm = normalizeExt(ext);
          if (lowerPath.endsWith(norm)) {
            matched = true;
            specificity = Math.max(specificity, norm.length);
          }
        }
      } else {
        const targetKey = reg.match.key.trim().toLowerCase();
        const prop = frontmatter.properties.find((p) => p.key.trim().toLowerCase() === targetKey);
        if (prop && (!reg.match.matchValue || reg.match.matchValue(prop, frontmatter.properties))) {
          matched = true;
          specificity = targetKey.length;
        }
      }

      if (!matched) continue;
      if (
        !best ||
        priority > best.priority ||
        (priority === best.priority && specificity > best.specificity)
      ) {
        best = { reg, priority, specificity };
      }
    }

    return best?.reg ?? null;
  }

  /** Resolves a registered fenced-block view matching `language` (case-insensitive). */
  matchBlockView(language: string): BlockViewRegistration | null {
    const norm = language.trim().toLowerCase();
    if (!norm) return null;
    for (const reg of this.blockViews.values()) {
      if (reg.match.languages.some((l) => l.trim().toLowerCase() === norm)) {
        return reg;
      }
    }
    return null;
  }

  getNoteComponent(
    reg: NoteViewRegistration,
  ): ComponentType<NoteViewComponentProps> | LazyExoticComponent<ComponentType<NoteViewComponentProps>> {
    if (reg.component) return reg.component;
    let cached = this.lazyNoteCache.get(reg);
    if (!cached) {
      cached = lazyWithRetry(reg.loader, `note-view:${reg.id}`);
      this.lazyNoteCache.set(reg, cached);
    }
    return cached;
  }

  getBlockComponent(
    reg: BlockViewRegistration,
  ): ComponentType<BlockViewComponentProps> | LazyExoticComponent<ComponentType<BlockViewComponentProps>> {
    if (reg.component) return reg.component;
    let cached = this.lazyBlockCache.get(reg);
    if (!cached) {
      cached = lazyWithRetry(reg.loader, `note-block:${reg.id}`);
      this.lazyBlockCache.set(reg, cached);
    }
    return cached;
  }

  /**
   * Splits a Markdown body into alternating plain-Markdown segments and
   * registered fenced-block view segments.
   *
   * Returns `null` when no fenced block in `markdownBody` matches a registered
   * block view, allowing callers to use the single-`<article>` fast path.
   */
  splitMarkdownByRegisteredBlocks(markdownBody: string): MarkdownBodySegment[] | null {
    if (this.blockViews.size === 0) return null;

    const lines = markdownBody.split(/\r?\n/);
    const segments: MarkdownBodySegment[] = [];
    let mdBuffer: string[] = [];
    let mdStartLine = 1;
    let matchedAny = false;

    const flushMarkdown = (): void => {
      if (mdBuffer.length === 0) return;
      const joined = mdBuffer.join('\n');
      if (joined.trim().length > 0) {
        segments.push({ kind: 'markdown', source: joined, startLine: mdStartLine });
      }
      mdBuffer = [];
    };

    const pushMarkdownLine = (text: string, lineIndex: number): void => {
      if (mdBuffer.length === 0) {
        mdStartLine = lineIndex + 1;
      }
      mdBuffer.push(text);
    };

    let i = 0;
    while (i < lines.length) {
      const line = lines[i]!;
      const openMatch = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*)(.*)$/.exec(line);
      if (!openMatch) {
        pushMarkdownLine(line, i);
        i++;
        continue;
      }

      const fenceMarker = openMatch[1]!;
      const fenceChar = fenceMarker[0] as '`' | '~';
      const fenceLen = fenceMarker.length;
      const language = (openMatch[2] ?? '').trim();
      const restInfo = openMatch[3] ?? '';
      // Backtick info strings cannot contain backticks per CommonMark.
      if (fenceChar === '`' && restInfo.includes('`')) {
        pushMarkdownLine(line, i);
        i++;
        continue;
      }

      const closeRe =
        fenceChar === '`'
          ? new RegExp(`^[ ]{0,3}\`{${fenceLen},}[ \\t]*$`)
          : new RegExp(`^[ ]{0,3}~{${fenceLen},}[ \\t]*$`);

      const innerLines: string[] = [];
      let j = i + 1;
      let closed = false;
      while (j < lines.length) {
        if (closeRe.test(lines[j]!)) {
          closed = true;
          break;
        }
        innerLines.push(lines[j]!);
        j++;
      }

      const reg = language ? this.matchBlockView(language) : null;
      if (reg && closed) {
        flushMarkdown();
        matchedAny = true;
        const rawFence = lines.slice(i, j + 1).join('\n');
        segments.push({
          kind: 'block',
          language,
          source: innerLines.join('\n'),
          rawFence,
          startLine: i + 1,
          registration: reg,
        });
        i = j + 1;
        continue;
      }

      // Non-registered fenced block: keep untouched inside markdown buffer.
      const endIdx = closed ? j : lines.length - 1;
      for (let k = i; k <= endIdx; k++) {
        pushMarkdownLine(lines[k]!, k);
      }
      i = endIdx + 1;
    }

    if (!matchedAny) return null;
    flushMarkdown();
    return segments;
  }
}

/** Application-wide default Notes v2 view registry. */
export const defaultNoteViewRegistry = new NoteViewRegistry();
