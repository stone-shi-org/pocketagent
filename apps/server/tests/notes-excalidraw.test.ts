import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildNewExcalidrawFilename,
  buildNewExcalidrawPath,
  compressExcalidrawJson,
  computeExcalidrawSceneSignature,
  createNewExcalidrawContent,
  decompressExcalidrawJson,
  DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG,
  EXCALIDRAW_COMPRESS_CHUNK_SIZE,
  hasExcalidrawFrontmatter,
  isExcalidrawPath,
  mergeExcalidrawSceneForSave,
  parseExcalidrawDocument,
  serializeExcalidrawDocument,
  type ObsidianExcalidrawConfig,
} from '@pocketagent/protocol';
import { readObsidianExcalidrawConfig } from '../src/notes/obsidian-config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'excalidraw');

function readFixture(name: string): string {
  return fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
}

describe('Excalidraw v2.29.4 parser, serializer, and round-trip (PA-209)', () => {
  it('parses verbatim upstream v2.29.4 compressed-json fixture', () => {
    const raw = readFixture('v2-29-4-compressed.excalidraw.md');
    expect(hasExcalidrawFrontmatter(raw)).toBe(true);
    expect(isExcalidrawPath('Excalidraw/v2-29-4-compressed.excalidraw.md')).toBe(true);

    const parsed = parseExcalidrawDocument(raw, { filePath: 'v2-29-4-compressed.excalidraw.md' });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.format).toBe('markdown');
    expect(parsed.encoding).toBe('compressed-json');
    expect(parsed.scene.type).toBe('excalidraw');
    expect(parsed.scene.version).toBe(2);
    expect(parsed.scene.elements).toHaveLength(2);
    expect(parsed.scene.elements[0]?.id).toBe('fixture-0');
    expect(parsed.scene.elements[1]?.link).toBe('[[Links/Árvíztűrő 测试|Alias]]');
    expect(parsed.headerPrefix).toContain('User Markdown retained.');
  });

  it('parses verbatim upstream v2.29.4 uncompressed plain json fixture', () => {
    const raw = readFixture('v2-29-4-uncompressed.excalidraw.md');
    const parsed = parseExcalidrawDocument(raw, { filePath: 'v2-29-4-uncompressed.excalidraw.md' });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.format).toBe('markdown');
    expect(parsed.encoding).toBe('json');
    expect(parsed.scene.elements).toHaveLength(2);
    expect((parsed.scene.elements[0]?.customData as Record<string, unknown>)?.fixture).toBe(true);
    expect(parsed.headerPrefix).toContain('tags: [automation-fixture]');
    expect(parsed.headerPrefix).toContain('User Markdown retained.');
  });

  it('parses rich v2.29.4 drawing with Text Elements, Element Links, Embedded Files, and line-wrapped compressed-json', () => {
    const raw = readFixture('v2-29-4-rich-with-text-and-embeds.excalidraw.md');
    const parsed = parseExcalidrawDocument(raw, {
      filePath: 'Excalidraw/v2-29-4-rich-with-text-and-embeds.excalidraw.md',
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.encoding).toBe('compressed-json');
    expect(parsed.headerPrefix).toContain('author: stone');
    expect(parsed.headerPrefix).toContain('# Notes');
    expect(parsed.headerPrefix).toContain('Custom back-of-card section that must survive edits.');
    expect(parsed.textElements).toEqual([
      { id: 'txt00001', rawText: 'System Architecture\nPhase 2' },
    ]);
    expect(parsed.elementLinks).toEqual({
      rect0001: '[[Architecture/Overview]]',
    });
    expect(parsed.embeddedFiles).toEqual([
      { kind: 'equation', fileId: 'eqhash0002', latex: 'E = mc^2' },
      {
        kind: 'wikilink',
        fileId: 'filehash01',
        target: 'Assets/diagram-logo.png',
        colorMapRaw: '{"#000000":"#111111"}',
      },
      {
        kind: 'hyperlink',
        fileId: 'linkhash03',
        url: 'https://excalidraw.com/example.png',
      },
    ]);
  });

  it('parses plain .excalidraw JSON files and preserves unknown keys', () => {
    const raw = readFixture('plain-drawing.excalidraw');
    expect(isExcalidrawPath('Sketches/plain-drawing.excalidraw')).toBe(true);
    const parsed = parseExcalidrawDocument(raw, { filePath: 'plain-drawing.excalidraw' });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.format).toBe('json');
    expect(parsed.encoding).toBe('plain-excalidraw');
    expect(parsed.scene.elements).toHaveLength(2);
    expect(parsed.scene.elements[0]?.customPluginField).toBe('keep-me');
    expect(parsed.scene.appState.unknownFutureAppKey).toEqual({ nested: 42 });
  });

  it('guarantees byte-identical no-edit detection via stable scene signature', () => {
    const raw = readFixture('v2-29-4-rich-with-text-and-embeds.excalidraw.md');
    const parsed = parseExcalidrawDocument(raw, { filePath: 'arch.excalidraw.md' });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const initialSig = computeExcalidrawSceneSignature(parsed.scene, parsed.embeddedFiles);

    // Simulate Excalidraw's initial onChange callback adding transient UI appState fields
    // and touching versionNonce without any semantic change.
    const mergedNoOp = mergeExcalidrawSceneForSave(
      parsed.scene,
      parsed.scene.elements.map((el) => ({ ...el, versionNonce: 999999 })),
      {
        ...parsed.scene.appState,
        collaborators: new Map(),
        selectedElementIds: { rect0001: true },
        cursorButton: 'up',
        width: 1200,
        height: 800,
      },
      {},
      {
        isMarkdownFormat: true,
        embeddedFileIds: new Set(parsed.embeddedFiles.map((e) => e.fileId)),
      },
    );

    const afterMountSig = computeExcalidrawSceneSignature(mergedNoOp, parsed.embeddedFiles);
    expect(afterMountSig).toBe(initialSig);
    // Because signatures match, the view never calls saveNote — file on disk stays byte-identical.
  });

  it('preserves encoding, frontmatter, user sections, unknown element/appState keys, and Embedded Files across edits', () => {
    const raw = readFixture('v2-29-4-rich-with-text-and-embeds.excalidraw.md');
    const parsed = parseExcalidrawDocument(raw, { filePath: 'arch.excalidraw.md' });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    // Simulate Excalidraw editing text and adding a rectangle, while dropping unknown keys like `customData` and `obsidianCustomState`.
    const strippedFromExcalidraw = parsed.scene.elements.map((el) => {
      if (el.id === 'rect0001') {
        const { customData: _dropped, hasTextLink: _dropped2, ...rest } = el;
        return { ...rest, x: 55 };
      }
      if (el.id === 'txt00001') {
        return {
          ...el,
          text: 'Updated Architecture',
          originalText: 'Updated Architecture',
        };
      }
      return { ...el };
    });

    const embeddedIdSet = new Set(parsed.embeddedFiles.map((e) => e.fileId));
    const merged = mergeExcalidrawSceneForSave(
      parsed.scene,
      strippedFromExcalidraw,
      { viewBackgroundColor: '#fafafa', gridSize: 20, selectedElementIds: { rect0001: true } },
      { filehash01: { id: 'filehash01', dataURL: 'data:image/png;base64,AAAA', mimeType: 'image/png' } },
      { isMarkdownFormat: true, embeddedFileIds: embeddedIdSet },
    );

    const saved = serializeExcalidrawDocument(parsed, {
      scene: merged,
      embeddedFiles: parsed.embeddedFiles,
    });

    // Must remain compressed-json (never silently flip encoding) and have no PA stamp.
    expect(saved).toContain('```compressed-json\n');
    expect(saved).not.toContain('```json\n');
    expect(saved).not.toContain('pa-');
    // Must preserve frontmatter & user markdown verbatim.
    expect(saved.startsWith(parsed.headerPrefix)).toBe(true);
    // Must regenerate Text Elements with updated text.
    expect(saved).toContain('Updated Architecture ^txt00001');
    // Must keep Embedded Files including colorMap, equation, and hyperlink.
    expect(saved).toContain('filehash01: [[Assets/diagram-logo.png]] {"#000000":"#111111"}');
    expect(saved).toContain('eqhash0002: $$E = mc^2$$');
    expect(saved).toContain('linkhash03: https://excalidraw.com/example.png');

    // Re-parse saved document and verify unknown element + appState keys survived and scene.files stayed empty.
    const reparsed = parseExcalidrawDocument(saved, { filePath: 'arch.excalidraw.md' });
    expect(reparsed.ok).toBe(true);
    if (!reparsed.ok) return;

    expect(reparsed.encoding).toBe('compressed-json');
    expect(reparsed.scene.elements[0]?.x).toBe(55);
    expect(reparsed.scene.elements[0]?.customData).toEqual({ obsidianTag: 'core-box' });
    expect(reparsed.scene.elements[0]?.hasTextLink).toBe(false);
    expect(reparsed.scene.appState.obsidianCustomState).toEqual({ pinnedPen: 3 });
    expect(reparsed.scene.appState.viewBackgroundColor).toBe('#fafafa');
    // Transient UI keys must not pollute saved appState.
    expect(reparsed.scene.appState.selectedElementIds).toBeUndefined();
    // Vault-embedded images must not leak base64 into .excalidraw.md scene.files.
    expect(reparsed.scene.files).toEqual({});
  });

  it('keeps uncompressed plain json .excalidraw.md files uncompressed on save', () => {
    const raw = readFixture('v2-29-4-uncompressed.excalidraw.md');
    const parsed = parseExcalidrawDocument(raw, { filePath: 'plain.excalidraw.md' });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const updatedScene = {
      ...parsed.scene,
      elements: parsed.scene.elements.map((el) => (el.id === 'fixture-0' ? { ...el, width: 250 } : el)),
    };
    const saved = serializeExcalidrawDocument(parsed, { scene: updatedScene });

    expect(saved).toContain('```json\n');
    expect(saved).not.toContain('```compressed-json');
    expect(saved).toContain('User Markdown retained.');

    const reparsed = parseExcalidrawDocument(saved, { filePath: 'plain.excalidraw.md' });
    expect(reparsed.ok).toBe(true);
    if (!reparsed.ok) return;
    expect(reparsed.encoding).toBe('json');
    expect(reparsed.scene.elements[0]?.width).toBe(250);
  });

  it('keeps plain .excalidraw files as plain JSON and preserves unknown keys on save', () => {
    const raw = readFixture('plain-drawing.excalidraw');
    const parsed = parseExcalidrawDocument(raw, { filePath: 'plain-drawing.excalidraw' });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const merged = mergeExcalidrawSceneForSave(
      parsed.scene,
      parsed.scene.elements.map((el) => {
        const { customPluginField: _drop, ...rest } = el;
        return { ...rest, y: 99 };
      }),
      { viewBackgroundColor: '#111111' },
      {},
      { isMarkdownFormat: false },
    );
    const saved = serializeExcalidrawDocument(parsed, { scene: merged });
    const reparsed = parseExcalidrawDocument(saved, { filePath: 'plain-drawing.excalidraw' });
    expect(reparsed.ok).toBe(true);
    if (!reparsed.ok) return;

    expect(reparsed.encoding).toBe('plain-excalidraw');
    expect(reparsed.scene.elements[0]?.y).toBe(99);
    expect(reparsed.scene.elements[0]?.customPluginField).toBe('keep-me');
    expect(reparsed.scene.appState.unknownFutureAppKey).toEqual({ nested: 42 });
  });

  it('wraps compressed-json lines at 256 characters separated by blank lines (v2.29.4 compress)', () => {
    const payload = JSON.stringify({
      type: 'excalidraw',
      version: 2,
      elements: Array.from({ length: 40 }, (_, i) => ({
        id: `el-${i}-${'x'.repeat(20)}`,
        type: 'rectangle',
        x: i * 17.3,
        y: i * 29.7,
        width: 100 + i,
        height: 50 + i,
      })),
      appState: { viewBackgroundColor: '#ffffff' },
      files: {},
    });

    const compressed = compressExcalidrawJson(payload);
    expect(compressed).toContain('\n\n');
    const chunks = compressed.split('\n\n');
    expect(chunks.length).toBeGreaterThan(1);
    for (let i = 0; i < chunks.length - 1; i++) {
      expect(chunks[i]!.length).toBe(EXCALIDRAW_COMPRESS_CHUNK_SIZE);
    }
    const back = decompressExcalidrawJson(compressed);
    expect(back.ok).toBe(true);
    if (back.ok) {
      expect(back.json).toBe(payload);
    }
  });

  it('rejects corrupt drawing blocks cleanly without throwing', () => {
    const missing = '---\nexcalidraw-plugin: parsed\n---\n\n# Just markdown\n';
    const rMissing = parseExcalidrawDocument(missing, { filePath: 'broken.excalidraw.md' });
    expect(rMissing.ok).toBe(false);
    if (!rMissing.ok) expect(rMissing.errorCode).toBe('missing_drawing');

    const badCompressed = [
      '---',
      'excalidraw-plugin: parsed',
      '---',
      '%%',
      '## Drawing',
      '```compressed-json',
      '!!!not-valid-base64!!!',
      '```',
      '%%',
    ].join('\n');
    const rBadComp = parseExcalidrawDocument(badCompressed, { filePath: 'bad.excalidraw.md' });
    expect(rBadComp.ok).toBe(false);
    if (!rBadComp.ok) expect(rBadComp.errorCode).toBe('corrupt_compression');

    const badJson = [
      '---',
      'excalidraw-plugin: parsed',
      '---',
      '%%',
      '## Drawing',
      '```json',
      '{ "type": "excalidraw", "elements": [BROKEN }',
      '```',
      '%%',
    ].join('\n');
    const rBadJson = parseExcalidrawDocument(badJson, { filePath: 'badjson.excalidraw.md' });
    expect(rBadJson.ok).toBe(false);
    if (!rBadJson.ok) expect(rBadJson.errorCode).toBe('corrupt_json');

    const missingElements = JSON.stringify({ type: 'excalidraw', version: 2 });
    const rNoEls = parseExcalidrawDocument(missingElements, { filePath: 'noels.excalidraw' });
    expect(rNoEls.ok).toBe(false);
    if (!rNoEls.ok) expect(rNoEls.errorCode).toBe('invalid_scene');
  });

  it('enforces raw size cap, decompressed size cap, and element count cap on load', () => {
    const raw = readFixture('v2-29-4-compressed.excalidraw.md');
    const rRawCap = parseExcalidrawDocument(raw, {
      filePath: 'big.excalidraw.md',
      maxRawBytes: 64,
    });
    expect(rRawCap.ok).toBe(false);
    if (!rRawCap.ok) expect(rRawCap.errorCode).toBe('too_large');

    // Highly compressible payload expands well past a small decompressed cap.
    const bombScene = JSON.stringify({
      type: 'excalidraw',
      version: 2,
      elements: [{ id: 'a', type: 'text', text: 'A'.repeat(20_000) }],
      appState: {},
      files: {},
    });
    const bombMd = `---\nexcalidraw-plugin: parsed\n---\n%%\n## Drawing\n\`\`\`compressed-json\n${compressExcalidrawJson(bombScene)}\n\`\`\`\n%%\n`;
    expect(bombMd.length).toBeLessThan(2000);
    const rBomb = parseExcalidrawDocument(bombMd, {
      filePath: 'bomb.excalidraw.md',
      maxDecompressedBytes: 4096,
    });
    expect(rBomb.ok).toBe(false);
    if (!rBomb.ok) expect(rBomb.errorCode).toBe('decompressed_too_large');

    const rElemCap = parseExcalidrawDocument(raw, {
      filePath: 'many.excalidraw.md',
      maxElements: 1,
    });
    expect(rElemCap.ok).toBe(false);
    if (!rElemCap.ok) expect(rElemCap.errorCode).toBe('too_many_elements');
  });

  it('builds new drawing paths and initial content following plugin config with no PA stamp', () => {
    const fixedDate = new Date(2026, 11, 3, 19, 40, 12); // local 2026-12-03 19:40:12
    expect(buildNewExcalidrawFilename(DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG, { now: fixedDate })).toBe(
      'Drawing 2026-12-03 19.40.12.excalidraw.md',
    );
    expect(buildNewExcalidrawPath(DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG, { now: fixedDate })).toBe(
      'Excalidraw/Drawing 2026-12-03 19.40.12.excalidraw.md',
    );
    // Collision handling appends (2)
    expect(
      buildNewExcalidrawPath(DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG, {
        now: fixedDate,
        existingPaths: ['Excalidraw/Drawing 2026-12-03 19.40.12.excalidraw.md'],
      }),
    ).toBe('Excalidraw/Drawing 2026-12-03 19.40.12 (2).excalidraw.md');

    // Default new content uses compressed-json and has no PocketAgent format stamp.
    const defaultContent = createNewExcalidrawContent(DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG);
    expect(defaultContent).toContain('excalidraw-plugin: parsed');
    expect(defaultContent).toContain('```compressed-json');
    expect(defaultContent).not.toContain('pa-');
    const parsedDefault = parseExcalidrawDocument(defaultContent, {
      filePath: 'Excalidraw/Drawing.excalidraw.md',
    });
    expect(parsedDefault.ok).toBe(true);
    if (parsedDefault.ok) {
      expect(parsedDefault.encoding).toBe('compressed-json');
      expect(parsedDefault.scene.elements).toEqual([]);
    }

    // Uncompressed plugin setting produces plain json block.
    const uncompressedCfg: ObsidianExcalidrawConfig = {
      ...DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG,
      compress: false,
      folder: 'Sketches',
      drawingFilenamePrefix: 'Sketch-',
    };
    expect(buildNewExcalidrawPath(uncompressedCfg, { now: fixedDate })).toBe(
      'Sketches/Sketch-2026-12-03 19.40.12.excalidraw.md',
    );
    const plainContent = createNewExcalidrawContent(uncompressedCfg);
    expect(plainContent).toContain('```json\n');
    expect(plainContent).not.toContain('```compressed-json');

    // Compatibility mode produces plain .excalidraw JSON.
    const compatCfg: ObsidianExcalidrawConfig = {
      ...DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG,
      compatibilityMode: true,
    };
    expect(buildNewExcalidrawPath(compatCfg, { now: fixedDate })).toBe(
      'Excalidraw/Drawing 2026-12-03 19.40.12.excalidraw',
    );
    const compatContent = createNewExcalidrawContent(compatCfg);
    const parsedCompat = parseExcalidrawDocument(compatContent, {
      filePath: 'Excalidraw/Drawing.excalidraw',
    });
    expect(parsedCompat.ok).toBe(true);
    if (parsedCompat.ok) {
      expect(parsedCompat.encoding).toBe('plain-excalidraw');
    }
  });
});

