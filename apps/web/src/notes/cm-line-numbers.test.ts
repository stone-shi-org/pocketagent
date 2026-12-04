import { Compartment, EditorState } from '@codemirror/state';
import {
  WidgetType,
  gutterLineClass,
  lineNumberWidgetMarker,
  type BlockInfo,
  type EditorView,
} from '@codemirror/view';
import { describe, expect, it } from 'vitest';
import { BlockLineNumberMarker, noteLineNumbersExtension } from './cm-line-numbers.js';
import { livePreviewContextField, livePreviewDecorationsExtension } from './cm-live-preview.js';

class DummyWidget extends WidgetType {
  override toDOM(): HTMLElement {
    return {} as HTMLElement;
  }
}

function makeBlock(from: number, to: number): BlockInfo {
  return { from, to, length: to - from, top: 0, height: 24, bottom: 24 } as BlockInfo;
}

describe('noteLineNumbersExtension', () => {
  const sampleDoc = [
    '---',
    'title: Example',
    '---',
    '',
    '# Heading',
    '',
    '```ts',
    'const x = 1;',
    '```',
    '',
    'Tail paragraph.',
  ].join('\n');

  it('registers active-line gutter highlighting across selection moves', () => {
    const state = EditorState.create({
      doc: sampleDoc,
      selection: { anchor: sampleDoc.indexOf('# Heading') },
      extensions: [noteLineNumbersExtension()],
    });

    const activeMarks: Array<{ from: number; elementClass: string }> = [];
    for (const set of state.facet(gutterLineClass)) {
      const iter = set.iter();
      while (iter.value) {
        activeMarks.push({ from: iter.from, elementClass: iter.value.elementClass });
        iter.next();
      }
    }

    expect(activeMarks).toEqual([
      { from: state.doc.line(5).from, elementClass: 'cm-activeLineGutter' },
    ]);

    const moved = state.update({ selection: { anchor: sampleDoc.indexOf('Tail paragraph.') } }).state;
    const movedMarks: number[] = [];
    for (const set of moved.facet(gutterLineClass)) {
      const iter = set.iter();
      while (iter.value) {
        movedMarks.push(iter.from);
        iter.next();
      }
    }
    expect(movedMarks).toEqual([moved.doc.line(11).from]);
  });

  it('numbers collapsed block replacement widgets by start line and skips zero-length preview widgets', () => {
    const modeCompartment = new Compartment();
    const state = EditorState.create({
      doc: sampleDoc,
      extensions: [
        noteLineNumbersExtension(),
        livePreviewContextField.init(() => ({
          vaultId: 'v1',
          sourcePath: 'Note.md',
          entries: [],
          aliasesByPath: new Map(),
          embeddedNotes: new Map(),
          resolveDownloadUrl: (p) => p,
          onNavigateNote: () => undefined,
          onCreateNote: () => undefined,
          onSelectTag: () => undefined,
        })),
        modeCompartment.of(livePreviewDecorationsExtension()),
      ],
    });

    const handlers = state.facet(lineNumberWidgetMarker);
    expect(handlers.length).toBe(1);
    const handler = handlers[0]!;
    const mockView = { state } as unknown as EditorView;
    const dummyWidget = new DummyWidget();

    // Frontmatter block spans lines 1..3 -> gutter shows "1"
    const fmMarker = handler(mockView, dummyWidget, makeBlock(0, state.doc.line(3).to));
    expect(fmMarker).toBeInstanceOf(BlockLineNumberMarker);
    expect((fmMarker as BlockLineNumberMarker).lineNumberText).toBe('1');

    // Fenced code block spans lines 7..9 -> gutter shows "7"
    const codeMarker = handler(
      mockView,
      dummyWidget,
      makeBlock(state.doc.line(7).from, state.doc.line(9).to),
    );
    expect(codeMarker).toBeInstanceOf(BlockLineNumberMarker);
    expect((codeMarker as BlockLineNumberMarker).lineNumberText).toBe('7');

    // Preview widget placed below an active math/embed line has block.from === block.to -> skipped
    const previewPos = state.doc.line(11).to;
    expect(handler(mockView, dummyWidget, makeBlock(previewPos, previewPos))).toBeNull();

    // Switching from Live mode to Source mode via Compartment preserves the line-number gutter facets.
    const sourceState = state.update({
      effects: modeCompartment.reconfigure([]),
    }).state;
    expect(sourceState.facet(lineNumberWidgetMarker).length).toBe(1);
    expect(sourceState.facet(gutterLineClass).length).toBeGreaterThan(0);
  });

  it('compares BlockLineNumberMarker instances by displayed line number', () => {
    const a = new BlockLineNumberMarker('12');
    const b = new BlockLineNumberMarker('12');
    const c = new BlockLineNumberMarker('13');
    expect(a.eq(b)).toBe(true);
    expect(a.eq(c)).toBe(false);
  });
});
