import express from 'express';
import fs from 'fs';
import path from 'path';
import { mediaDB, playbackDB, ensureMediaCacheFresh, normalizeSeriesKey } from '../db/database.js';
import { scanAndIndexBucket, syncGcsTimestampsOnly, getScanStatus } from '../services/scanner.js';
import { enrichMediaMetadata, isPlaceholderOrGenericPlot, hasVaultPlaceholderMetadata } from '../services/aiTagger.js';
import { getThumbnailRedirectUrl, getOrGenerateThumbnail, getOrProbeDuration } from '../services/transcoder.js';
import { requireAuth, requireOwner, isVaultAuthorized } from '../services/auth.js';
import config from '../config/env.js';

const router = express.Router();

let retagBatchState = {
  inProgress: false,
  total: 0,
  processed: 0,
  updated: 0,
  timestampsSynced: 0,
};

const DEFAULT_SVG_THUMB = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#1e1e24"/>
      <stop offset="100%" stop-color="#0f0f11"/>
    </linearGradient>
  </defs>
  <rect width="640" height="360" fill="url(#bg)"/>
  <circle cx="320" cy="180" r="44" fill="#e50914" opacity="0.9"/>
  <polygon points="312,162 336,180 312,198" fill="#ffffff"/>
  <text x="320" y="260" font-family="Roboto, sans-serif" font-size="16" fill="#808080" text-anchor="middle" font-weight="bold">KODIMI STREAM</text>
