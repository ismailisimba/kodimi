const DEFAULT_WINDOW_MB = 64;
const MIN_WINDOW_MB = 16;
const MAX_WINDOW_MB = 256;
const CRITICAL_AHEAD_BYTES = 4 * 1024 * 1024; // 4 MiB immediate head-of-line priority

/**
 * Resolves the sliding-window memory budget in bytes from env (TORRENT_WINDOW_MB) or default (64 MiB).
 */
export function resolveTorrentWindowBytes(overrideBytes = null) {
  if (typeof overrideBytes === 'number' && Number.isFinite(overrideBytes) && overrideBytes > 0) {
    return overrideBytes;
  }
  const envMb = Number(process.env.TORRENT_WINDOW_MB);
  const clampedMb = Number.isFinite(envMb) && envMb > 0
    ? Math.max(MIN_WINDOW_MB, Math.min(MAX_WINDOW_MB, envMb))
    : DEFAULT_WINDOW_MB;
  return clampedMb * 1024 * 1024;
}

/**
 * Computes sliding-window piece sizing for a torrent given its pieceLength.
 */
export function computeSlidingWindow(pieceLength, options = {}) {
  const safePieceLength = Math.max(1, Number(pieceLength) || (1024 * 1024));
  const targetWindowBytes = resolveTorrentWindowBytes(options.targetWindowBytes);
  const minPieces = options.minPieces ?? 4;
  const maxPieces = options.maxPieces ?? 256;

  const windowPieces = Math.max(
    minPieces,
    Math.min(maxPieces, Math.ceil(targetWindowBytes / safePieceLength))
  );
  const criticalAhead = Math.max(
    1,
    Math.min(windowPieces, Math.min(4, Math.ceil(CRITICAL_AHEAD_BYTES / safePieceLength)))
  );
  const slideStride = Math.max(1, Math.floor(windowPieces / 4));

  return {
    targetWindowBytes,
    windowPieces,
    criticalAhead,
    slideStride,
  };
}

/**
 * Computes inclusive [startPiece, endPiece] and byte boundaries for a file inside a torrent.
 */
export function getFilePieceRange(file, pieceLength) {
  if (!file || !file.length || file.length <= 0) {
    return { startPiece: 0, endPiece: -1, startByte: file?.offset || 0, endByte: -1, empty: true };
  }
  const startByte = file.offset || 0;
  const endByte = startByte + file.length - 1;
  const startPiece = Math.floor(startByte / pieceLength);
  const endPiece = Math.floor(endByte / pieceLength);
  return { startPiece, endPiece, startByte, endByte, empty: false };
}

/**
 * Identifies any pieces of files[currentIndex] that overlap with subsequent files in the download list
 * (e.g. a piece straddling the boundary between episode N and episode N+1 in a multi-file torrent).
 * Those boundary pieces are retained until the subsequent file consumes them.
 */
export function computeSharedBoundaryPieces(files, currentIndex, pieceLength) {
  const keep = new Set();
  if (!Array.isArray(files) || currentIndex < 0 || currentIndex >= files.length) {
    return keep;
  }

  const currentRange = getFilePieceRange(files[currentIndex], pieceLength);
  if (currentRange.empty) return keep;

  for (let j = currentIndex + 1; j < files.length; j++) {
    const nextRange = getFilePieceRange(files[j], pieceLength);
    if (nextRange.empty) continue;
    const overlapStart = Math.max(currentRange.startPiece, nextRange.startPiece);
    const overlapEnd = Math.min(currentRange.endPiece, nextRange.endPiece);
    for (let p = overlapStart; p <= overlapEnd; p++) {
      keep.add(p);
    }
  }

  return keep;
}

/**
 * Zero-disk, evicting abstract-chunk-store for WebTorrent.
 * Holds only pieces currently in the active sliding window in RAM, and immediately
 * frees each piece once streamed to Google Cloud Storage — preventing Cloud Run tmpfs OOMs
 * on arbitrarily large single-file or multi-file torrents.
 */
