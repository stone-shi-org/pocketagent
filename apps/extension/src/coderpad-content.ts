/**
 * ISOLATED-world content script for `app.coderpad.io`.
 *
 * Combines MAIN-world Monaco models (`coderpad-probe.js`) + DOM fallback +
 * Program Output / Dev Tools Terminal / AI Assist + Explorer file tree, and
 * sends debounced incremental snapshots to the MV3 background service worker.
 */
import type { CoderPadSyncPayload } from '@pocketagent/protocol';
import {
  cleanMonacoPath,
  extractActiveEditorTabName,
  extractAiAssistMessages,
  extractExplorerFileNames,
  extractMonacoViewLinesText,
  extractPaneXtermText,
  extractRunTargetLabel,
  fallbackFilenameForLanguage,
  findExplorerContainer,
  fnv1aHash,
  isScannableCodeFile,
  isSkippableExplorerDir,
} from './coderpad-extractors.js';
import type { ExtensionMessage, WatchStatus } from './messages.js';

interface ProbeMessage {
  source: 'pocketagent-cp-probe';
  models?: Array<{ uri?: string; languageId?: string; content?: string }>;
  activePath?: string | null;
  cursor?: { path?: string; line: number; col?: number } | null;
  projectFiles?: string[];
  ts?: number;
}

declare global {
  interface Window {
    __pocketAgentCpContentInstalled?: boolean;
  }
}

