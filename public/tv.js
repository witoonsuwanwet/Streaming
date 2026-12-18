'use strict';

(function () {
  const menuView = document.getElementById('menu-view');
  const playerView = document.getElementById('player-view');
  const video = document.getElementById('video');
  const statusOverlay = document.getElementById('status-overlay');
  const statusText = document.getElementById('status-text');
  const statusSub = document.getElementById('status-sub');
  const statsBox = document.getElementById('stats-box');
  const hud = document.getElementById('hud');
  const hudLabel = document.getElementById('hud-label');
  const hudEngine = document.getElementById('hud-engine');
  const hudInputState = document.getElementById('hud-input-state');
  const hostInfo = document.getElementById('host-info');
  const btnPrefMode = document.getElementById('btn-pref-mode');
  const btnToggleLive = document.getElementById('btn-toggle-live');
  const btnAutoFree = document.getElementById('btn-auto-free');
  const sessionBadge = document.getElementById('session-badge');
  const menuToast = document.getElementById('menu-toast');

  // Unique Session ID generated fresh for EVERY new browser tab (never shared via localStorage!)
  const TAB_SESSION_ID = (typeof crypto !== 'undefined' && crypto.randomUUID)
    ? crypto.randomUUID()
    : `tab-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`;

  function detectDeviceLabel() {
    const ua = navigator.userAgent || '';
    if (/Android.*TV|GoogleTV|BRAVIA|AFT|MIBOX|SHIELD/i.test(ua)) return 'Android TV';
    if (/Android/i.test(ua)) return 'Android';
    if (/iPhone|iPad/i.test(ua)) return 'iOS';
    if (/Tizen/i.test(ua)) return 'Samsung TV';
    if (/Web0S|WebOS/i.test(ua)) return 'LG TV';
    return 'Browser';
  }
  const DEVICE_LABEL = detectDeviceLabel();
  if (sessionBadge) {
    sessionBadge.textContent = `Tab Session: ${TAB_SESSION_ID.slice(0, 8)} (${DEVICE_LABEL}) • ล็อกจอเฉพาะเครื่องจนกว่าจะปิด`;
  }

  const btnCtrlPill = document.getElementById('btn-ctrl-pill');
  const btnKbd = document.getElementById('btn-kbd');
  const btnFsPill = document.getElementById('btn-fs-pill');
  const btnMenuPill = document.getElementById('btn-menu-pill');
  const cornerPill = document.getElementById('corner-pill');

  let isSpecialMode = new URLSearchParams(location.search).get('special') === '1';
  const kbdDrawer = document.getElementById('kbd-drawer');
  const kbdInput = document.getElementById('kbd-input');
  const btnKbdSend = document.getElementById('btn-kbd-send');
  const btnKbdClose = document.getElementById('btn-kbd-close');
  const btnRclickMode = document.getElementById('btn-rclick-mode');

  const btnToggleControl = document.getElementById('btn-toggle-control');
  const btnSwitchEngine = document.getElementById('btn-switch-engine');
  const btnFit = document.getElementById('btn-fit');
  const btnStats = document.getElementById('btn-stats');
  const btnBack = document.getElementById('btn-back');

  const standbyOverlay = document.getElementById('standby-overlay');
  const standbyLogoImg = document.getElementById('standby-logo-img');
  const standbyTitleEl = document.getElementById('standby-title');
  const standbySubtitleEl = document.getElementById('standby-subtitle');
  const standbyClockWrap = document.getElementById('standby-clock-wrap');
  const standbyClockEl = document.getElementById('standby-clock');
  const standbyDateEl = document.getElementById('standby-date');
  const standbyScreenBadge = document.getElementById('standby-screen-badge');

  const screenGrid = document.getElementById('screen-grid');
  const hudScreenJumps = document.getElementById('hud-screen-jumps');
  let cards = [];
  let renderedWallSig = '';
  const MODES = ['auto', 'webrtc', 'mse'];
  const MODE_LABELS = {
    auto: 'อัตโนมัติ (WebRTC → MSE)',
    webrtc: 'WebRTC เท่านั้น (หน่วงต่ำสุด)',
    mse: 'MSE fMP4 เท่านั้น (รองรับสูงสุด)',
  };

  let preferredMode = localStorage.getItem('lanExtendMode') || 'auto';
  if (!MODES.includes(preferredMode)) preferredMode = 'auto';

  // Default to ultra-fast native JPEG thumbnails (~14KB, <100ms, zero TV decoder load!)
  // Users can still toggle Live 60fps WebRTC previews if desired.
  let livePreviewsEnabled = localStorage.getItem('lanExtendLivePreviews') === '1';
  const previewPeers = new Map(); // screenId -> RTCPeerConnection
  let thumbRefreshTimer = null;

  let currentScreen = null;
  let activeEngine = null;
  let manualForcedEngine = null;
  let pc = null;
  let whepSessionUrl = null;
  let ws = null;
  let inputWs = null;
  let inputWsReconnectTimer = null;
  let inputWsBackoffMs = 1500;
  let mediaSource = null;
  let mediaSourceUrl = null;
  let sourceBuffer = null;
  let activeMseCodec = null;
  let mseQueue = [];
  let mseQueueBytes = 0;
  let reconnectTimer = null;
  let fallbackTimer = null;
  let iceGraceTimer = null;
  let driftTimer = null;
  let statsTimer = null;
  let menuPollTimer = null;
  let heartbeatTimer = null;
  let toastTimer = null;
  let wakeLock = null;
  let openingPlayer = false;
  let latestNetworkType = 'wifi';
  let lastStatsVideoBytes = 0;
  let lastStatsTs = 0;
  let mseBytesReceived = 0;
  let lastMseStatsBytes = 0;
  let lastMseStatsTs = 0;

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  let reconnectAttempts = 0;
  let webrtcDropTimes = [];
  let autoPreferMse = false;
  let latestScreensData = [];
  let latestDuplicateData = null;
  let latestRuntimeMode = 'extend';
  let screenControlMap = {}; // screenId -> { audioVolume, audioMuted, standby }
  let standbyConfig = {
    title: 'RECRUIT TRAINING CENTER ACADEMIC SYSTEM',
    subtitle: 'กรุณารอสักครู่ — กำลังเตรียมการนำเสนอ',
    showClock: true,
    theme: 'executive',
    logoUrl: '/standby-logo.png',
    logoUpdatedAt: 0,
  };
  let standbyClockTimer = null;
  let initialAutoFocused = false;
  const linkWall = document.querySelector('a[href="/wall"]');

  function showToast(msg, ms = 3200) {
    if (!menuToast) return;
    menuToast.textContent = msg;
    menuToast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => menuToast.classList.add('hidden'), ms);
  }

  async function acquireLock(screenId) {
    try {
      const res = await fetch(`/api/locks/${screenId}/acquire`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: TAB_SESSION_ID, deviceLabel: DEVICE_LABEL }),
      });
      const data = await res.json();
      return { ok: res.ok && data.ok, data };
    } catch (err) {
      return { ok: false, data: { reason: 'network_error', message: err.message } };
    }
  }

  function startHeartbeat(screenId) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(async () => {
      if (currentScreen !== screenId) return;
      try {
        const res = await fetch(`/api/locks/${screenId}/heartbeat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: TAB_SESSION_ID }),
        });
        if (currentScreen !== screenId) return;
        if (res.status === 409) {
          const body = await res.json().catch(() => ({}));
          if (currentScreen !== screenId) return;
          if (body.reason === 'not_locked') {
            // Wi-Fi hiccup expired the lock — silently re-claim it instead of kicking TV back to menu!
            await acquireLock(screenId);
            return;
          }
          // Lock was explicitly force-unlocked by Admin or taken by another device
          returnToMenu();
          showToast(
            body.reason === 'owned_by_other'
              ? `${screenId.toUpperCase()} ถูกเปิดใช้งานโดยเครื่องอื่นแล้ว`
              : `${screenId.toUpperCase()} ถูกปลดล็อกโดยผู้ดูแลระบบ`
          );
        }
      } catch {}
    }, 3000);
  }

  function stopHeartbeat() {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }

  function releaseLockAsync(screenId = null) {
    stopHeartbeat();
    fetch('/api/locks/release', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: TAB_SESSION_ID, screenId }),
      keepalive: true,
    }).catch(() => {});
  }

  function releaseLockBeacon() {
    if (!currentScreen || currentScreen === 'mirror') return;
    const payload = JSON.stringify({ sessionId: TAB_SESSION_ID, screenId: currentScreen });
    if (navigator.sendBeacon) {
      navigator.sendBeacon('/api/locks/release', new Blob([payload], { type: 'application/json' }));
    } else {
      releaseLockAsync(currentScreen);
    }
  }

  window.addEventListener('pagehide', releaseLockBeacon);
  window.addEventListener('beforeunload', releaseLockBeacon);

  let controlEnabled = false; // Default OFF — view-only until user explicitly clicks Control button!
  let nextClickRight = false;
  let pillIdleTimer = null;

  function isControlUiBusy() {
    if (controlEnabled) return true;
    if (!hud.classList.contains('hidden') || !kbdDrawer.classList.contains('hidden')) return true;
    const ae = document.activeElement;
    if (ae && ae.closest && ae.closest('#corner-pill, #hud, #kbd-drawer')) return true;
    return false;
  }

  function hideCornerPill() {
    clearTimeout(pillIdleTimer);
    if (cornerPill) cornerPill.classList.add('pill-hidden');
  }

  const PILL_AUTO_HIDE_MS = 60000;
  const PILL_LEAVE_HIDE_MS = 45000;
  const PILL_EXIT_CTRL_MS = 30000;
  let uiOpenedAt = 0;

  function showCornerPill(autoHideMs = PILL_AUTO_HIDE_MS) {
    if (!cornerPill || playerView.classList.contains('hidden')) return;
    if (cornerPill.classList.contains('pill-hidden')) uiOpenedAt = Date.now();
    cornerPill.classList.remove('pill-hidden');
    clearTimeout(pillIdleTimer);
    if (!controlEnabled && autoHideMs > 0) {
      pillIdleTimer = setTimeout(() => {
        if (isControlUiBusy()) return;
        cornerPill.classList.add('pill-hidden');
      }, autoHideMs);
    }
  }

  // Never show control bar on mouse move — ONLY when user clicks/taps the stream browser screen (or uses TV remote keys)!
  playerView.addEventListener('pointerdown', (e) => {
    if (e.target.closest('#corner-pill, #hud, #kbd-drawer')) return;
    if (controlEnabled) return; // When control mode is ON, clicks go to Windows desktop
    // Guard against Android TV synthetic pointerdown right after D-pad/OK opens the bar or HUD
    if (Date.now() - uiOpenedAt < 700) return;

    if (!hud.classList.contains('hidden') || !kbdDrawer.classList.contains('hidden')) {
      hud.classList.add('hidden');
      kbdDrawer.classList.add('hidden');
      showCornerPill(PILL_LEAVE_HIDE_MS);
      return;
    }

    if (cornerPill.classList.contains('pill-hidden')) {
      showCornerPill(PILL_AUTO_HIDE_MS);
    } else {
      hideCornerPill();
    }
  });

  // While the control bar is ALREADY open, keep refreshing its countdown as the slow TV remote cursor moves toward it
  // Listen to both pointermove and mousemove for full compatibility with Android TV virtual cursors
  let lastPillMoveExtend = 0;
  function extendPillTimerOnMove() {
    if (controlEnabled || !cornerPill || cornerPill.classList.contains('pill-hidden')) return;
    if (isControlUiBusy()) return;
    const now = Date.now();
    if (now - lastPillMoveExtend < 500) return;
    lastPillMoveExtend = now;
    showCornerPill(PILL_AUTO_HIDE_MS);
  }
  playerView.addEventListener('pointermove', extendPillTimerOnMove);
  playerView.addEventListener('mousemove', extendPillTimerOnMove);

  cornerPill.addEventListener('mouseenter', () => {
    if (!cornerPill.classList.contains('pill-hidden')) {
      clearTimeout(pillIdleTimer);
    }
  });
  cornerPill.addEventListener('mouseleave', () => {
    if (!isControlUiBusy() && !cornerPill.classList.contains('pill-hidden')) {
      showCornerPill(PILL_LEAVE_HIDE_MS);
    }
  });
  // Keep control bar & HUD open while TV remote focus is moving inside them
  cornerPill.addEventListener('focusin', () => clearTimeout(pillIdleTimer));
  hud.addEventListener('focusin', () => clearTimeout(pillIdleTimer));
  cornerPill.addEventListener('focusout', () => {
    setTimeout(() => {
      if (!isControlUiBusy() && !cornerPill.classList.contains('pill-hidden')) {
        showCornerPill(PILL_LEAVE_HIDE_MS);
      }
    }, 80);
  });
  let showStats = false;
  let fillScreen = false;
  let lastFrameCount = 0;
  let lastFrameTs = 0;
  let measuredFps = 0;

  function updatePrefButton() {
    btnPrefMode.textContent = MODE_LABELS[preferredMode];
  }
  updatePrefButton();

  function updateLivePreviewBtn() {
    btnToggleLive.textContent = livePreviewsEnabled ? 'พรีวิว: วิดีโอสด' : 'พรีวิว: ภาพไว';
  }
  updateLivePreviewBtn();

  btnPrefMode.addEventListener('click', () => {
    const idx = (MODES.indexOf(preferredMode) + 1) % MODES.length;
    preferredMode = MODES[idx];
    localStorage.setItem('lanExtendMode', preferredMode);
    updatePrefButton();
  });

  btnToggleLive.addEventListener('click', () => {
    livePreviewsEnabled = !livePreviewsEnabled;
    localStorage.setItem('lanExtendLivePreviews', livePreviewsEnabled ? '1' : '0');
    updateLivePreviewBtn();
    if (!livePreviewsEnabled) {
      stopAllPreviews();
      startThumbLoop();
    } else {
      stopThumbLoop();
      pollMenuStatus();
    }
  });

  // ===== Live Multi-Screen Wall Previews (WebRTC) =====
  async function startPreview(screenId) {
    if (!livePreviewsEnabled || currentScreen || previewPeers.has(screenId)) return;
    if (typeof RTCPeerConnection === 'undefined') return;

    const vid = document.getElementById(`preview-${screenId}`);
    const ph = document.getElementById(`ph-${screenId}`);
    if (!vid) return;

    let peer;
    try {
      peer = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' });
      previewPeers.set(screenId, peer);
      if (typeof peer.addTransceiver === 'function') {
        peer.addTransceiver('video', { direction: 'recvonly' });
      }
    } catch {
      stopPreview(screenId);
      return;
    }

    peer.ontrack = (ev) => {
      if (previewPeers.get(screenId) !== peer) return;
      vid.srcObject = ev.streams && ev.streams[0] ? ev.streams[0] : new MediaStream([ev.track]);
      vid.play().catch(() => {});
      if (ph) ph.classList.add('hidden');
    };

    peer.oniceconnectionstatechange = () => {
      if (previewPeers.get(screenId) !== peer) return;
      if (['failed', 'closed', 'disconnected'].includes(peer.iceConnectionState)) {
        stopPreview(screenId);
      }
    };

    try {
      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      await waitIceGather(peer, 300);

      const res = await fetch(`/whep/${screenId}/whep`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/sdp' },
        body: peer.localDescription.sdp,
      });
      if (!res.ok) throw new Error('not ready');
      const answerSdp = await res.text();
      if (previewPeers.get(screenId) !== peer) return;
      await peer.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    } catch {
      stopPreview(screenId);
    }
  }

  function stopPreview(screenId) {
    const peer = previewPeers.get(screenId);
    if (peer) {
      try { peer.close(); } catch {}
      previewPeers.delete(screenId);
    }
    const vid = document.getElementById(`preview-${screenId}`);
    const ph = document.getElementById(`ph-${screenId}`);
    if (vid) vid.srcObject = null;
    if (ph) ph.classList.remove('hidden');
  }

  function stopAllPreviews() {
    for (const id of Array.from(previewPeers.keys())) {
      stopPreview(id);
    }
  }

  function renderDynamicWall(items) {
    const sig = items.map((s) => `${s.id}:${s.isDuplicate ? 'dup' : 'ext'}`).join(',');
    if (sig === renderedWallSig) return;
    renderedWallSig = sig;

    stopAllPreviews();
    if (screenGrid) {
      screenGrid.classList.remove('cols-1', 'cols-2', 'cols-3', 'cols-4');
      if (items.length === 1) screenGrid.classList.add('cols-1');
      else if (items.length === 2) screenGrid.classList.add('cols-2');
      else if (items.length === 3) screenGrid.classList.add('cols-3');
      else if (items.length === 4) screenGrid.classList.add('cols-4');
      else if (items.length >= 5) screenGrid.classList.add('cols-3');

      screenGrid.innerHTML = items
        .map(
          (s) => `
        <button class="screen-card ${s.isDuplicate ? 'duplicate-card' : ''}" data-screen="${s.id}" tabindex="0">
          <div class="preview-box">
            <img class="preview-thumb hidden" id="thumb-${s.id}" alt="${s.id}">
            <video class="preview-video hidden" id="preview-${s.id}" autoplay muted playsinline></video>
            <div class="preview-placeholder" id="ph-${s.id}">กำลังโหลดภาพ ${s.isDuplicate ? 'DUPLICATE' : s.id.toUpperCase()}...</div>
            <div class="lock-banner hidden" id="lock-${s.id}">กำลังใช้งานโดยเครื่องอื่น</div>
            <span class="pill offline" id="pill-${s.id}">รอสัญญาณ</span>
          </div>
          <div class="card-body">
            <div class="card-row">
              <span class="tv-num">${s.isDuplicate ? 'DUPLICATE' : s.id.toUpperCase()}</span>
              <span class="card-title" id="title-${s.id}">${s.name !== s.id.toUpperCase() ? escapeHtml(s.name) : ''}</span>
            </div>
            <div class="card-footer-row">
              <div class="card-meta" id="meta-${s.id}">${s.width}×${s.height} · ${s.fps}fps</div>
              ${s.isDuplicate
                ? `<span class="dup-chip">ไม่จำกัดเครื่อง</span>`
                : `<span class="special-chip" data-special="${s.id}" title="เปิดควบคุมจอนี้โดยไม่แย่งล็อก TV">ควบคุมพิเศษ</span>`}
            </div>
          </div>
        </button>`
        )
        .join('');

      cards = Array.from(screenGrid.querySelectorAll('.screen-card'));
      cards.forEach((card) => {
        card.addEventListener('click', () => tryOpenPlayer(card.dataset.screen, false));
      });
      screenGrid.querySelectorAll('.special-chip').forEach((chip) => {
        chip.addEventListener('click', (e) => {
          e.stopPropagation();
          tryOpenPlayer(chip.dataset.special, true);
        });
      });
    }

    if (hudScreenJumps) {
      hudScreenJumps.innerHTML = items
        .map((s) => `<button class="hud-btn screen-jump" data-jump="${s.id}">${s.isDuplicate ? 'DUPLICATE' : s.id.toUpperCase()}</button>`)
        .join('');
      hudScreenJumps.querySelectorAll('.screen-jump').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const targetId = btn.dataset.jump;
          if (targetId === currentScreen) {
            hud.classList.add('hidden');
            return;
          }
          if (!isSpecialMode && targetId !== 'mirror') {
            const res = await acquireLock(targetId);
            if (!res.ok) {
              const holder = res.data && res.data.lock ? res.data.lock.clientIp : 'เครื่องอื่น';
              showToast(`${targetId.toUpperCase()} ถูกใช้งานอยู่โดย ${holder}`);
              return;
            }
          }
          if (currentScreen && currentScreen !== 'mirror' && !isSpecialMode && targetId === 'mirror') {
            releaseLockAsync(currentScreen);
          }
          hud.classList.add('hidden');
          connectStream(targetId);
        });
      });
    }
  }

  function updateHudLockStates(items) {
    document.querySelectorAll('.screen-jump').forEach((btn) => {
      const id = btn.dataset.jump;
      if (id === 'mirror') {
        btn.classList.remove('locked-btn');
        btn.textContent = 'DUPLICATE';
        return;
      }
      const s = items.find((x) => x.id === id);
      const lockedByOther = s && s.lock && s.lock.sessionId !== TAB_SESSION_ID;
      btn.classList.toggle('locked-btn', Boolean(lockedByOther));
      btn.textContent = lockedByOther ? `ล็อก ${id.toUpperCase()}` : id.toUpperCase();
    });
  }

  async function pollMenuStatus() {
    try {
      const res = await fetch('/api/status', { cache: 'no-store' });
      const data = await res.json();
      latestRuntimeMode = data.runtimeMode || 'extend';
      latestNetworkType = data.detectedNetworkType || data.networkMode || 'wifi';
      latestDuplicateData = data.duplicate || null;
      if (data.standby && typeof data.standby === 'object') {
        standbyConfig = { ...standbyConfig, ...data.standby };
      }
      if (latestDuplicateData) {
        screenControlMap.mirror = {
          audioVolume: typeof latestDuplicateData.audioVolume === 'number' ? latestDuplicateData.audioVolume : 100,
          audioMuted: Boolean(latestDuplicateData.audioMuted),
          standby: Boolean(latestDuplicateData.standby),
        };
      }
      (data.screens || []).forEach((s) => {
        screenControlMap[s.id] = {
          audioVolume: typeof s.audioVolume === 'number' ? s.audioVolume : 100,
          audioMuted: Boolean(s.audioMuted),
          standby: Boolean(s.standby),
        };
      });
      if (currentScreen) applyCurrentScreenControls();

      const displayItems = [];
      if (latestRuntimeMode === 'duplicate') {
        if (latestDuplicateData) displayItems.push({ ...latestDuplicateData, id: 'mirror', isDuplicate: true });
      } else {
        (data.screens || []).forEach((s) => displayItems.push({ ...s, isDuplicate: false }));
        if (latestDuplicateData && latestDuplicateData.enabled !== false) {
          displayItems.push({ ...latestDuplicateData, id: 'mirror', isDuplicate: true });
        }
      }
      latestScreensData = displayItems;

      if (linkWall) linkWall.classList.toggle('hidden', latestRuntimeMode === 'duplicate');
      if (btnAutoFree) btnAutoFree.classList.toggle('hidden', latestRuntimeMode === 'duplicate');

      renderDynamicWall(displayItems);
      updateHudLockStates(displayItems);

      if (currentScreen) return;

      const modeTag = latestRuntimeMode === 'duplicate' ? 'Duplicate' : 'Extend+Dup';
      hostInfo.textContent = `${data.network.primaryIp} · ${data.encoder.active} · ${modeTag}`;

      displayItems.forEach((s) => {
        const card = cards.find((c) => c.dataset.screen === s.id);
        const pill = document.getElementById(`pill-${s.id}`);
        const lockEl = document.getElementById(`lock-${s.id}`);
        const title = document.getElementById(`title-${s.id}`);
        const meta = document.getElementById(`meta-${s.id}`);
        const ph = document.getElementById(`ph-${s.id}`);

        const lockedByOther = !s.isDuplicate && Boolean(s.lock && s.lock.sessionId !== TAB_SESSION_ID);

        if (title) {
          if (s.sourceType === 'window' && (s.windowTitle || s.windowProcess)) {
            const proc = s.windowProcess ? `[${s.windowProcess}] ` : '';
            title.textContent = `หน้าต่าง: ${proc}${s.windowTitle || ''}`;
          } else {
            title.textContent = s.name || (s.isDuplicate ? 'แชร์จอเดียวกัน' : s.id.toUpperCase());
          }
        }
        if (meta) {
          const w = s.effectiveWidth || s.width;
          const h = s.effectiveHeight || s.height;
          const f = s.effectiveFps || s.fps;
          const br = s.effectiveBitrateKbps || s.bitrateKbps;
          const srcMode = s.sourceType === 'window' ? 'เฉพาะหน้าต่าง · ' : '';
          meta.textContent = `${srcMode}${w}×${h} · ${f} fps · ${(br / 1000).toFixed(1)} Mbps${s.usingAutoQuality ? ' (Auto)' : ''}`;
        }

        if (card) {
          card.classList.toggle('locked', lockedByOther);
          card.setAttribute('aria-disabled', lockedByOther ? 'true' : 'false');
        }

        if (lockEl) {
          if (lockedByOther) {
            lockEl.textContent = `ใช้งานอยู่\n${s.lock.deviceLabel} · ${s.lock.clientIp}`;
            lockEl.classList.remove('hidden');
          } else {
            lockEl.classList.add('hidden');
          }
        }

        const isReady = s.status === 'running' || s.status === 'standby' || s.enabled;

        if (pill) {
          if (s.isDuplicate) {
            const cnt = s.connectedDevices || s.viewers || 0;
            if (s.status === 'running') {
              pill.className = 'pill online';
              pill.textContent = `แชร์สด · ${cnt} เครื่อง`;
            } else if (s.status === 'standby' || s.enabled) {
              pill.className = 'pill online';
              pill.textContent = 'พร้อมแชร์ (ไม่จำกัดเครื่อง)';
            } else {
              pill.className = 'pill offline';
              pill.textContent = 'ปิดอยู่';
            }
          } else if (lockedByOther) {
            pill.className = 'pill locked-pill';
            pill.textContent = 'ใช้งานอยู่';
          } else if (s.status === 'running') {
            pill.className = 'pill online';
            pill.textContent = `ว่าง · LIVE ${Math.round(s.liveFps || s.fps)}fps`;
          } else if (s.status === 'standby') {
            pill.className = 'pill online';
            pill.textContent = 'ว่าง · พร้อมเชื่อมต่อ';
          } else {
            pill.className = 'pill offline';
            pill.textContent = s.status === 'starting' ? 'กำลังเริ่ม...' : 'ปิดอยู่';
          }
        }

        if (s.status === 'running' && livePreviewsEnabled) {
          const vid = document.getElementById(`preview-${s.id}`);
          const img = document.getElementById(`thumb-${s.id}`);
          if (vid) vid.classList.remove('hidden');
          if (img) img.classList.add('hidden');
          startPreview(s.id);
        } else if (livePreviewsEnabled) {
          stopPreview(s.id);
          if (ph) ph.textContent = s.status === 'standby' ? 'กดเพื่อปลุกสตรีมทันที (On-Demand)' : 'จอยังไม่เปิดสตรีม';
        } else {
          stopPreview(s.id);
          if (!isReady && ph) {
            ph.textContent = 'จอยังไม่เปิดสตรีม';
          }
        }
      });

      // Auto-focus first FREE screen on initial load so TV 2 automatically highlights TV 2!
      if (!initialAutoFocused && latestScreensData.length > 0) {
        initialAutoFocused = true;
        const firstFreeRunning = latestScreensData.find((s) => s.status === 'running' && (!s.lock || s.lock.sessionId === TAB_SESSION_ID));
        const firstFreeAny = latestScreensData.find((s) => !s.lock || s.lock.sessionId === TAB_SESSION_ID);
        const target = firstFreeRunning || firstFreeAny;
        if (target) {
          const card = cards.find((c) => c.dataset.screen === target.id);
          if (card) card.focus();
        }
      }
    } catch {
      hostInfo.textContent = 'ไม่สามารถเชื่อมต่อ Host ได้';
    }
  }

  function refreshThumbnails() {
    if (document.hidden || currentScreen || livePreviewsEnabled) return;
    const ts = Date.now();
    latestScreensData.forEach((s) => {
      const img = document.getElementById(`thumb-${s.id}`);
      const vid = document.getElementById(`preview-${s.id}`);
      const ph = document.getElementById(`ph-${s.id}`);
      if (!img) return;
      if (vid) vid.classList.add('hidden');
      if (s.status === 'running' || s.status === 'standby' || s.enabled) {
        // Assign directly to img.src (single HTTP GET instead of double GET with Cache-Control: no-store!)
        img.onload = () => {
          if (currentScreen || livePreviewsEnabled) return;
          img.classList.remove('hidden');
          if (ph) ph.classList.add('hidden');
        };
        img.onerror = () => {
          if (currentScreen || livePreviewsEnabled) return;
          if (!img.naturalWidth && ph) {
            ph.textContent = `พร้อมเปิดดู ${s.id.toUpperCase()} (กด OK ได้เลย)`;
          }
        };
        img.src = `/api/thumb/${s.id}?t=${ts}`;
      } else {
        img.classList.add('hidden');
        if (ph) ph.classList.remove('hidden');
      }
    });
  }

  function startThumbLoop() {
    clearInterval(thumbRefreshTimer);
    refreshThumbnails();
    thumbRefreshTimer = setInterval(refreshThumbnails, 3000);
  }

  function stopThumbLoop() {
    clearInterval(thumbRefreshTimer);
    thumbRefreshTimer = null;
  }

  function startMenuPolling() {
    pollMenuStatus().then(() => {
      if (!livePreviewsEnabled) startThumbLoop();
    });
    clearInterval(menuPollTimer);
    menuPollTimer = setInterval(() => {
      if (!document.hidden) pollMenuStatus();
    }, 2500);
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      if (currentScreen) {
        requestWakeLock();
      } else {
        pollMenuStatus();
        if (!livePreviewsEnabled) refreshThumbnails();
      }
    }
  });

  function stopMenuPolling() {
    clearInterval(menuPollTimer);
    menuPollTimer = null;
    stopThumbLoop();
    stopAllPreviews();
  }

  // ===== Helper: Fast Local LAN ICE Gathering =====
  function waitIceGather(peer, maxMs) {
    return new Promise((resolve) => {
      if (peer.iceGatheringState === 'complete') return resolve();
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        peer.removeEventListener('icegatheringstatechange', onState);
        resolve();
      };
      const onState = () => {
        if (peer.iceGatheringState === 'complete') finish();
      };
      peer.addEventListener('icegatheringstatechange', onState);
      setTimeout(finish, maxMs);
    });
  }

  // ===== Wake Lock & Fullscreen (ONLY triggered via ⛶ button!) =====
  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator && !wakeLock) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      }
    } catch {}
  }

  function releaseWakeLock() {
    if (wakeLock) {
      try { wakeLock.release(); } catch {}
      wakeLock = null;
    }
  }

  function toggleFullscreen() {
    if (currentScreen) ensureAudioPlaying();
    const el = playerView;
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      if (exit) try { exit.call(document); } catch {}
    } else {
      const req = el.requestFullscreen || el.webkitRequestFullscreen || el.mozRequestFullScreen;
      if (req) try { req.call(el); } catch {}
    }
  }

  // Some Android TV / Mobile / Chrome browsers momentarily pause or mute <video> during fullscreen transition
  function restoreAudioAfterFullscreen() {
    if (!currentScreen) return;
    ensureAudioPlaying();
    setTimeout(() => {
      if (currentScreen) ensureAudioPlaying();
    }, 180);
  }
  document.addEventListener('fullscreenchange', restoreAudioAfterFullscreen);
  document.addEventListener('webkitfullscreenchange', restoreAudioAfterFullscreen);
  video.addEventListener('pause', () => {
    if (currentScreen && !playerView.classList.contains('hidden')) {
      setTimeout(() => {
        if (currentScreen && video.paused) ensureAudioPlaying();
      }, 150);
    }
  });

  function setStatus(msg, sub = '') {
    statusText.textContent = msg;
    statusSub.textContent = sub;
    statusOverlay.classList.remove('hidden');
  }

  function hideStatus() {
    statusOverlay.classList.add('hidden');
  }

  // ===== Per-Screen Audio Mixer & Presentation Standby Logo Controller =====
  function getEffectiveControl(screenId = currentScreen) {
    const c = (screenId && screenControlMap[screenId]) || {};
    const vol = typeof c.audioVolume === 'number' && Number.isFinite(c.audioVolume)
      ? Math.max(0, Math.min(100, Math.round(c.audioVolume)))
      : 100;
    const muted = Boolean(c.audioMuted);
    const standby = Boolean(c.standby);
    return { audioVolume: vol, audioMuted: muted, standby };
  }

  function updateStandbyClock() {
    if (!standbyClockEl) return;
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    standbyClockEl.textContent = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    if (standbyDateEl) {
      try {
        standbyDateEl.textContent = now.toLocaleDateString('th-TH', {
          weekday: 'long',
          year: 'numeric',
          month: 'long',
          day: 'numeric',
        });
      } catch {
        standbyDateEl.textContent = now.toDateString();
      }
    }
  }

  function renderStandbyConfigVisuals() {
    if (!standbyOverlay) return;
    const theme = ['executive', 'clean', 'dark'].includes(standbyConfig.theme)
      ? standbyConfig.theme
      : 'executive';
    standbyOverlay.classList.remove('theme-executive', 'theme-clean', 'theme-dark');
    standbyOverlay.classList.add(`theme-${theme}`);

    if (standbyLogoImg) {
      const base = standbyConfig.logoUrl || '/standby-logo.png';
      const ver = standbyConfig.logoUpdatedAt || 0;
      const src = ver ? `${base}?t=${ver}` : base;
      if (standbyLogoImg.dataset.src !== src) {
        standbyLogoImg.dataset.src = src;
        standbyLogoImg.src = src;
      }
    }
    if (standbyTitleEl) {
      standbyTitleEl.textContent = standbyConfig.title || '';
      standbyTitleEl.classList.toggle('hidden', !standbyConfig.title);
    }
    if (standbySubtitleEl) {
      standbySubtitleEl.textContent = standbyConfig.subtitle || '';
      standbySubtitleEl.classList.toggle('hidden', !standbyConfig.subtitle);
    }
    if (standbyClockWrap) {
      standbyClockWrap.classList.toggle('hidden', standbyConfig.showClock === false);
    }
    if (standbyScreenBadge && currentScreen) {
      standbyScreenBadge.textContent = currentScreen === 'mirror' ? 'DUPLICATE' : currentScreen.toUpperCase();
    }
  }

  function applyCurrentScreenControls() {
    if (!currentScreen) {
      if (standbyOverlay) standbyOverlay.classList.add('standby-hidden');
      clearInterval(standbyClockTimer);
      standbyClockTimer = null;
      return;
    }

    const ctrl = getEffectiveControl(currentScreen);
    const shouldMute = ctrl.audioMuted || ctrl.standby || ctrl.audioVolume <= 0;
    const targetVol = Math.max(0, Math.min(1, ctrl.audioVolume / 100));

    video.volume = targetVol;
    // Respect browser autoplay unlock gate so polling/WS updates never cause a 2.5s unmute->pause loop!
    video.muted = shouldMute || audioUnlockAttached;

    if (standbyOverlay) {
      renderStandbyConfigVisuals();
      if (ctrl.standby) {
        standbyOverlay.classList.remove('standby-hidden');
        standbyOverlay.setAttribute('aria-hidden', 'false');
        updateStandbyClock();
        if (!standbyClockTimer) {
          standbyClockTimer = setInterval(updateStandbyClock, 1000);
        }
      } else {
        standbyOverlay.classList.add('standby-hidden');
        standbyOverlay.setAttribute('aria-hidden', 'true');
        clearInterval(standbyClockTimer);
        standbyClockTimer = null;
        if (!shouldMute && video.paused) {
          ensureAudioPlaying();
        }
      }
    }
  }

  // ===== Auto-Unlock Destination Audio (Respects Admin Per-Screen Mixer & Standby Mute!) =====
  let audioUnlockAttached = false;
  let playInFlight = false;
  function ensureAudioPlaying() {
    const ctrl = getEffectiveControl(currentScreen);
    const adminSilent = ctrl.audioMuted || ctrl.standby || ctrl.audioVolume <= 0;
    const targetVol = Math.max(0, Math.min(1, ctrl.audioVolume / 100));
    video.volume = targetVol;
    video.muted = adminSilent;
    if (!video.paused && video.muted === adminSilent) return;
    if (playInFlight) return;
    playInFlight = true;
    const p = video.play();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        playInFlight = false;
        const latest = getEffectiveControl(currentScreen);
        video.volume = Math.max(0, Math.min(1, latest.audioVolume / 100));
        video.muted = latest.audioMuted || latest.standby || latest.audioVolume <= 0;
      }).catch((err) => {
        playInFlight = false;
        // NEVER mute on AbortError (happens normally when 2nd track arrives while play() is pending!)
        if (err && err.name === 'AbortError') {
          setTimeout(() => {
            if (currentScreen && video.paused) ensureAudioPlaying();
          }, 120);
          return;
        }
        // Only fall back to muted when browser autoplay policy explicitly blocks unmuted play
        video.muted = true;
        video.play().catch(() => {});
        if (!audioUnlockAttached) {
          audioUnlockAttached = true;
          showToast('แตะหน้าจอหรือกดปุ่มใดก็ได้ 1 ครั้งเพื่อเปิดเสียงอัตโนมัติ', 3800);
          const unlock = () => {
            audioUnlockAttached = false;
            applyCurrentScreenControls();
            video.play().catch(() => {});
            requestWakeLock();
            window.removeEventListener('pointerdown', unlock, true);
            window.removeEventListener('keydown', unlock, true);
          };
          window.addEventListener('pointerdown', unlock, true);
          window.addEventListener('keydown', unlock, true);
        }
      });
    } else {
      playInFlight = false;
    }
  }

  // ===== Remote Input WebSocket (/ws/input/:screenId?sessionId=...) =====
  function isControlPermittedFor(screenId) {
    if (!screenId) return false;
    if (screenId === 'mirror') {
      return Boolean(isSpecialMode || (latestDuplicateData && latestDuplicateData.allowControl));
    }
    return true;
  }

  function connectInputWs(screenId) {
    closeInputWs();
    if (!isControlPermittedFor(screenId)) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const specialQ = isSpecialMode ? '&special=1' : '';
    const sock = new WebSocket(`${proto}//${location.host}/ws/input/${screenId}?sessionId=${encodeURIComponent(TAB_SESSION_ID)}${specialQ}`);
    inputWs = sock;
    sock.onopen = () => {
      inputWsBackoffMs = 1500;
    };
    sock.onclose = () => {
      if (inputWs === sock) {
        inputWs = null;
        if (currentScreen === screenId && (controlEnabled || isControlPermittedFor(screenId))) {
          const delay = inputWsBackoffMs;
          inputWsBackoffMs = Math.min(10000, Math.round(inputWsBackoffMs * 1.6));
          clearTimeout(inputWsReconnectTimer);
          inputWsReconnectTimer = setTimeout(() => {
            inputWsReconnectTimer = null;
            if (currentScreen === screenId && !inputWs && isControlPermittedFor(screenId)) {
              connectInputWs(screenId);
            }
          }, delay);
        }
      }
    };
  }

  function closeInputWs() {
    clearTimeout(inputWsReconnectTimer);
    inputWsReconnectTimer = null;
    inputWsBackoffMs = 1500;
    if (inputWs) {
      const s = inputWs;
      inputWs = null;
      try { s.close(); } catch {}
    }
  }

  function sendInput(payload) {
    if (!controlEnabled) return;
    if (inputWs && inputWs.readyState === WebSocket.OPEN) {
      inputWs.send(JSON.stringify(payload));
    }
  }

  /**
   * Computes exact 0..1 normalized coordinates inside the letterboxed <video> content area
   * so clicks/touches always land on the exact Windows pixel even on different screen ratios.
   */
  function getNormalizedVideoCoords(clientX, clientY) {
    const rect = video.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const vw = video.videoWidth || 1920;
    const vh = video.videoHeight || 1080;

    let renderW = rect.width;
    let renderH = rect.height;
    let offsetX = 0;
    let offsetY = 0;

    if (!fillScreen) {
      const videoAspect = vw / vh;
      const boxAspect = rect.width / rect.height;
      if (boxAspect > videoAspect) {
        renderH = rect.height;
        renderW = renderH * videoAspect;
        offsetX = (rect.width - renderW) / 2;
      } else {
        renderW = rect.width;
        renderH = renderW / videoAspect;
        offsetY = (rect.height - renderH) / 2;
      }
    }

    const nx = (clientX - rect.left - offsetX) / renderW;
    const ny = (clientY - rect.top - offsetY) / renderH;
    return {
      nx: Math.max(0, Math.min(1, nx)),
      ny: Math.max(0, Math.min(1, ny)),
    };
  }

  // Pointer & Touch Events directly on <video> -> Passed straight to Windows!
  let lastMoveSent = 0;
  let activePointerId = null;
  let activePointerBtn = null;
  let lastPointerCoords = null;

  function releaseHeldPointer() {
    if (activePointerId !== null) {
      const btn = activePointerBtn !== null ? activePointerBtn : 0;
      const c = lastPointerCoords || { nx: 0.5, ny: 0.5 };
      if (inputWs && inputWs.readyState === WebSocket.OPEN) {
        inputWs.send(JSON.stringify({ t: 'up', btn, nx: c.nx, ny: c.ny }));
      }
      try { video.releasePointerCapture(activePointerId); } catch {}
      activePointerId = null;
      activePointerBtn = null;
    }
  }

  video.addEventListener('contextmenu', (e) => {
    e.preventDefault();
  });

  video.addEventListener('pointerdown', (e) => {
    if (!controlEnabled || !currentScreen) return;
    e.preventDefault();
    // Dismiss open HUD when clicking back into desktop
    if (!hud.classList.contains('hidden')) hud.classList.add('hidden');

    const coords = getNormalizedVideoCoords(e.clientX, e.clientY);
    if (!coords) return;

    activePointerId = e.pointerId;
    lastPointerCoords = coords;
    try { video.setPointerCapture(e.pointerId); } catch {}

    let btn = e.button;
    if (nextClickRight) {
      btn = 2;
      nextClickRight = false;
      btnRclickMode.textContent = 'คลิกขวาถัดไป: ปิด';
      btnRclickMode.classList.remove('active-chip');
    }
    activePointerBtn = btn;

    sendInput({ t: 'down', btn, nx: coords.nx, ny: coords.ny });
  });

  video.addEventListener('pointermove', (e) => {
    if (!controlEnabled || !currentScreen) return;
    // On touch devices, only send move while finger is touching (drag)
    if (e.pointerType === 'touch' && activePointerId !== e.pointerId) return;

    const now = performance.now();
    if (now - lastMoveSent < 14) return; // ~70Hz max mouse updates
    lastMoveSent = now;

    const coords = getNormalizedVideoCoords(e.clientX, e.clientY);
    if (!coords) return;
    lastPointerCoords = coords;
    sendInput({ t: 'move', nx: coords.nx, ny: coords.ny });
  });

  const handleVideoPointerEnd = (e) => {
    if (activePointerId !== null && activePointerId !== e.pointerId) return;
    if (!controlEnabled || !currentScreen) {
      activePointerId = null;
      activePointerBtn = null;
      return;
    }
    e.preventDefault();
    const coords = getNormalizedVideoCoords(e.clientX, e.clientY) || lastPointerCoords;
    const btn = activePointerBtn !== null ? activePointerBtn : e.button;
    if (coords) {
      sendInput({ t: 'up', btn, nx: coords.nx, ny: coords.ny });
    }
    if (activePointerId === e.pointerId) {
      activePointerId = null;
      activePointerBtn = null;
      try { video.releasePointerCapture(e.pointerId); } catch {}
    }
  };

  video.addEventListener('pointerup', handleVideoPointerEnd);
  video.addEventListener('pointercancel', handleVideoPointerEnd);

  video.addEventListener('wheel', (e) => {
    if (!controlEnabled || !currentScreen) return;
    e.preventDefault();
    const coords = getNormalizedVideoCoords(e.clientX, e.clientY);
    const dy = e.deltaY > 0 ? -120 : 120;
    sendInput({ t: 'wheel', dy, nx: coords ? coords.nx : 0.5, ny: coords ? coords.ny : 0.5 });
  }, { passive: false });

  function setControlMode(enabled, silent = false) {
    if (enabled && currentScreen === 'mirror' && !isSpecialMode && latestDuplicateData && !latestDuplicateData.allowControl) {
      showToast('โหมด Duplicate ปิดการควบคุมไว้ (เปิดอนุญาตได้ในหน้า Admin)', 2800);
      return;
    }
    if (!enabled && controlEnabled) {
      releaseHeldPointer();
    }
    controlEnabled = Boolean(enabled);
    if (controlEnabled && currentScreen && !inputWs) {
      connectInputWs(currentScreen);
    }
    video.classList.toggle('control-active', controlEnabled);
    if (cornerPill) cornerPill.classList.toggle('active', controlEnabled);

    if (btnCtrlPill) {
      btnCtrlPill.textContent = controlEnabled ? 'กำลังควบคุม (ออก)' : 'ควบคุม: ปิด';
      btnCtrlPill.classList.toggle('ctrl-on', controlEnabled);
    }
    if (btnToggleControl) {
      btnToggleControl.textContent = controlEnabled ? 'ออกจากโหมดควบคุม' : 'เริ่มควบคุมจอ';
    }
    if (hudInputState) {
      hudInputState.textContent = controlEnabled ? 'ควบคุม: เปิด' : 'โหมดดูอย่างเดียว';
      hudInputState.classList.toggle('ok-tag', controlEnabled);
    }

    if (!controlEnabled) {
      kbdDrawer.classList.add('hidden');
      kbdInput.blur();
      nextClickRight = false;
      if (btnRclickMode) {
        btnRclickMode.textContent = 'คลิกขวาถัดไป: ปิด';
        btnRclickMode.classList.remove('active-chip');
      }
      if (!silent) {
        showToast('ออกจากโหมดควบคุมแล้ว (โหมดดูอย่างเดียว)', 2000);
        showCornerPill(PILL_EXIT_CTRL_MS);
      } else {
        hideCornerPill();
      }
    } else {
      if (!silent) showToast('เปิดโหมดควบคุมแล้ว — กด Esc หรือปุ่มมุมขวาบน เพื่อออก', 2600);
      showCornerPill(0);
    }
  }

  // ===== On-Screen Keyboard Drawer (Thai/English + Special Keys) =====
  function sendDrawerText() {
    const val = kbdInput.value;
    if (val) {
      sendInput({ t: 'text', text: val });
      kbdInput.value = '';
    }
  }

  btnCtrlPill.addEventListener('click', (e) => {
    e.stopPropagation();
    setControlMode(!controlEnabled);
  });

  btnKbd.addEventListener('click', (e) => {
    e.stopPropagation();
    const opening = kbdDrawer.classList.contains('hidden');
    hud.classList.add('hidden');
    if (opening && !controlEnabled) {
      setControlMode(true, true);
      if (!controlEnabled) return; // Control denied (e.g. read-only Duplicate)
    }
    kbdDrawer.classList.toggle('hidden', !opening);
    if (opening) setTimeout(() => kbdInput.focus(), 50);
  });

  btnKbdClose.addEventListener('click', () => {
    kbdDrawer.classList.add('hidden');
    kbdInput.blur();
  });

  btnKbdSend.addEventListener('click', () => {
    sendDrawerText();
    kbdInput.focus();
  });

  kbdInput.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      if (kbdInput.value) {
        sendDrawerText();
      } else {
        sendInput({ t: 'key', key: 'Enter' });
      }
    } else if (e.key === 'Backspace' && kbdInput.value === '') {
      e.preventDefault();
      sendInput({ t: 'key', key: 'Backspace' });
    }
  });

  document.querySelectorAll('.key-chip').forEach((chip) => {
    if (chip.id === 'btn-rclick-mode') return;
    chip.addEventListener('click', () => {
      const k = chip.dataset.key;
      const combo = chip.dataset.combo;
      if (k) {
        sendInput({ t: 'key', key: k });
      } else if (combo) {
        const parts = combo.split('+');
        sendInput({
          t: 'key',
          key: parts[parts.length - 1],
          ctrl: parts.includes('ctrl'),
          alt: parts.includes('alt'),
          shift: parts.includes('shift'),
        });
      }
    });
  });

  btnRclickMode.addEventListener('click', () => {
    nextClickRight = !nextClickRight;
    btnRclickMode.textContent = nextClickRight ? 'คลิกขวาถัดไป: เปิด' : 'คลิกขวาถัดไป: ปิด';
    btnRclickMode.classList.toggle('active-chip', nextClickRight);
  });

  // ===== Stream Cleanup & Reconnect =====
  function cleanupStream() {
    clearTimeout(reconnectTimer);
    clearTimeout(fallbackTimer);
    clearTimeout(iceGraceTimer);
    iceGraceTimer = null;
    clearInterval(driftTimer);
    clearInterval(statsTimer);
    statsTimer = null;

    if (whepSessionUrl) {
      const delUrl = whepSessionUrl;
      whepSessionUrl = null;
      fetch(delUrl, { method: 'DELETE', keepalive: true }).catch(() => {});
    }

    if (pc) {
      const oldPc = pc;
      pc = null;
      try { oldPc.close(); } catch {}
    }
    if (ws) {
      const oldWs = ws;
      ws = null;
      try { oldWs.close(); } catch {}
    }
    if (mediaSource) {
      try {
        if (mediaSource.readyState === 'open') mediaSource.endOfStream();
      } catch {}
      mediaSource = null;
    }
    if (mediaSourceUrl) {
      try { URL.revokeObjectURL(mediaSourceUrl); } catch {}
      mediaSourceUrl = null;
    }
    sourceBuffer = null;
    activeMseCodec = null;
    mseQueue = [];
    mseQueueBytes = 0;
    video.playbackRate = 1.0;
    video.srcObject = null;
    video.removeAttribute('src');
    try { video.load(); } catch {}
  }

  function scheduleReconnect(delayMs = 1500, nextEngine = null) {
    if (!currentScreen) return;
    clearTimeout(reconnectTimer);
    reconnectAttempts = Math.min(reconnectAttempts + 1, 6);
    const waitMs = Math.min(5000, delayMs + (reconnectAttempts - 1) * 650);
    reconnectTimer = setTimeout(() => {
      // Preserve Auto-mode fallback unless the user explicitly forced an engine!
      if (currentScreen) connectStream(currentScreen, nextEngine || manualForcedEngine);
    }, waitMs);
  }

  function recordWebRtcDropAndShouldUseMse(allowFallback) {
    if (!allowFallback) return false;
    const now = Date.now();
    webrtcDropTimes = webrtcDropTimes.filter((t) => now - t < 45000);
    webrtcDropTimes.push(now);
    if (webrtcDropTimes.length >= 2) {
      autoPreferMse = true;
      return true;
    }
    return false;
  }

  window.addEventListener('online', () => {
    if (currentScreen && statusOverlay && !statusOverlay.classList.contains('hidden')) {
      reconnectAttempts = 0;
      scheduleReconnect(300, autoPreferMse && preferredMode === 'auto' && !manualForcedEngine ? 'mse' : manualForcedEngine);
    }
  });

  // ===== ENGINE 1: Offline WebRTC (WHEP) — Lowest Latency =====
  async function startWebRTC(screenId, allowFallback) {
    activeEngine = 'webrtc';
    hudEngine.textContent = 'WebRTC';
    setStatus(`กำลังเชื่อมต่อ ${screenId.toUpperCase()}...`, 'โหมด WebRTC ความหน่วงต่ำ (Offline LAN)');

    if (typeof RTCPeerConnection === 'undefined') {
      if (allowFallback) startMSE(screenId);
      else setStatus('Browser ไม่รองรับ WebRTC', 'กด ☰ เมนู → สลับโหมด เพื่อใช้ MSE');
      return;
    }

    let peer;
    try {
      peer = new RTCPeerConnection({
        iceServers: [],
        bundlePolicy: 'max-bundle',
      });
      pc = peer;
      if (typeof peer.addTransceiver === 'function') {
        peer.addTransceiver('video', { direction: 'recvonly' });
        peer.addTransceiver('audio', { direction: 'recvonly' });
      }
    } catch {
      cleanupStream();
      if (allowFallback) startMSE(screenId);
      else setStatus('Browser ไม่รองรับ WebRTC', 'กด ☰ เมนู → สลับโหมด เพื่อใช้ MSE');
      return;
    }

    const remoteStream = new MediaStream();
    video.srcObject = remoteStream;

    let gotFrames = false;
    const markFramesReady = () => {
      if (pc !== peer) return;
      if (video.readyState >= 2 || video.videoWidth > 0) {
        gotFrames = true;
        reconnectAttempts = 0;
        clearTimeout(fallbackTimer);
        clearTimeout(iceGraceTimer);
        iceGraceTimer = null;
        hideStatus();
      }
    };
    const onVideoLoaded = () => markFramesReady();
    video.addEventListener('loadeddata', onVideoLoaded, { once: true });
    video.addEventListener('playing', onVideoLoaded, { once: true });

    peer.ontrack = (event) => {
      if (pc !== peer) return;
      // Always merge incoming video + audio tracks into ONE MediaStream (never overwrite video.srcObject!)
      if (!remoteStream.getTracks().includes(event.track)) {
        remoteStream.addTrack(event.track);
      }
      if (video.srcObject !== remoteStream) {
        video.srcObject = remoteStream;
      }

      try {
        if (event.receiver) {
          // Adaptive cushion: 20ms on wired LAN, 40ms on Wi-Fi, 60ms on Hotspot/Event to absorb RF jitter without ballooning latency
          const targetMs = latestNetworkType === 'ethernet'
            ? 20
            : (latestNetworkType === 'event' || latestNetworkType === 'hotspot')
            ? 60
            : 40;
          if ('playoutDelayHint' in event.receiver) event.receiver.playoutDelayHint = targetMs / 1000;
          if ('jitterBufferTarget' in event.receiver) event.receiver.jitterBufferTarget = targetMs;
        }
      } catch {}

      ensureAudioPlaying();
    };

    const handleWebRtcDrop = (reasonLabel) => {
      if (pc !== peer) return;
      clearTimeout(iceGraceTimer);
      iceGraceTimer = null;
      if (!gotFrames && allowFallback) {
        cleanupStream();
        startMSE(screenId);
        return;
      }
      if (recordWebRtcDropAndShouldUseMse(allowFallback)) {
        showToast('Wi-Fi ไม่นิ่ง — สลับเป็นโหมด MSE (TCP) อัตโนมัติเพื่อกันหลุด', 3800);
        cleanupStream();
        startMSE(screenId);
        return;
      }
      setStatus('สัญญาณ Wi-Fi สะดุด กำลังเชื่อมต่อใหม่...', `WebRTC: ${reasonLabel}`);
      cleanupStream();
      scheduleReconnect(1500, null);
    };

    peer.onconnectionstatechange = () => {
      if (pc !== peer) return;
      if (peer.connectionState === 'failed' || peer.connectionState === 'closed') {
        handleWebRtcDrop(`dtls-${peer.connectionState}`);
      }
    };

    peer.oniceconnectionstatechange = () => {
      if (pc !== peer) return;
      const st = peer.iceConnectionState;
      if (st === 'connected' || st === 'completed') {
        clearTimeout(iceGraceTimer);
        iceGraceTimer = null;
        markFramesReady();
      } else if (st === 'disconnected') {
        // Transient Wi-Fi glitch: wait 5s for ICE to self-heal before tearing down the stream!
        if (!iceGraceTimer) {
          showToast('สัญญาณ Wi-Fi สะดุดชั่วคราว กำลังกู้คืน...', 2500);
          iceGraceTimer = setTimeout(() => {
            if (pc === peer && (peer.iceConnectionState === 'disconnected' || peer.iceConnectionState === 'failed')) {
              handleWebRtcDrop('disconnected');
            }
          }, 5000);
        }
      } else if (st === 'failed' || st === 'closed') {
        handleWebRtcDrop(st);
      }
    };

    if (allowFallback) {
      fallbackTimer = setTimeout(() => {
        if (pc === peer && (!gotFrames || video.readyState < 2)) {
          cleanupStream();
          startMSE(screenId);
        }
      }, 6000);
    }

    try {
      const offer = await peer.createOffer({ offerToReceiveVideo: true, offerToReceiveAudio: true });
      await peer.setLocalDescription(offer);
      await waitIceGather(peer, 400);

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
      if (!res.ok) throw new Error(`Stream ยังไม่พร้อม (HTTP ${res.status})`);

      const loc = res.headers.get('Location');
      if (loc && loc.startsWith('/whep/')) {
        whepSessionUrl = loc;
      }

      const answerSdp = await res.text();
      if (pc !== peer) return;
      await peer.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    } catch (err) {
      if (pc !== peer) return;
      if (allowFallback) {
        cleanupStream();
        startMSE(screenId);
        return;
      }
      const friendlyErr = /failed to fetch|networkerror|load failed|aborted/i.test(String(err && err.message || ''))
        ? 'สัญญาณ Wi-Fi สะดุด กำลังเชื่อมต่อใหม่... (ตรวจว่าไม่ได้หลุดจาก Wi-Fi ของเครื่องหลัก)'
        : err.message;
      setStatus(`รอสัญญาณจาก ${screenId === 'mirror' ? 'DUPLICATE' : screenId.toUpperCase()}...`, friendlyErr);
      cleanupStream();
      scheduleReconnect(1800, null);
    }
  }

  // ===== ENGINE 2: WS-fMP4 (MSE Hardware Fallback) =====
  function startMSE(screenId) {
    activeEngine = 'mse';
    hudEngine.textContent = 'MSE fMP4';
    setStatus(`กำลังเชื่อมต่อ ${screenId.toUpperCase()}...`, 'โหมด MSE fMP4');

    const MseCtor = window.MediaSource || window.ManagedMediaSource;
    if (typeof MseCtor === 'undefined') {
      setStatus('Browser นี้ไม่รองรับทั้ง WebRTC และ MSE', 'แนะนำ Chrome / TV Bro / Odin Browser');
      return;
    }

    const ms = new MseCtor();
    mediaSource = ms;
    mseQueue = [];
    mseQueueBytes = 0;
    mseBytesReceived = 0;
    let mseSnappedLive = false;
    sourceBuffer = null;
    activeMseCodec = null;
    mediaSourceUrl = URL.createObjectURL(ms);
    video.src = mediaSourceUrl;

    const MAX_MSE_QUEUE_BYTES = 2 * 1024 * 1024;
    const snapToLiveEdge = () => {
      if (mediaSource !== ms || mseSnappedLive || !video.buffered || video.buffered.length === 0) return;
      const start = video.buffered.start(0);
      const end = video.buffered.end(video.buffered.length - 1);
      if (end > start + 0.02) {
        try {
          video.currentTime = Math.max(start, end - 0.03);
          mseSnappedLive = true;
        } catch {}
      }
    };
    const reconnectMse = (reason = 'รีเซ็ตตัวถอดรหัส MSE...') => {
      if (mediaSource !== ms) return;
      setStatus('กำลังเชื่อมต่อสตรีมใหม่...', reason);
      cleanupStream();
      scheduleReconnect(600, manualForcedEngine || (preferredMode === 'auto' ? 'mse' : null));
    };

    const flushQueue = () => {
      if (mediaSource !== ms || !sourceBuffer || sourceBuffer.updating || mseQueue.length === 0) return;
      // Merge all queued fMP4 fragments into ONE appendBuffer call — NEVER drop P-frames mid-GOP!
      let chunk;
      if (mseQueue.length === 1) {
        chunk = mseQueue[0];
      } else {
        let total = 0;
        for (let i = 0; i < mseQueue.length; i++) total += mseQueue[i].byteLength;
        chunk = new Uint8Array(total);
        let off = 0;
        for (let i = 0; i < mseQueue.length; i++) {
          chunk.set(mseQueue[i], off);
          off += mseQueue[i].byteLength;
        }
      }
      try {
        sourceBuffer.appendBuffer(chunk);
        mseQueue = [];
        mseQueueBytes = 0;
      } catch (err) {
        if (err && err.name === 'QuotaExceededError') {
          // Preserve chunk in queue (do NOT lose init segment or keyframe!), aggressively evict old buffer
          mseQueue = [chunk];
          mseQueueBytes = chunk.byteLength;
          try {
            if (video.buffered.length > 0 && !sourceBuffer.updating) {
              const s = video.buffered.start(0);
              const e = video.buffered.end(video.buffered.length - 1);
              const cutTo = Math.max(s + 0.1, Math.min(video.currentTime - 0.3, e - 0.3));
              if (cutTo > s) {
                sourceBuffer.remove(s, cutTo);
                return;
              }
            }
          } catch {}
          reconnectMse('หน่วยความจำบัฟเฟอร์เต็ม กำลังรีเฟรช...');
        } else {
          reconnectMse('ตัวถอดรหัส MSE ขัดข้อง กำลังเชื่อมต่อใหม่...');
        }
      }
    };

    ms.addEventListener('sourceopen', () => {
      if (mediaSource !== ms) return;
      if (mediaSourceUrl) {
        try { URL.revokeObjectURL(mediaSourceUrl); } catch {}
        mediaSourceUrl = null;
      }
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = new WebSocket(`${proto}//${location.host}/ws/mse/${screenId}`);
      socket.binaryType = 'arraybuffer';
      ws = socket;

      socket.onmessage = (ev) => {
        if (ws !== socket || mediaSource !== ms) return;
        if (typeof ev.data === 'string') {
          try {
            const msg = JSON.parse(ev.data);
            if (msg.type === 'codec' && ms.readyState === 'open') {
              // If server remuxer restarted with a different codec (e.g. audio+video -> video-only), cleanly recreate MSE!
              if (sourceBuffer && activeMseCodec && msg.codec !== activeMseCodec) {
                reconnectMse('สตรีมเปลี่ยนรูปแบบสัญญาณ กำลังซิงก์ใหม่...');
                return;
              }
              if (!sourceBuffer) {
                const mime = `video/mp4; codecs="${msg.codec}"`;
                const fallbackMime = msg.codec && msg.codec.includes('mp4a')
                  ? 'video/mp4; codecs="avc1.42e029, mp4a.40.2"'
                  : 'video/mp4; codecs="avc1.42e029"';
                const chosen = MseCtor.isTypeSupported(mime)
                  ? mime
                  : MseCtor.isTypeSupported(fallbackMime)
                  ? fallbackMime
                  : null;
                if (!chosen) {
                  setStatus('Browser ไม่รองรับ Codec สตรีมนี้', msg.codec || '');
                  try { socket.close(); } catch {}
                  return;
                }
                activeMseCodec = msg.codec;
                sourceBuffer = ms.addSourceBuffer(chosen);
                sourceBuffer.mode = 'segments';
                sourceBuffer.addEventListener('updateend', () => {
                  snapToLiveEdge();
                  flushQueue();
                });
                flushQueue();
              }
            }
          } catch {
            reconnectMse('ตั้งค่า MSE ไม่สำเร็จ กำลังลองใหม่...');
          }
          return;
        }
        const buf = new Uint8Array(ev.data);
        mseBytesReceived += buf.byteLength;
        if (mseQueueBytes + buf.byteLength > MAX_MSE_QUEUE_BYTES) {
          reconnectMse('คิวภาพล้น (Wi-Fi ช้า) กำลังรีซิงก์...');
          return;
        }
        mseQueue.push(buf);
        mseQueueBytes += buf.byteLength;
        flushQueue();
        if (video.paused && video.readyState >= 2) {
          snapToLiveEdge();
          ensureAudioPlaying();
        }
      };

      socket.onclose = () => {
        if (ws !== socket) return;
        setStatus('สัญญาณขาดหาย กำลังเชื่อมต่อใหม่...', 'กำลังรอสัญญาณจาก Host');
        cleanupStream();
        scheduleReconnect(1800, null);
      };

      socket.onerror = () => { try { socket.close(); } catch {} };
    });

    driftTimer = setInterval(() => {
      if (video.paused || video.readyState < 2 || !video.buffered || video.buffered.length === 0) return;
      const end = video.buffered.end(video.buffered.length - 1);
      const start = video.buffered.start(0);
      if (!mseSnappedLive) {
        snapToLiveEdge();
        return;
      }
      const lag = end - video.currentTime;
      // Ultra-low-latency MSE live-edge chase (hugs ~40-65ms local buffer over Cloudflare Tunnel!)
      if (lag > 0.30) {
        video.playbackRate = 1.0;
        video.currentTime = Math.max(start, end - 0.03);
      } else if (lag > 0.14) {
        video.playbackRate = 1.15;
      } else if (lag > 0.07) {
        video.playbackRate = 1.06;
      } else if (lag <= 0.05 && video.playbackRate !== 1.0) {
        video.playbackRate = 1.0;
      }
      if (sourceBuffer && !sourceBuffer.updating && video.currentTime - start > 2.0) {
        try { sourceBuffer.remove(start, video.currentTime - 0.8); } catch {}
      }
    }, 80);
  }

  video.addEventListener('error', () => {
    if (currentScreen && activeEngine === 'mse') {
      cleanupStream();
      scheduleReconnect(1000, manualForcedEngine || 'mse');
    }
  });

  video.addEventListener('playing', () => {
    reconnectAttempts = 0;
    hideStatus();
  });

  // ===== Stats Monitor (Only runs when stats overlay is toggled ON!) =====
  function stopStatsMonitor() {
    clearInterval(statsTimer);
    statsTimer = null;
  }

  function startStatsMonitor() {
    stopStatsMonitor();
    if (!showStats) return;
    lastFrameCount = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality().totalVideoFrames : 0;
    lastFrameTs = performance.now();
    lastStatsVideoBytes = 0;
    lastStatsTs = 0;
    lastMseStatsBytes = mseBytesReceived;
    lastMseStatsTs = lastFrameTs;

    statsTimer = setInterval(async () => {
      if (!showStats) {
        stopStatsMonitor();
        return;
      }
      const now = performance.now();
      let fpsText = '-';
      if (video.getVideoPlaybackQuality) {
        const q = video.getVideoPlaybackQuality();
        const dt = (now - lastFrameTs) / 1000;
        if (dt > 0.2) {
          measuredFps = Math.round((q.totalVideoFrames - lastFrameCount) / dt);
          lastFrameCount = q.totalVideoFrames;
          lastFrameTs = now;
        }
        fpsText = `${measuredFps} fps (drop: ${q.droppedVideoFrames})`;
      }

      let extra = '';
      let audioExtra = '';
      if (activeEngine === 'webrtc' && pc) {
        try {
          const stats = await pc.getStats();
          stats.forEach((r) => {
            if (r.type === 'inbound-rtp' && r.kind === 'video') {
              const jitterMs = r.jitter ? (r.jitter * 1000).toFixed(1) : '0';
              let mbpsStr = '';
              if (typeof r.bytesReceived === 'number') {
                if (lastStatsTs > 0 && now > lastStatsTs && r.bytesReceived >= lastStatsVideoBytes) {
                  const kbps = ((r.bytesReceived - lastStatsVideoBytes) * 8) / (now - lastStatsTs);
                  mbpsStr = kbps >= 1000 ? ` | ${(kbps / 1000).toFixed(2)} Mbps` : ` | ${Math.round(kbps)} kbps`;
                }
                lastStatsVideoBytes = r.bytesReceived;
                lastStatsTs = now;
              }
              let jbStr = '';
              if (r.jitterBufferDelay && r.jitterBufferEmittedCount) {
                const jbMs = Math.round((r.jitterBufferDelay / r.jitterBufferEmittedCount) * 1000);
                jbStr = ` | JB: ${jbMs}ms`;
              }
              extra = `${mbpsStr} | Jitter: ${jitterMs}ms${jbStr} | Lost: ${r.packetsLost || 0}`;
            } else if (r.type === 'inbound-rtp' && r.kind === 'audio') {
              audioExtra = `\nAudio: ${r.packetsReceived || 0} pkts | ${video.muted ? 'MUTED' : 'ON'}`;
            }
          });
        } catch {}
      } else if (activeEngine === 'mse' && video.buffered.length > 0) {
        const lag = ((video.buffered.end(video.buffered.length - 1) - video.currentTime) * 1000).toFixed(0);
        let mbpsStr = '';
        if (lastMseStatsTs > 0 && now > lastMseStatsTs && mseBytesReceived >= lastMseStatsBytes) {
          const kbps = ((mseBytesReceived - lastMseStatsBytes) * 8) / (now - lastMseStatsTs);
          mbpsStr = kbps >= 1000 ? ` | ${(kbps / 1000).toFixed(2)} Mbps` : ` | ${Math.round(kbps)} kbps`;
        }
        lastMseStatsBytes = mseBytesReceived;
        lastMseStatsTs = now;
        extra = `${mbpsStr} | Buffer: ${lag}ms`;
      }

      statsBox.textContent =
        `${(currentScreen || '').toUpperCase()} [${(activeEngine || '').toUpperCase()}]\n` +
        `${video.videoWidth || 0}×${video.videoHeight || 0} @ ${fpsText}${extra}${audioExtra}`;
    }, 1000);
  }

  // ===== TV Presence WebSocket (Push-Cast + Live Audio Mixer + Standby Logo + Wi-Fi Keepalive Ping!) =====
  let presenceWs = null;
  let presencePingTimer = null;
  function notifyPresenceState() {
    if (presenceWs && presenceWs.readyState === WebSocket.OPEN) {
      presenceWs.send(JSON.stringify({ type: 'state', screenId: currentScreen, deviceLabel: DEVICE_LABEL }));
    }
  }

  function connectPresenceWs() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}/ws/presence?sessionId=${encodeURIComponent(TAB_SESSION_ID)}&device=${encodeURIComponent(DEVICE_LABEL)}`;
    const sock = new WebSocket(url);
    presenceWs = sock;
    sock.onopen = () => {
      notifyPresenceState();
      if (currentScreen) pollMenuStatus();
      clearInterval(presencePingTimer);
      // Periodic 8s bidirectional ping keeps Android TV / SoftAP Wi-Fi radio awake & prevents idle kicks!
      presencePingTimer = setInterval(() => {
        if (presenceWs && presenceWs.readyState === WebSocket.OPEN) {
          try {
            presenceWs.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
          } catch {}
        }
      }, 8000);
    };
    sock.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'cast' && msg.screenId) {
          showToast(`📡 ได้รับคำสั่ง Cast ${msg.screenId.toUpperCase()} จากเครื่องหลัก`, 2500);
          tryOpenPlayer(msg.screenId);
        } else if (msg.type === 'stop-cast') {
          returnToMenu();
          showToast('เครื่องหลักสั่งหยุดการ Cast แล้ว', 2500);
        } else if (msg.type === 'screen-controls') {
          if (msg.screens && typeof msg.screens === 'object') {
            Object.assign(screenControlMap, msg.screens);
          }
          if (msg.standbyConfig && typeof msg.standbyConfig === 'object') {
            standbyConfig = { ...standbyConfig, ...msg.standbyConfig };
          }
          applyCurrentScreenControls();
        } else if (msg.type === 'standby-config' && msg.standbyConfig) {
          standbyConfig = { ...standbyConfig, ...msg.standbyConfig };
          applyCurrentScreenControls();
        }
      } catch {}
    };
    sock.onclose = () => {
      if (presenceWs === sock) {
        presenceWs = null;
        clearInterval(presencePingTimer);
        presencePingTimer = null;
        setTimeout(connectPresenceWs, 2500);
      }
    };
  }
  connectPresenceWs();

  // ===== Navigation & Screen Switching (With Exclusive Lock OR Special Control Mode) =====
  function isOnlineTunnelHost() {
    const h = location.hostname || '';
    if (h.endsWith('.trycloudflare.com') || h.endsWith('.lhr.life') || h.endsWith('.localhost.run')) return true;
    if (location.protocol === 'https:' && !/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) {
      return true;
    }
    return false;
  }

  function connectStream(screenId, forcedEngine = null) {
    cleanupStream();
    const prevScreen = currentScreen;
    currentScreen = screenId;
    notifyPresenceState();
    const isMirror = screenId === 'mirror';
    hudLabel.textContent = isMirror
      ? 'DUPLICATE (แชร์จอเดียวกัน)'
      : (isSpecialMode ? `${screenId.toUpperCase()} (ควบคุมพิเศษ)` : screenId.toUpperCase());
    if (!isSpecialMode && !isMirror) {
      startHeartbeat(screenId);
    } else {
      stopHeartbeat();
      if (prevScreen && prevScreen !== 'mirror' && prevScreen !== screenId) {
        releaseLockAsync(prevScreen);
      }
    }
    if (isControlPermittedFor(screenId)) {
      connectInputWs(screenId);
    } else {
      closeInputWs();
    }

    const mode = forcedEngine || ((isOnlineTunnelHost() || autoPreferMse) && preferredMode === 'auto' ? 'mse' : preferredMode);
    if (mode === 'mse') startMSE(screenId);
    else if (mode === 'webrtc') startWebRTC(screenId, false);
    else startWebRTC(screenId, true);

    applyCurrentScreenControls();
    if (showStats) startStatsMonitor();
  }

  async function tryOpenPlayer(screenId, special = false) {
    if (openingPlayer) return false;
    openingPlayer = true;
    try {
      const nextSpecial = Boolean(special);
      const isMirror = screenId === 'mirror';
      const prevScreen = currentScreen;
      if (!nextSpecial && !isMirror) {
        const res = await acquireLock(screenId);
        if (!res.ok) {
          const holder = res.data && res.data.lock
            ? `${res.data.lock.deviceLabel} (${res.data.lock.clientIp})`
            : 'เครื่องอื่น';
          showToast(`${screenId.toUpperCase()} ถูกใช้งานอยู่โดย ${holder} — กด "ควบคุมพิเศษ" หากต้องการควบคุมโดยไม่แย่งจอ`);
          pollMenuStatus();
          return false;
        }
      } else if (prevScreen && prevScreen !== 'mirror' && !isSpecialMode) {
        releaseLockAsync(prevScreen);
      }

      isSpecialMode = nextSpecial;
      manualForcedEngine = null;
      stopMenuPolling();
      menuView.classList.add('hidden');
      playerView.classList.remove('hidden');
      hud.classList.add('hidden');
      kbdDrawer.classList.add('hidden');
      setControlMode(false, true);
      requestWakeLock();
      connectStream(screenId);
      if (isSpecialMode) {
        showToast(`เปิด ${screenId.toUpperCase()} ในโหมดควบคุมพิเศษ (ไม่แย่งล็อก TV)`, 2600);
      }
      return true;
    } finally {
      openingPlayer = false;
    }
  }

  async function openNextFreeScreen() {
    await pollMenuStatus();
    const extendOnly = latestScreensData.filter((s) => !s.isDuplicate);
    const freeRunning = extendOnly.find((s) => s.status === 'running' && (!s.lock || s.lock.sessionId === TAB_SESSION_ID));
    const freeAny = extendOnly.find((s) => !s.lock || s.lock.sessionId === TAB_SESSION_ID);
    const chosen = freeRunning || freeAny || latestScreensData[0];
    if (!chosen) {
      showToast('ทุกจอกำลังถูกใช้งานอยู่ทั้งหมด (ปิดแท็บหรือปลดล็อกจากหน้า Admin ก่อน)');
      return;
    }
    await tryOpenPlayer(chosen.id);
  }

  function returnToMenu() {
    const prev = currentScreen;
    currentScreen = null;
    manualForcedEngine = null;
    notifyPresenceState();
    cleanupStream();
    closeInputWs();
    if (prev && prev !== 'mirror' && !isSpecialMode) releaseLockAsync(prev);
    else stopHeartbeat();
    isSpecialMode = false;
    releaseWakeLock();
    kbdDrawer.classList.add('hidden');
    hud.classList.add('hidden');
    applyCurrentScreenControls();
    playerView.classList.add('hidden');
    menuView.classList.remove('hidden');
    initialAutoFocused = false;
    startMenuPolling();
  }

  // ===== UI Button Events (Dynamic cards & jump buttons bound in renderDynamicWall) =====
  if (btnAutoFree) {
    btnAutoFree.addEventListener('click', () => openNextFreeScreen());
  }

  btnFsPill.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleFullscreen();
  });

  btnMenuPill.addEventListener('click', (e) => {
    e.stopPropagation();
    kbdDrawer.classList.add('hidden');
    const opening = hud.classList.contains('hidden');
    hud.classList.toggle('hidden', !opening);
    if (opening) {
      uiOpenedAt = Date.now();
      clearTimeout(pillIdleTimer);
      cornerPill.classList.remove('pill-hidden');
      pollMenuStatus();
      // Auto-focus "หน้ารวมจอ" so TV remote users can press Menu -> OK or navigate immediately without losing the bar!
      setTimeout(() => {
        if (!hud.classList.contains('hidden') && btnBack) btnBack.focus();
      }, 40);
    } else if (!controlEnabled) {
      showCornerPill(PILL_LEAVE_HIDE_MS);
    }
  });

  btnToggleControl.addEventListener('click', () => {
    setControlMode(!controlEnabled);
    hud.classList.add('hidden');
  });

  btnSwitchEngine.addEventListener('click', () => {
    if (!currentScreen) return;
    hud.classList.add('hidden');
    const target = activeEngine === 'webrtc' ? 'mse' : 'webrtc';
    manualForcedEngine = target;
    if (target === 'webrtc') {
      autoPreferMse = false;
      webrtcDropTimes = [];
    }
    connectStream(currentScreen, target);
  });

  btnFit.addEventListener('click', () => {
    fillScreen = !fillScreen;
    video.classList.toggle('fit-fill', fillScreen);
    btnFit.textContent = fillScreen ? 'เต็มกรอบ' : 'พอดีจอ';
  });

  btnStats.addEventListener('click', () => {
    showStats = !showStats;
    statsBox.classList.toggle('hidden', !showStats);
    if (showStats && currentScreen) startStatsMonitor();
    else stopStatsMonitor();
  });

  btnBack.addEventListener('click', () => returnToMenu());

  // ===== Physical Keyboard Pass-Through & Instant Esc Exit (Capture Phase!) =====
  window.addEventListener('keydown', (e) => {
    // 1. Live Multi-Screen Wall D-Pad Navigation
    if (!menuView.classList.contains('hidden')) {
      const idx = cards.indexOf(document.activeElement);
      if (e.key === 'ArrowRight' && cards.length > 0) {
        e.preventDefault();
        cards[(idx + 1 + cards.length) % cards.length].focus();
      } else if (e.key === 'ArrowLeft' && cards.length > 0) {
        e.preventDefault();
        cards[(idx - 1 + cards.length) % cards.length].focus();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (btnPrefMode) btnPrefMode.focus();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        const target = cards[0] || btnPrefMode;
        if (target) target.focus();
      }
      return;
    }

    // 2. Always allow Escape / F9 / GoBack to exit control mode immediately — even if focus is on any button!
    if (controlEnabled && (e.key === 'Escape' || e.key === 'F9' || e.key === 'GoBack')) {
      e.preventDefault();
      e.stopPropagation();
      setControlMode(false);
      return;
    }

    // 3. Ignore if typing inside the mobile/TV on-screen keyboard input box
    if (document.activeElement === kbdInput) return;

    // 4. When Player View is active and Control Mode is ON -> forward keys to Windows!
    if (controlEnabled) {
      if (['Shift', 'Control', 'Alt'].includes(e.key)) return;
      e.preventDefault();
      sendInput({
        t: 'key',
        key: e.key,
        code: e.code || '',
        ctrl: e.ctrlKey,
        alt: e.altKey,
        shift: e.shiftKey,
      });
    } else {
      // View-only mode: TV remote navigation keeps control bar & HUD open and lets D-pad move smoothly across buttons!
      if (e.key === 'Escape' || e.key === 'Backspace' || e.key === 'GoBack') {
        e.preventDefault();
        const opening = hud.classList.contains('hidden');
        hud.classList.toggle('hidden', !opening);
        if (opening) {
          uiOpenedAt = Date.now();
          clearTimeout(pillIdleTimer);
          cornerPill.classList.remove('pill-hidden');
          pollMenuStatus();
          setTimeout(() => { if (btnBack) btnBack.focus(); }, 40);
        } else {
          showCornerPill(PILL_LEAVE_HIDE_MS);
        }
        return;
      }

      if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Enter'].includes(e.key)) {
        const pillWasHidden = cornerPill.classList.contains('pill-hidden') && hud.classList.contains('hidden');
        if (pillWasHidden) {
          e.preventDefault();
          showCornerPill(PILL_AUTO_HIDE_MS);
          if (btnMenuPill) btnMenuPill.focus();
          return;
        }
        // While bar or HUD is visible, navigate cleanly across visible buttons with D-pad and never auto-hide!
        clearTimeout(pillIdleTimer);
        if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
          const inHud = document.activeElement && document.activeElement.closest && Boolean(document.activeElement.closest('#hud'));
          const scope = inHud ? hud : cornerPill;
          const btns = Array.from(scope.querySelectorAll('button:not(.hidden)'));
          if (btns.length > 0) {
            const curIdx = btns.indexOf(document.activeElement);
            if (e.key === 'ArrowDown' && scope === cornerPill && !hud.classList.contains('hidden')) {
              e.preventDefault();
              if (btnBack) btnBack.focus();
              return;
            }
            if (e.key === 'ArrowUp' && scope === hud) {
              e.preventDefault();
              if (btnMenuPill) btnMenuPill.focus();
              return;
            }
            if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
              e.preventDefault();
              btns[(curIdx + 1 + btns.length) % btns.length].focus();
            } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
              e.preventDefault();
              btns[(curIdx - 1 + btns.length) % btns.length].focus();
            }
          }
        }
      }
    }
  }, true);

  // ===== Boot =====
  const directMatch = location.pathname.match(/^\/(tv\d+|mirror)$/);
  if (directMatch) {
    pollMenuStatus();
    tryOpenPlayer(directMatch[1], isSpecialMode).then((ok) => {
      if (!ok) startMenuPolling();
    });
  } else {
    startMenuPolling();
  }
})();
