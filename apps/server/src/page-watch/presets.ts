import {
  PAGE_WATCH_PRESET_GENERAL_QA_SLUG,
  PAGE_WATCH_PRESET_INTERVIEW_SLUG,
  PAGE_WATCH_PRESET_MAX_BODY_CHARS,
  PAGE_WATCH_PRESET_MAX_DESCRIPTION_CHARS,
  PAGE_WATCH_PRESET_MAX_NAME_CHARS,
  PAGE_WATCH_PRESET_MAX_SECTION_CHARS,
  PAGE_WATCH_PRESET_MIN_SECTION_CHARS,
  PAGE_WATCH_PRESET_SLUG_RE,
  type PageWatchPresetDetail,
  type PageWatchPresetSummary,
  type PageWatchSpeechMode,
} from '@pocketagent/protocol';
import {
  PAGE_WATCH_GENERAL_QA_SKILL,
  PAGE_WATCH_INTERVIEW_PRACTICE_SKILL,
  SkillRegistryError,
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

export interface PageWatchPresetDraft {
  slug?: string;
  name: string;
  description: string;
  speechMode?: PageWatchSpeechMode;
  extractionPrompt: string;
  answerPrompt: string;
}

export type PresetValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: string[] };

const BUILTIN_SLUGS = new Set<string>([
  PAGE_WATCH_PRESET_INTERVIEW_SLUG,
  PAGE_WATCH_PRESET_GENERAL_QA_SLUG,
]);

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

const CONTROL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;
const SINGLE_LINE_CONTROL_RE = /[\x00-\x1F\x7F]/;

function yamlScalar(value: string): string {
  const needsQuoting =
    value.includes(':') ||
    value.startsWith('"') ||
    value.startsWith("'") ||
    value.endsWith('"') ||
    value.endsWith("'");
  if (!needsQuoting) return value;
  if (!value.includes('"')) return `"${value}"`;
  if (!value.includes("'")) return `'${value}'`;
  return `"${value.replaceAll('"', '\\"')}"`;
}

/**
 * Derive a filesystem- and id-safe preset skill slug from a human display name,
 * prefixed with `page-watch-` so custom presets stay grouped in the Skills catalog.
 */
export function derivePresetSlug(name: string): string {
  const core = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!core) return '';
  const prefixed = core.startsWith('page-watch-') ? core : `page-watch-${core}`;
  return prefixed.slice(0, 63).replace(/-+$/, '');
}

/**
 * Render a validated preset draft into `SKILL.md` format (`---` YAML frontmatter
 * + `## Extraction` + `## Answer`).
 */
export function renderPageWatchPresetMarkdown(input: {
  name: string;
  description: string;
  speechMode: PageWatchSpeechMode;
  extractionPrompt: string;
  answerPrompt: string;
}): string {
  return [
    '---',
    `name: ${yamlScalar(input.name.trim())}`,
    `description: ${yamlScalar(input.description.trim())}`,
    `speech_mode: ${input.speechMode}`,
    '---',
    '',
    '## Extraction',
    '',
    input.extractionPrompt.trim(),
    '',
    '## Answer',
    '',
    input.answerPrompt.trim(),
    '',
  ].join('\n');
}

/**
 * PA-217: Strict validator for Settings preset creation/editing.
 * Enforces both required sections (`## Extraction` & `## Answer`), non-trivial
 * minimum length, per-section and total size caps, safe single-line metadata,
 * valid `speechMode`, and valid slug characters.
 */
