import test from 'node:test';
import assert from 'node:assert/strict';
import { createIptvWatchTracker } from '../server/services/iptvWatchTracker.js';

test('IPTV watch tracker persists immediately on start, throttles segment hits, and updates after throttle window', () => {
  let now = Date.parse('2026-12-19T06:00:00Z');
  const writes = [];
  const tracker = createIptvWatchTracker({
    persistFn: async (doc) => { writes.push(doc); },
    nowFn: () => now,
    idleMs: 5 * 60 * 1000,
    persistThrottleMs: 60 * 1000,
  });

  // 1. Initial tune
  const r1 = tracker.recordTune({
    profileId: 'default',
    channelId: 'bein-sports-xtra',
    channelName: 'beIN SPORTS XTRA HD',
    category: 'Sports',
    country: 'United States',
    mode: 'proxy',
  });
  assert.equal(r1.persisted, true);
  assert.equal(r1.isNew, true);
  assert.equal(r1.session.duration_sec, 0);
  assert.equal(writes.length, 1);

  // 2. Rapid HLS segment hits within 60s are coalesced
  now += 4000;
  assert.equal(tracker.recordTune({ profileId: 'default', channelId: 'bein-sports-xtra' }).persisted, false);
  now += 30000;
  const rMid = tracker.recordTune({ profileId: 'default', channelId: 'bein-sports-xtra' });
  assert.equal(rMid.persisted, false);
  assert.equal(rMid.session.session_id, r1.session.session_id);
  assert.equal(rMid.session.channel_name, 'beIN SPORTS XTRA HD');
  assert.equal(writes.length, 1);

  // 3. After 60s throttle window, updates same session_id with cumulative duration
  now += 31000; // +65s total
  const r2 = tracker.recordTune({ profileId: 'default', channelId: 'bein-sports-xtra' });
  assert.equal(r2.persisted, true);
  assert.equal(r2.isNew, false);
  assert.equal(r2.session.session_id, r1.session.session_id);
  assert.equal(r2.session.duration_sec, 65);
  assert.equal(writes.length, 2);

  // 4. After >5 min idle, creates a brand-new session
  now += 6 * 60 * 1000;
  const r3 = tracker.recordTune({ profileId: 'default', channelId: 'bein-sports-xtra', channelName: 'beIN SPORTS XTRA HD' });
  assert.equal(r3.persisted, true);
  assert.equal(r3.isNew, true);
  assert.notEqual(r3.session.session_id, r1.session.session_id);
  assert.equal(r3.session.duration_sec, 0);
  assert.equal(writes.length, 3);
});

test('IPTV watch tracker handles endSession, isolates profiles/channels, and ignores empty channelId', () => {
  let now = Date.parse('2026-12-19T07:00:00Z');
  const writes = [];
  const tracker = createIptvWatchTracker({
    persistFn: async (doc) => { writes.push(doc); },
    nowFn: () => now,
  });

  assert.equal(tracker.recordTune({ profileId: 'default', channelId: '' }).session, null);
  assert.equal(writes.length, 0);

  const a = tracker.recordTune({ profileId: 'p1', channelId: 'ch-a', mode: 'transcode' });
  const b = tracker.recordTune({ profileId: 'p2', channelId: 'ch-a', mode: 'proxy' });
  const c = tracker.recordTune({ profileId: 'p1', channelId: 'ch-b', mode: 'proxy' });
  assert.notEqual(a.session.session_id, b.session.session_id);
  assert.notEqual(a.session.session_id, c.session.session_id);

  now += 120 * 1000;
  const ended = tracker.endSession({ profileId: 'p1', channelId: 'ch-a' });
  assert.equal(ended.ended, true);
  assert.equal(ended.duration_sec, 120);
  assert.equal(ended.mode, 'transcode');
  assert.equal(tracker.endSession({ profileId: 'p1', channelId: 'ch-a' }), null);
});
