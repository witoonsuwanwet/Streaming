'use strict';

/**
 * Manages exclusive per-tab screen locks so each TV / browser tab owns a distinct screen
 * until it explicitly leaves, closes its tab/WebSocket, or misses heartbeats (> TTL).
 */
class SessionLockManager {
  constructor({ ttlMs = 30000 } = {}) {
    this.ttlMs = ttlMs;
    this.locks = new Map(); // screenId -> { screenId, sessionId, clientIp, deviceLabel, acquiredAt, lastSeen }
    this.forceUnlocked = new Set(); // tracks Admin explicit force-unlock so client distinguishes it from Wi-Fi hiccup TTL expiry
  }

  purgeExpired() {
    const now = Date.now();
    for (const [screenId, lock] of this.locks.entries()) {
      if (now - lock.lastSeen > this.ttlMs) {
        this.locks.delete(screenId);
      }
    }
  }

  _formatLock(lock, now = Date.now()) {
    return {
      screenId: lock.screenId,
      sessionId: lock.sessionId,
      clientIp: lock.clientIp,
      deviceLabel: lock.deviceLabel,
      uptimeSec: Math.floor((now - lock.acquiredAt) / 1000),
    };
  }

  getLock(screenId) {
    this.purgeExpired();
    const lock = this.locks.get(screenId);
    if (!lock) return null;
    return this._formatLock(lock);
  }

  getAllLocks() {
    this.purgeExpired();
    const now = Date.now();
    const out = {};
    for (const [screenId, lock] of this.locks.entries()) {
      out[screenId] = this._formatLock(lock, now);
    }
    return out;
  }

  acquire(screenId, { sessionId, clientIp = 'unknown', deviceLabel = 'Browser' }) {
    this.purgeExpired();
    if (!sessionId) {
      return { ok: false, reason: 'missing_session_id' };
    }

    const existing = this.locks.get(screenId);
    if (existing && existing.sessionId !== sessionId) {
      return {
        ok: false,
        reason: 'locked',
        lock: this.getLock(screenId),
      };
    }

    // Release any other screen held by this exact same tab sessionId
    for (const [otherId, lock] of this.locks.entries()) {
      if (otherId !== screenId && lock.sessionId === sessionId) {
        this.locks.delete(otherId);
      }
    }

    const now = Date.now();
    this.forceUnlocked.delete(screenId);
    if (existing && existing.sessionId === sessionId) {
      existing.lastSeen = now;
      existing.clientIp = clientIp || existing.clientIp;
      if (deviceLabel) existing.deviceLabel = deviceLabel;
    } else {
      this.locks.set(screenId, {
        screenId,
        sessionId,
        clientIp,
        deviceLabel,
        acquiredAt: now,
        lastSeen: now,
      });
    }

    return { ok: true, lock: this.getLock(screenId) };
  }

  heartbeat(screenId, sessionId) {
    this.purgeExpired();
    const existing = this.locks.get(screenId);
    if (!existing) {
      if (this.forceUnlocked.has(screenId)) {
        return { ok: false, reason: 'force_unlocked' };
      }
      return { ok: false, reason: 'not_locked' };
    }
    if (existing.sessionId !== sessionId) {
      return { ok: false, reason: 'owned_by_other', lock: this.getLock(screenId) };
    }
    existing.lastSeen = Date.now();
    return { ok: true, lock: this.getLock(screenId) };
  }

  releaseBySession(sessionId, screenId = null) {
    if (!sessionId) return false;
    let released = false;
    for (const [id, lock] of this.locks.entries()) {
      if (lock.sessionId === sessionId && (!screenId || screenId === id)) {
        this.locks.delete(id);
        released = true;
      }
    }
    return released;
  }

  forceUnlock(screenId) {
    this.forceUnlocked.add(screenId);
    return this.locks.delete(screenId);
  }

  cleanupScreen(screenId) {
    this.forceUnlocked.delete(screenId);
    this.locks.delete(screenId);
  }

  isOwner(screenId, sessionId) {
    this.purgeExpired();
    const existing = this.locks.get(screenId);
    if (!existing) return false;
    return Boolean(sessionId && existing.sessionId === sessionId);
  }
}

module.exports = SessionLockManager;
