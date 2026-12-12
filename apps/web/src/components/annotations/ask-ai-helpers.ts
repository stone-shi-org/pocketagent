import {
  MAX_ANNOTATION_AI_MODEL_CHARS,
  MAX_ANNOTATION_CHAT_ID_CHARS,
  MAX_ANNOTATION_QUOTE_CONTEXT_CHARS,
  MAX_ANNOTATION_TITLE_CHARS,
  stripSpokenSummary,
  type CreateNoteAnnotationRequest,
  type NoteAnnotation,
  type NoteAnnotationCalloutStyle,
  type NoteAnnotationColor,
  type NoteAnnotationDisplayMode,
  type NoteSelectionAnchor,
} from '@pocketagent/protocol';
import { computeComposerDefaults, isMatchAllEligibleQuote } from './helpers.js';

/**
 * PA-284 (Notes Annotations 4/5, ported from IQB IN-107 `ask-ai-helpers.ts`):
 * Pure helpers for Ask AI → Annotate:
 * - Resolving the target selection anchor for an assistant reply (direct reply
 *   to a selection turn, or same-note follow-up within the last 3 user turns)
 * - Stripping trailing suggestion blocks and `<speak>` wrappers from reply body
 * - Computing popover defaults (Callout default, blue callout / yellow remark)
 * - Building the `CreateNoteAnnotationRequest` payload with `source: 'ask_ai'`
 * - Deciding whether clicking "✓ Annotated" focuses in place or navigates
 */

export const ASK_AI_FOLLOWUP_MAX_USER_TURNS = 3;

export interface ResolvedTurnSelectionAnchor {
  anchor: NoteSelectionAnchor;
  isFollowUp: boolean;
  userTurnIndex: number;
}

export interface AskAiPopoverDefaults {
  isShortTerm: boolean;
  canMatchAll: boolean;
  calloutStyle: NoteAnnotationCalloutStyle;
  displayMode: NoteAnnotationDisplayMode;
  title: string;
  defaultCalloutColor: NoteAnnotationColor;
  defaultRemarkColor: NoteAnnotationColor;
}

export interface TurnAnchorLike {
  prompt?: {
    key?: string;
    text?: string;
    rawText?: string;
    selectionAnchor?: NoteSelectionAnchor;
  } | null;
}

/**
 * Strips `<speak>` blocks and trailing assistant follow-up suggestion blocks
 * (`:::suggestions ... :::`, `<!-- suggestions ... -->`, or a trailing
 * "Suggested follow-ups:" / "Follow-up questions:" bulleted footer) before
 * prefilling the annotation body textarea.
 */
