import express from 'express';
import crypto from 'crypto';
import path from 'path';
import config from '../config/env.js';
import { downloadsDB } from '../db/database.js';
import {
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
  downloadEvents,
} from '../services/downloader.js';
import { requireAuth, requireOwner, generateToken } from '../services/auth.js';
import { getSignedWriteUrl, fileExists } from '../config/gcs.js';

const router = express.Router();

async function forwardToWorker(req, res, targetPath) {
  try {
    const token =
      req.headers.authorization ||
      `Bearer ${generateToken({ id: 'default', name: 'Owner', role: 'owner', is_kids: false })}`;
    const url = `${config.workerServiceUrl.replace(/\/$/, '')}${targetPath}`;
    const response = await fetch(url, {
      method: req.method,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': token,
      },
      body: ['POST', 'PUT', 'PATCH'].includes(req.method) ? JSON.stringify(req.body) : undefined,
    });
    const data = await response.json().catch(() => ({}));
    return res.status(response.status).json(data);
  } catch (err) {
    console.error(`[Worker Forward Error to ${targetPath}]:`, err.message);
    return res.status(502).json({ error: `Worker communication failed: ${err.message}` });
  }
}

router.get('/', requireAuth, requireOwner, async (req, res) => {
  const downloads = await downloadsDB.getAllAsync();
  res.json({ downloads });
});

