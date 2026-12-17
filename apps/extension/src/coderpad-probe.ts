/**
 * MAIN-world probe for `app.coderpad.io`.
 *
 * Reads ALL Monaco / CodeMirror models (via `window.monaco` OR internal Monaco
 * `IModelService` / `ICodeEditorService` / `_instantiationService` discovered
 * on the React fiber) AND extracts full file paths from CoderPad's Explorer
 * React fiber, posting read-only snapshots to the isolated content script via
 * `window.postMessage`.
 */

export {};

interface ProbeModel {
  uri: string;
  languageId: string;
  content: string;
}

interface ProbeCursor {
  path: string;
  line: number;
  col: number;
}

interface ProbeResult {
  models: ProbeModel[];
  activePath: string | null;
  cursor: ProbeCursor | null;
}

declare global {
  interface Window {
    __pocketAgentCpProbeInstalled?: boolean;
    monaco?: {
      editor?: {
        getModels?: () => unknown[];
        getEditors?: () => unknown[];
      };
    };
  }
}

(function () {
  if (window.__pocketAgentCpProbeInstalled) return;
  window.__pocketAgentCpProbeInstalled = true;

  const PROBE_SOURCE = 'pocketagent-cp-probe';
  const REQUEST_SOURCE = 'pocketagent-cp-request-probe';
  const MAX_MODEL_CHARS = 380_000;

  type AnyRec = Record<string, unknown>;

  function asRec(val: unknown): AnyRec | null {
    return val && typeof val === 'object' ? (val as AnyRec) : null;
  }

  function addModel(model: unknown, models: ProbeModel[], seenUris: Set<string>): string | null {
    const rec = asRec(model);
    if (!rec || typeof rec.getValue !== 'function') return null;
    try {
      const uriObj = asRec(rec.uri);
      const uriStr = uriObj
        ? String(uriObj.path || (typeof uriObj.toString === 'function' ? uriObj.toString() : '') || '')
        : '';
      const key = uriStr || `__anon_${models.length}`;
      if (seenUris.has(key)) return uriStr;
      const content = (rec.getValue as () => unknown)();
      if (typeof content !== 'string' || content.length > MAX_MODEL_CHARS) return uriStr;
      const languageId =
        typeof rec.getLanguageId === 'function'
          ? String((rec.getLanguageId as () => unknown)() || '')
          : '';
      seenUris.add(key);
      models.push({ uri: uriStr, languageId, content });
      return uriStr;
    } catch {
      return null;
    }
  }

  function collectFromModelService(
    svc: unknown,
    models: ProbeModel[],
    seenUris: Set<string>,
  ): void {
    const rec = asRec(svc);
    if (!rec) return;
    try {
      if (typeof rec.getModels === 'function') {
        const list = (rec.getModels as () => unknown)();
        if (Array.isArray(list)) {
          for (const m of list) addModel(m, models, seenUris);
        }
      }
    } catch {
      // ignore
    }
  }

  function collectFromEditorInstance(
    editorObj: unknown,
    models: ProbeModel[],
    seenUris: Set<string>,
  ): void {
    const rec = asRec(editorObj);
    if (!rec) return;
    try {
      if (typeof rec.getModel === 'function') {
        addModel((rec.getModel as () => unknown)(), models, seenUris);
      }
      collectFromModelService(rec._modelService, models, seenUris);

      const codeEditorSvc = asRec(rec._codeEditorService);
      if (codeEditorSvc) {
        collectFromModelService(codeEditorSvc._modelService, models, seenUris);
        if (typeof codeEditorSvc.listCodeEditors === 'function') {
          const eds = (codeEditorSvc.listCodeEditors as () => unknown)();
          if (Array.isArray(eds)) {
            for (const ed of eds) {
              const edRec = asRec(ed);
              if (edRec && typeof edRec.getModel === 'function') {
                addModel((edRec.getModel as () => unknown)(), models, seenUris);
              }
            }
          }
        }
      }

      const instSvc = asRec(rec._instantiationService);
      const services = asRec(instSvc?._services);
      if (services && typeof services.values === 'function') {
        for (const svc of (services.values as () => Iterable<unknown>)()) {
          const svcRec = asRec(svc);
          if (!svcRec) continue;
          if (typeof svcRec.getModels === 'function') {
            collectFromModelService(svcRec, models, seenUris);
          } else if (typeof svcRec.listCodeEditors === 'function') {
            const eds = (svcRec.listCodeEditors as () => unknown)();
            if (Array.isArray(eds)) {
              for (const ed of eds) {
                const edRec = asRec(ed);
                if (edRec && typeof edRec.getModel === 'function') {
                  addModel((edRec.getModel as () => unknown)(), models, seenUris);
                }
              }
            }
          }
        }
      }
    } catch {
      // ignore private field errors
    }
  }

  function extractFromWindowMonaco(): ProbeResult | null {
    const m = window.monaco;
    if (!m || !m.editor || typeof m.editor.getModels !== 'function') return null;
    const models: ProbeModel[] = [];
    const seenUris = new Set<string>();
    let activePath: string | null = null;
    let cursor: ProbeCursor | null = null;

    try {
      const editors = typeof m.editor.getEditors === 'function' ? m.editor.getEditors() : [];
      for (const ed of editors) {
        const edRec = asRec(ed);
        const model =
          edRec && typeof edRec.getModel === 'function'
            ? asRec((edRec.getModel as () => unknown)())
            : null;
        if (model && model.uri) {
          const uriObj = asRec(model.uri);
          const uriStr = uriObj
            ? String(
                uriObj.path || (typeof uriObj.toString === 'function' ? uriObj.toString() : '') || '',
              )
            : '';
          if (uriStr && !activePath) activePath = uriStr;
          if (edRec && typeof edRec.getPosition === 'function') {
            const pos = asRec((edRec.getPosition as () => unknown)());
            if (pos && typeof pos.lineNumber === 'number') {
              cursor = {
                path: uriStr,
                line: pos.lineNumber,
                col: typeof pos.column === 'number' ? pos.column : 1,
              };
            }
          }
        }
        collectFromEditorInstance(ed, models, seenUris);
      }
      collectFromModelService(m.editor, models, seenUris);
    } catch {
      return null;
    }
    return models.length > 0 ? { models, activePath, cursor } : null;
  }

  function extractFromReactFiber(): ProbeResult | null {
    const editorEls = Array.from(document.querySelectorAll('.monaco-editor'));
    if (editorEls.length === 0) return null;
    const models: ProbeModel[] = [];
    const seenUris = new Set<string>();
    let activePath: string | null = null;
    let cursor: ProbeCursor | null = null;

    function inspectObj(obj: unknown, depth: number, visited: Set<unknown>): void {
      const rec = asRec(obj);
      if (!rec || depth > 4 || visited.has(rec)) return;
      visited.add(rec);
      try {
        if (typeof rec.getModel === 'function' && typeof rec.getValue === 'function') {
          const model = asRec((rec.getModel as () => unknown)());
          const uriObj = asRec(model?.uri);
          const uriStr = uriObj
            ? String(
                uriObj.path || (typeof uriObj.toString === 'function' ? uriObj.toString() : '') || '',
              )
            : '';
          if (uriStr && !activePath) activePath = uriStr;
          if (typeof rec.getPosition === 'function') {
            const pos = asRec((rec.getPosition as () => unknown)());
            if (pos && typeof pos.lineNumber === 'number') {
              cursor = {
                path: uriStr,
                line: pos.lineNumber,
                col: typeof pos.column === 'number' ? pos.column : 1,
              };
            }
          }
          collectFromEditorInstance(rec, models, seenUris);
          if (models.length === 0) {
            const content = (rec.getValue as () => unknown)();
            if (typeof content === 'string' && content.length <= MAX_MODEL_CHARS) {
              seenUris.add(uriStr || '__active');
              models.push({ uri: uriStr, languageId: '', content });
            }
          }
          return;
        }
        if (typeof rec.getModels === 'function') {
          collectFromModelService(rec, models, seenUris);
        }
        const editorProp = asRec(rec.editor);
        if (editorProp) {
          if (typeof editorProp.getModels === 'function') {
            collectFromModelService(editorProp, models, seenUris);
          } else {
            inspectObj(editorProp, depth + 1, visited);
          }
        }
        const monacoProp = asRec(rec.monaco);
        const monacoEditorProp = asRec(monacoProp?.editor);
        if (monacoEditorProp && typeof monacoEditorProp.getModels === 'function') {
          collectFromModelService(monacoEditorProp, models, seenUris);
        }
        if (rec.current && typeof rec.current === 'object') {
          inspectObj(rec.current, depth + 1, visited);
        }
        const modelProp = asRec(rec.model);
        if (modelProp && typeof modelProp.getValue === 'function') {
          addModel(modelProp, models, seenUris);
        }
      } catch {
        // ignore getter errors
      }
    }

    for (const el of editorEls) {
      let node: Element | null = el;
      for (let up = 0; up < 6 && node; up++) {
        const nodeRec = node as unknown as AnyRec;
        const fiberKey = Object.keys(nodeRec).find(
          (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'),
        );
        if (fiberKey) {
          let fiber = asRec(nodeRec[fiberKey]);
          const visited = new Set<unknown>();
          for (let step = 0; step < 30 && fiber; step++) {
            inspectObj(fiber.memoizedProps, 0, visited);
            inspectObj(fiber.stateNode, 0, visited);
            let hook = asRec(fiber.memoizedState);
            for (let h = 0; h < 20 && hook; h++) {
              inspectObj(hook.memoizedState, 0, visited);
              hook = asRec(hook.next);
            }
            fiber = asRec(fiber.return);
          }
          if (models.length > 0) break;
        }
        node = node.parentElement;
      }
    }
    return models.length > 0 ? { models, activePath, cursor } : null;
  }

  function extractFromCodeMirror(): ProbeResult | null {
    const cmEls = Array.from(document.querySelectorAll('.cm-content'));
    for (const el of cmEls) {
      try {
        const cmRec = el as unknown as AnyRec;
        const cmView = asRec(cmRec.cmView);
        const view = asRec(cmView?.view);
        const state = asRec(view?.state);
        const doc = asRec(state?.doc);
        if (doc && typeof doc.toString === 'function') {
          return {
            models: [{ uri: '', languageId: '', content: String(doc.toString()) }],
            activePath: null,
            cursor: null,
          };
        }
      } catch {
        // ignore
      }
    }
    return null;
  }

  function looksLikeProjectFilePath(val: unknown): boolean {
    if (typeof val !== 'string') return false;
    const s = val.trim();
    if (!s || s.length > 260 || s.includes('..') || s.includes('://') || /\s/.test(s)) return false;
    const cleaned = s
      .replace(/^\/?(home\/coderpad\/app|workspace|project|app|~\/app)\//i, '')
      .replace(/^PROJECT\//i, '')
      .replace(/^\.\//, '')
      .replace(/^\/+/, '');
    if (!cleaned || !/^[A-Za-z0-9_./-]+$/.test(cleaned)) return false;
    const base = cleaned.split('/').pop() || '';
    return /^(\.cpad|Makefile|Dockerfile|pom\.xml|requirements\.txt|package\.json|[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8})$/i.test(
      base,
    );
  }

  function extractExplorerProjectPaths(): string[] {
    const paths = new Set<string>();
    const anchor =
      document.querySelector('[data-testid="file-tree-upload-input"]') ||
      document.querySelector('[aria-label="Explorer"]');
    if (!anchor) return [];

    let root: Element | null = anchor.parentElement;
    for (let i = 0; i < 6 && root; i++) {
      const htmlRoot = root as HTMLElement;
      if (
        root.querySelector('[data-testid="file-tree-upload-input"]') &&
        (htmlRoot.innerText || '').includes('PROJECT')
      ) {
        break;
      }
      root = root.parentElement;
    }
    if (!root) return [];

    function walkObj(obj: unknown, depth: number, visited: Set<unknown>): void {
      if (!obj || typeof obj !== 'object' || depth > 5 || visited.has(obj) || paths.size >= 200) {
        return;
      }
      visited.add(obj);
      if (Array.isArray(obj)) {
        for (let i = 0; i < Math.min(obj.length, 200); i++) {
          walkObj(obj[i], depth + 1, visited);
        }
        return;
      }
      const rec = obj as AnyRec;
      try {
        const isDir =
          rec.isDirectory === true ||
          rec.type === 'directory' ||
          rec.type === 'folder' ||
          rec.kind === 'directory';
        const candidatePath = rec.fullPath || rec.filePath || rec.relativePath || rec.path;
        if (!isDir && looksLikeProjectFilePath(candidatePath)) {
          paths.add(String(candidatePath).trim());
        }
        if (Array.isArray(rec.children)) walkObj(rec.children, depth + 1, visited);
        if (Array.isArray(rec.files)) walkObj(rec.files, depth + 1, visited);
        if (Array.isArray(rec.nodes)) walkObj(rec.nodes, depth + 1, visited);
        if (rec.node && typeof rec.node === 'object') walkObj(rec.node, depth + 1, visited);
        if (rec.item && typeof rec.item === 'object') walkObj(rec.item, depth + 1, visited);
        if (rec.file && typeof rec.file === 'object') walkObj(rec.file, depth + 1, visited);
        if (rec.tree && typeof rec.tree === 'object') walkObj(rec.tree, depth + 1, visited);
      } catch {
        // ignore getter errors
      }
    }

    const candidates = [root, ...Array.from(root.querySelectorAll('div, li, button')).slice(0, 120)];
    const visited = new Set<unknown>();
    for (const el of candidates) {
      const elRec = el as unknown as AnyRec;
      const fiberKey = Object.keys(elRec).find(
        (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactProps$'),
      );
      if (!fiberKey) continue;
      const nodeObj = asRec(elRec[fiberKey]);
      if (fiberKey.startsWith('__reactProps$')) {
        walkObj(nodeObj, 0, visited);
      } else {
        walkObj(nodeObj?.memoizedProps, 0, visited);
        if (el === root) {
          let f = nodeObj;
          for (let step = 0; step < 12 && f; step++) {
            walkObj(f.memoizedProps, 0, visited);
            let h = asRec(f.memoizedState);
            for (let hi = 0; hi < 10 && h; hi++) {
              walkObj(h.memoizedState, 0, visited);
              h = asRec(h.next);
            }
            f = asRec(f.return);
          }
        }
      }
      if (paths.size >= 200) break;
    }

    return Array.from(paths);
  }

  function runProbe(): void {
    if (!document.querySelector('.monaco-editor, .cm-content')) return;
    const result = extractFromWindowMonaco() || extractFromReactFiber() || extractFromCodeMirror();
    const projectFiles = extractExplorerProjectPaths();
    if (!result && projectFiles.length === 0) return;
    window.postMessage(
      {
        source: PROBE_SOURCE,
        models: result ? result.models : [],
        activePath: result ? result.activePath : null,
        cursor: result ? result.cursor : null,
        projectFiles,
        ts: Date.now(),
      },
      window.location.origin,
    );
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = asRec(event.data);
    if (data && data.source === REQUEST_SOURCE) {
      runProbe();
    }
  });

  setInterval(runProbe, 1800);
  setTimeout(runProbe, 800);
})();
