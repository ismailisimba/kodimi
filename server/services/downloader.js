import { EventEmitter } from 'events';
import crypto from 'crypto';
import path from 'path';
import axios from 'axios';
import config from '../config/env.js';
import { createWriteStream, fileExists, getFileMetadata } from '../config/gcs.js';
import { downloadsDB, mediaDB, ensureMediaCacheFresh } from '../db/database.js';
import { enrichMediaMetadata } from './aiTagger.js';
import { getOrProbeDuration, getOrGenerateThumbnail } from './transcoder.js';
import { detectSocialPlatform, detectPlaylistIntent, downloadSocialMediaToGcs } from './socialDownloader.js';
import {
  EvictingChunkStore,
  computeSlidingWindow,
  computeSharedBoundaryPieces,
  streamTorrentFileToWritable,
} from './torrentStream.js';
import {
  isSupportedSubtitleFile,
  matchTorrentSubtitlesToVideos,
  ingestBundledSubtitlesForMedia,
} from './torrentSubtitles.js';

export const downloadEvents = new EventEmitter();
downloadEvents.setMaxListeners(50);

// Supported media formats
const VIDEO_EXTENSIONS = new Set([
  '.mkv', '.mp4', '.avi', '.mov', '.webm', '.ts', '.m4v', '.flv', '.wmv', '.mpg', '.mpeg', '.vob', '.m2ts'
]);

// Reliable public trackers across UDP, HTTP, and WebSocket
const PUBLIC_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.tracker.cl:1337/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://open.stealth.si:80/announce',
  'udp://opentracker.i2p.rocks:6969/announce',
  'udp://tracker.internetwarriors.net:1337/announce',
  'udp://coppersurfer.tk:6969/announce',
  'udp://tracker.zer0day.to:1337/announce',
  'http://tracker.opentrackr.org:1337/announce',
  'http://tracker.openbittorrent.com:80/announce',
  'http://nyaa.tracker.wf:7777/announce',
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.btorrent.xyz',
  'wss://tracker.fastcast.nz',
];

// Active in-memory download jobs
const activeJobs = new Map();
let keepaliveActive = false;

// Serialized reservation table preventing concurrent direct downloads or browser uploads
// from colliding on identical basenames (e.g. multiple "vid_720p.mp4" links).
const reservedGcsPaths = new Map(); // gcsPath -> { jobId, expiresAt }
let gcsAllocationLock = Promise.resolve();

export function releaseReservedGcsPath(gcsPath, jobId = null) {
  if (!gcsPath) return;
  const entry = reservedGcsPaths.get(gcsPath);
  if (entry && (!jobId || entry.jobId === jobId)) {
    reservedGcsPaths.delete(gcsPath);
  }
}

export function _resetGcsReservationsForTests() {
  reservedGcsPaths.clear();
  gcsAllocationLock = Promise.resolve();
}

