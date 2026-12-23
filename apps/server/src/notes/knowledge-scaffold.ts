import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_VAULT_KNOWLEDGE_STALE_DAYS,
  normalizeVaultKnowledgeConfig,
  VAULT_CONFIG_REL_PATH,
  VAULT_KNOWLEDGE_FOLDER_KEYS,
  validateVaultKnowledgeFolderPath,
  type KnowledgeScaffoldPreset,
  type ScaffoldKnowledgeVaultRequest,
  type ScaffoldKnowledgeVaultResponse,
  type VaultKnowledgeFolders,
  type VaultKnowledgeSource,
} from '@pocketagent/protocol';
import {
  DocWorkspaceNotFoundError,
  type DocWorkspaceService,
} from '../doc-workspaces/index.js';
import { openNoFollow } from '../fs-safe.js';
import { isContained } from '../workspaces/index.js';
import type { NotesSyncService, VaultWriteLockToken } from './sync.js';
import { VaultConfigError, type NotesVaultConfigService } from './vault-config.js';

/**
 * PA-327 (Notes Knowledge Studio, Phase 1): Idempotent, non-destructive
 * Knowledge Studio vault scaffolder.
 *
 * Security & durability invariants:
 * - Never touches `.obsidian/` or `.annotations/`.
 * - Never overwrites existing user files: every starter file is opened
 *   exclusively via `openNoFollow(..., O_WRONLY | O_CREAT | O_EXCL)` (`wx` +
 *   `O_NOFOLLOW`), and already-existing files are skipped and reported in
 *   `skippedPaths`.
 * - Every directory segment and file target is verified with `lstatSync`
 *   (refusing symlinks) and `fs.realpathSync` + `isContained(vaultRealRoot, ...)`.
 * - Runs under `NotesSyncService.withVaultWriteLock` + per-file mutation locks
 *   (`DocWorkspaceService.withFileMutationLocks`) and creates one scoped git
 *   commit staging ONLY the newly created files (and `.pocketagent-notes/vault.json`
 *   when updated), never unrelated dirty user files.
 * - `WORKSPACE.md` holds strictly vault facts (layout map, frontmatter
 *   conventions, interest areas); authoritative agent workflows live in the
 *   trusted Pocket Agent Skill (`knowledge-wiki-mentor`), because
 *   `readBriefForPrompt` intentionally fences `WORKSPACE.md` as untrusted data.
 */

export type KnowledgeScaffoldErrorCode = 'forbidden' | 'conflict' | 'invalid';

export class KnowledgeScaffoldError extends Error {
  override readonly name = 'KnowledgeScaffoldError';
  constructor(
    message: string,
    readonly code: KnowledgeScaffoldErrorCode,
    readonly statusCode: number,
  ) {
    super(message);
  }
}

export interface NotesKnowledgeScaffoldServiceOptions {
  docWorkspaces: DocWorkspaceService;
  notesVaultConfig: NotesVaultConfigService;
  logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
  now?: () => Date;
}

/**
 * Starter high-signal feed sources seeded into `vault.json` when Knowledge
 * Studio is initialized via scaffold. Every entry starts with `enabled: false`
 * so scaffolding never triggers unsolicited external fetches until the human
 * explicitly opts in.
 */
export function buildStarterKnowledgeSources(preset: KnowledgeScaffoldPreset): VaultKnowledgeSource[] {
  if (preset === 'general') {
    return [
      {
        id: 'hn-frontpage',
        name: 'Hacker News Top Discussions (Starter — disabled by default)',
        kind: 'hn',
        urlOrQuery: 'engineering OR systems OR architecture',
        tier: 'triage',
        authority: 'commentary',
        maxItemsPerFetch: 10,
        enabled: false,
      },
      {
        id: 'arxiv-cs-ai',
        name: 'arXiv cs.AI Recent Papers (Starter — disabled by default)',
        kind: 'arxiv',
        urlOrQuery: 'cat:cs.AI',
        tier: 'triage',
        authority: 'primary',
        maxItemsPerFetch: 10,
        enabled: false,
      },
    ];
  }

  return [
    {
      id: 'hf-daily-papers',
      name: 'Hugging Face Daily Papers (Starter — disabled by default)',
      kind: 'hf_papers',
      urlOrQuery: 'daily',
      tier: 'triage',
      authority: 'primary',
      maxItemsPerFetch: 10,
      enabled: false,
    },
    {
      id: 'arxiv-cs-lg-cl',
      name: 'arXiv cs.LG & cs.CL (Starter — disabled by default)',
      kind: 'arxiv',
      urlOrQuery: 'cat:cs.LG OR cat:cs.CL',
      tier: 'triage',
      authority: 'primary',
      maxItemsPerFetch: 10,
      enabled: false,
    },
    {
      id: 'lilian-weng',
      name: "Lilian Weng — Lil'Log RSS (Starter — disabled by default)",
      kind: 'rss',
      urlOrQuery: 'https://lilianweng.github.io/index.xml',
      tier: 'vip',
      authority: 'primary',
      maxItemsPerFetch: 5,
      enabled: false,
    },
    {
      id: 'deepmind-blog',
      name: 'Google DeepMind Blog RSS (Starter — disabled by default)',
      kind: 'rss',
      urlOrQuery: 'https://deepmind.google/blog/rss.xml',
      tier: 'vip',
      authority: 'primary',
      maxItemsPerFetch: 5,
      enabled: false,
    },
    {
      id: 'simon-willison',
      name: 'Simon Willison Weblog RSS (Starter — disabled by default)',
      kind: 'rss',
      urlOrQuery: 'https://simonwillison.net/atom/everything/',
      tier: 'triage',
      authority: 'commentary',
      maxItemsPerFetch: 10,
      enabled: false,
    },
    {
      id: 'hn-llm-systems',
      name: 'Hacker News LLM & ML Systems (Starter — disabled by default)',
      kind: 'hn',
      urlOrQuery: 'LLM OR transformer OR inference OR post-training',
      tier: 'triage',
      authority: 'commentary',
      maxItemsPerFetch: 10,
      enabled: false,
    },
  ];
}

