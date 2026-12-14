import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Writable } from 'stream';
import { EventEmitter } from 'events';
import WebTorrent from 'webtorrent';
import {
  EvictingChunkStore,
  computeSlidingWindow,
  getFilePieceRange,
  computeSharedBoundaryPieces,
  streamTorrentFileToWritable,
} from '../server/services/torrentStream.js';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createCollectorWritable({ delayMs = 0, highWaterMark = 64 * 1024, failAfterBytes = Infinity } = {}) {
  const chunks = [];
  let totalBytes = 0;
  let finished = false;
  let failed = false;

  const stream = new Writable({
    highWaterMark,
    write(chunk, _enc, cb) {
      totalBytes += chunk.byteLength;
      if (!failed && totalBytes >= failAfterBytes) {
        failed = true;
        const err = new Error('Simulated GCS ECONNRESET');
        setTimeout(() => cb(err), delayMs);
        return;
      }
      chunks.push(Buffer.from(chunk));
      if (delayMs > 0) {
        setTimeout(() => cb(), delayMs);
      } else {
        cb();
      }
    },
  });

  stream.on('finish', () => {
    finished = true;
  });

  return {
    stream,
    getBuffer: () => Buffer.concat(chunks),
    getFinished: () => finished,
    getBytes: () => totalBytes,
  };
}

function createOfflineWebTorrentClient() {
  return new WebTorrent({
    dht: false,
    tracker: false,
    lsd: false,
    natUpnp: false,
    natPmp: false,
    utp: false,
    maxConns: 10,
  });
}

function destroyClient(client) {
  return new Promise((resolve) => {
    if (!client || client.destroyed) return resolve();
    client.destroy(() => resolve());
  });
}

function waitClientListening(client) {
  return new Promise((resolve) => {
    if (client.listening) return resolve(client.torrentPort);
    client.once('listening', () => resolve(client.torrentPort));
  });
}

test('EvictingChunkStore enforces chunk lengths, supports sliced reads, and reclaims memory on evict', async () => {
  const store = new EvictingChunkStore(1024, { length: 2500 });
  assert.equal(store.lastChunkIndex, 2);
  assert.equal(store.lastChunkLength, 452);

  const p0 = Buffer.alloc(1024, 0xaa);
  const p1 = Buffer.alloc(1024, 0xbb);
  const p2 = Buffer.alloc(452, 0xcc);

  await new Promise((res, rej) => store.put(0, p0, (e) => (e ? rej(e) : res())));
  await new Promise((res, rej) => store.put(1, p1, (e) => (e ? rej(e) : res())));
  await new Promise((res, rej) => store.put(2, p2, (e) => (e ? rej(e) : res())));

  assert.equal(store.chunkCount, 3);
  assert.equal(store.bytesStored, 2500);
  assert.equal(store.peakBytesStored, 2500);

  // Sliced read
  const slice = await new Promise((res, rej) =>
    store.get(1, { offset: 10, length: 16 }, (e, b) => (e ? rej(e) : res(b)))
  );
  assert.equal(slice.length, 16);
  assert.ok(slice.every((b) => b === 0xbb));

  // Evict piece 0
  assert.equal(store.evict(0), true);
  assert.equal(store.evict(0), false);
  assert.equal(store.bytesStored, 1476);
  assert.equal(store.peakBytesStored, 2500);
  assert.equal(store.evictedCount, 1);

  // Evicted chunk returns notFound error (so bittorrent-protocol cleanly rejects peer requests)
  const missingErr = await new Promise((res) => store.get(0, (e) => res(e)));
  assert.equal(missingErr?.notFound, true);

  // evictRange honors keepSet
  const keep = new Set([2]);
  store.evictRange(0, 2, keep);
  assert.equal(store.has(1), false);
  assert.equal(store.has(2), true);
  assert.equal(store.bytesStored, 452);

  // Invalid chunk size rejected
  const sizeErr = await new Promise((res) => store.put(1, Buffer.alloc(500), (e) => res(e)));
  assert.ok(sizeErr instanceof Error);

  await new Promise((res) => store.destroy(() => res()));
  assert.equal(store.closed, true);
  assert.equal(store.bytesStored, 0);
});

