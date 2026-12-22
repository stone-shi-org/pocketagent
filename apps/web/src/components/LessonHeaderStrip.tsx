import type { LearningNoteContext, LearningPrereqStatus } from '@pocketagent/protocol';
import { masteryMeta, prereqIndicator } from '../notes/knowledge-helpers.js';
import { Icon } from './Icon.js';

export interface LessonHeaderStripProps {
  noteContext: LearningNoteContext;
  studyOpen?: boolean;
  onNavigateNote: (targetPath: string) => void;
  onToggleStudy?: () => void;
}

function PrereqChip({
  prereq,
  onNavigateNote,
}: {
  prereq: LearningPrereqStatus;
  onNavigateNote: (targetPath: string) => void;
}): JSX.Element {
  const ind = prereqIndicator(prereq);
  const title = `${prereq.title} — ${ind.label}`;
  if (prereq.resolvedPath) {
    return (
      <button
        type="button"
        className={`knowledge-prereq-chip tone-${ind.tone}`}
        title={title}
        data-testid={`lesson-prereq-chip-${prereq.resolvedPath}`}
        onClick={() => onNavigateNote(prereq.resolvedPath!)}
      >
        <span className="knowledge-prereq-symbol" aria-hidden="true">
          {ind.symbol}
        </span>
        <span>{prereq.title}</span>
      </button>
    );
  }
  return (
    <span className={`knowledge-prereq-chip tone-${ind.tone} is-unresolved`} title={`${title} (unresolved)`}>
      <span className="knowledge-prereq-symbol" aria-hidden="true">
        {ind.symbol}
      </span>
      <span>{prereq.title}</span>
    </span>
  );
}

/**
 * PA-332 (Notes Knowledge Studio, Phase 6): Compact header strip rendered above
 * Read and Live content for lesson notes (`type: lesson`), notes with `prereqs`,
 * and wiki/trend notes bridging to curriculum lessons (`referencedLessons`).
 */
export function LessonHeaderStrip({
  noteContext,
  studyOpen = false,
  onNavigateNote,
  onToggleStudy,
}: LessonHeaderStripProps): JSX.Element | null {
  const isLesson = noteContext.docType === 'lesson';
  const prereqPaths = new Set(
    noteContext.prereqs.map((p) => p.resolvedPath).filter((p): p is string => Boolean(p)),
  );
  const bridgeLessons = noteContext.referencedLessons.filter(
    (ref) => !ref.resolvedPath || !prereqPaths.has(ref.resolvedPath),
  );
  const hasAnyContent =
    isLesson ||
    noteContext.mastery !== null ||
    noteContext.prereqs.length > 0 ||
    bridgeLessons.length > 0 ||
    noteContext.referencingPages.length > 0;

  if (!hasAnyContent) return null;

  const meta = noteContext.mastery !== null ? masteryMeta(noteContext.mastery) : null;

  return (
    <div
      className="lesson-header-strip"
      data-testid="lesson-header-strip"
      role="region"
      aria-label="Lesson and prerequisite context"
    >
      <div className="lesson-header-strip-row">
        {meta && (
          <span
            className={`knowledge-mastery-badge level-${meta.level}`}
            data-testid="lesson-header-mastery"
          >
            {meta.badge} · {meta.label}
          </span>
        )}
        {noteContext.trackTitle && (
          <span className="knowledge-pill tone-muted">{noteContext.trackTitle}</span>
        )}
        {noteContext.due && (
          <span className="knowledge-pill tone-warn">
            {noteContext.overdueDays > 0 ? `${noteContext.overdueDays}d overdue` : 'Review due'}
          </span>
        )}
        {noteContext.nextReview && !noteContext.due && (
          <span className="lesson-header-next-review">Next review: {noteContext.nextReview}</span>
        )}

        {onToggleStudy && (
          <button
            type="button"
            className={`notes-btn small lesson-header-study-btn${studyOpen ? ' primary' : ''}`}
            data-testid="lesson-header-study-btn"
            aria-pressed={studyOpen}
            onClick={onToggleStudy}
          >
            <Icon name="brain" size={13} />
            <span>Study</span>
          </button>
        )}
      </div>

      {noteContext.prereqs.length > 0 && (
        <div className="lesson-header-strip-group" data-testid="lesson-header-prereqs">
          <span className="lesson-header-strip-label">Prerequisites</span>
          <div className="lesson-header-strip-chips">
            {noteContext.prereqs.map((prereq) => (
              <PrereqChip
                key={`pre:${prereq.target}`}
                prereq={prereq}
                onNavigateNote={onNavigateNote}
              />
            ))}
          </div>
        </div>
      )}

      {bridgeLessons.length > 0 && (
        <div className="lesson-header-strip-group" data-testid="lesson-header-curriculum-bridge">
          <span className="lesson-header-strip-label">Prerequisite bridge</span>
          <div className="lesson-header-strip-chips">
            {bridgeLessons.map((lessonRef) => (
              <PrereqChip
                key={`bridge:${lessonRef.target}`}
                prereq={lessonRef}
                onNavigateNote={onNavigateNote}
              />
            ))}
          </div>
        </div>
      )}

      {noteContext.referencingPages.length > 0 && (
        <div className="lesson-header-strip-group" data-testid="lesson-header-backrefs">
          <span className="lesson-header-strip-label">Applied in wiki</span>
          <div className="lesson-header-strip-chips">
            {noteContext.referencingPages.slice(0, 6).map((page) => (
              <button
                key={page.path}
                type="button"
                className="knowledge-bridge-chip"
                onClick={() => onNavigateNote(page.path)}
              >
                <Icon name="link" size={11} />
                <span>{page.title}</span>
              </button>
            ))}
            {noteContext.referencingPages.length > 6 && (
              <span className="lesson-header-more">
                +{noteContext.referencingPages.length - 6} more
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
