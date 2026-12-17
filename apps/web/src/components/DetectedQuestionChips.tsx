import type { CSSProperties } from 'react';
import type {
  CoderPadStatusSummary,
  DetectedBrowserQuestion,
} from '@pocketagent/protocol';
import { Icon } from './Icon.js';

const MAX_VISIBLE_FLOATING = 3;
const MAX_VISIBLE_INLINE = 4;

export interface DetectedQuestionChipsProps {
  questions: readonly DetectedBrowserQuestion[];
  coderpad?: CoderPadStatusSummary | null;
  hasOpenNote?: boolean;
  variant: 'floating' | 'inline';
  floatingStyle?: CSSProperties;
  onAnswer: (question: DetectedBrowserQuestion) => void;
  onDismiss: (questionId: string) => void;
}

/**
 * One-click chips for spoken questions detected by the Chrome extension's
 * audio bridge.
 *
 * - `variant="floating"`: anchored above the collapsed `AI Chat` pill on the
 *   Notes vault page; clicking any chip auto-expands the AI chat panel and
 *   answers using the currently open note + live CoderPad context.
 * - `variant="inline"`: sits directly above the `PromptBox` composer inside
 *   the expanded chat window or full-page Pocket Agent chat.
 */
export function DetectedQuestionChips({
  questions,
  coderpad = null,
  hasOpenNote = false,
  variant,
  floatingStyle,
  onAnswer,
  onDismiss,
}: DetectedQuestionChipsProps): JSX.Element | null {
  if (questions.length === 0) return null;

  const limit = variant === 'floating' ? MAX_VISIBLE_FLOATING : MAX_VISIBLE_INLINE;
  // Show most-recent questions first so the newest question is always clickable.
  const ordered = [...questions].reverse();
  const visible = ordered.slice(0, limit);
  const hiddenCount = Math.max(0, ordered.length - visible.length);

  const contextTags: string[] = [];
  if (hasOpenNote) contextTags.push('Note');
  if (coderpad?.connected) contextTags.push('CoderPad');

  return (
    <div
      className={
        variant === 'floating'
          ? 'detected-question-chips detected-question-chips--floating'
          : 'detected-question-chips detected-question-chips--inline'
      }
      style={variant === 'floating' ? floatingStyle : undefined}
      role="region"
      aria-label="Detected questions"
      data-testid={
        variant === 'floating'
          ? 'detected-question-chips-floating'
          : 'detected-question-chips-inline'
      }
    >
      {visible.map((q) => {
        const speakerLabel = q.speaker === 'user' ? 'You' : 'Speaker';
        const titleParts = [q.text];
        if (q.tabLabel) titleParts.push(`From: ${q.tabLabel}`);
        if (contextTags.length > 0) {
          titleParts.push(`Click to answer with ${contextTags.join(' + ')}`);
        } else {
          titleParts.push('Click to answer in AI Chat');
        }
        return (
          <div key={q.id} className="detected-question-chip" data-testid="detected-question-chip">
            <button
              type="button"
              className="detected-question-chip-btn"
              onClick={() => onAnswer(q)}
              title={titleParts.join('\n')}
            >
              <Icon name="sparkles" size={13} className="detected-question-chip-icon" />
              <span className="detected-question-chip-speaker">{speakerLabel}</span>
              <span className="detected-question-chip-text">{q.text}</span>
              {coderpad?.connected && (
                <span className="detected-question-chip-ctx" title="CoderPad live context available">
                  CoderPad
                </span>
              )}
            </button>
            <button
              type="button"
              className="detected-question-chip-dismiss"
              onClick={() => onDismiss(q.id)}
              aria-label={`Dismiss detected question: ${q.text.slice(0, 60)}`}
              title="Dismiss question"
            >
              <Icon name="close" size={12} />
            </button>
          </div>
        );
      })}
      {hiddenCount > 0 && (
        <span className="detected-question-chips-more">+{hiddenCount} more</span>
      )}
    </div>
  );
}
