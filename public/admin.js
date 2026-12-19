'use strict';

(function () {
  const stEngine = document.getElementById('st-engine');
  const stVdd = document.getElementById('st-vdd');
  const stAudio = document.getElementById('st-audio');
  const hwShort = document.getElementById('hw-short');
  const tvUrlMain = document.getElementById('tv-url-main');
  const tvUrlExtra = document.getElementById('tv-url-extra');
  const btnCopyUrl = document.getElementById('btn-copy-url');
  const btnShutdownAll = document.getElementById('btn-shutdown-all');

  const tabScreenCount = document.getElementById('tab-screen-count');
  const tabTvCount = document.getElementById('tab-tv-count');
  const displaySummary = document.getElementById('display-summary');
  const screensGrid = document.getElementById('screens-grid');

  const btnAddTv = document.getElementById('btn-add-tv');
  const btnVddSync = document.getElementById('btn-vdd-sync');
  const btnVddRescue = document.getElementById('btn-vdd-rescue');
  const btnVddClear = document.getElementById('btn-vdd-clear');
  const btnVddAdd = document.getElementById('btn-vdd-add');
  const btnVddSub = document.getElementById('btn-vdd-sub');
  const btnRefreshDisplays = document.getElementById('btn-refresh-displays');

  const browserTvList = document.getElementById('browser-tv-list');
  const lanTvList = document.getElementById('lan-tv-list');
  const btnScanTvs = document.getElementById('btn-scan-tvs');

  const hwProfileBar = document.getElementById('hw-profile-bar');
  const selEncoder = document.getElementById('sel-encoder');
  const selVideoCodec = document.getElementById('sel-video-codec');
  const selProfile = document.getElementById('sel-profile');
  const selNetMode = document.getElementById('sel-net-mode');
  const chkAutoQuality = document.getElementById('chk-auto-quality');
  const chkOnDemand = document.getElementById('chk-on-demand');
  const btnSaveGlobal = document.getElementById('btn-save-global');

  const chkMuteHostSpeaker = document.getElementById('chk-mute-host-speaker');
  const selAudioEnabled = document.getElementById('sel-audio-enabled');
  const selAudioDevice = document.getElementById('sel-audio-device');
  const btnSaveAudio = document.getElementById('btn-save-audio');

  const displayList = document.getElementById('display-list');
  const vddDetailSub = document.getElementById('vdd-detail-sub');
  const selStartupVdd = document.getElementById('sel-startup-vdd');
  const chkAutoSyncVdd = document.getElementById('chk-auto-sync-vdd');
  const chkAutoCleanupVdd = document.getElementById('chk-auto-cleanup-vdd');
  const toastEl = document.getElementById('toast');

  let lastState = null;
  let cachedWindows = [];
  let renderedSignature = '';
  const openDrawers = new Set();
  const draftWindowPicker = new Set(); // screenIds ('mirror', 'tv1'...) where user clicked "เลือกหน้าต่างโปรแกรม" before picking a window
  let toastTimer = null;

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatSourceSummary(cfg, displays = []) {
    if (!cfg) return '';
    if (cfg.sourceType === 'window') {
      if (cfg.windowTitle || cfg.windowProcess) {
        const proc = cfg.windowProcess ? `[${cfg.windowProcess}] ` : '';
        const t = cfg.windowTitle || cfg.windowHwnd || 'หน้าต่างโปรแกรม';
        return `หน้าต่าง: ${proc}${t}`;
      }
      return 'หน้าต่าง: ยังไม่เลือก';
    }
    const d = displays[Number(cfg.displayIndex) || 0] || displays[0];
    return d ? `ทั้งจอ: ${d.label}` : `ทั้งจอ: Display ${cfg.displayIndex || 0}`;
  }

  function buildWindowOptionsHtml(windows, selectedHwnd = '', selectedTitle = '', selectedProcess = '') {
    const normSel = (selectedHwnd || '').toUpperCase();
    const list = Array.isArray(windows) ? windows : [];
    const opts = ['<option value="">— เลือกหน้าต่างโปรแกรมที่เปิดอยู่ —</option>'];
    let matched = false;
    for (const w of list) {
      const hwnd = (w.hwnd || '').toUpperCase();
      if (normSel && hwnd === normSel) matched = true;
      opts.push(`<option value="${escapeHtml(w.hwnd)}">${escapeHtml(w.label || w.title)}</option>`);
    }
    if (!matched && (selectedHwnd || selectedTitle)) {
      const fallbackVal = selectedHwnd || '__missing__';
      const proc = selectedProcess ? `[${selectedProcess}] ` : '';
      opts.push(`<option value="${escapeHtml(fallbackVal)}">(ไม่พบหน้าต่างนี้) ${escapeHtml(proc + (selectedTitle || selectedHwnd))}</option>`);
    }
    return opts.join('');
  }

  let lastWindowsRefreshAt = 0;
  let windowsRefreshInFlight = null;

  async function refreshWindowsList(showToast = false, minIntervalMs = 0) {
    const now = Date.now();
    if (!showToast && minIntervalMs > 0 && now - lastWindowsRefreshAt < minIntervalMs) {
      return cachedWindows;
    }
    if (windowsRefreshInFlight) return windowsRefreshInFlight;

    windowsRefreshInFlight = (async () => {
      try {
        const res = await fetch('/api/windows', { cache: 'no-store' });
        const data = await res.json();
        lastWindowsRefreshAt = Date.now();
        if (data && Array.isArray(data.windows)) {
          cachedWindows = data.windows;
          if (lastState) {
            lastState.windows = cachedWindows;
            if (Array.isArray(data.displays) && data.displays.length) {
              lastState.displays = data.displays;
            }
            updateDuplicateCard(lastState);
            updateCardsLive(lastState.screens || [], lastState.displays || []);
          }
          if (showToast) {
            toast(`พบหน้าต่างโปรแกรมที่เปิดอยู่ ${cachedWindows.length} หน้าต่าง`);
          }
        }
        return cachedWindows;
      } catch {
        if (showToast) toast('โหลดรายการหน้าต่างไม่สำเร็จ', true);
        return cachedWindows;
      } finally {
        windowsRefreshInFlight = null;
      }
    })();

    return windowsRefreshInFlight;
  }

  // Automatically pick up newly opened apps (e.g. Media Player, Chrome, VLC) when returning to Admin tab
  window.addEventListener('focus', () => refreshWindowsList(false, 1500));
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      refreshStatus();
      refreshWindowsList(false, 1500);
    }
  });

  function toast(msg, isErr = false) {
    toastEl.textContent = msg;
    toastEl.className = isErr ? 'toast err' : 'toast';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 3000);
  }

  async function apiPost(url, body = {}) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object') {
          return { ...parsed, ok: res.ok && parsed.ok !== false, status: res.status };
        }
        return { ok: res.ok, status: res.status, data: parsed };
      } catch {
        return { ok: false, status: res.status, error: text || `HTTP ${res.status}` };
      }
    } catch (err) {
      return { ok: false, status: 0, error: (err && err.message) || 'เชื่อมต่อเซิร์ฟเวอร์ไม่สำเร็จ' };
    }
  }

  function ensureResolutionOption(sel, width, height) {
    if (!sel) return;
    const w = Math.round(Number(width));
    const h = Math.round(Number(height));
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 320 || h < 240) return;
    const val = `${w}x${h}`;
    if (!Array.from(sel.options).some((o) => o.value === val)) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = `${w}×${h} (Native)`;
      sel.appendChild(opt);
    }
    sel.value = val;
  }

  function parseResolutionValue(val) {
    const parts = String(val || '').split('x').map(Number);
    const w = parts[0];
    const h = parts[1];
    if (Number.isFinite(w) && w >= 320 && Number.isFinite(h) && h >= 240) {
      return { w: Math.round(w), h: Math.round(h) };
    }
    return null;
  }

  function clampBitrateKbps(val, fallback = 6000) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(500, Math.min(50000, Math.round(n)));
  }

  // ===== Tab Navigation =====
  const tabButtons = Array.from(document.querySelectorAll('.tab'));
  const tabPanels = {
    screens: document.getElementById('tab-screens'),
    cast: document.getElementById('tab-cast'),
    settings: document.getElementById('tab-settings'),
  };

  tabButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      tabButtons.forEach((b) => b.classList.toggle('active', b === btn));
      Object.entries(tabPanels).forEach(([k, el]) => {
        if (el) el.classList.toggle('hidden', k !== target);
      });
      if (target === 'cast') {
        refreshWindowsList(false);
        if (lastState) {
          renderCastLists(lastState.browserTvs, lastState.discoveredTvs, lastState.screens, lastState.runtimeMode);
        }
      }
    });
  });

  // ===== Copy URL =====
  btnCopyUrl.addEventListener('click', async () => {
    const url = tvUrlMain.textContent;
    if (!url || url === 'http://...') return;
    try {
      await navigator.clipboard.writeText(url);
      toast(`คัดลอก ${url} แล้ว`);
    } catch {
      toast(url);
    }
  });

  // ===== Displays List (Settings Tab) =====
  let lastDisplaysSig = '';
  function renderDisplays(displays) {
    const list = Array.isArray(displays) ? displays : [];
    const extCount = list.filter((d) => !d.primary).length;
    displaySummary.textContent = `จอภาพทั้งหมด ${list.length} จอ (จอหลัก 1 · จอเสมือน ${extCount})`;

    if (!displayList) return;
    const sig = list.map((d) => `${d.index}|${d.label}|${d.deviceName}|${d.primary ? 1 : 0}`).join(';;');
    if (sig === lastDisplaysSig) return;
    lastDisplaysSig = sig;
    if (!list.length) {
      displayList.innerHTML = '<div class="empty-state">ไม่พบจอภาพ</div>';
      return;
    }
    displayList.innerHTML = list
      .map(
        (d) => `
      <div class="list-item">
        <div class="list-item-row">
          <span><strong>[${escapeHtml(d.index)}]</strong> ${escapeHtml(d.label)}</span>
          <span class="mono muted">${escapeHtml(d.deviceName)}</span>
        </div>
      </div>`
      )
      .join('');
  }

  // ===== Cast Lists (Cast Tab) =====
  let lastBrowserTvSig = '';
  let lastLanTvSig = '';
  const tvStandbyTouchAt = new Map();
  function renderCastLists(browserTvs, discoveredTvs, screens, runtimeMode = 'extend') {
    const totalTvs = (browserTvs ? browserTvs.length : 0) + (discoveredTvs ? discoveredTvs.length : 0);
    tabTvCount.textContent = String(totalTvs);
    const displays = (lastState && lastState.displays) || [];
    const dupCfg = lastState && lastState.duplicate;
    const screenList = Array.isArray(screens) ? screens : [];

    if (browserTvList) {
      const winChans = (lastState && lastState.windowChannels) || [];
      const resolveTvStandby = (tv) => {
        if (tv.deviceStandby) return true;
        if (!tv.currentScreen) return false;
        if (tv.currentScreen === 'mirror') return Boolean(dupCfg && dupCfg.standby);
        const wc = winChans.find((w) => w.id === tv.currentScreen);
        if (wc) return Boolean(wc.standby);
        const sc = screenList.find((s) => s.id === tv.currentScreen);
        return Boolean(sc && sc.standby);
      };
      const hasRecentTouch = (browserTvs || []).some(
        (tv) => Date.now() - (tvStandbyTouchAt.get(tv.sessionId) || 0) < 900
      );
      const bSig = JSON.stringify([
        runtimeMode,
        screenList.map((s) => [s.id, formatSourceSummary(s, displays), Boolean(s.standby)]),
        runtimeMode === 'windows' ? winChans.map((w) => [w.id, w.windowProcess, w.windowTitle, Boolean(w.standby)]) : [],
        dupCfg ? [formatSourceSummary(dupCfg, displays), Boolean(dupCfg.standby)] : '',
        (browserTvs || []).map((tv) => [tv.sessionId, tv.deviceLabel, tv.ip, tv.currentScreen || '', resolveTvStandby(tv)]),
      ]);
      if (bSig !== lastBrowserTvSig && !hasRecentTouch) {
        lastBrowserTvSig = bSig;
        if (!browserTvs || browserTvs.length === 0) {
          browserTvList.innerHTML = '<div class="empty-state">ยังไม่มีทีวีเปิดหน้าเว็บ (เมื่อทีวีเปิดลิงก์หลักจะปรากฏที่นี่ทันที)</div>';
        } else {
          browserTvList.innerHTML = browserTvs
            .map((tv) => {
              const isStandby = resolveTvStandby(tv);
              const extBtns = runtimeMode === 'windows'
                ? winChans
                    .slice(0, 8)
                    .map((w) => {
                      const lbl = `${(w.windowProcess || 'APP').replace(/\.exe$/i, '').slice(0, 10)}: ${(w.windowTitle || '').slice(0, 14)}`;
                      return `<button class="btn sm push-cast-btn ${tv.currentScreen === w.id ? 'primary' : 'ghost'}" data-sid="${escapeHtml(tv.sessionId)}" data-screen="${escapeHtml(w.id)}" title="${escapeHtml(w.windowTitle || w.id)}">${escapeHtml(lbl)}</button>`;
                    })
                    .join('')
                : runtimeMode === 'duplicate'
                ? ''
                : screenList
                    .map((s) => {
                      const tip = formatSourceSummary(s, displays);
                      return `<button class="btn sm push-cast-btn ${tv.currentScreen === s.id ? 'primary' : 'ghost'}" data-sid="${escapeHtml(tv.sessionId)}" data-screen="${escapeHtml(s.id)}" title="${escapeHtml(tip)}">${escapeHtml(s.id.toUpperCase())}</button>`;
                    })
                    .join('');
              const dupTip = formatSourceSummary(dupCfg, displays);
              const dupBtn = runtimeMode === 'windows'
                ? ''
                : `<button class="btn sm push-cast-btn ${tv.currentScreen === 'mirror' ? 'primary' : 'ghost'}" data-sid="${escapeHtml(tv.sessionId)}" data-screen="mirror" title="${escapeHtml(dupTip)}">Duplicate</button>`;
              const curWin = winChans.find((w) => w.id === tv.currentScreen);
              const curCfg = tv.currentScreen === 'mirror'
                ? dupCfg
                : screenList.find((s) => s.id === tv.currentScreen);
              const curSrcNote = curCfg ? ` · ${formatSourceSummary(curCfg, displays)}` : '';
              const baseLabel = curWin
                ? `กำลังเปิด [${curWin.windowProcess}] ${curWin.windowTitle}`
                : tv.currentScreen === 'mirror'
                ? `กำลังเปิด DUPLICATE${curSrcNote}`
                : tv.currentScreen
                ? `กำลังเปิด ${tv.currentScreen.toUpperCase()}${curSrcNote}`
                : 'สแตนด์บาย';
              const curLabel = isStandby
                ? (tv.currentScreen ? `พักหน้าจออยู่ · ${baseLabel}` : 'กำลังพักหน้าจอ (Logo)')
                : baseLabel;
              return `
              <div class="list-item ${isStandby ? 'is-standby-holding' : ''}">
                <div class="list-item-row">
                  <strong>${escapeHtml(tv.deviceLabel)} <span class="mono muted">${escapeHtml(tv.ip)}</span></strong>
                  <span class="${isStandby ? 'tv-standby-status' : 'muted'}" style="max-width:55%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(curLabel)}">${escapeHtml(curLabel)}</span>
                </div>
                <div class="btn-row">
                  ${runtimeMode === 'windows' ? '' : `<button class="btn sm primary open-cast-picker-btn" data-kind="browser" data-sid="${escapeHtml(tv.sessionId)}" data-label="${escapeHtml(tv.deviceLabel)} (${escapeHtml(tv.ip)})" data-cur="${escapeHtml(tv.currentScreen || '')}">เลือกจอ / หน้าต่างที่จะ Cast</button>`}
                  ${dupBtn}
                  ${extBtns}
                  <label class="standby-toggle-pill ${isStandby ? 'is-standby' : ''}" title="${isStandby ? 'กำลังพักหน้าจอ Logo — กดสลับเพื่อกลับไปแสดงผลปกติ' : 'กดสลับเพื่อพักหน้าจอ TV เครื่องนี้เป็นหน้าจอโลโก้ทันที'}">
                    <span class="standby-toggle-label">
                      ${STANDBY_ICON_SVG}
                      <span class="tv-standby-txt">${isStandby ? 'พักจออยู่' : 'พักหน้าจอ'}</span>
                    </span>
                    <span class="switch switch-standby">
                      <input type="checkbox" class="tv-standby-chk" data-sid="${escapeHtml(tv.sessionId)}" data-label="${escapeHtml(tv.deviceLabel)} (${escapeHtml(tv.ip)})" aria-label="สลับพักหน้าจอ ${escapeHtml(tv.deviceLabel)}" ${isStandby ? 'checked' : ''}>
                      <span></span>
                    </span>
                  </label>
                  <button class="btn sm danger-ghost push-cast-btn" data-sid="${escapeHtml(tv.sessionId)}" data-screen="">หยุด</button>
                </div>
              </div>`;
            })
            .join('');

          browserTvList.querySelectorAll('.open-cast-picker-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
              openCastPickerModal({
                kind: 'browser',
                sessionId: btn.dataset.sid,
                label: btn.dataset.label,
                currentScreen: btn.dataset.cur || '',
              });
            });
          });

          browserTvList.querySelectorAll('.tv-standby-chk').forEach((chk) => {
            chk.addEventListener('change', async () => {
              const sid = chk.dataset.sid;
              const label = chk.dataset.label || 'TV';
              const nextStandby = Boolean(chk.checked);
              const pill = chk.closest('.standby-toggle-pill');
              const txtEl = pill ? pill.querySelector('.tv-standby-txt') : null;
              const itemEl = chk.closest('.list-item');

              tvStandbyTouchAt.set(sid, Date.now());
              if (pill) pill.classList.toggle('is-standby', nextStandby);
              if (txtEl) txtEl.textContent = nextStandby ? 'พักจออยู่' : 'พักหน้าจอ';
              if (itemEl) itemEl.classList.toggle('is-standby-holding', nextStandby);

              const res = await apiPost('/api/tvs/standby', {
                sessionId: sid,
                standby: nextStandby,
              });
              tvStandbyTouchAt.delete(sid);

              if (res.ok) {
                if (res.screens) applyLocalControlSnapshot(res.screens);
                if (lastState && Array.isArray(res.browserTvs)) {
                  lastState.browserTvs = res.browserTvs;
                }
                lastBrowserTvSig = '';
                renderCastLists(
                  (res.browserTvs || (lastState && lastState.browserTvs) || []),
                  (lastState && lastState.discoveredTvs) || [],
                  (lastState && lastState.screens) || [],
                  (lastState && lastState.runtimeMode) || 'extend'
                );
                toast(nextStandby ? `เปิดพักหน้าจอ ${label} (Logo) แล้ว` : `ปิดพักหน้าจอ ${label} แล้ว`);
              } else {
                chk.checked = !nextStandby;
                if (pill) pill.classList.toggle('is-standby', !nextStandby);
                if (txtEl) txtEl.textContent = !nextStandby ? 'พักจออยู่' : 'พักหน้าจอ';
                if (itemEl) itemEl.classList.toggle('is-standby-holding', !nextStandby);
                toast(res.error || 'สลับพักหน้าจอไม่สำเร็จ', true);
                refreshStatus(true);
              }
            });
          });

          browserTvList.querySelectorAll('.push-cast-btn').forEach((btn) => {
            btn.addEventListener('click', async () => {
              const res = await apiPost('/api/tvs/push-cast', {
                sessionId: btn.dataset.sid,
                screenId: btn.dataset.screen || null,
              });
              toast(res.ok ? (btn.dataset.screen ? `สั่งแสดง ${btn.dataset.screen.toUpperCase()} บนทีวีแล้ว` : 'หยุดการ Cast แล้ว') : (res.error || 'สั่งงานไม่สำเร็จ'), !res.ok);
              refreshStatus(true);
            });
          });
        }
      }
    }

    if (lanTvList) {
      const lSig = JSON.stringify([
        runtimeMode,
        screenList.map((s) => s.id),
        (discoveredTvs || []).map((tv) => [tv.ip, tv.name, tv.model, Boolean(tv.canDlnaCast), tv.protocols || []]),
      ]);
      if (lSig !== lastLanTvSig) {
        lastLanTvSig = lSig;
        if (!discoveredTvs || discoveredTvs.length === 0) {
          lanTvList.innerHTML = '<div class="empty-state">กด "สแกนหา TV ในวงแลน" เพื่อค้นหา Android TV / Smart TV</div>';
        } else {
          lanTvList.innerHTML = discoveredTvs
            .map((tv) => {
              const protos = (tv.protocols || []).join(' · ').toUpperCase() || 'LAN';
              const dlnaExtBtns = runtimeMode === 'duplicate'
                ? ''
                : screenList
                    .map((s) => `<button class="btn sm ghost dlna-cast-btn" data-ip="${escapeHtml(tv.ip)}" data-screen="${escapeHtml(s.id)}">Cast ${escapeHtml(s.id.toUpperCase())}</button>`)
                    .join('');
              const ctrl = tv.canDlnaCast
                ? `<div class="btn-row">
                    <button class="btn sm primary open-cast-picker-btn" data-kind="dlna" data-ip="${escapeHtml(tv.ip)}" data-label="${escapeHtml(tv.name)} (${escapeHtml(tv.ip)})" data-cur="mirror">เลือกจอ / หน้าต่างที่จะ Cast</button>
                    <button class="btn sm ghost dlna-cast-btn" data-ip="${escapeHtml(tv.ip)}" data-screen="mirror">Cast Duplicate</button>
                    ${dlnaExtBtns}
                    <button class="btn sm danger-ghost dlna-cast-btn" data-ip="${escapeHtml(tv.ip)}" data-screen="">หยุด</button>
                  </div>`
                : `<div class="muted">${escapeHtml(protos)} — เปิด Browser บนทีวีเข้าลิงก์หลักเพื่อควบคุมผ่าน Offline Push-Cast</div>`;
              return `
              <div class="list-item">
                <div class="list-item-row">
                  <strong>${escapeHtml(tv.name)}</strong>
                  <span class="mono muted">${escapeHtml(tv.ip)} · ${escapeHtml(tv.model)}</span>
                </div>
                ${ctrl}
              </div>`;
            })
            .join('');

          lanTvList.querySelectorAll('.open-cast-picker-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
              openCastPickerModal({
                kind: 'dlna',
                ip: btn.dataset.ip,
                label: btn.dataset.label,
                currentScreen: btn.dataset.cur || 'mirror',
              });
            });
          });

          lanTvList.querySelectorAll('.dlna-cast-btn').forEach((btn) => {
            btn.addEventListener('click', async () => {
              const res = await apiPost('/api/tvs/dlna-cast', {
                ip: btn.dataset.ip,
                screenId: btn.dataset.screen || null,
              });
              toast(res.ok ? `ส่งสัญญาณไปยัง ${btn.dataset.ip} แล้ว` : (res.error || 'ส่งสัญญาณไม่สำเร็จ'), !res.ok);
            });
          });
        }
      }
    }
  }

  const selectedWinByScreen = new Map(); // screenId -> hwnd currently selected/pinned on this card
  const winToggleOverride = new Map();   // `${screenId}:${hwnd}` -> 'return' | 'send' (optimistic state)
  let thumbVersion = 1;

  const WIN_ARROW_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M13 6l6 6-6 6"/></svg>`;
  const WIN_GRID_SVG = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="4" width="18" height="14" rx="2"/><path d="M3 9h18"/><path d="M8 20h8"/></svg>`;

  function getPrimaryDisplayIndex() {
    const displays = (lastState && lastState.displays) || [];
    const primaryDisp = displays.find((d) => d.primary) || displays[0];
    return primaryDisp ? Number(primaryDisp.index) : 0;
  }

  function resolveSelectedWindowForScreen(screenId, displayIndexOverride = null) {
    const screenCfg = lastState && (lastState.screens || []).find((x) => x.id === screenId);
    const targetDispIdx = displayIndexOverride != null
      ? Number(displayIndexOverride)
      : (screenCfg ? Number(screenCfg.displayIndex) : 1);
    const primaryIdx = getPrimaryDisplayIndex();

    const savedHwnd = selectedWinByScreen.get(screenId) || '';
    if (savedHwnd) {
      const match = cachedWindows.find((w) => w.hwnd.toUpperCase() === savedHwnd.toUpperCase());
      if (match) return match;
    }

    // Auto-detect any open window already residing on this Extend TV's virtual display!
    if (targetDispIdx !== primaryIdx) {
      const onThisDisp = cachedWindows.find((w) => !w.minimized && Number(w.displayIndex) === targetDispIdx);
      if (onThisDisp) {
        selectedWinByScreen.set(screenId, onThisDisp.hwnd);
        return onThisDisp;
      }
    }
    return null;
  }

  function getWindowToggleMode(screenId, win, displayIndexOverride = null) {
    if (!win) return 'idle';
    const screenCfg = lastState && (lastState.screens || []).find((x) => x.id === screenId);
    const targetDispIdx = displayIndexOverride != null
      ? Number(displayIndexOverride)
      : (screenCfg ? Number(screenCfg.displayIndex) : 1);
    const primaryIdx = getPrimaryDisplayIndex();
    const key = `${screenId}:${win.hwnd.toUpperCase()}`;

    if (targetDispIdx !== primaryIdx) {
      if (Number(win.displayIndex) === targetDispIdx && !win.minimized) {
        winToggleOverride.delete(key);
        return 'return';
      }
      if (Number(win.displayIndex) !== targetDispIdx || win.minimized) {
        winToggleOverride.delete(key);
        return 'send';
      }
    }
    if (winToggleOverride.has(key)) return winToggleOverride.get(key);
    return 'send';
  }

  function syncWinPreviewCard(screenId, displayIndexOverride = null, forceThumbReload = false) {
    const trigger = document.getElementById(`btn-win-open-${screenId}`);
    const imgEl = document.getElementById(`win-mini-img-${screenId}`);
    const emptyEl = document.getElementById(`win-mini-empty-${screenId}`);
    const titleEl = document.getElementById(`win-mini-title-${screenId}`);
    const subEl = document.getElementById(`win-mini-sub-${screenId}`);
    const btn = document.getElementById(`btn-win-toggle-${screenId}`);
    if (!btn || !trigger) return;

    const win = resolveSelectedWindowForScreen(screenId, displayIndexOverride);
    const labelEl = btn.querySelector('.tr-label');
    const screenCfg = lastState && (lastState.screens || []).find((x) => x.id === screenId);
    const targetDispIdx = displayIndexOverride != null
      ? Number(displayIndexOverride)
      : (screenCfg ? Number(screenCfg.displayIndex) : 1);

    if (!win) {
      trigger.classList.remove('on-screen');
      if (imgEl) {
        imgEl.classList.add('hidden');
        imgEl.removeAttribute('src');
        imgEl.dataset.key = '';
      }
      if (emptyEl) {
        emptyEl.classList.remove('hidden');
        emptyEl.innerHTML = `${WIN_GRID_SVG}<span>พรีวิว</span>`;
      }
      if (titleEl) titleEl.textContent = 'คลิกดูพรีวิวเพื่อเลือกโปรแกรม';
      if (subEl) {
        subEl.textContent = cachedWindows.length > 0
          ? `พบ ${cachedWindows.length} หน้าต่างที่เปิดอยู่ · คลิกเพื่อเลือก`
          : 'คลิกเพื่อเปิดหน้าต่างพรีวิวเลือกโปรแกรม';
      }
      btn.dataset.action = 'send';
      btn.classList.remove('is-send', 'is-return');
      btn.classList.add('is-idle');
      btn.title = 'คลิกเพื่อเปิดหน้าต่างพรีวิวเลือกโปรแกรม';
      if (labelEl) labelEl.textContent = 'ส่งฉาย';
      return;
    }

    const mode = getWindowToggleMode(screenId, win, targetDispIdx);
    const isOnThisScreen = mode === 'return';
    trigger.classList.toggle('on-screen', isOnThisScreen);

    if (titleEl) {
      const proc = win.processName ? `[${win.processName}] ` : '';
      titleEl.textContent = `${proc}${win.title}`;
      titleEl.title = `${proc}${win.title}`;
    }
    if (subEl) {
      if (isOnThisScreen) {
        const fsNote = win.fullscreen ? ' (เต็มจอ)' : '';
        const nextKey = `live:${targetDispIdx}:${fsNote}`;
        if (subEl.dataset.subKey !== nextKey) {
          subEl.dataset.subKey = nextKey;
          subEl.innerHTML = `<i class="win-mini-live-dot"></i><span>กำลังฉายบนจอ ${escapeHtml(targetDispIdx)}${fsNote} · คลิกเปลี่ยนโปรแกรม</span>`;
        }
      } else if (win.minimized) {
        const nextText = `ย่อหน้าต่างอยู่ (จอ ${win.displayIndex}) · กดส่งฉายเพื่อขยายและย้าย`;
        if (subEl.dataset.subKey !== nextText) {
          subEl.dataset.subKey = nextText;
          subEl.textContent = nextText;
        }
      } else {
        const fsNote = win.fullscreen ? ' · เต็มจอ' : '';
        const nextText = `อยู่ที่จอ ${win.displayIndex} (${win.width}×${win.height}${fsNote}) · คลิกเปลี่ยนโปรแกรม`;
        if (subEl.dataset.subKey !== nextText) {
          subEl.dataset.subKey = nextText;
          subEl.textContent = nextText;
        }
      }
    }

    if (imgEl && emptyEl) {
      if (win.minimized) {
        imgEl.classList.add('hidden');
        imgEl.dataset.key = '';
        emptyEl.classList.remove('hidden');
        emptyEl.innerHTML = `${WIN_GRID_SVG}<span>ย่ออยู่</span>`;
      } else if (!document.hidden) {
        const key = `${win.hwnd}@${thumbVersion}`;
        if (forceThumbReload || imgEl.dataset.key !== key) {
          imgEl.dataset.key = key;
          imgEl.onload = () => {
            if (imgEl.naturalWidth > 0) {
              imgEl.classList.remove('hidden');
              emptyEl.classList.add('hidden');
            }
          };
          imgEl.onerror = () => {
            imgEl.classList.add('hidden');
            emptyEl.classList.remove('hidden');
            emptyEl.innerHTML = `${WIN_GRID_SVG}<span>${escapeHtml((win.processName || 'APP').slice(0, 10))}</span>`;
          };
          imgEl.src = `/api/windows/thumb?hwnd=${encodeURIComponent(win.hwnd)}&v=${thumbVersion}${forceThumbReload ? '&fresh=1' : ''}`;
        }
      }
    }

    btn.dataset.action = mode;
    btn.classList.remove('is-idle', 'is-send', 'is-return');
    btn.classList.add(isOnThisScreen ? 'is-return' : 'is-send');
    btn.title = isOnThisScreen
      ? `คลิกเพื่อดึงหน้าต่างนี้กลับจอหลัก`
      : `คลิกเพื่อส่งหน้าต่างนี้ไปฉายบน ${screenId.toUpperCase()}`;
    if (labelEl) labelEl.textContent = isOnThisScreen ? 'ดึงกลับ' : 'ส่งฉาย';
  }

  async function sendWindowToTvScreen(screenId, hwnd) {
    const found = cachedWindows.find((w) => w.hwnd.toUpperCase() === hwnd.toUpperCase());
    selectedWinByScreen.set(screenId, hwnd);
    const res = await apiPost(`/api/screens/${screenId}/send-window`, { hwnd });
    if (res.ok) {
      if (Array.isArray(res.windows)) cachedWindows = res.windows;
      controlTouchAt.set(screenId, Date.now());
      if (res.screens && res.screens[screenId] && res.screens[screenId].standby === false) {
        applyLocalControlSnapshot(res.screens);
      } else {
        const cfg = getScreenConfigById(screenId);
        if (cfg && cfg.standby) {
          cfg.standby = false;
          syncScreenControlUi(screenId, cfg, true);
          if (lastState) updateConferenceSummary(lastState);
        }
        const stRes = await apiPost(`/api/standby/screen/${screenId}`, { standby: false });
        if (stRes.ok && stRes.screens) applyLocalControlSnapshot(stRes.screens);
      }
      thumbVersion++;
      winToggleOverride.set(`${screenId}:${hwnd.toUpperCase()}`, 'return');
      toast(`ส่งฉาย ${found ? (found.processName || found.title) : hwnd} ไปบน ${screenId.toUpperCase()} แล้ว (ปิดพักจอ)`);
      if (lastState) updateCardsLive(lastState.screens || [], lastState.displays || []);
    } else {
      toast(res.error || 'ส่งฉายหน้าต่างไม่สำเร็จ', true);
    }
    syncWinPreviewCard(screenId, null, true);
    if (winModalState.open) renderWinPreviewModalGrid(false);
    return res;
  }

  async function returnWindowFromTvScreen(screenId, hwnd) {
    const found = cachedWindows.find((w) => w.hwnd.toUpperCase() === hwnd.toUpperCase());
    selectedWinByScreen.set(screenId, hwnd);
    const res = await apiPost('/api/windows/return-primary', { hwnd, screenId });
    if (res.ok) {
      if (Array.isArray(res.windows)) cachedWindows = res.windows;
      controlTouchAt.set(screenId, Date.now());
      if (res.screens && res.screens[screenId] && res.screens[screenId].standby === true) {
        applyLocalControlSnapshot(res.screens);
      } else {
        const cfg = getScreenConfigById(screenId);
        if (cfg && !cfg.standby) {
          cfg.standby = true;
          syncScreenControlUi(screenId, cfg, true);
          if (lastState) updateConferenceSummary(lastState);
        }
        const stRes = await apiPost(`/api/standby/screen/${screenId}`, { standby: true });
        if (stRes.ok && stRes.screens) applyLocalControlSnapshot(stRes.screens);
      }
      thumbVersion++;
      winToggleOverride.set(`${screenId}:${hwnd.toUpperCase()}`, 'send');
      toast(`ดึง ${found ? (found.processName || found.title) : hwnd} กลับจอหลักแล้ว (เปิดพักจอ)`);
      if (lastState) updateCardsLive(lastState.screens || [], lastState.displays || []);
    } else {
      toast(res.error || 'ดึงหน้าต่างกลับไม่สำเร็จ', true);
    }
    syncWinPreviewCard(screenId, null, true);
    if (winModalState.open) renderWinPreviewModalGrid(false);
    return res;
  }

  // ===== Visual Window Preview Gallery Modal =====
  const winPreviewModal = document.getElementById('win-preview-modal');
  const winModalTitle = document.getElementById('win-modal-title');
  const winModalSub = document.getElementById('win-modal-sub');
  const winModalSearch = document.getElementById('win-modal-search');
  const winModalCount = document.getElementById('win-modal-count');
  const winModalGrid = document.getElementById('win-modal-grid');
  const btnWinModalClose = document.getElementById('btn-win-modal-close');
  const btnWinModalRefresh = document.getElementById('btn-win-modal-refresh');

  const winModalState = {
    open: false,
    screenId: 'tv1',
  };

  function closeWinPreviewModal() {
    winModalState.open = false;
    if (winPreviewModal) winPreviewModal.classList.add('hidden');
  }

  function renderWinPreviewModalGrid(forceFresh = false) {
    if (!winModalGrid) return;
    const screenId = winModalState.screenId;
    const screenCfg = lastState && (lastState.screens || []).find((x) => x.id === screenId);
    const targetDispIdx = screenCfg ? Number(screenCfg.displayIndex) : 1;
    const displays = (lastState && lastState.displays) || [];
    const targetDisp = displays[targetDispIdx] || displays[0];
    const primaryIdx = getPrimaryDisplayIndex();
    const query = (winModalSearch ? winModalSearch.value : '').trim().toLowerCase();

    if (winModalTitle) winModalTitle.textContent = `พรีวิวหน้าต่างโปรแกรมสำหรับ ${screenId.toUpperCase()}`;
    if (winModalSub) {
      const dispLabel = targetDisp ? `${targetDisp.index}: ${targetDisp.label}` : `จอ ${targetDispIdx}`;
      winModalSub.textContent = `ปลายทาง: ${dispLabel} · คลิกที่ภาพพรีวิวเพื่อส่งฉายทันที หรือกดสลับ ส่งฉาย / ดึงกลับ`;
    }

    const filtered = (cachedWindows || []).filter((w) => {
      if (!query) return true;
      return (
        (w.title || '').toLowerCase().includes(query) ||
        (w.processName || '').toLowerCase().includes(query)
      );
    });

    if (winModalCount) {
      winModalCount.textContent = `ทั้งหมด ${filtered.length} หน้าต่าง`;
    }

    if (!filtered.length) {
      winModalGrid.innerHTML = '<div class="empty-state" style="grid-column:1/-1;">ไม่พบหน้าต่างโปรแกรมที่ตรงกัน — ลองเปิดโปรแกรมที่ต้องการแล้วกด "รีเฟรชพรีวิว"</div>';
      return;
    }

    const pinnedHwnd = (selectedWinByScreen.get(screenId) || '').toUpperCase();
    winModalGrid.innerHTML = filtered
      .map((w) => {
        const mode = getWindowToggleMode(screenId, w, targetDispIdx);
        const onTarget = mode === 'return';
        const isPinned = pinnedHwnd && pinnedHwnd === w.hwnd.toUpperCase();
        const badgeTrClass = onTarget ? 'live' : w.minimized ? 'min' : '';
        const badgeTrText = onTarget
          ? (w.fullscreen ? `กำลังฉายเต็มจอบน ${screenId.toUpperCase()}` : `กำลังฉายบน ${screenId.toUpperCase()}`)
          : w.minimized
          ? 'ย่ออยู่'
          : (Number(w.displayIndex) === primaryIdx ? 'จอหลัก (0)' : `จอ ${w.displayIndex}`);
        const thumbUrl = `/api/windows/thumb?hwnd=${encodeURIComponent(w.hwnd)}&v=${thumbVersion}${forceFresh ? '&fresh=1' : ''}`;
        const thumbBody = w.minimized
          ? `<div class="win-thumb-fallback">${WIN_GRID_SVG}<span>หน้าต่างถูกย่ออยู่<br>คลิกส่งฉายเพื่อขยายและย้ายทันที</span></div>`
          : `<img src="${thumbUrl}" alt="${escapeHtml(w.title)}" loading="lazy" onerror="this.classList.add('hidden');this.nextElementSibling.classList.remove('hidden');">
             <div class="win-thumb-fallback hidden">${WIN_GRID_SVG}<span>${escapeHtml(w.processName || 'Window')}</span></div>`;

        return `
        <div class="win-gallery-card ${onTarget ? 'on-target' : isPinned ? 'selected-pick' : ''}" data-card-hwnd="${escapeHtml(w.hwnd)}">
          <button type="button" class="win-gallery-thumb-btn" data-thumb-hwnd="${escapeHtml(w.hwnd)}" title="${onTarget ? 'กำลังฉายบนจอนี้ (คลิกเพื่อดึงกลับ)' : `คลิกเพื่อส่งไปฉายบน ${screenId.toUpperCase()}`}">
            ${thumbBody}
            ${w.processName ? `<span class="win-badge-tl">${escapeHtml(w.processName)}</span>` : ''}
            <span class="win-badge-tr ${badgeTrClass}">${escapeHtml(badgeTrText)}</span>
          </button>
          <div class="win-gallery-meta">
            <div class="win-gallery-title" title="${escapeHtml(w.title)}">${escapeHtml(w.title)}</div>
            <div class="win-gallery-foot">
              <span class="win-gallery-dim mono">${w.minimized ? 'Minimized' : w.fullscreen ? `Fullscreen · ${w.width}×${w.height}` : `${w.width}×${w.height}`}</span>
              <button type="button" class="btn sm btn-win-transition ${onTarget ? 'is-return' : 'is-send'}" data-toggle-hwnd="${escapeHtml(w.hwnd)}" data-action="${mode}">
                <span class="tr-icon" aria-hidden="true">${WIN_ARROW_SVG}</span>
                <span class="tr-label">${onTarget ? 'ดึงกลับ' : 'ส่งฉาย'}</span>
              </button>
            </div>
          </div>
        </div>`;
      })
      .join('');

    // Click thumbnail -> send immediately (or return if already on target) and close modal on send
    winModalGrid.querySelectorAll('[data-thumb-hwnd]').forEach((el) => {
      el.addEventListener('click', async () => {
        const hwnd = el.dataset.thumbHwnd;
        const win = cachedWindows.find((w) => w.hwnd.toUpperCase() === hwnd.toUpperCase());
        const mode = getWindowToggleMode(screenId, win, targetDispIdx);
        el.disabled = true;
        try {
          if (mode === 'return') {
            await returnWindowFromTvScreen(screenId, hwnd);
          } else {
            const res = await sendWindowToTvScreen(screenId, hwnd);
            if (res && res.ok) closeWinPreviewModal();
          }
        } finally {
          el.disabled = false;
        }
      });
    });

    // Click per-card transition button -> toggle ส่งฉาย / ดึงกลับ live inside the gallery
    winModalGrid.querySelectorAll('[data-toggle-hwnd]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const hwnd = btn.dataset.toggleHwnd;
        btn.classList.add('is-busy');
        btn.disabled = true;
        try {
          if (btn.dataset.action === 'return') {
            await returnWindowFromTvScreen(screenId, hwnd);
          } else {
            await sendWindowToTvScreen(screenId, hwnd);
          }
        } finally {
          btn.disabled = false;
          btn.classList.remove('is-busy');
        }
      });
    });
  }

  let winModalSeq = 0;
  async function openWinPreviewModal(screenId) {
    if (!winPreviewModal) return;
    const mySeq = ++winModalSeq;
    winModalState.open = true;
    winModalState.screenId = screenId;
    if (winModalSearch) winModalSearch.value = '';
    winPreviewModal.classList.remove('hidden');
    if (winModalGrid) {
      winModalGrid.innerHTML = '<div class="empty-state" style="grid-column:1/-1;">กำลังโหลดภาพพรีวิวหน้าต่างโปรแกรม...</div>';
    }
    thumbVersion++;
    await refreshWindowsList(false);
    if (!winModalState.open || winModalSeq !== mySeq) return;
    renderWinPreviewModalGrid(true);
  }

  btnWinModalClose?.addEventListener('click', closeWinPreviewModal);
  btnWinModalRefresh?.addEventListener('click', async () => {
    const mySeq = ++winModalSeq;
    thumbVersion++;
    await refreshWindowsList(true);
    if (!winModalState.open || winModalSeq !== mySeq) return;
    renderWinPreviewModalGrid(true);
  });
  winModalSearch?.addEventListener('input', () => renderWinPreviewModalGrid(false));
  winPreviewModal?.addEventListener('click', (e) => {
    if (e.target === winPreviewModal) closeWinPreviewModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && winModalState.open) closeWinPreviewModal();
  });

  // ===== Per-Screen Live Audio Mixer & Standby Logo Controls =====
  const VOL_ON_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`;
  const VOL_MUTED_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>`;
  const STANDBY_ICON_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="14" rx="2"/><path d="M8 20h8"/><circle cx="12" cy="11" r="2.2"/></svg>`;

  const draggingVolumes = new Set();
  const mixerDebounceTimers = new Map();
  const controlTouchAt = new Map();
  window.addEventListener('pointerup', () => draggingVolumes.clear());
  window.addEventListener('pointercancel', () => draggingVolumes.clear());

  function getScreenConfigById(screenId) {
    if (!lastState) return null;
    if (screenId === 'mirror') return lastState.duplicate || null;
    if (typeof screenId === 'string' && /^win_[0-9a-f]+$/i.test(screenId)) {
      return (lastState.windowChannels || []).find((x) => x.id === screenId) || null;
    }
    return (lastState.screens || []).find((x) => x.id === screenId) || null;
  }

  function screenDisplayName(screenId) {
    if (screenId === 'mirror') return 'DUPLICATE';
    if (typeof screenId === 'string' && /^win_[0-9a-f]+$/i.test(screenId)) {
      const wc = getScreenConfigById(screenId);
      if (wc) {
        const proc = wc.windowProcess ? `[${wc.windowProcess}] ` : '';
        return `${proc}${wc.windowTitle || wc.name || screenId.toUpperCase()}`;
      }
    }
    return screenId.toUpperCase();
  }

  function syncScreenControlUi(screenId, cfg, force = false) {
    if (!cfg) return;
    const muteBtn = document.getElementById(`btn-mute-${screenId}`);
    const volSlider = document.getElementById(`vol-${screenId}`);
    const volPct = document.getElementById(`vol-pct-${screenId}`);
    const standbyChk = document.getElementById(`chk-standby-${screenId}`);
    const standbyWrap = document.getElementById(`standby-wrap-${screenId}`);
    const standbyTxt = document.getElementById(`standby-txt-${screenId}`);
    const cardEl = screenId === 'mirror'
      ? document.getElementById('dup-card')
      : document.querySelector(`.screen-card[data-screen="${screenId}"]`);

    const recentlyTouched = !force && (Date.now() - (controlTouchAt.get(screenId) || 0) < 1100);
    const vol = Number.isFinite(Number(cfg.audioVolume)) ? Math.max(0, Math.min(100, Math.round(Number(cfg.audioVolume)))) : 100;
    const muted = Boolean(cfg.audioMuted);
    const standby = Boolean(cfg.standby);

    if (!recentlyTouched && !draggingVolumes.has(screenId)) {
      if (volSlider && document.activeElement !== volSlider) {
        volSlider.value = String(vol);
      }
      if (volSlider) volSlider.classList.toggle('is-muted', muted || vol === 0);
      if (volPct) {
        volPct.textContent = muted ? 'ปิดเสียง' : `${vol}%`;
        volPct.classList.toggle('is-muted', muted || vol === 0);
      }
      if (muteBtn) {
        muteBtn.innerHTML = (muted || vol === 0) ? VOL_MUTED_SVG : VOL_ON_SVG;
        muteBtn.classList.toggle('is-muted', muted || vol === 0);
        muteBtn.title = muted
          ? `คลิกเพื่อเปิดเสียง ${screenDisplayName(screenId)}`
          : `คลิกเพื่อปิดเสียง ${screenDisplayName(screenId)}`;
      }
    }

    if (!recentlyTouched) {
      if (standbyChk && standbyChk.checked !== standby) {
        standbyChk.checked = standby;
      }
      if (standbyWrap) {
        standbyWrap.classList.toggle('is-standby', standby);
        standbyWrap.title = standby
          ? `กำลังพักจอ Logo บน ${screenDisplayName(screenId)} — กดสลับเพื่อกลับไปฉายภาพจริง`
          : `กดสลับเพื่อพักจอ ${screenDisplayName(screenId)} เป็นหน้าจอโลโก้`;
      }
      if (standbyTxt) {
        standbyTxt.textContent = standby ? 'พักจออยู่' : 'พักจอ';
      }
      if (cardEl) {
        cardEl.classList.toggle('is-standby-holding', standby);
      }
    }
  }

  function applyLocalControlSnapshot(controlMap) {
    if (!controlMap || !lastState) return;
    if (controlMap.mirror && lastState.duplicate) {
      Object.assign(lastState.duplicate, controlMap.mirror);
      syncScreenControlUi('mirror', lastState.duplicate, true);
    }
    (lastState.screens || []).forEach((s) => {
      if (controlMap[s.id]) {
        Object.assign(s, controlMap[s.id]);
        syncScreenControlUi(s.id, s, true);
      }
    });
    (lastState.windowChannels || []).forEach((wc) => {
      if (controlMap[wc.id]) {
        Object.assign(wc, controlMap[wc.id]);
        syncScreenControlUi(wc.id, wc, true);
      }
    });
    updateConferenceSummary(lastState);
  }

  function bindScreenControlHandlers(screenId) {
    const muteBtn = document.getElementById(`btn-mute-${screenId}`);
    const volSlider = document.getElementById(`vol-${screenId}`);
    const volPct = document.getElementById(`vol-pct-${screenId}`);
    const standbyChk = document.getElementById(`chk-standby-${screenId}`);

    if (volSlider && !volSlider.dataset.mixerBound) {
      volSlider.dataset.mixerBound = '1';

      const pushVolume = async (v) => {
        const res = await apiPost(`/api/mixer/${screenId}`, { volume: v });
        if (res.ok && res.screens) {
          applyLocalControlSnapshot(res.screens);
        }
      };

      volSlider.addEventListener('pointerdown', () => draggingVolumes.add(screenId));
      const endDrag = () => draggingVolumes.delete(screenId);
      volSlider.addEventListener('pointerup', endDrag);
      volSlider.addEventListener('pointercancel', endDrag);
      volSlider.addEventListener('blur', endDrag);

      volSlider.addEventListener('input', () => {
        const v = Math.max(0, Math.min(100, Math.round(Number(volSlider.value) || 0)));
        controlTouchAt.set(screenId, Date.now());
        const cfg = getScreenConfigById(screenId);
        if (cfg) {
          cfg.audioVolume = v;
          if (v > 0) cfg.audioMuted = false;
        }
        if (volPct) {
          volPct.textContent = v === 0 ? '0%' : `${v}%`;
          volPct.classList.toggle('is-muted', v === 0);
        }
        volSlider.classList.toggle('is-muted', v === 0);
        if (muteBtn) {
          muteBtn.innerHTML = v === 0 ? VOL_MUTED_SVG : VOL_ON_SVG;
          muteBtn.classList.toggle('is-muted', v === 0);
        }
        clearTimeout(mixerDebounceTimers.get(screenId));
        mixerDebounceTimers.set(screenId, setTimeout(() => pushVolume(v), 75));
      });

      volSlider.addEventListener('change', () => {
        draggingVolumes.delete(screenId);
        const v = Math.max(0, Math.min(100, Math.round(Number(volSlider.value) || 0)));
        controlTouchAt.set(screenId, Date.now());
        clearTimeout(mixerDebounceTimers.get(screenId));
        pushVolume(v);
      });
    }

    if (muteBtn && !muteBtn.dataset.mixerBound) {
      muteBtn.dataset.mixerBound = '1';
      muteBtn.addEventListener('click', async () => {
        const cfg = getScreenConfigById(screenId);
        const nextMuted = !(cfg && cfg.audioMuted);
        controlTouchAt.set(screenId, Date.now());
        if (cfg) {
          cfg.audioMuted = nextMuted;
          syncScreenControlUi(screenId, cfg, true);
        }
        const res = await apiPost(`/api/mixer/${screenId}`, { muted: nextMuted });
        if (res.ok && res.screens) {
          applyLocalControlSnapshot(res.screens);
          toast(nextMuted ? `ปิดเสียง ${screenDisplayName(screenId)} แล้ว` : `เปิดเสียง ${screenDisplayName(screenId)} แล้ว`);
        } else {
          toast(res.error || 'ปรับเสียงไม่สำเร็จ', true);
        }
      });
    }

    if (standbyChk && !standbyChk.dataset.standbyBound) {
      standbyChk.dataset.standbyBound = '1';
      standbyChk.addEventListener('change', async () => {
        const cfg = getScreenConfigById(screenId);
        const prevStandby = Boolean(cfg && cfg.standby);
        const nextStandby = Boolean(standbyChk.checked);
        controlTouchAt.set(screenId, Date.now());
        if (cfg) {
          cfg.standby = nextStandby;
          syncScreenControlUi(screenId, cfg, true);
          if (lastState) updateConferenceSummary(lastState);
        }
        const res = await apiPost(`/api/standby/screen/${screenId}`, { standby: nextStandby });
        if (res.ok && res.screens) {
          applyLocalControlSnapshot(res.screens);
          toast(
            nextStandby
              ? `เปิดพักจอ ${screenDisplayName(screenId)} (Logo) แล้ว`
              : `ปิดพักจอ ${screenDisplayName(screenId)} · กลับมาฉายภาพแล้ว`
          );
        } else {
          if (cfg) {
            cfg.standby = prevStandby;
            syncScreenControlUi(screenId, cfg, true);
            if (lastState) updateConferenceSummary(lastState);
          } else {
            standbyChk.checked = prevStandby;
          }
          toast(res.error || 'สลับหน้าจอพักไม่สำเร็จ', true);
        }
      });
    }
  }

  // ===== TV Screen Cards (Minimal Progressive Disclosure) =====
  function readCardConfig(screenId, enabled, forceManual = false) {
    const resParsed = parseResolutionValue(document.getElementById(`res-${screenId}`).value);
    const body = {
      name: document.getElementById(`name-${screenId}`).value,
      sourceType: 'display',
      displayIndex: Number(document.getElementById(`disp-${screenId}`).value),
      captureMode: document.getElementById(`cap-${screenId}`).value,
      enabled,
    };
    if (forceManual) {
      if (resParsed) {
        body.width = resParsed.w;
        body.height = resParsed.h;
      }
      const fpsVal = Number(document.getElementById(`fps-${screenId}`).value);
      body.fps = Number.isFinite(fpsVal) && fpsVal > 0 ? Math.max(15, Math.min(120, Math.round(fpsVal))) : 60;
      body.bitrateKbps = clampBitrateKbps(document.getElementById(`br-${screenId}`).value, 6000);
      body.manualQuality = true;
    }
    return body;
  }

  function buildScreenCards(screens, displays) {
    tabScreenCount.textContent = String(screens.length);
    const displayOpts = displays.map((d) => `<option value="${d.index}">${d.index}: ${escapeHtml(d.label)}</option>`).join('');

    screensGrid.innerHTML = screens
      .map((s) => {
        const isOpen = openDrawers.has(s.id);
        return `
        <article class="screen-card" data-screen="${s.id}">
          <div class="screen-head">
            <div class="screen-id-group">
              <span class="screen-title">${s.id.toUpperCase()}</span>
              <span class="muted" id="subtitle-${s.id}">${s.name !== s.id.toUpperCase() ? escapeHtml(s.name) : ''}</span>
            </div>
            <span class="state-pill" id="status-${s.id}"><i class="dot"></i><span>...</span></span>
          </div>

          <div class="screen-meta-bar mono" id="metrics-${s.id}">กำลังโหลด...</div>
          <div id="err-${s.id}" class="error-box hidden"></div>

          <div class="field-row">
            <span class="field-label">จอต้นทาง (Windows Display)</span>
            <select class="input" id="disp-${s.id}">${displayOpts}</select>
          </div>

          <div class="field-row">
            <span class="field-label">หน้าต่างโปรแกรมสำหรับจอนี้ (พรีวิว · สลับ ส่งฉาย / ดึงกลับ)</span>
            <div class="win-preview-picker">
              <button type="button" class="win-preview-trigger" id="btn-win-open-${s.id}" title="คลิกเพื่อเปิดหน้าต่างพรีวิวเลือกโปรแกรม">
                <div class="win-mini-thumb">
                  <img class="hidden" id="win-mini-img-${s.id}" alt="">
                  <div class="win-mini-empty" id="win-mini-empty-${s.id}">${WIN_GRID_SVG}<span>พรีวิว</span></div>
                </div>
                <div class="win-mini-info">
                  <div class="win-mini-title" id="win-mini-title-${s.id}">คลิกดูพรีวิวเพื่อเลือกโปรแกรม</div>
                  <div class="win-mini-sub" id="win-mini-sub-${s.id}">คลิกดูภาพพรีวิวหน้าต่างที่เปิดอยู่</div>
                </div>
              </button>
              <div class="win-preview-actions">
                <button type="button" class="btn sm ghost btn-open-gallery" id="btn-win-gallery-${s.id}">เลือกหน้าต่าง (พรีวิว)</button>
                <button type="button" class="btn sm ghost" id="btn-win-refresh-${s.id}" title="รีเฟรชรายการและภาพพรีวิว">รีเฟรช</button>
                <button type="button" class="btn sm btn-win-transition is-idle" id="btn-win-toggle-${s.id}" data-action="send" title="สลับส่งหน้าต่างไปฉายบนจอนี้ หรือดึงกลับจอหลัก">
                  <span class="tr-icon" aria-hidden="true">${WIN_ARROW_SVG}</span>
                  <span class="tr-label">ส่งฉาย</span>
                </button>
              </div>
            </div>
          </div>

          <div class="viewer-row">
            <span id="lock-info-${s.id}">ว่าง</span>
            <button class="btn sm ghost hidden" id="btn-unlock-${s.id}">ปลดล็อก</button>
          </div>

          <div class="viewer-row" id="audio-row-${s.id}" style="font-size:12px;">
            <span class="muted" id="audio-info-${s.id}">เสียงจอนี้: รอสตรีม</span>
          </div>

          <div class="screen-ctrl-strip">
            <div class="mixer-group" title="ปรับระดับเสียงปลายทางของ ${s.id.toUpperCase()} แบบเรียลไทม์">
              <button type="button" class="btn sm btn-mute-toggle" id="btn-mute-${s.id}" aria-label="เปิด/ปิดเสียง ${s.id.toUpperCase()}">${VOL_ON_SVG}</button>
              <input type="range" class="mixer-slider" id="vol-${s.id}" min="0" max="100" step="1" value="${Number.isFinite(Number(s.audioVolume)) ? Number(s.audioVolume) : 100}" aria-label="ระดับเสียง ${s.id.toUpperCase()}">
              <span class="mixer-pct mono" id="vol-pct-${s.id}">${Number.isFinite(Number(s.audioVolume)) ? Number(s.audioVolume) : 100}%</span>
            </div>
            <label class="standby-toggle-pill ${s.standby ? 'is-standby' : ''}" id="standby-wrap-${s.id}" title="สลับเปิด/ปิดหน้าจอพักโลโก้สำหรับ ${s.id.toUpperCase()}">
              <span class="standby-toggle-label">
                ${STANDBY_ICON_SVG}
                <span id="standby-txt-${s.id}">${s.standby ? 'พักจออยู่' : 'พักจอ'}</span>
              </span>
              <span class="switch switch-standby">
                <input type="checkbox" id="chk-standby-${s.id}" aria-label="สลับพักจอ ${s.id.toUpperCase()}" ${s.standby ? 'checked' : ''}>
                <span></span>
              </span>
            </label>
          </div>

          <div class="card-actions">
            <button class="btn sm primary" id="btn-start-${s.id}">เริ่ม</button>
            <button class="btn sm ghost" id="btn-stop-${s.id}">หยุด</button>
            <button class="btn sm ghost" id="btn-browser-${s.id}" title="เปิดหน้าต่างเบราว์เซอร์โปรไฟล์แยกบนจอนี้ เพื่อให้เสียงแยกขาด 100%">เบราว์เซอร์แยก</button>
            <a class="btn sm ghost" href="/${s.id}?special=1" target="_blank">ควบคุมพิเศษ</a>
            <span class="spacer"></span>
            <button class="btn sm ghost" id="btn-adv-${s.id}">${isOpen ? 'ซ่อนตั้งค่า' : 'ตั้งค่า'}</button>
          </div>

          <div class="advanced-drawer ${isOpen ? '' : 'hidden'}" id="adv-${s.id}">
            <div class="form-grid-2">
              <div class="field-row">
                <span class="field-label">ชื่อจอ</span>
                <input class="input" type="text" id="name-${s.id}" value="${escapeHtml(s.name)}">
              </div>
              <div class="field-row">
                <span class="field-label">โหมดจับภาพ</span>
                <select class="input" id="cap-${s.id}">
                  <option value="auto">Auto (DXGI → GDI)</option>
                  <option value="ddagrab">DXGI GPU</option>
                  <option value="gdigrab">GDI Region</option>
                  <option value="test">Test Pattern</option>
                </select>
              </div>
              <div class="field-row">
                <span class="field-label">ความละเอียด</span>
                <select class="input" id="res-${s.id}">
                  <option value="3840x2160">3840×2160 (4K)</option>
                  <option value="2560x1440">2560×1440 (2K)</option>
                  <option value="1920x1080">1920×1080 (FHD)</option>
                  <option value="1600x900">1600×900 (HD+)</option>
                  <option value="1280x720">1280×720 (HD)</option>
                </select>
              </div>
              <div class="field-row">
                <span class="field-label">เฟรมเรต</span>
                <select class="input" id="fps-${s.id}">
                  <option value="60">60 fps</option>
                  <option value="30">30 fps</option>
                </select>
              </div>
            </div>
            <div class="field-row">
              <span class="field-label">Bitrate (kbps)</span>
              <input class="input mono" type="number" id="br-${s.id}" min="500" max="50000" step="500" value="${s.bitrateKbps}">
            </div>
            <div class="card-actions">
              <button class="btn sm primary" id="btn-apply-${s.id}">บันทึกค่าจอนี้</button>
              <button class="btn sm ghost" id="btn-auto-qual-${s.id}">ใช้โหมด Auto</button>
              <span class="spacer"></span>
              ${screens.length > 1 ? `<button class="btn sm danger-ghost" id="btn-del-${s.id}">ลบจอนี้</button>` : ''}
            </div>
          </div>
        </article>`;
      })
      .join('');

    screens.forEach((s) => {
      const dispEl = document.getElementById(`disp-${s.id}`);
      const btnWinOpen = document.getElementById(`btn-win-open-${s.id}`);
      const btnWinGallery = document.getElementById(`btn-win-gallery-${s.id}`);
      const btnWinRefresh = document.getElementById(`btn-win-refresh-${s.id}`);
      const btnWinToggle = document.getElementById(`btn-win-toggle-${s.id}`);

      dispEl.value = String(s.displayIndex);
      document.getElementById(`cap-${s.id}`).value = s.captureMode || 'auto';
      ensureResolutionOption(document.getElementById(`res-${s.id}`), s.width, s.height);
      document.getElementById(`fps-${s.id}`).value = String(s.fps);
      syncWinPreviewCard(s.id, s.displayIndex, false);
      bindScreenControlHandlers(s.id);
      syncScreenControlUi(s.id, s, true);

      btnWinOpen?.addEventListener('click', () => openWinPreviewModal(s.id));
      btnWinGallery?.addEventListener('click', () => openWinPreviewModal(s.id));

      btnWinRefresh?.addEventListener('click', async () => {
        thumbVersion++;
        await refreshWindowsList(true);
        syncWinPreviewCard(s.id, null, true);
      });

      if (btnWinToggle) {
        btnWinToggle.addEventListener('click', async () => {
          const win = resolveSelectedWindowForScreen(s.id);
          if (!win) {
            openWinPreviewModal(s.id);
            return;
          }
          btnWinToggle.classList.add('is-busy');
          btnWinToggle.disabled = true;
          try {
            if (btnWinToggle.dataset.action === 'return') {
              await returnWindowFromTvScreen(s.id, win.hwnd);
            } else {
              await sendWindowToTvScreen(s.id, win.hwnd);
            }
          } finally {
            btnWinToggle.disabled = false;
            btnWinToggle.classList.remove('is-busy');
            syncWinPreviewCard(s.id, null, false);
          }
        });
      }

      dispEl.addEventListener('change', async () => {
        const cur = lastState && lastState.screens.find((x) => x.id === s.id);
        const res = await apiPost(`/api/screens/${s.id}`, {
          sourceType: 'display',
          displayIndex: Number(dispEl.value),
          enabled: cur ? cur.enabled : true,
        });
        toast(res.ok ? `เปลี่ยนจอต้นทางของ ${s.id.toUpperCase()} แล้ว` : (res.error || 'เปลี่ยนจอต้นทางไม่สำเร็จ'), !res.ok);
        refreshStatus(true);
      });

      document.getElementById(`btn-start-${s.id}`).addEventListener('click', async () => {
        const res = await apiPost(`/api/screens/${s.id}`, readCardConfig(s.id, true, false));
        toast(res.ok ? `เปิดสตรีม ${s.id.toUpperCase()} แล้ว` : (res.error || 'เปิดสตรีมไม่สำเร็จ'), !res.ok);
        refreshStatus(true);
      });

      document.getElementById(`btn-stop-${s.id}`).addEventListener('click', async () => {
        const res = await apiPost(`/api/screens/${s.id}/stop`);
        toast(res.ok ? `หยุด ${s.id.toUpperCase()} แล้ว` : (res.error || 'หยุดสตรีมไม่สำเร็จ'), !res.ok);
        refreshStatus(true);
      });

      document.getElementById(`btn-browser-${s.id}`).addEventListener('click', async () => {
        const res = await apiPost(`/api/screens/${s.id}/open-browser`);
        if (res.ok) toast(`เปิด ${res.browser} แยกเสียงบน ${s.id.toUpperCase()} แล้ว`);
        else toast(res.error || 'เปิดเบราว์เซอร์ไม่สำเร็จ', true);
      });

      document.getElementById(`btn-unlock-${s.id}`).addEventListener('click', async () => {
        const res = await apiPost(`/api/locks/${s.id}/force-unlock`);
        toast(res.ok ? `ปลดล็อก ${s.id.toUpperCase()} แล้ว` : (res.error || 'ปลดล็อกไม่สำเร็จ'), !res.ok);
        refreshStatus(true);
      });

      document.getElementById(`btn-adv-${s.id}`).addEventListener('click', () => {
        const drawer = document.getElementById(`adv-${s.id}`);
        const btn = document.getElementById(`btn-adv-${s.id}`);
        const opening = drawer.classList.contains('hidden');
        drawer.classList.toggle('hidden', !opening);
        btn.textContent = opening ? 'ซ่อนตั้งค่า' : 'ตั้งค่า';
        if (opening) openDrawers.add(s.id);
        else openDrawers.delete(s.id);
      });

      document.getElementById(`btn-apply-${s.id}`).addEventListener('click', async () => {
        const res = await apiPost(`/api/screens/${s.id}`, readCardConfig(s.id, true, true));
        toast(res.ok ? `บันทึกค่าละเอียดของ ${s.id.toUpperCase()} แล้ว` : (res.error || 'บันทึกค่าไม่สำเร็จ'), !res.ok);
        refreshStatus(true);
      });

      document.getElementById(`btn-auto-qual-${s.id}`).addEventListener('click', async () => {
        const res = await apiPost(`/api/screens/${s.id}`, { manualQuality: false, enabled: true });
        toast(res.ok ? `${s.id.toUpperCase()} กลับไปใช้โหมด Auto แล้ว` : (res.error || 'เปลี่ยนโหมด Auto ไม่สำเร็จ'), !res.ok);
        refreshStatus(true);
      });

      const delEl = document.getElementById(`btn-del-${s.id}`);
      if (delEl) {
        delEl.addEventListener('click', async () => {
          try {
            const resp = await fetch(`/api/screens/${s.id}`, { method: 'DELETE' });
            let data = {};
            try { data = await resp.json(); } catch {}
            if (!resp.ok || data.ok === false) {
              toast(data.error || `ลบ ${s.id.toUpperCase()} ไม่สำเร็จ`, true);
              return;
            }
          } catch {
            toast(`ลบ ${s.id.toUpperCase()} ไม่สำเร็จ`, true);
            return;
          }
          clearTimeout(mixerDebounceTimers.get(s.id));
          mixerDebounceTimers.delete(s.id);
          draggingVolumes.delete(s.id);
          controlTouchAt.delete(s.id);
          selectedWinByScreen.delete(s.id);
          for (const key of Array.from(winToggleOverride.keys())) {
            if (key.startsWith(`${s.id}:`)) winToggleOverride.delete(key);
          }
          openDrawers.delete(s.id);
          renderedSignature = '';
          toast(`ลบ ${s.id.toUpperCase()} แล้ว`);
          refreshStatus(true);
        });
      }
    });

    renderedSignature = screens.map((s) => s.id).join(',');
  }

  function updateCardsLive(screens, displays) {
    screens.forEach((s) => {
      const dispSel = document.getElementById(`disp-${s.id}`);
      if (dispSel) {
        const optsHtml = displays.map((d) => `<option value="${d.index}">${d.index}: ${escapeHtml(d.label)}</option>`).join('');
        if (dispSel.dataset.sig !== optsHtml) {
          dispSel.innerHTML = optsHtml;
          dispSel.dataset.sig = optsHtml;
        }
        if (document.activeElement !== dispSel) {
          dispSel.value = String(s.displayIndex);
        }
      }

      syncWinPreviewCard(s.id, s.displayIndex, false);
      syncScreenControlUi(s.id, s, false);

      const stEl = document.getElementById(`status-${s.id}`);
      if (stEl) {
        if (s.status === 'running') {
          stEl.className = 'state-pill live';
          stEl.innerHTML = `<i class="dot"></i><span>LIVE ${Math.round(s.liveFps || s.effectiveFps || 60)} fps</span>`;
        } else if (s.status === 'standby') {
          stEl.className = 'state-pill standby';
          stEl.innerHTML = `<i class="dot"></i><span>Standby (0% GPU)</span>`;
        } else if (s.status === 'error') {
          stEl.className = 'state-pill err';
          stEl.innerHTML = `<i class="dot"></i><span>ข้อผิดพลาด</span>`;
        } else {
          stEl.className = 'state-pill';
          stEl.innerHTML = `<i class="dot"></i><span>หยุดอยู่</span>`;
        }
      }

      const mEl = document.getElementById(`metrics-${s.id}`);
      if (mEl) {
        const modeTag = s.usingAutoQuality ? 'Auto' : 'Manual';
        const w = s.effectiveWidth || s.width;
        const h = s.effectiveHeight || s.height;
        const f = s.effectiveFps || s.fps;
        const br = ((s.effectiveBitrateKbps || s.bitrateKbps) / 1000).toFixed(1);
        mEl.innerHTML = `<span>${modeTag} · ${w}×${h}@${f} · ${br}M</span><span>${escapeHtml(s.captureBackend || s.encoder || '-')}</span>`;
      }

      const errEl = document.getElementById(`err-${s.id}`);
      if (errEl) {
        if (s.lastError) {
          errEl.textContent = s.lastError;
          errEl.classList.remove('hidden');
        } else {
          errEl.classList.add('hidden');
        }
      }

      const lockInfo = document.getElementById(`lock-info-${s.id}`);
      const unlockBtn = document.getElementById(`btn-unlock-${s.id}`);
      if (lockInfo && unlockBtn) {
        if (s.lock) {
          lockInfo.innerHTML = `<span class="viewer-locked">ล็อกโดย ${escapeHtml(s.lock.deviceLabel)} (${escapeHtml(s.lock.clientIp)})</span>`;
          unlockBtn.classList.remove('hidden');
        } else {
          lockInfo.textContent = s.viewers > 0 ? `ผู้ชม ${s.viewers} เครื่อง` : 'ว่าง · พร้อมให้ TV เลือก';
          unlockBtn.classList.add('hidden');
        }
      }

      const audioInfo = document.getElementById(`audio-info-${s.id}`);
      if (audioInfo) {
        if (s.status !== 'running') {
          audioInfo.className = 'muted';
          audioInfo.textContent = 'เสียงจอนี้: รอเปิดสตรีม';
        } else if (s.audioSharedWith && s.audioSharedWith.length > 0) {
          audioInfo.className = 'viewer-locked';
          const others = s.audioSharedWith.map((x) => x.toUpperCase()).join(', ');
          const exes = (s.audioSharedExes || []).join(', ');
          audioInfo.textContent = `เสียงปนกับ ${others} (${exes} ใช้โปรเซสเดียวกัน) — กด "เบราว์เซอร์แยก" เพื่อแยกเสียง`;
        } else if (s.audioApps && s.audioApps.length > 0) {
          const names = Array.from(new Set(s.audioApps.map((a) => a.exe))).join(', ');
          const active = (s.audioPeak || 0) > 60;
          audioInfo.className = active ? '' : 'muted';
          audioInfo.textContent = `เสียงจอนี้: ${names}${active ? ' · กำลังส่งเสียง' : ' · เงียบ'}`;
        } else {
          audioInfo.className = 'muted';
          audioInfo.textContent = 'เสียงจอนี้: ยังไม่มีหน้าต่างโปรแกรมบนจอนี้';
        }
      }
    });
  }

  // ===== Poll Status =====
  let statusPollSeq = 0;
  let statusPollInFlight = false;
  let lastAudioDevSig = '';
  let lastEncoderSig = '';

  async function refreshStatus(force = false) {
    if (statusPollInFlight && !force) return;
    const mySeq = ++statusPollSeq;
    statusPollInFlight = true;
    try {
      const res = await fetch('/api/status', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (mySeq !== statusPollSeq) return;
      lastState = data;
      if (Array.isArray(data.windows)) {
        cachedWindows = data.windows;
      }

      stEngine.className = `status-item ${data.mediamtx.status === 'running' ? 'ok' : 'err'}`;
      if (data.vdd) {
        const vStatus = data.vdd.deviceStatus || '';
        const cls = vStatus === 'Started' ? 'ok' : vStatus === 'Problem' ? 'err' : data.vdd.deviceFound ? 'warn' : '';
        stVdd.className = `status-item ${cls}`;
        if (vddDetailSub) {
          if (!data.vdd.deviceFound) {
            vddDetailSub.textContent = 'ยังไม่ได้ติดตั้งไดรเวอร์ MttVDD';
          } else if (vStatus === 'Started') {
            vddDetailSub.textContent = `ทำงานปกติ (${data.vdd.configuredCount} จอเสมือน)`;
          } else if (vStatus === 'Disabled') {
            vddDetailSub.textContent = 'ปิดจอเสมือนอยู่ (0 จอ — กด "สร้างจอเสมือน" เพื่อเปิด)';
          } else {
            vddDetailSub.textContent = `สถานะ ${vStatus} ${data.vdd.problem || ''} (กด "สร้างจอเสมือน" เพื่อรีเซ็ตอัตโนมัติ)`;
          }
        }
        if (selStartupVdd && document.activeElement !== selStartupVdd) {
          selStartupVdd.value = String(data.vdd.startupVirtualCount || 0);
        }
        if (chkAutoSyncVdd && document.activeElement !== chkAutoSyncVdd) chkAutoSyncVdd.checked = data.vdd.autoSyncVdd !== false;
        if (chkAutoCleanupVdd && document.activeElement !== chkAutoCleanupVdd) chkAutoCleanupVdd.checked = data.vdd.autoCleanupVddOnExit !== false;
      }
      if (data.audio) {
        stAudio.className = `status-item ${data.audio.status === 'running' ? 'ok' : data.audio.enabled ? 'warn' : ''}`;
        if (chkMuteHostSpeaker && document.activeElement !== chkMuteHostSpeaker) {
          chkMuteHostSpeaker.checked = Boolean(data.audio.muteHostSpeaker);
        }
        if (document.activeElement !== selAudioEnabled) selAudioEnabled.value = data.audio.enabled ? 'true' : 'false';
        if (data.audio.devices) {
          const opts = [{ id: 'default', name: 'อุปกรณ์เสียงหลัก (Default)' }, ...data.audio.devices];
          const devSig = JSON.stringify(opts.map((d) => [d.id, d.name, Boolean(d.isDefault)]));
          if (devSig !== lastAudioDevSig && document.activeElement !== selAudioDevice) {
            lastAudioDevSig = devSig;
            selAudioDevice.innerHTML = opts
              .map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.name)}${d.isDefault ? ' (หลัก)' : ''}</option>`)
              .join('');
          }
        }
        if (document.activeElement !== selAudioDevice) selAudioDevice.value = data.audio.device || 'default';
      }

      if (data.hardware) {
        hwShort.textContent = `${data.hardware.primaryGpu} · ${(data.detectedNetworkType || 'wifi').toUpperCase()}`;
        hwProfileBar.textContent = `${data.hardware.primaryGpu} · ${data.hardware.tierLabel} · สูงสุด ${data.hardware.maxRes}`;
      }

      tvUrlMain.textContent = data.network.tvUrl;
      updateLanQr(data.network.tvUrl, data.network.mdnsShortUrl || data.network.mdnsUrl);
      const realAddrs = (data.network.addresses || []).filter((a) => !a.isVirtual);
      const mdnsHint = data.mdns && data.mdns.active ? ` · mDNS: ${data.network.mdnsShortUrl || data.network.mdnsUrl}` : '';
      tvUrlExtra.textContent = (realAddrs.length > 1
        ? realAddrs.map((a) => `${a.interface}: ${a.address}`).join('  ·  ')
        : `Offline LAN · ${(data.detectedNetworkType || 'wifi').toUpperCase()}`) + mdnsHint;

      if (data.encoder) {
        const opts = [{ id: 'auto', label: `Auto (${data.encoder.active})` }, ...(data.encoder.available || [])];
        const encSig = JSON.stringify(opts.map((o) => [o.id, o.label]));
        if (encSig !== lastEncoderSig && document.activeElement !== selEncoder) {
          lastEncoderSig = encSig;
          selEncoder.innerHTML = opts.map((o) => `<option value="${escapeHtml(o.id)}">${escapeHtml(o.label)}</option>`).join('');
        }
      }
      if (document.activeElement !== selEncoder) selEncoder.value = data.encoder.configured || 'auto';
      if (selVideoCodec && document.activeElement !== selVideoCodec) selVideoCodec.value = data.videoCodec || 'h264';
      if (document.activeElement !== selProfile) selProfile.value = data.h264Profile || 'high';
      if (document.activeElement !== selNetMode) selNetMode.value = data.networkMode || 'auto';
      if (document.activeElement !== chkAutoQuality) chkAutoQuality.checked = data.autoQuality !== false;
      if (document.activeElement !== chkOnDemand) chkOnDemand.checked = data.onDemandEncoding !== false;
      const btnEventMode = document.getElementById('btn-event-mode');
      if (btnEventMode) {
        const isEv = data.networkMode === 'event';
        btnEventMode.className = `btn sm ${isEv ? 'primary' : 'ghost'}`;
        btnEventMode.textContent = isEv ? 'โหมดอีเวนต์: เปิดอยู่ (1080p60 ประหยัดเน็ต)' : 'โหมดอีเวนต์ (1080p60 ประหยัดเน็ต)';
      }

      renderDisplays(data.displays);
      renderCastLists(data.browserTvs, data.discoveredTvs, data.screens, data.runtimeMode);
      updateDuplicateCard(data);
      updateWindowChannelsSection(data);
      updateConferenceSummary(data);
      updateStandbyConfigUi(data.standby);
      updateTunnelUi(data.tunnel);
      updateHotspotUi(data.hotspot);

      const sig = data.screens.map((s) => s.id).join(',');
      if (sig !== renderedSignature) {
        buildScreenCards(data.screens, data.displays);
      }
      updateCardsLive(data.screens, data.displays);
    } catch {
      if (mySeq === statusPollSeq) stEngine.className = 'status-item err';
    } finally {
      if (mySeq === statusPollSeq) statusPollInFlight = false;
    }
  }

  // ===== Duplicate Broadcast Card, Windows Mode Section & Runtime Mode Controls =====
  const btnModeExtend = document.getElementById('btn-mode-extend');
  const btnModeDup = document.getElementById('btn-mode-dup');
  const btnModeWindows = document.getElementById('btn-mode-windows');
  const dupCardEl = document.getElementById('dup-card');
  const windowsSection = document.getElementById('windows-section');
  const windowChannelsGrid = document.getElementById('window-channels-grid');
  const btnWinModeRefresh = document.getElementById('btn-winmode-refresh');
  const btnWinModeBrowser = document.getElementById('btn-winmode-browser');
  const extendSection = document.getElementById('extend-section');
  let renderedWinChannelsSig = '';
  let winModeThumbTick = 0;
  const dupStatus = document.getElementById('dup-status');
  const dupMetrics = document.getElementById('dup-metrics');
  const dupErr = document.getElementById('dup-err');
  const dupDisp = document.getElementById('dup-disp');
  const dupDispWrap = document.getElementById('dup-disp-wrap');
  const dupWin = document.getElementById('dup-win');
  const dupWinWrap = document.getElementById('dup-win-wrap');
  const btnDupSrcDisplay = document.getElementById('btn-dup-src-display');
  const btnDupSrcWindow = document.getElementById('btn-dup-src-window');
  const btnDupWinRefresh = document.getElementById('btn-dup-win-refresh');
  const btnDupWinReturn = document.getElementById('btn-dup-win-return');
  const dupCap = document.getElementById('dup-cap');
  const dupAudio = document.getElementById('dup-audio');
  const dupViewers = document.getElementById('dup-viewers');
  const dupAllowCtrl = document.getElementById('dup-allow-ctrl');
  const dupRes = document.getElementById('dup-res');
  const dupFps = document.getElementById('dup-fps');
  const dupBr = document.getElementById('dup-br');
  const dupAdv = document.getElementById('dup-adv');
  const btnDupAdv = document.getElementById('btn-dup-adv');

  function updateDuplicateCard(data) {
    const mode = data.runtimeMode || 'extend';
    if (btnModeExtend) btnModeExtend.className = `btn sm ${mode === 'extend' ? 'primary' : 'ghost'}`;
    if (btnModeDup) btnModeDup.className = `btn sm ${mode === 'duplicate' ? 'primary' : 'ghost'}`;
    if (btnModeWindows) btnModeWindows.className = `btn sm ${mode === 'windows' ? 'primary' : 'ghost'}`;
    if (dupCardEl) dupCardEl.classList.toggle('hidden', mode === 'windows');
    if (windowsSection) windowsSection.classList.toggle('hidden', mode !== 'windows');
    if (extendSection) extendSection.classList.toggle('hidden', mode !== 'extend');
    if (tabScreenCount) {
      tabScreenCount.textContent = mode === 'windows'
        ? String((data.windowChannels || []).length)
        : mode === 'duplicate'
        ? 'DUP'
        : String((data.screens || []).length);
    }

    const dup = data.duplicate;
    const displays = data.displays || [];
    if (!dup) return;

    const isWin = dup.sourceType === 'window' || draftWindowPicker.has('mirror');
    if (btnDupSrcDisplay) btnDupSrcDisplay.classList.toggle('active', !isWin);
    if (btnDupSrcWindow) btnDupSrcWindow.classList.toggle('active', isWin);
    if (dupDispWrap) dupDispWrap.classList.toggle('hidden', isWin);
    if (dupWinWrap) dupWinWrap.classList.toggle('hidden', !isWin);

    if (dupDisp) {
      const optsHtml = displays.map((d) => `<option value="${d.index}">${d.index}: ${escapeHtml(d.label)}</option>`).join('');
      if (dupDisp.dataset.sig !== optsHtml) {
        dupDisp.innerHTML = optsHtml;
        dupDisp.dataset.sig = optsHtml;
      }
      if (document.activeElement !== dupDisp) dupDisp.value = String(dup.displayIndex || 0);
    }
    if (dupWin) {
      const wHtml = buildWindowOptionsHtml(cachedWindows, dup.windowHwnd, dup.windowTitle, dup.windowProcess);
      if (dupWin.dataset.sig !== wHtml && document.activeElement !== dupWin) {
        dupWin.innerHTML = wHtml;
        dupWin.dataset.sig = wHtml;
      }
      if (document.activeElement !== dupWin) dupWin.value = dup.windowHwnd || '';
    }
    if (dupCap && document.activeElement !== dupCap) dupCap.value = dup.captureMode || 'auto';
    if (dupAudio && document.activeElement !== dupAudio) dupAudio.value = dup.audioMode || 'display';
    if (dupAllowCtrl && document.activeElement !== dupAllowCtrl) dupAllowCtrl.checked = Boolean(dup.allowControl);
    if (dupRes && document.activeElement !== dupRes) ensureResolutionOption(dupRes, dup.width || 1920, dup.height || 1080);
    if (dupFps && document.activeElement !== dupFps) dupFps.value = String(dup.fps || 60);
    if (dupBr && document.activeElement !== dupBr) dupBr.value = String(dup.bitrateKbps || 6000);

    if (dupStatus) {
      if (dup.status === 'running') {
        dupStatus.className = 'state-pill live';
        dupStatus.innerHTML = `<i class="dot"></i><span>LIVE ${Math.round(dup.liveFps || dup.effectiveFps || 60)} fps</span>`;
      } else if (dup.status === 'standby') {
        dupStatus.className = 'state-pill standby';
        dupStatus.innerHTML = `<i class="dot"></i><span>Standby (0% GPU)</span>`;
      } else if (dup.status === 'error') {
        dupStatus.className = 'state-pill err';
        dupStatus.innerHTML = `<i class="dot"></i><span>ข้อผิดพลาด</span>`;
      } else {
        dupStatus.className = 'state-pill';
        dupStatus.innerHTML = `<i class="dot"></i><span>หยุดอยู่</span>`;
      }
    }

    if (dupMetrics) {
      const modeTag = dup.usingAutoQuality ? 'Auto' : 'Manual';
      const w = dup.effectiveWidth || dup.width;
      const h = dup.effectiveHeight || dup.height;
      const f = dup.effectiveFps || dup.fps;
      const br = ((dup.effectiveBitrateKbps || dup.bitrateKbps) / 1000).toFixed(1);
      const srcTag = dup.sourceType === 'window'
        ? `หน้าต่าง: ${dup.windowProcess ? `[${dup.windowProcess}] ` : ''}${dup.windowTitle || 'ยังไม่เลือก'}`
        : 'แชร์จอทั้งหมด';
      dupMetrics.innerHTML = `<span>${escapeHtml(srcTag)} · ${modeTag} · ${w}×${h}@${f} · ${br}M</span><span>${escapeHtml(dup.captureBackend || dup.encoder || '-')}</span>`;
    }

    if (dupErr) {
      if (dup.lastError) {
        dupErr.textContent = dup.lastError;
        dupErr.classList.remove('hidden');
      } else {
        dupErr.classList.add('hidden');
      }
    }

    if (dupViewers) {
      const cnt = dup.connectedDevices || dup.viewers || 0;
      const mirrorUrl = (data.network && data.network.mirrorUrl) || '/mirror';
      dupViewers.innerHTML = cnt > 0
        ? `<span class="viewer-locked">กำลังแชร์ให้ ${cnt} เครื่องพร้อมกัน</span> · <span class="mono">${escapeHtml(mirrorUrl)}</span>`
        : `พร้อมแชร์ไม่จำกัดเครื่อง · <span class="mono">${escapeHtml(mirrorUrl)}</span>`;
    }

    syncScreenControlUi('mirror', dup, false);
  }

  // Bind DUPLICATE live audio mixer & standby logo button
  bindScreenControlHandlers('mirror');
  syncScreenControlUi('mirror', { audioVolume: 100, audioMuted: false, standby: false }, true);

  // ===== Presentation Quick Bar & Standby Logo Config Drawer =====
  const confSummary = document.getElementById('conf-summary');
  const standbyAllWrap = document.getElementById('standby-all-wrap');
  const standbyAllTxt = document.getElementById('standby-all-txt');
  const chkStandbyAll = document.getElementById('chk-standby-all');
  const btnStandbyAllOff = document.getElementById('btn-standby-all-off');
  const btnMixerMuteAll = document.getElementById('btn-mixer-mute-all');
  const btnMixerUnmuteAll = document.getElementById('btn-mixer-unmute-all');
  const btnStandbyConfigToggle = document.getElementById('btn-standby-config-toggle');
  const btnStandbyConfigClose = document.getElementById('btn-standby-config-close');
  const standbyConfigCard = document.getElementById('standby-config-card');
  const standbyPreviewStage = document.getElementById('standby-preview-stage');
  const standbyPreviewLogo = document.getElementById('standby-preview-logo');
  const standbyPreviewTitle = document.getElementById('standby-preview-title');
  const standbyPreviewSubtitle = document.getElementById('standby-preview-subtitle');
  const standbyPreviewClock = document.getElementById('standby-preview-clock');
  const inpStandbyTitle = document.getElementById('inp-standby-title');
  const inpStandbySubtitle = document.getElementById('inp-standby-subtitle');
  const selStandbyTheme = document.getElementById('sel-standby-theme');
  const chkStandbyClock = document.getElementById('chk-standby-clock');
  const inpStandbyLogoFile = document.getElementById('inp-standby-logo-file');
  const btnStandbyUploadLogo = document.getElementById('btn-standby-upload-logo');
  const btnStandbyResetLogo = document.getElementById('btn-standby-reset-logo');
  const btnStandbySave = document.getElementById('btn-standby-save');

  let standbyFormDirty = false;
  let lastStandbyLogoKey = '';
  let standbyAllTouchAt = 0;

  function updateWindowChannelsSection(data) {
    if (!windowChannelsGrid || !data) return;
    const mode = data.runtimeMode || 'extend';
    if (mode !== 'windows') return;

    const list = Array.isArray(data.windowChannels) ? data.windowChannels : [];
    const sig = list.map((w) => w.id).join(',');
    if (sig !== renderedWinChannelsSig) {
      renderedWinChannelsSig = sig;
      if (list.length === 0) {
        windowChannelsGrid.innerHTML =
          '<div class="card empty-state" style="grid-column:1/-1;">ยังไม่พบหน้าต่างโปรแกรมที่เปิดอยู่ — เปิดโปรแกรมใดๆ บนเครื่องหลัก (เช่น Chrome, PowerPoint, VLC, PDF) แล้วจะปรากฏทั้งที่นี่และบนหน้าเว็บ TV อัตโนมัติ</div>';
        return;
      }
      windowChannelsGrid.innerHTML = list
        .map((wc) => {
          const procTag = String(wc.windowProcess || 'APP').replace(/\.exe$/i, '').toUpperCase();
          return `
          <article class="screen-card" data-screen="${escapeHtml(wc.id)}">
            <div class="screen-head">
              <div class="screen-id-group" style="min-width:0;overflow:hidden;">
                <span class="screen-title" style="white-space:nowrap;">${escapeHtml(procTag)}</span>
                <span class="muted" id="wtitle-${escapeHtml(wc.id)}" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(wc.windowTitle || wc.name)}">${escapeHtml(wc.windowTitle || wc.name)}</span>
              </div>
              <span class="state-pill" id="wstatus-${escapeHtml(wc.id)}"><i class="dot"></i><span>...</span></span>
            </div>

            <div class="screen-meta-bar mono" id="wmetrics-${escapeHtml(wc.id)}" style="margin-top:8px;">กำลังโหลด...</div>
            <div id="werr-${escapeHtml(wc.id)}" class="error-box hidden" style="margin-top:8px;"></div>

            <div class="win-mini-preview-row" style="margin-top:10px;display:flex;gap:10px;align-items:center;">
              <div style="width:124px;height:70px;border-radius:7px;overflow:hidden;background:#070709;border:1px solid var(--border);flex-shrink:0;display:flex;align-items:center;justify-content:center;position:relative;">
                <img id="wthumb-${escapeHtml(wc.id)}" alt="" style="width:100%;height:100%;object-fit:contain;display:none;">
                <span id="wthumb-ph-${escapeHtml(wc.id)}" class="muted mono" style="font-size:11px;">${escapeHtml(procTag)}</span>
              </div>
              <div style="min-width:0;flex:1;display:flex;flex-direction:column;gap:4px;">
                <div id="wviewers-${escapeHtml(wc.id)}" style="font-size:12.5px;">พร้อมแสดงบนหน้าเว็บ TV</div>
                <div id="waudio-${escapeHtml(wc.id)}" class="muted" style="font-size:11.5px;">เสียงหน้าต่างนี้: แยกตามหน้าต่างอัตโนมัติ (--hwnd)</div>
              </div>
            </div>

            <div class="screen-ctrl-strip" style="margin-top:10px;">
              <div class="mixer-group" title="ปรับระดับเสียงของหน้าต่างนี้แบบเรียลไทม์">
                <button type="button" class="btn sm btn-mute-toggle" id="btn-mute-${escapeHtml(wc.id)}" aria-label="เปิด/ปิดเสียง">🔊</button>
                <input type="range" class="mixer-slider" id="vol-${escapeHtml(wc.id)}" min="0" max="100" step="1" value="100">
                <span class="mixer-pct mono" id="vol-pct-${escapeHtml(wc.id)}">100%</span>
              </div>
              <label class="standby-toggle-pill" id="standby-wrap-${escapeHtml(wc.id)}" title="สลับพักหน้าจอโลโก้สำหรับหน้าต่างนี้">
                <span class="standby-toggle-label">
                  ${STANDBY_ICON_SVG}
                  <span id="standby-txt-${escapeHtml(wc.id)}">พักจอ</span>
                </span>
                <span class="switch switch-standby">
                  <input type="checkbox" id="chk-standby-${escapeHtml(wc.id)}">
                  <span></span>
                </span>
              </label>
            </div>

            <div class="card-actions" style="margin-top:10px;">
              <button type="button" class="btn sm primary hidden w-restore-btn" id="wrestore-${escapeHtml(wc.id)}" data-hwnd="${escapeHtml(wc.hwnd)}">กู้คืนหน้าต่าง</button>
              <button type="button" class="btn sm ghost w-copy-btn" data-id="${escapeHtml(wc.id)}">คัดลอกลิงก์</button>
              <a class="btn sm ghost" href="/${escapeHtml(wc.id)}" target="_blank">เปิดดู</a>
            </div>
          </article>`;
        })
        .join('');

      list.forEach((wc) => {
        bindScreenControlHandlers(wc.id);
        syncScreenControlUi(wc.id, wc, true);
      });

      windowChannelsGrid.querySelectorAll('.w-restore-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const res = await apiPost('/api/windows/restore', { hwnd: btn.dataset.hwnd });
          toast(res.ok ? 'กู้คืนหน้าต่างขึ้นมาแล้ว' : (res.error || 'กู้คืนหน้าต่างไม่สำเร็จ'), !res.ok);
          refreshStatus(true);
        });
      });

      windowChannelsGrid.querySelectorAll('.w-copy-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const base = (lastState && lastState.network && lastState.network.tvUrl) || location.origin;
          const url = `${base}/${btn.dataset.id}`;
          if (navigator.clipboard) navigator.clipboard.writeText(url).catch(() => {});
          toast(`คัดลอกลิงก์ ${url} แล้ว`);
        });
      });
    }

    winModeThumbTick++;
    const refreshThumbNow = winModeThumbTick % 2 === 1;
    const ts = Date.now();
    list.forEach((wc) => {
      const titleEl = document.getElementById(`wtitle-${wc.id}`);
      if (titleEl) {
        titleEl.textContent = wc.windowTitle || wc.name;
        titleEl.title = wc.windowTitle || wc.name;
      }

      const stEl = document.getElementById(`wstatus-${wc.id}`);
      if (stEl) {
        if (wc.minimized) {
          stEl.className = 'state-pill warn';
          stEl.innerHTML = `<i class="dot"></i><span>ถูกย่อ (Minimize)</span>`;
        } else if (wc.status === 'running') {
          stEl.className = 'state-pill live';
          stEl.innerHTML = `<i class="dot"></i><span>LIVE ${Math.round(wc.liveFps || wc.effectiveFps || 60)} fps</span>`;
        } else if (wc.status === 'error') {
          stEl.className = 'state-pill err';
          stEl.innerHTML = `<i class="dot"></i><span>ข้อผิดพลาด</span>`;
        } else {
          stEl.className = 'state-pill standby';
          stEl.innerHTML = `<i class="dot"></i><span>พร้อมแสดง (0% GPU)</span>`;
        }
      }

      const mEl = document.getElementById(`wmetrics-${wc.id}`);
      if (mEl) {
        const w = wc.effectiveWidth || wc.width;
        const h = wc.effectiveHeight || wc.height;
        const f = wc.effectiveFps || wc.fps;
        const br = ((wc.effectiveBitrateKbps || wc.bitrateKbps) / 1000).toFixed(1);
        const capTag = wc.wgcBackend ? `wgc:${wc.wgcBackend}` : (wc.captureBackend || 'wgc');
        mEl.innerHTML = `<span>หน้าต่าง ${wc.winWidth}×${wc.winHeight} · สตรีม ${w}×${h}@${f} · ${br}M</span><span>${escapeHtml(capTag)} · ${escapeHtml(wc.encoder || '-')}</span>`;
      }

      const errEl = document.getElementById(`werr-${wc.id}`);
      if (errEl) {
        if (wc.lastError) {
          errEl.textContent = wc.lastError;
          errEl.classList.remove('hidden');
        } else {
          errEl.classList.add('hidden');
        }
      }

      const vEl = document.getElementById(`wviewers-${wc.id}`);
      if (vEl) {
        const cnt = wc.connectedDevices || wc.viewers || 0;
        vEl.innerHTML = cnt > 0
          ? `<span class="viewer-locked">กำลังแสดงอยู่บน ${cnt} จอ</span> · <span class="mono">/${escapeHtml(wc.id)}</span>`
          : `พร้อมเลือกบนหน้าเว็บ TV · <span class="mono">/${escapeHtml(wc.id)}</span>`;
      }

      const aEl = document.getElementById(`waudio-${wc.id}`);
      if (aEl) {
        if (wc.status !== 'running') {
          aEl.className = 'muted';
          aEl.textContent = 'เสียงหน้าต่างนี้: แยกตามหน้าต่างอัตโนมัติ (รอเปิดดู)';
        } else if (wc.audioSharedWith && wc.audioSharedWith.length > 0) {
          aEl.className = 'viewer-locked';
          aEl.textContent = `เสียงใช้โปรเซสร่วม (${(wc.audioSharedExes || []).join(', ')}) — กด "เปิด Browser แยกเสียงใหม่" เพื่อแยกขาด 100%`;
        } else if (wc.audioApps && wc.audioApps.length > 0) {
          const names = Array.from(new Set(wc.audioApps.map((a) => a.exe))).join(', ');
          const active = (wc.audioPeak || 0) > 60;
          aEl.className = active ? '' : 'muted';
          aEl.textContent = `เสียงหน้าต่างนี้: ${names}${active ? ' · กำลังส่งเสียง' : ' · เงียบ'}`;
        } else {
          aEl.className = 'muted';
          aEl.textContent = 'เสียงหน้าต่างนี้: เงียบ';
        }
      }

      const restoreBtn = document.getElementById(`wrestore-${wc.id}`);
      if (restoreBtn) {
        restoreBtn.classList.toggle('hidden', !wc.minimized);
      }

      const img = document.getElementById(`wthumb-${wc.id}`);
      const ph = document.getElementById(`wthumb-ph-${wc.id}`);
      if (img && ph && refreshThumbNow && !document.hidden) {
        if (wc.minimized) {
          img.style.display = 'none';
          ph.style.display = '';
          ph.textContent = 'ถูกย่อ';
        } else {
          img.onload = () => {
            img.style.display = 'block';
            ph.style.display = 'none';
          };
          img.onerror = () => {
            img.style.display = 'none';
            ph.style.display = '';
          };
          img.src = `/api/thumb/${wc.id}?t=${ts}`;
        }
      }

      syncScreenControlUi(wc.id, wc, false);
    });
  }

  function updateConferenceSummary(data) {
    if (!confSummary || !data) return;
    const mode = data.runtimeMode || 'extend';
    const items = [];
    if (mode === 'windows') {
      if (Array.isArray(data.windowChannels)) items.push(...data.windowChannels);
    } else {
      if (data.duplicate) items.push(data.duplicate);
      if (mode !== 'duplicate' && Array.isArray(data.screens)) {
        items.push(...data.screens);
      }
    }
    const standbyCount = items.filter((x) => Boolean(x.standby)).length;
    const mutedCount = items.filter((x) => Boolean(x.audioMuted) || Number(x.audioVolume) === 0).length;
    const parts = [];
    if (standbyCount > 0) parts.push(`กำลังพักจอ Logo ${standbyCount}/${items.length} จอ`);
    else parts.push('ทุกจอกำลังฉายปกติ');
    if (mutedCount > 0) parts.push(`ปิดเสียง ${mutedCount} จอ`);
    confSummary.textContent = parts.join(' · ');

    const allStandby = items.length > 0 && standbyCount === items.length;
    const partialStandby = standbyCount > 0 && standbyCount < items.length;
    if (Date.now() - standbyAllTouchAt >= 1100) {
      if (chkStandbyAll) {
        chkStandbyAll.checked = allStandby;
        chkStandbyAll.indeterminate = partialStandby;
      }
      if (standbyAllWrap) {
        standbyAllWrap.classList.toggle('is-standby', allStandby);
        standbyAllWrap.classList.toggle('is-partial', partialStandby);
      }
      if (standbyAllTxt) {
        standbyAllTxt.textContent = partialStandby
          ? `พักจอ (${standbyCount}/${items.length})`
          : allStandby
          ? 'พักจอทุกจออยู่'
          : 'พักจอทุกจอ';
      }
    }
    if (btnStandbyAllOff) {
      btnStandbyAllOff.classList.toggle('hidden', !partialStandby);
    }
  }

  function updateStandbyPreviewClock(force = false) {
    if (!standbyPreviewClock) return;
    if (!force && (document.hidden || !standbyConfigCard || standbyConfigCard.classList.contains('hidden'))) return;
    try {
      const now = new Date();
      const timeStr = now.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', hour12: false });
      const dateStr = now.toLocaleDateString('th-TH', { weekday: 'short', day: 'numeric', month: 'short' });
      standbyPreviewClock.textContent = `${timeStr} · ${dateStr}`;
    } catch {
      standbyPreviewClock.textContent = 'LIVE CLOCK';
    }
  }
  updateStandbyPreviewClock(true);
  setInterval(() => updateStandbyPreviewClock(false), 15000);

  function renderStandbyPreview() {
    if (!standbyPreviewStage) return;
    const title = inpStandbyTitle ? inpStandbyTitle.value.trim() : '';
    const sub = inpStandbySubtitle ? inpStandbySubtitle.value.trim() : '';
    const theme = (selStandbyTheme && selStandbyTheme.value) || 'executive';
    const showClock = chkStandbyClock ? chkStandbyClock.checked : true;

    standbyPreviewStage.classList.remove('theme-executive', 'theme-clean', 'theme-dark');
    standbyPreviewStage.classList.add(`theme-${theme}`);

    if (standbyPreviewTitle) {
      standbyPreviewTitle.textContent = title;
      standbyPreviewTitle.classList.toggle('hidden', !title);
    }
    if (standbyPreviewSubtitle) {
      standbyPreviewSubtitle.textContent = sub;
      standbyPreviewSubtitle.classList.toggle('hidden', !sub);
    }
    if (standbyPreviewClock) {
      standbyPreviewClock.classList.toggle('hidden', !showClock);
    }
  }

  function updateStandbyConfigUi(st) {
    if (!st) return;
    const logoKey = `${st.logoUrl || '/standby-logo.png'}?t=${st.logoUpdatedAt || 0}`;
    if (standbyPreviewLogo && logoKey !== lastStandbyLogoKey) {
      lastStandbyLogoKey = logoKey;
      standbyPreviewLogo.src = logoKey;
    }
    if (!standbyFormDirty) {
      if (inpStandbyTitle && document.activeElement !== inpStandbyTitle) inpStandbyTitle.value = st.title || '';
      if (inpStandbySubtitle && document.activeElement !== inpStandbySubtitle) inpStandbySubtitle.value = st.subtitle || '';
      if (selStandbyTheme && document.activeElement !== selStandbyTheme) selStandbyTheme.value = st.theme || 'executive';
      if (chkStandbyClock && document.activeElement !== chkStandbyClock) chkStandbyClock.checked = st.showClock !== false;
      renderStandbyPreview();
    }
  }

  chkStandbyAll?.addEventListener('change', async () => {
    const nextStandby = Boolean(chkStandbyAll.checked);
    standbyAllTouchAt = Date.now();
    if (standbyAllWrap) {
      standbyAllWrap.classList.toggle('is-standby', nextStandby);
      standbyAllWrap.classList.remove('is-partial');
    }
    if (standbyAllTxt) {
      standbyAllTxt.textContent = nextStandby ? 'พักจอทุกจออยู่' : 'พักจอทุกจอ';
    }
    if (btnStandbyAllOff) btnStandbyAllOff.classList.add('hidden');
    const res = await apiPost('/api/standby/screen/all', { standby: nextStandby });
    standbyAllTouchAt = 0;
    if (res.ok && res.screens) {
      applyLocalControlSnapshot(res.screens);
      toast(nextStandby ? 'เปิดพักหน้าจอทุกจอ (Logo) แล้ว' : 'ปิดพักหน้าจอทุกจอ · ฉายต่อทุกจอแล้ว');
    } else {
      if (lastState) updateConferenceSummary(lastState);
      toast(res.error || 'สลับพักหน้าจอทุกจอไม่สำเร็จ', true);
    }
  });

  btnStandbyAllOff?.addEventListener('click', async () => {
    standbyAllTouchAt = 0;
    const res = await apiPost('/api/standby/screen/all', { standby: false });
    if (res.ok && res.screens) {
      applyLocalControlSnapshot(res.screens);
      toast('ฉายต่อภาพจริงทุกจอแล้ว');
    } else {
      toast(res.error || 'สั่งฉายต่อไม่สำเร็จ', true);
    }
  });

  btnMixerMuteAll?.addEventListener('click', async () => {
    const res = await apiPost('/api/mixer/all', { muted: true });
    if (res.ok && res.screens) {
      applyLocalControlSnapshot(res.screens);
      toast('ปิดเสียงปลายทางทุกจอแล้ว');
    } else {
      toast(res.error || 'ปิดเสียงทุกจอไม่สำเร็จ', true);
    }
  });

  btnMixerUnmuteAll?.addEventListener('click', async () => {
    const res = await apiPost('/api/mixer/all', { muted: false });
    if (res.ok && res.screens) {
      applyLocalControlSnapshot(res.screens);
      toast('เปิดเสียงปลายทางทุกจอแล้ว');
    } else {
      toast(res.error || 'เปิดเสียงทุกจอไม่สำเร็จ', true);
    }
  });

  btnStandbyConfigToggle?.addEventListener('click', () => {
    if (!standbyConfigCard) return;
    const opening = standbyConfigCard.classList.contains('hidden');
    standbyConfigCard.classList.toggle('hidden', !opening);
    if (opening) {
      updateStandbyPreviewClock(true);
      if (lastState && lastState.standby) {
        standbyFormDirty = false;
        updateStandbyConfigUi(lastState.standby);
      }
    }
  });

  btnStandbyConfigClose?.addEventListener('click', () => {
    if (standbyConfigCard) standbyConfigCard.classList.add('hidden');
  });

  [inpStandbyTitle, inpStandbySubtitle].forEach((el) => {
    el?.addEventListener('input', () => {
      standbyFormDirty = true;
      renderStandbyPreview();
    });
  });

  [selStandbyTheme, chkStandbyClock].forEach((el) => {
    el?.addEventListener('change', () => {
      standbyFormDirty = true;
      renderStandbyPreview();
    });
  });

  btnStandbySave?.addEventListener('click', async () => {
    const res = await apiPost('/api/standby/config', {
      title: inpStandbyTitle ? inpStandbyTitle.value : '',
      subtitle: inpStandbySubtitle ? inpStandbySubtitle.value : '',
      theme: selStandbyTheme ? selStandbyTheme.value : 'executive',
      showClock: chkStandbyClock ? chkStandbyClock.checked : true,
    });
    if (res.ok) {
      standbyFormDirty = false;
      if (res.standby) updateStandbyConfigUi(res.standby);
      toast('บันทึกและอัปเดตหน้าจอพัก Logo ให้ทุกจอแล้ว');
      refreshStatus();
    } else {
      toast(res.error || 'บันทึกหน้าจอพักไม่สำเร็จ', true);
    }
  });

  btnStandbyUploadLogo?.addEventListener('click', () => {
    if (inpStandbyLogoFile) {
      inpStandbyLogoFile.value = '';
      inpStandbyLogoFile.click();
    }
  });

  inpStandbyLogoFile?.addEventListener('change', () => {
    const file = inpStandbyLogoFile.files && inpStandbyLogoFile.files[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      toast('ไฟล์โลโก้ต้องมีขนาดไม่เกิน 5 MB', true);
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => {
      toast('อ่านไฟล์โลโก้ไม่สำเร็จ', true);
    };
    reader.onload = async () => {
      const dataUrl = String(reader.result || '');
      const prevLogoSrc = standbyPreviewLogo ? standbyPreviewLogo.src : '';
      if (standbyPreviewLogo) standbyPreviewLogo.src = dataUrl;
      const res = await apiPost('/api/standby/config', { logoDataUrl: dataUrl });
      if (res.ok && res.standby) {
        updateStandbyConfigUi(res.standby);
        toast('อัปโหลดและเปลี่ยนโลโก้หน้าจอพักเรียบร้อยแล้ว');
        refreshStatus(true);
      } else {
        lastStandbyLogoKey = '';
        if (standbyPreviewLogo && prevLogoSrc) standbyPreviewLogo.src = prevLogoSrc;
        if (lastState && lastState.standby) updateStandbyConfigUi(lastState.standby);
        toast(res.error || 'อัปโหลดโลโก้ไม่สำเร็จ', true);
      }
    };
    reader.readAsDataURL(file);
  });

  btnStandbyResetLogo?.addEventListener('click', async () => {
    const res = await apiPost('/api/standby/config', { resetLogo: true });
    if (res.ok && res.standby) {
      updateStandbyConfigUi(res.standby);
      toast('คืนค่าโลโก้ RTCAS เดิมเรียบร้อยแล้ว');
      refreshStatus();
    } else {
      toast(res.error || 'คืนค่าโลโก้ไม่สำเร็จ', true);
    }
  });

  if (btnModeExtend) {
    btnModeExtend.addEventListener('click', async () => {
      if (lastState && lastState.runtimeMode === 'extend') return;
      toast('กำลังสลับเป็นโหมด Extend + Duplicate...');
      const res = await apiPost('/api/mode', { mode: 'extend' });
      toast(res.ok ? 'สลับเป็นโหมด Extend + Duplicate แล้ว' : (res.error || 'สลับโหมดไม่สำเร็จ'), !res.ok);
      renderedSignature = '';
      renderedWinChannelsSig = '';
      refreshStatus(true);
    });
  }

  if (btnModeDup) {
    btnModeDup.addEventListener('click', async () => {
      if (lastState && lastState.runtimeMode === 'duplicate') return;
      toast('กำลังสลับเป็นโหมด Duplicate ล้วน (ปิดจอเสมือน 0 จอ)...');
      const res = await apiPost('/api/mode', { mode: 'duplicate' });
      toast(res.ok ? 'สลับเป็นโหมด Duplicate ล้วนแล้ว (0 จอเสมือน)' : (res.error || 'สลับโหมดไม่สำเร็จ'), !res.ok);
      renderedSignature = '';
      renderedWinChannelsSig = '';
      refreshStatus(true);
    });
  }

  if (btnModeWindows) {
    btnModeWindows.addEventListener('click', async () => {
      if (lastState && lastState.runtimeMode === 'windows') return;
      toast('กำลังสลับเป็นโหมด Windows...');
      const res = await apiPost('/api/mode', { mode: 'windows' });
      const n = Array.isArray(res.windowChannels) ? res.windowChannels.length : 0;
      toast(res.ok ? `เปิด Windows Mode แล้ว — พบ ${n} หน้าต่างพร้อมเลือกบนหน้าเว็บ TV` : (res.error || 'สลับโหมดไม่สำเร็จ'), !res.ok);
      renderedSignature = '';
      renderedWinChannelsSig = '';
      refreshStatus(true);
    });
  }

  if (btnWinModeRefresh) {
    btnWinModeRefresh.addEventListener('click', async () => {
      const res = await apiPost('/api/windows/refresh');
      const n = Array.isArray(res.windowChannels) ? res.windowChannels.length : (Array.isArray(res.windows) ? res.windows.length : 0);
      toast(res.ok ? `รีเฟรชแล้ว — พบ ${n} หน้าต่างที่เปิดอยู่` : 'รีเฟรชรายการหน้าต่างไม่สำเร็จ', !res.ok);
      refreshStatus(true);
    });
  }

  if (btnWinModeBrowser) {
    btnWinModeBrowser.addEventListener('click', async () => {
      const res = await apiPost('/api/windows/open-browser');
      if (res.ok) {
        toast(`เปิด ${res.browser} โปรไฟล์แยกเสียงแล้ว — จะขึ้นบนหน้าเว็บ TV ใน 2 วินาที`);
        if (res.warning) setTimeout(() => toast(res.warning), 3200);
        setTimeout(() => refreshStatus(true), 1400);
      } else {
        toast(res.error || 'เปิดเบราว์เซอร์แยกไม่สำเร็จ', true);
      }
    });
  }

  let dupSrcSeq = 0;

  if (btnDupSrcDisplay) {
    btnDupSrcDisplay.addEventListener('click', async () => {
      dupSrcSeq++;
      draftWindowPicker.delete('mirror');
      btnDupSrcDisplay.classList.add('active');
      if (btnDupSrcWindow) btnDupSrcWindow.classList.remove('active');
      if (dupDispWrap) dupDispWrap.classList.remove('hidden');
      if (dupWinWrap) dupWinWrap.classList.add('hidden');
      const res = await apiPost('/api/duplicate', {
        sourceType: 'display',
        displayIndex: Number(dupDisp ? dupDisp.value : 0),
        enabled: true,
      });
      toast(res.ok ? 'Duplicate สลับเป็นแชร์จอทั้งหมดแล้ว' : (res.error || 'สลับแหล่งภาพไม่สำเร็จ'), !res.ok);
      refreshStatus(true);
    });
  }

  if (btnDupSrcWindow) {
    btnDupSrcWindow.addEventListener('click', async () => {
      const mySeq = ++dupSrcSeq;
      draftWindowPicker.add('mirror');
      btnDupSrcWindow.classList.add('active');
      if (btnDupSrcDisplay) btnDupSrcDisplay.classList.remove('active');
      if (dupDispWrap) dupDispWrap.classList.add('hidden');
      if (dupWinWrap) dupWinWrap.classList.remove('hidden');
      await refreshWindowsList(false);
      if (mySeq !== dupSrcSeq || !draftWindowPicker.has('mirror')) return;
      const dup = lastState && lastState.duplicate;
      if (dup && dup.windowHwnd && cachedWindows.some((w) => w.hwnd.toUpperCase() === dup.windowHwnd.toUpperCase())) {
        draftWindowPicker.delete('mirror');
        const res = await apiPost('/api/duplicate', {
          sourceType: 'window',
          windowHwnd: dup.windowHwnd,
          windowTitle: dup.windowTitle,
          windowProcess: dup.windowProcess,
          enabled: true,
        });
        toast(res.ok ? 'Duplicate สลับเป็นแชร์หน้าต่างโปรแกรมแล้ว' : (res.error || 'สลับแหล่งภาพไม่สำเร็จ'), !res.ok);
        refreshStatus(true);
      }
    });
  }

  if (btnDupWinRefresh) {
    btnDupWinRefresh.addEventListener('click', async () => {
      await refreshWindowsList(true);
    });
  }

  if (btnDupWinReturn) {
    btnDupWinReturn.addEventListener('click', async () => {
      const hwnd = dupWin ? dupWin.value : '';
      if (!hwnd || hwnd === '__missing__') {
        toast('ยังไม่ได้เลือกหน้าต่างที่จะดึงกลับ', true);
        return;
      }
      const res = await apiPost('/api/windows/return-primary', { hwnd });
      if (res.ok && res.screens) applyLocalControlSnapshot(res.screens);
      toast(res.ok ? 'ดึงหน้าต่างกลับจอหลักแล้ว' : (res.error || 'ดึงหน้าต่างไม่สำเร็จ'), !res.ok);
      await refreshWindowsList(false);
      refreshStatus();
    });
  }

  if (dupWin) {
    dupWin.addEventListener('pointerenter', () => refreshWindowsList(false, 2500));
    dupWin.addEventListener('change', async () => {
      const hwnd = dupWin.value;
      if (!hwnd || hwnd === '__missing__') return;
      const found = cachedWindows.find((w) => w.hwnd.toUpperCase() === hwnd.toUpperCase());
      draftWindowPicker.delete('mirror');
      await apiPost('/api/duplicate', {
        sourceType: 'window',
        windowHwnd: hwnd,
        windowTitle: found ? found.title : '',
        windowProcess: found ? found.processName : '',
        enabled: true,
      });
      toast(`ย้าย/แสดงหน้าต่าง ${found ? (found.processName || found.title) : hwnd} บน DUPLICATE แล้ว`);
      refreshStatus();
    });
  }

  if (dupDisp) {
    dupDisp.addEventListener('change', async () => {
      draftWindowPicker.delete('mirror');
      await apiPost('/api/duplicate', { sourceType: 'display', displayIndex: Number(dupDisp.value), enabled: true });
      toast('เปลี่ยนจอต้นทาง Duplicate แล้ว');
      refreshStatus();
    });
  }

  if (dupAudio) {
    dupAudio.addEventListener('change', async () => {
      await apiPost('/api/duplicate', { audioMode: dupAudio.value });
      toast('เปลี่ยนแหล่งเสียง Duplicate แล้ว');
      refreshStatus();
    });
  }

  if (dupAllowCtrl) {
    dupAllowCtrl.addEventListener('change', async () => {
      await apiPost('/api/duplicate', { allowControl: dupAllowCtrl.checked });
      toast(dupAllowCtrl.checked ? 'อนุญาตควบคุมเมาส์ในโหมด Duplicate แล้ว' : 'ปิดการควบคุมในโหมด Duplicate แล้ว');
      refreshStatus();
    });
  }

  document.getElementById('btn-dup-start')?.addEventListener('click', async () => {
    await apiPost('/api/duplicate/start');
    toast('เปิดโหมด Duplicate แล้ว');
    refreshStatus();
  });

  document.getElementById('btn-dup-stop')?.addEventListener('click', async () => {
    await apiPost('/api/duplicate/stop');
    toast('หยุดโหมด Duplicate แล้ว');
    refreshStatus();
  });

  document.getElementById('btn-dup-copy')?.addEventListener('click', () => {
    const url = (lastState && lastState.network && lastState.network.mirrorUrl) || `${location.origin}/mirror`;
    if (navigator.clipboard) navigator.clipboard.writeText(url).catch(() => {});
    toast(`คัดลอกลิงก์ ${url} แล้ว`);
  });

  if (btnDupAdv && dupAdv) {
    btnDupAdv.addEventListener('click', () => {
      const opening = dupAdv.classList.contains('hidden');
      dupAdv.classList.toggle('hidden', !opening);
      btnDupAdv.textContent = opening ? 'ซ่อนตั้งค่า' : 'ตั้งค่า';
    });
  }

  document.getElementById('btn-dup-apply')?.addEventListener('click', async () => {
    const resParsed = parseResolutionValue(dupRes ? dupRes.value : '');
    const payload = {
      captureMode: dupCap ? dupCap.value : 'auto',
      fps: Number(dupFps.value) || 60,
      bitrateKbps: clampBitrateKbps(dupBr ? dupBr.value : 6000, 6000),
      manualQuality: true,
      enabled: true,
    };
    if (resParsed) {
      payload.width = resParsed.w;
      payload.height = resParsed.h;
    }
    const res = await apiPost('/api/duplicate', payload);
    toast(res.ok ? 'บันทึกค่าละเอียดของ Duplicate แล้ว' : (res.error || 'บันทึกค่า Duplicate ไม่สำเร็จ'), !res.ok);
    refreshStatus(true);
  });

  // ===== Cast Source Picker Modal (Entire Screen OR Specific Program Window) =====
  const castModal = document.getElementById('cast-picker-modal');
  const castModalTarget = document.getElementById('cast-modal-target');
  const castModalList = document.getElementById('cast-modal-list');
  const castModalChannel = document.getElementById('cast-modal-channel');
  const btnModalTabDisplay = document.getElementById('btn-modal-tab-display');
  const btnModalTabWindow = document.getElementById('btn-modal-tab-window');
  const btnModalRefresh = document.getElementById('btn-modal-refresh');
  const btnCastModalClose = document.getElementById('btn-cast-modal-close');
  const btnCastModalCancel = document.getElementById('btn-cast-modal-cancel');
  const btnCastModalConfirm = document.getElementById('btn-cast-modal-confirm');
  const btnRefreshWindowsCast = document.getElementById('btn-refresh-windows-cast');

  let castModalState = {
    open: false,
    kind: 'browser', // 'browser' | 'dlna'
    sessionId: '',
    ip: '',
    label: '',
    mode: 'display', // 'display' | 'window'
    selectedDisplayIndex: 0,
    selectedWindowHwnd: '',
  };

  function closeCastPickerModal() {
    castModalState.open = false;
    if (castModal) castModal.classList.add('hidden');
  }

  function renderCastModalList() {
    if (!castModalList) return;
    if (btnModalTabDisplay) btnModalTabDisplay.classList.toggle('active', castModalState.mode === 'display');
    if (btnModalTabWindow) btnModalTabWindow.classList.toggle('active', castModalState.mode === 'window');

    if (castModalState.mode === 'display') {
      const displays = (lastState && lastState.displays) || [];
      if (!displays.length) {
        castModalList.innerHTML = '<div class="empty-state">ไม่พบจอภาพบนเครื่อง</div>';
        return;
      }
      castModalList.innerHTML = displays
        .map((d) => {
          const isSel = Number(castModalState.selectedDisplayIndex) === Number(d.index);
          const posText = d.primary ? 'จอหลัก (Primary)' : `พิกัด ${d.x},${d.y}`;
          return `
          <button type="button" class="picker-option ${isSel ? 'selected' : ''}" data-pick-display="${d.index}">
            <div class="picker-option-main">
              <div class="picker-option-title">${escapeHtml(d.label)}</div>
              <div class="picker-option-sub">
                <span class="picker-proc-badge">Display ${d.index}</span>
                <span>${d.width}×${d.height}</span>
                <span>${escapeHtml(posText)}</span>
                <span class="mono">${escapeHtml(d.deviceName || '')}</span>
              </div>
            </div>
            <span class="muted" style="font-size:12px;">${isSel ? 'เลือกอยู่' : 'แชร์ทั้งจอ'}</span>
          </button>`;
        })
        .join('');

      castModalList.querySelectorAll('[data-pick-display]').forEach((btn) => {
        btn.addEventListener('click', () => {
          castModalState.selectedDisplayIndex = Number(btn.dataset.pickDisplay);
          renderCastModalList();
        });
        btn.addEventListener('dblclick', () => {
          castModalState.selectedDisplayIndex = Number(btn.dataset.pickDisplay);
          confirmCastPickerModal();
        });
      });
    } else {
      const wins = cachedWindows || [];
      if (!wins.length) {
        castModalList.innerHTML = '<div class="empty-state">ไม่พบหน้าต่างโปรแกรมที่เปิดอยู่ — ลองเปิดโปรแกรมที่ต้องการแล้วกด "รีเฟรชรายการ"</div>';
        return;
      }
      if (!castModalState.selectedWindowHwnd || !wins.some((w) => w.hwnd.toUpperCase() === castModalState.selectedWindowHwnd.toUpperCase())) {
        castModalState.selectedWindowHwnd = wins[0].hwnd;
      }
      castModalList.innerHTML = wins
        .map((w) => {
          const isSel = castModalState.selectedWindowHwnd.toUpperCase() === w.hwnd.toUpperCase();
          const thumbHtml = w.minimized
            ? `<div class="picker-thumb-mini">ย่ออยู่</div>`
            : `<div class="picker-thumb-mini"><img src="/api/windows/thumb?hwnd=${encodeURIComponent(w.hwnd)}&v=${thumbVersion}" alt="" loading="lazy" onerror="this.parentElement.textContent='APP'"></div>`;
          return `
          <button type="button" class="picker-option ${isSel ? 'selected' : ''}" data-pick-hwnd="${escapeHtml(w.hwnd)}">
            ${thumbHtml}
            <div class="picker-option-main">
              <div class="picker-option-title" title="${escapeHtml(w.title)}">${escapeHtml(w.title)}</div>
              <div class="picker-option-sub">
                ${w.processName ? `<span class="picker-proc-badge">${escapeHtml(w.processName)}</span>` : ''}
                <span>${w.width}×${w.height}</span>
                <span>จอ ${w.displayIndex}</span>
                ${w.minimized ? '<span style="color:#fcd34d;">ย่อหน้าต่างอยู่ (จะขยายอัตโนมัติ)</span>' : ''}
              </div>
            </div>
            <span class="muted" style="font-size:12px;">${isSel ? 'เลือกอยู่' : 'หน้าต่างนี้'}</span>
          </button>`;
        })
        .join('');

      castModalList.querySelectorAll('[data-pick-hwnd]').forEach((btn) => {
        btn.addEventListener('click', () => {
          castModalState.selectedWindowHwnd = btn.dataset.pickHwnd;
          renderCastModalList();
        });
        btn.addEventListener('dblclick', () => {
          castModalState.selectedWindowHwnd = btn.dataset.pickHwnd;
          confirmCastPickerModal();
        });
      });
    }
  }

  let castModalSeq = 0;

  async function openCastPickerModal({ kind, sessionId = '', ip = '', label = '', currentScreen = '' }) {
    if (!castModal) return;
    const mySeq = ++castModalSeq;
    castModalState.open = true;
    castModalState.kind = kind;
    castModalState.sessionId = sessionId;
    castModalState.ip = ip;
    castModalState.label = label;

    const runtimeMode = (lastState && lastState.runtimeMode) || 'extend';
    const screens = (lastState && lastState.screens) || [];
    const defaultChannel = currentScreen || 'mirror';

    if (castModalTarget) {
      castModalTarget.textContent = `ปลายทาง: ${label} (${kind === 'dlna' ? 'UPnP/DLNA' : 'Offline WebRTC'})`;
    }

    if (castModalChannel) {
      const chOpts = ['<option value="mirror">DUPLICATE (แชร์ได้หลายเครื่อง)</option>'];
      if (runtimeMode !== 'duplicate') {
        screens.forEach((s) => {
          chOpts.push(`<option value="${escapeHtml(s.id)}">${escapeHtml(s.id.toUpperCase())} (${escapeHtml(s.name)})</option>`);
        });
      }
      castModalChannel.innerHTML = chOpts.join('');
      castModalChannel.value = Array.from(castModalChannel.options).some((o) => o.value === defaultChannel)
        ? defaultChannel
        : 'mirror';
    }

    const activeCfg = defaultChannel === 'mirror'
      ? (lastState && lastState.duplicate)
      : screens.find((s) => s.id === defaultChannel);
    castModalState.mode = activeCfg && activeCfg.sourceType === 'window' ? 'window' : 'display';
    castModalState.selectedDisplayIndex = activeCfg ? (Number(activeCfg.displayIndex) || 0) : 0;
    castModalState.selectedWindowHwnd = (activeCfg && activeCfg.windowHwnd) || '';

    castModal.classList.remove('hidden');
    if (castModalList) {
      castModalList.innerHTML = '<div class="empty-state">กำลังโหลดรายการจอภาพและหน้าต่างโปรแกรม...</div>';
    }
    await refreshWindowsList(false);
    if (!castModalState.open || castModalSeq !== mySeq) return;
    renderCastModalList();
  }

  async function confirmCastPickerModal() {
    if (!castModalState.open) return;
    const screenId = (castModalChannel && castModalChannel.value) || 'mirror';
    let source;
    let descLabel = '';

    if (castModalState.mode === 'window') {
      const win = cachedWindows.find(
        (w) => w.hwnd.toUpperCase() === (castModalState.selectedWindowHwnd || '').toUpperCase()
      );
      if (!win) {
        toast('กรุณาเลือกหน้าต่างโปรแกรมที่ต้องการ Cast', true);
        return;
      }
      source = {
        sourceType: 'window',
        windowHwnd: win.hwnd,
        windowTitle: win.title,
        windowProcess: win.processName,
      };
      descLabel = `หน้าต่าง ${win.processName ? `[${win.processName}] ` : ''}${win.title}`;
    } else {
      const displays = (lastState && lastState.displays) || [];
      const disp = displays.find((d) => Number(d.index) === Number(castModalState.selectedDisplayIndex)) || displays[0];
      source = {
        sourceType: 'display',
        displayIndex: disp ? Number(disp.index) : 0,
      };
      descLabel = disp ? `ทั้งจอ (${disp.label})` : `ทั้งจอ (Display ${source.displayIndex})`;
    }

    if (btnCastModalConfirm) btnCastModalConfirm.disabled = true;
    try {
      const endpoint = castModalState.kind === 'dlna' ? '/api/tvs/dlna-cast' : '/api/tvs/push-cast';
      const payload = castModalState.kind === 'dlna'
        ? { ip: castModalState.ip, screenId, source }
        : { sessionId: castModalState.sessionId, screenId, source };
      const res = await apiPost(endpoint, payload);
      if (res.ok) {
        draftWindowPicker.delete(screenId);
        if (res.screens) {
          applyLocalControlSnapshot(res.screens);
        } else if (source.sourceType === 'window' && screenId && screenId !== 'mirror') {
          const stRes = await apiPost(`/api/standby/screen/${screenId}`, { standby: false });
          if (stRes.ok && stRes.screens) applyLocalControlSnapshot(stRes.screens);
        }
        toast(`เริ่ม Cast ${descLabel} ไปยัง ${castModalState.label} แล้ว`);
        closeCastPickerModal();
        refreshStatus();
      } else {
        toast(res.error || 'สั่ง Cast ไม่สำเร็จ', true);
      }
    } finally {
      if (btnCastModalConfirm) btnCastModalConfirm.disabled = false;
    }
  }

  btnModalTabDisplay?.addEventListener('click', () => {
    castModalSeq++;
    castModalState.mode = 'display';
    renderCastModalList();
  });

  btnModalTabWindow?.addEventListener('click', async () => {
    const mySeq = ++castModalSeq;
    castModalState.mode = 'window';
    renderCastModalList();
    await refreshWindowsList(false);
    if (!castModalState.open || castModalSeq !== mySeq || castModalState.mode !== 'window') return;
    renderCastModalList();
  });

  btnModalRefresh?.addEventListener('click', async () => {
    const mySeq = ++castModalSeq;
    await refreshWindowsList(true);
    if (!castModalState.open || castModalSeq !== mySeq) return;
    renderCastModalList();
  });

  btnCastModalClose?.addEventListener('click', closeCastPickerModal);
  btnCastModalCancel?.addEventListener('click', closeCastPickerModal);
  btnCastModalConfirm?.addEventListener('click', confirmCastPickerModal);
  castModal?.addEventListener('click', (e) => {
    if (e.target === castModal) closeCastPickerModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && castModalState.open) closeCastPickerModal();
  });

  btnRefreshWindowsCast?.addEventListener('click', async () => {
    await refreshWindowsList(true);
  });

  document.getElementById('btn-dup-auto')?.addEventListener('click', async () => {
    await apiPost('/api/duplicate', { manualQuality: false, enabled: true });
    toast('Duplicate กลับไปใช้โหมด Auto แล้ว');
    refreshStatus();
  });

  // ===== Online Backup (Cloudflare Tunnel) Controls & Offline QR =====
  const tunnelLiveBar = document.getElementById('tunnel-live-bar');
  const tunnelShortLive = document.getElementById('tunnel-short-live');
  const tunnelUrlLive = document.getElementById('tunnel-url-live');
  const tunnelPinLive = document.getElementById('tunnel-pin-live');
  const tunnelQrMini = document.getElementById('tunnel-qr-mini');
  const tunnelSub = document.getElementById('tunnel-sub');
  const btnTunnelStart = document.getElementById('btn-tunnel-start');
  const btnTunnelStop = document.getElementById('btn-tunnel-stop');
  const tunnelPinVal = document.getElementById('tunnel-pin-val');
  const chkTunnelPin = document.getElementById('chk-tunnel-pin');
  const chkTunnelStun = document.getElementById('chk-tunnel-stun');
  const inpTunnelMaxViewers = document.getElementById('inp-tunnel-max-viewers');
  const inpTunnelMaxBitrate = document.getElementById('inp-tunnel-max-bitrate');
  const btnTunnelSaveCfg = document.getElementById('btn-tunnel-save-cfg');
  const tunnelQrBox = document.getElementById('tunnel-qr-box');
  const tunnelQrSvg = document.getElementById('tunnel-qr-svg');
  const tunnelShortText = document.getElementById('tunnel-short-text');
  const tunnelUrlText = document.getElementById('tunnel-url-text');
  let lastQrTarget = '';

  function updateTunnelUi(t) {
    if (!t) return;
    const running = t.status === 'running' && t.url;
    const starting = t.status === 'starting' || t.status === 'reconnecting';

    if (tunnelPinVal) tunnelPinVal.textContent = t.pin || '----';
    if (tunnelPinLive) tunnelPinLive.textContent = t.requirePin ? (t.pin || '----') : 'ปิด PIN';
    if (chkTunnelPin && document.activeElement !== chkTunnelPin) chkTunnelPin.checked = t.requirePin !== false;
    if (chkTunnelStun && document.activeElement !== chkTunnelStun && typeof t.tunnelWebRtcStun === 'boolean') {
      chkTunnelStun.checked = t.tunnelWebRtcStun;
    }
    if (inpTunnelMaxViewers && document.activeElement !== inpTunnelMaxViewers && typeof t.maxExternalViewers === 'number') {
      inpTunnelMaxViewers.value = String(t.maxExternalViewers);
    }
    if (inpTunnelMaxBitrate && document.activeElement !== inpTunnelMaxBitrate && typeof t.tunnelMaxBitrateKbps === 'number') {
      inpTunnelMaxBitrate.value = String(t.tunnelMaxBitrateKbps);
    }

    if (btnTunnelStart) {
      btnTunnelStart.classList.toggle('hidden', running || starting);
      btnTunnelStart.disabled = !t.available;
    }
    if (btnTunnelStop) btnTunnelStop.classList.toggle('hidden', !(running || starting));

    if (tunnelSub) {
      const protoTag = t.protocol === 'quic'
        ? 'Cloudflare QUIC'
        : t.protocol === 'http2'
        ? 'Cloudflare HTTP/2 (TCP 443)'
        : t.protocol === 'ssh'
        ? 'Fallback SSH (localhost.run)'
        : '';
      const extCnt = typeof t.externalViewers === 'number' ? t.externalViewers : 0;
      const maxExt = typeof t.maxExternalViewers === 'number' ? t.maxExternalViewers : 6;
      if (!t.available) tunnelSub.textContent = 'ไม่พบ bin/cloudflared.exe — รัน scripts/download-deps.ps1 เพื่อดาวน์โหลด';
      else if (running) tunnelSub.textContent = `กำลังทำงาน (${protoTag || 'Online'}) · ผู้ชมออนไลน์ ${extCnt}/${maxExt} เครื่อง (ไม่ลดคุณภาพทีวีใน LAN)`;
      else if (t.status === 'reconnecting') tunnelSub.textContent = t.error || 'ท่อ Tunnel หลุด กำลังเชื่อมต่อใหม่อัตโนมัติ...';
      else if (starting) tunnelSub.textContent = 'กำลังเชื่อมต่อ Cloudflare Tunnel (QUIC → HTTP/2)...';
      else if (t.error) tunnelSub.textContent = `ผิดพลาด: ${t.error}`;
      else tunnelSub.textContent = 'เปิดดูจากเน็ตคนละวง / 4G / 5G ได้ (ลอง WebRTC Free STUN → สลับ Tunnel MSE อัตโนมัติ)';
    }

    if (tunnelLiveBar) tunnelLiveBar.classList.toggle('hidden', !(running || starting));
    if (tunnelQrBox) tunnelQrBox.classList.toggle('hidden', !running);

    if (running) {
      const shortDisplay = t.shortUrl
        ? `Shortlink: ${t.shortUrl}`
        : (t.shortening ? 'กำลังสร้าง Shortlink...' : 'Shortlink ไม่พร้อมใช้งาน (กดสร้างใหม่หรือใช้ลิงก์เต็ม)');
      if (tunnelShortLive) tunnelShortLive.textContent = shortDisplay;
      if (tunnelShortText) tunnelShortText.textContent = t.shortUrl || (t.shortening ? 'กำลังสร้าง Shortlink...' : 'ยังไม่พร้อม — กดสร้าง Shortlink ใหม่');
      if (tunnelUrlLive) tunnelUrlLive.textContent = t.url;
      if (tunnelUrlText) tunnelUrlText.textContent = t.url;
      const qrPayload = t.requirePin && t.pin ? `${t.url}/?pin=${t.pin}` : t.url;
      if (qrPayload !== lastQrTarget && typeof window.renderQrSvg === 'function') {
        lastQrTarget = qrPayload;
        if (tunnelQrSvg) tunnelQrSvg.innerHTML = window.renderQrSvg(qrPayload, 132);
        if (tunnelQrMini) tunnelQrMini.innerHTML = window.renderQrSvg(qrPayload, 64);
      }
    } else if (starting) {
      if (tunnelShortLive) tunnelShortLive.textContent = 'กำลังรอสร้าง Shortlink...';
      if (tunnelUrlLive) tunnelUrlLive.textContent = t.status === 'reconnecting' ? 'กำลังต่อ Tunnel ใหม่อัตโนมัติ...' : 'กำลังขอ URL จาก Cloudflare...';
    }
  }

  async function startTunnelAction() {
    toast('กำลังเปิด Cloudflare Tunnel (รอ 2-5 วินาที)...');
    const res = await apiPost('/api/tunnel/start');
    toast(res.ok ? 'เปิด Online Tunnel สำเร็จแล้ว' : ((res.tunnel && res.tunnel.error) || 'เปิด Tunnel ไม่สำเร็จ'), !res.ok);
    refreshStatus();
  }

  async function stopTunnelAction() {
    await apiPost('/api/tunnel/stop');
    toast('ปิด Cloudflare Tunnel แล้ว');
    refreshStatus();
  }

  async function regenPinAction() {
    const res = await apiPost('/api/tunnel/pin', { regenerate: true });
    if (res.ok && res.tunnel) toast(`สุ่มรหัส PIN ใหม่แล้ว: ${res.tunnel.pin}`);
    refreshStatus();
  }

  function copyTunnelUrl() {
    const url = lastState && lastState.tunnel && lastState.tunnel.url;
    if (!url) return;
    if (navigator.clipboard) navigator.clipboard.writeText(url).catch(() => {});
    toast(`คัดลอกลิงก์ ${url} แล้ว`);
  }

  function copyShortUrl() {
    const shortUrl = lastState && lastState.tunnel && lastState.tunnel.shortUrl;
    const fallbackUrl = lastState && lastState.tunnel && lastState.tunnel.url;
    const target = shortUrl || fallbackUrl;
    if (!target) return;
    if (navigator.clipboard) navigator.clipboard.writeText(target).catch(() => {});
    toast(shortUrl ? `คัดลอก Shortlink ${shortUrl} แล้ว` : `ยังไม่มี Shortlink — คัดลอกลิงก์เต็มแทนแล้ว`);
  }

  async function regenShortUrlAction() {
    toast('กำลังสร้าง Shortlink ใหม่...');
    const res = await apiPost('/api/tunnel/shortlink');
    toast(res.ok && res.shortUrl ? `สร้าง Shortlink สำเร็จ: ${res.shortUrl}` : (res.error || 'สร้าง Shortlink ไม่สำเร็จ'), !res.ok);
    refreshStatus();
  }

  btnTunnelStart?.addEventListener('click', startTunnelAction);
  btnTunnelStop?.addEventListener('click', stopTunnelAction);
  document.getElementById('btn-tunnel-stop-live')?.addEventListener('click', stopTunnelAction);
  document.getElementById('btn-tunnel-regen')?.addEventListener('click', regenPinAction);
  document.getElementById('btn-tunnel-regen-live')?.addEventListener('click', regenPinAction);
  document.getElementById('btn-tunnel-copy')?.addEventListener('click', copyTunnelUrl);
  document.getElementById('btn-tunnel-copy-live')?.addEventListener('click', copyTunnelUrl);
  document.getElementById('btn-tunnel-copy-short')?.addEventListener('click', copyShortUrl);
  document.getElementById('btn-tunnel-copy-short-live')?.addEventListener('click', copyShortUrl);
  document.getElementById('btn-tunnel-regen-short')?.addEventListener('click', regenShortUrlAction);
  chkTunnelPin?.addEventListener('change', async () => {
    await apiPost('/api/tunnel/pin', { requirePin: chkTunnelPin.checked });
    toast(chkTunnelPin.checked ? 'เปิดบังคับใส่ PIN แล้ว' : 'ปิดการถาม PIN แล้ว');
    refreshStatus();
  });
  chkTunnelStun?.addEventListener('change', async () => {
    await apiPost('/api/tunnel/settings', { tunnelWebRtcStun: chkTunnelStun.checked });
    toast(chkTunnelStun.checked ? 'เปิดลอง WebRTC P2P (Free STUN) ก่อน MSE แล้ว' : 'ปิด STUN P2P — ใช้ Tunnel MSE โดยตรง');
    refreshStatus();
  });
  btnTunnelSaveCfg?.addEventListener('click', async () => {
    const maxExternalViewers = Number(inpTunnelMaxViewers?.value) || 6;
    const tunnelMaxBitrateKbps = Number(inpTunnelMaxBitrate?.value) || 2400;
    const res = await apiPost('/api/tunnel/settings', { maxExternalViewers, tunnelMaxBitrateKbps });
    toast(res.ok ? `บันทึกค่าจำกัด Tunnel แล้ว (${res.maxExternalViewers} เครื่อง / ${res.tunnelMaxBitrateKbps} kbps)` : 'บันทึกไม่สำเร็จ', !res.ok);
    refreshStatus();
  });

  // ===== LAN / Mobile Hotspot URL QR Code =====
  const btnLanQr = document.getElementById('btn-lan-qr');
  const lanQrCard = document.getElementById('lan-qr-card');
  const lanQrSvg = document.getElementById('lan-qr-svg');
  const lanQrUrl = document.getElementById('lan-qr-url');
  const lanMdnsUrl = document.getElementById('lan-mdns-url');
  const btnLanQrClose = document.getElementById('btn-lan-qr-close');
  let lastLanQrUrl = '';

  function updateLanQr(url, mdnsUrl) {
    if (lanMdnsUrl && mdnsUrl) lanMdnsUrl.textContent = mdnsUrl;
    if (!url || url === lastLanQrUrl) return;
    lastLanQrUrl = url;
    if (lanQrUrl) lanQrUrl.textContent = url;
    if (lanQrSvg && typeof window.renderQrSvg === 'function') {
      lanQrSvg.innerHTML = window.renderQrSvg(url, 128);
    }
  }

  btnLanQr?.addEventListener('click', () => {
    if (!lanQrCard) return;
    lanQrCard.classList.toggle('hidden');
  });
  btnLanQrClose?.addEventListener('click', () => {
    if (lanQrCard) lanQrCard.classList.add('hidden');
  });

  // ===== PC Offline Wi-Fi Hotspot (Windows Wi-Fi Direct SoftAP) =====
  const hotspotLiveBar = document.getElementById('hotspot-live-bar');
  const hotspotSsidLive = document.getElementById('hotspot-ssid-live');
  const hotspotPassLive = document.getElementById('hotspot-pass-live');
  const hotspotUrlLive = document.getElementById('hotspot-url-live');
  const hotspotQrMini = document.getElementById('hotspot-qr-mini');
  const hotspotDiagLive = document.getElementById('hotspot-diag-live');
  const hotspotDiag = document.getElementById('hotspot-diag');
  const hotspotSub = document.getElementById('hotspot-sub');
  const btnHotspotStart = document.getElementById('btn-hotspot-start');
  const btnHotspotStop = document.getElementById('btn-hotspot-stop');
  const inpHotspotSsid = document.getElementById('inp-hotspot-ssid');
  const inpHotspotPass = document.getElementById('inp-hotspot-pass');
  const chkHotspotCaptive = document.getElementById('chk-hotspot-captive');
  const hotspotQrBox = document.getElementById('hotspot-qr-box');
  const hotspotQrSvg = document.getElementById('hotspot-qr-svg');
  const hotspotUrlText = document.getElementById('hotspot-url-text');
  let lastWifiQrTarget = '';

  function formatKeepAliveDiag(ka) {
    if (!ka) return '';
    if (ka.waitingForIp) {
      return 'รออุปกรณ์เครื่องแรกเกาะ Wi-Fi เพื่อให้ Windows เปิด IP 192.168.137.1 (ระบบจะจับพอร์ต DNS/204 อัตโนมัติทันที)';
    }
    const dnsTxt = ka.dnsActive
      ? (ka.dnsMode === 'ics-hosts' ? 'DNS: พร้อม (ICS Hosts)' : 'DNS: พร้อม (UDP 53)')
      : `DNS: ไม่พร้อม (${ka.dnsError || ka.dnsMode || 'off'})`;
    const httpTxt = ka.httpActive
      ? (ka.captivePopup ? 'Portal มือถือ + TV-Safe 204' : 'โหมดกันทีวีหลุด (Silent 204)')
      : `Port 80: ไม่พร้อม (${ka.httpError || 'off'})`;
    const httpsTxt = ka.httpsRejectActive ? ' · Port 443: Fast-RST' : '';
    const probesTxt = ka.probesServed > 0 ? ` · ตอบเช็กเน็ตแล้ว ${ka.probesServed} ครั้ง` : '';
    return `${dnsTxt} · ${httpTxt}${httpsTxt}${probesTxt}`;
  }

  function updateHotspotUi(h) {
    if (!h) return;
    const running = h.status === 'running';
    const starting = h.status === 'starting';

    if (inpHotspotSsid && document.activeElement !== inpHotspotSsid && h.ssid) inpHotspotSsid.value = h.ssid;
    if (inpHotspotPass && document.activeElement !== inpHotspotPass && h.password) inpHotspotPass.value = h.password;
    if (chkHotspotCaptive && document.activeElement !== chkHotspotCaptive) chkHotspotCaptive.checked = Boolean(h.captivePopup);

    if (btnHotspotStart) btnHotspotStart.classList.toggle('hidden', running || starting);
    if (btnHotspotStop) btnHotspotStop.classList.toggle('hidden', !(running || starting));

    if (hotspotSub) {
      if (running) hotspotSub.textContent = `กำลังปล่อย Wi-Fi "${h.ssid}" — ให้ TV เกาะ Wi-Fi นี้แล้วเปิด ${h.url}`;
      else if (starting) hotspotSub.textContent = 'กำลังเปิดการ์ด Wi-Fi Direct SoftAP...';
      else if (h.error) hotspotSub.textContent = `ผิดพลาด: ${h.error}`;
      else hotspotSub.textContent = 'ใช้ Wi-Fi Direct SoftAP ปล่อย Wi-Fi ให้ TV เกาะตรงได้แม้โน้ตบุ๊กไม่มีเน็ตเลย (ไม่ติด Client Isolation)';
    }

    const diagText = running ? formatKeepAliveDiag(h.keepAlive) : '';
    if (hotspotDiagLive) hotspotDiagLive.textContent = diagText;
    if (hotspotDiag) hotspotDiag.textContent = diagText;

    if (hotspotLiveBar) hotspotLiveBar.classList.toggle('hidden', !(running || starting));
    if (hotspotQrBox) hotspotQrBox.classList.toggle('hidden', !running);

    if (running) {
      if (hotspotSsidLive) hotspotSsidLive.textContent = h.ssid;
      if (hotspotPassLive) hotspotPassLive.textContent = h.password;
      if (hotspotUrlLive) hotspotUrlLive.textContent = h.url || 'http://192.168.137.1:8090';
      if (hotspotUrlText) hotspotUrlText.textContent = h.url || 'http://192.168.137.1:8090';
      if (h.wifiQr && h.wifiQr !== lastWifiQrTarget && typeof window.renderQrSvg === 'function') {
        lastWifiQrTarget = h.wifiQr;
        if (hotspotQrSvg) hotspotQrSvg.innerHTML = window.renderQrSvg(h.wifiQr, 132);
        if (hotspotQrMini) hotspotQrMini.innerHTML = window.renderQrSvg(h.wifiQr, 64);
      }
    }
  }

  async function startHotspotAction() {
    const ssid = (inpHotspotSsid && inpHotspotSsid.value.trim()) || 'LAN-Extend-TV';
    const password = (inpHotspotPass && inpHotspotPass.value.trim()) || '12345678';
    const captivePopup = chkHotspotCaptive ? chkHotspotCaptive.checked : false;
    if (password.length < 8) {
      toast('รหัสผ่าน Wi-Fi ต้องมีอย่างน้อย 8 ตัวอักษร', true);
      return;
    }
    toast('กำลังเปิด PC Offline Wi-Fi Hotspot...');
    const res = await apiPost('/api/hotspot/start', { ssid, password, captivePopup });
    toast(res.ok ? `เปิด Wi-Fi "${ssid}" แล้ว (ไม่ต้องมีเน็ต)` : ((res.hotspot && res.hotspot.error) || 'เปิด Hotspot ไม่สำเร็จ'), !res.ok);
    refreshStatus();
  }

  chkHotspotCaptive?.addEventListener('change', async () => {
    const enabled = chkHotspotCaptive.checked;
    await apiPost('/api/hotspot/settings', { captivePopup: enabled });
    toast(enabled ? 'เปิดเด้งหน้าเว็บอัตโนมัติบนมือถือแล้ว (Android TV ยังคงได้รับ Silent 204)' : 'เปิดโหมดกันทีวีหลุด (Silent 204 ทุกเครื่อง)');
    refreshStatus();
  });

  async function stopHotspotAction() {
    await apiPost('/api/hotspot/stop');
    toast('ปิด PC Offline Wi-Fi Hotspot แล้ว');
    refreshStatus();
  }

  btnHotspotStart?.addEventListener('click', startHotspotAction);
  btnHotspotStop?.addEventListener('click', stopHotspotAction);
  document.getElementById('btn-hotspot-stop-live')?.addEventListener('click', stopHotspotAction);
  document.getElementById('btn-hotspot-copy-live')?.addEventListener('click', () => {
    const url = (lastState && lastState.hotspot && lastState.hotspot.url) || 'http://192.168.137.1:8090';
    if (navigator.clipboard) navigator.clipboard.writeText(url).catch(() => {});
    toast(`คัดลอกลิงก์ ${url} แล้ว`);
  });

  // ===== Actions =====
  async function applyVddCount(count, autoAssign = false) {
    toast(`กำลังตั้งจอเสมือนเป็น ${count} จอ...`);
    const res = await apiPost('/api/vdd/set-count', { count, autoAssign });
    if (res.ok) {
      const rNote = res.rescued > 0 ? ` (ดึงกลับ ${res.rescued} หน้าต่าง)` : '';
      toast(`ตั้งจอเสมือน ${res.count} จอเรียบร้อย${rNote}`);
    } else {
      toast(res.error || 'ปรับจอเสมือนไม่สำเร็จ', true);
    }
    renderedSignature = '';
    refreshStatus();
  }

  btnAddTv.addEventListener('click', async () => {
    toast('กำลังเพิ่มจอ TV...');
    const res = await apiPost('/api/screens', { enabled: true });
    if (!res.ok) toast(res.error || 'เพิ่มจอ TV ไม่สำเร็จ', true);
    renderedSignature = '';
    refreshStatus(true);
  });

  btnVddSync.addEventListener('click', () => {
    const n = lastState && lastState.screens ? lastState.screens.length : 3;
    applyVddCount(n, true);
  });

  btnVddRescue.addEventListener('click', async () => {
    const res = await apiPost('/api/vdd/rescue');
    if (!res.ok) {
      toast(res.error || 'ดึงหน้าต่างกลับไม่สำเร็จ', true);
      return;
    }
    toast(res.rescued > 0 ? `ดึงโปรแกรมกลับจอหลัก ${res.rescued} หน้าต่าง` : 'ไม่มีหน้าต่างค้างบนจอเสมือน');
  });

  btnVddClear.addEventListener('click', () => applyVddCount(0, false));

  function getCurrentVddCount() {
    if (lastState && lastState.vdd && Number.isFinite(Number(lastState.vdd.configuredCount))) {
      return Math.max(0, Number(lastState.vdd.configuredCount));
    }
    return lastState && Array.isArray(lastState.displays)
      ? lastState.displays.filter((d) => !d.primary).length
      : 0;
  }

  btnVddAdd.addEventListener('click', () => {
    const cur = getCurrentVddCount();
    applyVddCount(Math.min(10, cur + 1), false);
  });

  btnVddSub.addEventListener('click', () => {
    const cur = getCurrentVddCount();
    applyVddCount(Math.max(0, cur - 1), false);
  });

  btnRefreshDisplays.addEventListener('click', async () => {
    const res = await apiPost('/api/displays/refresh');
    renderedSignature = '';
    toast(res.ok ? 'รีเฟรชรายการจอแล้ว' : (res.error || 'รีเฟรชรายการจอไม่สำเร็จ'), !res.ok);
    refreshStatus(true);
  });

  btnScanTvs.addEventListener('click', async () => {
    btnScanTvs.disabled = true;
    toast('กำลังสแกนหา TV ในวงแลน...');
    try {
      const res = await apiPost('/api/tvs/scan');
      if (res.ok) {
        renderCastLists(res.browserTvs, res.discoveredTvs, (lastState && lastState.screens) || [], (lastState && lastState.runtimeMode) || 'extend');
        toast(`พบ TV เปิดเว็บ ${res.browserTvs.length} เครื่อง · วงแลน ${res.discoveredTvs.length} เครื่อง`);
      } else {
        toast(res.error || 'สแกนไม่สำเร็จ', true);
      }
    } finally {
      btnScanTvs.disabled = false;
    }
  });

  btnSaveGlobal.addEventListener('click', async () => {
    const res = await apiPost('/api/settings/global', {
      encoder: selEncoder.value,
      videoCodec: selVideoCodec ? selVideoCodec.value : 'h264',
      h264Profile: selProfile.value,
      networkMode: selNetMode.value,
      autoQuality: chkAutoQuality.checked,
      onDemandEncoding: chkOnDemand.checked,
    });
    toast(res.ok ? 'บันทึกการตั้งค่ารวมแล้ว' : (res.error || 'บันทึกการตั้งค่ารวมไม่สำเร็จ'), !res.ok);
    refreshStatus(true);
  });

  if (selVideoCodec) {
    selVideoCodec.addEventListener('change', async () => {
      const res = await apiPost('/api/settings/global', { videoCodec: selVideoCodec.value });
      toast(res.ok ? `เปลี่ยน Video Codec เป็น ${selVideoCodec.value.toUpperCase()} แล้ว` : (res.error || 'อัปเดตไม่สำเร็จ'), !res.ok);
      refreshStatus(true);
    });
  }

  chkAutoQuality.addEventListener('change', async () => {
    const res = await apiPost('/api/settings/global', { autoQuality: chkAutoQuality.checked });
    toast(res.ok ? (chkAutoQuality.checked ? 'เปิดปรับคุณภาพ Auto แล้ว' : 'เปลี่ยนเป็นโหมด Manual แล้ว') : (res.error || 'บันทึกไม่สำเร็จ'), !res.ok);
    refreshStatus(true);
  });

  chkOnDemand.addEventListener('change', async () => {
    const res = await apiPost('/api/settings/global', { onDemandEncoding: chkOnDemand.checked });
    toast(res.ok ? (chkOnDemand.checked ? 'เปิดโหมด On-Demand แล้ว' : 'เปิดสตรีมตลอดเวลาแล้ว') : (res.error || 'บันทึกไม่สำเร็จ'), !res.ok);
    refreshStatus(true);
  });

  selNetMode.addEventListener('change', async () => {
    const res = await apiPost('/api/settings/global', { networkMode: selNetMode.value });
    toast(res.ok ? 'อัปเดตโหมดเครือข่ายแล้ว' : (res.error || 'อัปเดตไม่สำเร็จ'), !res.ok);
    refreshStatus(true);
  });

  document.getElementById('btn-event-mode')?.addEventListener('click', async () => {
    const isCurrentlyEvent = lastState && lastState.networkMode === 'event';
    const nextMode = isCurrentlyEvent ? 'auto' : 'event';
    const payload = isCurrentlyEvent
      ? { networkMode: 'auto' }
      : { networkMode: 'event', autoQuality: true, h264Profile: 'high' };
    const res = await apiPost('/api/settings/global', payload);
    toast(
      res.ok
        ? (isCurrentlyEvent ? 'ปิดโหมดอีเวนต์ (กลับสู่โหมดอัตโนมัติ) แล้ว' : 'เปิดโหมดอีเวนต์แล้ว (1080p60 High VBR · กินเน็ตต่ำมาก)')
        : (res.error || 'สลับโหมดอีเวนต์ไม่สำเร็จ'),
      !res.ok
    );
    refreshStatus(true);
  });

  if (chkMuteHostSpeaker) {
    chkMuteHostSpeaker.addEventListener('change', async () => {
      const mute = chkMuteHostSpeaker.checked;
      const res = await apiPost('/api/settings/audio', { muteHostSpeaker: mute });
      if (res.ok) {
        toast(mute ? `ตัดเสียงลำโพง PC แล้ว (ส่งผ่าน ${res.routedTo} ไปยัง TV)` : 'คืนเสียงกลับลำโพง PC แล้ว');
      } else {
        chkMuteHostSpeaker.checked = !mute;
        toast(res.error || 'สลับอุปกรณ์เสียงไม่สำเร็จ', true);
      }
      refreshStatus(true);
    });
  }

  btnSaveAudio.addEventListener('click', async () => {
    const res = await apiPost('/api/settings/audio', {
      enabled: selAudioEnabled.value === 'true',
      device: selAudioDevice.value,
    });
    toast(res.ok ? 'บันทึกการตั้งค่าเสียงแล้ว' : (res.error || 'บันทึกการตั้งค่าเสียงไม่สำเร็จ'), !res.ok);
    refreshStatus(true);
  });

  if (selStartupVdd) {
    selStartupVdd.addEventListener('change', async () => {
      const count = Number(selStartupVdd.value) || 0;
      const res = await apiPost('/api/vdd/settings', { startupVirtualCount: count });
      toast(res.ok ? (count > 0 ? `ตั้งค่าสร้างจอเสมือนเริ่มต้น ${count} จอตอนเปิดระบบแล้ว` : 'ปิดการสร้างจอเสมือนอัตโนมัติตอนเปิดระบบแล้ว') : (res.error || 'บันทึกไม่สำเร็จ'), !res.ok);
    });
  }

  chkAutoSyncVdd.addEventListener('change', async () => {
    const res = await apiPost('/api/vdd/settings', { autoSyncVdd: chkAutoSyncVdd.checked });
    if (!res.ok) toast(res.error || 'บันทึกไม่สำเร็จ', true);
  });

  chkAutoCleanupVdd.addEventListener('change', async () => {
    const res = await apiPost('/api/vdd/settings', { autoCleanupVddOnExit: chkAutoCleanupVdd.checked });
    if (!res.ok) toast(res.error || 'บันทึกไม่สำเร็จ', true);
  });

  document.querySelectorAll('.preset-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!lastState) return;
      const w = Number(btn.dataset.w);
      const h = Number(btn.dataset.h);
      const fps = Number(btn.dataset.fps);
      const br = clampBitrateKbps(btn.dataset.br, 6000);
      let hadError = false;
      if (lastState.runtimeMode !== 'duplicate') {
        for (const s of (lastState.screens || [])) {
          const r = await apiPost(`/api/screens/${s.id}`, { width: w, height: h, fps, bitrateKbps: br, manualQuality: true, enabled: s.enabled });
          if (!r.ok) hadError = true;
        }
      }
      if (lastState.duplicate && (lastState.runtimeMode === 'duplicate' || lastState.duplicate.enabled)) {
        const r = await apiPost('/api/duplicate', { width: w, height: h, fps, bitrateKbps: br, manualQuality: true, enabled: lastState.duplicate.enabled });
        if (!r.ok) hadError = true;
      }
      renderedSignature = '';
      toast(hadError ? 'บางจอไม่สามารถบันทึก Preset ได้' : `ตั้งทุกจอเป็น ${w}×${h}@${fps} (${(br / 1000).toFixed(1)}M) แล้ว`, hadError);
      refreshStatus(true);
    });
  });

  btnShutdownAll.addEventListener('click', async () => {
    if (!confirm('ปิดระบบ, ดึงโปรแกรมทั้งหมดกลับจอหลัก และลบจอเสมือนทั้งหมดใช่ไหม?')) return;
    toast('กำลังดึงโปรแกรมกลับจอหลักและปิดระบบ...');
    try { await apiPost('/api/system/shutdown'); } catch {}
    stEngine.className = 'status-item';
  });

  refreshStatus();
  setInterval(() => {
    if (!document.hidden) refreshStatus();
  }, 2000);
})();
