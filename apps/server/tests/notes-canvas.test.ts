import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  addCanvasEdge,
  addCanvasFileNode,
  addCanvasGroupNode,
  addCanvasLinkNode,
  addCanvasTextNode,
  buildNewCanvasPath,
  computeCanvasBounds,
  computeCanvasEdgeGeometry,
  createNewCanvasContent,
  deleteCanvasEdge,
  deleteCanvasNode,
  isCanvasPath,
  isSafeCanvasUrl,
  moveCanvasNode,
  parseCanvasDocument,
  resizeCanvasNode,
  resolveCanvasColor,
  serializeCanvasDocument,
  stripCanvasExtension,
  updateCanvasEdge,
  updateCanvasNode,
} from '@pocketagent/protocol';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'canvas');

function readFixture(name: string): string {
  return fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
}

describe('PA-210: JSON Canvas 1.0 parser, serializer, and edit primitives', () => {
  it('recognizes .canvas paths and strips extension cleanly', () => {
    expect(isCanvasPath('Boards/Arch.canvas')).toBe(true);
    expect(isCanvasPath('DASHBOARD.CANVAS')).toBe(true);
    expect(isCanvasPath('Notes/Arch.canvas.md')).toBe(false);
    expect(isCanvasPath('Notes/Arch.md')).toBe(false);
    expect(stripCanvasExtension('Boards/Arch.canvas')).toBe('Boards/Arch');
  });

  it('parses Obsidian native compact-tab fixture with all 4 node types, edges, and unknown keys', () => {
    const raw = readFixture('obsidian-compact-full.canvas');
    const parsed = parseCanvasDocument(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.format.style).toBe('obsidian-compact');
    expect(parsed.format.indent).toBe('\t');
    expect(parsed.format.colonSpace).toBe(false);
    expect(parsed.format.trailingNewline).toBe(false);
    expect(parsed.document.nodes).toHaveLength(5);
    expect(parsed.document.edges).toHaveLength(2);
    expect(parsed.document.metadata).toEqual({ version: '1.0-custom', author: 'obsidian' });

    const group = parsed.document.nodes[0]!;
    expect(group.type).toBe('group');
    expect(group.customGroupMeta).toEqual({ owner: 'platform' });

    const textNode = parsed.document.nodes[1]!;
    expect(textNode.type).toBe('text');
    expect(textNode.styleAttributes).toEqual({ border: 'dashed' });

    const edge0 = parsed.document.edges[0]!;
    expect(edge0.edgePluginFlag).toBe(true);

    // No-op save is strictly byte-identical
    expect(serializeCanvasDocument(parsed)).toBe(raw);
    expect(serializeCanvasDocument(parsed, parsed.document)).toBe(raw);
  });

  it('produces byte-identical no-op saves across pretty-tab, 2-space, minified, CRLF, and empty {} files', () => {
    for (const fixtureName of [
      'obsidian-compact-full.canvas',
      'pretty-tab-unknown-keys.canvas',
      'jsoncanvas-spec-2space.canvas',
    ]) {
      const raw = readFixture(fixtureName);
      const parsed = parseCanvasDocument(raw);
      expect(parsed.ok, fixtureName).toBe(true);
      if (!parsed.ok) continue;
      expect(serializeCanvasDocument(parsed), fixtureName).toBe(raw);
    }

    const minified = '{"nodes":[{"id":"n1","type":"text","text":"Hi","x":0,"y":0,"width":100,"height":80}],"edges":[]}';
    const parsedMin = parseCanvasDocument(minified);
    expect(parsedMin.ok).toBe(true);
    if (parsedMin.ok) {
      expect(parsedMin.format.style).toBe('minified');
      expect(serializeCanvasDocument(parsedMin)).toBe(minified);
    }

    const crlf = '{\r\n\t"nodes":[],\r\n\t"edges":[]\r\n}\r\n';
    const parsedCrlf = parseCanvasDocument(crlf);
    expect(parsedCrlf.ok).toBe(true);
    if (parsedCrlf.ok) {
      expect(parsedCrlf.format.lineEnding).toBe('\r\n');
      expect(parsedCrlf.format.trailingNewline).toBe(true);
      expect(serializeCanvasDocument(parsedCrlf)).toBe(crlf);
    }

    const emptyRoot = '{}';
    const parsedEmpty = parseCanvasDocument(emptyRoot);
    expect(parsedEmpty.ok).toBe(true);
    if (parsedEmpty.ok) {
      expect(parsedEmpty.document.nodes).toEqual([]);
      expect(parsedEmpty.document.edges).toEqual([]);
      expect(serializeCanvasDocument(parsedEmpty)).toBe(emptyRoot);
    }
  });

  it('preserves formatting, key order, and unknown keys on root, nodes, and edges after edits', () => {
    const raw = readFixture('obsidian-compact-full.canvas');
    const parsed = parseCanvasDocument(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    // Move one node and edit its text
    let next = moveCanvasNode(parsed.document, 'a1b2c3d4e5f60001', -300, -120);
    next = updateCanvasNode(next, 'a1b2c3d4e5f60001', { text: '# Updated Title' });

    const serialized = serializeCanvasDocument(parsed, next);
    // Formatting stays Obsidian compact-tab (no colon space, tab indent, no trailing newline)
    expect(serialized.startsWith('{\n\t"nodes":[\n\t\t{')).toBe(true);
    expect(serialized.endsWith('\n')).toBe(false);
    // Untouched group line is literally identical
    const origGroupLine = raw.split('\n')[2]!;
    const newGroupLine = serialized.split('\n')[2]!;
    expect(newGroupLine).toBe(origGroupLine);

    // Reparse and verify all unknown keys survived
    const reparsed = parseCanvasDocument(serialized);
    expect(reparsed.ok).toBe(true);
    if (!reparsed.ok) return;
    expect(reparsed.document.metadata).toEqual({ version: '1.0-custom', author: 'obsidian' });
    const editedNode = reparsed.document.nodes.find((n) => n.id === 'a1b2c3d4e5f60001');
    expect(editedNode).toBeDefined();
    expect(editedNode?.x).toBe(-300);
    expect(editedNode?.y).toBe(-120);
    expect((editedNode as { text: string }).text).toBe('# Updated Title');
    expect(editedNode?.styleAttributes).toEqual({ border: 'dashed' });
    // Key order of edited node matches original key order
    expect(Object.keys(editedNode!)).toEqual(parsed.format.nodeKeyOrders['a1b2c3d4e5f60001']);
    expect(reparsed.document.edges[0]?.edgePluginFlag).toBe(true);
  });

  it('preserves root key order and indentation on pretty-tab and 2-space files after edits', () => {
    const rawTab = readFixture('pretty-tab-unknown-keys.canvas');
    const parsedTab = parseCanvasDocument(rawTab);
    expect(parsedTab.ok).toBe(true);
    if (!parsedTab.ok) return;

    const moved = resizeCanvasNode(parsedTab.document, 'node-alpha', {
      x: 10,
      y: 20,
      width: 300,
      height: 150,
    });
    const savedTab = serializeCanvasDocument(parsedTab, moved);
    expect(savedTab.endsWith('\n')).toBe(true);
    // `metadata` stayed first on root!
    expect(savedTab.indexOf('"metadata"')).toBeLessThan(savedTab.indexOf('"nodes"'));
    // Original node key order (id, x, y, width, height, type, text, color, unknownPluginKey) preserved
    const reTab = parseCanvasDocument(savedTab);
    expect(reTab.ok).toBe(true);
    if (reTab.ok) {
      expect(Object.keys(reTab.document.nodes[0]!)).toEqual([
        'id',
        'x',
        'y',
        'width',
        'height',
        'type',
        'text',
        'color',
        'unknownPluginKey',
      ]);
      expect(reTab.document.nodes[0]?.unknownPluginKey).toBe(42);
      expect(reTab.document.edges[0]?.customWeight).toBe(2);
    }

    const raw2 = readFixture('jsoncanvas-spec-2space.canvas');
    const parsed2 = parseCanvasDocument(raw2);
    expect(parsed2.ok).toBe(true);
    if (!parsed2.ok) return;
    const edited2 = updateCanvasEdge(parsed2.document, 'c0123456789abcde', { label: 'docs' });
    const saved2 = serializeCanvasDocument(parsed2, edited2);
    expect(saved2).toContain('\n  "nodes": [\n    {');
    expect(saved2).toContain('"label": "docs"');
  });

  it('supports adding text/file/link/group nodes, connecting edges, and cascading delete', () => {
    const initial = parseCanvasDocument(createNewCanvasContent());
    expect(initial.ok).toBe(true);
    if (!initial.ok) return;

    const r1 = addCanvasTextNode(initial.document, { x: 0, y: 0, text: 'Hello' });
    const r2 = addCanvasFileNode(r1.document, { x: 340, y: 0, file: 'Notes/Spec.md', subpath: 'Overview' });
    expect(r2.node.subpath).toBe('#Overview');
    const r3 = addCanvasLinkNode(r2.document, { x: 0, y: 220, url: 'https://example.com' });
    const r4 = addCanvasGroupNode(r3.document, { x: -40, y: -40, width: 760, height: 420, label: 'Cluster' });
    // Group inserted at index 0 so it sits behind regular cards
    expect(r4.document.nodes[0]?.id).toBe(r4.node.id);

    const r5 = addCanvasEdge(r4.document, {
      fromNode: r1.node.id,
      fromSide: 'right',
      toNode: r2.node.id,
      toSide: 'left',
      label: 'links to',
    });
    expect(r5.document.edges).toHaveLength(1);
    expect(r5.edge.id).toMatch(/^[0-9a-f]{16}$/);

    // Deleting a node removes its attached edges too
    const afterDelete = deleteCanvasNode(r5.document, r1.node.id);
    expect(afterDelete.nodes.some((n) => n.id === r1.node.id)).toBe(false);
    expect(afterDelete.edges).toHaveLength(0);

    // Deleting an edge directly leaves nodes intact
    const afterEdgeDel = deleteCanvasEdge(r5.document, r5.edge.id);
    expect(afterEdgeDel.edges).toHaveLength(0);
    expect(afterEdgeDel.nodes).toHaveLength(4);

    // New canvas serializes in Obsidian tab-indented format with no PocketAgent stamp
    const serialized = serializeCanvasDocument(initial, r5.document);
    expect(serialized).not.toContain('pa-');
    expect(serialized).not.toContain('formatVersion');
    expect(serialized).toContain('\t"nodes":[');
  });

  it('rejects corrupt JSON, invalid structures, and enforces size/node/edge caps', () => {
    const rBadJson = parseCanvasDocument('{ "nodes": [BROKEN }');
    expect(rBadJson.ok).toBe(false);
    if (!rBadJson.ok) expect(rBadJson.errorCode).toBe('invalid_json');

    const rBadRoot = parseCanvasDocument('["not", "an", "object"]');
    expect(rBadRoot.ok).toBe(false);
    if (!rBadRoot.ok) expect(rBadRoot.errorCode).toBe('invalid_root');

    const rBadNodes = parseCanvasDocument('{"nodes": "oops"}');
    expect(rBadNodes.ok).toBe(false);
    if (!rBadNodes.ok) expect(rBadNodes.errorCode).toBe('invalid_nodes');

    const rMissingCoord = parseCanvasDocument('{"nodes":[{"id":"1","type":"text","text":"x","x":0,"y":0,"width":"bad","height":10}]}');
    expect(rMissingCoord.ok).toBe(false);
    if (!rMissingCoord.ok) expect(rMissingCoord.errorCode).toBe('invalid_nodes');

    const rBadEdges = parseCanvasDocument('{"nodes":[],"edges":[{"id":"e1","fromNode":"a","toNode":"b","fromSide":"diagonal"}]}');
    expect(rBadEdges.ok).toBe(false);
    if (!rBadEdges.ok) expect(rBadEdges.errorCode).toBe('invalid_edges');

    const rTooLarge = parseCanvasDocument('{"nodes":[],"edges":[]}', { maxBytes: 10 });
    expect(rTooLarge.ok).toBe(false);
    if (!rTooLarge.ok) expect(rTooLarge.errorCode).toBe('too_large');

    const manyNodes = JSON.stringify({
      nodes: Array.from({ length: 5 }, (_, i) => ({
        id: `n${i}`,
        type: 'text',
        text: '',
        x: 0,
        y: 0,
        width: 100,
        height: 100,
      })),
      edges: [],
    });
    const rTooManyNodes = parseCanvasDocument(manyNodes, { maxNodes: 3 });
    expect(rTooManyNodes.ok).toBe(false);
    if (!rTooManyNodes.ok) expect(rTooManyNodes.errorCode).toBe('too_many_nodes');

    const manyEdges = JSON.stringify({
      nodes: [],
      edges: Array.from({ length: 4 }, (_, i) => ({ id: `e${i}`, fromNode: 'a', toNode: 'b' })),
    });
    const rTooManyEdges = parseCanvasDocument(manyEdges, { maxEdges: 2 });
    expect(rTooManyEdges.ok).toBe(false);
    if (!rTooManyEdges.ok) expect(rTooManyEdges.errorCode).toBe('too_many_edges');
  });

  it('validates colors, safe URLs, paths, bounds, and edge geometry', () => {
    expect(resolveCanvasColor('1')?.label).toBe('Red');
    expect(resolveCanvasColor('6')?.label).toBe('Purple');
    expect(resolveCanvasColor('#3b82f6')?.stroke).toBe('#3b82f6');
    expect(resolveCanvasColor('url(https://evil.example/x)')).toBeNull();
    expect(resolveCanvasColor('javascript:alert(1)')).toBeNull();
    // Prototype properties must never match `CANVAS_COLOR_PRESETS`
    for (const protoKey of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
      expect(resolveCanvasColor(protoKey), protoKey).toBeNull();
    }

    // Prototype-key node and edge IDs must serialize safely without throwing
    const protoIdCanvas = JSON.stringify({
      nodes: [
        { id: 'constructor', type: 'text', text: 'A', x: 0, y: 0, width: 120, height: 80, color: 'toString' },
        { id: '__proto__', type: 'text', text: 'B', x: 200, y: 0, width: 120, height: 80, color: 'constructor' },
      ],
      edges: [
        { id: 'valueOf', fromNode: 'constructor', toNode: '__proto__', color: 'hasOwnProperty' },
      ],
    });
    const parsedProto = parseCanvasDocument(protoIdCanvas);
    expect(parsedProto.ok).toBe(true);
    if (parsedProto.ok) {
      const moved = moveCanvasNode(parsedProto.document, 'constructor', 50, 60);
      expect(() => serializeCanvasDocument(parsedProto, moved)).not.toThrow();
    }

    expect(isSafeCanvasUrl('https://jsoncanvas.org/')).toBe(true);
    expect(isSafeCanvasUrl('http://localhost:3000/test')).toBe(true);
    expect(isSafeCanvasUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeCanvasUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeCanvasUrl('file:///etc/passwd')).toBe(false);

    expect(buildNewCanvasPath({ folder: 'Diagrams', customName: 'Arch' })).toBe('Diagrams/Arch.canvas');
    expect(
      buildNewCanvasPath({
        folder: 'Diagrams',
        customName: 'Arch.canvas',
        existingPaths: ['Diagrams/Arch.canvas'],
      }),
    ).toBe('Diagrams/Arch 2.canvas');
    expect(buildNewCanvasPath({ existingPaths: ['Untitled.canvas'] })).toBe('Untitled 2.canvas');

    const n1 = { id: '1', type: 'text', text: 'A', x: 0, y: 0, width: 200, height: 100 };
    const n2 = { id: '2', type: 'text', text: 'B', x: 400, y: 0, width: 200, height: 100 };
    const bounds = computeCanvasBounds({ nodes: [n1, n2], edges: [] });
    expect(bounds).toEqual({ minX: 0, minY: 0, maxX: 600, maxY: 100, width: 600, height: 100 });

    // Auto-inferred sides & default ends (`fromEnd: none`, `toEnd: arrow`)
    const geom = computeCanvasEdgeGeometry(n1, n2, {});
    expect(geom.fromSide).toBe('right');
    expect(geom.toSide).toBe('left');
    expect(geom.fromEnd).toBe('none');
    expect(geom.toEnd).toBe('arrow');
    expect(geom.toArrowPath).not.toBeNull();
    expect(geom.fromArrowPath).toBeNull();
    expect(geom.labelPoint.x).toBeCloseTo(300, 1);
    expect(geom.labelPoint.y).toBeCloseTo(50, 1);
  });

  it('survives real filesystem write and reload with byte-identical no-op check', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-canvas-test-'));
    try {
      const raw = readFixture('obsidian-compact-full.canvas');
      const file = path.join(tmpDir, 'Board.canvas');
      fs.writeFileSync(file, raw, 'utf8');
      const disk = fs.readFileSync(file, 'utf8');
      const parsed = parseCanvasDocument(disk);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(serializeCanvasDocument(parsed)).toBe(raw);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
