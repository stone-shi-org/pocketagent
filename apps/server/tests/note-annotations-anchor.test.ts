import { describe, expect, it } from 'vitest';
import {
  ANNOTATION_TOMBSTONE_RETENTION_MS,
  compactExpiredAnnotationTombstones,
  findExactOrCollapsedQuoteMatch,
  findMatchAllOccurrences,
  generateUlid,
  isValidUlid,
  MAX_MATCH_ALL_OCCURRENCES,
  mergeAnnotationInkFiles,
  mergeAnnotationSidecars,
  NoteAnnotation,
  normalizeCreateNoteAnnotationInput,
  normalizeUpdateNoteAnnotationInput,
  partitionAnnotationSpans,
  reanchorAnnotation,
  resolveAnnotationsForNote,
  serializeAnnotationSidecar,
  serializeNoteAnnotation,
  type NoteAnnotation as NoteAnnotationType,
  type PlainTextIndex,
  type ResolvedSpanInput,
} from '@pocketagent/protocol';

const ULID_1 = '01J00000000000000000000001';
const ULID_2 = '01J00000000000000000000002';
const ULID_3 = '01J00000000000000000000003';
const ULID_4 = '01J00000000000000000000004';
const ULID_10 = '01J00000000000000000000010';
const ULID_11 = '01J00000000000000000000011';

function makeAnnotation(overrides: Partial<NoteAnnotationType> = {}): NoteAnnotationType {
  return {
    id: ULID_1,
    kind: 'highlight',
    anchorType: 'text',
    color: 'yellow',
    calloutStyle: null,
    displayMode: 'popover',
    matchAll: false,
    title: null,
    body: '',
    quote: {
      exact: 'consistent hashing',
      prefix: '',
      suffix: '',
    },
    startOffset: 0,
    endOffset: 18,
    headingAnchor: null,
    targetRef: null,
    source: 'user',
    createdAt: '2026-12-08T10:00:00.000Z',
    updatedAt: '2026-12-08T10:00:00.000Z',
    ...overrides,
  };
}

