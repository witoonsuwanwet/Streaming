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
  const previewSessionUrls = new Map(); // screenId -> WHEP session Location URL (R3-05)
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
  let autoPreferMseUntil = 0; // Cooldown timestamp instead of permanent MSE lock (R3-17)
  let mseCooldownMs = 45000;
  let webrtcReprobeTimer = null;
  let webrtcStableResetTimer = null;
  let webrtcHealthTimer = null;
  let mseConnectTimer = null;
  let mseTelemetryTimer = null;
  let mseStallCount = 0;
  let serverReportedExternal = null;
  let tunnelWebRtcStunEnabled = true;
  let activeVideoLoadedCb = null;
  function isAutoPreferMseActive() {
    return Date.now() < autoPreferMseUntil;
  }
  function isExternalTunnelClient() {
    if (serverReportedExternal !== null) return serverReportedExternal;
    return isOnlineTunnelHost();
  }
  function isWindowChannel(id) {
    return typeof id === 'string' && /^win_[0-9a-f]+$/i.test(id);
  }
  function isNonExclusiveScreen(id) {
    return id === 'mirror' || isWindowChannel(id);
  }
  function formatAppBadge(procName) {
    const clean = String(procName || 'APP').replace(/\.exe$/i, '').trim();
    return (clean || 'APP').slice(0, 14).toUpperCase();
  }
  function getScreenDisplayLabel(id) {
    if (!id) return '';
    if (id === 'mirror') return 'DUPLICATE (แชร์จอเดียวกัน)';
    if (isWindowChannel(id)) {
      const item = latestScreensData.find((x) => x.id === id);
      if (item) {
        const app = item.windowProcess ? `[${formatAppBadge(item.windowProcess)}] ` : '';
        return `${app}${item.windowTitle || item.name || id.toUpperCase()}`;
      }
    }
    return id.toUpperCase();
  }
  function getShortScreenLabel(s) {
    if (!s) return '';
    if (s.isDuplicate) return 'DUPLICATE';
    if (s.isWindowChannel) {
      const app = formatAppBadge(s.windowProcess);
      const t = String(s.windowTitle || s.name || '').trim();
      return t ? `${app}: ${t.slice(0, 14)}${t.length > 14 ? '…' : ''}` : app;
    }
    return s.id.toUpperCase();
  }
  function isLockedByOther(s) {
    if (!s || s.isDuplicate || s.isWindowChannel || !s.lock) return false;
    if (typeof s.lock.isMine === 'boolean') return !s.lock.isMine;
    return s.lock.sessionId !== TAB_SESSION_ID;
  }
  function applyExternalUiRestrictions() {
    const ext = isExternalTunnelClient();
    if (btnCtrlPill) btnCtrlPill.classList.toggle('hidden', ext);
    if (btnKbd) btnKbd.classList.toggle('hidden', ext);
    if (btnToggleControl) btnToggleControl.classList.toggle('hidden', ext);
    if (btnToggleLive) btnToggleLive.classList.toggle('hidden', ext);
    if (linkWall && ext) linkWall.classList.add('hidden');
    document.querySelectorAll('.special-chip').forEach((el) => el.classList.toggle('hidden', ext));
    if (ext && livePreviewsEnabled) {
      livePreviewsEnabled = false;
      stopAllPreviews();
    }
    if (ext && controlEnabled) {
      setControlMode(false, true);
    }
  }
  let latestScreensData = [];
  let latestDuplicateData = null;
  let latestRuntimeMode = 'extend';
  let screenControlMap = {}; // screenId -> { audioVolume, audioMuted, standby }
  let deviceStandby = false; // Per-device standby controlled directly from Admin Cast tab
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
    if (!currentScreen || isNonExclusiveScreen(currentScreen)) return;
    const payload = JSON.stringify({ sessionId: TAB_SESSION_ID, screenId: currentScreen });
    if (navigator.sendBeacon) {
      navigator.sendBeacon('/api/locks/release', new Blob([payload], { type: 'application/json' }));
    } else {
      releaseLockAsync(currentScreen);
    }
  }

  function sendWhepDelete(url) {
    if (!url || !url.startsWith('/whep/')) return;
    try {
      fetch(url, { method: 'DELETE', keepalive: true }).catch(() => {});
    } catch {}
  }

  function teardownWhepSessions() {
    if (whepSessionUrl) {
      const delUrl = whepSessionUrl;
      whepSessionUrl = null;
      sendWhepDelete(delUrl);
    }
    for (const [sid, url] of Array.from(previewSessionUrls.entries())) {
      previewSessionUrls.delete(sid);
      sendWhepDelete(url);
    }
  }

  function handlePageUnload() {
    releaseLockBeacon();
    teardownWhepSessions();
  }

  window.addEventListener('pagehide', handlePageUnload);
  window.addEventListener('beforeunload', handlePageUnload);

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
  function handleViewportPointerDown(e) {
    if (playerView.classList.contains('hidden')) return;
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
  }
  playerView.addEventListener('pointerdown', handleViewportPointerDown);
  if (standbyOverlay) {
    standbyOverlay.addEventListener('pointerdown', handleViewportPointerDown);
  }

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
      const loc = res.headers.get('Location');
      const answerSdp = await res.text();
      if (previewPeers.get(screenId) !== peer) {
        if (loc && loc.startsWith('/whep/')) sendWhepDelete(loc);
        return;
      }
      if (loc && loc.startsWith('/whep/')) {
        previewSessionUrls.set(screenId, loc);
      }
      await peer.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    } catch {
      stopPreview(screenId);
    }
  }

  function stopPreview(screenId) {
    const delUrl = previewSessionUrls.get(screenId);
    if (delUrl) {
      previewSessionUrls.delete(screenId);
      sendWhepDelete(delUrl);
    }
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
    const sig = `${latestRuntimeMode}|` + items.map((s) => `${s.id}:${s.isDuplicate ? 'dup' : s.isWindowChannel ? 'win' : 'ext'}`).join(',');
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

      if (items.length === 0 && latestRuntimeMode === 'windows') {
        screenGrid.innerHTML = `
          <div class="empty-windows-state">
            <div class="empty-title">กำลังรอหน้าต่างโปรแกรมจากเครื่องหลัก...</div>
            <div class="empty-sub">เปิดโปรแกรมใดๆ บนคอมพิวเตอร์หลัก (เช่น Chrome, PowerPoint, VLC, PDF, Zoom) แล้วหน้าต่างทั้งหมดจะปรากฏให้เลือกเปิดดูบนจอนี้โดยอัตโนมัติ</div>
          </div>`;
        cards = [];
      } else {
        screenGrid.innerHTML = items
          .map((s) => {
            const badgeText = s.isDuplicate
              ? 'DUPLICATE'
              : s.isWindowChannel
              ? escapeHtml(formatAppBadge(s.windowProcess))
              : s.id.toUpperCase();
            const phText = s.isDuplicate
              ? 'กำลังโหลดภาพ DUPLICATE...'
              : s.isWindowChannel
              ? 'กำลังโหลดภาพหน้าต่าง...'
              : `กำลังโหลดภาพ ${s.id.toUpperCase()}...`;
            const titleText = s.isWindowChannel
              ? escapeHtml(s.windowTitle || s.name || s.id)
              : (s.name !== s.id.toUpperCase() ? escapeHtml(s.name) : '');
            const footerChip = s.isDuplicate
              ? `<span class="dup-chip">ไม่จำกัดเครื่อง</span>`
              : s.isWindowChannel
              ? `<span class="win-chip">หน้าต่างแยกอิสระ</span>`
              : `<span class="special-chip" data-special="${s.id}" title="เปิดควบคุมจอนี้โดยไม่แย่งล็อก TV">ควบคุมพิเศษ</span>`;
            return `
          <button class="screen-card ${s.isDuplicate ? 'duplicate-card' : s.isWindowChannel ? 'window-card' : ''}" data-screen="${s.id}" tabindex="0">
            <div class="preview-box">
              <img class="preview-thumb hidden" id="thumb-${s.id}" alt="${escapeHtml(s.name || s.id)}">
              <video class="preview-video hidden" id="preview-${s.id}" autoplay muted playsinline></video>
              <div class="preview-placeholder" id="ph-${s.id}">${phText}</div>
              <div class="lock-banner hidden" id="lock-${s.id}">กำลังใช้งานโดยเครื่องอื่น</div>
              <span class="pill offline" id="pill-${s.id}">รอสัญญาณ</span>
            </div>
            <div class="card-body">
              <div class="card-row">
                <span class="tv-num">${badgeText}</span>
                <span class="card-title" id="title-${s.id}">${titleText}</span>
              </div>
              <div class="card-footer-row">
                <div class="card-meta" id="meta-${s.id}">${s.width}×${s.height} · ${s.fps}fps</div>
                ${footerChip}
              </div>
            </div>
          </button>`;
          })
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
    }

    if (hudScreenJumps) {
      hudScreenJumps.innerHTML = items
        .map((s) => `<button class="hud-btn screen-jump" data-jump="${s.id}">${escapeHtml(getShortScreenLabel(s))}</button>`)
        .join('');
      hudScreenJumps.querySelectorAll('.screen-jump').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const targetId = btn.dataset.jump;
          if (targetId === currentScreen) {
            hud.classList.add('hidden');
            return;
          }
          if (!isSpecialMode && !isNonExclusiveScreen(targetId)) {
            const res = await acquireLock(targetId);
            if (!res.ok) {
              const holder = res.data && res.data.lock ? res.data.lock.clientIp : 'เครื่องอื่น';
              showToast(`${targetId.toUpperCase()} ถูกใช้งานอยู่โดย ${holder}`);
              return;
            }
          }
          if (currentScreen && !isNonExclusiveScreen(currentScreen) && !isSpecialMode && isNonExclusiveScreen(targetId)) {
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
      const s = items.find((x) => x.id === id);
      if (isNonExclusiveScreen(id)) {
        btn.classList.remove('locked-btn');
        btn.textContent = s ? getShortScreenLabel(s) : (id === 'mirror' ? 'DUPLICATE' : id.toUpperCase());
        return;
      }
      const lockedByOther = isLockedByOther(s);
      btn.classList.toggle('locked-btn', lockedByOther);
      btn.textContent = lockedByOther ? `ล็อก ${id.toUpperCase()}` : id.toUpperCase();
    });
  }

  async function pollMenuStatus() {
    try {
      const res = await fetch('/api/status', {
        cache: 'no-store',
        headers: { 'X-Tab-Session-Id': TAB_SESSION_ID },
      });
      const data = await res.json();
      if (typeof data.isExternal === 'boolean') {
        serverReportedExternal = data.isExternal;
      }
      if (typeof data.tunnelWebRtcStun === 'boolean') {
        tunnelWebRtcStunEnabled = data.tunnelWebRtcStun;
      }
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
      (data.windowChannels || []).forEach((wc) => {
        screenControlMap[wc.id] = {
          audioVolume: typeof wc.audioVolume === 'number' ? wc.audioVolume : 100,
          audioMuted: Boolean(wc.audioMuted),
          standby: Boolean(wc.standby),
        };
      });
      applyCurrentScreenControls();

      const displayItems = [];
      if (latestRuntimeMode === 'windows') {
        (data.windowChannels || []).forEach((wc) => {
          displayItems.push({ ...wc, isDuplicate: false, isWindowChannel: true });
        });
      } else if (latestRuntimeMode === 'duplicate') {
        if (latestDuplicateData) displayItems.push({ ...latestDuplicateData, id: 'mirror', isDuplicate: true, isWindowChannel: false });
      } else {
        (data.screens || []).forEach((s) => displayItems.push({ ...s, isDuplicate: false, isWindowChannel: false }));
        if (latestDuplicateData && latestDuplicateData.enabled !== false) {
          displayItems.push({ ...latestDuplicateData, id: 'mirror', isDuplicate: true, isWindowChannel: false });
        }
      }
      latestScreensData = displayItems;

      const subtitleEl = document.querySelector('.menu-header .subtitle');
      if (subtitleEl) {
        subtitleEl.textContent = latestRuntimeMode === 'windows'
          ? `Windows Mode — เลือกหน้าต่างโปรแกรมที่เปิดอยู่บนเครื่องหลัก (${displayItems.length} หน้าต่าง)`
          : latestRuntimeMode === 'duplicate'
          ? 'Duplicate Mode — แชร์หน้าจอเดียวกันพร้อมกันได้ทุกเครื่อง'
          : 'เลือกหน้าจอที่ต้องการเชื่อมต่อ';
      }
      if (sessionBadge) {
        sessionBadge.textContent = latestRuntimeMode === 'windows'
          ? `Tab Session: ${TAB_SESSION_ID.slice(0, 8)} (${DEVICE_LABEL}) • Windows Mode (1 หน้าต่าง = 1 จอแยก)`
          : `Tab Session: ${TAB_SESSION_ID.slice(0, 8)} (${DEVICE_LABEL}) • ล็อกจอเฉพาะเครื่องจนกว่าจะปิด`;
      }

      if (linkWall) linkWall.classList.toggle('hidden', latestRuntimeMode !== 'extend' || isExternalTunnelClient());
      if (btnAutoFree) btnAutoFree.classList.toggle('hidden', latestRuntimeMode !== 'extend');

      renderDynamicWall(displayItems);
      applyExternalUiRestrictions();
      updateHudLockStates(displayItems);

      if (currentScreen) {
        if (isWindowChannel(currentScreen)) {
          const stillOpen = latestRuntimeMode === 'windows' && displayItems.some((s) => s.id === currentScreen);
          if (!stillOpen) {
            deviceStandby = false;
            returnToMenu();
            showToast('หน้าต่างโปรแกรมถูกปิดแล้ว — กลับสู่หน้าหลัก', 3200);
          }
        }
        return;
      }

      const modeTag = latestRuntimeMode === 'windows'
        ? 'Windows Mode'
        : latestRuntimeMode === 'duplicate'
        ? 'Duplicate'
        : 'Extend+Dup';
      hostInfo.textContent = isExternalTunnelClient()
        ? `Online Tunnel · ${data.encoder.active} · ${modeTag}`
        : `${data.network.primaryIp} · ${data.encoder.active} · ${modeTag}`;

      displayItems.forEach((s) => {
        const card = cards.find((c) => c.dataset.screen === s.id);
        const pill = document.getElementById(`pill-${s.id}`);
        const lockEl = document.getElementById(`lock-${s.id}`);
        const title = document.getElementById(`title-${s.id}`);
        const meta = document.getElementById(`meta-${s.id}`);
        const ph = document.getElementById(`ph-${s.id}`);

        const lockedByOther = isLockedByOther(s);

        if (title) {
          if (s.isWindowChannel) {
            title.textContent = s.windowTitle || s.name || s.id;
          } else if (s.sourceType === 'window' && (s.windowTitle || s.windowProcess)) {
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
          if (s.isWindowChannel) {
            const winRes = (s.winWidth && s.winHeight) ? `${s.winWidth}×${s.winHeight} · ` : '';
            meta.textContent = `${winRes}${w}×${h} · ${f} fps · ${(br / 1000).toFixed(1)} Mbps`;
          } else {
            const srcMode = s.sourceType === 'window' ? 'เฉพาะหน้าต่าง · ' : '';
            meta.textContent = `${srcMode}${w}×${h} · ${f} fps · ${(br / 1000).toFixed(1)} Mbps${s.usingAutoQuality ? ' (Auto)' : ''}`;
          }
        }

        if (card) {
          card.classList.toggle('locked', lockedByOther);
          card.setAttribute('aria-disabled', lockedByOther ? 'true' : 'false');
        }

        if (lockEl) {
          if (lockedByOther) {
            const who = s.lock.clientIp ? `${s.lock.deviceLabel} · ${s.lock.clientIp}` : s.lock.deviceLabel;
            lockEl.textContent = `ใช้งานอยู่\n${who}`;
            lockEl.classList.remove('hidden');
          } else {
            lockEl.classList.add('hidden');
          }
        }

        const isReady = s.status === 'running' || s.status === 'standby' || s.enabled;

        if (pill) {
          if (s.isWindowChannel) {
            const cnt = s.connectedDevices || s.viewers || 0;
            if (s.minimized) {
              pill.className = 'pill locked-pill';
              pill.textContent = 'ถูกย่อ · กดเพื่อเปิด';
            } else if (s.status === 'running') {
              pill.className = 'pill online';
              pill.textContent = `กำลังแสดง · ${Math.max(1, cnt)} เครื่อง`;
            } else {
              pill.className = 'pill online';
              pill.textContent = 'พร้อมแสดง · กดเพื่อเปิด';
            }
          } else if (s.isDuplicate) {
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
        const firstFreeRunning = latestScreensData.find((s) => s.status === 'running' && !isLockedByOther(s));
        const firstFreeAny = latestScreensData.find((s) => !isLockedByOther(s));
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
    if (document.hidden || currentScreen || livePreviewsEnabled || deviceStandby) return;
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
            ph.textContent = s.isWindowChannel
              ? (s.minimized ? 'หน้าต่างถูกย่อ — กดเพื่อเปิดดู' : `${formatAppBadge(s.windowProcess)} · กดเปิดดูได้เลย`)
              : `พร้อมเปิดดู ${s.id.toUpperCase()} (กด OK ได้เลย)`;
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
    thumbRefreshTimer = setInterval(refreshThumbnails, isExternalTunnelClient() ? 6500 : 3000);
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
    }, isExternalTunnelClient() ? 5000 : 2500);
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      if (currentScreen || deviceStandby) {
        requestWakeLock();
      }
      if (!currentScreen) {
        pollMenuStatus();
        if (!livePreviewsEnabled && !deviceStandby) refreshThumbnails();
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
    const el = document.documentElement;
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
    const standby = Boolean(deviceStandby || (screenId && c.standby));
    return { audioVolume: vol, audioMuted: muted, standby };
  }

  function isStandbyActive(screenId = currentScreen) {
    return getEffectiveControl(screenId).standby;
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
    if (standbyScreenBadge) {
      standbyScreenBadge.textContent = currentScreen
        ? getScreenDisplayLabel(currentScreen)
        : `${DEVICE_LABEL} · STANDBY`;
    }
  }

  function applyCurrentScreenControls() {
    const ctrl = getEffectiveControl(currentScreen);
    const standbyOn = ctrl.standby;

    if (currentScreen) {
      const shouldMute = ctrl.audioMuted || standbyOn || ctrl.audioVolume <= 0;
      const targetVol = Math.max(0, Math.min(1, ctrl.audioVolume / 100));
      video.volume = targetVol;
      // Respect browser autoplay unlock gate so polling/WS updates never cause a 2.5s unmute->pause loop!
      video.muted = shouldMute || audioUnlockAttached;
    }

    if (standbyOverlay) {
      renderStandbyConfigVisuals();
      if (standbyOn) {
        standbyOverlay.classList.remove('standby-hidden');
        standbyOverlay.setAttribute('aria-hidden', 'false');
        updateStandbyClock();
        if (!standbyClockTimer) {
          standbyClockTimer = setInterval(updateStandbyClock, 1000);
        }
        if (!currentScreen) {
          requestWakeLock();
          const ae = document.activeElement;
          if (ae && menuView && menuView.contains(ae) && typeof ae.blur === 'function') {
            ae.blur();
          }
        }
      } else {
        standbyOverlay.classList.add('standby-hidden');
        standbyOverlay.setAttribute('aria-hidden', 'true');
        clearInterval(standbyClockTimer);
        standbyClockTimer = null;
        if (!currentScreen) {
          releaseWakeLock();
        } else {
          const shouldMute = ctrl.audioMuted || ctrl.audioVolume <= 0;
          if (!shouldMute && video.paused) {
            ensureAudioPlaying();
          }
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
    if (!screenId || isExternalTunnelClient()) return false;
    if (screenId === 'mirror') {
      return Boolean(isSpecialMode || (latestDuplicateData && latestDuplicateData.allowControl));
    }
    if (isWindowChannel(screenId)) {
      const winItem = latestScreensData.find((x) => x.id === screenId);
      return Boolean(isSpecialMode || (winItem && winItem.allowControl));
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
        if (currentScreen === screenId && controlEnabled && isControlPermittedFor(screenId)) {
          const delay = inputWsBackoffMs;
          inputWsBackoffMs = Math.min(10000, Math.round(inputWsBackoffMs * 1.6));
          clearTimeout(inputWsReconnectTimer);
          inputWsReconnectTimer = setTimeout(() => {
            inputWsReconnectTimer = null;
            if (currentScreen === screenId && controlEnabled && !inputWs && isControlPermittedFor(screenId)) {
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
    if (enabled && currentScreen && !isControlPermittedFor(currentScreen)) {
      showToast(
        isWindowChannel(currentScreen)
          ? 'Windows Mode ตั้งค่าเป็นโหมดดูอย่างเดียว (ควบคุมจากเครื่องหลักได้โดยตรง)'
          : 'โหมด Duplicate ปิดการควบคุมไว้ (เปิดอนุญาตได้ในหน้า Admin)',
        2800
      );
      return;
    }
    if (!enabled && controlEnabled) {
      releaseHeldPointer();
    }
    controlEnabled = Boolean(enabled);
    if (controlEnabled && currentScreen && !inputWs) {
      connectInputWs(currentScreen);
    } else if (!controlEnabled) {
      closeInputWs();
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
    clearTimeout(webrtcReprobeTimer);
    webrtcReprobeTimer = null;
    clearTimeout(webrtcStableResetTimer);
    webrtcStableResetTimer = null;
    clearInterval(webrtcHealthTimer);
    webrtcHealthTimer = null;
    clearTimeout(mseConnectTimer);
    mseConnectTimer = null;
    clearInterval(mseTelemetryTimer);
    mseTelemetryTimer = null;
    mseStallCount = 0;
    clearInterval(driftTimer);
    clearInterval(statsTimer);
    statsTimer = null;
    if (activeVideoLoadedCb) {
      video.removeEventListener('loadeddata', activeVideoLoadedCb);
      video.removeEventListener('playing', activeVideoLoadedCb);
      video.removeEventListener('resize', activeVideoLoadedCb);
      activeVideoLoadedCb = null;
    }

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
    webrtcDropTimes = webrtcDropTimes.filter((t) => now - t < 60000);
    webrtcDropTimes.push(now);
    // Require 3 drops within 60s before falling back to TCP MSE on LAN/Hotspot (avoids premature MSE trap!)
    if (webrtcDropTimes.length >= 3) {
      autoPreferMseUntil = now + mseCooldownMs;
      mseCooldownMs = Math.min(120000, Math.round(mseCooldownMs * 1.5));
      return true;
    }
    return false;
  }

  window.addEventListener('online', () => {
    if (currentScreen && statusOverlay && !statusOverlay.classList.contains('hidden')) {
      reconnectAttempts = 0;
      scheduleReconnect(300, isAutoPreferMseActive() && preferredMode === 'auto' && !manualForcedEngine ? 'mse' : manualForcedEngine);
    }
  });

  // ===== ENGINE 1: WebRTC (Offline LAN WHEP OR Internet Free Public STUN P2P!) =====
  async function startWebRTC(screenId, allowFallback, { useStun = false } = {}) {
    activeEngine = 'webrtc';
    hudEngine.textContent = useStun ? 'WebRTC P2P' : 'WebRTC';
    const displayName = getScreenDisplayLabel(screenId);
    setStatus(
      `กำลังเชื่อมต่อ ${displayName}...`,
      useStun ? 'ลองเชื่อม WebRTC P2P (Free STUN) — สลับ MSE อัตโนมัติหากติดไฟร์วอลล์' : 'โหมด WebRTC ความหน่วงต่ำ (Offline LAN)'
    );

    if (typeof RTCPeerConnection === 'undefined') {
      if (allowFallback) startMSE(screenId);
      else setStatus('Browser ไม่รองรับ WebRTC', 'กด ☰ เมนู → สลับโหมด เพื่อใช้ MSE');
      return;
    }

    const iceServers = useStun
      ? [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }]
      : [];

    let peer;
    try {
      peer = new RTCPeerConnection({
        iceServers,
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

    const fallbackToTunnelMse = (reasonText = null) => {
      if (useStun) {
        // External NAT/Firewall blocked UDP P2P: stay on smooth Tunnel MSE for 10 min before re-probing STUN
        autoPreferMseUntil = Date.now() + 10 * 60 * 1000;
        if (reasonText) showToast(reasonText, 3200);
      }
      cleanupStream();
      startMSE(screenId);
    };

    const remoteStream = new MediaStream();
    video.srcObject = remoteStream;

    let gotFrames = false;
    const detachVideoLoaded = () => {
      if (activeVideoLoadedCb) {
        video.removeEventListener('loadeddata', activeVideoLoadedCb);
        video.removeEventListener('playing', activeVideoLoadedCb);
        video.removeEventListener('resize', activeVideoLoadedCb);
        activeVideoLoadedCb = null;
      }
    };
    const markFramesReady = () => {
      if (pc !== peer) return;
      // Require actual decoded video dimensions (>0) so audio-only early 'playing' never falsely consumes listener or hides black screen!
      if (video.videoWidth > 0 && video.readyState >= 2) {
        gotFrames = true;
        detachVideoLoaded();
        reconnectAttempts = 0;
        clearTimeout(fallbackTimer);
        clearTimeout(iceGraceTimer);
        iceGraceTimer = null;
        hideStatus();
        // Reset MSE cooldown back to 45s after 30s of healthy WebRTC playback (R3-17)
        if (!webrtcStableResetTimer) {
          webrtcStableResetTimer = setTimeout(() => {
            webrtcStableResetTimer = null;
            if (pc === peer && activeEngine === 'webrtc') {
              autoPreferMseUntil = 0;
              mseCooldownMs = 45000;
              webrtcDropTimes = [];
            }
          }, 30000);
        }
      }
    };
    const onVideoLoaded = () => markFramesReady();
    activeVideoLoadedCb = onVideoLoaded;
    // Do NOT use { once: true }: audio track can fire 'playing' before first video IDR arrives (fixes stuck 'กำลังเชื่อมต่อ...')!
    video.addEventListener('loadeddata', onVideoLoaded);
    video.addEventListener('playing', onVideoLoaded);
    video.addEventListener('resize', onVideoLoaded);

    // Live WebRTC health watchdog: tolerates static windows / brief hotspot hiccups; only resets on true sustained freeze or runaway latency
    let prevDecodedFrames = -1;
    let prevBytesReceived = -1;
    let prevJbDelay = 0;
    let prevJbCount = 0;
    let frozenTicks = 0;
    let highLagTicks = 0;
    clearInterval(webrtcHealthTimer);
    webrtcHealthTimer = setInterval(async () => {
      if (pc !== peer || activeEngine !== 'webrtc') return;
      if (!gotFrames && video.videoWidth > 0 && video.readyState >= 2) {
        markFramesReady();
        return;
      }
      if (!gotFrames) return;
      if (isStandbyActive()) {
        frozenTicks = 0;
        highLagTicks = 0;
        return;
      }
      try {
        const stats = await peer.getStats();
        if (pc !== peer) return;
        let vidReport = null;
        stats.forEach((r) => {
          if (r.type === 'inbound-rtp' && r.kind === 'video') vidReport = r;
        });
        if (!vidReport) return;
        const decoded = Number(vidReport.framesDecoded) || 0;
        const bytes = Number(vidReport.bytesReceived) || 0;
        const bytesAdvancing = prevBytesReceived >= 0 && bytes > prevBytesReceived;
        if (prevDecodedFrames >= 0) {
          if (decoded === prevDecodedFrames) {
            frozenTicks++;
          } else {
            frozenTicks = 0;
          }
        }
        prevDecodedFrames = decoded;
        prevBytesReceived = bytes;

        const jbDelay = Number(vidReport.jitterBufferDelay) || 0;
        const jbCount = Number(vidReport.jitterBufferEmittedCount) || 0;
        let lastJbMs = 0;
        if (prevJbCount > 0 && jbCount > prevJbCount && jbDelay >= prevJbDelay) {
          lastJbMs = ((jbDelay - prevJbDelay) / (jbCount - prevJbCount)) * 1000;
          if (lastJbMs > 1800) highLagTicks++;
          else highLagTicks = 0;
        }
        prevJbDelay = jbDelay;
        prevJbCount = jbCount;

        const freezeLimit = bytesAdvancing ? 5 : 4; // 10s (no packets) or 12.5s (awaiting IDR recovery)
        if (frozenTicks >= freezeLimit || highLagTicks >= 4) {
          const why = highLagTicks >= 4
            ? `ตรวจพบความหน่วงสะสมสูง (${Math.round(lastJbMs)}ms) — รีเฟรช WebRTC อัตโนมัติ`
            : 'ภาพค้างเกิน 10 วิ — เชื่อมต่อ WebRTC ใหม่อัตโนมัติ';
          showToast(why, 2800);
          cleanupStream();
          scheduleReconnect(300, manualForcedEngine);
        }
      } catch {}
    }, 2500);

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
          // Adaptive cushion: 20ms LAN, 40ms Wi-Fi, 60ms Hotspot/Event, 120ms Internet STUN P2P
          const targetMs = useStun
            ? 120
            : latestNetworkType === 'ethernet'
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
        fallbackToTunnelMse(useStun ? 'เครือข่ายบล็อก UDP P2P — สลับเป็น Tunnel MSE (HTTPS 443) อัตโนมัติ' : null);
        return;
      }
      if (recordWebRtcDropAndShouldUseMse(allowFallback)) {
        fallbackToTunnelMse(useStun ? 'P2P ผ่านเน็ตไม่นิ่ง — สลับเป็น Tunnel MSE อัตโนมัติ' : 'Wi-Fi ไม่นิ่ง — สลับเป็นโหมด MSE (TCP) อัตโนมัติเพื่อกันหลุด');
        return;
      }
      setStatus('สัญญาณสะดุด กำลังเชื่อมต่อใหม่...', `WebRTC: ${reasonLabel}`);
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
        // Transient Wi-Fi/Hotspot glitch: wait 10s (aligned with engine's 12s grace) for ICE to self-heal!
        if (!iceGraceTimer) {
          showToast('สัญญาณสะดุดชั่วคราว กำลังกู้คืน...', 2500);
          iceGraceTimer = setTimeout(() => {
            if (pc === peer && (peer.iceConnectionState === 'disconnected' || peer.iceConnectionState === 'failed')) {
              handleWebRtcDrop('disconnected');
            }
          }, 10000);
        }
      } else if (st === 'failed' || st === 'closed') {
        handleWebRtcDrop(st);
      }
    };

    if (allowFallback) {
      fallbackTimer = setTimeout(() => {
        if (pc === peer && (!gotFrames || video.readyState < 2)) {
          fallbackToTunnelMse(useStun ? 'เครือข่ายติด NAT/ไฟร์วอลล์ — สลับเป็น Tunnel MSE อัตโนมัติ' : null);
        }
      }, useStun ? 4200 : 6000);
    }

    try {
      const offer = await peer.createOffer({ offerToReceiveVideo: true, offerToReceiveAudio: true });
      await peer.setLocalDescription(offer);
      await waitIceGather(peer, useStun ? 1600 : 400);

      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const fetchTimer = ctrl ? setTimeout(() => ctrl.abort(), useStun ? 6500 : 5000) : null;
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
      if (res.status === 410) {
        if (currentScreen === screenId) {
          deviceStandby = false;
          returnToMenu();
          showToast('หน้าต่างโปรแกรมถูกปิดแล้ว — กลับสู่หน้าหลัก', 3200);
        }
        return;
      }
      if (res.status === 415 && res.headers.get('X-Codec-Mismatch') === 'h265') {
        showToast('เบราว์เซอร์นี้ไม่รองรับ WebRTC HEVC — กำลังสลับเป็น MSE (หรือเลือก H.264 ในหน้า Admin)', 4500);
        autoPreferMseUntil = Date.now() + 120000;
        throw new Error('Browser does not support WebRTC HEVC');
      }
      if (!res.ok) throw new Error(`Stream ยังไม่พร้อม (HTTP ${res.status})`);

      const loc = res.headers.get('Location');
      const answerSdp = await res.text();
      if (pc !== peer) {
        if (loc && loc.startsWith('/whep/')) sendWhepDelete(loc);
        return;
      }
      if (loc && loc.startsWith('/whep/')) {
        whepSessionUrl = loc;
      }
      await peer.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    } catch (err) {
      if (pc !== peer) return;
      if (allowFallback) {
        fallbackToTunnelMse(null);
        return;
      }
      const friendlyErr = /failed to fetch|networkerror|load failed|aborted/i.test(String(err && err.message || ''))
        ? 'สัญญาณ Wi-Fi สะดุด กำลังเชื่อมต่อใหม่... (ตรวจว่าไม่ได้หลุดจาก Wi-Fi ของเครื่องหลัก)'
        : err.message;
      setStatus(`รอสัญญาณจาก ${getScreenDisplayLabel(screenId)}...`, friendlyErr);
      cleanupStream();
      scheduleReconnect(1800, null);
    }
  }

  // ===== ENGINE 2: WS-fMP4 (MSE Hardware Fallback + Internet Tunnel Engine) =====
  function startMSE(screenId) {
    const extClient = isExternalTunnelClient();
    activeEngine = 'mse';
    hudEngine.textContent = extClient ? 'Tunnel MSE' : 'MSE fMP4';
    setStatus(`กำลังเชื่อมต่อ ${getScreenDisplayLabel(screenId)}...`, extClient ? 'โหมด Tunnel MSE (HTTPS 443 ปรับความนิ่งอัตโนมัติ)' : 'โหมด MSE fMP4');

    // In Auto mode on LAN/Hotspot, periodically re-probe WebRTC after cooldown instead of staying trapped on TCP MSE forever (R3-17)
    clearTimeout(webrtcReprobeTimer);
    webrtcReprobeTimer = null;
    if (preferredMode === 'auto' && !manualForcedEngine && !extClient) {
      const waitMs = Math.max(30000, autoPreferMseUntil - Date.now());
      webrtcReprobeTimer = setTimeout(() => {
        webrtcReprobeTimer = null;
        if (currentScreen === screenId && activeEngine === 'mse' && preferredMode === 'auto' && !manualForcedEngine) {
          autoPreferMseUntil = 0;
          webrtcDropTimes = [];
          connectStream(screenId, 'webrtc');
        }
      }, waitMs);
    }

    const MseCtor = window.MediaSource || window.ManagedMediaSource;
    if (typeof MseCtor === 'undefined') {
      setStatus('Browser นี้ไม่รองรับทั้ง WebRTC และ MSE', 'แนะนำ Chrome / TV Bro / Odin Browser');
      return;
    }

    const supportsHevcMse = Boolean(
      MseCtor.isTypeSupported('video/mp4; codecs="hvc1.1.6.L120.90"') ||
      MseCtor.isTypeSupported('video/mp4; codecs="hev1.1.6.L120.90"')
    );

    const ms = new MseCtor();
    mediaSource = ms;
    mseQueue = [];
    mseQueueBytes = 0;
    mseBytesReceived = 0;
    mseStallCount = 0;
    let mseSnappedLive = false;
    sourceBuffer = null;
    activeMseCodec = null;
    mediaSourceUrl = URL.createObjectURL(ms);
    video.src = mediaSourceUrl;

    const MAX_MSE_QUEUE_BYTES = extClient ? 3 * 1024 * 1024 : 2 * 1024 * 1024;
    const snapCushionSec = extClient ? 0.18 : 0.03;
    const snapToLiveEdge = () => {
      if (mediaSource !== ms || mseSnappedLive || !video.buffered || video.buffered.length === 0) return;
      const start = video.buffered.start(0);
      const end = video.buffered.end(video.buffered.length - 1);
      if (end > start + 0.02) {
        try {
          video.currentTime = Math.max(start, end - snapCushionSec);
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

    const evictOldMseBuffer = () => {
      if (mediaSource !== ms || !sourceBuffer || sourceBuffer.updating || !video.buffered || video.buffered.length === 0) {
        return false;
      }
      try {
        // 1. Clean up discontinuous buffered ranges first (R3-19)
        if (video.buffered.length > 1) {
          const s0 = video.buffered.start(0);
          const e0 = video.buffered.end(0);
          if (e0 > s0 && e0 < video.currentTime - 0.1) {
            sourceBuffer.remove(s0, e0);
            return true;
          }
        }
        // 2. Proactively evict played buffer > 1.2s inside updateend so appendBuffer never starves eviction (R3-19)
        const s = video.buffered.start(0);
        if (video.currentTime - s > 1.2) {
          const cutTo = video.currentTime - 0.5;
          if (cutTo > s) {
            sourceBuffer.remove(s, cutTo);
            return true;
          }
        }
      } catch {}
      return false;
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
      const socket = new WebSocket(`${proto}//${location.host}/ws/mse/${screenId}?hevc=${supportsHevcMse ? '1' : '0'}`);
      socket.binaryType = 'arraybuffer';
      ws = socket;

      if (extClient) {
        clearInterval(mseTelemetryTimer);
        mseTelemetryTimer = setInterval(() => {
          if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
          let bufferedMs = 0;
          if (video.buffered && video.buffered.length > 0) {
            bufferedMs = Math.max(0, Math.round((video.buffered.end(video.buffered.length - 1) - video.currentTime) * 1000));
          }
          const stalls = mseStallCount;
          mseStallCount = 0;
          try {
            socket.send(JSON.stringify({ type: 'telemetry', bufferedMs, stalls }));
          } catch {}
        }, 1500);
      }

      socket.onmessage = (ev) => {
        if (ws !== socket || mediaSource !== ms) return;
        if (typeof ev.data === 'string') {
          try {
            const msg = JSON.parse(ev.data);
            if (msg.type === 'codec' && ms.readyState === 'open') {
              // If server remuxer restarted with a different codec (e.g. audio+video -> video-only or HEVC -> H.264), cleanly recreate MSE!
              if (sourceBuffer && activeMseCodec && msg.codec !== activeMseCodec) {
                reconnectMse('สตรีมเปลี่ยนรูปแบบสัญญาณ กำลังซิงก์ใหม่...');
                return;
              }
              if (!sourceBuffer) {
                const rawCodec = String(msg.codec || '');
                const isHevcStream = /^hvc1\.|^hev1\./i.test(rawCodec);
                const mime = `video/mp4; codecs="${rawCodec}"`;
                let chosen = MseCtor.isTypeSupported(mime) ? mime : null;
                // Fix T-04: NEVER fall back to avc1 (H.264) MIME when server bytes are HEVC (causes instant decode crash loop)!
                if (!chosen && !isHevcStream) {
                  const fallbackMime = rawCodec.includes('mp4a')
                    ? 'video/mp4; codecs="avc1.42e029, mp4a.40.2"'
                    : 'video/mp4; codecs="avc1.42e029"';
                  if (MseCtor.isTypeSupported(fallbackMime)) chosen = fallbackMime;
                }
                if (!chosen) {
                  if (isHevcStream) {
                    reconnectMse('เบราว์เซอร์ไม่รองรับ HEVC MSE — กำลังรอระบบสลับเป็น H.264...');
                  } else {
                    setStatus('Browser ไม่รองรับ Codec สตรีมนี้', rawCodec);
                    try { socket.close(); } catch {}
                  }
                  return;
                }
                activeMseCodec = rawCodec;
                sourceBuffer = ms.addSourceBuffer(chosen);
                sourceBuffer.mode = 'segments';
                sourceBuffer.addEventListener('updateend', () => {
                  snapToLiveEdge();
                  if (evictOldMseBuffer()) return;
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
          mseStallCount++;
          reconnectMse('คิวภาพล้น (เน็ตช้า) กำลังรีซิงก์...');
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
        if (isWindowChannel(screenId)) {
          fetch('/api/status', { cache: 'no-store', headers: { 'X-Tab-Session-Id': TAB_SESSION_ID } })
            .then((r) => r.json())
            .then((data) => {
              if (currentScreen !== screenId) return;
              const stillOpen = data && data.runtimeMode === 'windows' &&
                Array.isArray(data.windowChannels) &&
                data.windowChannels.some((wc) => wc.id === screenId);
              if (!stillOpen) {
                deviceStandby = false;
                returnToMenu();
                showToast('หน้าต่างโปรแกรมถูกปิดแล้ว — กลับสู่หน้าหลัก', 3200);
                return;
              }
              setStatus('สัญญาณขาดหาย กำลังเชื่อมต่อใหม่...', 'กำลังรอสัญญาณจาก Host');
              cleanupStream();
              scheduleReconnect(1800, null);
            })
            .catch(() => {
              if (currentScreen !== screenId) return;
              setStatus('สัญญาณขาดหาย กำลังเชื่อมต่อใหม่...', 'กำลังรอสัญญาณจาก Host');
              cleanupStream();
              scheduleReconnect(1800, null);
            });
          return;
        }
        const msg = extClient && mseBytesReceived === 0
          ? 'อาจถึงจำกัดผู้ชมออนไลน์สูงสุดหรือสัญญาณขาด — กำลังลองใหม่'
          : 'กำลังรอสัญญาณจาก Host';
        setStatus('สัญญาณขาดหาย กำลังเชื่อมต่อใหม่...', msg);
        cleanupStream();
        scheduleReconnect(1800, null);
      };

      socket.onerror = () => { try { socket.close(); } catch {} };
    });

    // MSE connect watchdog: never stay permanently stuck on 'กำลังเชื่อมต่อ...' if remuxer/network stalls!
    clearTimeout(mseConnectTimer);
    mseConnectTimer = setTimeout(() => {
      mseConnectTimer = null;
      if (mediaSource === ms && activeEngine === 'mse' && (video.videoWidth === 0 || video.readyState < 2)) {
        const nextEng = !extClient && preferredMode === 'auto' && !manualForcedEngine ? 'webrtc' : (manualForcedEngine || 'mse');
        setStatus('เชื่อมต่อ MSE ช้าเกินกำหนด กำลังลองใหม่...', nextEng === 'webrtc' ? 'ลองกลับไปเชื่อม WebRTC...' : 'รีเซ็ตท่อ MSE...');
        cleanupStream();
        scheduleReconnect(600, nextEng);
      }
    }, 9500);

    let lastMseBytesAt = Date.now();
    let prevMseBytesWatch = 0;
    driftTimer = setInterval(() => {
      if (mediaSource !== ms) return;
      if (video.videoWidth > 0 && video.readyState >= 2) {
        clearTimeout(mseConnectTimer);
        mseConnectTimer = null;
        hideStatus();
      }
      // Dead half-open WS/TCP watchdog (e.g. phone hotspot silently drops TCP without FIN)
      if (mseBytesReceived > prevMseBytesWatch) {
        prevMseBytesWatch = mseBytesReceived;
        lastMseBytesAt = Date.now();
      } else if (mseBytesReceived > 0 && Date.now() - lastMseBytesAt > 8000) {
        reconnectMse('สัญญาณ MSE หยุดส่งข้อมูลเกิน 8 วิ กำลังเชื่อมต่อใหม่...');
        return;
      }

      if (!video.buffered || video.buffered.length === 0) return;
      const lastIdx = video.buffered.length - 1;
      const latestStart = video.buffered.start(lastIdx);
      const end = video.buffered.end(lastIdx);
      const start = video.buffered.start(0);

      // Discontinuous gap recovery: if a dropped GOP created a gap and video.currentTime stalled at the end of range 0
      // (causing readyState < 3 and infinite freeze / multi-second lag!), jump straight into the latest live range!
      if (video.buffered.length > 1 && video.currentTime < latestStart - 0.02) {
        try {
          video.playbackRate = 1.0;
          video.currentTime = Math.max(latestStart, end - snapCushionSec);
          mseSnappedLive = true;
          ensureAudioPlaying();
        } catch {}
        return;
      }
      if (video.paused && video.readyState >= 2) {
        ensureAudioPlaying();
      }
      if (video.paused || video.readyState < 2) return;
      if (!mseSnappedLive) {
        snapToLiveEdge();
        return;
      }
      const lag = end - video.currentTime;
      if (extClient) {
        // Internet Tunnel MSE (Phase 3): 250-420ms jitter cushion eliminates rebuffer-seek loops over 4G/5G/ISP TCP!
        if (lag > 1.80) {
          mseStallCount++;
          video.playbackRate = 1.0;
          video.currentTime = Math.max(latestStart, end - 0.28);
        } else if (lag > 0.65) {
          video.playbackRate = 1.08;
        } else if (lag > 0.42) {
          video.playbackRate = 1.04;
        } else if (lag <= 0.30 && video.playbackRate !== 1.0) {
          video.playbackRate = 1.0;
        }
      } else {
        // Local LAN/Wi-Fi MSE fallback: ultra-tight 30-70ms live-edge chase
        if (lag > 0.30) {
          video.playbackRate = 1.0;
          video.currentTime = Math.max(latestStart, end - 0.03);
        } else if (lag > 0.14) {
          video.playbackRate = 1.15;
        } else if (lag > 0.07) {
          video.playbackRate = 1.06;
        } else if (lag <= 0.05 && video.playbackRate !== 1.0) {
          video.playbackRate = 1.0;
        }
      }
      if (sourceBuffer && !sourceBuffer.updating && video.currentTime - start > 2.0) {
        try { sourceBuffer.remove(start, video.currentTime - 0.8); } catch {}
      }
    }, extClient ? 150 : 80);
  }

  video.addEventListener('waiting', () => {
    if (currentScreen && activeEngine === 'mse') {
      mseStallCount++;
    }
  });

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
      presenceWs.send(JSON.stringify({
        type: 'state',
        screenId: currentScreen,
        deviceLabel: DEVICE_LABEL,
        deviceStandby,
      }));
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
          if (msg.clearStandby !== false && deviceStandby) {
            deviceStandby = false;
            applyCurrentScreenControls();
            notifyPresenceState();
          }
          showToast(`📡 ได้รับคำสั่ง Cast ${msg.screenId.toUpperCase()} จากเครื่องหลัก`, 2500);
          tryOpenPlayer(msg.screenId);
        } else if (msg.type === 'stop-cast') {
          deviceStandby = false;
          returnToMenu();
          showToast('เครื่องหลักสั่งหยุดการ Cast แล้ว', 2500);
        } else if (msg.type === 'channel-closed' && msg.screenId) {
          const closedId = String(msg.screenId).toLowerCase();
          if (currentScreen === closedId) {
            const closedLabel = msg.title || getScreenDisplayLabel(closedId);
            deviceStandby = false;
            returnToMenu();
            showToast(`ปิดหน้าต่าง ${closedLabel} แล้ว — กลับสู่หน้าหลัก`, 3400);
          } else if (!currentScreen) {
            pollMenuStatus();
          }
        } else if (msg.type === 'device-standby') {
          const prevStandby = deviceStandby;
          deviceStandby = Boolean(msg.standby);
          if (msg.standbyConfig && typeof msg.standbyConfig === 'object') {
            standbyConfig = { ...standbyConfig, ...msg.standbyConfig };
          }
          applyCurrentScreenControls();
          notifyPresenceState();
          if (prevStandby && !deviceStandby && !currentScreen && !livePreviewsEnabled) {
            refreshThumbnails();
          }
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
    const nonExclusive = isNonExclusiveScreen(screenId);
    hudLabel.textContent = nonExclusive
      ? getScreenDisplayLabel(screenId)
      : (isSpecialMode ? `${screenId.toUpperCase()} (ควบคุมพิเศษ)` : screenId.toUpperCase());
    if (!isSpecialMode && !nonExclusive) {
      startHeartbeat(screenId);
    } else {
      stopHeartbeat();
      if (prevScreen && !isNonExclusiveScreen(prevScreen) && prevScreen !== screenId) {
        releaseLockAsync(prevScreen);
      }
    }
    // Only open /ws/input when user explicitly activates Control mode (reduces idle WS overhead, R3-04)
    if (controlEnabled && isControlPermittedFor(screenId)) {
      connectInputWs(screenId);
    } else {
      closeInputWs();
    }

    const extClient = isExternalTunnelClient();
    applyExternalUiRestrictions();
    let mode;
    let useStun = false;
    if (forcedEngine) {
      mode = forcedEngine;
      useStun = extClient && mode === 'webrtc' && tunnelWebRtcStunEnabled;
    } else if (extClient) {
      if (preferredMode === 'mse' || isAutoPreferMseActive() || !tunnelWebRtcStunEnabled) {
        mode = 'mse';
      } else if (preferredMode === 'webrtc') {
        mode = 'webrtc';
        useStun = true;
      } else {
        // Auto mode over Internet Tunnel (Layer 2 -> Layer 1): try Free Public STUN WebRTC P2P first, auto-fallback to smooth Tunnel MSE!
        mode = 'auto';
        useStun = true;
      }
    } else {
      mode = isAutoPreferMseActive() && preferredMode === 'auto' ? 'mse' : preferredMode;
    }

    if (mode === 'mse') startMSE(screenId);
    else if (mode === 'webrtc') startWebRTC(screenId, false, { useStun });
    else startWebRTC(screenId, true, { useStun });

    applyCurrentScreenControls();
    if (showStats) startStatsMonitor();
  }

  async function tryOpenPlayer(screenId, special = false) {
    if (openingPlayer) return false;
    openingPlayer = true;
    try {
      const nextSpecial = Boolean(special);
      const nonExclusive = isNonExclusiveScreen(screenId);
      const prevScreen = currentScreen;
      if (!nextSpecial && !nonExclusive) {
        const res = await acquireLock(screenId);
        if (!res.ok) {
          const holder = res.data && res.data.lock
            ? `${res.data.lock.deviceLabel} (${res.data.lock.clientIp})`
            : 'เครื่องอื่น';
          showToast(`${screenId.toUpperCase()} ถูกใช้งานอยู่โดย ${holder} — กด "ควบคุมพิเศษ" หากต้องการควบคุมโดยไม่แย่งจอ`);
          pollMenuStatus();
          return false;
        }
      } else if (prevScreen && !isNonExclusiveScreen(prevScreen) && !isSpecialMode) {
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
    const freeRunning = extendOnly.find((s) => s.status === 'running' && !isLockedByOther(s));
    const freeAny = extendOnly.find((s) => !isLockedByOther(s));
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
    if (prev && isWindowChannel(prev) && /^\/win_[0-9a-f]+$/i.test(location.pathname)) {
      try { history.replaceState(null, '', '/'); } catch {}
    }
    notifyPresenceState();
    cleanupStream();
    closeInputWs();
    if (prev && !isNonExclusiveScreen(prev) && !isSpecialMode) releaseLockAsync(prev);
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
      autoPreferMseUntil = 0;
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
      if (deviceStandby) {
        if (['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) {
          e.preventDefault();
        }
        return;
      }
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
      if (isStandbyActive()) return;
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
  const directMatch = location.pathname.match(/^\/(tv\d+|mirror|win_[0-9a-f]+)$/i);
  if (directMatch) {
    pollMenuStatus();
    tryOpenPlayer(directMatch[1].toLowerCase(), isSpecialMode).then((ok) => {
      if (!ok) startMenuPolling();
    });
  } else {
    startMenuPolling();
  }
})();