export class EvictingChunkStore {
  constructor(chunkLength, opts = {}) {
    this.chunkLength = Number(chunkLength);
    if (!this.chunkLength || this.chunkLength <= 0) {
      throw new Error('First argument must be a positive chunk length');
    }

    this.chunks = new Map();
    this.closed = false;
    this.length = Number(opts.length) || Infinity;
    this.bytesStored = 0;
    this.peakBytesStored = 0;
    this.evictedCount = 0;

    if (this.length !== Infinity) {
      this.lastChunkLength = (this.length % this.chunkLength) || this.chunkLength;
      this.lastChunkIndex = Math.ceil(this.length / this.chunkLength) - 1;
    }

    if (typeof opts.onCreate === 'function') {
      opts.onCreate(this);
    }
  }

  get chunkCount() {
    return this.chunks.size;
  }

  put(index, buf, cb = () => {}) {
    if (this.closed) {
      return queueMicrotask(() => cb(new Error('Storage is closed')));
    }

    const isLastChunk = index === this.lastChunkIndex;
    if (isLastChunk && buf.length !== this.lastChunkLength) {
      return queueMicrotask(() => cb(new Error(`Last chunk length must be ${this.lastChunkLength}`)));
    }
    if (!isLastChunk && buf.length !== this.chunkLength) {
      return queueMicrotask(() => cb(new Error(`Chunk length must be ${this.chunkLength}`)));
    }

    const prev = this.chunks.get(index);
    if (prev) {
      this.bytesStored = Math.max(0, this.bytesStored - prev.byteLength);
    }

    this.chunks.set(index, buf);
    this.bytesStored += buf.byteLength;
    if (this.bytesStored > this.peakBytesStored) {
      this.peakBytesStored = this.bytesStored;
    }

    queueMicrotask(() => cb(null));
  }

  get(index, opts, cb = () => {}) {
    if (typeof opts === 'function') {
      cb = opts;
      opts = null;
    }
    if (this.closed) {
      return queueMicrotask(() => cb(new Error('Storage is closed')));
    }

    const buf = this.chunks.get(index);
    if (!buf) {
      const err = new Error(`Chunk ${index} not found`);
      err.notFound = true;
      return queueMicrotask(() => cb(err));
    }

    const offset = (opts && opts.offset) || 0;
    const len = (opts && opts.length != null) ? opts.length : (buf.length - offset);
    if (offset < 0 || len < 0 || offset + len > buf.length) {
      return queueMicrotask(() => cb(new Error('Invalid offset and/or length')));
    }

    const out = (offset !== 0 || len !== buf.length) ? buf.subarray(offset, offset + len) : buf;
    queueMicrotask(() => cb(null, out));
  }

  has(index) {
    return this.chunks.has(index);
  }

  getSync(index) {
    return this.chunks.get(index) || null;
  }

  evict(index) {
    const buf = this.chunks.get(index);
    if (!buf) return false;
    this.chunks.delete(index);
    this.bytesStored = Math.max(0, this.bytesStored - buf.byteLength);
    this.evictedCount += 1;
    return true;
  }

  evictRange(startIndex, endIndex, keepSet = null) {
    let count = 0;
    for (let i = startIndex; i <= endIndex; i++) {
      if (keepSet && keepSet.has(i)) continue;
      if (this.evict(i)) count += 1;
    }
    return count;
  }

  clear() {
    this.chunks.clear();
    this.bytesStored = 0;
  }

  close(cb = () => {}) {
    if (this.closed) {
      return queueMicrotask(() => cb(null));
    }
    this.closed = true;
    this.clear();
    queueMicrotask(() => cb(null));
  }

  destroy(cb = () => {}) {
    this.close(cb);
  }
}

/**
 * Re-marks an already-evicted piece as unverified so WebTorrent can re-download it
 * (used when retrying a file upload after a transient GCS/network error).
 */