describe('note annotations anchoring engine (ported from IQB IN-105)', () => {
  describe('3-tier re-anchoring cascade', () => {
    it('uses Tier 1 O(1) exact offset match when untouched', () => {
      const text = 'Intro paragraph. Consistent hashing distributes keys evenly across nodes.';
      const start = text.indexOf('Consistent hashing');
      const end = start + 'Consistent hashing'.length;
      const index: PlainTextIndex = { fullText: text, headings: [] };

      const res = reanchorAnnotation(index, {
        quoteExact: 'Consistent hashing',
        quotePrefix: 'Intro paragraph. ',
        quoteSuffix: ' distributes keys',
        startOffset: start,
        endOffset: end,
      });

      expect(res.status).toBe('exact_offset');
      expect(res.tier).toBe(1);
      expect(res.start).toBe(start);
      expect(res.end).toBe(end);
      expect(res.similarity).toBe(1);
    });

    it('uses Tier 2 context scoring to disambiguate duplicate occurrences after edits', () => {
      const original =
        'Section A discusses consistent hashing with virtual nodes. ' +
        'Section B discusses consistent hashing with bounded loads.';
      const targetStart = original.indexOf('consistent hashing', 40);
      const quote = 'consistent hashing';

      // Insert a 30-char preamble at the top so Tier 1 fails.
      const edited = 'NEW UPDATED HEADER PREAMBLE!! ' + original;
      const index: PlainTextIndex = {
        fullText: edited,
        headings: [
          { id: 'sec-a', text: 'Section A', level: 2, start: 30, end: 39, sectionEnd: 88 },
          { id: 'sec-b', text: 'Section B', level: 2, start: 88, end: 97, sectionEnd: edited.length },
        ],
      };

      const res = reanchorAnnotation(index, {
        quoteExact: quote,
        quotePrefix: original.slice(targetStart - 20, targetStart),
        quoteSuffix: original.slice(targetStart + quote.length, targetStart + quote.length + 20),
        startOffset: targetStart,
        endOffset: targetStart + quote.length,
        headingAnchor: 'sec-b',
      });

      const expectedStart = edited.lastIndexOf(quote);
      expect(res.status).toBe('context_matched');
      expect(res.tier).toBe(2);
      expect(res.start).toBe(expectedStart);
      expect(res.end).toBe(expectedStart + quote.length);
    });

    it('uses headingAnchor bonus and proximity tie-breaker when context strings are empty', () => {
      const text = 'Alpha: token bucket. Beta: token bucket. Gamma: token bucket.';
      const betaIdx = text.indexOf('token bucket', 15);
      const gammaIdx = text.indexOf('token bucket', 35);
      const index: PlainTextIndex = {
        fullText: text,
        headings: [
          { id: 'alpha', text: 'Alpha', level: 2, start: 0, end: 5, sectionEnd: 21 },
          { id: 'beta', text: 'Beta', level: 2, start: 21, end: 25, sectionEnd: 41 },
          { id: 'gamma', text: 'Gamma', level: 2, start: 41, end: 46, sectionEnd: text.length },
        ],
      };

      const byHeading = reanchorAnnotation(index, {
        quoteExact: 'token bucket',
        startOffset: 0,
        endOffset: 12,
        headingAnchor: 'gamma',
      });
      expect(byHeading.tier).toBe(2);
      expect(byHeading.start).toBe(gammaIdx);

      const byProximity = reanchorAnnotation(index, {
        quoteExact: 'token bucket',
        startOffset: betaIdx - 2,
        endOffset: betaIdx + 10,
        headingAnchor: null,
      });
      expect(byProximity.tier).toBe(2);
      expect(byProximity.start).toBe(betaIdx);
    });

    it('supports Tier 2 whitespace-collapsed fallback and findExactOrCollapsedQuoteMatch', () => {
      const edited = 'Preface. Distributed   consensus   algorithms\nensure safety across replicas.';
      const index: PlainTextIndex = { fullText: edited, headings: [] };
      const res = reanchorAnnotation(index, {
        quoteExact: 'Distributed consensus algorithms ensure safety',
        quotePrefix: 'Preface. ',
        quoteSuffix: ' across replicas.',
        startOffset: 0,
        endOffset: 46,
      });

      expect(res.status).toBe('context_matched');
      expect(res.tier).toBe(2);
      expect(edited.slice(res.start, res.end)).toBe(
        'Distributed   consensus   algorithms\nensure safety',
      );

      const exactCheck = findExactOrCollapsedQuoteMatch(
        index,
        'Distributed consensus algorithms ensure safety',
      );
      expect(exactCheck).toEqual({
        start: res.start,
        end: res.end,
        matchedText: 'Distributed   consensus   algorithms\nensure safety',
      });
      expect(findExactOrCollapsedQuoteMatch(index, 'nonexistent fuzzy text here')).toBeNull();
    });

    it('uses Tier 3 bounded fuzzy match for quotes >= 20 chars with >= 0.85 similarity', () => {
      const quote = 'Replication lag increases tail read latency under heavy write load';
      const edited =
        'Overview\n' +
        'Storage Engine\n' +
        'Replication lag increases tail read latencies under heavy write loads in practice.';
      const index: PlainTextIndex = {
        fullText: edited,
        headings: [
          { id: 'overview', text: 'Overview', level: 2, start: 0, end: 8, sectionEnd: 9 },
          {
            id: 'storage-engine',
            text: 'Storage Engine',
            level: 2,
            start: 9,
            end: 23,
            sectionEnd: edited.length,
          },
        ],
      };

      const res = reanchorAnnotation(index, {
        quoteExact: quote,
        startOffset: 15,
        endOffset: 15 + quote.length,
        headingAnchor: 'storage-engine',
      });

      expect(res.status).toBe('fuzzy_matched');
      expect(res.tier).toBe(3);
      expect(res.similarity).toBeGreaterThanOrEqual(0.85);
      expect(res.matchedText).toContain('Replication lag increases tail read latencies');
    });

    it('does not fuzzy-match short quotes (< 20 chars) or low-similarity passages, returning orphaned', () => {
      const index: PlainTextIndex = {
        fullText: 'Completely rewritten paragraph about unrelated caching queues.',
        headings: [],
      };

      const shortRes = reanchorAnnotation(index, {
        quoteExact: 'consistnt hash', // 14 chars (< 20)
        startOffset: 0,
        endOffset: 14,
      });
      expect(shortRes.status).toBe('orphaned');
      expect(shortRes.tier).toBe(0);

      const divergedRes = reanchorAnnotation(index, {
        quoteExact: 'Two-phase commit coordinates atomic transactions across shards.',
        startOffset: 0,
        endOffset: 63,
      });
      expect(divergedRes.status).toBe('orphaned');
      expect(divergedRes.tier).toBe(0);
    });
  });

  describe('matchAll occurrence finder', () => {
    it('matches case-insensitively with word boundaries, skips primary, headings, and <pre>', () => {
      const h2 = 'RPC Overview';
      const p1 = 'Use RPC for internal calls. Never confuse rpc with myRPC or RPCs. ';
      const pre = 'rpc_call();\nrpc("demo");\n';
      const p2 = 'Another RPC endpoint here.';
      const fullText = `${h2}${p1}${pre}${p2}`;

      const h2End = h2.length;
      const p1Start = h2End;
      const preStart = p1Start + p1.length;
      const preEnd = preStart + pre.length;

      const index: PlainTextIndex = {
        fullText,
        headings: [
          { id: 'rpc-overview', text: h2, level: 2, start: 0, end: h2End, sectionEnd: fullText.length },
        ],
        runs: [
          { start: 0, end: h2End, inHeading: true, inPre: false },
          { start: h2End, end: preStart, inHeading: false, inPre: false },
          { start: preStart, end: preEnd, inHeading: false, inPre: true },
          { start: preEnd, end: fullText.length, inHeading: false, inPre: false },
        ],
      };

      const primaryStart = fullText.indexOf('RPC', p1Start);
      const primaryRange = { start: primaryStart, end: primaryStart + 3 };

      const hits = findMatchAllOccurrences(
        index,
        makeAnnotation({
          kind: 'callout',
          matchAll: true,
          quote: { exact: 'RPC', prefix: '', suffix: '' },
        }),
        primaryRange,
      );

      const matchedSubstrings = hits.map((h) => fullText.slice(h.start, h.end));
      expect(matchedSubstrings).toEqual(['rpc', 'RPC']);
      expect(hits[0]!.start).toBe(fullText.indexOf('rpc with', p1Start));
      expect(hits[1]!.start).toBe(fullText.indexOf('RPC endpoint', preEnd));
    });

    it('allows <pre> matches when primary itself is inside <pre> and handles non-alnum edge terms like C++', () => {
      const p1 = 'Code sample: ';
      const pre = 'C++ is fast; c++ templates rock.';
      const p2 = ' Compare C++ vs Rust.';
      const fullText = `${p1}${pre}${p2}`;
      const preStart = p1.length;
      const preEnd = preStart + pre.length;

      const index: PlainTextIndex = {
        fullText,
        headings: [],
        runs: [
          { start: 0, end: preStart, inHeading: false, inPre: false },
          { start: preStart, end: preEnd, inHeading: false, inPre: true },
          { start: preEnd, end: fullText.length, inHeading: false, inPre: false },
        ],
      };

      const primaryStart = preStart;
      const hits = findMatchAllOccurrences(
        index,
        makeAnnotation({
          kind: 'callout',
          matchAll: true,
          quote: { exact: 'C++', prefix: '', suffix: '' },
        }),
        { start: primaryStart, end: primaryStart + 3 },
      );

      expect(hits.map((h) => fullText.slice(h.start, h.end))).toEqual(['c++', 'C++']);
    });

    it('caps secondary occurrences at 50', () => {
      const chunks = Array.from({ length: 70 }, () => 'shard').join(' ');
      const index: PlainTextIndex = { fullText: chunks, headings: [] };
      const hits = findMatchAllOccurrences(
        index,
        makeAnnotation({
          kind: 'callout',
          matchAll: true,
          quote: { exact: 'shard', prefix: '', suffix: '' },
        }),
        { start: 0, end: 5 },
      );

      expect(hits).toHaveLength(MAX_MATCH_ALL_OCCURRENCES);
      expect(MAX_MATCH_ALL_OCCURRENCES).toBe(50);
    });
  });

  describe('sweep-line overlap partitioner', () => {
    it('splits overlapping and nested ranges into disjoint atomic intervals with exact precedence', () => {
      const spans: ResolvedSpanInput[] = [
        {
          annotationId: ULID_1,
          kind: 'highlight',
          color: 'yellow',
          calloutStyle: null,
          displayMode: 'popover',
          isSecondary: false,
          start: 0,
          end: 20,
          createdAtMs: 1000,
        },
        {
          annotationId: ULID_2,
          kind: 'remark',
          color: 'blue',
          calloutStyle: null,
          displayMode: 'popover',
          isSecondary: false,
          start: 5,
          end: 15,
          createdAtMs: 2000,
        },
        {
          annotationId: ULID_3,
          kind: 'callout',
          color: 'purple',
          calloutStyle: 'definition',
          displayMode: 'popover',
          isSecondary: true,
          start: 10,
          end: 25,
          createdAtMs: 3000,
        },
        {
          annotationId: ULID_4,
          kind: 'callout',
          color: 'green',
          calloutStyle: 'note',
          displayMode: 'inline',
          isSecondary: false,
          start: 12,
          end: 14,
          createdAtMs: 500,
        },
      ];

      const partitioned = partitionAnnotationSpans(spans);

      expect(partitioned).toEqual([
        {
          start: 0,
          end: 5,
          annIds: [ULID_1],
          primaryId: ULID_1,
          primaryKind: 'highlight',
          primaryColor: 'yellow',
          primaryIsSecondary: false,
        },
        {
          start: 5,
          end: 10,
          annIds: [ULID_2, ULID_1],
          primaryId: ULID_2,
          primaryKind: 'remark',
          primaryColor: 'blue',
          primaryIsSecondary: false,
        },
        {
          start: 10,
          end: 12,
          annIds: [ULID_3, ULID_2, ULID_1],
          primaryId: ULID_3,
          primaryKind: 'callout',
          primaryColor: 'purple',
          primaryIsSecondary: true,
        },
        {
          start: 12,
          end: 14,
          annIds: [ULID_4, ULID_3, ULID_2, ULID_1],
          primaryId: ULID_4,
          primaryKind: 'callout',
          primaryColor: 'green',
          primaryIsSecondary: false,
        },
        {
          start: 14,
          end: 15,
          annIds: [ULID_3, ULID_2, ULID_1],
          primaryId: ULID_3,
          primaryKind: 'callout',
          primaryColor: 'purple',
          primaryIsSecondary: true,
        },
        {
          start: 15,
          end: 20,
          annIds: [ULID_3, ULID_1],
          primaryId: ULID_3,
          primaryKind: 'callout',
          primaryColor: 'purple',
          primaryIsSecondary: true,
        },
        {
          start: 20,
          end: 25,
          annIds: [ULID_3],
          primaryId: ULID_3,
          primaryKind: 'callout',
          primaryColor: 'purple',
          primaryIsSecondary: true,
        },
      ]);
    });

    it('breaks ties by newest first when kind and primary/secondary match', () => {
      const partitioned = partitionAnnotationSpans([
        {
          annotationId: ULID_10,
          kind: 'remark',
          color: 'yellow',
          calloutStyle: null,
          displayMode: 'popover',
          isSecondary: false,
          start: 0,
          end: 10,
          createdAtMs: 1_000,
        },
        {
          annotationId: ULID_11,
          kind: 'remark',
          color: 'pink',
          calloutStyle: null,
          displayMode: 'popover',
          isSecondary: false,
          start: 0,
          end: 10,
          createdAtMs: 5_000,
        },
      ]);

      expect(partitioned).toHaveLength(1);
      expect(partitioned[0]!.primaryId).toBe(ULID_11);
      expect(partitioned[0]!.primaryColor).toBe('pink');
      expect(partitioned[0]!.annIds).toEqual([ULID_11, ULID_10]);
    });

    it('resolves mixed matched, matchAll, orphaned, and tombstoned annotations in resolveAnnotationsForNote', () => {
      const text = 'Primary WAL write. Secondary wal mention here.';
      const index: PlainTextIndex = { fullText: text, headings: [] };
      const anns = [
        makeAnnotation({
          id: ULID_1,
          kind: 'callout',
          calloutStyle: 'definition',
          displayMode: 'inline',
          matchAll: true,
          body: 'Write-ahead log',
          quote: { exact: 'WAL', prefix: '', suffix: '' },
          startOffset: text.indexOf('WAL'),
          endOffset: text.indexOf('WAL') + 3,
        }),
        makeAnnotation({
          id: ULID_2,
          kind: 'highlight',
          quote: { exact: 'missing phrase that vanished', prefix: '', suffix: '' },
          startOffset: 0,
          endOffset: 28,
        }),
        makeAnnotation({
          id: ULID_3,
          kind: 'highlight',
          quote: { exact: 'Primary', prefix: '', suffix: '' },
          startOffset: 0,
          endOffset: 7,
          deleted: true,
        }),
      ];

      const result = resolveAnnotationsForNote(index, anns);
      expect(result.resolved).toHaveLength(1);
      expect(result.resolved[0]!.secondaryMatches).toHaveLength(1);
      expect(result.orphaned.map((a) => a.id)).toEqual([ULID_2]);
      expect(result.spans).toHaveLength(2);
      expect(result.spans[0]!.primaryIsSecondary).toBe(false);
      expect(result.spans[1]!.primaryIsSecondary).toBe(true);
    });
  });
});

