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
  let renderedSignature = '';
  const openDrawers = new Set();
  let toastTimer = null;

  function toast(msg, isErr = false) {
    toastEl.textContent = msg;
    toastEl.className = isErr ? 'toast err' : 'toast';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 3000);
  }

  async function apiPost(url, body = {}) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return { ok: false, error: text || `HTTP ${res.status}` };
    }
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
  function renderDisplays(displays) {
    const extCount = displays.filter((d) => !d.primary).length;
    displaySummary.textContent = `จอภาพทั้งหมด ${displays.length} จอ (จอหลัก 1 · จอเสมือน ${extCount})`;

    if (!displayList) return;
    if (!displays.length) {
      displayList.innerHTML = '<div class="empty-state">ไม่พบจอภาพ</div>';
      return;
    }
    displayList.innerHTML = displays
      .map(
        (d) => `
      <div class="list-item">
        <div class="list-item-row">
          <span><strong>[${d.index}]</strong> ${d.label}</span>
          <span class="mono muted">${d.deviceName}</span>
        </div>
      </div>`
      )
      .join('');
  }

  // ===== Cast Lists (Cast Tab) =====
  function renderCastLists(browserTvs, discoveredTvs, screens, runtimeMode = 'extend') {
    const totalTvs = (browserTvs ? browserTvs.length : 0) + (discoveredTvs ? discoveredTvs.length : 0);
    tabTvCount.textContent = String(totalTvs);

    if (browserTvList) {
      if (!browserTvs || browserTvs.length === 0) {
        browserTvList.innerHTML = '<div class="empty-state">ยังไม่มีทีวีเปิดหน้าเว็บ (เมื่อทีวีเปิดลิงก์หลักจะปรากฏที่นี่ทันที)</div>';
      } else {
        browserTvList.innerHTML = browserTvs
          .map((tv) => {
            const extBtns = runtimeMode === 'duplicate'
              ? ''
              : screens
                  .map((s) => `<button class="btn sm push-cast-btn ${tv.currentScreen === s.id ? 'primary' : 'ghost'}" data-sid="${tv.sessionId}" data-screen="${s.id}">${s.id.toUpperCase()}</button>`)
                  .join('');
            const dupBtn = `<button class="btn sm push-cast-btn ${tv.currentScreen === 'mirror' ? 'primary' : 'ghost'}" data-sid="${tv.sessionId}" data-screen="mirror">Duplicate</button>`;
            const curLabel = tv.currentScreen === 'mirror'
              ? 'กำลังเปิด DUPLICATE'
              : tv.currentScreen
              ? `กำลังเปิด ${tv.currentScreen.toUpperCase()}`
              : 'สแตนด์บาย';
            return `
            <div class="list-item">
              <div class="list-item-row">
                <strong>${tv.deviceLabel} <span class="mono muted">${tv.ip}</span></strong>
                <span class="muted">${curLabel}</span>
              </div>
              <div class="btn-row">
                ${dupBtn}
                ${extBtns}
                <button class="btn sm danger-ghost push-cast-btn" data-sid="${tv.sessionId}" data-screen="">หยุด</button>
              </div>
            </div>`;
          })
          .join('');

        browserTvList.querySelectorAll('.push-cast-btn').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const res = await apiPost('/api/tvs/push-cast', {
              sessionId: btn.dataset.sid,
              screenId: btn.dataset.screen || null,
            });
            toast(res.ok ? (btn.dataset.screen ? `สั่งแสดง ${btn.dataset.screen.toUpperCase()} บนทีวีแล้ว` : 'หยุดการ Cast แล้ว') : (res.error || 'สั่งงานไม่สำเร็จ'), !res.ok);
            refreshStatus();
          });
        });
      }
    }

    if (lanTvList) {
      if (!discoveredTvs || discoveredTvs.length === 0) {
        lanTvList.innerHTML = '<div class="empty-state">กด "สแกนหา TV ในวงแลน" เพื่อค้นหา Android TV / Smart TV</div>';
      } else {
        lanTvList.innerHTML = discoveredTvs
          .map((tv) => {
            const protos = (tv.protocols || []).join(' · ').toUpperCase() || 'LAN';
            const ctrl = tv.canDlnaCast
              ? `<div class="btn-row">${screens
                  .map((s) => `<button class="btn sm ghost dlna-cast-btn" data-ip="${tv.ip}" data-screen="${s.id}">Cast ${s.id.toUpperCase()}</button>`)
                  .join('')}<button class="btn sm danger-ghost dlna-cast-btn" data-ip="${tv.ip}" data-screen="">หยุด</button></div>`
              : `<div class="muted">${protos} — เปิด Browser บนทีวีเข้าลิงก์หลักเพื่อควบคุมผ่าน Offline Push-Cast</div>`;
            return `
            <div class="list-item">
              <div class="list-item-row">
                <strong>${tv.name}</strong>
                <span class="mono muted">${tv.ip} · ${tv.model}</span>
              </div>
              ${ctrl}
            </div>`;
          })
          .join('');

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

  // ===== TV Screen Cards (Minimal Progressive Disclosure) =====
  function readCardConfig(screenId, enabled, forceManual = false) {
    const [w, h] = document.getElementById(`res-${screenId}`).value.split('x').map(Number);
    const body = {
      name: document.getElementById(`name-${screenId}`).value,
      displayIndex: Number(document.getElementById(`disp-${screenId}`).value),
      captureMode: document.getElementById(`cap-${screenId}`).value,
      enabled,
    };
    if (forceManual) {
      body.width = w;
      body.height = h;
      body.fps = Number(document.getElementById(`fps-${screenId}`).value);
      body.bitrateKbps = Number(document.getElementById(`br-${screenId}`).value);
      body.manualQuality = true;
    }
    return body;
  }

  function buildScreenCards(screens, displays) {
    tabScreenCount.textContent = String(screens.length);
    const displayOpts = displays.map((d) => `<option value="${d.index}">${d.index}: ${d.label}</option>`).join('');

    screensGrid.innerHTML = screens
      .map((s) => {
        const isOpen = openDrawers.has(s.id);
        return `
        <article class="screen-card" data-screen="${s.id}">
          <div class="screen-head">
            <div class="screen-id-group">
              <span class="screen-title">${s.id.toUpperCase()}</span>
              <span class="muted" id="subtitle-${s.id}">${s.name !== s.id.toUpperCase() ? s.name : ''}</span>
            </div>
            <span class="state-pill" id="status-${s.id}"><i class="dot"></i><span>...</span></span>
          </div>

          <div class="screen-meta-bar mono" id="metrics-${s.id}">กำลังโหลด...</div>
          <div id="err-${s.id}" class="error-box hidden"></div>

          <div class="field-row">
            <span class="field-label">จอต้นทาง (Windows Display)</span>
            <select class="input" id="disp-${s.id}">${displayOpts}</select>
          </div>

          <div class="viewer-row">
            <span id="lock-info-${s.id}">ว่าง</span>
            <button class="btn sm ghost hidden" id="btn-unlock-${s.id}">ปลดล็อก</button>
          </div>

          <div class="viewer-row" id="audio-row-${s.id}" style="font-size:12px;">
            <span class="muted" id="audio-info-${s.id}">เสียงจอนี้: รอสตรีม</span>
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
                <input class="input" type="text" id="name-${s.id}" value="${s.name}">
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
              <input class="input mono" type="number" id="br-${s.id}" min="1500" max="40000" step="500" value="${s.bitrateKbps}">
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
      dispEl.value = String(s.displayIndex);
      document.getElementById(`cap-${s.id}`).value = s.captureMode || 'auto';
      document.getElementById(`res-${s.id}`).value = `${s.width}x${s.height}`;
      document.getElementById(`fps-${s.id}`).value = String(s.fps);

      dispEl.addEventListener('change', async () => {
        const cur = lastState && lastState.screens.find((x) => x.id === s.id);
        await apiPost(`/api/screens/${s.id}`, readCardConfig(s.id, cur ? cur.enabled : true, false));
        toast(`เปลี่ยนจอต้นทางของ ${s.id.toUpperCase()} แล้ว`);
        refreshStatus();
      });

      document.getElementById(`btn-start-${s.id}`).addEventListener('click', async () => {
        await apiPost(`/api/screens/${s.id}`, readCardConfig(s.id, true, false));
        toast(`เปิดสตรีม ${s.id.toUpperCase()} แล้ว`);
        refreshStatus();
      });

      document.getElementById(`btn-stop-${s.id}`).addEventListener('click', async () => {
        await apiPost(`/api/screens/${s.id}/stop`);
        toast(`หยุด ${s.id.toUpperCase()} แล้ว`);
        refreshStatus();
      });

      document.getElementById(`btn-browser-${s.id}`).addEventListener('click', async () => {
        const res = await apiPost(`/api/screens/${s.id}/open-browser`);
        if (res.ok) toast(`เปิด ${res.browser} แยกเสียงบน ${s.id.toUpperCase()} แล้ว`);
        else toast(res.error || 'เปิดเบราว์เซอร์ไม่สำเร็จ', true);
      });

      document.getElementById(`btn-unlock-${s.id}`).addEventListener('click', async () => {
        await apiPost(`/api/locks/${s.id}/force-unlock`);
        toast(`ปลดล็อก ${s.id.toUpperCase()} แล้ว`);
        refreshStatus();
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
        await apiPost(`/api/screens/${s.id}`, readCardConfig(s.id, true, true));
        toast(`บันทึกค่าละเอียดของ ${s.id.toUpperCase()} แล้ว`);
        refreshStatus();
      });

      document.getElementById(`btn-auto-qual-${s.id}`).addEventListener('click', async () => {
        await apiPost(`/api/screens/${s.id}`, { manualQuality: false, enabled: true });
        toast(`${s.id.toUpperCase()} กลับไปใช้โหมด Auto แล้ว`);
        refreshStatus();
      });

      const delEl = document.getElementById(`btn-del-${s.id}`);
      if (delEl) {
        delEl.addEventListener('click', async () => {
          await fetch(`/api/screens/${s.id}`, { method: 'DELETE' });
          openDrawers.delete(s.id);
          renderedSignature = '';
          toast(`ลบ ${s.id.toUpperCase()} แล้ว`);
          refreshStatus();
        });
      }
    });

    renderedSignature = screens.map((s) => s.id).join(',');
  }

  function updateCardsLive(screens, displays) {
    screens.forEach((s) => {
      const dispSel = document.getElementById(`disp-${s.id}`);
      if (dispSel) {
        if (dispSel.options.length !== displays.length) {
          dispSel.innerHTML = displays.map((d) => `<option value="${d.index}">${d.index}: ${d.label}</option>`).join('');
        }
        if (document.activeElement !== dispSel) {
          dispSel.value = String(s.displayIndex);
        }
      }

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
        mEl.innerHTML = `<span>${modeTag} · ${w}×${h}@${f} · ${br}M</span><span>${s.captureBackend || s.encoder || '-'}</span>`;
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
          lockInfo.innerHTML = `<span class="viewer-locked">ล็อกโดย ${s.lock.deviceLabel} (${s.lock.clientIp})</span>`;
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
  async function refreshStatus() {
    try {
      const res = await fetch('/api/status', { cache: 'no-store' });
      const data = await res.json();
      lastState = data;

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
        if (selAudioDevice.options.length <= 1 && data.audio.devices) {
          const opts = [{ id: 'default', name: 'อุปกรณ์เสียงหลัก (Default)' }, ...data.audio.devices];
          selAudioDevice.innerHTML = opts.map((d) => `<option value="${d.id}">${d.name}${d.isDefault ? ' (หลัก)' : ''}</option>`).join('');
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

      if (selEncoder.options.length === 0 && data.encoder) {
        const opts = [{ id: 'auto', label: `Auto (${data.encoder.active})` }, ...data.encoder.available];
        selEncoder.innerHTML = opts.map((o) => `<option value="${o.id}">${o.label}</option>`).join('');
      }
      if (document.activeElement !== selEncoder) selEncoder.value = data.encoder.configured || 'auto';
      if (document.activeElement !== selProfile) selProfile.value = data.h264Profile || 'baseline';
      if (document.activeElement !== selNetMode) selNetMode.value = data.networkMode || 'auto';
      if (document.activeElement !== chkAutoQuality) chkAutoQuality.checked = data.autoQuality !== false;
      if (document.activeElement !== chkOnDemand) chkOnDemand.checked = data.onDemandEncoding !== false;

      renderDisplays(data.displays);
      renderCastLists(data.browserTvs, data.discoveredTvs, data.screens, data.runtimeMode);
      updateDuplicateCard(data);
      updateTunnelUi(data.tunnel);
      updateHotspotUi(data.hotspot);

      const sig = data.screens.map((s) => s.id).join(',');
      if (sig !== renderedSignature) {
        buildScreenCards(data.screens, data.displays);
      }
      updateCardsLive(data.screens, data.displays);
    } catch {
      stEngine.className = 'status-item err';
    }
  }

  // ===== Duplicate Broadcast Card & Runtime Mode Controls =====
  const btnModeExtend = document.getElementById('btn-mode-extend');
  const btnModeDup = document.getElementById('btn-mode-dup');
  const extendSection = document.getElementById('extend-section');
  const dupStatus = document.getElementById('dup-status');
  const dupMetrics = document.getElementById('dup-metrics');
  const dupErr = document.getElementById('dup-err');
  const dupDisp = document.getElementById('dup-disp');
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
    if (extendSection) extendSection.classList.toggle('hidden', mode === 'duplicate');
    if (tabScreenCount) {
      tabScreenCount.textContent = mode === 'duplicate' ? 'DUP' : String((data.screens || []).length);
    }

    const dup = data.duplicate;
    const displays = data.displays || [];
    if (!dup) return;

    if (dupDisp) {
      const optsHtml = displays.map((d) => `<option value="${d.index}">${d.index}: ${d.label}</option>`).join('');
      if (dupDisp.dataset.sig !== optsHtml) {
        dupDisp.innerHTML = optsHtml;
        dupDisp.dataset.sig = optsHtml;
      }
      if (document.activeElement !== dupDisp) dupDisp.value = String(dup.displayIndex || 0);
    }
    if (dupAudio && document.activeElement !== dupAudio) dupAudio.value = dup.audioMode || 'system';
    if (dupAllowCtrl && document.activeElement !== dupAllowCtrl) dupAllowCtrl.checked = Boolean(dup.allowControl);
    if (dupRes && document.activeElement !== dupRes) dupRes.value = `${dup.width || 1920}x${dup.height || 1080}`;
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
      dupMetrics.innerHTML = `<span>${modeTag} · ${w}×${h}@${f} · ${br}M · 1-to-Many Broadcast</span><span>${dup.captureBackend || dup.encoder || '-'}</span>`;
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
        ? `<span class="viewer-locked">กำลังแชร์ให้ ${cnt} เครื่องพร้อมกัน</span> · <span class="mono">${mirrorUrl}</span>`
        : `พร้อมแชร์ไม่จำกัดเครื่อง · <span class="mono">${mirrorUrl}</span>`;
    }
  }

  if (btnModeExtend) {
    btnModeExtend.addEventListener('click', async () => {
      if (lastState && lastState.runtimeMode === 'extend') return;
      toast('กำลังสลับเป็นโหมด Extend + Duplicate...');
      const res = await apiPost('/api/mode', { mode: 'extend' });
      toast(res.ok ? 'สลับเป็นโหมด Extend + Duplicate แล้ว' : (res.error || 'สลับโหมดไม่สำเร็จ'), !res.ok);
      renderedSignature = '';
      refreshStatus();
    });
  }

  if (btnModeDup) {
    btnModeDup.addEventListener('click', async () => {
      if (lastState && lastState.runtimeMode === 'duplicate') return;
      toast('กำลังสลับเป็นโหมด Duplicate ล้วน (ปิดจอเสมือน 0 จอ)...');
      const res = await apiPost('/api/mode', { mode: 'duplicate' });
      toast(res.ok ? 'สลับเป็นโหมด Duplicate ล้วนแล้ว (0 จอเสมือน)' : (res.error || 'สลับโหมดไม่สำเร็จ'), !res.ok);
      renderedSignature = '';
      refreshStatus();
    });
  }

  if (dupDisp) {
    dupDisp.addEventListener('change', async () => {
      await apiPost('/api/duplicate', { displayIndex: Number(dupDisp.value), enabled: true });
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
    const [w, h] = dupRes.value.split('x').map(Number);
    await apiPost('/api/duplicate', {
      width: w,
      height: h,
      fps: Number(dupFps.value),
      bitrateKbps: Number(dupBr.value),
      manualQuality: true,
      enabled: true,
    });
    toast('บันทึกค่าละเอียดของ Duplicate แล้ว');
    refreshStatus();
  });

  document.getElementById('btn-dup-auto')?.addEventListener('click', async () => {
    await apiPost('/api/duplicate', { manualQuality: false, enabled: true });
    toast('Duplicate กลับไปใช้โหมด Auto แล้ว');
    refreshStatus();
  });

  // ===== Online Backup (Cloudflare Tunnel) Controls & Offline QR =====
  const tunnelLiveBar = document.getElementById('tunnel-live-bar');
  const tunnelUrlLive = document.getElementById('tunnel-url-live');
  const tunnelPinLive = document.getElementById('tunnel-pin-live');
  const tunnelQrMini = document.getElementById('tunnel-qr-mini');
  const tunnelSub = document.getElementById('tunnel-sub');
  const btnTunnelStart = document.getElementById('btn-tunnel-start');
  const btnTunnelStop = document.getElementById('btn-tunnel-stop');
  const tunnelPinVal = document.getElementById('tunnel-pin-val');
  const chkTunnelPin = document.getElementById('chk-tunnel-pin');
  const tunnelQrBox = document.getElementById('tunnel-qr-box');
  const tunnelQrSvg = document.getElementById('tunnel-qr-svg');
  const tunnelUrlText = document.getElementById('tunnel-url-text');
  let lastQrTarget = '';

  function updateTunnelUi(t) {
    if (!t) return;
    const running = t.status === 'running' && t.url;
    const starting = t.status === 'starting';

    if (tunnelPinVal) tunnelPinVal.textContent = t.pin || '----';
    if (tunnelPinLive) tunnelPinLive.textContent = t.requirePin ? (t.pin || '----') : 'ปิด PIN';
    if (chkTunnelPin && document.activeElement !== chkTunnelPin) chkTunnelPin.checked = t.requirePin !== false;

    if (btnTunnelStart) {
      btnTunnelStart.classList.toggle('hidden', running || starting);
      btnTunnelStart.disabled = !t.available;
    }
    if (btnTunnelStop) btnTunnelStop.classList.toggle('hidden', !(running || starting));

    if (tunnelSub) {
      if (!t.available) tunnelSub.textContent = 'ไม่พบ bin/cloudflared.exe — รัน scripts/download-deps.ps1 เพื่อดาวน์โหลด';
      else if (running) tunnelSub.textContent = 'กำลังทำงาน — เปิดดูผ่านเน็ตภายนอกได้ทันที (โหมด MSE ภาพ+เสียงอัตโนมัติ)';
      else if (starting) tunnelSub.textContent = 'กำลังเชื่อมต่อ Cloudflare Tunnel...';
      else if (t.error) tunnelSub.textContent = `ผิดพลาด: ${t.error}`;
      else tunnelSub.textContent = 'เปิดดูจากเน็ตคนละวง / 4G / 5G ได้โดยไม่ต้องลงแอปบน TV (โหมด MSE ภาพ+เสียง)';
    }

    if (tunnelLiveBar) tunnelLiveBar.classList.toggle('hidden', !(running || starting));
    if (tunnelQrBox) tunnelQrBox.classList.toggle('hidden', !running);

    if (running) {
      if (tunnelUrlLive) tunnelUrlLive.textContent = t.url;
      if (tunnelUrlText) tunnelUrlText.textContent = t.url;
      const qrPayload = t.requirePin && t.pin ? `${t.url}/?pin=${t.pin}` : t.url;
      if (qrPayload !== lastQrTarget && typeof window.renderQrSvg === 'function') {
        lastQrTarget = qrPayload;
        if (tunnelQrSvg) tunnelQrSvg.innerHTML = window.renderQrSvg(qrPayload, 132);
        if (tunnelQrMini) tunnelQrMini.innerHTML = window.renderQrSvg(qrPayload, 64);
      }
    } else if (starting) {
      if (tunnelUrlLive) tunnelUrlLive.textContent = 'กำลังขอ URL จาก Cloudflare...';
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

  btnTunnelStart?.addEventListener('click', startTunnelAction);
  btnTunnelStop?.addEventListener('click', stopTunnelAction);
  document.getElementById('btn-tunnel-stop-live')?.addEventListener('click', stopTunnelAction);
  document.getElementById('btn-tunnel-regen')?.addEventListener('click', regenPinAction);
  document.getElementById('btn-tunnel-regen-live')?.addEventListener('click', regenPinAction);
  document.getElementById('btn-tunnel-copy')?.addEventListener('click', copyTunnelUrl);
  document.getElementById('btn-tunnel-copy-live')?.addEventListener('click', copyTunnelUrl);
  chkTunnelPin?.addEventListener('change', async () => {
    await apiPost('/api/tunnel/pin', { requirePin: chkTunnelPin.checked });
    toast(chkTunnelPin.checked ? 'เปิดบังคับใส่ PIN แล้ว' : 'ปิดการถาม PIN แล้ว');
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
      return 'รออุปกรณ์เครื่องแรกเกาะ Wi-Fi เพื่อให้ Windows เปิด IP 192.168.137.1 (ระบบจะจับพอร์ต DNS/Portal อัตโนมัติทันที)';
    }
    const dnsTxt = ka.dnsActive
      ? (ka.dnsMode === 'ics-hosts' ? 'DNS: พร้อม (ICS Hosts)' : 'DNS: พร้อม (UDP 53)')
      : `DNS: ไม่พร้อม (${ka.dnsError || ka.dnsMode || 'off'})`;
    const httpTxt = ka.httpActive
      ? (ka.captivePopup ? 'Portal: พร้อมเด้งอัตโนมัติ' : 'Keep-Alive: ตอบ 204 ทันที')
      : `Port 80: ไม่พร้อม (${ka.httpError || 'off'})`;
    const httpsTxt = ka.httpsRejectActive ? ' · Port 443: Fast-Reset' : '';
    return `${dnsTxt} · ${httpTxt}${httpsTxt}`;
  }

  function updateHotspotUi(h) {
    if (!h) return;
    const running = h.status === 'running';
    const starting = h.status === 'starting';

    if (inpHotspotSsid && document.activeElement !== inpHotspotSsid && h.ssid) inpHotspotSsid.value = h.ssid;
    if (inpHotspotPass && document.activeElement !== inpHotspotPass && h.password) inpHotspotPass.value = h.password;
    if (chkHotspotCaptive && document.activeElement !== chkHotspotCaptive) chkHotspotCaptive.checked = h.captivePopup !== false;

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
    const captivePopup = chkHotspotCaptive ? chkHotspotCaptive.checked : true;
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
    toast(enabled ? 'เปิดเด้งหน้าเว็บอัตโนมัติ (Captive Portal) แล้ว' : 'ปิด Captive Portal (โหมดตอบ 204 ทันทีอย่างเดียว)');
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
    await apiPost('/api/screens', { enabled: true });
    renderedSignature = '';
    refreshStatus();
  });

  btnVddSync.addEventListener('click', () => {
    const n = lastState && lastState.screens ? lastState.screens.length : 3;
    applyVddCount(n, true);
  });

  btnVddRescue.addEventListener('click', async () => {
    const res = await apiPost('/api/vdd/rescue');
    toast(res.rescued > 0 ? `ดึงโปรแกรมกลับจอหลัก ${res.rescued} หน้าต่าง` : 'ไม่มีหน้าต่างค้างบนจอเสมือน');
  });

  btnVddClear.addEventListener('click', () => applyVddCount(0, false));

  btnVddAdd.addEventListener('click', () => {
    const cur = lastState ? lastState.displays.filter((d) => !d.primary).length : 0;
    applyVddCount(Math.min(10, cur + 1), false);
  });

  btnVddSub.addEventListener('click', () => {
    const cur = lastState ? lastState.displays.filter((d) => !d.primary).length : 0;
    applyVddCount(Math.max(0, cur - 1), false);
  });

  btnRefreshDisplays.addEventListener('click', async () => {
    await apiPost('/api/displays/refresh');
    renderedSignature = '';
    toast('รีเฟรชรายการจอแล้ว');
    refreshStatus();
  });

  btnScanTvs.addEventListener('click', async () => {
    btnScanTvs.disabled = true;
    toast('กำลังสแกนหา TV ในวงแลน...');
    try {
      const res = await apiPost('/api/tvs/scan');
      if (res.ok) {
        renderCastLists(res.browserTvs, res.discoveredTvs, (lastState && lastState.screens) || []);
        toast(`พบ TV เปิดเว็บ ${res.browserTvs.length} เครื่อง · วงแลน ${res.discoveredTvs.length} เครื่อง`);
      } else {
        toast(res.error || 'สแกนไม่สำเร็จ', true);
      }
    } finally {
      btnScanTvs.disabled = false;
    }
  });

  btnSaveGlobal.addEventListener('click', async () => {
    await apiPost('/api/settings/global', {
      encoder: selEncoder.value,
      h264Profile: selProfile.value,
      networkMode: selNetMode.value,
      autoQuality: chkAutoQuality.checked,
      onDemandEncoding: chkOnDemand.checked,
    });
    toast('บันทึกการตั้งค่ารวมแล้ว');
    refreshStatus();
  });

  chkAutoQuality.addEventListener('change', async () => {
    await apiPost('/api/settings/global', { autoQuality: chkAutoQuality.checked });
    toast(chkAutoQuality.checked ? 'เปิดปรับคุณภาพ Auto แล้ว' : 'เปลี่ยนเป็นโหมด Manual แล้ว');
    refreshStatus();
  });

  chkOnDemand.addEventListener('change', async () => {
    await apiPost('/api/settings/global', { onDemandEncoding: chkOnDemand.checked });
    toast(chkOnDemand.checked ? 'เปิดโหมด On-Demand แล้ว' : 'เปิดสตรีมตลอดเวลาแล้ว');
    refreshStatus();
  });

  selNetMode.addEventListener('change', async () => {
    await apiPost('/api/settings/global', { networkMode: selNetMode.value });
    toast('อัปเดตโหมดเครือข่ายแล้ว');
    refreshStatus();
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
      refreshStatus();
    });
  }

  btnSaveAudio.addEventListener('click', async () => {
    await apiPost('/api/settings/audio', {
      enabled: selAudioEnabled.value === 'true',
      device: selAudioDevice.value,
    });
    toast('บันทึกการตั้งค่าเสียงแล้ว');
    refreshStatus();
  });

  if (selStartupVdd) {
    selStartupVdd.addEventListener('change', async () => {
      const count = Number(selStartupVdd.value) || 0;
      await apiPost('/api/vdd/settings', { startupVirtualCount: count });
      toast(count > 0 ? `ตั้งค่าสร้างจอเสมือนเริ่มต้น ${count} จอตอนเปิดระบบแล้ว` : 'ปิดการสร้างจอเสมือนอัตโนมัติตอนเปิดระบบแล้ว');
    });
  }

  chkAutoSyncVdd.addEventListener('change', async () => {
    await apiPost('/api/vdd/settings', { autoSyncVdd: chkAutoSyncVdd.checked });
  });

  chkAutoCleanupVdd.addEventListener('change', async () => {
    await apiPost('/api/vdd/settings', { autoCleanupVddOnExit: chkAutoCleanupVdd.checked });
  });

  document.querySelectorAll('.preset-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!lastState) return;
      const w = Number(btn.dataset.w);
      const h = Number(btn.dataset.h);
      const fps = Number(btn.dataset.fps);
      const br = Number(btn.dataset.br);
      for (const s of lastState.screens) {
        await apiPost(`/api/screens/${s.id}`, { width: w, height: h, fps, bitrateKbps: br, manualQuality: true, enabled: s.enabled });
      }
      renderedSignature = '';
      toast(`ตั้งทุกจอเป็น ${w}×${h}@${fps} (${(br / 1000).toFixed(1)}M) แล้ว`);
      refreshStatus();
    });
  });

  btnShutdownAll.addEventListener('click', async () => {
    if (!confirm('ปิดระบบ, ดึงโปรแกรมทั้งหมดกลับจอหลัก และลบจอเสมือนทั้งหมดใช่ไหม?')) return;
    toast('กำลังดึงโปรแกรมกลับจอหลักและปิดระบบ...');
    try { await apiPost('/api/system/shutdown'); } catch {}
    stEngine.className = 'status-item';
  });

  refreshStatus();
  setInterval(refreshStatus, 2000);
})();