test('computeSlidingWindow and computeSharedBoundaryPieces size windows accurately for large movies and multi-file packs', () => {
  // 2 MiB piece (typical 3 GB movie like Project Hail Mary) -> 32 pieces = 64 MiB window
  const w2m = computeSlidingWindow(2 * 1024 * 1024, { targetWindowBytes: 64 * 1024 * 1024 });
  assert.equal(w2m.windowPieces, 32);
  assert.equal(w2m.slideStride, 8);
  assert.equal(w2m.criticalAhead, 2);

  // 4 MiB piece -> 16 pieces = 64 MiB window
  const w4m = computeSlidingWindow(4 * 1024 * 1024, { targetWindowBytes: 64 * 1024 * 1024 });
  assert.equal(w4m.windowPieces, 16);
  assert.equal(w4m.slideStride, 4);
  assert.equal(w4m.criticalAhead, 1);

  // 16 MiB piece (huge 4K remux) -> minPieces=4 (64 MiB window)
  const w16m = computeSlidingWindow(16 * 1024 * 1024, { targetWindowBytes: 64 * 1024 * 1024 });
  assert.equal(w16m.windowPieces, 4);
  assert.equal(w16m.slideStride, 1);

  // Multi-file boundary overlap check (pieceLength = 1000)
  const files = [
    { name: 'ep1.mkv', offset: 0, length: 2500 },    // pieces 0, 1, 2 (ends mid-piece 2)
    { name: 'ep2.mkv', offset: 2500, length: 2500 }, // pieces 2, 3, 4 (starts mid-piece 2, ends cleanly at 4999)
    { name: 'ep3.mkv', offset: 5000, length: 1200 }, // pieces 5, 6 (no overlap with ep2)
  ];
  assert.deepEqual(getFilePieceRange(files[0], 1000), {
    startPiece: 0,
    endPiece: 2,
    startByte: 0,
    endByte: 2499,
    empty: false,
  });
  assert.deepEqual([...computeSharedBoundaryPieces(files, 0, 1000)], [2]);
  assert.deepEqual([...computeSharedBoundaryPieces(files, 1, 1000)], []);
  assert.deepEqual([...computeSharedBoundaryPieces(files, 2, 1000)], []);
});

test('Real WebTorrent P2P single-file transfer streams byte-exact 12 MiB file with bounded RAM and zero tmpfs writes', async () => {
  const seeder = createOfflineWebTorrentClient();
  const leecher = createOfflineWebTorrentClient();

  try {
    const seederPort = await waitClientListening(seeder);
    await waitClientListening(leecher);

    const fileSize = 12 * 1024 * 1024; // 12 MiB
    const pieceLength = 256 * 1024;    // 256 KiB -> 48 pieces
    const sourceBuffer = crypto.randomBytes(fileSize);
    const expectedHash = sha256(sourceBuffer);
    const fileName = `Project.Hail.Mary.Test.${Date.now()}.mkv`;
    sourceBuffer.name = fileName;

    const seededTorrent = await new Promise((resolve, reject) => {
      seeder.seed(
        sourceBuffer,
        {
          name: fileName,
          pieceLength,
          store: EvictingChunkStore,
          storeCacheSlots: 0,
        },
        (t) => resolve(t)
      );
      seeder.once('error', reject);
    });

    let leecherStore = null;
    const leecherTorrent = leecher.add(seededTorrent.torrentFile, {
      deselect: true,
      destroyStoreOnDestroy: true,
      store: EvictingChunkStore,
      storeCacheSlots: 0,
      storeOpts: {
        onCreate: (store) => {
          leecherStore = store;
        },
      },
    });

    await new Promise((resolve, reject) => {
      leecherTorrent.once('ready', resolve);
      leecherTorrent.once('error', reject);
    });

    leecherTorrent.addPeer(`127.0.0.1:${seederPort}`);

    // Apply real Writable backpressure (small highWaterMark + 12ms per chunk) and strict 2 MiB window
    const collector = createCollectorWritable({ delayMs: 12, highWaterMark: 128 * 1024 });
    const milestones = [];
    const targetWindowBytes = 2 * 1024 * 1024; // 8 pieces (2 MiB) out of 48 pieces (12 MiB)

    const stats = await streamTorrentFileToWritable({
      torrent: leecherTorrent,
      file: leecherTorrent.files[0],
      chunkStore: leecherStore,
      writeStream: collector.stream,
      targetWindowBytes,
      stallTimeoutMs: 30000,
      onMilestone: (m) => milestones.push(m.percent),
    });

    const received = collector.getBuffer();
    assert.equal(collector.getFinished(), true);
    assert.equal(stats.bytesWritten, fileSize);
    assert.equal(received.byteLength, fileSize);
    assert.equal(sha256(received), expectedHash, 'Streamed output must match original file byte-for-byte');

    // Memory bound assertion: 12 MiB file with 2 MiB window must stay near window size, never near 12 MiB!
    assert.ok(
      leecherStore.peakBytesStored <= targetWindowBytes + pieceLength * 2,
      `Expected peak chunk store <= ${(targetWindowBytes + pieceLength * 2) / 1024} KiB, got ${leecherStore.peakBytesStored / 1024} KiB`
    );
    assert.equal(leecherStore.bytesStored, 0, 'Chunk store must be completely empty after file finishes');
    assert.equal(leecherStore.chunkCount, 0);
    assert.equal(leecherStore.evictedCount, Math.ceil(fileSize / pieceLength));
    assert.deepEqual(milestones, [25, 50, 75]);

    // Zero tmpfs file check
    const tmpCandidate = path.join(os.tmpdir(), 'webtorrent', fileName);
    assert.equal(fs.existsSync(tmpCandidate), false, 'Must not write any torrent file to /tmp/webtorrent');
  } finally {
    await Promise.all([destroyClient(leecher), destroyClient(seeder)]);
  }
});

