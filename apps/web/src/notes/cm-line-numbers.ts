import { type Extension } from '@codemirror/state';
import {
  GutterMarker,
  highlightActiveLineGutter,
  lineNumbers,
  lineNumberWidgetMarker,
} from '@codemirror/view';

class BlockLineNumberMarker extends GutterMarker {
  constructor(readonly lineNumberText: string) {
    super();
  }

  override eq(other: GutterMarker): boolean {
    return (
      other instanceof BlockLineNumberMarker &&
      other.lineNumberText === this.lineNumberText
    );
  }

  override toDOM(): Node {
    return document.createTextNode(this.lineNumberText);
  }
}

/**
 * Left-column line-number gutter shared by Desktop Live Preview and Source modes.
 *
 * In Live Preview, collapsed multi-line/block replacement widgets (`block.to > block.from`,
 * e.g. frontmatter, fenced code blocks, tables, math blocks, and standalone embeds) keep
 * their starting 1-based document line number in the gutter, while active-editing preview
 * widgets (`block.to === block.from`, `side: 1`) are skipped so they never duplicate the
 * line number already shown on the source line above them.
 */
export function noteLineNumbersExtension(): Extension {
  return [
    lineNumbers(),
    highlightActiveLineGutter(),
    lineNumberWidgetMarker.of((view, _widget, block) => {
      if (block.to <= block.from) return null;
      const pos = Math.max(0, Math.min(block.from, view.state.doc.length));
      const lineNo = view.state.doc.lineAt(pos).number;
      return new BlockLineNumberMarker(String(lineNo));
    }),
  ];
}

export { BlockLineNumberMarker };
