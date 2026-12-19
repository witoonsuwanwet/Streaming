'use strict';

(function () {
  const viewport = document.getElementById('wall-viewport');
  const canvas = document.getElementById('wall-canvas');
  const emptyEl = document.getElementById('wall-empty');
  const wallInfo = document.getElementById('wall-info');
  const focusChips = document.getElementById('wall-focus-chips');
  const btnZoomOut = document.getElementById('btn-zoom-out');
  const btnZoomReset = document.getElementById('btn-zoom-reset');
  const btnZoomIn = document.getElementById('btn-zoom-in');
  const btnCtrl = document.getElementById('btn-wall-ctrl');
  const btnKbd = document.getElementById('btn-wall-kbd');
  const btnAudio = document.getElementById('btn-wall-audio');
  const btnFs = document.getElementById('btn-wall-fs');
  const kbdBar = document.getElementById('wall-kbd');
  const kbdInput = document.getElementById('wall-kbd-input');
  const btnSend = document.getElementById('btn-wall-send');
  const btnRclick = document.getElementById('btn-wall-rclick');
  const btnKbdClose = document.getElementById('btn-wall-kbd-close');
  const toastEl = document.getElementById('wall-toast');
  const audioEl = document.getElementById('wall-audio');

  let bounds = { minX: 0, minY: 0, width: 1920, height: 1080 };
  let baseWidth = 1200;
  let baseHeight = 400;
  let zoom = 1.0; // 1.0 = fit all screens, up to 4.0 (400%)
  let activeTiles = [];
  const peers = new Map();
  const peerSessionUrls = new Map(); // screenId -> WHEP session Location URL (R3-05)
  const peerGraceTimers = new Map();
  const peerReconnectTimers = new Map();
  let audioPc = null;
  let audioSessionUrl = null;
  let audioOn = false;

  function sendWhepDelete(url) {
    if (!url || !url.startsWith('/whep/')) return;
    try {
      fetch(url, { method: 'DELETE', keepalive: true }).catch(() => {});
    } catch {}
  }

  let inputWs = null;
  let inputWsReconnectTimer = null;
  let inputWsBackoffMs = 1500;
  let pageUnloading = false;
  let controlEnabled = false;
  let nextRightClick = false;
  let toastTimer = null;

  function showToast(msg, ms = 2500) {
    toastEl.textContent = msg;
    toastEl.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.add('hidden'), ms);
  }

  function waitIce(peer, maxMs) {
    return new Promise((resolve) => {
      if (peer.iceGatheringState === 'complete') return resolve();
      let done = false;
      let timer = null;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        peer.removeEventListener('icegatheringstatechange', onSt);
        resolve();
      };
      const onSt = () => { if (peer.iceGatheringState === 'complete') finish(); };
      peer.addEventListener('icegatheringstatechange', onSt);
      timer = setTimeout(finish, maxMs);
    });
  }

  // ===== Unified Virtual-Desktop Input WebSocket =====
  function connectInputWs() {
    if (inputWs || pageUnloading) return;
    clearTimeout(inputWsReconnectTimer);
    inputWsReconnectTimer = null;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const sock = new WebSocket(`${proto}//${location.host}/ws/input/wall?special=1`);
    inputWs = sock;
    sock.onopen = () => {
      inputWsBackoffMs = 1500;
    };
    sock.onclose = () => {
      if (inputWs === sock) {
        inputWs = null;
        if (!pageUnloading) {
          const delay = inputWsBackoffMs;
          inputWsBackoffMs = Math.min(10000, Math.round(inputWsBackoffMs * 1.6));
          inputWsReconnectTimer = setTimeout(connectInputWs, delay);
        }
      }
    };
  }
  connectInputWs();

  function sendInput(obj) {
    if (!controlEnabled) return;
    if (inputWs && inputWs.readyState === WebSocket.OPEN) {
      inputWs.send(JSON.stringify(obj));
    }
  }

  function releaseActiveDrag() {
    if (activePtr !== null) {
      const btn = activeBtn !== null ? activeBtn : 0;
      const pos = lastVirtPos || getVirtualPos(lastClientX, lastClientY);
      if (pos && inputWs && inputWs.readyState === WebSocket.OPEN) {
        inputWs.send(JSON.stringify({ t: 'up', btn, vx: pos.vx, vy: pos.vy }));
      }
      try { canvas.releasePointerCapture(activePtr); } catch {}
      activePtr = null;
      activeBtn = null;
    }
    if (panningPtr !== null) {
      try { canvas.releasePointerCapture(panningPtr); } catch {}
      panningPtr = null;
      canvas.classList.remove('panning');
    }
    stopEdgePan();
  }

  function setControl(on, silent = false) {
    if (!on && controlEnabled) {
      releaseActiveDrag();
    }
    controlEnabled = Boolean(on);
    canvas.classList.toggle('ctrl-active', controlEnabled);
    btnCtrl.classList.toggle('ctrl-on', controlEnabled);
    btnCtrl.textContent = controlEnabled ? 'กำลังลากข้ามจอ (ออก)' : 'ลากข้ามจอ: ปิด';
    if (!controlEnabled) {
      kbdBar.classList.add('hidden');
      kbdInput.blur();
      stopEdgePan();
      if (!silent) showToast('ออกจากโหมดควบคุมข้ามจอแล้ว');
    } else if (!silent) {
      showToast('เปิดโหมดลากข้ามจอแล้ว — ลากไปชิดขอบเพื่อเลื่อนจออัตโนมัติ (กด Esc เพื่อออก)');
    }
  }

  btnCtrl.addEventListener('click', () => setControl(!controlEnabled));

  // ===== Zoom & Focus Screen Helpers =====
  function applyZoom(newZoom, focusCenterRatioX = null, focusCenterRatioY = null) {
    const oldZoom = zoom;
    zoom = Math.max(1.0, Math.min(4.0, Math.round(newZoom * 100) / 100));
    btnZoomReset.textContent = `${Math.round(zoom * 100)}%`;
    viewport.classList.toggle('zoomed', zoom > 1.01);

    const prevW = baseWidth * oldZoom;
    const prevH = baseHeight * oldZoom;
    const prevCenterX = (viewport.scrollLeft + viewport.clientWidth / 2) / Math.max(1, prevW);
    const prevCenterY = (viewport.scrollTop + viewport.clientHeight / 2) / Math.max(1, prevH);

    const newW = Math.floor(baseWidth * zoom);
    const newH = Math.floor(baseHeight * zoom);
    canvas.style.width = `${newW}px`;
    canvas.style.height = `${newH}px`;

    const ratioX = focusCenterRatioX !== null ? focusCenterRatioX : prevCenterX;
    const ratioY = focusCenterRatioY !== null ? focusCenterRatioY : prevCenterY;
    if (zoom > 1.01) {
      viewport.scrollLeft = Math.max(0, ratioX * newW - viewport.clientWidth / 2);
      viewport.scrollTop = Math.max(0, ratioY * newH - viewport.clientHeight / 2);
    } else {
      viewport.scrollLeft = 0;
      viewport.scrollTop = 0;
    }
  }

  function focusOnTile(item) {
    // Zoom so the selected monitor fills ~75% of the browser width -> super easy to grab title bars!
    const tileRatioW = item.disp.width / bounds.width;
    const idealZoom = Math.min(3.5, Math.max(1.5, 0.72 / Math.max(0.15, tileRatioW)));
    const centerRatioX = ((item.disp.x - bounds.minX) + item.disp.width / 2) / bounds.width;
    const centerRatioY = ((item.disp.y - bounds.minY) + item.disp.height / 2) / bounds.height;
    applyZoom(idealZoom, centerRatioX, centerRatioY);
    showToast(`ซูมโฟกัสที่ ${item.screen.id.toUpperCase()} (${Math.round(zoom * 100)}%)`, 1600);
  }

  btnZoomIn.addEventListener('click', () => applyZoom(zoom + 0.4));
  btnZoomOut.addEventListener('click', () => applyZoom(zoom - 0.4));
  btnZoomReset.addEventListener('click', () => applyZoom(1.0));

  // ===== Audio Stream =====
  async function startAudio() {
    stopAudio();
    try {
      const peer = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' });
      audioPc = peer;
      if (typeof peer.addTransceiver === 'function') {
        peer.addTransceiver('audio', { direction: 'recvonly' });
      }
      peer.ontrack = (ev) => {
        if (audioPc !== peer) return;
        audioEl.srcObject = ev.streams && ev.streams[0] ? ev.streams[0] : new MediaStream([ev.track]);
        try { if (ev.receiver && 'playoutDelayHint' in ev.receiver) ev.receiver.playoutDelayHint = 0.02; } catch {}
        audioEl.muted = false;
        audioEl.play().catch(() => {});
      };
      const onAudioDrop = () => {
        if (audioPc !== peer) return;
        if (['failed', 'closed'].includes(peer.iceConnectionState) || ['failed', 'closed'].includes(peer.connectionState)) {
          stopAudio();
          showToast('สตรีมเสียงหลุดการเชื่อมต่อ กดปุ่มเสียงเพื่อเชื่อมต่อใหม่');
        }
      };
      peer.oniceconnectionstatechange = onAudioDrop;
      peer.onconnectionstatechange = onAudioDrop;

      const offer = await peer.createOffer({ offerToReceiveAudio: true });
      await peer.setLocalDescription(offer);
      await waitIce(peer, 300);
      const res = await fetch('/whep/audio/whep', {
        method: 'POST',
        headers: { 'Content-Type': 'application/sdp' },
        body: peer.localDescription.sdp,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const loc = res.headers.get('Location');
      const ans = await res.text();
      if (audioPc !== peer) {
        if (loc && loc.startsWith('/whep/')) sendWhepDelete(loc);
        return;
      }
      if (loc && loc.startsWith('/whep/')) {
        audioSessionUrl = loc;
      }
      await peer.setRemoteDescription({ type: 'answer', sdp: ans });
      audioOn = true;
      btnAudio.textContent = 'เสียง: เปิด';
      btnAudio.classList.add('audio-on');
      showToast('เปิดเสียงจาก PC เรียบร้อย');
    } catch {
      stopAudio();
      showToast('ยังไม่พบสตรีมเสียง (ตรวจการตั้งค่าเสียงใน Admin)');
    }
  }

  function stopAudio() {
    if (audioSessionUrl) {
      const delUrl = audioSessionUrl;
      audioSessionUrl = null;
      sendWhepDelete(delUrl);
    }
    if (audioPc) { try { audioPc.close(); } catch {} audioPc = null; }
    audioEl.srcObject = null;
    audioOn = false;
    btnAudio.textContent = 'เสียง: ปิด';
    btnAudio.classList.remove('audio-on');
  }

  btnAudio.addEventListener('click', () => (audioOn ? stopAudio() : startAudio()));
  btnFs.addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else document.documentElement.requestFullscreen().catch(() => {});
  });

  // ===== Keyboard Bar =====
  btnKbd.addEventListener('click', () => {
    const opening = kbdBar.classList.contains('hidden');
    if (opening && !controlEnabled) setControl(true, true);
    kbdBar.classList.toggle('hidden', !opening);
    if (opening) setTimeout(() => kbdInput.focus(), 40);
  });
  btnKbdClose.addEventListener('click', () => { kbdBar.classList.add('hidden'); kbdInput.blur(); });
  btnSend.addEventListener('click', () => {
    if (kbdInput.value) { sendInput({ t: 'text', text: kbdInput.value }); kbdInput.value = ''; }
    kbdInput.focus();
  });
  kbdInput.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      if (kbdInput.value) { sendInput({ t: 'text', text: kbdInput.value }); kbdInput.value = ''; }
      else sendInput({ t: 'key', key: 'Enter' });
    } else if (e.key === 'Backspace' && !kbdInput.value) {
      e.preventDefault();
      sendInput({ t: 'key', key: 'Backspace' });
    }
  });
  btnRclick.addEventListener('click', () => {
    nextRightClick = !nextRightClick;
    btnRclick.textContent = nextRightClick ? 'คลิกขวาถัดไป: เปิด' : 'คลิกขวาถัดไป: ปิด';
    btnRclick.classList.toggle('primary', nextRightClick);
  });

  // ===== Virtual Desktop Coords (Zoom & Scroll Accurate!) =====
  function getVirtualPos(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const nx = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    return {
      vx: bounds.minX + nx * bounds.width,
      vy: bounds.minY + ny * bounds.height,
    };
  }

  // ===== Auto-Edge-Pan while dragging a program across monitors when zoomed in! =====
  let edgePanTimer = null;
  let lastClientX = 0;
  let lastClientY = 0;

  function startEdgePan() {
    if (edgePanTimer) return;
    edgePanTimer = setInterval(() => {
      if (!controlEnabled || activePtr === null || zoom <= 1.01) return;
      const vpRect = viewport.getBoundingClientRect();
      const edge = 75;
      let dx = 0;
      let dy = 0;
      if (lastClientX < vpRect.left + edge) dx = -18;
      else if (lastClientX > vpRect.right - edge) dx = 18;
      if (lastClientY < vpRect.top + edge) dy = -14;
      else if (lastClientY > vpRect.bottom - edge) dy = 14;
      if (dx !== 0 || dy !== 0) {
        viewport.scrollLeft += dx;
        viewport.scrollTop += dy;
        const pos = getVirtualPos(lastClientX, lastClientY);
        if (pos) sendInput({ t: 'move', vx: pos.vx, vy: pos.vy });
      }
    }, 24);
  }

  function stopEdgePan() {
    clearInterval(edgePanTimer);
    edgePanTimer = null;
  }

  let lastMove = 0;
  let activePtr = null;
  let activeBtn = null;
  let lastVirtPos = null;
  let panningPtr = null;
  let panStartX = 0;
  let panStartY = 0;
  let panScrollL = 0;
  let panScrollT = 0;

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  canvas.addEventListener('pointerdown', (e) => {
    lastClientX = e.clientX;
    lastClientY = e.clientY;

    // Pan mode when NOT controlling (or middle mouse button anytime!)
    if (!controlEnabled || e.button === 1) {
      if (zoom > 1.01) {
        e.preventDefault();
        panningPtr = e.pointerId;
        panStartX = e.clientX;
        panStartY = e.clientY;
        panScrollL = viewport.scrollLeft;
        panScrollT = viewport.scrollTop;
        canvas.classList.add('panning');
        try { canvas.setPointerCapture(e.pointerId); } catch {}
      }
      return;
    }

    e.preventDefault();
    const pos = getVirtualPos(e.clientX, e.clientY);
    if (!pos) return;
    activePtr = e.pointerId;
    lastVirtPos = pos;
    try { canvas.setPointerCapture(e.pointerId); } catch {}
    startEdgePan();

    let btn = e.button;
    if (nextRightClick) {
      btn = 2;
      nextRightClick = false;
      btnRclick.textContent = 'คลิกขวาถัดไป: ปิด';
      btnRclick.classList.remove('primary');
    }
    activeBtn = btn;
    sendInput({ t: 'down', btn, vx: pos.vx, vy: pos.vy });
  });

  canvas.addEventListener('pointermove', (e) => {
    lastClientX = e.clientX;
    lastClientY = e.clientY;

    if (panningPtr === e.pointerId) {
      viewport.scrollLeft = panScrollL - (e.clientX - panStartX);
      viewport.scrollTop = panScrollT - (e.clientY - panStartY);
      return;
    }

    if (!controlEnabled) return;
    if (e.pointerType === 'touch' && activePtr !== e.pointerId) return;
    const now = performance.now();
    if (now - lastMove < 14) return;
    lastMove = now;
    const pos = getVirtualPos(e.clientX, e.clientY);
    if (!pos) return;
    lastVirtPos = pos;
    sendInput({ t: 'move', vx: pos.vx, vy: pos.vy });
  });

  const handlePointerEnd = (e) => {
    if (panningPtr === e.pointerId) {
      panningPtr = null;
      canvas.classList.remove('panning');
      try { canvas.releasePointerCapture(e.pointerId); } catch {}
      return;
    }
    if (!controlEnabled) return;
    if (activePtr !== null && activePtr !== e.pointerId) return;
    e.preventDefault();
    stopEdgePan();
    const pos = getVirtualPos(e.clientX, e.clientY) || lastVirtPos;
    const btn = activeBtn !== null ? activeBtn : e.button;
    if (pos) sendInput({ t: 'up', btn, vx: pos.vx, vy: pos.vy });
    if (activePtr === e.pointerId) {
      activePtr = null;
      activeBtn = null;
      try { canvas.releasePointerCapture(e.pointerId); } catch {}
    }
  };

  canvas.addEventListener('pointerup', handlePointerEnd);
  canvas.addEventListener('pointercancel', handlePointerEnd);

  // Ctrl + Wheel zooms smoothly; normal Wheel scrolls Windows when controlling!
  viewport.addEventListener('wheel', (e) => {
    if (e.ctrlKey) {
      e.preventDefault();
      applyZoom(zoom + (e.deltaY < 0 ? 0.25 : -0.25));
      return;
    }
    if (!controlEnabled) return;
    e.preventDefault();
    const pos = getVirtualPos(e.clientX, e.clientY);
    if (!pos) return;
    sendInput({ t: 'wheel', dy: e.deltaY > 0 ? -120 : 120, vx: pos.vx, vy: pos.vy });
  }, { passive: false });

  // Instant 1-press Escape / F9 exits Control Mode (Capture phase — never swallowed!)
  window.addEventListener('keydown', (e) => {
    if (controlEnabled && (e.key === 'Escape' || e.key === 'F9')) {
      e.preventDefault();
      e.stopPropagation();
      setControl(false);
      return;
    }
    if (!controlEnabled || document.activeElement === kbdInput) return;
    if (['Shift', 'Control', 'Alt'].includes(e.key)) return;
    e.preventDefault();
    sendInput({ t: 'key', key: e.key, code: e.code || '', ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey });
  }, true);

  // ===== Layout & WebRTC Tiles =====
  function layoutCanvas() {
    if (activeTiles.length === 0) return;
    // Use offsetWidth/offsetHeight so zoomed scrollbars never progressively shrink baseWidth/baseHeight on resize!
    const vw = viewport.offsetWidth - 32;
    const vh = viewport.offsetHeight - 32;
    if (vw <= 0 || vh <= 0) return;

    const aspect = bounds.width / bounds.height;
    let cw = vw;
    let ch = cw / aspect;
    if (ch > vh) {
      ch = vh;
      cw = ch * aspect;
    }
    baseWidth = Math.floor(cw);
    baseHeight = Math.floor(ch);

    for (const item of activeTiles) {
      const leftPct = ((item.disp.x - bounds.minX) / bounds.width) * 100;
      const topPct = ((item.disp.y - bounds.minY) / bounds.height) * 100;
      const wPct = (item.disp.width / bounds.width) * 100;
      const hPct = (item.disp.height / bounds.height) * 100;
      item.el.style.left = `${leftPct}%`;
      item.el.style.top = `${topPct}%`;
      item.el.style.width = `${wPct}%`;
      item.el.style.height = `${hPct}%`;
    }

    applyZoom(zoom);
  }

  window.addEventListener('resize', layoutCanvas);

  function scheduleTileReconnect(screenId, videoEl, delayMs = 2000) {
    if (pageUnloading) return;
    clearTimeout(peerReconnectTimers.get(screenId));
    const t = setTimeout(() => {
      peerReconnectTimers.delete(screenId);
      if (!pageUnloading) startTileStream(screenId, videoEl);
    }, delayMs);
    peerReconnectTimers.set(screenId, t);
  }

  function closeTilePeer(screenId, expectedPeer, videoEl) {
    clearTimeout(peerGraceTimers.get(screenId));
    peerGraceTimers.delete(screenId);
    if (expectedPeer && peers.get(screenId) !== expectedPeer) return false;
    const delUrl = peerSessionUrls.get(screenId);
    if (delUrl) {
      peerSessionUrls.delete(screenId);
      sendWhepDelete(delUrl);
    }
    const target = peers.get(screenId);
    peers.delete(screenId); // delete BEFORE close() so oniceconnectionstatechange never double-schedules reconnect!
    if (target) {
      try { target.close(); } catch {}
    }
    if (videoEl) videoEl.srcObject = null;
    return true;
  }

  async function startTileStream(screenId, videoEl) {
    if (peers.has(screenId) || pageUnloading) return;
    let peer;
    try {
      peer = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' });
      peers.set(screenId, peer);
      if (typeof peer.addTransceiver === 'function') {
        peer.addTransceiver('video', { direction: 'recvonly' });
      }
    } catch {
      scheduleTileReconnect(screenId, videoEl, 2500);
      return;
    }

    const remoteStream = new MediaStream();
    videoEl.srcObject = remoteStream;

    peer.ontrack = (ev) => {
      if (peers.get(screenId) !== peer) return;
      if (!remoteStream.getTracks().includes(ev.track)) {
        remoteStream.addTrack(ev.track);
      }
      if (videoEl.srcObject !== remoteStream) videoEl.srcObject = remoteStream;
      try { if (ev.receiver && 'playoutDelayHint' in ev.receiver) ev.receiver.playoutDelayHint = 0.02; } catch {}
      videoEl.play().catch(() => {});
    };

    const handleDrop = () => {
      if (peers.get(screenId) !== peer) return;
      const ice = peer.iceConnectionState;
      const conn = peer.connectionState;
      if (ice === 'connected' || ice === 'completed') {
        clearTimeout(peerGraceTimers.get(screenId));
        peerGraceTimers.delete(screenId);
        return;
      }
      if (ice === 'disconnected') {
        if (!peerGraceTimers.has(screenId)) {
          const gt = setTimeout(() => {
            peerGraceTimers.delete(screenId);
            if (peers.get(screenId) === peer && ['disconnected', 'failed', 'closed'].includes(peer.iceConnectionState)) {
              if (closeTilePeer(screenId, peer, videoEl)) scheduleTileReconnect(screenId, videoEl, 1800);
            }
          }, 5000);
          peerGraceTimers.set(screenId, gt);
        }
        return;
      }
      if (ice === 'failed' || ice === 'closed' || conn === 'failed' || conn === 'closed') {
        if (closeTilePeer(screenId, peer, videoEl)) scheduleTileReconnect(screenId, videoEl, 2000);
      }
    };
    peer.oniceconnectionstatechange = handleDrop;
    peer.onconnectionstatechange = handleDrop;

    try {
      const offer = await peer.createOffer({ offerToReceiveVideo: true });
      await peer.setLocalDescription(offer);
      await waitIce(peer, 300);
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const fetchTimer = ctrl ? setTimeout(() => ctrl.abort(), 5000) : null;
      let res;
      try {
        res = await fetch(`/whep/${screenId}/whep`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/sdp' },
          body: peer.localDescription.sdp,
          signal: ctrl ? ctrl.signal : undefined,
        });
      } finally {
        if (fetchTimer) clearTimeout(fetchTimer);
      }
      if (!res.ok) throw new Error('not ready');
      const loc = res.headers.get('Location');
      const ans = await res.text();
      if (peers.get(screenId) !== peer) {
        if (loc && loc.startsWith('/whep/')) sendWhepDelete(loc);
        return;
      }
      if (loc && loc.startsWith('/whep/')) {
        peerSessionUrls.set(screenId, loc);
      }
      await peer.setRemoteDescription({ type: 'answer', sdp: ans });
    } catch {
      if (closeTilePeer(screenId, peer, videoEl)) {
        scheduleTileReconnect(screenId, videoEl, 2200);
      }
    }
  }

  window.addEventListener('pagehide', () => {
    pageUnloading = true;
    clearTimeout(inputWsReconnectTimer);
    releaseActiveDrag();
    for (const t of peerGraceTimers.values()) clearTimeout(t);
    peerGraceTimers.clear();
    for (const t of peerReconnectTimers.values()) clearTimeout(t);
    peerReconnectTimers.clear();
    for (const [sid, url] of Array.from(peerSessionUrls.entries())) {
      peerSessionUrls.delete(sid);
      sendWhepDelete(url);
    }
    for (const [sid, p] of Array.from(peers.entries())) {
      peers.delete(sid);
      try { p.close(); } catch {}
    }
    stopAudio();
    if (inputWs) {
      try { inputWs.close(); } catch {}
      inputWs = null;
    }
  });

  async function bootWall() {
    try {
      const res = await fetch('/api/status', { cache: 'no-store' });
      const data = await res.json();
      const displays = data.displays || [];
      const enabledScreens = (data.screens || []).filter((s) => s.enabled || s.status === 'running' || s.status === 'standby');

      if (enabledScreens.length === 0) {
        canvas.classList.add('hidden');
        emptyEl.classList.remove('hidden');
        wallInfo.textContent = 'ไม่มีจอที่เปิดสตรีม';
        return;
      }

      emptyEl.classList.add('hidden');
      canvas.classList.remove('hidden');

      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      const items = enabledScreens.map((s, idx) => {
        const d = displays[s.displayIndex] || { x: idx * 1920, y: 0, width: s.width || 1920, height: s.height || 1080 };
        minX = Math.min(minX, d.x);
        minY = Math.min(minY, d.y);
        maxX = Math.max(maxX, d.x + d.width);
        maxY = Math.max(maxY, d.y + d.height);
        return { screen: s, disp: d };
      });

      bounds = {
        minX,
        minY,
        width: Math.max(1, maxX - minX),
        height: Math.max(1, maxY - minY),
      };

      wallInfo.textContent = `${items.length} จอ · ${bounds.width}×${bounds.height}`;
      canvas.innerHTML = '';
      focusChips.innerHTML = '';
      activeTiles = [];

      for (const item of items) {
        const tile = document.createElement('div');
        tile.className = 'wall-tile';
        tile.innerHTML = `<div class="tile-badge">${item.screen.id.toUpperCase()} · ${item.disp.width}×${item.disp.height}</div><video autoplay muted playsinline></video>`;
        canvas.appendChild(tile);
        const videoEl = tile.querySelector('video');
        const entry = { ...item, el: tile, videoEl };
        activeTiles.push(entry);
        startTileStream(item.screen.id, videoEl);

        const chip = document.createElement('button');
        chip.className = 'wbtn sm ghost';
        chip.textContent = item.screen.id.toUpperCase();
        chip.title = `ซูมโฟกัสที่ ${item.screen.id.toUpperCase()}`;
        chip.addEventListener('click', () => focusOnTile(entry));
        focusChips.appendChild(chip);
      }

      layoutCanvas();
    } catch {
      wallInfo.textContent = 'เชื่อมต่อ Host ไม่สำเร็จ';
    }
  }

  // Periodically refresh virtual desktop bounds so pointer mapping stays accurate after monitor/VDD changes (R3-28)
  let boundsRefreshTimer = null;
  async function refreshWallBounds() {
    if (pageUnloading || document.hidden || activeTiles.length === 0) return;
    try {
      const res = await fetch('/api/status', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      const displays = data.displays || [];
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (let i = 0; i < activeTiles.length; i++) {
        const entry = activeTiles[i];
        const freshScreen = (data.screens || []).find((s) => s.id === entry.screen.id);
        const dispIdx = freshScreen ? freshScreen.displayIndex : entry.screen.displayIndex;
        const d = displays[dispIdx];
        if (!d) continue;
        entry.disp = d;
        minX = Math.min(minX, d.x);
        minY = Math.min(minY, d.y);
        maxX = Math.max(maxX, d.x + d.width);
        maxY = Math.max(maxY, d.y + d.height);
      }
      if (Number.isFinite(minX) && Number.isFinite(maxX)) {
        const nextW = Math.max(1, maxX - minX);
        const nextH = Math.max(1, maxY - minY);
        if (bounds.minX !== minX || bounds.minY !== minY || bounds.width !== nextW || bounds.height !== nextH) {
          bounds = { minX, minY, width: nextW, height: nextH };
          wallInfo.textContent = `${activeTiles.length} จอ · ${bounds.width}×${bounds.height}`;
          layoutCanvas();
        }
      }
    } catch {}
  }

  window.addEventListener('focus', refreshWallBounds);
  boundsRefreshTimer = setInterval(refreshWallBounds, 12000);
  window.addEventListener('pagehide', () => { clearInterval(boundsRefreshTimer); });

  bootWall();
})();