</svg>`;

function sendFallbackThumbnail(res) {
  if (res.headersSent) return;
  res.setHeader('Content-Type', 'image/svg+xml');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.status(200).send(DEFAULT_SVG_THUMB);
}

function getProfileId(req) {
  return req.user?.profileId || 'default';
}

// Public/Auth protected media listing
router.get('/', requireAuth, async (req, res) => {
  await ensureMediaCacheFresh();
  const { type, genre, search, limit, offset, adult, is_adult, sort } = req.query;
  const showAdult = adult === 'true' || is_adult === 'true';

  if (showAdult) {
    if (!isVaultAuthorized(req)) {
      return res.status(403).json({ error: 'Vault PIN required to access private media', vaultRequired: true });
    }

    const items = mediaDB.getAll({
      type,
      genre,
      search,
      sort: sort || 'recent',
      limit: limit ? parseInt(limit, 10) : 500,
      offset: offset ? parseInt(offset, 10) : 0,
      isAdult: true,
    });

    return res.json({ items });
  }

  const items = mediaDB.getAll({
    type,
    genre,
    search,
    sort: sort || 'recent',
    limit: limit ? parseInt(limit, 10) : 500,
    offset: offset ? parseInt(offset, 10) : 0,
    isAdult: false,
  });

  res.json({ items });
});

router.get('/genres', requireAuth, async (req, res) => {
  await ensureMediaCacheFresh();
  const genres = mediaDB.getAllGenres();
  res.json({ genres });
});

router.get('/continue-watching', requireAuth, async (req, res) => {
  await ensureMediaCacheFresh();
  const profileId = getProfileId(req);
  const showAdult = req.query.adult === 'true' || req.query.is_adult === 'true';
  const allowAdult = showAdult && isVaultAuthorized(req);
  const items = playbackDB.getContinueWatching(profileId, 15, allowAdult);
  res.json({ items });
});

// Grouped TV Series catalog
router.get('/series', requireAuth, async (req, res) => {
  await ensureMediaCacheFresh();
  const { search, limit, adult, is_adult } = req.query;
  const showAdult = adult === 'true' || is_adult === 'true';

  if (showAdult && !isVaultAuthorized(req)) {
    return res.status(403).json({ error: 'Vault PIN required to access private series', vaultRequired: true });
  }

  const items = mediaDB.getSeriesGrouped({
    search,
    limit: limit ? parseInt(limit, 10) : 100,
    isAdult: showAdult,
  });

  res.json({ items });
});

// Get all seasons and episodes for a series
router.get('/series/:name/seasons', requireAuth, async (req, res) => {
  await ensureMediaCacheFresh();
  const { adult, is_adult } = req.query;
  const showAdult = adult === 'true' || is_adult === 'true';

  if (showAdult && !isVaultAuthorized(req)) {
    return res.status(403).json({ error: 'Vault PIN required to access private series', vaultRequired: true });
  }

  const seriesName = decodeURIComponent(req.params.name);
  const profileId = getProfileId(req);
  const data = mediaDB.getSeriesSeasons(seriesName, showAdult, profileId);
  res.json(data);
});

// Re-tag all episodes of a TV series with optional disambiguation matchHint (Owner-only)
router.post('/series/:name/retag', requireAuth, requireOwner, async (req, res) => {
  await ensureMediaCacheFresh();
  const seriesName = decodeURIComponent(req.params.name);
  const matchHint = typeof req.body?.matchHint === 'string' ? req.body.matchHint.trim() : '';
  const showAdult = req.body?.adult === true || req.query.adult === 'true';

  if (showAdult && !isVaultAuthorized(req)) {
    return res.status(403).json({ error: 'Vault PIN required', vaultRequired: true });
  }

  const targetKey = normalizeSeriesKey(seriesName);
  const allItems = mediaDB.getAll({ limit: 2000, isAdult: showAdult });
  const episodes = allItems.filter(
    (m) => (m.type === 'series' || Boolean(m.series_name)) && normalizeSeriesKey(m.series_name || m.title || '') === targetKey
  );

  if (episodes.length === 0) {
    return res.status(404).json({ error: `No episodes found for series "${seriesName}"` });
  }

  // Sort chronologically so S01E01 enriches first and seeds canonical series_plot / year
  episodes.sort((a, b) => (a.season || 0) - (b.season || 0) || (a.episode || 0) - (b.episode || 0));

  let updatedCount = 0;
  let finalSeriesName = seriesName;

  for (let i = 0; i < episodes.length; i++) {
    const ep = episodes[i];
    try {
      const ignoreAdultHeuristic = ep.vault_override === 'public' || !showAdult;
      const updatedMeta = await enrichMediaMetadata(ep.filename || ep.gcs_path, ep.size_bytes, '', {
        matchHint: matchHint || seriesName,
        ignoreAdultHeuristic,
      });
      const resolvedAdult =
        ep.vault_override === 'public' ? false : Boolean(ep.is_adult || updatedMeta.is_adult);
      const saved = await mediaDB.upsert(
        {
          ...ep,
          ...updatedMeta,
          id: ep.id,
          gcs_path: ep.gcs_path,
          gcs_created_at: ep.gcs_created_at,
          created_at: ep.created_at,
          is_adult: resolvedAdult,
          vault_override: ep.vault_override ?? null,
        },
        ep.vault_override === 'public'
      );
      if (saved.series_name) {
        finalSeriesName = saved.series_name;
      }
      updatedCount++;
      if (i < episodes.length - 1) {
        await new Promise((r) => setTimeout(r, 450));
      }
    } catch (err) {
      console.warn(`[Series Retag] Failed on ${ep.filename}:`, err.message);
    }
  }

  const seriesData = mediaDB.getSeriesSeasons(finalSeriesName, showAdult);
  res.json({ success: true, updatedCount, seriesName: finalSeriesName, data: seriesData });
});

// Move an entire TV series or social playlist to another category (Owner-only)
router.patch('/series/:name/category', requireAuth, requireOwner, async (req, res) => {
  await ensureMediaCacheFresh();
  const seriesName = decodeURIComponent(req.params.name);
  const { category } = req.body || {};
  const showAdult = req.body?.adult === true || req.query.adult === 'true';

  if (showAdult && !isVaultAuthorized(req)) {
    return res.status(403).json({ error: 'Vault PIN required', vaultRequired: true });
  }
  if (!category) {
    return res.status(400).json({ error: 'category is required (movie, series, documentary, or others)' });
  }

  try {
    const result = await mediaDB.updateSeriesCategory(seriesName, category, showAdult);
    if (!result) {
      return res.status(404).json({ error: `No items found for series "${seriesName}"` });
    }
    const profileId = getProfileId(req);
    const data = mediaDB.getSeriesSeasons(result.seriesName, showAdult, profileId);
    res.json({ success: true, updatedCount: result.updatedCount, seriesName: result.seriesName, data });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Rename an entire TV series or social playlist (Owner-only; requires Vault PIN if private)
router.patch('/series/:name/title', requireAuth, requireOwner, async (req, res) => {
  await ensureMediaCacheFresh();
  const seriesName = decodeURIComponent(req.params.name);
  const { title } = req.body || {};
  const showAdult = req.body?.adult === true || req.query.adult === 'true';

  if (showAdult && !isVaultAuthorized(req)) {
    return res.status(403).json({ error: 'Vault PIN required', vaultRequired: true });
  }
  if (!title || !String(title).trim()) {
    return res.status(400).json({ error: 'title is required' });
  }

  try {
    const result = await mediaDB.renameSeries(seriesName, title, showAdult);
    if (!result) {
      return res.status(404).json({ error: `No items found for series "${seriesName}"` });
    }
    const profileId = getProfileId(req);
    const data = mediaDB.getSeriesSeasons(result.seriesName, showAdult, profileId);
    res.json({ success: true, updatedCount: result.updatedCount, seriesName: result.seriesName, data });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Add or remove tags/genres across an entire TV series or social playlist (Owner-only)
router.patch('/series/:name/tags', requireAuth, requireOwner, async (req, res) => {
  await ensureMediaCacheFresh();
  const seriesName = decodeURIComponent(req.params.name);
  const { addTags, removeTags, addGenres, removeGenres } = req.body || {};
  const showAdult = req.body?.adult === true || req.query.adult === 'true';

  if (showAdult && !isVaultAuthorized(req)) {
    return res.status(403).json({ error: 'Vault PIN required', vaultRequired: true });
  }

  try {
    const result = await mediaDB.updateSeriesTags(
      seriesName,
      { addTags, removeTags, addGenres, removeGenres },
      showAdult
    );
    if (!result) {
      return res.status(404).json({ error: `No items found for series "${seriesName}"` });
    }
    const profileId = getProfileId(req);
    const data = mediaDB.getSeriesSeasons(result.seriesName, showAdult, profileId);
    res.json({ success: true, updatedCount: result.updatedCount, seriesName: result.seriesName, data });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Rename an entire TV series or social playlist (Owner-only; requires Vault PIN if private)
router.patch('/series/:name/title', requireAuth, requireOwner, async (req, res) => {
  await ensureMediaCacheFresh();
  const seriesName = decodeURIComponent(req.params.name);
  const { title } = req.body || {};
  const showAdult = req.body?.adult === true || req.query.adult === 'true';

  if (showAdult && !isVaultAuthorized(req)) {
    return res.status(403).json({ error: 'Vault PIN required', vaultRequired: true });
  }
  if (!title || !String(title).trim()) {
    return res.status(400).json({ error: 'title is required' });
  }

  try {
    const result = await mediaDB.renameSeries(seriesName, title, showAdult);
    if (!result) {
      return res.status(404).json({ error: `No items found for series "${seriesName}"` });
    }
    const profileId = getProfileId(req);
    const data = mediaDB.getSeriesSeasons(result.seriesName, showAdult, profileId);
    res.json({ success: true, updatedCount: result.updatedCount, seriesName: result.seriesName, data });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/retag-status', requireAuth, requireOwner, (req, res) => {
  res.json(retagBatchState);
});

router.post('/retag-inaccurate', requireAuth, requireOwner, async (req, res) => {
  if (retagBatchState.inProgress) {
    return res.json({ message: 'Synopsis backfill already in progress', status: retagBatchState });
  }

  const forceAll = Boolean(req.body?.forceAll);
  const maxItems = Math.min(1000, Math.max(1, parseInt(req.body?.limit || '250', 10)));

  retagBatchState = {
    inProgress: true,
    total: 0,
    processed: 0,
    updated: 0,
    timestampsSynced: 0,
  };

  // Run non-blocking in background so Cloud Run / HTTP clients never time out
  (async () => {
    try {
      await ensureMediaCacheFresh(true);
      retagBatchState.timestampsSynced = await syncGcsTimestampsOnly();

      const publicItems = mediaDB.getAll({ limit: 2000, isAdult: false });
      const candidates = publicItems
        .filter(
          (item) =>
            forceAll ||
            isPlaceholderOrGenericPlot(item.plot) ||
            (item.type === 'series' && isPlaceholderOrGenericPlot(item.series_plot))
        )
        .slice(0, maxItems);

      retagBatchState.total = candidates.length;

      for (const item of candidates) {
        try {
          const ignoreAdultHeuristic = item.vault_override === 'public';
          const enriched = await enrichMediaMetadata(item.filename || item.gcs_path, item.size_bytes, '', {
            ignoreAdultHeuristic,
          });
          await mediaDB.upsert(
            {
              ...item,
              ...enriched,
              id: item.id,
              gcs_path: item.gcs_path,
              gcs_created_at: item.gcs_created_at,
              created_at: item.created_at,
              is_adult: Boolean(item.is_adult),
              vault_override: item.vault_override ?? null,
            },
            ignoreAdultHeuristic
          );
          retagBatchState.updated++;
        } catch (err) {
          console.warn(`[Backfill Retag] Failed for ${item.filename}:`, err.message);
        }
        retagBatchState.processed++;
        await new Promise((r) => setTimeout(r, 900));
      }
    } catch (err) {
      console.error('[Backfill Retag] Error:', err.message);
    } finally {
      retagBatchState.inProgress = false;
    }
  })();

  res.json({ message: 'GCS timestamp sync & synopsis backfill initiated in background', status: retagBatchState });
});

router.get('/sync-status', requireAuth, requireOwner, (req, res) => {
  res.json(getScanStatus());
});

router.post('/sync-bucket', requireAuth, requireOwner, (req, res) => {
  // Run scan in background
  scanAndIndexBucket();
  res.json({ message: 'Bucket scan initiated in background', status: getScanStatus() });
});

router.get('/:id/thumbnail', async (req, res) => {
  const item = mediaDB.getById(req.params.id);
  if (!item) {
    return sendFallbackThumbnail(res);
  }

  if (item.is_adult && !isVaultAuthorized(req)) {
    return res.status(403).send('Vault PIN required');
  }

  try {
    const variant = req.query.variant || 'random';

    // 1. Zero-CPU fast path: redirect directly to cached GCS Signed Read URL if thumbnail exists in GCS
    const redirectUrl = await getThumbnailRedirectUrl(item.id, item.gcs_path, variant);
    if (redirectUrl) {
      res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
      return res.redirect(302, redirectUrl);
    }

    // 2. Fallback: generate if brand-new item not yet in GCS
    const thumbPath = await getOrGenerateThumbnail(item.id, item.gcs_path, variant);
    if (!thumbPath || !fs.existsSync(thumbPath) || fs.statSync(thumbPath).size === 0) {
      return sendFallbackThumbnail(res);
    }

    const ext = path.extname(thumbPath).toLowerCase();
    const isSvg = ext === '.svg';
    const contentType = isSvg ? 'image/svg+xml' : 'image/jpeg';

    res.setHeader('Content-Type', contentType);
    if (isSvg) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
    }
    res.sendFile(path.resolve(thumbPath), (err) => {
      if (err && !res.headersSent) {
        sendFallbackThumbnail(res);
      }
    });
  } catch (err) {
    sendFallbackThumbnail(res);
  }
});

router.get('/:id/duration', requireAuth, async (req, res) => {
  await ensureMediaCacheFresh();
  const item = mediaDB.getById(req.params.id);
  if (!item) {
    return res.status(404).json({ error: 'Media not found' });
  }

  if (item.is_adult && !isVaultAuthorized(req)) {
    return res.status(403).json({ error: 'Vault PIN required' });
  }

  try {
    const duration = await getOrProbeDuration(item.id, item.gcs_path);
    res.json({ duration });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/:id', requireAuth, async (req, res) => {
  await ensureMediaCacheFresh();
  const item = mediaDB.getById(req.params.id);
  if (!item) {
    return res.status(404).json({ error: 'Media not found' });
  }

  if (item.is_adult && !isVaultAuthorized(req)) {
    return res.status(403).json({ error: 'Vault PIN required to access private media', vaultRequired: true });
  }

  // Trigger background duration probing if missing
  if (!item.duration || item.duration <= 0) {
    getOrProbeDuration(item.id, item.gcs_path).catch(() => {});
  }

  const profileId = getProfileId(req);
  const progress = playbackDB.getProgress(item.id, profileId);
  res.json({ item, progress });
});

router.post('/:id/retag', requireAuth, requireOwner, async (req, res) => {
  await ensureMediaCacheFresh();
  const item = mediaDB.getById(req.params.id);
  if (!item) {
    return res.status(404).json({ error: 'Media not found' });
  }
  if (item.is_adult && !isVaultAuthorized(req)) {
    return res.status(403).json({ error: 'Vault PIN required', vaultRequired: true });
  }

  try {
    const matchHint = typeof req.body?.matchHint === 'string' ? req.body.matchHint.trim() : '';
    const ignoreAdultHeuristic =
      item.vault_override === 'public' || (!item.is_adult && Boolean(matchHint));
    const updatedMeta = await enrichMediaMetadata(item.filename || item.gcs_path, item.size_bytes, '', {
      matchHint,
      ignoreAdultHeuristic,
    });
    const resolvedAdult =
      item.vault_override === 'public' ? false : Boolean(item.is_adult || updatedMeta.is_adult);
    const updated = await mediaDB.upsert(
      {
        ...item,
        ...updatedMeta,
        id: item.id,
        gcs_path: item.gcs_path,
        gcs_created_at: item.gcs_created_at,
        created_at: item.created_at,
        is_adult: resolvedAdult,
        vault_override: item.vault_override ?? null,
      },
      item.vault_override === 'public'
    );
    res.json({ success: true, item: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.patch('/:id/category', requireAuth, requireOwner, async (req, res) => {
  const { category } = req.body || {};
  if (!category) {
    return res.status(400).json({ error: 'category is required (movie, series, documentary, or others)' });
  }
  try {
    const updated = await mediaDB.updateCategory(req.params.id, category);
    if (!updated) {
      return res.status(404).json({ error: 'Media not found' });
    }
    res.json({ success: true, item: updated });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Add or remove tags/genres on an individual media item (Owner-only)
router.patch('/:id/tags', requireAuth, requireOwner, async (req, res) => {
  await ensureMediaCacheFresh();
  const { addTags, removeTags, addGenres, removeGenres } = req.body || {};
  try {
    const updated = await mediaDB.updateTags(req.params.id, {
      addTags,
      removeTags,
      addGenres,
      removeGenres,
    });
    if (!updated) {
      return res.status(404).json({ error: 'Media not found' });
    }
    res.json({ success: true, item: updated });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Rename an individual media item in either Public Library or Private Vault (Owner-only)
router.patch('/:id/title', requireAuth, requireOwner, async (req, res) => {
  await ensureMediaCacheFresh();
  const item = mediaDB.getById(req.params.id);
  if (!item) {
    return res.status(404).json({ error: 'Media not found' });
  }
  if (item.is_adult && !isVaultAuthorized(req)) {
    return res.status(403).json({ error: 'Vault PIN required to rename private media', vaultRequired: true });
  }

  const { title } = req.body || {};
  if (!title || !String(title).trim()) {
    return res.status(400).json({ error: 'title is required' });
  }

  try {
    const updated = await mediaDB.rename(req.params.id, title);
    console.log(`[Rename] "${item.title}" -> "${updated.title}" (${updated.is_adult ? 'Private Vault' : 'Public Library'})`);
    res.json({ success: true, item: updated });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/:id/vault-toggle', requireAuth, requireOwner, async (req, res) => {
  await ensureMediaCacheFresh();
  const item = mediaDB.getById(req.params.id);
  if (!item) {
    return res.status(404).json({ error: 'Media not found' });
  }
  if (item.is_adult && !isVaultAuthorized(req)) {
    return res.status(403).json({ error: 'Vault PIN required', vaultRequired: true });
  }

  const { is_adult } = req.body || {};
  const newAdultState = typeof is_adult === 'boolean' ? is_adult : !item.is_adult;
  const nextOverride = newAdultState ? 'vault' : 'public';

  let payload = {
    ...item,
    is_adult: newAdultState,
    vault_override: nextOverride,
  };

  // When restoring an item from Private Vault -> Public Library, strip vault placeholders
  // and automatically re-enrich metadata with Gemini search grounding.
  if (!newAdultState && hasVaultPlaceholderMetadata(item)) {
    const cleanGenres = (Array.isArray(item.genres) ? item.genres : []).filter(
      (g) => !/^(adult|erotic|18\+|nsfw|private|xxx)$/i.test(String(g).trim())
    );
    const cleanTags = (Array.isArray(item.tags) ? item.tags : []).filter(
      (t) => !/^(private|18\+|adult|nsfw|xxx)$/i.test(String(t).trim())
    );
    const vaultImgRe = /photo-1518173946687-a4c8892bbd9f/i;
    const sanitized = {
      ...item,
      genres: cleanGenres,
      tags: cleanTags,
      plot: String(item.plot || '').trim() === 'Private Media content.' ? '' : item.plot,
      poster_url: vaultImgRe.test(String(item.poster_url || '')) ? null : item.poster_url,
      backdrop_url: vaultImgRe.test(String(item.backdrop_url || '')) ? null : item.backdrop_url,
      is_adult: false,
      vault_override: 'public',
    };

    try {
      const enriched = await enrichMediaMetadata(item.filename || item.gcs_path, item.size_bytes, '', {
        ignoreAdultHeuristic: true,
      });
      payload = {
        ...sanitized,
        ...enriched,
        id: item.id,
        gcs_path: item.gcs_path,
        filename: item.filename,
        gcs_created_at: item.gcs_created_at,
        created_at: item.created_at,
        duration: item.duration,
        bitrate_kbps: item.bitrate_kbps,
        audio_tracks: item.audio_tracks,
        custom_subtitles: item.custom_subtitles,
        is_adult: false,
        vault_override: 'public',
      };
    } catch (err) {
      console.warn(`[Vault Toggle] Auto-enrichment fallback for "${item.filename}": ${err.message}`);
      payload = sanitized;
    }
  }

  const updated = await mediaDB.upsert(payload, true);

  console.log(`[Vault Toggle] Moved "${updated.title}" to ${newAdultState ? 'Private Vault' : 'Public Library'} (override=${nextOverride})`);
  res.json({ success: true, item: updated, is_adult: newAdultState });
});

router.delete('/:id', requireAuth, requireOwner, (req, res) => {
  mediaDB.delete(req.params.id);
  res.json({ success: true });
});

router.post('/playback/progress', requireAuth, async (req, res) => {
  const { mediaId, currentTime, duration, completed } = req.body || {};
  if (!mediaId) {
    return res.status(400).json({ error: 'mediaId is required' });
  }

  const profileId = getProfileId(req);
  const saved = await playbackDB.saveProgress(mediaId, currentTime, duration, completed, profileId);
  res.json({ success: true, progress: saved });
});

router.delete('/playback/:mediaId', requireAuth, async (req, res) => {
  const { mediaId } = req.params;
  if (!mediaId) {
    return res.status(400).json({ error: 'mediaId is required' });
  }

  const profileId = getProfileId(req);
  const saved = await playbackDB.markCompleted(mediaId, profileId);
  res.json({ success: true, progress: saved });
});

export default router;
