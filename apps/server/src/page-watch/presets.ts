import {
  PAGE_WATCH_PRESET_GENERAL_QA_SLUG,
  PAGE_WATCH_PRESET_INTERVIEW_SLUG,
  type PageWatchPresetSummary,
  type PageWatchSpeechMode,
} from '@pocketagent/protocol';
import {
  PAGE_WATCH_GENERAL_QA_SKILL,
  PAGE_WATCH_INTERVIEW_PRACTICE_SKILL,
  type SkillRegistryService,
} from '../planner/skills.js';

export interface ResolvedPageWatchPreset {
  id: string;
  slug: string;
  name: string;
  description: string;
  speechMode: PageWatchSpeechMode;
  extractionPrompt: string;
  answerPrompt: string;
}

const BUILTIN_FALLBACKS: ReadonlyMap<
  string,
  { name: string; description: string; markdown: string }
> = new Map([
  [
    PAGE_WATCH_PRESET_INTERVIEW_SLUG,
    {
      name: 'Interview practice',
      description:
        'Extract technical or behavioral interview questions and answer concisely with structured talking points.',
      markdown: PAGE_WATCH_INTERVIEW_PRACTICE_SKILL,
    },
  ],
  [
    PAGE_WATCH_PRESET_GENERAL_QA_SLUG,
    {
      name: 'General Q&A',
      description: 'Extract explicit questions from watched pages and provide clear, direct answers.',
      markdown: PAGE_WATCH_GENERAL_QA_SKILL,
    },
  ],
]);

/**
 * Parses a Page Watch preset `SKILL.md` into its two required sections:
 * `## Extraction` (Stage 1) and `## Answer` (Stage 2), plus optional
 * `speech_mode: single-call | two-stage` YAML frontmatter (defaults to
 * `single-call` for speech per PA-214's latency decision).
 */
export function parsePresetSkillSections(
  markdown: string,
): { extraction: string; answer: string; speechMode: PageWatchSpeechMode } | null {
  const speechMode = parsePresetSpeechMode(markdown);
  const body = stripYamlFrontmatter(markdown);
  const lines = body.split(/\r?\n/);

  let current: 'extraction' | 'answer' | 'other' | null = null;
  const sections: Record<'extraction' | 'answer', string[]> = {
    extraction: [],
    answer: [],
  };

  for (const line of lines) {
    const heading = /^#{2,3}\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const title = heading[1]!.toLowerCase();
      if (title.startsWith('extraction')) {
        current = 'extraction';
        continue;
      }
      if (title.startsWith('answer')) {
        current = 'answer';
        continue;
      }
      current = 'other';
      continue;
    }
    if (current === 'extraction' || current === 'answer') {
      sections[current].push(line);
    }
  }

  const extraction = sections.extraction.join('\n').trim();
  const answer = sections.answer.join('\n').trim();
  if (!extraction || !answer) return null;
  return { extraction, answer, speechMode };
}

function parsePresetSpeechMode(raw: string): PageWatchSpeechMode {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  if (!fmMatch?.[1]) return 'single-call';
  const modeMatch = /^(?:speech_mode|speechMode)\s*:\s*['"]?([a-z-]+)['"]?\s*$/im.exec(fmMatch[1]);
  if (modeMatch?.[1]?.toLowerCase() === 'two-stage') return 'two-stage';
  return 'single-call';
}

function stripYamlFrontmatter(raw: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(raw);
  return match ? raw.slice(match[0].length) : raw;
}

/**
 * Lists all Page Watch presets visible to `workspaceId` from the live skills
 * registry (including edited built-ins and custom/Hub-provisioned skills that
 * carry both `## Extraction` and `## Answer` sections).
 */
export async function listPresetsForWorkspace(
  skills: SkillRegistryService,
  workspaceId: string | null,
): Promise<PageWatchPresetSummary[]> {
  const found: PageWatchPresetSummary[] = [];
  const seenSlugs = new Set<string>();

  for (const skill of skills.listKnownSkills(workspaceId)) {
    const isNamedPreset = skill.slug.startsWith('page-watch-');
    let parsedSections: ReturnType<typeof parsePresetSkillSections> = null;
    try {
      const body = await skills.loadSkillBody(skill.id);
      parsedSections = parsePresetSkillSections(body);
    } catch {
      parsedSections = null;
    }
    if (!isNamedPreset && !parsedSections) continue;
    if (!parsedSections) continue;
    seenSlugs.add(skill.slug);
    found.push({
      id: skill.id,
      slug: skill.slug,
      name: skill.name,
      description: skill.description,
      speechMode: parsedSections.speechMode,
    });
  }

  // Always keep a fallback entry if the user deleted all preset skills so the
  // extension UI still has a valid default to select.
  if (found.length === 0) {
    for (const [slug, fb] of BUILTIN_FALLBACKS) {
      if (seenSlugs.has(slug)) continue;
      found.push({
        id: `builtin:${slug}`,
        slug,
        name: fb.name,
        description: fb.description,
        speechMode: 'single-call',
      });
    }
  }

  return found;
}

/**
 * Resolves a preset by skill id, slug, or display name, preferring the live
 * skill file on disk so edits and Hub-provisioned skills take effect without
 * restart.
 */
export async function resolvePresetForWorkspace(
  skills: SkillRegistryService,
  workspaceId: string | null,
  presetRef?: string | null,
): Promise<ResolvedPageWatchPreset> {
  const ref = (presetRef ?? '').trim() || PAGE_WATCH_PRESET_GENERAL_QA_SLUG;
  const known = skills.listKnownSkills(workspaceId);

  const match =
    known.find((s) => s.id === ref || s.slug === ref || s.name.toLowerCase() === ref.toLowerCase()) ??
    known.find((s) => s.slug === PAGE_WATCH_PRESET_GENERAL_QA_SLUG);

  if (match) {
    try {
      const body = await skills.loadSkillBody(match.id);
      const parsed = parsePresetSkillSections(body);
      if (parsed) {
        return {
          id: match.id,
          slug: match.slug,
          name: match.name,
          description: match.description,
          speechMode: parsed.speechMode,
          extractionPrompt: parsed.extraction,
          answerPrompt: parsed.answer,
        };
      }
    } catch {
      // Fall through to built-in fallback
    }
  }

  const fbSlug =
    ref === PAGE_WATCH_PRESET_INTERVIEW_SLUG || ref.toLowerCase() === 'interview practice'
      ? PAGE_WATCH_PRESET_INTERVIEW_SLUG
      : PAGE_WATCH_PRESET_GENERAL_QA_SLUG;
  const fb = BUILTIN_FALLBACKS.get(fbSlug)!;
  const parsed = parsePresetSkillSections(fb.markdown)!;
  return {
    id: `builtin:${fbSlug}`,
    slug: fbSlug,
    name: fb.name,
    description: fb.description,
    speechMode: parsed.speechMode,
    extractionPrompt: parsed.extraction,
    answerPrompt: parsed.answer,
  };
}