export function validatePageWatchPresetInput(
  raw: PageWatchPresetDraft,
  opts: { requireSlug?: boolean } = {},
): PresetValidationResult<{
  slug: string;
  name: string;
  description: string;
  speechMode: PageWatchSpeechMode;
  extractionPrompt: string;
  answerPrompt: string;
  markdown: string;
}> {
  const errors: string[] = [];

  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const description = typeof raw.description === 'string' ? raw.description.trim() : '';
  const extractionPrompt = typeof raw.extractionPrompt === 'string' ? raw.extractionPrompt.trim() : '';
  const answerPrompt = typeof raw.answerPrompt === 'string' ? raw.answerPrompt.trim() : '';
  const speechModeRaw = raw.speechMode ?? 'single-call';

  if (!name) {
    errors.push('Preset name is required.');
  } else if (name.length > PAGE_WATCH_PRESET_MAX_NAME_CHARS) {
    errors.push(`Preset name must be at most ${PAGE_WATCH_PRESET_MAX_NAME_CHARS} characters.`);
  } else if (SINGLE_LINE_CONTROL_RE.test(name)) {
    errors.push('Preset name must be a single line without control characters.');
  }

  if (!description) {
    errors.push('Preset description is required.');
  } else if (description.length > PAGE_WATCH_PRESET_MAX_DESCRIPTION_CHARS) {
    errors.push(`Preset description must be at most ${PAGE_WATCH_PRESET_MAX_DESCRIPTION_CHARS} characters.`);
  } else if (SINGLE_LINE_CONTROL_RE.test(description)) {
    errors.push('Preset description must be a single line without control characters.');
  }

  if (speechModeRaw !== 'single-call' && speechModeRaw !== 'two-stage') {
    errors.push('speechMode must be "single-call" or "two-stage".');
  }

  if (!extractionPrompt) {
    errors.push('Extraction section is required.');
  } else if (extractionPrompt.length < PAGE_WATCH_PRESET_MIN_SECTION_CHARS) {
    errors.push(
      `Extraction section must be at least ${PAGE_WATCH_PRESET_MIN_SECTION_CHARS} characters.`,
    );
  } else if (extractionPrompt.length > PAGE_WATCH_PRESET_MAX_SECTION_CHARS) {
    errors.push(
      `Extraction section must be at most ${PAGE_WATCH_PRESET_MAX_SECTION_CHARS} characters.`,
    );
  } else if (CONTROL_CHAR_RE.test(extractionPrompt)) {
    errors.push('Extraction section must not contain control characters.');
  }

  if (!answerPrompt) {
    errors.push('Answer section is required.');
  } else if (answerPrompt.length < PAGE_WATCH_PRESET_MIN_SECTION_CHARS) {
    errors.push(`Answer section must be at least ${PAGE_WATCH_PRESET_MIN_SECTION_CHARS} characters.`);
  } else if (answerPrompt.length > PAGE_WATCH_PRESET_MAX_SECTION_CHARS) {
    errors.push(`Answer section must be at most ${PAGE_WATCH_PRESET_MAX_SECTION_CHARS} characters.`);
  } else if (CONTROL_CHAR_RE.test(answerPrompt)) {
    errors.push('Answer section must not contain control characters.');
  }

  const explicitSlug = typeof raw.slug === 'string' ? raw.slug.trim() : '';
  const slug = explicitSlug || (opts.requireSlug ? '' : derivePresetSlug(name));
  if (!slug) {
    errors.push('Preset slug is required (or could not be derived from the name).');
  } else if (!PAGE_WATCH_PRESET_SLUG_RE.test(slug)) {
    errors.push(
      'Preset slug must start with a lowercase letter or digit and contain only lowercase letters, digits, and hyphens (max 63 chars).',
    );
  }

  const speechMode: PageWatchSpeechMode = speechModeRaw === 'two-stage' ? 'two-stage' : 'single-call';
  const markdown = renderPageWatchPresetMarkdown({
    name,
    description,
    speechMode,
    extractionPrompt,
    answerPrompt,
  });

  if (markdown.length > PAGE_WATCH_PRESET_MAX_BODY_CHARS) {
    errors.push(`Total preset size must be at most ${PAGE_WATCH_PRESET_MAX_BODY_CHARS} characters.`);
  }

  // Round-trip sanity check: ensure section headings inside extraction/answer didn't corrupt parsing.
  if (errors.length === 0) {
    const mdCheck = validatePageWatchPresetMarkdown(markdown, { enforceMinSectionChars: true });
    if (!mdCheck.ok) {
      errors.push(...mdCheck.errors);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      slug,
      name,
      description,
      speechMode,
      extractionPrompt,
      answerPrompt,
      markdown,
    },
  };
}

/**
 * PA-217: Validate raw `SKILL.md` preset markdown (used both on Settings save
 * and when loading skills from disk / Hub provisioning).
 */
