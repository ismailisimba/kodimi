import crypto from 'node:crypto';
import { watchSessionsDB } from '../db/database.js';

/**
 * Coalesces high-frequency HLS/transcode IPTV stream requests into lightweight
 * per-(profile, channel) watch sessions so MongoDB only receives one write on
 * session start, at most one heartbeat write per minute while watching, and one
 * final flush when an explicit stream ends.
 */
export function createIptvWatchTracker({
  persistFn = (doc) => watchSessionsDB.upsertSession(doc),
  nowFn = () => Date.now(),
  idleMs = 5 * 60 * 1000,
  persistThrottleMs = 60 * 1000,
  maxActiveEntries = 500,
} = {}) {
  const active = new Map(); // `${profileId}::${channelId}` -> session state

  function pruneStale(now) {
    if (active.size < maxActiveEntries) return;
    for (const [k, entry] of active.entries()) {
      if (now - entry.lastSeenMs > idleMs) active.delete(k);
    }
    if (active.size > maxActiveEntries) {
      const oldest = [...active.entries()].sort((a, b) => a[1].lastSeenMs - b[1].lastSeenMs);
      for (let i = 0; i < oldest.length - Math.floor(maxActiveEntries / 2); i++) {
        active.delete(oldest[i][0]);
      }
    }
  }

  function toDoc(entry, ended = false) {
    return {
      session_id: entry.sessionId,
      profile_id: entry.profileId,
      kind: 'iptv',
      channel_id: entry.channelId,
      channel_name: entry.channelName,
      category: entry.category,
      country: entry.country,
      mode: entry.mode,
      started_at: new Date(entry.startedMs),
      last_seen_at: new Date(entry.lastSeenMs),
      duration_sec: Math.max(0, Math.round((entry.lastSeenMs - entry.startedMs) / 1000)),
      ended: Boolean(ended),
    };
  }

  function flush(doc) {
    try {
      const res = persistFn(doc);
      if (res && typeof res.catch === 'function') res.catch(() => {});
    } catch {
      // Never allow telemetry failure to interrupt live streaming
    }
  }

  function recordTune({
    profileId = 'default',
    channelId = '',
    channelName = '',
    category = '',
    country = '',
    mode = 'proxy',
  } = {}) {
    const chId = String(channelId || '').trim();
    if (!chId) return { session: null, persisted: false };
    const profId = String(profileId || 'default').trim() || 'default';
    const key = `${profId}::${chId}`;
    const now = Number(nowFn());

    pruneStale(now);

    const existing = active.get(key);
    const isSameSession = existing && (now - existing.lastSeenMs) <= idleMs;

    if (!isSameSession) {
      const entry = {
        sessionId: crypto.randomUUID(),
        profileId: profId,
        channelId: chId,
        channelName: String(channelName || chId).slice(0, 140),
        category: String(category || '').slice(0, 80),
        country: String(country || '').slice(0, 80),
        mode: mode === 'transcode' ? 'transcode' : 'proxy',
        startedMs: now,
        lastSeenMs: now,
        lastPersistedMs: now,
      };
      active.set(key, entry);
      const doc = toDoc(entry, false);
      flush(doc);
      return { session: doc, persisted: true, isNew: true };
    }

    existing.lastSeenMs = now;
    if (channelName && (!existing.channelName || existing.channelName === existing.channelId)) {
      existing.channelName = String(channelName).slice(0, 140);
    }
    if (category && !existing.category) existing.category = String(category).slice(0, 80);
    if (country && !existing.country) existing.country = String(country).slice(0, 80);
    if (mode === 'transcode') existing.mode = 'transcode';

    if (now - existing.lastPersistedMs >= persistThrottleMs) {
      existing.lastPersistedMs = now;
      const doc = toDoc(existing, false);
      flush(doc);
      return { session: doc, persisted: true, isNew: false };
    }

    return { session: toDoc(existing, false), persisted: false, isNew: false };
  }

  function endSession({ profileId = 'default', channelId = '' } = {}) {
    const chId = String(channelId || '').trim();
    if (!chId) return null;
    const profId = String(profileId || 'default').trim() || 'default';
    const key = `${profId}::${chId}`;
    const existing = active.get(key);
    if (!existing) return null;
    active.delete(key);
    existing.lastSeenMs = Math.max(existing.lastSeenMs, Number(nowFn()));
    const doc = toDoc(existing, true);
    flush(doc);
    return doc;
  }

  function reset() {
    active.clear();
  }

  return { recordTune, endSession, reset };
}

const defaultTracker = createIptvWatchTracker();

export const recordIptvTune = (opts) => defaultTracker.recordTune(opts);
export const endIptvWatchSession = (opts) => defaultTracker.endSession(opts);
export default defaultTracker;