test('Real WebTorrent P2P multi-file transfer preserves shared boundary pieces and matches every file byte-for-byte', async () => {
  const seeder = createOfflineWebTorrentClient();
  const leecher = createOfflineWebTorrentClient();

  try {
    const seederPort = await waitClientListening(seeder);
    await waitClientListening(leecher);

    const pieceLength = 256 * 1024;
    // Deliberately non-piece-aligned sizes so pieces straddle file boundaries
    const buf1 = crypto.randomBytes(600 * 1024);
    buf1.name = 'Episode.01.mkv';
    const buf2 = crypto.randomBytes(700 * 1024);
    buf2.name = 'Episode.02.mkv';
    const buf3 = crypto.randomBytes(550 * 1024);
    buf3.name = 'Episode.03.mkv';
    const sources = [buf1, buf2, buf3];

    const seededTorrent = await new Promise((resolve, reject) => {
      seeder.seed(
        sources,
        {
          name: 'MultiFileSeasonPack',
          pieceLength,
          store: EvictingChunkStore,
          storeCacheSlots: 0,
        },
        (t) => resolve(t)
      );
      seeder.once('error', reject);
    });

    let leecherStore = null;
    const leecherTorrent = leecher.add(seededTorrent.torrentFile, {
      deselect: true,
      destroyStoreOnDestroy: true,
      store: EvictingChunkStore,
      storeCacheSlots: 0,
      storeOpts: {
        onCreate: (store) => {
          leecherStore = store;
        },
      },
    });

    await new Promise((resolve, reject) => {
      leecherTorrent.once('ready', resolve);
      leecherTorrent.once('error', reject);
    });

    leecherTorrent.addPeer(`127.0.0.1:${seederPort}`);

    const files = leecherTorrent.files;
    assert.equal(files.length, 3);

    for (let i = 0; i < files.length; i++) {
      const keepBoundary = computeSharedBoundaryPieces(files, i, leecherTorrent.pieceLength);
      const collector = createCollectorWritable();

      await streamTorrentFileToWritable({
        torrent: leecherTorrent,
        file: files[i],
        chunkStore: leecherStore,
        writeStream: collector.stream,
        keepPiecesAfterFile: keepBoundary,
        targetWindowBytes: 1024 * 1024,
        stallTimeoutMs: 30000,
      });

      const out = collector.getBuffer();
      assert.equal(out.byteLength, sources[i].byteLength, `File ${i + 1} length mismatch`);
      assert.equal(sha256(out), sha256(sources[i]), `File ${i + 1} SHA-256 mismatch across piece boundary`);
    }

    assert.equal(leecherStore.bytesStored, 0, 'All chunks including boundary pieces must be evicted after last file');
  } finally {
    await Promise.all([destroyClient(leecher), destroyClient(seeder)]);
  }
});