export function requeueEvictedPiece(torrent, pieceIndex) {
  if (!torrent || torrent.destroyed) return false;
  if (typeof torrent._markUnverified === 'function') {
    torrent._markUnverified(pieceIndex);
    if (Array.isArray(torrent._reservations)) {
      torrent._reservations[pieceIndex] = [];
    }
    return true;
  }
  if (torrent.bitfield && typeof torrent.bitfield.set === 'function') {
    torrent.bitfield.set(pieceIndex, false);
    return true;
  }
  return false;
}

/**
 * Streams a single torrent file strictly sequentially into a Node Writable stream (e.g. GCS),
 * using a bounded sliding selection window and immediate post-write piece eviction so container
 * RAM stays flat regardless of total file size.
 */
export async function streamTorrentFileToWritable({
  torrent,
  file,
  chunkStore,
  writeStream,
  keepPiecesAfterFile = new Set(),
  signal = null,
  targetWindowBytes = null,
  minWindowPieces = 4,
  maxWindowPieces = 256,
  stallTimeoutMs = 120000,
  idleNoticeMs = 4000,
  reannounceAfterMs = 30000,
  watchdogIntervalMs = 2000,
  onBytesWritten = null,
  onIdle = null,
  onMilestone = null,
}) {
  if (!torrent || torrent.destroyed) {
    throw new Error('Torrent is not active');
  }
  if (!file) {
    throw new Error('Torrent file is required');
  }
  if (!chunkStore) {
    throw new Error('EvictingChunkStore instance is required');
  }
  if (!writeStream) {
    throw new Error('Writable stream is required');
  }
  if (signal?.aborted) {
    throw new Error(signal.reason?.message || 'Download stopped or paused');
  }

  const pieceLength = torrent.pieceLength;
  const range = getFilePieceRange(file, pieceLength);
  const { startPiece, endPiece, startByte, endByte, empty } = range;

  const windowConfig = computeSlidingWindow(pieceLength, {
    targetWindowBytes,
    minPieces: minWindowPieces,
    maxPieces: maxWindowPieces,
  });

  let abortedError = null;
  let finishedCleanly = false;
  let activeWindow = null;
  let activeWaiterReject = null;
  let watchdogTimer = null;
  let lastActivityAt = Date.now();
  let lastPieceProgressAt = Date.now();
  let trackedPieceIndex = -1;
  let trackedPieceMissing = Infinity;
  let phase = 'waiting_piece';
  let currentPiece = startPiece;
  let fileBytesWritten = 0;
  let lastMilestone = 0;

  const failWith = (err) => {
    if (abortedError || finishedCleanly) return;
    abortedError = err instanceof Error ? err : new Error(String(err || 'Stream aborted'));
    const rejectFn = activeWaiterReject;
    activeWaiterReject = null;
    if (rejectFn) rejectFn(abortedError);
  };

  const deselectRaw = (from, to) => {
    if (!torrent || torrent.destroyed) return;
    try {
      if (typeof torrent._deselect === 'function') {
        torrent._deselect(from, to, true);
      } else if (typeof torrent.deselect === 'function') {
        torrent.deselect(from, to);
      }
    } catch (_) {}
  };

  const selectWindow = (from, to) => {
    if (!torrent || torrent.destroyed) return;
    const clampedFrom = Math.max(startPiece, from);
    const clampedTo = Math.min(endPiece, to);
    if (clampedFrom > clampedTo) {
      if (activeWindow) {
        const prev = activeWindow;
        activeWindow = null;
        deselectRaw(prev.from, prev.to);
      }
      return;
    }

    if (activeWindow && activeWindow.from === clampedFrom && activeWindow.to === clampedTo) {
      return;
    }

    const prev = activeWindow;
    if (typeof torrent._select === 'function') {
      // Stream selections are stored individually without concatenate() merging, so adding the
      // new window first prevents any transient uninterested flicker on connected peers.
      torrent._select(clampedFrom, clampedTo, 1, null, true);
      activeWindow = { from: clampedFrom, to: clampedTo };
      if (prev) {
        deselectRaw(prev.from, prev.to);
      }
    } else if (typeof torrent.select === 'function') {
      if (prev) {
        deselectRaw(prev.from, prev.to);
      }
      torrent.select(clampedFrom, clampedTo, 1);
      activeWindow = { from: clampedFrom, to: clampedTo };
    }
  };

  const ensureWindowFor = (pieceIndex) => {
    const desiredEnd = Math.min(endPiece, pieceIndex + windowConfig.windowPieces - 1);
    if (!activeWindow) {
      selectWindow(pieceIndex, desiredEnd);
      return;
    }
    if (
      pieceIndex > activeWindow.to ||
      (desiredEnd > activeWindow.to &&
        (desiredEnd - activeWindow.to >= windowConfig.slideStride || desiredEnd === endPiece))
    ) {
      selectWindow(pieceIndex, desiredEnd);
    }
  };

  const markCritical = (pieceIndex) => {
    if (!torrent || torrent.destroyed || typeof torrent.critical !== 'function') return;
    const maxEnd = activeWindow ? activeWindow.to : endPiece;
    const critEnd = Math.min(maxEnd, pieceIndex + windowConfig.criticalAhead - 1);
    if (critEnd >= pieceIndex) {
      try {
        torrent.critical(pieceIndex, critEnd);
      } catch (_) {}
    }
  };

  const notifyPeersDontHave = (pieceIndex) => {
    if (!torrent || torrent.destroyed || !Array.isArray(torrent.wires)) return;
    for (const wire of torrent.wires) {
      try {
        wire.lt_donthave?.donthave(pieceIndex);
      } catch (_) {}
    }
  };

  const evictPieceIfSafe = (pieceIndex) => {
    if (Array.isArray(torrent?._critical)) {
      delete torrent._critical[pieceIndex];
    }
    if (!keepPiecesAfterFile.has(pieceIndex)) {
      const evicted = chunkStore.evict(pieceIndex);
      if (evicted) {
        notifyPeersDontHave(pieceIndex);
      }
    }
  };

  const waitForVerifiedPiece = (pieceIndex) => {
    if (abortedError) return Promise.reject(abortedError);
    if (torrent.bitfield?.get(pieceIndex) && chunkStore.has(pieceIndex)) {
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        activeWaiterReject = null;
        torrent.removeListener('verified', onVerified);
        if (err) reject(err);
        else resolve();
      };

      const onVerified = (verifiedIndex) => {
        if (verifiedIndex === pieceIndex) {
          done(null);
        }
      };

      activeWaiterReject = (err) => done(err);
      torrent.on('verified', onVerified);

      // Re-check synchronously after listener attachment to avoid missing an immediate event
      if (abortedError) {
        done(abortedError);
      } else if (torrent.bitfield?.get(pieceIndex) && chunkStore.has(pieceIndex)) {
        done(null);
      }
    });
  };

  const waitForDrain = () => {
    if (abortedError) return Promise.reject(abortedError);
    if (writeStream.destroyed || writeStream.writableEnded) {
      return Promise.reject(new Error('Write stream closed while waiting for drain'));
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        activeWaiterReject = null;
        writeStream.removeListener('drain', onDrain);
        if (err) reject(err);
        else resolve();
      };

      const onDrain = () => done(null);

      activeWaiterReject = (err) => done(err);
      writeStream.once('drain', onDrain);

      if (abortedError) {
        done(abortedError);
      }
    });
  };

  const endWriteStreamAndWaitFinish = () => {
    if (abortedError) return Promise.reject(abortedError);
    if (writeStream.writableFinished) return Promise.resolve();

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        activeWaiterReject = null;
        writeStream.removeListener('finish', onFinish);
        if (err) reject(err);
        else resolve();
      };

      const onFinish = () => done(null);

      activeWaiterReject = (err) => done(err);
      writeStream.once('finish', onFinish);
      writeStream.end();

      if (writeStream.writableFinished) {
        done(null);
      } else if (abortedError) {
        done(abortedError);
      }
    });
  };

  const onWriteError = (err) => failWith(err);
  const onWriteClose = () => {
    if (!finishedCleanly && !writeStream.writableFinished) {
      failWith(new Error('GCS write stream closed prematurely'));
    }
  };
  const onTorrentError = (err) => failWith(err);
  const onTorrentClose = () => {
    if (!finishedCleanly) {
      failWith(new Error('Torrent closed before download completed'));
    }
  };
  const onAbort = () => {
    failWith(new Error(signal?.reason?.message || 'Download stopped or paused'));
  };

  writeStream.on('error', onWriteError);
  writeStream.on('close', onWriteClose);
  torrent.on('error', onTorrentError);
  torrent.on('close', onTorrentClose);
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    if (empty) {
      phase = 'finalizing_gcs';
      await endWriteStreamAndWaitFinish();
      finishedCleanly = true;
      return {
        bytesWritten: 0,
        peakBytesStored: chunkStore.peakBytesStored,
        evictedCount: chunkStore.evictedCount,
        windowPieces: windowConfig.windowPieces,
      };
    }

    // If retrying after a previous attempt evicted earlier pieces, mark those pieces unverified
    // so WebTorrent downloads them cleanly on demand inside the sliding window.
    let requeuedAny = false;
    for (let p = startPiece; p <= endPiece; p++) {
      if (torrent.bitfield?.get(p) && !chunkStore.has(p)) {
        requeueEvictedPiece(torrent, p);
        requeuedAny = true;
      }
    }
    if (requeuedAny && typeof torrent._checkDone === 'function') {
      try {
        torrent._checkDone();
      } catch (_) {}
    }

    watchdogTimer = setInterval(() => {
      if (abortedError || finishedCleanly) return;
      if (signal?.aborted || torrent.destroyed) {
        failWith(new Error('Download stopped or paused'));
        return;
      }

      const idleMs = Date.now() - lastActivityAt;
      const peers = torrent.numPeers || 0;

      // Track whether the exact piece we are waiting on is actively receiving blocks from peers
      let receivingCurrentPiece = false;
      if (phase === 'waiting_piece' && Array.isArray(torrent.pieces)) {
        const activePieceObj = torrent.pieces[currentPiece];
        const missing = activePieceObj && typeof activePieceObj.missing === 'number'
          ? activePieceObj.missing
          : null;
        if (currentPiece !== trackedPieceIndex) {
          trackedPieceIndex = currentPiece;
          trackedPieceMissing = missing ?? Infinity;
          lastPieceProgressAt = Date.now();
        } else if (missing !== null && missing < trackedPieceMissing) {
          trackedPieceMissing = missing;
          lastPieceProgressAt = Date.now();
          receivingCurrentPiece = true;
        } else if (missing !== null && activePieceObj && missing < activePieceObj.length) {
          receivingCurrentPiece = (Date.now() - lastPieceProgressAt) < 15000;
        }
      }

      if (idleMs > idleNoticeMs) {
        onIdle?.({
          idleMs,
          peers,
          phase,
          receivingCurrentPiece,
          currentPiece,
          startPiece,
          endPiece,
        });

        if (
          peers === 0 &&
          idleMs > reannounceAfterMs &&
          typeof torrent.discovery?.tracker?.announce === 'function'
        ) {
          try {
            torrent.discovery.tracker.announce();
          } catch (_) {}
        }
      }

      // Allow up to 2x stallTimeoutMs grace only for large slow pieces actively receiving blocks
      const hasActiveGrace = stallTimeoutMs >= 30000 && receivingCurrentPiece && (Date.now() - lastPieceProgressAt) < 15000;
      const effectiveStallLimit = hasActiveGrace ? stallTimeoutMs * 2 : stallTimeoutMs;

      if (idleMs > effectiveStallLimit) {
        failWith(new Error(`Stream stalled: no data received for ${Math.round(idleMs / 1000)}s`));
      }
    }, watchdogIntervalMs);

    for (let p = startPiece; p <= endPiece; p++) {
      if (abortedError) throw abortedError;

      currentPiece = p;
      phase = 'waiting_piece';
      ensureWindowFor(p);

      while (true) {
        if (abortedError) throw abortedError;

        if (torrent.bitfield?.get(p) && chunkStore.has(p)) {
          break;
        }

        if (torrent.bitfield?.get(p) && !chunkStore.has(p)) {
          requeueEvictedPiece(torrent, p);
          selectWindow(p, Math.min(endPiece, p + windowConfig.windowPieces - 1));
        }

        markCritical(p);
        await waitForVerifiedPiece(p);
      }

      if (abortedError) throw abortedError;

      const pieceBuf = chunkStore.getSync(p);
      if (!pieceBuf) {
        // Piece vanished unexpectedly; re-queue and retry this piece index once
        requeueEvictedPiece(torrent, p);
        p -= 1;
        continue;
      }

      const pieceByteStart = p * pieceLength;
      const sliceStart = p === startPiece ? (startByte - pieceByteStart) : 0;
      const sliceEnd = p === endPiece ? (endByte - pieceByteStart + 1) : pieceBuf.byteLength;
      const sliceLen = sliceEnd - sliceStart;

      // Copy only partial boundary slices so we never pin a full multi-MB piece buffer in writeStream
      const outChunk = (sliceStart === 0 && sliceEnd === pieceBuf.byteLength)
        ? pieceBuf
        : Buffer.from(pieceBuf.subarray(sliceStart, sliceEnd));

      phase = 'uploading_gcs';
      const canContinue = writeStream.write(outChunk);
      if (!canContinue) {
        await waitForDrain();
      }

      if (abortedError) throw abortedError;

      // Immediately free piece memory from the chunk store once accepted/drained by GCS
      evictPieceIfSafe(p);

      lastActivityAt = Date.now();
      fileBytesWritten += sliceLen;
      onBytesWritten?.(sliceLen, fileBytesWritten);

      if (onMilestone && file.length > 0) {
        const pct = Math.floor((fileBytesWritten / file.length) * 100);
        const milestone = Math.floor(pct / 25) * 25;
        if (milestone >= 25 && milestone < 100 && milestone > lastMilestone) {
          lastMilestone = milestone;
          const mem = process.memoryUsage();
          onMilestone({
            percent: milestone,
            bytesWritten: fileBytesWritten,
            totalBytes: file.length,
            chunkStoreBytes: chunkStore.bytesStored,
            peakChunkStoreBytes: chunkStore.peakBytesStored,
            rssBytes: mem.rss,
            heapUsedBytes: mem.heapUsed,
            peers: torrent.numPeers || 0,
          });
        }
      }
    }

    if (abortedError) throw abortedError;

    phase = 'finalizing_gcs';
    await endWriteStreamAndWaitFinish();
    finishedCleanly = true;

    return {
      bytesWritten: fileBytesWritten,
      peakBytesStored: chunkStore.peakBytesStored,
      evictedCount: chunkStore.evictedCount,
      windowPieces: windowConfig.windowPieces,
    };
  } finally {
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }

    writeStream.removeListener('error', onWriteError);
    writeStream.removeListener('close', onWriteClose);
    torrent.removeListener('error', onTorrentError);
    torrent.removeListener('close', onTorrentClose);
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }

    if (activeWindow) {
      const prev = activeWindow;
      activeWindow = null;
      deselectRaw(prev.from, prev.to);
    }

    if (!empty) {
      chunkStore.evictRange(startPiece, endPiece, keepPiecesAfterFile);
    }

    if (!finishedCleanly) {
      try {
        writeStream.destroy();
      } catch (_) {}
    }
  }
}

export default {
  EvictingChunkStore,
  resolveTorrentWindowBytes,
  computeSlidingWindow,
  getFilePieceRange,
  computeSharedBoundaryPieces,
  requeueEvictedPiece,
  streamTorrentFileToWritable,
};