interface ScaffoldFileSpec {
  relPath: string;
  content: string;
}

function formatIsoDate(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function buildWorkspaceBrief(folders: VaultKnowledgeFolders, preset: KnowledgeScaffoldPreset): string {
  const interestSection =
    preset === 'ml-engineering'
      ? [
          '## Interest Areas (Engineering Manager — ML & LLM Systems)',
          '- Classical ML foundations and statistical intuition (linear/logistic regression, regularization, calibration).',
          '- Deep learning mechanics (backpropagation, optimization, normalization, embeddings).',
          '- Transformer architectures (attention variants, context extension, scaling laws).',
          '- Post-training & alignment (SFT, LoRA, RLHF, DPO, reasoning, evaluation harnesses).',
          '- LLM systems & production trade-offs (KV cache, serving engines, quantization, latency/cost, guardrails).',
        ].join('\n')
      : [
          '## Interest Areas',
          '- Core domains and recurring questions tracked in this vault (edit to reflect your focus).',
          '- Primary engineering posts, papers, and technical references worth compiling into durable wiki pages.',
          '- Structured learning topics tracked in the curriculum roadmap.',
        ].join('\n');

  return [
    '# Knowledge Studio Vault Brief',
    '',
    '> Vault facts, folder layout, and frontmatter conventions for this Knowledge Studio vault.',
    '',
    '## Vault Layout Map',
    `- \`${folders.raw}/\` — Immutable source archive (clipped articles, papers, primary references).`,
    `- \`${folders.inbox}/\` — Daily triage digests (\`digest-YYYY-MM-DD.md\`) and quick captures awaiting human selection.`,
    `- \`${folders.wiki}/\` — Interlinked compiled knowledge base:`,
    `  - \`${folders.wiki}/index.md\` — Content-oriented wiki catalog.`,
    `  - \`${folders.wiki}/log.md\` — Append-only chronological ingest and lint log.`,
    `  - \`${folders.wiki}/concepts/\` — Durable concept explanations and mental models.`,
    `  - \`${folders.wiki}/entities/\` — Models, frameworks, teams, and benchmark profiles.`,
    `  - \`${folders.wiki}/papers/\` — Structured paper syntheses linked to \`${folders.raw}/\` and \`${folders.curriculum}/\`.`,
    `  - \`${folders.wiki}/comparisons/\` — Side-by-side trade-off matrices and architecture comparisons.`,
    `- \`${folders.curriculum}/\` — Ordered learning tracks, prerequisite chains, and mastery-tracked lessons.`,
    `- \`${folders.labs}/\` — Small runnable micro-labs and toy code experiments.`,
    '- `learner/profile.md` — Learner background, depth ladder preferences, pace, strengths, and misconceptions log.',
    '',
    '## Frontmatter Conventions',
    '- **Lesson notes** (`type: lesson`): `track`, `order`, `prereqs` (list of quoted `"[[wikilinks]]"`), `mastery` (`0..4`), `last_reviewed` (`YYYY-MM-DD` or `null`), `next_review` (`YYYY-MM-DD` or `null`).',
    '- **Wiki notes** (`type: concept | entity | paper | comparison`): `last_verified` (`YYYY-MM-DD`), optional `source_tier` (`primary | commentary`), `tags`.',
    '- **Raw archive notes** (`type: source`): `source_url`, `source_tier` (`primary | commentary`), `ingested` (`true | false`).',
    '',
    interestSection,
    '',
  ].join('\n');
}

function buildLearnerProfile(folders: VaultKnowledgeFolders, preset: KnowledgeScaffoldPreset): string {
  const background =
    preset === 'ml-engineering'
      ? [
          '- **Role:** Engineering Manager / Technical Leader building depth across ML foundations and modern LLM systems.',
          '- **Starting Point:** Strong software engineering and systems background; rebuilding ML math and model internals systematically from classical foundations through production LLM serving.',
          '- **Primary Goal:** Reason clearly from first principles about model behavior, evaluation, training choices, and inference trade-offs.',
        ].join('\n')
      : [
          '- **Role:** Self-directed learner building durable technical mastery.',
          '- **Starting Point:** Edit this section with your current background and prior experience.',
          '- **Primary Goal:** Build clear mental models, runnable intuition, and strong decision-making trade-offs.',
        ].join('\n');

  return [
    '---',
    'type: learner-profile',
    `preset: ${preset}`,
    '---',
    '',
    '# Learner Profile',
    '',
    '## Background',
    background,
    '',
    '## Target Depth Ladder',
    '1. **Intuition** — Core mental model, why the technique exists, and what breaks without it.',
    '2. **Core Mechanics** — Key equations, tensor shapes, loss/gradient flow, and invariants.',
    `3. **Tiny Toy Code** — Minimal runnable micro-lab in \`${folders.labs}/\` (30–80 lines) to verify understanding.`,
    '4. **Engineering Trade-offs** — Latency, memory, data quality, failure modes, evals, and production constraints.',
    '',
    '## Pace & Study Cadence',
    '- Default session length: **20 minutes** (one concept or one focused review + active recall check).',
    '- Mastery scale (`0..4`): `0` Unseen · `1` Intuition · `2` Core Mechanics · `3` Applied/Coded · `4` Teach & Trade-off Ready.',
    '- Spaced repetition: advance `mastery` only after passing active-recall checks; set `last_reviewed` and `next_review`.',
    '',
    '## Strengths',
    '- Systems thinking, debugging methodology, and connecting theory to production constraints.',
    '',
    '## Misconceptions Log',
    '| Date | Topic | Initial Misconception | Corrected Mental Model |',
    '| --- | --- | --- | --- |',
    '',
  ].join('\n');
}

interface LessonStubInput {
  relPath: string;
  title: string;
  track: string;
  order: number;
  prereqs: string[];
  tags: string[];
  summary: string;
  intuitionPrompt: string;
  mechanicsPrompt: string;
  toyCodePrompt: string;
  tradeoffsPrompt: string;
}

function buildLessonStub(spec: LessonStubInput): ScaffoldFileSpec {
  const prereqYaml =
    spec.prereqs.length === 0
      ? 'prereqs: []'
      : ['prereqs:', ...spec.prereqs.map((p) => `  - "[[${p}]]"`)].join('\n');
  const tagsYaml = ['tags:', ...spec.tags.map((t) => `  - ${t}`)].join('\n');

  const content = [
    '---',
    'type: lesson',
    `track: ${spec.track}`,
    `order: ${spec.order}`,
    prereqYaml,
    'mastery: 0',
    'last_reviewed: null',
    'next_review: null',
    tagsYaml,
    '---',
    '',
    `# ${spec.title}`,
    '',
    spec.summary,
    '',
    '## 1. Intuition',
    `- ${spec.intuitionPrompt}`,
    '',
    '## 2. Core Mechanics',
    `- ${spec.mechanicsPrompt}`,
    '',
    '## 3. Tiny Toy Code',
    `- ${spec.toyCodePrompt}`,
    '',
    '## 4. Engineering Trade-offs',
    `- ${spec.tradeoffsPrompt}`,
    '',
    '## Active Recall Questions',
    '- [ ] Explain the core idea in 3 sentences without looking at notes.',
    '- [ ] Name one failure mode and how you would detect it in practice.',
    '',
    '## Related Wiki Notes',
    '- ',
    '',
  ].join('\n');

  return { relPath: spec.relPath, content };
}

function buildCurriculumSpecs(
  folders: VaultKnowledgeFolders,
  preset: KnowledgeScaffoldPreset,
): { dirs: string[]; files: ScaffoldFileSpec[] } {
  const c = folders.curriculum;

  if (preset === 'general') {
    const lesson1Path = `${c}/01-foundations/01-getting-started`;
    const roadmap: ScaffoldFileSpec = {
      relPath: `${c}/roadmap.md`,
      content: [
        '---',
        'type: roadmap',
        'preset: general',
        '---',
        '',
        '# Curriculum Roadmap',
        '',
        'Ordered tracks with explicit prerequisite links and mastery tracking (`0..4`).',
        '',
        '## Track 01 — Foundations (`01-foundations`)',
        `1. [[${lesson1Path}|Getting Started & First Principles]] — prerequisites: none`,
        '',
        '## Adding Tracks',
        `- Create numbered track folders under \`${c}/\` (e.g. \`02-core-systems/\`).`,
        '- Add YAML frontmatter (`type: lesson`, `track`, `order`, `prereqs`, `mastery: 0`) to each lesson note.',
        '',
      ].join('\n'),
    };
    const starterLesson = buildLessonStub({
      relPath: `${lesson1Path}.md`,
      title: 'Getting Started & First Principles',
      track: '01-foundations',
      order: 1,
      prereqs: [],
      tags: ['curriculum', 'foundations'],
      summary: 'Define the core vocabulary, mental models, and success criteria for your learning track.',
      intuitionPrompt: 'What problem does this domain solve and why do naive approaches fail?',
      mechanicsPrompt: 'What are the core building blocks, definitions, and invariants?',
      toyCodePrompt: 'Build a tiny working example or worked exercise to verify the mechanics.',
      tradeoffsPrompt: 'When should you apply this approach vs simpler alternatives?',
    });
    return {
      dirs: [`${c}/01-foundations`],
      files: [roadmap, starterLesson],
    };
  }

  const l1 = `${c}/01-classical-ml/01-linear-regression`;
  const l2 = `${c}/01-classical-ml/02-logistic-regression`;
  const l3 = `${c}/02-deep-learning/01-backpropagation-and-mlps`;
  const l4 = `${c}/03-transformers/01-attention-and-transformers`;
  const l5 = `${c}/04-post-training/01-sft-rlhf-and-dpo`;
  const l6 = `${c}/05-llm-systems/01-kv-cache-and-inference-serving`;

  const roadmap: ScaffoldFileSpec = {
    relPath: `${c}/roadmap.md`,
    content: [
      '---',
      'type: roadmap',
      'preset: ml-engineering',
      '---',
      '',
      '# ML & LLM Engineering Curriculum Roadmap',
      '',
      'A 5-track ordered curriculum from classical regression through production LLM systems. Each lesson tracks `mastery: 0..4`, `prereqs`, and spaced-repetition dates (`last_reviewed`, `next_review`).',
      '',
      '## Track 01 — Classical ML (`01-classical-ml`)',
      `1. [[${l1}|Linear Regression, MSE & Gradient Descent]] — prerequisites: none`,
      `2. [[${l2}|Logistic Regression, Cross-Entropy & Calibration]] — prerequisites: [[${l1}]]`,
      '',
      '## Track 02 — Deep Learning (`02-deep-learning`)',
      `1. [[${l3}|MLPs, Backpropagation & Optimization]] — prerequisites: [[${l2}]]`,
      '',
      '## Track 03 — Transformers (`03-transformers`)',
      `1. [[${l4}|Self-Attention, Positional Encoding & Transformer Blocks]] — prerequisites: [[${l3}]]`,
      '',
      '## Track 04 — Post-Training (`04-post-training`)',
      `1. [[${l5}|Supervised Fine-Tuning, RLHF & DPO]] — prerequisites: [[${l4}]]`,
      '',
      '## Track 05 — LLM Systems (`05-llm-systems`)',
      `1. [[${l6}|KV Cache, PagedAttention & Inference Serving]] — prerequisites: [[${l4}]], [[${l5}]]`,
      '',
      '## Study Companion',
      '- Learner preferences & misconceptions log: [[learner/profile|Learner Profile]]',
      `- Compiled wiki catalog: [[${folders.wiki}/index|Wiki Index]]`,
      '',
    ].join('\n'),
  };

  const lessons: ScaffoldFileSpec[] = [
    buildLessonStub({
      relPath: `${l1}.md`,
      title: 'Linear Regression, MSE & Gradient Descent',
      track: '01-classical-ml',
      order: 1,
      prereqs: [],
      tags: ['curriculum', 'classical-ml'],
      summary: 'Parametric prediction, least-squares objective, closed-form normal equations vs iterative gradient descent, and feature scaling.',
      intuitionPrompt: 'Why does minimizing squared residuals correspond to maximum likelihood under Gaussian noise, and how do outliers distort it?',
      mechanicsPrompt: 'Derive the gradient of MSE with respect to weights w and bias b, and trace how learning rate affects convergence.',
      toyCodePrompt: `Implement batch gradient descent for 1D and multi-feature linear regression in \`${folders.labs}/\` and compare against closed-form least squares.`,
      tradeoffsPrompt: 'Compare L1 vs L2 regularization, multicollinearity, feature scaling, and closed-form vs SGD at scale.',
    }),
    buildLessonStub({
      relPath: `${l2}.md`,
      title: 'Logistic Regression, Cross-Entropy & Calibration',
      track: '01-classical-ml',
      order: 2,
      prereqs: [l1],
      tags: ['curriculum', 'classical-ml'],
      summary: 'Binary and multiclass classification, sigmoid/softmax link functions, log-loss gradients, and probability calibration.',
      intuitionPrompt: 'Why use log-odds + sigmoid instead of fitting MSE directly to {0, 1} labels?',
      mechanicsPrompt: 'Show why binary cross-entropy yields the clean gradient (p - y) * x and generalize to softmax cross-entropy.',
      toyCodePrompt: `Fit a tiny logistic regression classifier in \`${folders.labs}/\` and inspect decision boundaries and calibration curves.`,
      tradeoffsPrompt: 'Precision/recall thresholds, class imbalance, calibration drift, and when simple linear baselines beat deep models.',
    }),
    buildLessonStub({
      relPath: `${l3}.md`,
      title: 'MLPs, Backpropagation & Optimization',
      track: '02-deep-learning',
      order: 1,
      prereqs: [l2],
      tags: ['curriculum', 'deep-learning'],
      summary: 'Nonlinear activations, computational graphs, reverse-mode autodiff, vanishing/exploding gradients, LayerNorm/Residual connections, and AdamW.',
      intuitionPrompt: 'Why do stacked linear layers collapse without nonlinearities, and why do residual connections stabilize deep networks?',
      mechanicsPrompt: 'Trace forward activations and backward vector-Jacobian products through a 2-layer MLP with ReLU/GELU and AdamW.',
      toyCodePrompt: `Build a minimal scalar or matrix autograd MLP in \`${folders.labs}/\` and verify gradients numerically with finite differences.`,
      tradeoffsPrompt: 'Batch size vs generalization, learning-rate warmup/cosine decay, weight decay decoupling, and mixed-precision stability.',
    }),
    buildLessonStub({
      relPath: `${l4}.md`,
      title: 'Self-Attention, Positional Encoding & Transformer Blocks',
      track: '03-transformers',
      order: 1,
      prereqs: [l3],
      tags: ['curriculum', 'transformers'],
      summary: 'Scaled dot-product attention, multi-head Q/K/V projections, causal masking, RoPE, pre-norm residual blocks, and FFN/SwiGLU layers.',
      intuitionPrompt: 'How does content-based routing via Q/K/V solve long-range dependency bottlenecks compared to RNNs?',
      mechanicsPrompt: 'Track exact tensor shapes [B, T, D] -> [B, H, T, d_k], explain the 1/sqrt(d_k) scaling, and trace causal masking.',
      toyCodePrompt: `Implement single-head and multi-head causal self-attention from scratch in \`${folders.labs}/\` and assert causality on perturbed future tokens.`,
      tradeoffsPrompt: 'Quadratic O(T^2) attention cost, MHA vs GQA/MQA, FlashAttention memory hierarchy, and context-length extrapolation.',
    }),
    buildLessonStub({
      relPath: `${l5}.md`,
      title: 'Supervised Fine-Tuning, RLHF & DPO',
      track: '04-post-training',
      order: 1,
      prereqs: [l4],
      tags: ['curriculum', 'post-training'],
      summary: 'Bridging base next-token predictors to helpful, verifiable assistants via SFT, LoRA, reward modeling, PPO/GRPO, and DPO.',
      intuitionPrompt: 'Why is pretraining alone insufficient for instruction following, and what does preference optimization change vs SFT?',
      mechanicsPrompt: 'Contrast SFT cross-entropy loss, RLHF KL-regularized reward maximization, and DPO implicit reward reparameterization.',
      toyCodePrompt: `Compute DPO preference loss on synthetic chosen/rejected log-probs in \`${folders.labs}/\` and observe sensitivity to beta.`,
      tradeoffsPrompt: 'Data quality vs quantity, reward hacking, catastrophic forgetting, LoRA rank/memory trade-offs, and eval harness design.',
    }),
    buildLessonStub({
      relPath: `${l6}.md`,
      title: 'KV Cache, PagedAttention & Inference Serving',
      track: '05-llm-systems',
      order: 1,
      prereqs: [l4, l5],
      tags: ['curriculum', 'llm-systems'],
      summary: 'Prefill vs decode bottlenecks, arithmetic intensity, KV cache memory math, continuous batching, prefix caching, and quantization.',
      intuitionPrompt: 'Why is prefill compute-bound while autoregressive decode is memory-bandwidth-bound?',
      mechanicsPrompt: 'Calculate KV cache bytes per token from layers, KV heads, head_dim, and dtype; trace paged block allocation.',
      toyCodePrompt: `Write a small KV-cache memory & throughput calculator in \`${folders.labs}/\` comparing MHA vs GQA and FP16 vs FP8/INT4.`,
      tradeoffsPrompt: 'TTFT vs ITL latency SLOs, chunked prefill, speculative decoding, prefix cache hit rates, and cost-per-million-tokens.',
    }),
  ];

  return {
    dirs: [
      `${c}/01-classical-ml`,
      `${c}/02-deep-learning`,
      `${c}/03-transformers`,
      `${c}/04-post-training`,
      `${c}/05-llm-systems`,
    ],
    files: [roadmap, ...lessons],
  };
}

function buildWikiIndex(folders: VaultKnowledgeFolders, today: string): string {
  return [
    '---',
    'type: wiki-index',
    `last_verified: ${today}`,
    '---',
    '',
    '# Wiki Index',
    '',
    'Content-oriented catalog of compiled wiki pages. Read this index first before searching raw sources.',
    '',
    '## Concepts',
    `<!-- Add compiled concept pages under ${folders.wiki}/concepts/ -->`,
    '',
    '## Entities',
    `<!-- Add models, frameworks, orgs, and benchmarks under ${folders.wiki}/entities/ -->`,
    '',
    '## Papers',
    `<!-- Add paper syntheses under ${folders.wiki}/papers/ with citations to ${folders.raw}/ -->`,
    '',
    '## Comparisons',
    `<!-- Add side-by-side trade-off syntheses under ${folders.wiki}/comparisons/ -->`,
    '',
    '## Curriculum Bridges',
    `- [[${folders.curriculum}/roadmap|Curriculum Roadmap]]`,
    '- [[learner/profile|Learner Profile]]',
    '',
  ].join('\n');
}

function buildWikiLog(preset: KnowledgeScaffoldPreset, today: string): string {
  return [
    '---',
    'type: wiki-log',
    '---',
    '',
    '# Wiki Log',
    '',
    'Append-only chronological audit trail of Knowledge Studio ingests, syntheses, and lint passes.',
    '',
    `## [${today}] scaffold | Initialized Knowledge Studio (${preset})`,
    '- Created starter folder hierarchy, vault brief, learner profile, curriculum roadmap, and wiki catalog.',
    '',
  ].join('\n');
}

export class NotesKnowledgeScaffoldService {
  private readonly docWorkspaces: DocWorkspaceService;
  private readonly notesVaultConfig: NotesVaultConfigService;
  private readonly logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
  private readonly now: () => Date;
  private notesSync: NotesSyncService | null = null;

  constructor(opts: NotesKnowledgeScaffoldServiceOptions) {
    this.docWorkspaces = opts.docWorkspaces;
    this.notesVaultConfig = opts.notesVaultConfig;
    this.logger = opts.logger;
    this.now = opts.now ?? (() => new Date());
  }

  attachSyncService(notesSync: NotesSyncService): void {
    this.notesSync = notesSync;
  }

  private requireNotesVaultRealRoot(vaultId: string): { vaultId: string; realRoot: string } {
    const ws = this.docWorkspaces.get(vaultId);
    if (!ws || ws.kind !== 'notes') {
      throw new DocWorkspaceNotFoundError(vaultId);
    }
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(ws.path);
    } catch {
      throw new DocWorkspaceNotFoundError(vaultId);
    }
    return { vaultId: ws.id, realRoot };
  }

  /**
   * Walks `relDir` segment-by-segment under `vaultRealRoot`, refusing symlinks
   * or non-directories and verifying `fs.realpathSync` containment at every
   * step. Creates missing segments with mode `0o755`. Returns `true` if the
   * final directory segment was newly created by this call.
   */
  private ensureContainedDirectory(vaultRealRoot: string, relDir: string): boolean {
    const check = validateVaultKnowledgeFolderPath(relDir, 'scaffold directory');
    if (!check.ok) {
      throw new KnowledgeScaffoldError(check.error, 'invalid', 400);
    }
    const segments = check.value.split('/');
    let current = vaultRealRoot;
    let leafCreated = false;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      const nextPath = path.join(current, seg);
      let stat: fs.Stats | null = null;
      try {
        stat = fs.lstatSync(nextPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw err;
        }
      }
      if (stat !== null) {
        if (stat.isSymbolicLink()) {
          throw new KnowledgeScaffoldError(
            `Refusing to traverse symbolic link directory "${segments.slice(0, i + 1).join('/')}".`,
            'forbidden',
            403,
          );
        }
        if (!stat.isDirectory()) {
          throw new KnowledgeScaffoldError(
            `Expected directory at "${segments.slice(0, i + 1).join('/')}", found an existing file.`,
            'conflict',
            409,
          );
        }
      } else {
        fs.mkdirSync(nextPath, { mode: 0o755 });
        if (i === segments.length - 1) {
          leafCreated = true;
        }
      }
      const realNext = fs.realpathSync(nextPath);
      if (!isContained(vaultRealRoot, realNext)) {
        throw new KnowledgeScaffoldError(
          `Directory "${segments.slice(0, i + 1).join('/')}" resolves outside the vault root.`,
          'forbidden',
          403,
        );
      }
      current = realNext;
    }
    return leafCreated;
  }

  /**
   * Creates `relPath` exclusively (`openNoFollow` + `O_CREAT | O_EXCL`) inside
   * `vaultRealRoot`. Never overwrites existing files; refuses symlinks or
   * path-escaping targets. Returns `'created'` or `'skipped'`.
   */
  private createStarterFileExclusive(
    vaultRealRoot: string,
    relPath: string,
    content: string,
  ): { status: 'created' | 'skipped'; absPath: string } {
    const normalized = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const parts = normalized.split('/');
    const fileName = parts[parts.length - 1] ?? '';
    const parentRel = parts.slice(0, -1).join('/');
    if (!fileName || fileName.startsWith('.') || fileName === '..') {
      throw new KnowledgeScaffoldError(`Unsafe starter file path "${relPath}".`, 'invalid', 400);
    }

    let parentReal = vaultRealRoot;
    if (parentRel) {
      this.ensureContainedDirectory(vaultRealRoot, parentRel);
      parentReal = fs.realpathSync(path.join(vaultRealRoot, parentRel));
      if (!isContained(vaultRealRoot, parentReal)) {
        throw new KnowledgeScaffoldError(
          `Parent directory for "${relPath}" resolves outside the vault root.`,
          'forbidden',
          403,
        );
      }
    }

    const targetAbs = path.join(parentReal, fileName);
    let existing: fs.Stats | null = null;
    try {
      existing = fs.lstatSync(targetAbs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }
    if (existing !== null) {
      if (existing.isSymbolicLink()) {
        throw new KnowledgeScaffoldError(
          `Refusing to touch symbolic link at "${relPath}".`,
          'forbidden',
          403,
        );
      }
      return { status: 'skipped', absPath: targetAbs };
    }

    let fd: number | null = null;
    try {
      fd = openNoFollow(
        targetAbs,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
        0o644,
      );
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') {
        return { status: 'skipped', absPath: targetAbs };
      }
      if (code === 'ELOOP') {
        throw new KnowledgeScaffoldError(
          `Refusing to write through symbolic link at "${relPath}".`,
          'forbidden',
          403,
        );
      }
      throw err;
    }

    const writtenReal = fs.realpathSync(targetAbs);
    if (!isContained(vaultRealRoot, writtenReal)) {
      throw new KnowledgeScaffoldError(
        `Created file "${relPath}" resolved outside the vault root.`,
        'forbidden',
        403,
      );
    }
    return { status: 'created', absPath: writtenReal };
  }

  /**
   * Phase-1 read-only preflight check: verifies that no existing ancestor or
   * target entry for any directory or file is a symbolic link or escapes
   * `vaultRealRoot`, and no ancestor of a target directory/file is an existing
   * non-directory file. Runs before any mkdir/write so a symlink anywhere in
   * the scaffold layout aborts cleanly with zero partial writes.
   */
  private preflightContainment(
    vaultRealRoot: string,
    requiredDirs: readonly string[],
    starterFiles: readonly ScaffoldFileSpec[],
  ): void {
    const checkSegments = (segments: readonly string[], leafMustBeDir: boolean): void => {
      let current = vaultRealRoot;
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i]!;
        const nextPath = path.join(current, seg);
        let stat: fs.Stats | null = null;
        try {
          stat = fs.lstatSync(nextPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
            return;
          }
          throw err;
        }
        const relSoFar = segments.slice(0, i + 1).join('/');
        if (stat.isSymbolicLink()) {
          throw new KnowledgeScaffoldError(
            `Refusing to traverse or write symbolic link at "${relSoFar}".`,
            'forbidden',
            403,
          );
        }
        const isLast = i === segments.length - 1;
        if ((!isLast || leafMustBeDir) && !stat.isDirectory()) {
          throw new KnowledgeScaffoldError(
            `Expected directory at "${relSoFar}", found an existing file.`,
            'conflict',
            409,
          );
        }
        const realNext = fs.realpathSync(nextPath);
        if (!isContained(vaultRealRoot, realNext)) {
          throw new KnowledgeScaffoldError(
            `Path "${relSoFar}" resolves outside the vault root.`,
            'forbidden',
            403,
          );
        }
        current = realNext;
      }
    };

    for (const relDir of requiredDirs) {
      const check = validateVaultKnowledgeFolderPath(relDir, 'scaffold directory');
      if (!check.ok) {
        throw new KnowledgeScaffoldError(check.error, 'invalid', 400);
      }
      checkSegments(check.value.split('/'), true);
    }

    for (const file of starterFiles) {
      const normalized = file.relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      const segments = normalized.split('/');
      const fileName = segments[segments.length - 1] ?? '';
      if (!fileName || fileName.startsWith('.') || fileName === '..') {
        throw new KnowledgeScaffoldError(`Unsafe starter file path "${file.relPath}".`, 'invalid', 400);
      }
      checkSegments(segments, false);
    }
  }

  async scaffoldVault(
    vaultId: string,
    input: ScaffoldKnowledgeVaultRequest,
  ): Promise<ScaffoldKnowledgeVaultResponse> {
    this.requireNotesVaultRealRoot(vaultId);

    const runUnderVaultLock = async (lockToken?: VaultWriteLockToken): Promise<ScaffoldKnowledgeVaultResponse> => {
      const { realRoot } = this.requireNotesVaultRealRoot(vaultId);
      const currentCfg = this.notesVaultConfig.getConfig(vaultId);

      if (input.enableKnowledgeConfig) {
        if (currentCfg.malformed) {
          throw new VaultConfigError(
            `Cannot enable Knowledge Studio in ${VAULT_CONFIG_REL_PATH}: file is malformed and read-only.`,
            'config_malformed',
            409,
            { currentVersion: currentCfg.version },
          );
        }
        if (currentCfg.readOnly || currentCfg.tier === 'refuse') {
          throw new VaultConfigError(
            `Cannot enable Knowledge Studio in ${VAULT_CONFIG_REL_PATH}: requires a newer PocketAgent.`,
            'config_unsupported_version',
            409,
            {
              currentVersion: currentCfg.version,
              requiredFormatVersion: currentCfg.requiredFormatVersion,
              requiredRelease: currentCfg.requiredRelease,
            },
          );
        }
        if (currentCfg.readOnlySections.includes('knowledge')) {
          throw new VaultConfigError(
            'Config section "knowledge" requires a newer PocketAgent and is read-only.',
            'section_unsupported_version',
            409,
            { section: 'knowledge' },
          );
        }
      }

      const normalizedKnowledge = normalizeVaultKnowledgeConfig(currentCfg.config.knowledge);
      const folders = normalizedKnowledge.folders;
      for (const key of VAULT_KNOWLEDGE_FOLDER_KEYS) {
        const check = validateVaultKnowledgeFolderPath(folders[key], `knowledge.folders.${key}`);
        if (!check.ok) {
          throw new KnowledgeScaffoldError(check.error, 'invalid', 400);
        }
      }

      const today = formatIsoDate(this.now());
      const curriculumSpecs = buildCurriculumSpecs(folders, input.preset);

      const requiredDirs: string[] = [
        folders.raw,
        folders.inbox,
        folders.wiki,
        `${folders.wiki}/concepts`,
        `${folders.wiki}/entities`,
        `${folders.wiki}/papers`,
        `${folders.wiki}/comparisons`,
        folders.curriculum,
        ...curriculumSpecs.dirs,
        folders.labs,
        'learner',
      ];

      const starterFiles: ScaffoldFileSpec[] = [
        { relPath: 'WORKSPACE.md', content: buildWorkspaceBrief(folders, input.preset) },
        { relPath: 'learner/profile.md', content: buildLearnerProfile(folders, input.preset) },
        ...curriculumSpecs.files,
        { relPath: `${folders.wiki}/index.md`, content: buildWikiIndex(folders, today) },
        { relPath: `${folders.wiki}/log.md`, content: buildWikiLog(input.preset, today) },
      ];

      const targetFileAbsPaths = starterFiles.map((f) => path.join(realRoot, f.relPath));

      const createdPaths: string[] = [];
      const skippedPaths: string[] = [];
      const createdFileRelPaths: string[] = [];

      await this.docWorkspaces.withFileMutationLocks(targetFileAbsPaths, vaultId, async () => {
        this.preflightContainment(realRoot, requiredDirs, starterFiles);

        for (const relDir of requiredDirs) {
          const created = this.ensureContainedDirectory(realRoot, relDir);
          if (created) {
            createdPaths.push(`${relDir}/`);
          } else {
            skippedPaths.push(`${relDir}/`);
          }
        }

        for (const file of starterFiles) {
          const res = this.createStarterFileExclusive(realRoot, file.relPath, file.content);
          if (res.status === 'created') {
            createdPaths.push(file.relPath);
            createdFileRelPaths.push(file.relPath);
            await this.docWorkspaces.recordMutationAfterWrite(
              {
                workspaceId: vaultId,
                relPath: file.relPath,
                existed: false,
                prevSha256: null,
                prevSize: 0,
              },
              res.absPath,
              'user',
            );
          } else {
            skippedPaths.push(file.relPath);
          }
        }
      });

      let configUpdated = false;
      if (input.enableKnowledgeConfig) {
        const knowledgePatch: Record<string, unknown> = {};
        const hadSection = currentCfg.config.knowledge !== undefined;
        if (!hadSection || !normalizedKnowledge.enabled) {
          knowledgePatch.enabled = true;
        }
        if (!hadSection || !this.notesVaultConfig.hasKnowledgeSectionKey(vaultId, 'folders')) {
          knowledgePatch.folders = folders;
        }
        if (!hadSection || !this.notesVaultConfig.hasKnowledgeSectionKey(vaultId, 'staleDays')) {
          knowledgePatch.staleDays = DEFAULT_VAULT_KNOWLEDGE_STALE_DAYS;
        }
        if (!hadSection || !this.notesVaultConfig.hasKnowledgeSectionKey(vaultId, 'sources')) {
          knowledgePatch.sources = buildStarterKnowledgeSources(input.preset);
        }

        if (Object.keys(knowledgePatch).length > 0) {
          const patchRes = await this.notesVaultConfig.patchConfig(
            vaultId,
            {
              baseVersion: currentCfg.version,
              patch: { knowledge: knowledgePatch },
            },
            { skipSyncLock: true },
          );
          configUpdated = !patchRes.unchanged;
        }
      }

      if (createdPaths.length > 0) {
        this.docWorkspaces.publishWorkspaceEvent(vaultId, {
          type: 'tree_changed',
          vaultId,
          changedAt: Date.now(),
        });
      }

      let commitSha: string | null = null;
      const stagePaths = [...createdFileRelPaths, ...(configUpdated ? [VAULT_CONFIG_REL_PATH] : [])];
      if (this.notesSync && stagePaths.length > 0) {
        commitSha = await this.notesSync.commitScopedPaths(
          vaultId,
          stagePaths,
          `Scaffold Knowledge Studio (${input.preset})`,
          lockToken,
          { allowVaultConfig: configUpdated },
        );
      }

      this.logger?.info?.(
        {
          vaultId,
          preset: input.preset,
          createdCount: createdPaths.length,
          skippedCount: skippedPaths.length,
          configUpdated,
          committed: commitSha !== null,
        },
        'Knowledge Studio vault scaffold completed',
      );

      return {
        ok: true,
        vaultId,
        preset: input.preset,
        createdPaths,
        skippedPaths,
        configUpdated,
        commitSha,
      };
    };

    if (this.notesSync) {
      return this.notesSync.withVaultWriteLock(vaultId, (lockToken) => runUnderVaultLock(lockToken));
    }
    return runUnderVaultLock();
  }
}