router.post('/', requireAuth, requireOwner, async (req, res) => {
  if (config.workerServiceUrl && !config.isWorker) {
    return forwardToWorker(req, res, '/api/downloads');
  }

  const { url, name, category, playlist, maxItems } = req.body || {};

  if (!url) {
    return res.status(400).json({ error: 'Download URL is required' });
  }

  try {
    const job = await startDownload(url, name, {
      category,
      playlist: playlist === true ? true : playlist === false ? false : 'auto',
      maxItems: maxItems ? Number(maxItems) : 50,
    });
    res.json({ success: true, download: job });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Request a GCS signed write URL to upload a video or media file directly from browser (Owner-only).
 */
router.post('/request-upload', requireAuth, requireOwner, async (req, res) => {
  const { filename, size, category } = req.body || {};

  if (!filename) {
    return res.status(400).json({ error: 'Filename is required' });
  }

  const cleanFilename = path.basename(filename).replace(/[\r\n\0]/g, '');
  const uploadJobId = crypto.randomUUID();
  let allocatedFilename = null;

  try {
    allocatedFilename = await allocateUniqueGcsPath(cleanFilename, {
      jobId: uploadJobId,
      reservationTtlMs: 30 * 60 * 1000,
    });
    const uploadUrl = await getSignedWriteUrl(allocatedFilename, 180);
    const downloadRecord = registerDirectUpload(allocatedFilename, size || 0, category || '', uploadJobId);

    res.json({
      success: true,
      uploadUrl,
      filename: allocatedFilename,
      downloadId: downloadRecord.id,
    });
  } catch (err) {
    if (allocatedFilename) {
      releaseReservedGcsPath(allocatedFilename, uploadJobId);
    }
    console.error('[Upload Request Error]:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Complete direct upload: auto-indexes and tags file with Gemini AI into the catalog (Owner-only).
 */
router.post('/complete-upload', requireAuth, requireOwner, async (req, res) => {
  const { filename, size, downloadId, category } = req.body || {};

  if (!filename) {
    return res.status(400).json({ error: 'Filename is required' });
  }

  const existingUpload = downloadId
    ? (downloadsDB.getById(downloadId) || (await downloadsDB.getByIdAsync(downloadId).catch(() => null)))
    : null;
  const cleanFilename = path.basename(existingUpload?.gcs_path || filename);

  try {
    const exists = await fileExists(cleanFilename);
    if (!exists) {
      return res.status(400).json({ error: `File "${cleanFilename}" was not found in bucket.` });
    }

    const saved = await completeDirectUpload(downloadId, cleanFilename, size || 0, category || '');
    res.json({ success: true, item: saved });
  } catch (err) {
    console.error('[Upload Complete Error]:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Ingest an uploaded .torrent file buffer (Owner-only).
 */
router.post('/upload-torrent', requireAuth, requireOwner, async (req, res) => {
  if (config.workerServiceUrl && !config.isWorker) {
    return forwardToWorker(req, res, '/api/downloads/upload-torrent');
  }

  const { filename, data, category } = req.body || {};

  if (!data) {
    return res.status(400).json({ error: 'Torrent data is required' });
  }

  try {
    const buffer = Buffer.from(data, 'base64');
    const cleanFilename = path.basename(filename || `torrent-${Date.now()}.torrent`);
    const job = await startTorrentFromBuffer(buffer, cleanFilename, { category });
    res.json({ success: true, download: job });
  } catch (err) {
    console.error('[Upload Torrent Error]:', err);
    res.status(500).json({ error: err.message });
  }
});

router.post('/:id/pause', requireAuth, requireOwner, (req, res) => {
  if (config.workerServiceUrl && !config.isWorker) {
    return forwardToWorker(req, res, `/api/downloads/${req.params.id}/pause`);
  }

  const { id } = req.params;
  const paused = pauseDownload(id);
  res.json({ success: true, paused });
});

router.post('/:id/resume', requireAuth, requireOwner, async (req, res) => {
  if (config.workerServiceUrl && !config.isWorker) {
    return forwardToWorker(req, res, `/api/downloads/${req.params.id}/resume`);
  }

  const { id } = req.params;
  try {
    const job = await resumeDownload(id);
    res.json({ success: true, download: job });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/:id', requireAuth, requireOwner, async (req, res) => {
  if (config.workerServiceUrl && !config.isWorker) {
    return forwardToWorker(req, res, `/api/downloads/${req.params.id}`);
  }

  const { id } = req.params;
  cancelDownload(id, false);
  await downloadsDB.deleteAsync(id);
  res.json({ success: true });
});

/**
 * Internal worker keep-alive endpoint: keeps Cloud Run CPU allocated strictly while a download is active,
 * and closes immediately once all downloads finish so the instance scales to zero ($0/hr).
 */
router.get('/worker-keepalive', (req, res) => {
  if (!hasActiveDownloads()) {
    return res.status(200).send('idle');
  }

  res.setHeader('Content-Type', 'text/plain');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  res.write('active\n');

  const cleanup = () => {
    clearInterval(pingInterval);
    clearTimeout(maxTimer);
    downloadEvents.off('idle', onIdle);
    try { res.end('done\n'); } catch (_) {}
  };

  const onIdle = () => cleanup();
  downloadEvents.once('idle', onIdle);

  const pingInterval = setInterval(() => {
    if (!hasActiveDownloads()) {
      cleanup();
      return;
    }
    try {
      res.write('.\n');
    } catch (_) {
      cleanup();
    }
  }, 15000);

  const maxTimer = setTimeout(() => cleanup(), 12 * 60 * 1000);

  req.on('close', () => {
    clearInterval(pingInterval);
    clearTimeout(maxTimer);
    downloadEvents.off('idle', onIdle);
  });
});

/**
 * Server-Sent Events (SSE) for live download progress updates.
 * Streams real-time progress to clients from local jobs or worker jobs synced via MongoDB.
 * Automatically closes when no downloads are active so idle browser tabs never keep Cloud Run awake.
 */
router.get('/events', requireAuth, requireOwner, async (req, res) => {
  let activeDownloads = [];
  try {
    const all = await downloadsDB.getAllAsync();
    activeDownloads = all.filter((d) => ['downloading', 'uploading', 'queued'].includes(d.status));
  } catch (err) {
    console.error('[SSE events] Error checking downloadsDB:', err.message);
  }

  // If no downloads are active in DB and no local active jobs, exit immediately with 204
  if (activeDownloads.length === 0 && !hasActiveDownloads()) {
    return res.status(204).end();
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  let isCleanedUp = false;
  let pollInterval = null;

  const cleanup = () => {
    if (isCleanedUp) return;
    isCleanedUp = true;
    clearInterval(pingInterval);
    if (pollInterval) clearInterval(pollInterval);
    clearTimeout(maxTimer);
    downloadEvents.off('progress', onLocalProgress);
    downloadEvents.off('idle', onLocalIdle);
    try { res.end(); } catch (_) {}
  };

  const onLocalProgress = (data) => {
    try {
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    } catch (_) {
      cleanup();
    }
  };

  const onLocalIdle = () => {
    try {
      res.write(`data: ${JSON.stringify({ type: 'idle' })}\n\n`);
    } catch (_) {}
    cleanup();
  };

  downloadEvents.on('progress', onLocalProgress);
  downloadEvents.once('idle', onLocalIdle);

  // Send initial ping and current active items
  res.write(': connected\n\n');
  for (const item of activeDownloads) {
    try {
      res.write(`data: ${JSON.stringify(item)}\n\n`);
    } catch (_) {
      cleanup();
      return;
    }
  }

  // Poll MongoDB periodically to stream progress updates (crucial when downloads run on worker service)
  const trackedJobs = new Map();
  for (const item of activeDownloads) {
    trackedJobs.set(item.id, item.status);
  }

  const needsDbPolling = Boolean((config.workerServiceUrl && !config.isWorker) || (activeDownloads.length > 0 && !hasActiveDownloads()));

  if (needsDbPolling) {
    pollInterval = setInterval(async () => {
      try {
        const all = await downloadsDB.getAllAsync();
        const currentActive = all.filter((d) => ['downloading', 'uploading', 'queued'].includes(d.status));

        for (const item of currentActive) {
          trackedJobs.set(item.id, item.status);
          res.write(`data: ${JSON.stringify(item)}\n\n`);
        }

        // Check if any previously active job completed, failed, or paused
        for (const [id] of Array.from(trackedJobs.entries())) {
          const item = all.find((d) => d.id === id);
          if (!item || !['downloading', 'uploading', 'queued'].includes(item.status)) {
            if (item) {
              res.write(`data: ${JSON.stringify(item)}\n\n`);
            }
            trackedJobs.delete(id);
          }
        }

        // If no active downloads exist anywhere, emit idle and finish
        if (currentActive.length === 0 && !hasActiveDownloads()) {
          onLocalIdle();
        }
      } catch (err) {
        cleanup();
      }
    }, 1200);
  }

  // Heartbeat ping every 15s to keep connections alive through reverse proxies
  const pingInterval = setInterval(() => {
    try {
      res.write(': keepalive\n\n');
    } catch (_) {
      cleanup();
    }
  }, 15000);

  // Auto-close connection after 30 minutes safety timeout
  const maxTimer = setTimeout(() => cleanup(), 30 * 60 * 1000);

  req.on('close', cleanup);
});

export default router;