function sanitizeDirectFilename(rawName) {
  let clean = path
    .basename(String(rawName || '').split('?')[0].split('#')[0])
    .replace(/[\r\n\0<>:"/\\|?*]+/g, '_')
    .trim();
  if (!clean || clean === '.' || clean === '..') {
    clean = `download-${Date.now()}.mp4`;
  }
  if (!path.extname(clean)) {
    clean += '.mp4';
  }
  return clean;
}

/**
 * Allocates a collision-free GCS object path for direct HTTP/HTTPS downloads and browser uploads.
 * Checks in-memory reservations, activeJobs, persisted MongoDB active downloads, existing mediaDB
 * records, and authoritative GCS bucket existence under a serialized async lock.
 */
export async function allocateUniqueGcsPath(preferredFilename, options = {}) {
  const {
    jobId = crypto.randomUUID(),
    excludeJobId = jobId,
    reusePath = null,
    reservationTtlMs = 6 * 60 * 60 * 1000,
    checkGcsExists = fileExists,
    checkMediaExists = (p) => Boolean(mediaDB.getByGcsPath(p)),
    getActiveDownloadPaths = async (skipId) => {
      const taken = new Set();
      for (const [jid, j] of activeJobs.entries()) {
        if (jid !== skipId && j?.gcs_path) taken.add(j.gcs_path);
      }
      try {
        const persisted = await downloadsDB.getAllAsync();
        for (const d of persisted) {
          if (
            d &&
            d.id !== skipId &&
            d.gcs_path &&
            ['downloading', 'uploading', 'queued', 'paused'].includes(d.status)
          ) {
            taken.add(d.gcs_path);
          }
        }
      } catch (_) {}
      return taken;
    },
  } = options;

  const task = async () => {
    const now = Date.now();
    for (const [k, entry] of reservedGcsPaths.entries()) {
      if (entry.expiresAt <= now) {
        reservedGcsPaths.delete(k);
      }
    }

    const activeSet = await getActiveDownloadPaths(excludeJobId);

    const isTaken = async (candidate) => {
      const reserved = reservedGcsPaths.get(candidate);
      if (reserved && reserved.expiresAt > Date.now() && reserved.jobId !== excludeJobId) {
        return true;
      }
      if (activeSet.has(candidate)) return true;
      if (await checkMediaExists(candidate)) return true;
      if (await checkGcsExists(candidate)) return true;
      return false;
    };

    const claim = (candidate) => {
      reservedGcsPaths.set(candidate, { jobId, expiresAt: Date.now() + reservationTtlMs });
      return candidate;
    };

    if (reusePath) {
      const cleanReuse = sanitizeDirectFilename(reusePath);
      if (!(await isTaken(cleanReuse))) {
        return claim(cleanReuse);
      }
    }

    const cleanBase = sanitizeDirectFilename(preferredFilename);
    const ext = path.extname(cleanBase) || '.mp4';
    const stem = cleanBase.slice(0, -ext.length) || `download-${Date.now()}`;

    if (!(await isTaken(cleanBase))) {
      return claim(cleanBase);
    }

    for (let n = 2; n <= 999; n++) {
      const candidate = `${stem}-${n}${ext}`;
      if (!(await isTaken(candidate))) {
        return claim(candidate);
      }
    }

    const fallback = `${stem}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}${ext}`;
    return claim(fallback);
  };

  const run = gcsAllocationLock.then(task, task);
  gcsAllocationLock = run.then(() => undefined, () => undefined);
  return run;
}

export function hasActiveDownloads() {
  return activeJobs.size > 0;
}

function checkAndEmitIdle() {
  if (activeJobs.size === 0) {
    downloadEvents.emit('idle');
    if (webTorrentClient) {
      try {
        webTorrentClient.destroy();
      } catch (_) {}
      webTorrentClient = null;
      console.log('[Downloader] All downloads finished. Destroyed WebTorrent client and released resources.');
    }
    if (config.isWorker) {
      console.log('[Worker] No active downloads remaining. Gracefully shutting down worker in 60s so Cloud Run scales to 0...');
      setTimeout(() => {
        if (activeJobs.size === 0) {
          console.log('[Worker] Exiting worker container to scale to 0 ($0.00 cost).');
          process.exit(0);
        }
      }, 60000);
    }
  }
}

function ensureWorkerKeepalive() {
  if (keepaliveActive || activeJobs.size === 0 || process.env.NODE_ENV !== 'production') return;
  keepaliveActive = true;
  const serviceUrl = process.env.SERVICE_URL || (config.isWorker ? (config.workerServiceUrl || 'https://kodimi-worker-902784200253.europe-west4.run.app') : 'https://kodimi.mnembo.com');

  (async () => {
    while (activeJobs.size > 0) {
      try {
        await axios.get(`${serviceUrl}/api/downloads/worker-keepalive`, {
          timeout: 15 * 60 * 1000,
        });
      } catch (_) {}
      if (activeJobs.size > 0) {
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
    keepaliveActive = false;
  })();
}

let webTorrentClient = null;

async function getWebTorrentClient() {
  if (!webTorrentClient) {
    const WebTorrentModule = await import('webtorrent');
    const WebTorrent = WebTorrentModule.default || WebTorrentModule;
    webTorrentClient = new WebTorrent({
      maxConns: 40,
      dht: true,
    });

    webTorrentClient.on('error', (err) => {
      console.error('[WebTorrent Error]:', err.message);
    });
  }
  return webTorrentClient;
}

/**
 * Automatically repairs and cleans malformed or truncated magnet URIs.
 */
export function sanitizeMagnetUri(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('magnet:?')) return uri;

  try {
    decodeURIComponent(uri);
    return uri;
  } catch (err) {
    // If malformed due to truncated trailing parameter (like cut-off %2 at the end), trim trailing parameters
    let cleaned = uri.trim();
    while (cleaned.includes('&')) {
      cleaned = cleaned.substring(0, cleaned.lastIndexOf('&'));
      try {
        decodeURIComponent(cleaned);
        console.log('[Downloader] Successfully sanitized malformed magnet URI by trimming broken parameter');
        return cleaned;
      } catch (_) {}
    }
  }

  // If still malformed, extract infoHash if present
  const hashMatch = uri.match(/xt=urn:btih:([a-fA-F0-9]{40}|[a-zA-Z2-7]{32})/i);
  if (hashMatch) {
    const nameMatch = uri.match(/dn=([^&]+)/i);
    const cleanName = nameMatch ? nameMatch[1].replace(/[^a-zA-Z0-9._ -]/g, '') : '';
    console.log(`[Downloader] Extracted infoHash ${hashMatch[1]} from mangled magnet link`);
    return `magnet:?xt=urn:btih:${hashMatch[1]}${cleanName ? `&dn=${cleanName}` : ''}`;
  }

  return uri;
}

/**
 * Resolves destination clean filename without ever duplicating extensions (e.g. avoiding .mkv.mkv).
 */
export function resolveCleanFilename(effectiveName, originalFilename) {
  if (!effectiveName || effectiveName === 'Torrent Ingestion') {
    return originalFilename;
  }

  const origExt = path.extname(originalFilename);
  const effExt = path.extname(effectiveName);

  // If effectiveName already has a valid video extension, use it directly
  if (effExt && VIDEO_EXTENSIONS.has(effExt.toLowerCase())) {
    return effectiveName;
  }

  // If effectiveName already ends with origExt, return as is
  if (effExt && effExt.toLowerCase() === origExt.toLowerCase()) {
    return effectiveName;
  }

  return `${effectiveName}${origExt}`;
}

/**
 * Initiates a download (magnet, torrent URL, social media link, or direct HTTP/HTTPS link).
 */
export async function startDownload(sourceUrl, customName = '', options = {}) {
  const category = typeof options?.category === 'string' ? options.category.trim().toLowerCase() : '';
  const playlistOption = options?.playlist === true ? true : options?.playlist === false ? false : 'auto';
  const maxItems = Math.min(100, Math.max(1, Number(options?.maxItems) || 50));
  let cleanSourceUrl = typeof sourceUrl === 'string' ? sourceUrl.trim() : sourceUrl;
  const isMagnet = typeof cleanSourceUrl === 'string' && cleanSourceUrl.startsWith('magnet:?');
  if (isMagnet) {
    cleanSourceUrl = sanitizeMagnetUri(cleanSourceUrl);
  }
  const socialPlatform = !isMagnet ? detectSocialPlatform(cleanSourceUrl) : null;
  const playlistIntent = socialPlatform ? detectPlaylistIntent(cleanSourceUrl) : { isExplicitPlaylist: false };
  const isPlaylistMode =
    playlistOption === true || (playlistOption === 'auto' && Boolean(playlistIntent.isExplicitPlaylist));
  const isTorrent =
    !isMagnet &&
    !socialPlatform &&
    typeof cleanSourceUrl === 'string' &&
    (cleanSourceUrl.endsWith('.torrent') || cleanSourceUrl.includes('torrent'));
  const isDirect =
    !isMagnet &&
    !socialPlatform &&
    !isTorrent &&
    typeof cleanSourceUrl === 'string' &&
    (cleanSourceUrl.startsWith('http://') || cleanSourceUrl.startsWith('https://'));

  let extractedMagnetName = null;
  if (isMagnet) {
    try {
      const dnMatch = cleanSourceUrl.match(/dn=([^&]+)/i);
      if (dnMatch) {
        extractedMagnetName = decodeURIComponent(dnMatch[1].replace(/\+/g, ' '));
      }
    } catch (_) {}
  }

  const id = crypto.randomUUID();
  const sourceType = socialPlatform
    ? socialPlatform.id
    : isMagnet
      ? 'magnet'
      : isTorrent
        ? 'torrent'
        : 'direct';
  const name =
    customName ||
    extractedMagnetName ||
    (socialPlatform ? `${socialPlatform.label} ${isPlaylistMode ? 'Playlist' : 'Video'}` : null) ||
    (isDirect ? path.basename(new URL(cleanSourceUrl).pathname) : null) ||
    `media-${Date.now()}`;

  const downloadRecord = {
    id,
    name,
    source_type: sourceType,
    source_url: typeof cleanSourceUrl === 'string' ? cleanSourceUrl : 'buffer',
    category: category || (socialPlatform ? 'others' : ''),
    include_playlist: socialPlatform ? isPlaylistMode : false,
    max_items: socialPlatform ? maxItems : 50,
    status: 'downloading',
    status_text: socialPlatform
      ? `Connecting to ${socialPlatform.label}${isPlaylistMode ? ' playlist' : ''}...`
      : 'Starting download...',
    progress: 0,
    speed: 0,
    downloaded_bytes: 0,
    total_bytes: 0,
    peers: 0,
    error: null,
    gcs_path: null,
  };

  downloadsDB.upsert(downloadRecord);
  activeJobs.set(id, { ...downloadRecord });
  broadcastProgress(downloadRecord);
  ensureWorkerKeepalive();

  if (socialPlatform) {
    processSocialDownload(id, cleanSourceUrl, customName, downloadRecord.category, {
      playlist: playlistOption,
      maxItems,
    });
  } else if (isMagnet || isTorrent) {
    processTorrentDownload(id, cleanSourceUrl, customName, downloadRecord.category);
  } else if (isDirect) {
    processDirectDownload(id, cleanSourceUrl, customName, downloadRecord.category);
  } else {
    failDownload(id, 'Unsupported URL format');
  }

  return downloadRecord;
}

/**
 * Initiates torrent download directly from an uploaded .torrent file buffer.
 */
export async function startTorrentFromBuffer(buffer, originalFilename = '', options = {}) {
  const category = typeof options?.category === 'string' ? options.category.trim().toLowerCase() : '';
  const id = crypto.randomUUID();
  const name = originalFilename || `torrent-${Date.now()}`;

  const downloadRecord = {
    id,
    name,
    source_type: 'torrent',
    source_url: originalFilename,
    category,
    status: 'downloading',
    status_text: 'Loading .torrent metadata...',
    progress: 0,
    speed: 0,
    downloaded_bytes: 0,
    total_bytes: 0,
    peers: 0,
    error: null,
    gcs_path: null,
  };

  downloadsDB.upsert(downloadRecord);
  activeJobs.set(id, { ...downloadRecord });
  broadcastProgress(downloadRecord);
  ensureWorkerKeepalive();

  processTorrentDownload(id, buffer, '', category);
  return downloadRecord;
}

/**
 * Registers an in-flight direct file upload in the active jobs database.
 */
export function registerDirectUpload(filename, size = 0, category = '', explicitId = null) {
  const id = explicitId || crypto.randomUUID();
  const downloadRecord = {
    id,
    name: filename,
    source_type: 'upload',
    source_url: 'direct-upload',
    category: category || '',
    status: 'uploading',
    status_text: 'Uploading to Cloud Storage...',
    progress: 0,
    speed: 0,
    downloaded_bytes: 0,
    total_bytes: size || 0,
    peers: 0,
    error: null,
    gcs_path: filename,
  };

  downloadsDB.upsert(downloadRecord);
  activeJobs.set(id, { ...downloadRecord });
  broadcastProgress(downloadRecord);
  return downloadRecord;
}

async function resolveGcsTimestamp(gcsPath) {
  try {
    const meta = await getFileMetadata(gcsPath);
    if (meta?.timeCreated) {
      const d = new Date(meta.timeCreated);
      if (Number.isFinite(d.getTime())) return d;
    }
  } catch (_) {}
  return new Date();
}

/**
 * Marks direct file upload as complete and indexes it into the media catalog.
 */
export async function completeDirectUpload(id, filename, size = 0, category = '') {
  let job = activeJobs.get(id);
  if (!job) {
    job = downloadsDB.getById(id) || {
      id,
      name: filename,
      source_type: 'upload',
      category: category || '',
      status: 'uploading',
      total_bytes: size,
    };
  }

  const effectiveCategory = category || job.category || '';
  job.status = 'completed';
  job.status_text = 'Saved to Cloud Storage & Indexed';
  job.progress = 100;
  job.speed = 0;
  job.downloaded_bytes = size;
  downloadsDB.upsert(job);
  broadcastProgress(job);
  activeJobs.delete(id);
  checkAndEmitIdle();

  // Auto-enrich and index into media catalog
  try {
    const gcsCreatedAt = await resolveGcsTimestamp(filename);
    const metadata = await enrichMediaMetadata(filename, size, '', { category: effectiveCategory });
    const saved = await mediaDB.upsert({
      ...metadata,
      gcs_path: filename,
      gcs_created_at: gcsCreatedAt,
      created_at: gcsCreatedAt,
    });
    getOrProbeDuration(saved.id, filename)
      .then(() => getOrGenerateThumbnail(saved.id, filename, '42'))
      .catch(() => {});
    console.log(`[Catalog] Direct upload successfully indexed: ${metadata.title}`);
    return saved;
  } catch (err) {
    console.error(`[Catalog] Failed to auto-index uploaded file ${filename}:`, err.message);
    throw err;
  } finally {
    releaseReservedGcsPath(filename, id);
  }
}

async function indexSocialMediaEpisode(epResult) {
  const gcsCreatedAt = await resolveGcsTimestamp(epResult.gcsPath);
  const saved = await mediaDB.upsert({
    ...epResult.metadata,
    gcs_path: epResult.gcsPath,
    gcs_created_at: gcsCreatedAt,
    created_at: gcsCreatedAt,
  });
  getOrProbeDuration(saved.id, epResult.gcsPath)
    .then(() => getOrGenerateThumbnail(saved.id, epResult.gcsPath, '42'))
    .catch(() => {});
  console.log(`[Catalog] Social media video indexed: "${saved.title}" (${epResult.platform.label}, type=${saved.type})`);
  return saved;
}

/**
 * Handles social media link ingestion (single video OR multi-video playlist)
 * from YouTube, Instagram, Twitter/X, Reddit, LinkedIn, and Facebook via yt-dlp -> GCS.
 */
async function processSocialDownload(id, url, customName = '', category = 'others', options = {}) {
  try {
    const isCancelled = () => {
      const cur = activeJobs.get(id);
      return !cur || cur.status === 'failed' || cur.status === 'paused';
    };

    const playlist = options?.playlist === true ? true : options?.playlist === false ? false : 'auto';
    const maxItems = Math.min(100, Math.max(1, Number(options?.maxItems) || 50));
    let indexedPlaylistItems = 0;

    const result = await downloadSocialMediaToGcs({
      id,
      url,
      customName,
      category: category || 'others',
      playlist,
      maxItems,
      onProgress: (partial) => updateDownload(id, partial),
      onChildProcess: (child) => {
        const cur = activeJobs.get(id);
        if (cur) cur.childProcess = child;
      },
      onAbortController: (controller) => {
        const cur = activeJobs.get(id);
        if (cur) cur.abortController = controller;
      },
      onEpisodeReady: async (epResult) => {
        try {
          await indexSocialMediaEpisode(epResult);
          indexedPlaylistItems++;
        } catch (indexErr) {
          console.error(`[Catalog] Failed to index playlist item ${epResult.gcsPath}:`, indexErr.message);
        }
      },
      isCancelled,
    });

    if (isCancelled()) return;

    const job = activeJobs.get(id);
    if (job) {
      job.status = 'completed';
      if (result.isPlaylist) {
        const count = result.items?.length || indexedPlaylistItems;
        const skippedNote = result.skippedCount > 0 ? ` (${result.skippedCount} skipped)` : '';
        job.status_text = `Saved ${result.platform.label} playlist (${count} videos)${skippedNote} to GCS`;
      } else {
        job.status_text = `Saved ${result.platform.label} video to GCS`;
      }
      job.progress = 100;
      job.speed = 0;
      job.downloaded_bytes = result.totalBytes || result.sizeBytes || 0;
      job.total_bytes = result.totalBytes || result.sizeBytes || 0;
      job.gcs_path = result.gcsPath;
      downloadsDB.upsert(job);
      broadcastProgress(job);
      activeJobs.delete(id);
      checkAndEmitIdle();
    }

    // For single-video jobs, index immediately here (playlists already indexed each episode incrementally)
    if (!result.isPlaylist) {
      try {
        await indexSocialMediaEpisode(result);
      } catch (indexErr) {
        console.error(`[Catalog] Failed to index social video ${result.gcsPath}:`, indexErr.message);
      }
    }
  } catch (err) {
    const cur = activeJobs.get(id);
    if (cur && cur.status !== 'paused') {
      failDownload(id, err.message);
    }
  }
}

/**
 * Handles WebTorrent magnet or torrent link ingestion straight into GCS.
 * Downloads ALL video files contained in multi-file torrents sequentially.
 */
async function processTorrentDownload(id, torrentSource, customName, category = '') {
  try {
    const client = await getWebTorrentClient();

    updateDownload(id, {
      status: 'downloading',
      status_text: 'Connecting to swarm and DHT...',
      peers: 0,
    });

    let chunkStore = null;
    const torrent = client.add(torrentSource, {
      announce: PUBLIC_TRACKERS,
      deselect: true,
      destroyStoreOnDestroy: true,
      store: EvictingChunkStore,
      storeCacheSlots: 0,
      storeOpts: {
        onCreate: (store) => {
          chunkStore = store;
        },
      },
    });
    const job = activeJobs.get(id);
    if (job) {
      job.torrent = torrent;
    }

    // Immediate wire listener for active peer feedback
    torrent.on('wire', () => {
      const peers = torrent.numPeers || 0;
      updateDownload(id, {
        peers,
        status_text: `Connected to ${peers} peer(s), discovering files...`,
      });
    });

    const discoveryStart = Date.now();
    // Periodic discovery updater while waiting for torrent metadata
    const discoveryInterval = setInterval(() => {
      const currentJob = activeJobs.get(id);
      if (!currentJob || currentJob.status !== 'downloading' || torrent.metadata) {
        clearInterval(discoveryInterval);
        return;
      }
      // Re-announce to trackers/DHT if 0 peers after 30s
      const peers = torrent.numPeers || 0;
      if (peers === 0 && Date.now() - discoveryStart > 30000 && typeof torrent.discovery?.tracker?.announce === 'function') {
        try { torrent.discovery.tracker.announce(); } catch (_) {}
      }

      // Do not abort active or recovering swarms prematurely; allow up to 15 minutes
      if (peers === 0 && (Date.now() - discoveryStart > 900000)) {
        clearInterval(discoveryInterval);
        failDownload(id, 'No active peers or metadata found within 15 minutes');
        try { torrent.destroy({ destroyStore: true }); } catch (_) {}
        return;
      }
      if (Date.now() - discoveryStart > 1200000) {
        clearInterval(discoveryInterval);
        failDownload(id, 'Metadata discovery timed out after 20 minutes');
        try { torrent.destroy({ destroyStore: true }); } catch (_) {}
        return;
      }
      updateDownload(id, {
        peers,
        status_text: peers > 0
          ? `Connected to ${peers} peer(s), retrieving metadata...`
          : 'Connecting to trackers & searching for peers...',
      });
    }, 3500);

    torrent.on('ready', async () => {
      clearInterval(discoveryInterval);
      const activeChunkStore = chunkStore || torrent.store?.store || torrent.store;
      if (job) {
        job.chunkStore = activeChunkStore;
      }

      console.log(`[Torrent] Metadata ready for: "${torrent.name}" (total ${torrent.files.length} file(s))`);

      // Deselect all pieces across the torrent to prevent concurrent multi-gigabyte background downloads
      try {
        if (torrent.pieces && torrent.pieces.length > 0) {
          torrent.deselect(0, torrent.pieces.length - 1);
        }
      } catch (err) {
        console.warn('[Torrent] Deselect warning on ready:', err.message);
      }

      // Filter for all valid media files
      const videoFiles = torrent.files.filter((f) => {
        const ext = path.extname(f.name).toLowerCase();
        return VIDEO_EXTENSIONS.has(ext);
      });

      // If no recognized video extensions match, include all files in torrent
      const targetFiles = videoFiles.length > 0 ? videoFiles : torrent.files;

      if (!targetFiles || targetFiles.length === 0) {
        failDownload(id, 'No media files found in torrent');
        try { torrent.destroy({ destroyStore: true }); } catch (_) {}
        return;
      }

      // Discover and map bundled text subtitle files (.srt, .vtt, .ass, .ssa) to their matching videos
      const subtitleFiles = videoFiles.length > 0
        ? torrent.files.filter((f) => isSupportedSubtitleFile(f))
        : [];
      const matchedSubsByVideo = matchTorrentSubtitlesToVideos(targetFiles, subtitleFiles);
      const totalMatchedSubtitles = Array.from(matchedSubsByVideo.values()).reduce((sum, list) => sum + list.length, 0);

      // Build unified download sequence [video_0, ...subs_0, video_1, ...subs_1, ...] so boundary pieces
      // shared between a video and its sidecar subtitles stay in EvictingChunkStore until read.
      const plannedSequence = [];
      const videoPlanIndex = new Map();
      const subPlanIndicesByVideo = new Map();
      for (let vi = 0; vi < targetFiles.length; vi++) {
        videoPlanIndex.set(vi, plannedSequence.length);
        plannedSequence.push(targetFiles[vi]);
        const matchedSubs = matchedSubsByVideo.get(vi) || [];
        const indices = [];
        for (const subEntry of matchedSubs) {
          indices.push(plannedSequence.length);
          plannedSequence.push(subEntry.file);
        }
        subPlanIndicesByVideo.set(vi, indices);
      }

      // Calculate total bytes across all target video files
      const totalBytes = targetFiles.reduce((sum, f) => sum + f.length, 0);
      const isMultiFile = targetFiles.length > 1;
      const winInfo = computeSlidingWindow(torrent.pieceLength);
      const pieceMb = (torrent.pieceLength / (1024 * 1024)).toFixed(2);
      const windowMb = Math.round((winInfo.windowPieces * torrent.pieceLength) / (1024 * 1024));

      console.log(
        `[Torrent] Downloading ${targetFiles.length} media file(s)` +
        `${totalMatchedSubtitles > 0 ? ` + ${totalMatchedSubtitles} bundled subtitle(s)` : ''} ` +
        `for "${torrent.name}", total ${(totalBytes / (1024 * 1024)).toFixed(1)} MB ` +
        `(piece=${pieceMb} MiB, sliding window=${winInfo.windowPieces} pieces / ~${windowMb} MiB, zero-tmpfs)`
      );

      const effectiveName = (customName && customName !== 'Torrent Ingestion') ? customName : null;
      const singleTargetName = (!isMultiFile && effectiveName)
        ? resolveCleanFilename(effectiveName, targetFiles[0].name)
        : targetFiles[0].name;

      updateDownload(id, {
        name: isMultiFile ? `${torrent.name} (${targetFiles.length} files)` : singleTargetName,
        total_bytes: totalBytes,
        gcs_path: isMultiFile ? `${torrent.name}/` : singleTargetName,
        status_text: `Ready to download ${targetFiles.length} file(s)...`,
      });

      let totalDownloadedPrev = 0;
      let lastProgressTime = Date.now();
      let lastProgressBytes = 0;
      let totalImportedSubtitles = 0;
      let singleFileIndexed = false;

      const isJobStopped = () => {
        const cur = activeJobs.get(id);
        return !cur || cur.status === 'failed' || cur.status === 'paused';
      };

      const importBundledSubtitlesForVideo = async (videoIdx, mediaItem) => {
        const matchedSubs = matchedSubsByVideo.get(videoIdx) || [];
        if (matchedSubs.length === 0 || !mediaItem || isJobStopped()) return;

        const subResult = await ingestBundledSubtitlesForMedia({
          torrent,
          chunkStore: activeChunkStore,
          mediaItem,
          matchedSubtitles: matchedSubs,
          plannedSequence,
          subPlanIndices: subPlanIndicesByVideo.get(videoIdx) || [],
          shouldStop: isJobStopped,
          onAbortController: (ctrl) => {
            if (job) job.abortController = ctrl;
          },
          onStatus: ({ index, total, entry }) => {
            updateDownload(id, {
              status_text: `Importing subtitle [${index}/${total}]: ${entry.label}...`,
            });
          },
        });
        totalImportedSubtitles += subResult.imported.length;
      };

      // Sequentially stream and upload each file to GCS
      for (let i = 0; i < targetFiles.length; i++) {
        const currentFile = targetFiles[i];

        // Ensure job has not been cancelled or paused
        if (isJobStopped()) {
          console.log(`[Torrent] Job ${id} was stopped, halting download.`);
          break;
        }

        const cleanFilename = (!isMultiFile && effectiveName)
          ? resolveCleanFilename(effectiveName, currentFile.name)
          : currentFile.name;
        const gcsPath = cleanFilename;
        const fileBytes = currentFile.length;

        // Check if file already exists in GCS for smart resumption
        const alreadyExists = await fileExists(cleanFilename);
        if (alreadyExists) {
          console.log(`[Torrent Resumption] File ${i + 1}/${targetFiles.length} already in GCS: ${cleanFilename}, skipping.`);
          totalDownloadedPrev += fileBytes;
          const prog = totalBytes > 0 ? (totalDownloadedPrev / totalBytes) * 100 : 0;
          updateDownload(id, {
            downloaded_bytes: totalDownloadedPrev,
            progress: Math.min(100, Math.round(prog * 10) / 10),
            status_text: `Skipped existing [${i + 1}/${targetFiles.length}]: ${cleanFilename}`,
          });

          // Ensure already downloaded file is indexed into media catalog
          let existingMedia = mediaDB.getByGcsPath(cleanFilename);
          if (!existingMedia) {
            await ensureMediaCacheFresh(false).catch(() => {});
            existingMedia = mediaDB.getByGcsPath(cleanFilename);
          }
          if (!existingMedia) {
            try {
              const gcsCreatedAt = await resolveGcsTimestamp(cleanFilename);
              const metadata = await enrichMediaMetadata(cleanFilename, fileBytes, torrent.name, { category });
              existingMedia = await mediaDB.upsert({
                ...metadata,
                gcs_path: cleanFilename,
                gcs_created_at: gcsCreatedAt,
                created_at: gcsCreatedAt,
              });
              getOrProbeDuration(existingMedia.id, cleanFilename).catch(() => {});
              console.log(`[Catalog] Automatically indexed existing file: ${metadata.title}`);
            } catch (err) {
              console.warn(`[Catalog] Failed to auto-index existing file ${cleanFilename}:`, err.message);
            }
          }
          if (existingMedia) {
            if (!isMultiFile) singleFileIndexed = true;
            await importBundledSubtitlesForVideo(i, existingMedia);
          }
          continue;
        }

        updateDownload(id, {
          name: isMultiFile
            ? `[${i + 1}/${targetFiles.length}] ${cleanFilename} (${torrent.name})`
            : cleanFilename,
          gcs_path: gcsPath,
          status_text: `Downloading [${i + 1}/${targetFiles.length}]: ${cleanFilename}`,
        });

        console.log(`[Torrent] Starting file ${i + 1}/${targetFiles.length}: "${cleanFilename}" (${(fileBytes / (1024 * 1024)).toFixed(1)} MB)`);

        const keepPiecesAfterFile = computeSharedBoundaryPieces(
          plannedSequence,
          videoPlanIndex.get(i),
          torrent.pieceLength
        );
        const MAX_FILE_RETRIES = 3;
        let fileSuccess = false;
        let lastStreamErr = null;

        for (let attempt = 1; attempt <= MAX_FILE_RETRIES; attempt++) {
          const checkJob = activeJobs.get(id);
          if (!checkJob || checkJob.status === 'failed' || checkJob.status === 'paused') {
            console.log(`[Torrent] Job ${id} was stopped, halting download.`);
            break;
          }

          const writeStream = createWriteStream(gcsPath);
          const fileAbortController = new AbortController();
          try {
            if (typeof writeStream.setMaxListeners === 'function') writeStream.setMaxListeners(30);
          } catch (_) {}

          if (job) {
            job.currentWriteStream = writeStream;
            job.currentReadStream = null;
            job.abortController = fileAbortController;
          }

          lastProgressTime = Date.now();
          lastProgressBytes = totalDownloadedPrev;

          try {
            const streamStats = await streamTorrentFileToWritable({
              torrent,
              file: currentFile,
              chunkStore: activeChunkStore,
              writeStream,
              keepPiecesAfterFile,
              signal: fileAbortController.signal,
              onBytesWritten: (_delta, currentFileDownloaded) => {
                const totalSoFar = totalDownloadedPrev + currentFileDownloaded;
                const now = Date.now();
                const elapsed = (now - lastProgressTime) / 1000;

                if (elapsed >= 0.8) {
                  const speed = Math.max(0, (totalSoFar - lastProgressBytes) / elapsed);
                  const progress = totalBytes > 0 ? (totalSoFar / totalBytes) * 100 : 0;

                  updateDownload(id, {
                    downloaded_bytes: totalSoFar,
                    progress: Math.min(100, Math.round(progress * 10) / 10),
                    speed: Math.round(speed),
                    peers: torrent.numPeers || 0,
                    status_text: isMultiFile
                      ? `Streaming file [${i + 1}/${targetFiles.length}] to GCS...`
                      : 'Streaming to GCS...',
                  });

                  lastProgressTime = now;
                  lastProgressBytes = totalSoFar;
                }
              },
              onIdle: ({ peers, phase, receivingCurrentPiece }) => {
                let idleStatus;
                if (phase === 'uploading_gcs' || phase === 'finalizing_gcs') {
                  idleStatus = isMultiFile
                    ? `Uploading [${i + 1}/${targetFiles.length}] to GCS...`
                    : 'Uploading to GCS...';
                } else if (peers === 0) {
                  idleStatus = isMultiFile
                    ? `Searching for peers [${i + 1}/${targetFiles.length}]...`
                    : 'Searching for peers...';
                } else if (receivingCurrentPiece) {
                  idleStatus = isMultiFile
                    ? `Downloading piece [${i + 1}/${targetFiles.length}] (${peers} peers)...`
                    : `Downloading piece (${peers} peers)...`;
                } else {
                  idleStatus = isMultiFile
                    ? `Waiting for pieces [${i + 1}/${targetFiles.length}] (${peers} peers)...`
                    : `Waiting for pieces (${peers} peers)...`;
                }

                updateDownload(id, {
                  speed: 0,
                  peers,
                  status_text: idleStatus,
                });
              },
              onMilestone: ({ percent, chunkStoreBytes, peakChunkStoreBytes, rssBytes, heapUsedBytes, peers }) => {
                console.log(
                  `[Torrent] "${cleanFilename}" ${percent}% streamed to GCS ` +
                  `(peers=${peers}, chunkBuf=${(chunkStoreBytes / (1024 * 1024)).toFixed(1)} MiB, ` +
                  `peakBuf=${(peakChunkStoreBytes / (1024 * 1024)).toFixed(1)} MiB, ` +
                  `RSS=${(rssBytes / (1024 * 1024)).toFixed(0)} MiB, ` +
                  `heap=${(heapUsedBytes / (1024 * 1024)).toFixed(0)} MiB)`
                );
              },
            });

            if (job) {
              job.currentWriteStream = null;
              job.abortController = null;
            }

            totalDownloadedPrev += fileBytes;
            const completedProg = totalBytes > 0 ? (totalDownloadedPrev / totalBytes) * 100 : 100;
            updateDownload(id, {
              downloaded_bytes: totalDownloadedPrev,
              progress: Math.min(100, Math.round(completedProg * 10) / 10),
              peers: torrent.numPeers || 0,
            });

            const rssMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(0);
            const peakBufMb = (streamStats.peakBytesStored / (1024 * 1024)).toFixed(1);
            console.log(
              `[Torrent] Successfully saved file ${i + 1}/${targetFiles.length} to GCS: ${cleanFilename} ` +
              `(peak chunk buffer=${peakBufMb} MiB, evicted=${streamStats.evictedCount} pieces, RSS=${rssMb} MiB)`
            );

            // Immediately enrich and index this completed file into Kodimi media catalog!
            let indexedMedia = null;
            try {
              const gcsCreatedAt = await resolveGcsTimestamp(cleanFilename);
              const metadata = await enrichMediaMetadata(cleanFilename, fileBytes, torrent.name, { category });
              indexedMedia = await mediaDB.upsert({
                ...metadata,
                gcs_path: cleanFilename,
                gcs_created_at: gcsCreatedAt,
                created_at: gcsCreatedAt,
              });
              if (!isMultiFile) singleFileIndexed = true;
              getOrProbeDuration(indexedMedia.id, cleanFilename)
                .then(() => getOrGenerateThumbnail(indexedMedia.id, cleanFilename, '42'))
                .catch(() => {});
              console.log(`[Catalog] Automatically indexed torrent item: ${metadata.title}`);
            } catch (err) {
              console.error(`[Catalog] Failed to auto-index ${cleanFilename}:`, err.message);
            }

            if (indexedMedia) {
              await importBundledSubtitlesForVideo(i, indexedMedia);
            }

            fileSuccess = true;
            break;
          } catch (streamErr) {
            if (job) {
              job.currentWriteStream = null;
              job.abortController = null;
            }

            const curAfterErr = activeJobs.get(id);
            if (!curAfterErr || curAfterErr.status === 'failed' || curAfterErr.status === 'paused') {
              console.log(`[Torrent] Job ${id} was stopped during file ${i + 1}/${targetFiles.length}, halting.`);
              break;
            }

            lastStreamErr = streamErr;
            console.warn(`[Torrent] File ${i + 1}/${targetFiles.length} (${cleanFilename}) attempt ${attempt}/${MAX_FILE_RETRIES} failed: ${streamErr.message}`);
            if (attempt < MAX_FILE_RETRIES) {
              const backoff = attempt * 4000;
              updateDownload(id, {
                status_text: `Transient network glitch. Retrying [${i + 1}/${targetFiles.length}] in ${backoff / 1000}s...`,
              });
              await new Promise((r) => setTimeout(r, backoff));
            }
          }
        }

        const jobAfterAttempts = activeJobs.get(id);
        if (!jobAfterAttempts || jobAfterAttempts.status === 'failed' || jobAfterAttempts.status === 'paused') {
          break;
        }

        if (!fileSuccess) {
          console.error(`[Torrent] Failed while processing ${cleanFilename} after ${MAX_FILE_RETRIES} attempts:`, lastStreamErr?.message);
          failDownload(id, `File download failed: ${lastStreamErr?.message}`);
          try { activeChunkStore?.clear?.(); } catch (_) {}
          try { torrent.destroy({ destroyStore: true }); } catch (_) {}
          return;
        }
      }

      // Check final state
      const finalJob = activeJobs.get(id);
      if (finalJob && finalJob.status !== 'failed' && finalJob.status !== 'paused') {
        const subSuffix = totalImportedSubtitles > 0
          ? ` + ${totalImportedSubtitles} subtitle(s)`
          : '';
        console.log(`[Torrent] Successfully completed all ${targetFiles.length} file(s)${subSuffix} for: ${torrent.name}`);
        completeDownload(id, isMultiFile ? torrent.name : singleTargetName, totalBytes, isMultiFile || singleFileIndexed, {
          importedSubtitles: totalImportedSubtitles,
        });
      }
      try { activeChunkStore?.clear?.(); } catch (_) {}
      try { torrent.destroy({ destroyStore: true }); } catch (_) {}
    });

    torrent.on('error', (err) => {
      clearInterval(discoveryInterval);
      const cur = activeJobs.get(id);
      if (cur && cur.status !== 'paused') {
        failDownload(id, `Torrent error: ${err.message}`);
      }
    });
  } catch (err) {
    failDownload(id, err.message);
  }
}

/**
 * Handles direct HTTP/HTTPS link download straight into GCS.
 * Allocates a unique GCS filename before opening the write stream so concurrent or repeated
 * generic filenames (e.g. multiple "vid_720p.mp4" links) never overwrite one another.
 */
async function processDirectDownload(id, url, customName, category = '') {
  try {
    const existingJob = activeJobs.get(id) || downloadsDB.getById(id);
    let preferredFilename = customName;
    if (!preferredFilename) {
      const pathname = new URL(url).pathname;
      preferredFilename = path.basename(pathname) || `download-${Date.now()}.mp4`;
    }
    if (!path.extname(preferredFilename)) {
      preferredFilename += '.mp4';
    }

    const gcsPath = await allocateUniqueGcsPath(preferredFilename, {
      jobId: id,
      excludeJobId: id,
      reusePath: existingJob?.gcs_path || null,
    });
    const filename = gcsPath;

    updateDownload(id, {
      name: filename,
      gcs_path: gcsPath,
      status_text: 'Connecting to stream...',
    });

    const headResponse = await axios.head(url, { timeout: 15000 }).catch(() => null);
    const totalBytes = headResponse ? parseInt(headResponse.headers['content-length'] || '0', 10) : 0;

    updateDownload(id, {
      name: filename,
      total_bytes: totalBytes,
      gcs_path: gcsPath,
      status_text: 'Downloading stream...',
    });

    const response = await axios({
      method: 'get',
      url,
      responseType: 'stream',
      timeout: 30000,
    });

    const writeStream = createWriteStream(gcsPath);

    let downloadedBytes = 0;
    let lastTime = Date.now();
    let lastBytes = 0;

    response.data.on('data', (chunk) => {
      downloadedBytes += chunk.length;
      const now = Date.now();
      const elapsed = (now - lastTime) / 1000;

      if (elapsed >= 1) {
        const speed = (downloadedBytes - lastBytes) / elapsed;
        const progress = totalBytes > 0 ? (downloadedBytes / totalBytes) * 100 : 0;

        updateDownload(id, {
          downloaded_bytes: downloadedBytes,
          progress: Math.min(100, Math.round(progress * 10) / 10),
          speed: Math.round(speed),
          status_text: 'Streaming to GCS...',
        });

        lastTime = now;
        lastBytes = downloadedBytes;
      }
    });

    response.data.on('error', (err) => {
      failDownload(id, `Direct stream error: ${err.message}`);
    });

    writeStream.on('error', (err) => {
      failDownload(id, `GCS write error: ${err.message}`);
    });

    writeStream.on('finish', () => {
      console.log(`[Direct] Successfully saved ${gcsPath} to GCS bucket!`);
      completeDownload(id, gcsPath, totalBytes || downloadedBytes);
    });

    response.data.pipe(writeStream);
  } catch (err) {
    failDownload(id, err.message);
  }
}

function updateDownload(id, partial) {
  const job = activeJobs.get(id);
  if (!job) return;

  Object.assign(job, partial);
  downloadsDB.upsert(job);
  broadcastProgress(job);
}

async function completeDownload(id, gcsPath, totalBytes, skipAutoIndex = false, options = {}) {
  const job = activeJobs.get(id);
  if (!job) return;

  const importedSubtitles = Number(options?.importedSubtitles || 0);
  job.status = 'completed';
  job.status_text = importedSubtitles > 0
    ? `Completed & Saved to GCS (${importedSubtitles} subtitle${importedSubtitles === 1 ? '' : 's'})`
    : 'Completed & Saved to GCS';
  job.progress = 100;
  job.speed = 0;
  job.downloaded_bytes = totalBytes;
  downloadsDB.upsert(job);
  broadcastProgress(job);
  activeJobs.delete(id);
  checkAndEmitIdle();

  // Auto-enrich and index into media catalog when not already indexed during download
  if (!skipAutoIndex) {
    try {
      const gcsCreatedAt = await resolveGcsTimestamp(gcsPath);
      const metadata = await enrichMediaMetadata(gcsPath, totalBytes, job.name || '', {
        category: job.category || '',
      });
      const saved = await mediaDB.upsert({
        ...metadata,
        gcs_path: gcsPath,
        gcs_created_at: gcsCreatedAt,
        created_at: gcsCreatedAt,
      });
      getOrProbeDuration(saved.id, gcsPath)
        .then(() => getOrGenerateThumbnail(saved.id, gcsPath, '42'))
        .catch(() => {});
      console.log(`[Catalog] Automatically indexed downloaded media: ${metadata.title}`);
    } catch (err) {
      console.log(`[Catalog] Ingestion completed for ${gcsPath}`);
    } finally {
      releaseReservedGcsPath(gcsPath, id);
    }
  } else {
    releaseReservedGcsPath(gcsPath, id);
  }
}

function failDownload(id, errorMsg) {
  const job = activeJobs.get(id);
  if (job) {
    releaseReservedGcsPath(job.gcs_path, id);
    job.status = 'failed';
    job.error = errorMsg;
    job.status_text = `Failed: ${errorMsg}`;
    downloadsDB.upsert(job);
    broadcastProgress(job);
    activeJobs.delete(id);
    checkAndEmitIdle();
  }
  console.error(`[Download Failed - ${id}]: ${errorMsg}`);
}

function broadcastProgress(data) {
  const {
    torrent,
    chunkStore,
    currentReadStream,
    currentWriteStream,
    childProcess,
    abortController,
    ...cleanData
  } = data;
  downloadEvents.emit('progress', cleanData);
}

export function pauseDownload(id) {
  const job = activeJobs.get(id);
  if (job) {
    if (job.abortController) {
      try { job.abortController.abort(); } catch (_) {}
    }
    if (job.childProcess) {
      try { job.childProcess.kill('SIGKILL'); } catch (_) {}
    }
    if (job.chunkStore) {
      try { job.chunkStore.clear(); } catch (_) {}
    }
    if (job.torrent) {
      try { job.torrent.destroy({ destroyStore: true }); } catch (_) {}
    }
    if (job.currentReadStream) {
      try { job.currentReadStream.destroy(); } catch (_) {}
    }
    if (job.currentWriteStream) {
      try { job.currentWriteStream.destroy(); } catch (_) {}
    }
    job.status = 'paused';
    job.status_text = 'Paused by user';
    job.speed = 0;
    downloadsDB.upsert(job);
    broadcastProgress(job);
    releaseReservedGcsPath(job.gcs_path, id);
    activeJobs.delete(id);
    checkAndEmitIdle();
    return true;
  }
  const dbJob = downloadsDB.getById(id);
  if (dbJob) {
    dbJob.status = 'paused';
    dbJob.status_text = 'Paused by user';
    dbJob.speed = 0;
    downloadsDB.upsert(dbJob);
    broadcastProgress(dbJob);
    return true;
  }
  return false;
}

export async function resumeDownload(id, { isAutoResume = false } = {}) {
  let job = downloadsDB.getById(id);
  if (!job) {
    job = await downloadsDB.getByIdAsync(id);
  }
  if (!job) throw new Error('Download job not found');
  if (activeJobs.has(id)) return activeJobs.get(id);

  job.status = 'downloading';
  job.status_text = 'Resuming download...';
  job.error = null;
  if (!isAutoResume) {
    job.auto_resume_count = 0;
  }
  downloadsDB.upsert(job);
  activeJobs.set(id, { ...job });
  broadcastProgress(job);
  ensureWorkerKeepalive();

  const socialPlatform = typeof job.source_url === 'string' ? detectSocialPlatform(job.source_url) : null;
  if (socialPlatform) {
    processSocialDownload(id, job.source_url, '', job.category || 'others', {
      playlist: job.include_playlist ? true : 'auto',
      maxItems: job.max_items || 50,
    });
  } else if (job.source_type === 'magnet' || job.source_type === 'torrent') {
    const cleanSource = typeof job.source_url === 'string' ? sanitizeMagnetUri(job.source_url) : job.source_url;
    processTorrentDownload(id, cleanSource, job.name, job.category || '');
  } else if (job.source_type === 'direct') {
    processDirectDownload(id, job.source_url, job.name, job.category || '');
  }

  return job;
}

export function cancelDownload(id, shouldUpsert = true) {
  const job = activeJobs.get(id);
  if (job) {
    if (job.abortController) {
      try { job.abortController.abort(); } catch (_) {}
    }
    if (job.childProcess) {
      try { job.childProcess.kill('SIGKILL'); } catch (_) {}
    }
    if (job.chunkStore) {
      try { job.chunkStore.clear(); } catch (_) {}
    }
    if (job.torrent) {
      try { job.torrent.destroy({ destroyStore: true }); } catch (_) {}
    }
    if (job.currentReadStream) {
      try { job.currentReadStream.destroy(); } catch (_) {}
    }
    if (job.currentWriteStream) {
      try { job.currentWriteStream.destroy(); } catch (_) {}
    }
    job.status = 'failed';
    job.error = 'Cancelled by user';
    job.status_text = 'Cancelled by user';
    if (shouldUpsert) {
      downloadsDB.upsert(job);
      broadcastProgress(job);
    }
    releaseReservedGcsPath(job.gcs_path, id);
    activeJobs.delete(id);
    checkAndEmitIdle();
    return true;
  }
  return false;
}

export async function initDownloader() {
  try {
    const list = await downloadsDB.getAllAsync();

    // Clean up stale abandoned direct uploads older than 15 minutes
    const staleDirectUploads = list.filter(
      (d) => d.status === 'uploading' && d.created_at && (Date.now() - new Date(d.created_at).getTime() > 15 * 60 * 1000)
    );
    for (const d of staleDirectUploads) {
      console.log(`[Downloader] Expiring abandoned direct upload: ${d.name} (${d.id})`);
      downloadsDB.upsert({
        ...d,
        status: 'failed',
        error: 'Upload timed out or abandoned by client',
        status_text: 'Upload timed out',
      });
    }

    const downloading = list.filter((d) => d.status === 'downloading');
    for (const dl of downloading) {
      const lastUpdated = dl.updated_at ? new Date(dl.updated_at).getTime() : (dl.created_at ? new Date(dl.created_at).getTime() : 0);
      const ageMs = Date.now() - lastUpdated;
      // Only auto-resume if the job was active within the last 20 minutes; otherwise pause so cold starts stay idle
      if (ageMs > 20 * 60 * 1000) {
        console.log(`[Downloader] Pausing stale in-flight job on startup (${Math.round(ageMs / 60000)}m old): ${dl.name}`);
        await downloadsDB.upsertAsync({
          ...dl,
          status: 'paused',
          speed: 0,
          status_text: 'Paused after idle timeout — click Resume to continue',
        });
      } else if ((dl.auto_resume_count || 0) >= 2) {
        console.warn(`[Downloader] Stopping crash-looping job after ${dl.auto_resume_count} auto-resumes: ${dl.name} (${dl.id})`);
        await downloadsDB.upsertAsync({
          ...dl,
          status: 'failed',
          speed: 0,
          error: 'Worker restarted repeatedly while processing this job. Click Resume to retry.',
          status_text: 'Stopped after repeated restarts — click Resume to retry',
        });
      } else {
        const nextAttempt = (dl.auto_resume_count || 0) + 1;
        await downloadsDB.upsertAsync({
          ...dl,
          auto_resume_count: nextAttempt,
        });
        console.log(`[Downloader] Auto-resuming recent in-flight job on startup (attempt ${nextAttempt}/2): ${dl.name} (${dl.id})`);
        resumeDownload(dl.id, { isAutoResume: true }).catch((err) => console.warn(`[Downloader Auto-Resume Error]:`, err.message));
      }
    }
  } catch (err) {
    console.error('[Downloader Init Error]:', err.message);
  }
}

export default {
  startDownload,
  startTorrentFromBuffer,
  registerDirectUpload,
  completeDirectUpload,
  allocateUniqueGcsPath,
  releaseReservedGcsPath,
  pauseDownload,
  resumeDownload,
  cancelDownload,
  hasActiveDownloads,
  initDownloader,
  downloadEvents,
};