export function validatePageWatchPresetMarkdown(
  markdown: string,
  opts: { enforceMinSectionChars?: boolean } = {},
): PresetValidationResult<{ extraction: string; answer: string; speechMode: PageWatchSpeechMode }> {
  const errors: string[] = [];
  const minSectionChars = opts.enforceMinSectionChars ? PAGE_WATCH_PRESET_MIN_SECTION_CHARS : 1;

  if (typeof markdown !== 'string' || !markdown.trim()) {
    return { ok: false, errors: ['Preset markdown is empty.'] };
  }
  if (markdown.length > PAGE_WATCH_PRESET_MAX_BODY_CHARS) {
    errors.push(`Total preset size exceeds ${PAGE_WATCH_PRESET_MAX_BODY_CHARS} characters.`);
  }
  if (CONTROL_CHAR_RE.test(markdown)) {
    errors.push('Preset markdown must not contain control characters.');
  }

  const speechModeCheck = parsePresetSpeechModeStrict(markdown);
  if (!speechModeCheck.ok) {
    errors.push(speechModeCheck.error);
  }

  const body = stripYamlFrontmatter(markdown);
  const lines = body.split(/\r?\n/);

  let current: 'extraction' | 'answer' | 'other' | null = null;
  let extractionHeadingCount = 0;
  let answerHeadingCount = 0;
  const sections: Record<'extraction' | 'answer', string[]> = {
    extraction: [],
    answer: [],
  };

  for (const line of lines) {
    const heading = /^#{2,3}\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const title = heading[1]!.toLowerCase();
      if (title.startsWith('extraction')) {
        extractionHeadingCount++;
        current = 'extraction';
        continue;
      }
      if (title.startsWith('answer')) {
        answerHeadingCount++;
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

  if (extractionHeadingCount === 0 || !extraction) {
    errors.push('Preset must include a non-empty "## Extraction" section.');
  } else if (extractionHeadingCount > 1) {
    errors.push('Preset must contain only one "## Extraction" section.');
  } else {
    if (extraction.length < minSectionChars) {
      errors.push(`Extraction section must be at least ${minSectionChars} characters.`);
    }
    if (extraction.length > PAGE_WATCH_PRESET_MAX_SECTION_CHARS) {
      errors.push(
        `Extraction section exceeds ${PAGE_WATCH_PRESET_MAX_SECTION_CHARS} characters.`,
      );
    }
  }

  if (answerHeadingCount === 0 || !answer) {
    errors.push('Preset must include a non-empty "## Answer" section.');
  } else if (answerHeadingCount > 1) {
    errors.push('Preset must contain only one "## Answer" section.');
  } else {
    if (answer.length < minSectionChars) {
      errors.push(`Answer section must be at least ${minSectionChars} characters.`);
    }
    if (answer.length > PAGE_WATCH_PRESET_MAX_SECTION_CHARS) {
      errors.push(`Answer section exceeds ${PAGE_WATCH_PRESET_MAX_SECTION_CHARS} characters.`);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      extraction,
      answer,
      speechMode: speechModeCheck.ok ? speechModeCheck.mode : 'single-call',
    },
  };
}

/**
 * Parses a Page Watch preset `SKILL.md` into its two required sections:
 * `## Extraction` (Stage 1) and `## Answer` (Stage 2), plus optional
 * `speech_mode: single-call | two-stage` YAML frontmatter (defaults to
 * `single-call` for speech per PA-214's latency decision).
 */
export function parsePresetSkillSections(
  markdown: string,
): { extraction: string; answer: string; speechMode: PageWatchSpeechMode } | null {
  const checked = validatePageWatchPresetMarkdown(markdown);
  return checked.ok ? checked.value : null;
}

function parsePresetSpeechModeStrict(
  raw: string,
): { ok: true; mode: PageWatchSpeechMode } | { ok: false; error: string } {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  if (!fmMatch?.[1]) return { ok: true, mode: 'single-call' };
  const modeMatch = /^(?:speech_mode|speechMode)\s*:\s*['"]?([^\r\n'"]+?)['"]?\s*$/im.exec(fmMatch[1]);
  if (!modeMatch?.[1]) return { ok: true, mode: 'single-call' };
  const val = modeMatch[1].trim().toLowerCase();
  if (val === 'single-call' || val === 'two-stage') {
    return { ok: true, mode: val };
  }
  return {
    ok: false,
    error: `Invalid speech_mode "${modeMatch[1].trim()}": expected "single-call" or "two-stage".`,
  };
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
  const details = await listPresetDetailsForWorkspace(skills, workspaceId);
  return details.map((p) => ({
    id: p.id,
    slug: p.slug,
    name: p.name,
    description: p.description,
    speechMode: p.speechMode,
  }));
}

/**
 * PA-217: Lists full editable preset details (including `extractionPrompt` and
 * `answerPrompt`) for Settings -> Page Watch.
 */
export async function listPresetDetailsForWorkspace(
  skills: SkillRegistryService,
  workspaceId: string | null,
): Promise<PageWatchPresetDetail[]> {
  const found: PageWatchPresetDetail[] = [];
  const seenSlugs = new Set<string>();

  for (const skill of skills.listKnownSkills(workspaceId)) {
    const isNamedPreset = skill.slug.startsWith('page-watch-');
    let parsedSections: ReturnType<typeof parsePresetSkillSections> = null;
    try {
      const raw = await skills.loadSkillRaw(skill.id);
      parsedSections = parsePresetSkillSections(raw);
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
      extractionPrompt: parsedSections.extraction,
      answerPrompt: parsedSections.answer,
      builtIn: BUILTIN_SLUGS.has(skill.slug),
      source: skill.source,
    });
  }

  // Always keep a fallback entry if the user deleted all preset skills so the
  // extension UI still has a valid default to select.
  if (found.length === 0) {
    for (const [slug, fb] of BUILTIN_FALLBACKS) {
      if (seenSlugs.has(slug)) continue;
      const parsed = parsePresetSkillSections(fb.markdown)!;
      found.push({
        id: `builtin:${slug}`,
        slug,
        name: fb.name,
        description: fb.description,
        speechMode: parsed.speechMode,
        extractionPrompt: parsed.extraction,
        answerPrompt: parsed.answer,
        builtIn: true,
        source: 'builtin',
      });
    }
  }

  return found;
}

/**
 * PA-217: Create a new custom Page Watch preset skill in the global catalog.
 */
export async function createGlobalPreset(
  skills: SkillRegistryService,
  input: PageWatchPresetDraft,
): Promise<PageWatchPresetDetail> {
  const validated = validatePageWatchPresetInput(input);
  if (!validated.ok) {
    throw new SkillRegistryError(validated.errors[0] ?? 'Invalid preset.', 'invalid', 400);
  }
  const summary = await skills.writeGlobalSkillMarkdown({
    slug: validated.value.slug,
    markdown: validated.value.markdown,
    overwrite: false,
  });
  return {
    id: summary.id,
    slug: summary.slug,
    name: summary.name,
    description: summary.description,
    speechMode: validated.value.speechMode,
    extractionPrompt: validated.value.extractionPrompt,
    answerPrompt: validated.value.answerPrompt,
    builtIn: BUILTIN_SLUGS.has(summary.slug),
    source: summary.source,
  };
}

/**
 * PA-217: Update an existing global Page Watch preset skill (built-in or custom).
 */
export async function updateGlobalPreset(
  skills: SkillRegistryService,
  slug: string,
  input: Omit<PageWatchPresetDraft, 'slug'>,
): Promise<PageWatchPresetDetail> {
  const cleanSlug = slug.trim();
  if (!PAGE_WATCH_PRESET_SLUG_RE.test(cleanSlug)) {
    throw new SkillRegistryError('Invalid preset slug.', 'invalid', 400);
  }

  const existingId = `global:${cleanSlug}`;
  const existing = skills.get(existingId);
  if (!existing && !BUILTIN_FALLBACKS.has(cleanSlug)) {
    throw new SkillRegistryError(`No such Page Watch preset: ${cleanSlug}`, 'not_found', 404);
  }

  // Ensure an existing skill being edited through the preset endpoint actually
  // is a Page Watch preset (so this route cannot overwrite arbitrary skills).
  if (existing && !cleanSlug.startsWith('page-watch-')) {
    const raw = await skills.loadSkillRaw(existing.id).catch(() => '');
    if (!parsePresetSkillSections(raw)) {
      throw new SkillRegistryError(`Skill "${cleanSlug}" is not a Page Watch preset.`, 'forbidden', 403);
    }
  }

  const validated = validatePageWatchPresetInput({ ...input, slug: cleanSlug }, { requireSlug: true });
  if (!validated.ok) {
    throw new SkillRegistryError(validated.errors[0] ?? 'Invalid preset.', 'invalid', 400);
  }

  const summary = await skills.writeGlobalSkillMarkdown({
    slug: cleanSlug,
    markdown: validated.value.markdown,
    overwrite: true,
  });
  return {
    id: summary.id,
    slug: summary.slug,
    name: summary.name,
    description: summary.description,
    speechMode: validated.value.speechMode,
    extractionPrompt: validated.value.extractionPrompt,
    answerPrompt: validated.value.answerPrompt,
    builtIn: BUILTIN_SLUGS.has(summary.slug),
    source: summary.source,
  };
}

/**
 * PA-217: Delete a global Page Watch preset skill. Refuses non-preset skills so
 * this endpoint stays strictly scoped to Page Watch presets.
 */
export async function deleteGlobalPreset(
  skills: SkillRegistryService,
  slug: string,
): Promise<void> {
  const cleanSlug = slug.trim();
  if (!PAGE_WATCH_PRESET_SLUG_RE.test(cleanSlug)) {
    throw new SkillRegistryError('Invalid preset slug.', 'invalid', 400);
  }
  const existingId = `global:${cleanSlug}`;
  const existing = skills.get(existingId);
  if (!existing) {
    throw new SkillRegistryError(`No such Page Watch preset: ${cleanSlug}`, 'not_found', 404);
  }
  if (!cleanSlug.startsWith('page-watch-')) {
    const raw = await skills.loadSkillRaw(existing.id).catch(() => '');
    if (!parsePresetSkillSections(raw)) {
      throw new SkillRegistryError(`Skill "${cleanSlug}" is not a Page Watch preset.`, 'forbidden', 403);
    }
  }
  await skills.removeGlobalSkill(existingId);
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
      const raw = await skills.loadSkillRaw(match.id);
      const parsed = parsePresetSkillSections(raw);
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
