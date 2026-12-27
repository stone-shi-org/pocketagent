/**
 * Responsive desktop & mobile authenticated `/auth` admin and Zhihu interactive sign-in UI.
 *
 * Unauthenticated responses render ONLY a bare token form with zero private data.
 * Authenticated responses render the screencast login controls, collection picker,
 * and Backfill / Sync Now / Resume buttons.
 */

export function renderLoginHtml(errorMessage?: string): string {
  const errHtml = errorMessage
    ? `<p class="err" role="alert">${errorMessage.replace(/[<>&"]/g, '')}</p>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Zhihu Bridge Sign In</title>
<style>
  :root { color-scheme: light; font-family: system-ui, -apple-system, sans-serif; }
  body { margin: 0; min-height: 100dvh; display: grid; place-items: center; background: #f4f6f9; color: #1a1f2c; padding: 16px; }
  .card { width: 100%; max-width: 380px; background: #fff; border: 1px solid #d9e0ea; border-radius: 14px; padding: 24px; box-sizing: border-box; box-shadow: 0 2px 12px rgba(0,0,0,.05); }
  h1 { margin: 0 0 8px; font-size: 1.2rem; }
  p { margin: 0 0 16px; color: #526075; font-size: .92rem; line-height: 1.4; }
  label { display: block; font-weight: 600; font-size: .88rem; margin-bottom: 6px; }
  input { width: 100%; box-sizing: border-box; padding: 12px; border: 1px solid #c5cedb; border-radius: 10px; font-size: 16px; margin-bottom: 14px; }
  button { width: 100%; padding: 12px; border: 0; border-radius: 10px; background: #0f62fe; color: #fff; font-weight: 600; font-size: 16px; cursor: pointer; }
  button:disabled { opacity: .6; }
  .err { color: #b42318; background: #fef3f2; border: 1px solid #fecdca; border-radius: 8px; padding: 10px 12px; margin-bottom: 14px; }
</style>
</head>
<body>
  <main class="card">
    <h1>Zhihu Bridge Admin</h1>
    <p>Enter your admin token to manage Zhihu sign-in, collections, and sync.</p>
    ${errHtml}
    <form id="loginForm" method="post" action="/auth/login">
      <label for="token">Admin Token</label>
      <input id="token" name="token" type="password" autocomplete="current-password" required autofocus placeholder="ZHIHU_BRIDGE_ADMIN_TOKEN">
      <button type="submit">Sign In</button>
    </form>
  </main>
  <script>
    document.getElementById('loginForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = ev.target.querySelector('button');
      const token = document.getElementById('token').value;
      btn.disabled = true;
      try {
        const res = await fetch('/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token }),
        });
        if (res.ok) {
          location.replace('/auth');
        } else {
          alert('Invalid admin token');
          btn.disabled = false;
        }
      } catch {
        alert('Connection failed');
        btn.disabled = false;
      }
    });
  </script>
</body>
</html>`;
}