test('Real WebTorrent P2P retry seamlessly re-downloads already-evicted pieces after mid-stream GCS write failure', async () => {
  const seeder = createOfflineWebTorrentClient();
  const leecher = createOfflineWebTorrentClient();

  try {
    const seederPort = await waitClientListening(seeder);
    await waitClientListening(leecher);

    const fileSize = 4 * 1024 * 1024; // 16 x 256 KiB pieces
    const pieceLength = 256 * 1024;
    const sourceBuffer = crypto.randomBytes(fileSize);
    sourceBuffer.name = 'RetryRecoveryTest.mkv';

    const seededTorrent = await new Promise((resolve, reject) => {
      seeder.seed(
        sourceBuffer,
        {
          name: sourceBuffer.name,
          pieceLength,
          store: EvictingChunkStore,
          storeCacheSlots: 0,
        },
        (t) => resolve(t)
      );
      seeder.once('error', reject);
    });

    let leecherStore = null;
    const leecherTorrent = leecher.add(seededTorrent.torrentFile, {
      deselect: true,
      destroyStoreOnDestroy: true,
      store: EvictingChunkStore,
      storeCacheSlots: 0,
      storeOpts: {
        onCreate: (store) => {
          leecherStore = store;
        },
      },
    });

    await new Promise((resolve, reject) => {
      leecherTorrent.once('ready', resolve);
      leecherTorrent.once('error', reject);
    });

    leecherTorrent.addPeer(`127.0.0.1:${seederPort}`);

    // Attempt 1: fail after 2 MiB (pieces 0..7 are already evicted)
    const failingCollector = createCollectorWritable({ failAfterBytes: 2 * 1024 * 1024 });
    await assert.rejects(
      () =>
        streamTorrentFileToWritable({
          torrent: leecherTorrent,
          file: leecherTorrent.files[0],
          chunkStore: leecherStore,
          writeStream: failingCollector.stream,
          targetWindowBytes: 1024 * 1024,
          stallTimeoutMs: 30000,
        }),
      /Simulated GCS ECONNRESET/
    );
    assert.equal(failingCollector.getFinished(), false, 'Aborted write stream must NOT emit finish');
    assert.equal(leecherStore.bytesStored, 0, 'Chunk store must be cleaned up on attempt failure');

    // Attempt 2: same torrent & store must re-download evicted pieces 0..7 and complete cleanly
    const retryCollector = createCollectorWritable();
    await streamTorrentFileToWritable({
      torrent: leecherTorrent,
      file: leecherTorrent.files[0],
      chunkStore: leecherStore,
      writeStream: retryCollector.stream,
      targetWindowBytes: 1024 * 1024,
      stallTimeoutMs: 30000,
    });

    const received = retryCollector.getBuffer();
    assert.equal(retryCollector.getFinished(), true);
    assert.equal(received.byteLength, fileSize);
    assert.equal(sha256(received), sha256(sourceBuffer), 'Retry output must match source byte-for-byte');
    assert.equal(leecherStore.bytesStored, 0);
  } finally {
    await Promise.all([destroyClient(leecher), destroyClient(seeder)]);
  }
});

test('streamTorrentFileToWritable aborts cleanly on AbortSignal and triggers stall watchdog when no pieces arrive', async () => {
  // Minimal mock torrent that never delivers piece 0
  function makeStalledTorrent() {
    const t = new EventEmitter();
    t.destroyed = false;
    t.pieceLength = 1024;
    t.numPeers = 0;
    t.pieces = [null, null];
    t.wires = [];
    t._critical = [];
    t.bitfield = { get: () => false, set: () => {} };
    t.selected = [];
    t._select = (from, to) => t.selected.push({ from, to });
    t._deselect = (from, to) => {
      t.selected = t.selected.filter((s) => !(s.from === from && s.to === to));
    };
    t.critical = () => {};
    return t;
  }

  // 1. AbortSignal test (pause/cancel)
  const torrent1 = makeStalledTorrent();
  const store1 = new EvictingChunkStore(1024, { length: 2048 });
  const collector1 = createCollectorWritable();
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error('Paused by user')), 50);

  await assert.rejects(
    () =>
      streamTorrentFileToWritable({
        torrent: torrent1,
        file: { offset: 0, length: 2048 },
        chunkStore: store1,
        writeStream: collector1.stream,
        signal: ac.signal,
        stallTimeoutMs: 10000,
        watchdogIntervalMs: 25,
      }),
    /Paused by user/
  );
  assert.equal(collector1.getFinished(), false);
  assert.equal(collector1.stream.destroyed, true, 'Write stream must be destroyed on abort (not finalized)');
  assert.equal(torrent1.selected.length, 0, 'Active selection window must be cleaned up on abort');

  // 2. Stall watchdog test
  const torrent2 = makeStalledTorrent();
  const store2 = new EvictingChunkStore(1024, { length: 2048 });
  const collector2 = createCollectorWritable();
  let idleFired = false;

  await assert.rejects(
    () =>
      streamTorrentFileToWritable({
        torrent: torrent2,
        file: { offset: 0, length: 2048 },
        chunkStore: store2,
        writeStream: collector2.stream,
        stallTimeoutMs: 180,
        idleNoticeMs: 50,
        watchdogIntervalMs: 30,
        onIdle: () => {
          idleFired = true;
        },
      }),
    /Stream stalled/
  );
  assert.equal(idleFired, true, 'onIdle callback should fire before stall abort');
  assert.equal(collector2.getFinished(), false);
  assert.equal(collector2.stream.destroyed, true);
  assert.equal(torrent2.selected.length, 0);
});