(function () {
  if (window.__pocketAgentCpContentInstalled) return;
  window.__pocketAgentCpContentInstalled = true;

  const PROBE_SOURCE = 'pocketagent-cp-probe';
  const REQUEST_SOURCE = 'pocketagent-cp-request-probe';

  let paired = false;
  let syncEnabled = true;
  let questionCount = 0;
  let lastProbe: ProbeMessage | null = null;
  let scanning = false;
  const fileCache = new Map<string, { content: string; hash: string }>();
  const sentFileHashes = new Map<string, string>();
  let lastProgramHash: string | null = null;
  let lastTerminalHash: string | null = null;
  const sentAiIds = new Set<string>();
  let lastActivityAtMs = 0;
  let syncTimer: ReturnType<typeof setTimeout> | null = null;
  let pillWrap: HTMLDivElement | null = null;
  let syncPillBtn: HTMLButtonElement | null = null;
  let questionPillBtn: HTMLButtonElement | null = null;

  function isCoderPadWorkspaceFrame(): boolean {
    return Boolean(
      document.querySelector(
        '.monaco-editor, .cm-content, [aria-label="Editor"], [aria-label="Program Output"], [aria-label="AI Assist"], .xterm',
      ),
    );
  }

  function ensurePill(): HTMLDivElement | null {
    if (!paired || !syncEnabled || !isCoderPadWorkspaceFrame()) {
      if (pillWrap) {
        pillWrap.remove();
        pillWrap = null;
        syncPillBtn = null;
        questionPillBtn = null;
      }
      return null;
    }
    if (!pillWrap) {
      pillWrap = document.createElement('div');
      pillWrap.id = 'pocketagent-cp-bridge-wrap';
      Object.assign(pillWrap.style, {
        position: 'fixed',
        bottom: '10px',
        left: '10px',
        zIndex: '2147483640',
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        fontFamily: 'system-ui, -apple-system, sans-serif',
      });

      syncPillBtn = document.createElement('button');
      syncPillBtn.id = 'pocketagent-cp-bridge-pill';
      syncPillBtn.type = 'button';
      Object.assign(syncPillBtn.style, {
        padding: '4px 10px',
        borderRadius: '999px',
        border: '1px solid rgba(52, 211, 153, 0.55)',
        background: 'rgba(15, 23, 42, 0.92)',
        color: '#ecfdf5',
        fontFamily: 'inherit',
        fontSize: '11.5px',
        fontWeight: '600',
        cursor: 'pointer',
        boxShadow: '0 6px 18px rgba(0,0,0,0.35)',
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
      });
      syncPillBtn.title = 'PocketAgent Browser Context — click to sync CoderPad now';
      syncPillBtn.addEventListener('click', () => {
        window.postMessage({ source: REQUEST_SOURCE }, window.location.origin);
        setTimeout(() => void flushSync(true), 250);
      });
      pillWrap.appendChild(syncPillBtn);

      questionPillBtn = document.createElement('button');
      questionPillBtn.id = 'pocketagent-cp-question-pill';
      questionPillBtn.type = 'button';
      Object.assign(questionPillBtn.style, {
        padding: '4px 9px',
        borderRadius: '999px',
        border: '1px solid rgba(96, 165, 250, 0.7)',
        background: 'rgba(30, 58, 138, 0.94)',
        color: '#eff6ff',
        fontFamily: 'inherit',
        fontSize: '11.5px',
        fontWeight: '600',
        cursor: 'pointer',
        boxShadow: '0 6px 18px rgba(0,0,0,0.35)',
        display: 'none',
        alignItems: 'center',
        gap: '4px',
      });
      questionPillBtn.title = 'Open PocketAgent tab to answer detected audio question';
      questionPillBtn.addEventListener('click', () => {
        void chrome.runtime.sendMessage({ type: 'FOCUS_PA_TAB' } satisfies ExtensionMessage).catch(() => {});
      });
      pillWrap.appendChild(questionPillBtn);

      (document.body ?? document.documentElement).appendChild(pillWrap);
    }
    updateQuestionBadge();
    return pillWrap;
  }

  function updateQuestionBadge(): void {
    if (!questionPillBtn) return;
    if (questionCount > 0) {
      questionPillBtn.textContent = `${questionCount} Q · Open PA`;
      questionPillBtn.style.display = 'inline-flex';
    } else {
      questionPillBtn.style.display = 'none';
    }
  }

  function updatePill(text: string, status: 'ok' | 'syncing' | 'error'): void {
    const wrap = ensurePill();
    if (!wrap || !syncPillBtn) return;
    const dotColor = status === 'error' ? '#f87171' : status === 'syncing' ? '#fbbf24' : '#34d399';
    syncPillBtn.style.borderColor =
      status === 'error'
        ? 'rgba(248, 113, 113, 0.65)'
        : status === 'syncing'
          ? 'rgba(251, 191, 36, 0.55)'
          : 'rgba(52, 211, 153, 0.55)';
    syncPillBtn.textContent = '';
    const dot = document.createElement('span');
    Object.assign(dot.style, {
      width: '7px',
      height: '7px',
      borderRadius: '50%',
      background: dotColor,
      display: 'inline-block',
    });
    const label = document.createElement('span');
    label.textContent = text;
    syncPillBtn.appendChild(dot);
    syncPillBtn.appendChild(label);
    updateQuestionBadge();
  }

  function collectSnapshot(forceAllFiles: boolean) {
    const activeTabName = extractActiveEditorTabName(document);
    let activeFile = cleanMonacoPath(lastProbe?.activePath || '') || activeTabName || '';

    // 1. Update fileCache from MAIN-world Monaco models
    if (lastProbe && Array.isArray(lastProbe.models)) {
      for (let i = 0; i < lastProbe.models.length; i++) {
        const m = lastProbe.models[i];
        if (!m || typeof m.content !== 'string') continue;
        let p = cleanMonacoPath(m.uri);
        if (!p && lastProbe.models.length === 1) {
          p = activeFile || fallbackFilenameForLanguage(m.languageId);
        } else if (!p && m.content.trim()) {
          const base = fallbackFilenameForLanguage(m.languageId);
          p = i === 0 ? base : base.replace(/(\.[^.]+)$/, `_${i + 1}$1`);
        }
        if (!p) continue;
        const hash = fnv1aHash(m.content);
        fileCache.set(p, { content: m.content, hash });
        if (!activeFile) activeFile = p;
      }
    }

    // 2. DOM fallback if no Monaco model captured for the active file
    if (!fileCache.has(activeFile) || !lastProbe) {
      const editorEl = document.querySelector('.monaco-editor');
      if (editorEl) {
        const domText = extractMonacoViewLinesText(editorEl);
        if (domText) {
          const fallbackPath = activeFile || 'solution.txt';
          const prev = fileCache.get(fallbackPath);
          if (!lastProbe || !prev) {
            fileCache.set(fallbackPath, { content: domText, hash: fnv1aHash(domText) });
            if (!activeFile) activeFile = fallbackPath;
          }
        }
      }
    }

    // 3. Gather dirty files (or all cached files on force resync)
    const filesToSend: Array<{ path: string; content: string }> = [];
    for (const [path, entry] of fileCache.entries()) {
      if (forceAllFiles || sentFileHashes.get(path) !== entry.hash) {
        filesToSend.push({ path, content: entry.content });
      }
    }

    // 4. Program Output & Terminal
    const programText = extractPaneXtermText(document, 'Program Output', 0);
    const programHash = programText ? fnv1aHash(programText) : null;
    const targetLabel = extractRunTargetLabel(document);
    const program_output =
      programText && programHash && (forceAllFiles || programHash !== lastProgramHash)
        ? {
            text: programText.slice(-18_000),
            hash: programHash,
            ...(targetLabel ? { target: targetLabel } : {}),
          }
        : undefined;

    const terminalText = extractPaneXtermText(document, 'Dev Tools', 1);
    const terminalHash = terminalText ? fnv1aHash(terminalText) : null;
    const terminal_output =
      terminalText && terminalHash && (forceAllFiles || terminalHash !== lastTerminalHash)
        ? {
            text: terminalText.slice(-18_000),
            hash: terminalHash,
          }
        : undefined;

    // 5. AI Assist messages
    const allAi = extractAiAssistMessages(document);
    const newAi = allAi.filter((m) => forceAllFiles || !sentAiIds.has(m.id));

    // 6. Project file list from Explorer React fiber + DOM fallback
    const projectFileSet = new Set<string>();
    if (lastProbe && Array.isArray(lastProbe.projectFiles)) {
      for (const rawP of lastProbe.projectFiles) {
        const clean = cleanMonacoPath(rawP);
        if (clean) projectFileSet.add(clean);
      }
    }
    for (const domName of extractExplorerFileNames(document)) {
      const clean = cleanMonacoPath(domName);
      if (!clean) continue;
      const hasFull = Array.from(projectFileSet).some((p) => p === clean || p.endsWith(`/${clean}`));
      if (!hasFull) projectFileSet.add(clean);
    }
    for (const cachedPath of fileCache.keys()) {
      projectFileSet.add(cachedPath);
    }
    const projectFiles = Array.from(projectFileSet).slice(0, 200);

    const payload: CoderPadSyncPayload = {
      pad_url: window.location.href,
      ...(activeFile ? { active_file: activeFile } : {}),
      open_tabs: Array.from(fileCache.keys()).slice(0, 30),
      ...(projectFiles.length > 0 ? { project_files: projectFiles } : {}),
      ...(filesToSend.length > 0 ? { files: filesToSend.slice(0, 40) } : {}),
      ...(program_output ? { program_output } : {}),
      ...(terminal_output ? { terminal_output } : {}),
      ...(newAi.length > 0 ? { ai_messages: newAi } : {}),
      ...(lastActivityAtMs > 0 ? { activity_at_ms: lastActivityAtMs } : {}),
      ...(lastProbe?.cursor && activeFile
        ? { cursor: { path: activeFile, line: lastProbe.cursor.line, col: lastProbe.cursor.col } }
        : {}),
    };

    return { payload, filesToSend, programHash, terminalHash, newAi };
  }

  let inFlight = false;
  async function flushSync(
    forceAllFiles = false,
  ): Promise<{ ok: boolean; error?: string }> {
    if (!paired || !syncEnabled || !isCoderPadWorkspaceFrame()) {
      return { ok: false, error: !paired ? 'Extension is not paired.' : 'CoderPad sync is paused.' };
    }
    if (inFlight) {
      return { ok: false, error: 'Sync already in progress.' };
    }
    inFlight = true;
    try {
      const { payload, filesToSend, programHash, terminalHash, newAi } =
        collectSnapshot(forceAllFiles);
      const hasDelta =
        forceAllFiles ||
        filesToSend.length > 0 ||
        Boolean(payload.program_output) ||
        Boolean(payload.terminal_output) ||
        newAi.length > 0;
      if (hasDelta) updatePill('PA Context · Syncing…', 'syncing');

      const resp = await chrome.runtime.sendMessage<{
        ok?: boolean;
        unpaired?: boolean;
        needsFullSync?: boolean;
        error?: string;
      }>({
        type: 'CODERPAD_SYNC_SNAPSHOT',
        payload,
      } satisfies ExtensionMessage);

      if (resp && resp.ok) {
        for (const f of filesToSend) {
          const entry = fileCache.get(f.path);
          if (entry) sentFileHashes.set(f.path, entry.hash);
        }
        if (programHash) lastProgramHash = programHash;
        if (terminalHash) lastTerminalHash = terminalHash;
        for (const m of newAi) sentAiIds.add(m.id);

        if (resp.needsFullSync && !forceAllFiles && fileCache.size > 0) {
          sentFileHashes.clear();
          lastProgramHash = null;
          lastTerminalHash = null;
          sentAiIds.clear();
          inFlight = false;
          return await flushSync(true);
        }

        const count = fileCache.size;
        updatePill(`PA Context · ${count} file${count === 1 ? '' : 's'}`, 'ok');
        return { ok: true };
      } else if (resp && resp.unpaired) {
        paired = false;
        ensurePill();
        return { ok: false, error: resp.error ?? 'Extension is not paired.' };
      } else if (resp && resp.error) {
        updatePill(`PA Context · ${String(resp.error).slice(0, 28)}`, 'error');
        return { ok: false, error: resp.error };
      }
      return { ok: false, error: 'No response from extension background.' };
    } catch (err) {
      // Extension reloaded or background waking
      return { ok: false, error: err instanceof Error ? err.message : 'Sync interrupted.' };
    } finally {
      inFlight = false;
    }
  }

  function scheduleSync(delayMs = 1200): void {
    if (!paired || !syncEnabled) return;
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      syncTimer = null;
      window.postMessage({ source: REQUEST_SOURCE }, window.location.origin);
      setTimeout(() => void flushSync(false), 180);
    }, delayMs);
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data as ProbeMessage | null;
    if (data && data.source === PROBE_SOURCE) {
      lastProbe = data;
    }
  });

  document.addEventListener(
    'keydown',
    () => {
      lastActivityAtMs = Date.now();
      scheduleSync(1400);
    },
    true,
  );
  document.addEventListener(
    'click',
    (e) => {
      const target = e.target as Element | null;
      const btn = target && typeof target.closest === 'function' ? target.closest('button') : null;
      if (!btn) return;
      const txt = ((btn as HTMLElement).innerText || btn.textContent || '').trim();
      if (/^Run\b/i.test(txt)) {
        lastActivityAtMs = Date.now();
        scheduleSync(1200);
        setTimeout(() => scheduleSync(400), 3500);
      }
    },
    true,
  );

  function sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }

  function findExplorerClickableRows(root: Element): Array<{ el: HTMLElement; name: string }> {
    const rows: Array<{ el: HTMLElement; name: string }> = [];
    const seenEl = new Set<Element>();
    const candidates = Array.from(root.querySelectorAll('[role="treeitem"], [role="button"], div, li'));
    for (const el of candidates) {
      if (el.children && el.children.length > 3) continue;
      const htmlEl = el as HTMLElement;
      const txt = (htmlEl.innerText || el.textContent || '').trim();
      if (!txt || txt.includes('\n') || txt.length > 100) continue;
      if (
        txt === 'Explorer' ||
        txt === 'PROJECT' ||
        txt === 'File Tree' ||
        txt === 'Search' ||
        txt === 'Changes'
      ) {
        continue;
      }
      if (seenEl.has(el)) continue;
      seenEl.add(el);
      rows.push({ el: htmlEl, name: txt });
    }
    return rows;
  }

  function isAlreadyCached(name: string): boolean {
    for (const p of fileCache.keys()) {
      if (p === name || p.endsWith(`/${name}`) || (p.split('/').pop() || '') === name) {
        return true;
      }
    }
    return false;
  }

  async function scanProjectFiles(): Promise<{
    ok: boolean;
    scannedCount?: number;
    totalFiles?: number;
    error?: string;
  }> {
    if (!isCoderPadWorkspaceFrame()) {
      return { ok: false, error: 'Not a CoderPad workspace frame' };
    }
    if (scanning) {
      return { ok: false, error: 'Scan already in progress' };
    }
    const root = findExplorerContainer(document);
    if (!root) {
      return { ok: false, error: 'Explorer pane not found (is this a single-file pad?)' };
    }

    scanning = true;
    const origActive =
      cleanMonacoPath(lastProbe?.activePath || '') || extractActiveEditorTabName(document) || '';
    const origBase = origActive ? origActive.split('/').pop() || '' : '';
    const beforeCacheSize = fileCache.size;

    try {
      const collapsedFolders = Array.from(
        root.querySelectorAll('[aria-expanded="false"], [data-state="closed"]'),
      );
      for (const folderEl of collapsedFolders.slice(0, 12)) {
        const htmlFolder = folderEl as HTMLElement;
        const label = (htmlFolder.innerText || folderEl.textContent || '').trim();
        if (!label || isSkippableExplorerDir(label)) continue;
        try {
          htmlFolder.click();
          await sleep(220);
        } catch {
          // ignore
        }
      }

      const rows = findExplorerClickableRows(root);
      const targets: Array<{ el: HTMLElement; name: string }> = [];
      const seenNames = new Set<string>();
      let skippedDirLeft: number | null = null;

      for (const row of rows) {
        const left =
          typeof row.el.getBoundingClientRect === 'function'
            ? row.el.getBoundingClientRect().left
            : 0;
        if (skippedDirLeft !== null && left <= skippedDirLeft + 2) {
          skippedDirLeft = null;
        }
        if (!row.name.includes('.') && !/^(Makefile|Dockerfile)$/i.test(row.name)) {
          if (isSkippableExplorerDir(row.name)) {
            skippedDirLeft = left;
          }
          continue;
        }
        if (skippedDirLeft !== null) continue;
        if (!isScannableCodeFile(row.name)) continue;
        if (seenNames.has(row.name) || isAlreadyCached(row.name)) continue;
        seenNames.add(row.name);
        targets.push(row);
        if (targets.length >= 25) break;
      }

      for (let i = 0; i < targets.length; i++) {
        const t = targets[i]!;
        updatePill(`Scanning ${i + 1}/${targets.length} (${t.name})…`, 'syncing');
        try {
          t.el.click();
          await sleep(420);
          window.postMessage({ source: REQUEST_SOURCE }, window.location.origin);
          await sleep(180);
          collectSnapshot(false);
        } catch {
          // continue scanning remaining files
        }
      }

      if (origBase) {
        const restoreRow = findExplorerClickableRows(root).find((r) => r.name === origBase);
        if (restoreRow) {
          try {
            restoreRow.el.click();
            await sleep(250);
            window.postMessage({ source: REQUEST_SOURCE }, window.location.origin);
            await sleep(180);
          } catch {
            // ignore
          }
        }
      }

      // Wait briefly if a background interval sync is in flight before forcing full upload.
      for (let wait = 0; wait < 10 && inFlight; wait++) {
        await sleep(150);
      }
      const syncRes = await flushSync(true);
      const newlyLoaded = Math.max(0, fileCache.size - beforeCacheSize);
      if (!syncRes.ok) {
        return {
          ok: false,
          error: syncRes.error ?? 'Failed to upload scanned files to PocketAgent server.',
        };
      }
      return { ok: true, scannedCount: newlyLoaded, totalFiles: fileCache.size };
    } finally {
      scanning = false;
    }
  }

  chrome.runtime.onMessage.addListener((raw, _sender, sendResponse) => {
    const msg = raw as ExtensionMessage | undefined;
    if (!msg) return;
    if (msg.type === 'CODERPAD_PAIRING_UPDATED') {
      paired = Boolean(msg.paired);
      syncEnabled = Boolean(msg.syncEnabled);
      questionCount = msg.questionCount ?? 0;
      if (paired && syncEnabled) {
        sentFileHashes.clear();
        lastProgramHash = null;
        lastTerminalHash = null;
        sentAiIds.clear();
        ensurePill();
        window.postMessage({ source: REQUEST_SOURCE }, window.location.origin);
        setTimeout(() => void flushSync(true), 400);
      } else {
        ensurePill();
      }
      sendResponse({ ok: true });
    } else if (msg.type === 'CODERPAD_QUESTIONS_UPDATED') {
      questionCount = msg.questionCount ?? 0;
      updateQuestionBadge();
      sendResponse({ ok: true });
    } else if (msg.type === 'CODERPAD_FORCE_SYNC') {
      window.postMessage({ source: REQUEST_SOURCE }, window.location.origin);
      setTimeout(() => void flushSync(true), 250);
      sendResponse({ ok: true });
    } else if (msg.type === 'CODERPAD_SCAN_PROJECT_FILES') {
      if (!isCoderPadWorkspaceFrame()) {
        return false;
      }
      scanProjectFiles()
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }
  });

  chrome.runtime
    .sendMessage<WatchStatus>({ type: 'GET_STATUS' } satisfies ExtensionMessage)
    .then((status) => {
      paired = Boolean(status?.paired);
      syncEnabled = status?.coderpadSyncEnabled !== false;
      questionCount = status?.detectedQuestions?.length ?? 0;
      if (paired && syncEnabled && isCoderPadWorkspaceFrame()) {
        ensurePill();
        setTimeout(() => void flushSync(true), 900);
      }
    })
    .catch(() => {});

  setInterval(() => {
    if (!paired || !syncEnabled || !isCoderPadWorkspaceFrame()) return;
    void flushSync(false);
  }, 4000);
})();