export function renderAdminAppHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Zhihu Bridge</title>
<style>
  :root { color-scheme: light; font-family: system-ui, -apple-system, sans-serif; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #f4f6f9; color: #172030; padding: 12px; padding-bottom: 40px; }
  .wrap { max-width: 1320px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }
  .card { background: #fff; border: 1px solid #d9e0ea; border-radius: 14px; padding: 14px; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  h1 { margin: 0; font-size: 1.15rem; }
  h2 { margin: 0 0 10px; font-size: 1rem; }
  .pill { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; font-size: .82rem; font-weight: 600; background: #e8eef7; color: #243b53; }
  .pill.auth_required { background: #fef3f2; color: #b42318; border: 1px solid #fecdca; }
  .pill.syncing { background: #eff8ff; color: #175cd3; border: 1px solid #b2ddff; }
  .pill.idle { background: #ecfdf3; color: #027a48; border: 1px solid #abefc6; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  button { padding: 9px 12px; border: 1px solid #c5cedb; border-radius: 9px; background: #fff; color: #172030; font-weight: 600; font-size: 14px; cursor: pointer; }
  button.primary { background: #0f62fe; color: #fff; border-color: #0f62fe; }
  button.danger { background: #fff; color: #b42318; border-color: #fecdca; }
  button:disabled { opacity: .55; }
  .meta { font-size: .85rem; color: #526075; margin-top: 6px; }
  .stage { position: relative; width: 100%; max-width: 1280px; margin: 10px auto 0; background: #101828; border-radius: 12px; overflow: hidden; border: 1px solid #cfd7e3; touch-action: none; overscroll-behavior: contain; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; cursor: pointer; min-height: 360px; display: flex; align-items: center; justify-content: center; outline: none; }
  .stage:focus { border-color: #0f62fe; box-shadow: 0 0 0 3px rgba(15, 98, 254, 0.22); }
  .stage img { width: 100%; height: auto; display: block; pointer-events: none; user-select: none; -webkit-user-select: none; -webkit-user-drag: none; -webkit-touch-callout: none; }
  .stage .tap-dot { position: absolute; width: 18px; height: 18px; margin: -9px 0 0 -9px; border-radius: 50%; border: 2px solid #0f62fe; background: rgba(15, 98, 254, 0.25); pointer-events: none; opacity: 0; transition: opacity .25s ease-out; }
  .stage .tap-dot.show { opacity: 1; }
  .stage .placeholder { color: #98a2b3; font-size: .9rem; padding: 24px; text-align: center; }
  .input-bar { display: flex; gap: 6px; margin-top: 10px; }
  .input-bar input { flex: 1; padding: 10px; border: 1px solid #c5cedb; border-radius: 9px; font-size: 16px; }
  .input-bar input.editable-hint { border-color: #0f62fe; box-shadow: 0 0 0 2px rgba(15, 98, 254, 0.18); }
  .coll-list { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }
  .coll-item { display: flex; align-items: flex-start; gap: 10px; padding: 8px 10px; border: 1px solid #e4e9f1; border-radius: 10px; }
  .coll-item input { width: 18px; height: 18px; margin-top: 2px; }
  .coll-title { font-weight: 600; font-size: .95rem; }
  .coll-sub { font-size: .82rem; color: #526075; }
  .url-readout { font-family: ui-monospace, monospace; font-size: .78rem; color: #475467; word-break: break-all; margin-top: 6px; }
  #toast { font-size: .85rem; color: #175cd3; min-height: 1.2em; }
</style>
</head>
<body>
  <div class="wrap">
    <section class="card">
      <header>
        <div>
          <h1>Zhihu Bridge</h1>
          <div class="meta" id="summaryMeta">Loading status…</div>
        </div>
        <div class="row">
          <span class="pill" id="statePill">…</span>
          <button class="danger" id="logoutBtn" type="button">Sign Out</button>
        </div>
      </header>
      <div class="row" style="margin-top: 12px;">
        <button class="primary" id="resumeBtn" type="button">Resume</button>
        <button id="syncNowBtn" type="button">Sync Now</button>
        <button id="backfillBtn" type="button">Start Backfill</button>
        <button id="refreshCollsBtn" type="button">Refresh Collections</button>
      </div>
      <div id="toast" style="margin-top: 8px;"></div>
    </section>

    <section class="card">
      <h2>Zhihu Sign-In &amp; Verification (Live Browser)</h2>
      <div class="row">
        <button class="primary" id="openSigninBtn" type="button">Open Zhihu Sign-In</button>
        <button id="openMineBtn" type="button">Open Collections</button>
        <button id="reloadBtn" type="button">Reload</button>
        <button id="backBtn" type="button">Back</button>
        <button class="danger" id="closeBrowserBtn" type="button">Close Browser</button>
      </div>
      <div class="url-readout" id="browserUrl">Browser idle (starts on demand)</div>
      <div class="stage" id="stage" tabindex="0" aria-label="Live Zhihu browser viewport">
        <div class="placeholder" id="stagePlaceholder">Tap "Open Zhihu Sign-In" to start Chromium on demand.</div>
        <img id="screenImg" alt="Live Zhihu browser" draggable="false" style="display:none;">
        <div class="tap-dot" id="tapDot"></div>
      </div>
      <div class="input-bar">
        <input id="typeInput" type="text" placeholder="Type phone, SMS code, or text…" autocomplete="off">
        <button class="primary" id="sendTextBtn" type="button">Send</button>
      </div>
      <div class="row" style="margin-top: 8px;">
        <button id="dragModeBtn" class="primary" type="button" aria-pressed="true" data-mode="mouse">Mode: Mouse</button>
        <button id="keyEnterBtn" type="button">Enter</button>
        <button id="keyBackspaceBtn" type="button">Backspace</button>
        <button id="scrollUpBtn" type="button">Scroll Up</button>
        <button id="scrollDownBtn" type="button">Scroll Down</button>
      </div>
    </section>

    <section class="card">
      <header>
        <h2>Collections (收藏夹)</h2>
        <div class="row">
          <button id="selectAllBtn" type="button">Select All</button>
          <button class="primary" id="saveSelBtn" type="button">Save Selection</button>
        </div>
      </header>
      <div class="coll-list" id="collList">
        <div class="meta">No collections discovered yet. Sign in above, then tap Refresh Collections.</div>
      </div>
    </section>
  </div>

  <script>
    const statePill = document.getElementById('statePill');
    const summaryMeta = document.getElementById('summaryMeta');
    const toast = document.getElementById('toast');
    const collList = document.getElementById('collList');
    const screenImg = document.getElementById('screenImg');
    const stage = document.getElementById('stage');
    const tapDot = document.getElementById('tapDot');
    const stagePlaceholder = document.getElementById('stagePlaceholder');
    const browserUrl = document.getElementById('browserUrl');
    const typeInput = document.getElementById('typeInput');
    const dragModeBtn = document.getElementById('dragModeBtn');

    const INPUT_MODES = ['mouse', 'touch', 'scroll'];
    let ws = null;
    let pendingNavUrl = null;
    let lastTapWasTouch = false;
    let tapDotTimer = null;
    let inputMode = 'mouse';
    let activePointer = null;
    let viewportW = 1280;
    let viewportH = 800;

    function updateModeButton() {
      const label = inputMode === 'mouse' ? 'Mode: Mouse' : (inputMode === 'touch' ? 'Mode: Touch' : 'Mode: Scroll');
      dragModeBtn.textContent = label;
      dragModeBtn.classList.toggle('primary', inputMode !== 'scroll');
      dragModeBtn.setAttribute('aria-pressed', String(inputMode !== 'scroll'));
      dragModeBtn.dataset.mode = inputMode;
    }

    dragModeBtn.addEventListener('click', () => {
      const idx = INPUT_MODES.indexOf(inputMode);
      inputMode = INPUT_MODES[(idx + 1) % INPUT_MODES.length];
      updateModeButton();
      setToast(
        inputMode === 'mouse'
          ? 'Mouse mode: click or drag with desktop mouse events.'
          : (inputMode === 'touch'
            ? 'Touch mode: tap or drag with touch events.'
            : 'Scroll mode: drag to scroll, click to tap.'),
      );
    });

    function setToast(msg) {
      toast.textContent = msg || '';
    }

    async function api(path, opts) {
      const res = await fetch(path, {
        headers: { 'Content-Type': 'application/json' },
        ...opts,
      });
      if (res.status === 401) {
        location.replace('/auth');
        throw new Error('unauthorized');
      }
      return res;
    }

    function renderCollections(collections) {
      if (!collections || collections.length === 0) {
        collList.innerHTML = '<div class="meta">No collections discovered yet.</div>';
        return;
      }
      collList.innerHTML = '';
      for (const c of collections) {
        const label = document.createElement('label');
        label.className = 'coll-item';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.value = c.id;
        cb.checked = Boolean(c.selected);
        const info = document.createElement('div');
        const title = document.createElement('div');
        title.className = 'coll-title';
        title.textContent = c.title;
        const sub = document.createElement('div');
        sub.className = 'coll-sub';
        sub.textContent =
          (c.isPublic ? 'Public' : 'Private') +
          ' · cached ' + c.cachedCount +
          (c.upstreamCount ? ' / ' + c.upstreamCount : '') +
          (c.backfillCompleted ? ' · backfilled' : ' · cursor ' + c.backfillNextOffset);
        info.appendChild(title);
        info.appendChild(sub);
        label.appendChild(cb);
        label.appendChild(info);
        collList.appendChild(label);
      }
    }

    async function refreshStatus() {
      try {
        const res = await api('/auth/api/status');
        const data = await res.json();
        statePill.textContent = data.state + (data.authReason ? ' (' + data.authReason + ')' : '');
        statePill.className = 'pill ' + data.state;
        summaryMeta.textContent =
          data.totalItems + ' items cached' +
          (data.lastSyncAt ? ' · last sync ' + new Date(data.lastSyncAt).toLocaleString() : ' · not yet synced');
        renderCollections(data.collections);
      } catch {}
    }

    function connectWs(initialUrl) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        if (initialUrl) {
          setToast('Opening page…');
          ws.send(JSON.stringify({ type: 'navigate', url: initialUrl }));
        }
        return;
      }
      if (ws && ws.readyState === WebSocket.CONNECTING) {
        if (initialUrl) pendingNavUrl = initialUrl;
        return;
      }
      pendingNavUrl = initialUrl || null;
      setToast('Launching Chromium…');
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(proto + '//' + location.host + '/auth/ws');
      ws.onopen = () => {
        setToast(pendingNavUrl ? 'Live browser connected. Loading Zhihu…' : 'Live browser connected.');
        if (pendingNavUrl) {
          const target = pendingNavUrl;
          pendingNavUrl = null;
          ws.send(JSON.stringify({ type: 'navigate', url: target }));
        }
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'frame') {
            viewportW = msg.width || 1280;
            viewportH = msg.height || 800;
            screenImg.src = 'data:image/jpeg;base64,' + msg.data;
            screenImg.style.display = 'block';
            stagePlaceholder.style.display = 'none';
          } else if (msg.type === 'url') {
            browserUrl.textContent = msg.url || '';
          } else if (msg.type === 'editable') {
            typeInput.classList.toggle('editable-hint', Boolean(msg.editable));
            if (msg.editable) {
              setToast(
                lastTapWasTouch
                  ? 'Text field focused — type below and press Send.'
                  : 'Text field focused — type directly on your keyboard or use the box below.',
              );
              if (lastTapWasTouch) {
                typeInput.focus();
              }
            }
          } else if (msg.type === 'error') {
            setToast(msg.message || 'Browser error');
          }
        } catch {}
      };
      ws.onclose = () => {
        ws = null;
        if (activePointer && activePointer.moveTimer) {
          clearTimeout(activePointer.moveTimer);
        }
        activePointer = null;
        tapDot.classList.remove('show');
        browserUrl.textContent = 'Live view disconnected (browser closes automatically when idle)';
      };
    }

    function sendWs(payload) {
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        setToast('Start the live browser first.');
        return;
      }
      ws.send(JSON.stringify(payload));
    }

    function positionTapDot(clientX, clientY) {
      const stageRect = stage.getBoundingClientRect();
      const imgRect = screenImg.getBoundingClientRect();
      const cx = imgRect.width ? Math.max(imgRect.left, Math.min(imgRect.right, clientX)) : clientX;
      const cy = imgRect.height ? Math.max(imgRect.top, Math.min(imgRect.bottom, clientY)) : clientY;
      tapDot.style.left = (cx - stageRect.left) + 'px';
      tapDot.style.top = (cy - stageRect.top) + 'px';
      tapDot.classList.add('show');
      if (tapDotTimer) {
        clearTimeout(tapDotTimer);
        tapDotTimer = null;
      }
    }

    function fadeTapDot(delayMs) {
      if (tapDotTimer) clearTimeout(tapDotTimer);
      tapDotTimer = setTimeout(() => {
        tapDotTimer = null;
        tapDot.classList.remove('show');
      }, delayMs);
    }

    const MOVE_THROTTLE_MS = 20;
    function isScreenReady() {
      if (screenImg.style.display === 'none') return false;
      const rect = screenImg.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    }
    function toViewportCoords(clientX, clientY) {
      if (screenImg.style.display === 'none') return null;
      const rect = screenImg.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      return {
        x: Math.max(0, Math.min(viewportW, ((clientX - rect.left) / rect.width) * viewportW)),
        y: Math.max(0, Math.min(viewportH, ((clientY - rect.top) / rect.height) * viewportH)),
      };
    }
    stage.addEventListener('dragstart', (ev) => ev.preventDefault());
    stage.addEventListener('contextmenu', (ev) => ev.preventDefault());
    stage.addEventListener('touchstart', (ev) => {
      if (isScreenReady()) ev.preventDefault();
    }, { passive: false });
    stage.addEventListener('touchmove', (ev) => {
      if (isScreenReady()) ev.preventDefault();
    }, { passive: false });
    stage.addEventListener('wheel', (ev) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const pt = toViewportCoords(ev.clientX, ev.clientY);
      if (!pt) return;
      ev.preventDefault();
      sendWs({ type: 'scroll', x: pt.x, y: pt.y, deltaX: ev.deltaX, deltaY: ev.deltaY });
    }, { passive: false });

    function flushPendingMove(state) {
      if (!state || !state.pendingPt) return;
      const pt = state.pendingPt;
      state.pendingPt = null;
      state.lastSentAt = performance.now();
      if (ws && ws.readyState === WebSocket.OPEN) {
        sendWs({ type: 'pointerMove', x: pt.x, y: pt.y });
      }
    }

    function finishPointer(ev, cancelled) {
      if (!activePointer) return;
      if (ev && ev.pointerId !== undefined && ev.pointerId !== activePointer.id) return;
      const state = activePointer;
      activePointer = null;
      if (state.moveTimer) {
        clearTimeout(state.moveTimer);
        state.moveTimer = null;
      }
      state.pendingPt = null;
      try { stage.releasePointerCapture(state.id); } catch {}
      const pt = (ev && typeof ev.clientX === 'number' && typeof ev.clientY === 'number'
        ? toViewportCoords(ev.clientX, ev.clientY)
        : null) || { x: state.lastX, y: state.lastY };
      const dx = ev && typeof ev.clientX === 'number' ? ev.clientX - state.startX : 0;
      const dy = ev && typeof ev.clientY === 'number' ? ev.clientY - state.startY : 0;
      if (state.mode !== 'scroll') {
        lastTapWasTouch = state.type === 'touch';
        fadeTapDot(250);
        if (ws && ws.readyState === WebSocket.OPEN) {
          sendWs({ type: cancelled ? 'pointerCancel' : 'pointerUp', x: pt.x, y: pt.y });
        }
        return;
      }
      if (cancelled) return;
      if (Math.hypot(dx, dy) > 12) {
        sendWs({ type: 'scroll', x: pt.x, y: pt.y, deltaX: -dx * 2, deltaY: -dy * 2 });
        return;
      }
      lastTapWasTouch = state.type === 'touch';
      if (ev && typeof ev.clientX === 'number' && typeof ev.clientY === 'number') {
        positionTapDot(ev.clientX, ev.clientY);
        fadeTapDot(350);
      }
      sendWs({ type: 'tap', x: pt.x, y: pt.y });
    }

    stage.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 && ev.pointerType === 'mouse') return;
      if (activePointer) return;
      const pt = toViewportCoords(ev.clientX, ev.clientY);
      if (!pt) return;
      ev.preventDefault();
      if (ev.pointerType !== 'touch') {
        stage.focus({ preventScroll: true });
      }
      if (inputMode !== 'scroll') {
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          setToast('Start the live browser first.');
          return;
        }
        try { stage.setPointerCapture(ev.pointerId); } catch {}
        activePointer = {
          id: ev.pointerId,
          startX: ev.clientX,
          startY: ev.clientY,
          lastX: pt.x,
          lastY: pt.y,
          lastSentAt: performance.now(),
          moveTimer: null,
          pendingPt: null,
          type: ev.pointerType,
          mode: inputMode,
        };
        lastTapWasTouch = ev.pointerType === 'touch';
        positionTapDot(ev.clientX, ev.clientY);
        sendWs({ type: 'pointerDown', x: pt.x, y: pt.y, pointerType: inputMode });
        return;
      }
      try { stage.setPointerCapture(ev.pointerId); } catch {}
      activePointer = {
        id: ev.pointerId,
        startX: ev.clientX,
        startY: ev.clientY,
        lastX: pt.x,
        lastY: pt.y,
        lastSentAt: 0,
        moveTimer: null,
        pendingPt: null,
        type: ev.pointerType,
        mode: 'scroll',
      };
    });
    window.addEventListener('pointermove', (ev) => {
      if (!activePointer || ev.pointerId !== activePointer.id) return;
      if (activePointer.mode === 'scroll') return;
      const pt = toViewportCoords(ev.clientX, ev.clientY);
      if (!pt) return;
      activePointer.lastX = pt.x;
      activePointer.lastY = pt.y;
      positionTapDot(ev.clientX, ev.clientY);
      const now = performance.now();
      const elapsed = now - activePointer.lastSentAt;
      if (elapsed >= MOVE_THROTTLE_MS && !activePointer.moveTimer) {
        activePointer.pendingPt = null;
        activePointer.lastSentAt = now;
        if (ws && ws.readyState === WebSocket.OPEN) {
          sendWs({ type: 'pointerMove', x: pt.x, y: pt.y });
        }
        return;
      }
      activePointer.pendingPt = pt;
      if (!activePointer.moveTimer) {
        const state = activePointer;
        const delay = Math.max(5, MOVE_THROTTLE_MS - elapsed);
        state.moveTimer = setTimeout(() => {
          state.moveTimer = null;
          if (activePointer === state) {
            flushPendingMove(state);
          }
        }, delay);
      }
    });
    window.addEventListener('pointerup', (ev) => finishPointer(ev, false));
    window.addEventListener('pointercancel', (ev) => finishPointer(ev, true));
    window.addEventListener('blur', () => {
      if (activePointer) finishPointer(null, true);
    });

    const SPECIAL_KEYS = new Set([
      'Enter', 'Backspace', 'Tab', 'Escape',
      'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
    ]);
    stage.addEventListener('keydown', (ev) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (ev.isComposing) return;
      if (SPECIAL_KEYS.has(ev.key)) {
        ev.preventDefault();
        sendWs({ type: 'key', key: ev.key });
        return;
      }
      if (ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        ev.preventDefault();
        sendWs({ type: 'type', text: ev.key });
      }
    });
    stage.addEventListener('paste', (ev) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const text = ev.clipboardData && ev.clipboardData.getData('text');
      if (text) {
        ev.preventDefault();
        sendWs({ type: 'type', text });
      }
    });

    document.getElementById('openSigninBtn').addEventListener('click', () => {
      connectWs('https://www.zhihu.com/signin');
    });
    document.getElementById('openMineBtn').addEventListener('click', () => {
      connectWs('https://www.zhihu.com/collections/mine');
    });
    document.getElementById('reloadBtn').addEventListener('click', () => sendWs({ type: 'reload' }));
    document.getElementById('backBtn').addEventListener('click', () => sendWs({ type: 'back' }));
    document.getElementById('closeBrowserBtn').addEventListener('click', async () => {
      if (ws) ws.close();
      await api('/auth/api/browser/stop', { method: 'POST', body: '{}' });
      screenImg.style.display = 'none';
      stagePlaceholder.style.display = 'block';
      browserUrl.textContent = 'Browser closed cleanly.';
      setToast('Chromium shut down via Browser.close.');
    });

    function sendTypedInput() {
      const text = typeInput.value;
      if (!text) return;
      sendWs({ type: 'type', text });
      typeInput.value = '';
    }
    document.getElementById('sendTextBtn').addEventListener('click', sendTypedInput);
    typeInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.isComposing) {
        ev.preventDefault();
        sendTypedInput();
      }
    });
    document.getElementById('keyEnterBtn').addEventListener('click', () => sendWs({ type: 'key', key: 'Enter' }));
    document.getElementById('keyBackspaceBtn').addEventListener('click', () => sendWs({ type: 'key', key: 'Backspace' }));
    document.getElementById('scrollUpBtn').addEventListener('click', () => sendWs({ type: 'scroll', x: Math.round(viewportW / 2), y: Math.round(viewportH / 2), deltaX: 0, deltaY: -360 }));
    document.getElementById('scrollDownBtn').addEventListener('click', () => sendWs({ type: 'scroll', x: Math.round(viewportW / 2), y: Math.round(viewportH / 2), deltaX: 0, deltaY: 360 }));

    document.getElementById('resumeBtn').addEventListener('click', async () => {
      setToast('Resuming sync…');
      await api('/auth/api/sync/resume', { method: 'POST', body: '{}' });
      refreshStatus();
    });
    document.getElementById('syncNowBtn').addEventListener('click', async () => {
      setToast('Starting incremental sync…');
      await api('/auth/api/sync/incremental', { method: 'POST', body: '{}' });
      refreshStatus();
    });
    document.getElementById('backfillBtn').addEventListener('click', async () => {
      setToast('Starting backfill…');
      await api('/auth/api/sync/backfill', { method: 'POST', body: '{}' });
      refreshStatus();
    });
    document.getElementById('refreshCollsBtn').addEventListener('click', async () => {
      setToast('Refreshing collections from Zhihu…');
      const res = await api('/auth/api/collections/refresh', { method: 'POST', body: '{}' });
      const body = await res.json().catch(() => ({}));
      setToast(res.ok ? 'Collections refreshed.' : (body.error || 'Refresh failed'));
      refreshStatus();
    });
    document.getElementById('selectAllBtn').addEventListener('click', () => {
      collList.querySelectorAll('input[type="checkbox"]').forEach((cb) => { cb.checked = true; });
    });
    document.getElementById('saveSelBtn').addEventListener('click', async () => {
      const ids = Array.from(collList.querySelectorAll('input[type="checkbox"]:checked')).map((cb) => cb.value);
      await api('/auth/api/collections/selection', { method: 'PUT', body: JSON.stringify({ collectionIds: ids }) });
      setToast('Selection saved.');
      refreshStatus();
    });
    document.getElementById('logoutBtn').addEventListener('click', async () => {
      if (ws) ws.close();
      await fetch('/auth/logout', { method: 'POST' });
      location.replace('/auth');
    });

    refreshStatus();
    setInterval(refreshStatus, 5000);
  </script>
</body>
</html>`;
}