export function stripAssistantSuggestions(raw: string): string {
  if (!raw) return '';
  let text = stripSpokenSummary(raw).trimEnd();
  // Strip IQB-style fenced suggestion blocks (`:::suggestions ... :::`)
  text = text.replace(/\n*:::suggestions[\s\S]*?:::\s*$/i, '');
  // Strip HTML-comment suggestion blocks (`<!-- suggestions ... -->`)
  text = text.replace(/\n*<!--\s*suggestions[\s\S]*?-->\s*$/i, '');
  // Strip trailing "Suggested follow-ups:" / "Follow-up questions:" section with list items
  text = text.replace(
    /\n+(?:#{1,6}\s+|\*\*)?(?:suggested\s+follow-?ups?|follow-?up\s+(?:questions?|suggestions?)):?(?:\*\*)?:?\s*\n+(?:[ \t]*(?:[-*+]|\d+[.)])\s+[^\n]+\n*)+$/i,
    '',
  );
  return text.trim();
}

/**
 * Resolves the `NoteSelectionAnchor` for an assistant reply inside turn
 * `turnIndex` of `turns`:
 * - Direct match: `turns[turnIndex]` carries a selection anchor (persisted on
 *   `user_prompt` for Pocket Agent chats, or provided by `getAnchor` for live
 *   coding-agent sessions).
 * - Follow-up match: otherwise walk back over earlier user turns (up to 3 user
 *   turns total including the current turn); if an earlier turn has a selection
 *   anchor matching `activeVaultId` and `activeNotePath`, inherit it with
 *   `isFollowUp: true`. Stop immediately if an earlier turn anchored a different
 *   note so we never skip across notes.
 * - Returns `null` otherwise (button hidden).
 */
export function resolveTurnSelectionAnchor<T extends TurnAnchorLike>(
  turns: readonly T[],
  turnIndex: number,
  opts: {
    activeVaultId?: string | null;
    activeNotePath?: string | null;
    getAnchor?: (turn: T, index: number) => NoteSelectionAnchor | null | undefined;
  } = {},
): ResolvedTurnSelectionAnchor | null {
  const current = turns[turnIndex];
  if (!current) return null;

  const anchorOf = (t: T, idx: number): NoteSelectionAnchor | null => {
    const direct = t.prompt?.selectionAnchor ?? null;
    if (direct) return direct;
    return opts.getAnchor ? (opts.getAnchor(t, idx) ?? null) : null;
  };

  let userTurnsChecked = 0;
  for (let i = turnIndex; i >= 0; i -= 1) {
    const t = turns[i];
    if (!t || !t.prompt) continue;
    userTurnsChecked += 1;

    const candidate = anchorOf(t, i);
    if (userTurnsChecked === 1) {
      if (candidate) {
        return {
          anchor: candidate,
          isFollowUp: false,
          userTurnIndex: i,
        };
      }
    } else if (candidate) {
      if (
        opts.activeVaultId &&
        opts.activeNotePath &&
        candidate.vaultId === opts.activeVaultId &&
        candidate.notePath === opts.activeNotePath
      ) {
        return {
          anchor: candidate,
          isFollowUp: true,
          userTurnIndex: i,
        };
      }
      // Stop if an earlier turn anchored a different note/vault so we don't skip past it.
      break;
    }

    if (userTurnsChecked >= ASK_AI_FOLLOWUP_MAX_USER_TURNS) break;
  }

  return null;
}

export function computeAskAiPopoverDefaults(quoteExact: string): AskAiPopoverDefaults {
  const base = computeComposerDefaults(quoteExact);
  return {
    isShortTerm: base.isShortTerm,
    canMatchAll: isMatchAllEligibleQuote(quoteExact),
    calloutStyle: base.calloutStyle,
    displayMode: base.displayMode,
    title: base.title,
    defaultCalloutColor: 'blue',
    defaultRemarkColor: 'yellow',
  };
}

export function buildAskAiAnnotationPayload(opts: {
  anchor: NoteSelectionAnchor;
  baseVersion: string | null;
  kind: 'callout' | 'remark';
  color: NoteAnnotationColor;
  calloutStyle: NoteAnnotationCalloutStyle;
  displayMode: NoteAnnotationDisplayMode;
  matchAll: boolean;
  title: string;
  body: string;
  chatId?: string | null;
  aiModel?: string | null;
}): CreateNoteAnnotationRequest {
  const {
    anchor,
    baseVersion,
    kind,
    color,
    calloutStyle,
    displayMode,
    matchAll,
    title,
    body,
    chatId,
    aiModel,
  } = opts;
  const canMatchAll = kind === 'callout' && isMatchAllEligibleQuote(anchor.exact);
  const trimmedTitle = title.trim();
  const trimmedChat = chatId?.trim() || null;
  const trimmedModel = aiModel?.trim() || null;

  return {
    path: anchor.notePath,
    baseVersion,
    kind,
    anchorType: 'text',
    color,
    calloutStyle: kind === 'callout' ? calloutStyle : null,
    displayMode: kind === 'callout' ? displayMode : 'popover',
    matchAll: canMatchAll ? matchAll : false,
    title: kind === 'callout' && trimmedTitle ? trimmedTitle.slice(0, MAX_ANNOTATION_TITLE_CHARS) : null,
    body,
    quote: {
      exact: anchor.exact,
      prefix: (anchor.prefix || '').slice(-MAX_ANNOTATION_QUOTE_CONTEXT_CHARS),
      suffix: (anchor.suffix || '').slice(0, MAX_ANNOTATION_QUOTE_CONTEXT_CHARS),
    },
    startOffset: anchor.startOffset,
    endOffset: anchor.endOffset,
    headingAnchor: anchor.headingAnchor ?? null,
    source: 'ask_ai',
    chatId: trimmedChat ? trimmedChat.slice(0, MAX_ANNOTATION_CHAT_ID_CHARS) : null,
    aiModel: trimmedModel ? trimmedModel.slice(0, MAX_ANNOTATION_AI_MODEL_CHARS) : null,
  };
}

export function resolveAnnotatedJumpAction(opts: {
  annotation: NoteAnnotation;
  anchor: NoteSelectionAnchor;
  activeVaultId?: string | null;
  activeNotePath?: string | null;
}):
  | { type: 'focus'; annotation: NoteAnnotation }
  | { type: 'navigate'; notePath: string; headingAnchor: string | null } {
  if (
    opts.activeVaultId &&
    opts.activeNotePath &&
    opts.anchor.vaultId === opts.activeVaultId &&
    opts.anchor.notePath === opts.activeNotePath
  ) {
    return { type: 'focus', annotation: opts.annotation };
  }
  return {
    type: 'navigate',
    notePath: opts.anchor.notePath,
    headingAnchor: opts.anchor.headingAnchor ?? null,
  };
}