describe('readObsidianExcalidrawConfig (read-only .obsidian reader)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-excalidraw-cfg-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns plugin v2.29.4 defaults when .obsidian/plugins/obsidian-excalidraw-plugin/data.json is absent', () => {
    expect(readObsidianExcalidrawConfig(tmpDir)).toEqual(DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG);
    expect(fs.existsSync(path.join(tmpDir, '.obsidian'))).toBe(false);
  });

  it('reads plugin settings strictly read-only, including large data.json files (> 64 KiB)', () => {
    const pluginDir = path.join(tmpDir, '.obsidian', 'plugins', 'obsidian-excalidraw-plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    const dataPath = path.join(pluginDir, 'data.json');
    const payload = JSON.stringify({
      folder: 'Visuals/Excalidraw',
      drawingFilenamePrefix: 'Arch ',
      drawingFilenameDateTime: 'YYYY-MM-DD',
      useExcalidrawExtension: true,
      compress: false,
      compatibilityMode: false,
      // Simulate large stencil library > 64 KiB
      library: 'X'.repeat(90_000),
    });
    fs.writeFileSync(dataPath, payload, 'utf8');
    const mtimeBefore = fs.statSync(dataPath).mtimeMs;

    const cfg = readObsidianExcalidrawConfig(tmpDir);
    expect(cfg).toEqual({
      present: true,
      folder: 'Visuals/Excalidraw',
      drawingFilenamePrefix: 'Arch ',
      drawingFilenameDateTime: 'YYYY-MM-DD',
      useExcalidrawExtension: true,
      compress: false,
      compatibilityMode: false,
    });
    expect(fs.statSync(dataPath).mtimeMs).toBe(mtimeBefore);
  });

  it('sanitizes traversal or hidden folder settings safely', () => {
    const pluginDir = path.join(tmpDir, '.obsidian', 'plugins', 'obsidian-excalidraw-plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'data.json'),
      JSON.stringify({
        folder: '../outside',
        drawingFilenamePrefix: 'Bad/Name ',
      }),
      'utf8',
    );
    const cfg = readObsidianExcalidrawConfig(tmpDir);
    expect(cfg.folder).toBe('Excalidraw');
    expect(cfg.drawingFilenamePrefix).toBe('BadName ');
  });
});