describe('note annotations schemas, ULIDs, coercions, serialization & pure merge', () => {
  it('generates valid, strictly monotonic sortable ULIDs within the same millisecond', () => {
    const fixedMs = 1_765_000_000_000;
    const ids = Array.from({ length: 20 }, () => generateUlid(fixedMs));
    for (const id of ids) {
      expect(isValidUlid(id)).toBe(true);
      expect(id).toHaveLength(26);
    }
    const sorted = [...ids].sort();
    expect(ids).toEqual(sorted);
    expect(new Set(ids).size).toBe(20);
  });

  it('enforces IQB coercions and caps on create & update', () => {
    // Callout defaults calloutStyle -> 'definition' and honors inline + matchAll on eligible quotes.
    const c1 = normalizeCreateNoteAnnotationInput({
      kind: 'callout',
      body: 'Write-ahead log',
      displayMode: 'inline',
      matchAll: true,
      quote: { exact: 'WAL' },
    });
    expect(c1.ok).toBe(true);
    if (c1.ok) {
      expect(c1.value.calloutStyle).toBe('definition');
      expect(c1.value.displayMode).toBe('inline');
      expect(c1.value.matchAll).toBe(true);
    }

    // Highlight coerces calloutStyle -> null, displayMode -> 'popover', matchAll -> false.
    const h1 = normalizeCreateNoteAnnotationInput({
      kind: 'highlight',
      calloutStyle: 'warning',
      displayMode: 'inline',
      matchAll: true,
      quote: { exact: 'WAL' },
    });
    expect(h1.ok).toBe(true);
    if (h1.ok) {
      expect(h1.value.calloutStyle).toBeNull();
      expect(h1.value.displayMode).toBe('popover');
      expect(h1.value.matchAll).toBe(false);
    }

    // matchAll coerced false for 1-char, >80-char, or multi-line callout quotes.
    for (const badQuote of ['A', 'x'.repeat(81), 'line1\nline2']) {
      const r = normalizeCreateNoteAnnotationInput({
        kind: 'callout',
        body: 'Explanation',
        matchAll: true,
        quote: { exact: badQuote },
      });
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.value.matchAll).toBe(false);
    }

    // Body required for remark and callout.
    expect(
      normalizeCreateNoteAnnotationInput({ kind: 'remark', body: '   ', quote: { exact: 'foo' } }).ok,
    ).toBe(false);
    expect(
      normalizeCreateNoteAnnotationInput({ kind: 'callout', quote: { exact: 'foo' } }).ok,
    ).toBe(false);

    // Length caps enforced: title > 160, body > 20_000, quote.exact > 4_000, prefix/suffix > 120.
    expect(
      normalizeCreateNoteAnnotationInput({
        kind: 'highlight',
        title: 't'.repeat(161),
        quote: { exact: 'ok' },
      }).ok,
    ).toBe(false);
    expect(
      normalizeCreateNoteAnnotationInput({
        kind: 'remark',
        body: 'b'.repeat(20_001),
        quote: { exact: 'ok' },
      }).ok,
    ).toBe(false);
    expect(
      normalizeCreateNoteAnnotationInput({
        kind: 'highlight',
        quote: { exact: 'q'.repeat(4_001) },
      }).ok,
    ).toBe(false);
    expect(
      normalizeCreateNoteAnnotationInput({
        kind: 'highlight',
        quote: { exact: 'ok', prefix: 'p'.repeat(121) },
      }).ok,
    ).toBe(false);

    // Ink is accepted by NoteAnnotation schema, but rejected by API normalization until 5/5.
    const inkRecord = makeAnnotation({
      kind: 'ink',
      anchorType: 'image',
      targetRef: 'diagram.png',
      quote: { exact: '', prefix: '', suffix: '' },
    });
    expect(NoteAnnotation.safeParse(inkRecord).success).toBe(true);

    const apiInk = normalizeCreateNoteAnnotationInput({
      kind: 'ink',
      anchorType: 'image',
      targetRef: 'diagram.png',
    });
    expect(apiInk).toEqual({
      ok: false,
      code: 'unsupported_kind',
      message: expect.any(String),
    });

    // Update coercions: converting callout -> remark strips calloutStyle, forces popover, disables matchAll.
    const existingCallout = makeAnnotation({
      kind: 'callout',
      calloutStyle: 'tip',
      displayMode: 'inline',
      matchAll: true,
      body: 'Details',
      quote: { exact: 'WAL', prefix: '', suffix: '' },
    });
    const patched = normalizeUpdateNoteAnnotationInput(existingCallout, { kind: 'remark' });
    expect(patched.ok).toBe(true);
    if (patched.ok) {
      expect(patched.value.calloutStyle).toBeNull();
      expect(patched.value.displayMode).toBe('popover');
      expect(patched.value.matchAll).toBe(false);
    }
  });

  it('produces byte-stable round-trip serialization sorted by id with stable key order', () => {
    const a2 = makeAnnotation({ id: ULID_2, color: 'green', chatId: 'chat-1' });
    const a1 = makeAnnotation({ id: ULID_1, color: 'blue', aiModel: 'gpt-5' });
    const first = serializeAnnotationSidecar({
      version: 1,
      note: 'Topics/Distributed.md',
      annotations: [a2, a1],
    });
    // Re-parse with scrambled key order and reversed array order -> identical bytes.
    const parsed = JSON.parse(first) as { version: 1; note: string; annotations: NoteAnnotationType[] };
    const second = serializeAnnotationSidecar({
      version: parsed.version,
      note: parsed.note,
      annotations: [parsed.annotations[1]!, parsed.annotations[0]!],
    });
    expect(second).toBe(first);
    expect(parsed.annotations.map((a) => a.id)).toEqual([ULID_1, ULID_2]);
    expect(first.endsWith('\n')).toBe(true);
  });

  it('compacts tombstones older than 30 days while retaining recent tombstones', () => {
    const now = Date.parse('2026-12-11T00:00:00.000Z');
    const expiredTs = new Date(now - ANNOTATION_TOMBSTONE_RETENTION_MS - 1_000).toISOString();
    const freshTs = new Date(now - ANNOTATION_TOMBSTONE_RETENTION_MS + 60_000).toISOString();

    const list = [
      makeAnnotation({ id: ULID_1, deleted: true, updatedAt: expiredTs }),
      makeAnnotation({ id: ULID_2, deleted: true, updatedAt: freshTs }),
      makeAnnotation({ id: ULID_3, updatedAt: expiredTs }),
    ];
    const compacted = compactExpiredAnnotationTombstones(list, now);
    expect(compacted.map((a) => a.id)).toEqual([ULID_2, ULID_3]);
  });

  it('merges sidecars deterministically: union, newer updatedAt, tie-breaker, tombstone vs edit, invalid JSON fail-safe', () => {
    const note = 'Arch.md';
    const baseAnn = makeAnnotation({
      id: ULID_1,
      body: 'base',
      kind: 'remark',
      updatedAt: '2026-12-01T10:00:00.000Z',
    });
    const baseRaw = serializeAnnotationSidecar({ version: 1, note, annotations: [baseAnn] });

    // Union + same-id newer wins + exact tie lexicographically larger record wins
    const oursEdited = makeAnnotation({
      id: ULID_1,
      kind: 'remark',
      body: 'ours newer',
      updatedAt: '2026-12-02T12:00:00.000Z',
    });
    const theirsOlder = makeAnnotation({
      id: ULID_1,
      kind: 'remark',
      body: 'theirs older',
      updatedAt: '2026-12-02T11:00:00.000Z',
    });
    const oursOnly = makeAnnotation({ id: ULID_2, color: 'green' });
    const theirsOnly = makeAnnotation({ id: ULID_3, color: 'pink' });

    const tieA = makeAnnotation({
      id: ULID_4,
      kind: 'remark',
      body: 'AAA',
      updatedAt: '2026-12-03T00:00:00.000Z',
    });
    const tieB = makeAnnotation({
      id: ULID_4,
      kind: 'remark',
      body: 'ZZZ',
      updatedAt: '2026-12-03T00:00:00.000Z',
    });
    const expectedTieWinner =
      serializeNoteAnnotation(tieA) >= serializeNoteAnnotation(tieB) ? tieA : tieB;

    const oursRaw = serializeAnnotationSidecar({
      version: 1,
      note,
      annotations: [oursEdited, oursOnly, tieA],
    });
    const theirsRaw = serializeAnnotationSidecar({
      version: 1,
      note,
      annotations: [theirsOlder, theirsOnly, tieB],
    });

    const mergeNowMs = Date.parse('2026-12-06T00:00:00.000Z');
    const m1 = mergeAnnotationSidecars({ oursRaw, theirsRaw, baseRaw, noteRelPath: note, nowMs: mergeNowMs });
    const m2 = mergeAnnotationSidecars({
      oursRaw: theirsRaw,
      theirsRaw: oursRaw,
      baseRaw,
      noteRelPath: note,
      nowMs: mergeNowMs,
    });
    expect(m1.ok).toBe(true);
    expect(m2.ok).toBe(true);
    if (m1.ok && m2.ok) {
      // Commutative: swapping ours/theirs yields byte-identical output!
      expect(m1.serialized).toBe(m2.serialized);
      expect(m1.sidecar.annotations.map((a) => a.id)).toEqual([ULID_1, ULID_2, ULID_3, ULID_4]);
      expect(m1.sidecar.annotations.find((a) => a.id === ULID_1)?.body).toBe('ours newer');
      expect(m1.sidecar.annotations.find((a) => a.id === ULID_4)?.body).toBe(expectedTieWinner.body);
    }

    // Tombstone vs edit: newer timestamp wins in both directions.
    const tombNewer = makeAnnotation({
      id: ULID_1,
      kind: 'remark',
      body: 'base',
      deleted: true,
      updatedAt: '2026-12-05T10:00:00.000Z',
    });
    const editOlder = makeAnnotation({
      id: ULID_1,
      kind: 'remark',
      body: 'edited earlier',
      updatedAt: '2026-12-05T09:00:00.000Z',
    });
    const editNewer = makeAnnotation({
      id: ULID_1,
      kind: 'remark',
      body: 'edited later',
      updatedAt: '2026-12-05T11:00:00.000Z',
    });

    const tombWins = mergeAnnotationSidecars({
      oursRaw: serializeAnnotationSidecar({ version: 1, note, annotations: [tombNewer] }),
      theirsRaw: serializeAnnotationSidecar({ version: 1, note, annotations: [editOlder] }),
      baseRaw,
      noteRelPath: note,
      nowMs: mergeNowMs,
    });
    expect(tombWins.ok).toBe(true);
    if (tombWins.ok) {
      expect(tombWins.sidecar.annotations[0]?.deleted).toBe(true);
    }

    const editWins = mergeAnnotationSidecars({
      oursRaw: serializeAnnotationSidecar({ version: 1, note, annotations: [tombNewer] }),
      theirsRaw: serializeAnnotationSidecar({ version: 1, note, annotations: [editNewer] }),
      baseRaw,
      noteRelPath: note,
      nowMs: mergeNowMs,
    });
    expect(editWins.ok).toBe(true);
    if (editWins.ok) {
      expect(editWins.sidecar.annotations[0]?.deleted).toBeUndefined();
      expect(editWins.sidecar.annotations[0]?.body).toBe('edited later');
    }

    // Invalid JSON or newer schema version -> fails safe.
    expect(
      mergeAnnotationSidecars({ oursRaw: '{broken', theirsRaw, baseRaw, noteRelPath: note }).ok,
    ).toBe(false);
    expect(
      mergeAnnotationSidecars({
        oursRaw: JSON.stringify({ version: 2, note, annotations: [] }),
        theirsRaw,
        baseRaw,
        noteRelPath: note,
      }).ok,
    ).toBe(false);

    // Ink file merge: valid merges deterministically, invalid fails safe.
    const inkOld = JSON.stringify({
      version: 1,
      mode: 'sketch_card',
      refWidth: 400,
      refHeight: 300,
      strokes: [],
      updatedAt: '2026-12-01T00:00:00.000Z',
    });
    const inkNew = JSON.stringify({
      version: 1,
      mode: 'sketch_card',
      refWidth: 400,
      refHeight: 300,
      strokes: [
        { id: 's1', tool: 'pen', color: '#ff0000', width: 2, opacity: 1, points: [[0.1, 0.2, 0.5]] },
      ],
      updatedAt: '2026-12-02T00:00:00.000Z',
    });
    const inkMerged = mergeAnnotationInkFiles({ oursRaw: inkOld, theirsRaw: inkNew });
    expect(inkMerged.ok).toBe(true);
    if (inkMerged.ok) {
      expect(JSON.parse(inkMerged.serialized).strokes).toHaveLength(1);
    }
    expect(mergeAnnotationInkFiles({ oursRaw: '{bad', theirsRaw: inkNew }).ok).toBe(false);
  });
});
