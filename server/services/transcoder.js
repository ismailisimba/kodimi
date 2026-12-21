import ffmpeg from 'fluent-ffmpeg';
import { execFileSync } from 'node:child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createReadStream, getFileMetadata, getSignedReadUrl, getBucket } from '../config/gcs.js';
import { mediaDB } from '../db/database.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const thumbsDir = path.resolve(__dirname, '../../data/thumbnails');
const subsDir = path.resolve(__dirname, '../../data/subtitles');

if (!fs.existsSync(thumbsDir)) {
  fs.mkdirSync(thumbsDir, { recursive: true });
}
if (!fs.existsSync(subsDir)) {
  fs.mkdirSync(subsDir, { recursive: true });
}

// In-flight deduplication & caching maps
const inFlightThumbs = new Map();
const inFlightSubtitles = new Map();
const signedReadUrlCache = new Map();

// Active FFmpeg process registry keyed by playback session ID (prevents zombie FFmpeg processes & Cloud Run 429s)
const activeSessionStreams = new Map();

// Cached FFmpeg encoder availability
let detectedEncoders = null;

/**
 * Probes local FFmpeg binary once for available modern video encoders (SVT-AV1, x265, x264).
 */
export function detectAvailableEncoders() {
  if (detectedEncoders) return detectedEncoders;
  try {
    const out = execFileSync('ffmpeg', ['-hide_banner', '-encoders'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    detectedEncoders = {
      av1: /\blibsvtav1\b/.test(out),
      hevc: /\blibx265\b/.test(out),
      h264: /\blibx264\b/.test(out),
    };
  } catch (_) {
    detectedEncoders = { av1: false, hevc: false, h264: true };
  }
  console.log(`[Transcoder] Available video encoders: AV1=${detectedEncoders.av1}, HEVC=${detectedEncoders.hevc}, H264=${detectedEncoders.h264}`);
  return detectedEncoders;
}

/**
 * Resolves the best available server encoder matching the client's requested codec capability.
 */
export function resolveTargetCodec(requestedCodec = 'h264', encoders = detectAvailableEncoders()) {
  const norm = (requestedCodec || 'h264').toLowerCase().trim();
  if (norm === 'av1') {
    if (encoders.av1) return 'av1';
    if (encoders.hevc) return 'hevc';
    return 'h264';
  }
  if (norm === 'hevc' || norm === 'x265' || norm === 'h265') {
    if (encoders.hevc) return 'hevc';
    return 'h264';
  }
  return 'h264';
}

export const RESOLUTION_PROFILES = {
  '144p': {
    width: 256,
    height: 144,
    videoBitrate: '125k',
    av1MaxrateKbps: 85,
    av1Crf: 42,
    hevcMaxrateKbps: 95,
    hevcCrf: 34,
    h264MaxrateKbps: 125,
    h264Crf: 30,
    minFloorKbps: 55,
    sourceScaleRatio: 0.16,
    audioBitrate: '48k',
    audioKbps: 48,
  },
  '240p': {
    width: 426,
    height: 240,
    videoBitrate: '210k',
    av1MaxrateKbps: 140,
    av1Crf: 40,
    hevcMaxrateKbps: 155,
    hevcCrf: 32,
    h264MaxrateKbps: 210,
    h264Crf: 29,
    minFloorKbps: 90,
    sourceScaleRatio: 0.25,
    audioBitrate: '48k',
    audioKbps: 48,
  },
  '360p': {
    width: 640,
    height: 360,
    videoBitrate: '340k',
    av1MaxrateKbps: 230,
    av1Crf: 38,
    hevcMaxrateKbps: 250,
    hevcCrf: 31,
    h264MaxrateKbps: 340,
    h264Crf: 28,
    minFloorKbps: 140,
    sourceScaleRatio: 0.36,
    audioBitrate: '64k',
    audioKbps: 64,
  },
  '480p': {
    width: 854,
    height: 480,
    videoBitrate: '550k',
    av1MaxrateKbps: 380,
    av1Crf: 36,
    hevcMaxrateKbps: 420,
    hevcCrf: 30,
    h264MaxrateKbps: 550,
    h264Crf: 27,
    minFloorKbps: 220,
    sourceScaleRatio: 0.50,
    audioBitrate: '64k',
    audioKbps: 64,
  },
  '720p': {
    width: 1280,
    height: 720,
    videoBitrate: '950k',
    av1MaxrateKbps: 680,
    av1Crf: 34,
    hevcMaxrateKbps: 740,
    hevcCrf: 29,
    h264MaxrateKbps: 950,
    h264Crf: 26,
    minFloorKbps: 340,
    sourceScaleRatio: 0.68,
    audioBitrate: '96k',
    audioKbps: 96,
  },
  '1080p-low': {
    width: 1920,
    height: 1080,
    videoBitrate: '1250k',
    av1MaxrateKbps: 1150,
    av1Crf: 32,
    hevcMaxrateKbps: 1250,
    hevcCrf: 28,
    h264MaxrateKbps: 1650,
    h264Crf: 25,
    minFloorKbps: 550,
    sourceScaleRatio: 0.85,
    smartRemuxThresholdKbps: 1450,
    audioBitrate: '96k',
    audioKbps: 96,
  },
  '1080p': {
    width: 1920,
    height: 1080,
    videoBitrate: '1250k',
    av1MaxrateKbps: 1150,
    av1Crf: 32,
    hevcMaxrateKbps: 1250,
    hevcCrf: 28,
    h264MaxrateKbps: 1650,
    h264Crf: 25,
    minFloorKbps: 550,
    sourceScaleRatio: 0.85,
    smartRemuxThresholdKbps: 1450,
    audioBitrate: '96k',
    audioKbps: 96,
  },
};

/**
 * Computes source bitrate (in kbps) from size_bytes & duration, and produces an
 * optimized transcode plan that never inflates bitrate above the original source.
 */
export function computeEffectiveTranscodePlan(item, quality, requestedCodec = 'h264', options = {}) {
  const profile = RESOLUTION_PROFILES[quality] || RESOLUTION_PROFILES['360p'];
  const codec = resolveTargetCodec(requestedCodec, options.encoders);

  let sourceTotalKbps = item?.bitrate_kbps > 0 ? item.bitrate_kbps : 0;
  if (!sourceTotalKbps && item?.size_bytes > 0 && item?.duration > 0) {
    sourceTotalKbps = Math.round((item.size_bytes * 8) / (item.duration * 1000));
  }

  let baseMaxrateKbps = profile.h264MaxrateKbps;
  let crf = profile.h264Crf;
  if (codec === 'av1') {
    baseMaxrateKbps = profile.av1MaxrateKbps;
    crf = profile.av1Crf;
  } else if (codec === 'hevc') {
    baseMaxrateKbps = profile.hevcMaxrateKbps;
    crf = profile.hevcCrf;
  }

  // Determine whether source video codec is compatible with direct fMP4 stream-copy on this client
  const srcCodecRaw = `${item?.video_codec || ''} ${item?.filename || ''} ${item?.gcs_path || ''}`.toLowerCase();
  const isSourceHevc = /\b(hevc|x265|h265|h\.265)\b/.test(srcCodecRaw);
  const isSourceAv1 = /\b(av1|av01)\b/.test(srcCodecRaw);
  const clientSupportsHevc = Boolean(options.clientSupportsHevc || codec === 'hevc');
  const clientSupportsAv1 = Boolean(options.clientSupportsAv1 || codec === 'av1');

  const canClientDecodeSourceCopy = isSourceHevc
    ? clientSupportsHevc
    : isSourceAv1
      ? clientSupportsAv1
      : true; // H.264 / AVC is universally supported

  // Smart Remux for 1080p-low: if original file is already low-bandwidth (e.g. ~180MB 1080p episode <= 1450 kbps),
  // avoid wasting CPU or losing quality by copying the already-optimized video stream directly!
  const is1080Low = quality === '1080p-low' || quality === '1080p';
  const shouldSmartRemux = Boolean(
    is1080Low &&
    profile.smartRemuxThresholdKbps &&
    sourceTotalKbps > 0 &&
    sourceTotalKbps <= profile.smartRemuxThresholdKbps &&
    canClientDecodeSourceCopy
  );

  // Proportional downscale bitrate ceiling: ensures 720p/480p/360p ALWAYS consume less bandwidth than Original
  let effectiveMaxrateKbps = baseMaxrateKbps;
  if (sourceTotalKbps > 0) {
    const estimatedSourceVideoKbps = Math.max(120, sourceTotalKbps - 128);
    const proportionalCapKbps = Math.round(estimatedSourceVideoKbps * profile.sourceScaleRatio);
    const clampedCap = Math.max(profile.minFloorKbps, proportionalCapKbps);
    // Never exceed profile maxrate, and if source is ultra-compact, cap below source video bitrate
    effectiveMaxrateKbps = Math.min(baseMaxrateKbps, clampedCap);
    if (effectiveMaxrateKbps >= estimatedSourceVideoKbps && estimatedSourceVideoKbps > profile.minFloorKbps) {
      effectiveMaxrateKbps = Math.max(profile.minFloorKbps, Math.round(estimatedSourceVideoKbps * 0.8));
    }
  }

  return {
    codec,
    profile,
    crf,
    sourceTotalKbps,
    baseMaxrateKbps,
    effectiveMaxrateKbps,
    bufsizeKbps: effectiveMaxrateKbps * 2,
    audioBitrate: profile.audioBitrate,
    shouldSmartRemux,
    isSourceHevc,
  };
}

/**
 * Returns a cached GCS V4 Signed Read URL so repeated seeks resolve in 0ms.
 */
async function getCachedSignedReadUrl(gcsPath, expiresInMinutes = 120) {
  const cached = signedReadUrlCache.get(gcsPath);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.url;
  }
  const url = await getSignedReadUrl(gcsPath, expiresInMinutes);
  const ttlMs = Math.max(1, expiresInMinutes - 15) * 60 * 1000;
  signedReadUrlCache.set(gcsPath, {
    url,
    expiresAt: Date.now() + ttlMs,
  });
  return url;
}

/**
 * Registers an FFmpeg command for a playback session, immediately terminating any prior
 * FFmpeg process on the same session and binding cleanup to res.on('close') (Node 22 safe).
 */
export function registerActiveStream(sessionKey, command, res) {
  if (sessionKey && activeSessionStreams.has(sessionKey)) {
    const prev = activeSessionStreams.get(sessionKey);
    activeSessionStreams.delete(sessionKey);
    try {
      prev.kill('SIGKILL');
    } catch (_) {}
  }

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (sessionKey && activeSessionStreams.get(sessionKey) === command) {
      activeSessionStreams.delete(sessionKey);
    }
    try {
      command.kill('SIGKILL');
    } catch (_) {}
  };

  if (sessionKey) {
    activeSessionStreams.set(sessionKey, command);
  }

  res.on('close', cleanup);
  res.on('error', cleanup);
  command.on('end', () => {
    if (sessionKey && activeSessionStreams.get(sessionKey) === command) {
      activeSessionStreams.delete(sessionKey);
    }
  });

  return cleanup;
}

export function getActiveStreamCount() {
  return activeSessionStreams.size;
}

/**
 * Builds the exact FFmpeg input and output option arrays for Original Remux (-c:v copy -c:a aac),
 * preserving B-frame PTS/DTS alignment and keyframe-locked A/V lip-sync across seeks.
 */
export function buildOriginalRemuxOptions(startTimeSeconds = 0, options = {}) {
  const audioBitrate = options.audioBitrate || '160k';
  const isSourceHevc = Boolean(options.isSourceHevc);
  const parsedAudioIdx = parseAudioTrackParam(options.audioTrackIndex);
  const audioTrackIndex = parsedAudioIdx !== null ? parsedAudioIdx : 0;

  const inputOptions = [
    '-probesize', '5000000',
    '-analyzeduration', '5000000',
    '-fflags', '+genpts',
  ];

  if (startTimeSeconds > 0) {
    // Lock audio seek to the exact same video keyframe so -c:v copy and -c:a aac start at identical timestamps
    inputOptions.push('-noaccurate_seek');
  }

  const audioFilter = startTimeSeconds > 0
    ? 'aresample=async=1'
    : 'aresample=async=1:first_pts=0';

  const outputOptions = [
    '-map', '0:v:0',
    '-map', `0:a:${audioTrackIndex}?`,
    '-c:v', 'copy',
  ];

  if (isSourceHevc) {
    outputOptions.push('-tag:v', 'hvc1');
  }

  outputOptions.push(
    '-c:a', 'aac',
    '-b:a', audioBitrate,
    '-ar', '48000',
    '-ac', '2',
    '-af', audioFilter,
    '-avoid_negative_ts', 'make_zero',
    '-max_muxing_queue_size', '2048',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    '-flush_packets', '1'
  );

  return { inputOptions, outputOptions };
}

/**
 * Handles direct Range-request streaming for original resolution (Raw Passthrough).
 */
export async function streamOriginalDirect(gcsPath, req, res) {
  let clientClosed = false;
  res.on('close', () => {
    clientClosed = true;
  });

  const metadata = await getFileMetadata(gcsPath);
  if (clientClosed || res.destroyed || res.writableEnded) return;

  const fileSize = metadata.size;
  const range = req.headers.range;

  const isMkv = gcsPath.toLowerCase().endsWith('.mkv');
  const contentType = isMkv ? 'video/x-matroska' : metadata.contentType || 'video/mp4';

  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
    const chunkSize = end - start + 1;

    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': contentType,
    });

    const stream = createReadStream(gcsPath, { start, end });
    res.on('close', () => {
      try { stream.destroy(); } catch (_) {}
    });
    stream.on('error', (err) => {
      if (!clientClosed) console.error(`[Stream Error - ${gcsPath}]:`, err.message);
      if (!res.headersSent) res.status(500).end();
    });
    stream.pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Accept-Ranges': 'bytes',
      'Content-Type': contentType,
    });

    const stream = createReadStream(gcsPath);
    res.on('close', () => {
      try { stream.destroy(); } catch (_) {}
    });
    stream.on('error', (err) => {
      if (!clientClosed) console.error(`[Stream Error - ${gcsPath}]:`, err.message);
      if (!res.headersSent) res.status(500).end();
    });
    stream.pipe(res);
  }
}

/**
 * Rejects mid-stream HTTP byte-range requests (Range: bytes=<start>- with start > 0)
 * on dynamic FFmpeg fMP4 streams that always start at PTS=0.
 * Prevents browsers from silently restarting FFmpeg from byte 0 on socket drops
 * and routes stream handoff cleanly through KodimiPlayer's time-aware reconnect.
 */
export function rejectNonZeroByteRange(req, res) {
  const rangeHeader = req?.headers?.range;
  if (!rangeHeader || typeof rangeHeader !== 'string') return false;
  const match = rangeHeader.match(/bytes=(\d+)-/i);
  if (!match) return false;
  const startByte = parseInt(match[1], 10);
  if (Number.isFinite(startByte) && startByte > 0) {
    if (res && !res.headersSent) {
      res.writeHead(416, {
        'Content-Range': 'bytes */*',
        'Cache-Control': 'no-cache, no-store',
      });
      res.end();
    }
    return true;
  }
  return false;
}

/**
 * Streams Original Video with universal AAC audio remuxing (-c:v copy -c:a aac)
 * and frame-locked A/V timestamp synchronization.
 */
export async function streamOriginalRemux(gcsPath, startTimeSeconds = 0, req, res, options = {}) {
  if (rejectNonZeroByteRange(req, res)) return;

  let clientClosed = false;
  res.on('close', () => {
    clientClosed = true;
  });

  const item = options.item || mediaDB.getByGcsPath(gcsPath);
  const sessionKey = options.sessionId || (req.query?.sid ? String(req.query.sid) : null);

  const effectiveAudioIndex = await resolveStreamAudioTrackIndex(item, gcsPath, options, req);
  if (clientClosed || res.destroyed || res.writableEnded) return;

  const signedUrl = await getCachedSignedReadUrl(gcsPath, 120);
  if (clientClosed || res.destroyed || res.writableEnded) return;

  const srcRaw = `${item?.video_codec || ''} ${item?.filename || ''} ${gcsPath}`.toLowerCase();
  const isSourceHevc = /\b(hevc|x265|h265|h\.265)\b/.test(srcRaw);

  const { inputOptions, outputOptions } = buildOriginalRemuxOptions(startTimeSeconds, {
    audioBitrate: options.audioBitrate || '160k',
    isSourceHevc,
    audioTrackIndex: effectiveAudioIndex,
  });

  res.writeHead(200, {
    'Content-Type': 'video/mp4',
    'Cache-Control': 'no-cache, no-store',
    'Connection': 'keep-alive',
  });

  const command = ffmpeg(signedUrl).inputOptions(inputOptions);

  if (startTimeSeconds > 0) {
    command.seekInput(startTimeSeconds);
  }

  command.format('mp4').outputOptions(outputOptions);

  const cleanup = registerActiveStream(sessionKey, command, res);

  command.on('start', (cmdline) => {
    console.log(`[Remux Original Stream Started (t=${Math.round(startTimeSeconds)}s, audio=0:a:${effectiveAudioIndex})]: ${cmdline.substring(0, 110)}...`);
  });

  command.on('error', (err) => {
    cleanup();
    if (
      clientClosed ||
      (err.message &&
        (err.message.includes('SIGKILL') ||
          err.message.includes('Output stream closed') ||
          err.message.includes('pipe:1: End of file') ||
          err.message.includes('Broken pipe')))
    ) {
      return;
    }
    console.warn(`[Remux Stream Error]: ${err.message}`);
    if (!res.headersSent) {
      res.status(500).end();
    } else if (!res.writableEnded) {
      res.end();
    }
  });

  command.pipe(res, { end: true });
}

/**
 * Streams real-time FFMPEG low-bandwidth video using AV1 (libsvtav1), HEVC (libx265), or tuned H.264,
 * with capped-CRF rate control and smart passthrough when the original file is already optimized.
 */
export async function streamTranscodedVideo(gcsPath, quality, startTimeSeconds = 0, req, res, options = {}) {
  if (rejectNonZeroByteRange(req, res)) return;

  let clientClosed = false;
  res.on('close', () => {
    clientClosed = true;
  });

  let item = options.item || mediaDB.getByGcsPath(gcsPath);
  const sessionKey = options.sessionId || (req.query?.sid ? String(req.query.sid) : null);
  const requestedCodec = options.codec || req.query?.codec || 'h264';
  const clientSupportsHevc = options.clientSupportsHevc ?? (req.query?.hevc === '1' || requestedCodec === 'hevc');
  const clientSupportsAv1 = options.clientSupportsAv1 ?? (req.query?.av1 === '1' || requestedCodec === 'av1');

  // Ensure duration is known if size_bytes exists so smart bitrate ceiling works accurately
  if (item && item.size_bytes > 0 && (!item.duration || item.duration <= 0)) {
    try {
      const dur = await getOrProbeDuration(item.id, gcsPath);
      if (dur > 0) {
        item = mediaDB.getById(item.id) || { ...item, duration: dur };
      }
    } catch (_) {}
  }

  if (clientClosed || res.destroyed || res.writableEnded) return;

  const effectiveAudioIndex = await resolveStreamAudioTrackIndex(item, gcsPath, options, req);
  if (clientClosed || res.destroyed || res.writableEnded) return;

  const plan = computeEffectiveTranscodePlan(item, quality, requestedCodec, {
    clientSupportsHevc,
    clientSupportsAv1,
  });

  // Smart Remux shortcut for 1080p-low when original 1080p file is already low-bandwidth
  if (plan.shouldSmartRemux) {
    console.log(`[Smart 1080p-Low] Source is already optimized (${plan.sourceTotalKbps} kbps <= 1450 kbps). Using zero-loss Smart Remux (audio=0:a:${effectiveAudioIndex}).`);
    return streamOriginalRemux(gcsPath, startTimeSeconds, req, res, {
      item,
      sessionId: sessionKey,
      audioBitrate: plan.audioBitrate,
      audioTrackIndex: effectiveAudioIndex,
    });
  }

  const signedUrl = await getCachedSignedReadUrl(gcsPath, 120);
  if (clientClosed || res.destroyed || res.writableEnded) return;

  res.writeHead(200, {
    'Content-Type': 'video/mp4',
    'Cache-Control': 'no-cache, no-store',
    'Connection': 'keep-alive',
  });

  const command = ffmpeg(signedUrl).inputOptions([
    '-probesize', '3000000',
    '-analyzeduration', '3000000',
    '-fflags', '+genpts',
  ]);

  if (startTimeSeconds > 0) {
    command.seekInput(startTimeSeconds);
  }

  const videoCodecArgs = [];
  if (plan.codec === 'av1') {
    const preset = plan.profile.height >= 1080 ? '11' : '10';
    videoCodecArgs.push(
      '-c:v', 'libsvtav1',
      '-preset', preset,
      '-crf', String(plan.crf),
      '-maxrate', `${plan.effectiveMaxrateKbps}k`,
      '-bufsize', `${plan.bufsizeKbps}k`,
      '-g', '120',
      '-pix_fmt', 'yuv420p'
    );
  } else if (plan.codec === 'hevc') {
    const preset = plan.profile.height >= 1080 ? 'ultrafast' : 'superfast';
    videoCodecArgs.push(
      '-c:v', 'libx265',
      '-preset', preset,
      '-crf', String(plan.crf),
      '-maxrate', `${plan.effectiveMaxrateKbps}k`,
      '-bufsize', `${plan.bufsizeKbps}k`,
      '-g', '120',
      '-pix_fmt', 'yuv420p',
      '-tag:v', 'hvc1'
    );
  } else {
    videoCodecArgs.push(
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', String(plan.crf),
      '-maxrate', `${plan.effectiveMaxrateKbps}k`,
      '-bufsize', `${plan.bufsizeKbps}k`,
      '-g', '120',
      '-pix_fmt', 'yuv420p'
    );
  }

  command
    .format('mp4')
    .outputOptions([
      '-map', '0:v:0',
      '-map', `0:a:${effectiveAudioIndex}?`,
      '-vf', `scale=-2:min(${plan.profile.height}\\,trunc(ih/2)*2)`,
      ...videoCodecArgs,
      '-c:a', 'aac',
      '-b:a', plan.audioBitrate,
      '-ar', '48000',
      '-ac', '2',
      '-af', 'aresample=async=1',
      '-threads', '0',
      '-avoid_negative_ts', 'make_zero',
      '-max_muxing_queue_size', '2048',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-flush_packets', '1',
    ]);

  const cleanup = registerActiveStream(sessionKey, command, res);

  command.on('start', (cmdline) => {
    console.log(
      `[FFMPEG Transcode Started: ${quality} | codec=${plan.codec} | audio=0:a:${effectiveAudioIndex} | maxrate=${plan.effectiveMaxrateKbps}k (src=${plan.sourceTotalKbps || '?'}k)]: ${cmdline.substring(0, 100)}...`
    );
  });

  command.on('error', (err) => {
    cleanup();
    if (
      clientClosed ||
      (err.message &&
        (err.message.includes('SIGKILL') ||
          err.message.includes('Output stream closed') ||
          err.message.includes('pipe:1: End of file') ||
          err.message.includes('Broken pipe')))
    ) {
      return;
    }
    console.warn(`[FFMPEG Stream Error]: ${err.message}`);
    if (!res.headersSent) {
      res.status(500).end();
    } else if (!res.writableEnded) {
      res.end();
    }
  });

  command.pipe(res, { end: true });
}

/**
 * Normalizes and converts .vtt, .srt, or .ass/.ssa subtitle text into clean UTF-8 WebVTT.
 */
export function convertSubtitleToWebVTT(rawText, filename = '') {
  if (!rawText || typeof rawText !== 'string') {
    return 'WEBVTT\n\n';
  }

  let text = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lowerName = (filename || '').toLowerCase();

  const cleanAssOverrides = (str) =>
    str
      .replace(/\{\\i1\}/gi, '<i>')
      .replace(/\{\\i0\}/gi, '</i>')
      .replace(/\{\\b1\}/gi, '<b>')
      .replace(/\{\\b0\}/gi, '</b>')
      .replace(/\{\\u1\}/gi, '<u>')
      .replace(/\{\\u0\}/gi, '</u>')
      .replace(/\{[^}]*\}/g, '');

  // 1. SubStation Alpha (.ass / .ssa)
  if (lowerName.endsWith('.ass') || lowerName.endsWith('.ssa') || /^\[Script Info\]/im.test(text) || /^\[Events\]/im.test(text)) {
    const lines = text.split('\n');
    let inEvents = false;
    let formatCols = ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
    const cues = [];

    const formatAssTime = (t) => {
      const m = t.trim().match(/^(\d+):(\d{2}):(\d{2})[.,](\d{1,3})$/);
      if (!m) return null;
      const hh = m[1].padStart(2, '0');
      const mm = m[2];
      const ss = m[3];
      const frac = m[4].length === 2 ? `${m[4]}0` : m[4].padEnd(3, '0').slice(0, 3);
      return `${hh}:${mm}:${ss}.${frac}`;
    };

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (/^\[Events\]/i.test(trimmed)) {
        inEvents = true;
        continue;
      }
      if (inEvents && /^\[.+\]$/.test(trimmed)) {
        inEvents = false;
        continue;
      }
      if (!inEvents) continue;

      if (/^Format\s*:/i.test(trimmed)) {
        const spec = trimmed.replace(/^Format\s*:/i, '').split(',').map((c) => c.trim().toLowerCase());
        if (spec.length >= 3) formatCols = spec;
        continue;
      }

      if (/^Dialogue\s*:/i.test(trimmed)) {
        const payload = trimmed.replace(/^Dialogue\s*:\s*/i, '');
        const parts = [];
        let cursor = 0;
        for (let c = 0; c < formatCols.length - 1; c++) {
          const commaIdx = payload.indexOf(',', cursor);
          if (commaIdx === -1) break;
          parts.push(payload.slice(cursor, commaIdx));
          cursor = commaIdx + 1;
        }
        parts.push(payload.slice(cursor));

        const startIdx = formatCols.indexOf('start');
        const endIdx = formatCols.indexOf('end');
        const textIdx = formatCols.indexOf('text');
        if (startIdx === -1 || endIdx === -1 || textIdx === -1 || parts.length <= textIdx) continue;

        // Skip ASS vector drawing commands ({\p1}...)
        if (/\{\\p[1-9]\}/i.test(parts[textIdx])) continue;

        const startVtt = formatAssTime(parts[startIdx]);
        const endVtt = formatAssTime(parts[endIdx]);
        if (!startVtt || !endVtt) continue;

        const cueText = cleanAssOverrides(parts[textIdx])
          .replace(/\\N/g, '\n')
          .replace(/\\n/g, '\n')
          .replace(/\\h/g, ' ')
          .trim();

        if (cueText) {
          cues.push({ startVtt, endVtt, cueText });
        }
      }
    }

    cues.sort((a, b) => a.startVtt.localeCompare(b.startVtt));
    const body = cues.map((c) => `${c.startVtt} --> ${c.endVtt}\n${c.cueText}`).join('\n\n');
    return `WEBVTT\n\n${body}\n`;
  }

  // 2. Already WebVTT (.vtt)
  if (/^WEBVTT\b/i.test(text.trim())) {
    const cleaned = cleanAssOverrides(text.trim());
    return `${cleaned}\n`;
  }

  // 3. SubRip (.srt) -> WebVTT
  const blocks = text.trim().split(/\n{2,}/);
  const vttBlocks = [];

  const normalizeSrtTimestamp = (h, m, s, ms) => {
    const hh = (h || '00').padStart(2, '0');
    const mm = m.padStart(2, '0');
    const ss = s.padStart(2, '0');
    const mmm = ms.padEnd(3, '0').slice(0, 3);
    return `${hh}:${mm}:${ss}.${mmm}`;
  };

  const tsRegex = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s*-->\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})(.*)$/;

  for (const block of blocks) {
    const bLines = block.split('\n').map((l) => l.trimEnd());
    let tsLineIdx = -1;
    let match = null;
    for (let i = 0; i < Math.min(3, bLines.length); i++) {
      const m = bLines[i].trim().match(tsRegex);
      if (m) {
        tsLineIdx = i;
        match = m;
        break;
      }
    }
    if (tsLineIdx === -1 || !match) continue;

    const start = normalizeSrtTimestamp(match[1], match[2], match[3], match[4]);
    const end = normalizeSrtTimestamp(match[5], match[6], match[7], match[8]);
    const settings = (match[9] || '').trim();
    const header = settings ? `${start} --> ${end} ${settings}` : `${start} --> ${end}`;
    const cueBody = cleanAssOverrides(bLines.slice(tsLineIdx + 1).join('\n')).trim();

    if (cueBody) {
      vttBlocks.push(`${header}\n${cueBody}`);
    }
  }

  return `WEBVTT\n\n${vttBlocks.join('\n\n')}\n`;
}

/**
 * Extracts complete embedded subtitle track to WebVTT and caches permanently in GCS (.subtitles/).
 * Never caches partial/aborted extractions.
 */
export async function getOrExtractSubtitles(mediaId, gcsPath, trackIndex = 0) {
  const safeMediaId = mediaId || Buffer.from(gcsPath).toString('hex').slice(0, 24);
  const localFile = path.join(subsDir, `${safeMediaId}_track_${trackIndex}.vtt`);
  const gcsSubKey = `.subtitles/${safeMediaId}_track_${trackIndex}.vtt`;

  // 1. Check ephemeral local cache
  if (fs.existsSync(localFile) && fs.statSync(localFile).size > 20) {
    const cachedText = fs.readFileSync(localFile, 'utf8');
    if (cachedText.includes('-->')) {
      return cachedText;
    }
  }

  // 2. Deduplicate concurrent extractions for the same track
  const dedupKey = `${safeMediaId}_track_${trackIndex}`;
  if (inFlightSubtitles.has(dedupKey)) {
    return inFlightSubtitles.get(dedupKey);
  }

  const extractPromise = (async () => {
    const tempFile = path.join(subsDir, `${safeMediaId}_track_${trackIndex}_${Date.now()}.tmp.vtt`);
    try {
      const bucket = getBucket();

      // 3. Check persistent GCS cache (.subtitles/)
      try {
        const gcsFile = bucket.file(gcsSubKey);
        const [exists] = await gcsFile.exists();
        if (exists) {
          const [contents] = await gcsFile.download();
          const vttStr = contents.toString('utf8');
          if (vttStr.includes('-->')) {
            fs.writeFileSync(localFile, vttStr, 'utf8');
            return vttStr;
          }
        }
      } catch (_) {}

      // 4. Full extraction from media container using -vn -an (demuxes subtitle packets only at full speed)
      const signedUrl = await getCachedSignedReadUrl(gcsPath, 120);

      await new Promise((resolve, reject) => {
        let cmd = null;
        const timeout = setTimeout(() => {
          try { if (cmd) cmd.kill('SIGKILL'); } catch (_) {}
          reject(new Error('Subtitle extraction timed out after 180s'));
        }, 180000);

        cmd = ffmpeg(signedUrl)
          .inputOptions([
            '-probesize', '5000000',
            '-analyzeduration', '5000000',
          ])
          .outputOptions([
            '-vn',
            '-an',
            '-map', `0:s:${trackIndex}?`,
            '-c:s', 'webvtt',
            '-f', 'webvtt',
          ])
          .save(tempFile)
          .on('end', () => {
            clearTimeout(timeout);
            resolve();
          })
          .on('error', (err) => {
            clearTimeout(timeout);
            reject(err);
          });
      });

      if (!fs.existsSync(tempFile)) {
        return null;
      }

      const rawExtracted = fs.readFileSync(tempFile, 'utf8');
      try { fs.unlinkSync(tempFile); } catch (_) {}

      const normalizedVtt = convertSubtitleToWebVTT(rawExtracted, 'extracted.vtt');
      if (!normalizedVtt.includes('-->')) {
        return null;
      }

      fs.writeFileSync(localFile, normalizedVtt, 'utf8');

      // Persist asynchronously to GCS so future loads across containers take <50ms
      bucket
        .file(gcsSubKey)
        .save(Buffer.from(normalizedVtt, 'utf8'), {
          contentType: 'text/vtt; charset=utf-8',
          resumable: false,
          metadata: {
            cacheControl: 'public, max-age=31536000',
          },
        })
        .catch((err) => console.warn(`[GCS Subtitle Cache Upload Warning]: ${err.message}`));

      return normalizedVtt;
    } catch (err) {
      try { if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile); } catch (_) {}
      console.warn(`[Subtitle Extraction Warning (${safeMediaId} track ${trackIndex})]: ${err.message}`);
      return null;
    } finally {
      inFlightSubtitles.delete(dedupKey);
    }
  })();

  inFlightSubtitles.set(dedupKey, extractPromise);
  return extractPromise;
}

/**
 * Fetches a persisted custom WebVTT subtitle file from local cache or GCS.
 */
export async function getCustomSubtitleContent(mediaId, customSub) {
  if (!customSub || !customSub.gcs_path) return null;
  const localFile = path.join(subsDir, `${mediaId}_${customSub.id}.vtt`);

  if (fs.existsSync(localFile) && fs.statSync(localFile).size > 10) {
    return fs.readFileSync(localFile, 'utf8');
  }

  try {
    const bucket = getBucket();
    const [contents] = await bucket.file(customSub.gcs_path).download();
    const text = contents.toString('utf8');
    fs.writeFileSync(localFile, text, 'utf8');
    return text;
  } catch (err) {
    console.warn(`[Custom Subtitle Fetch Error (${customSub.gcs_path})]:`, err.message);
    return null;
  }
}

/**
 * Converts, validates, and permanently stores a subtitle (.srt, .vtt, .ass, .ssa) in GCS + MongoDB.
 * Supports both manual user uploads (random ID, "(Custom)" label suffix) and automated
 * torrent-bundled imports (deterministic ID, clean language label, idempotent deduplication).
 */
export async function saveCustomSubtitle(
  item,
  {
    filename = 'subtitle.srt',
    label = '',
    language = 'und',
    content = '',
    id = null,
    appendCustomSuffix = true,
    bucket: bucketOverride = null,
    mediaDb: mediaDbOverride = null,
    writeLocalCache = true,
  } = {}
) {
  const normalizedVtt = convertSubtitleToWebVTT(content, filename);
  if (!normalizedVtt.includes('-->')) {
    throw new Error('No valid subtitle timestamp cues found in uploaded file');
  }

  const rawId = typeof id === 'string' ? id.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) : '';
  const subId = rawId || `sub_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const gcsSubKey = `.subtitles/${item.id}_${subId}.vtt`;
  const localFile = path.join(subsDir, `${item.id}_${subId}.vtt`);

  const baseLabel = (label || filename.replace(/\.(srt|vtt|ass|ssa)$/i, '') || 'Custom Subtitle').trim().slice(0, 60);
  const finalLabel = appendCustomSuffix
    ? (baseLabel.includes('(Custom)') ? baseLabel : `${baseLabel} (Custom)`)
    : baseLabel;

  // Save locally & to persistent GCS
  if (writeLocalCache) {
    fs.writeFileSync(localFile, normalizedVtt, 'utf8');
  }
  const bucket = bucketOverride || getBucket();
  await bucket.file(gcsSubKey).save(Buffer.from(normalizedVtt, 'utf8'), {
    contentType: 'text/vtt; charset=utf-8',
    resumable: false,
    metadata: {
      cacheControl: 'public, max-age=31536000',
    },
  });

  const subRecord = {
    id: subId,
    label: finalLabel,
    language: canonicalizeLanguageCode(language || 'und').slice(0, 10),
    gcs_path: gcsSubKey,
    format: 'vtt',
    created_at: new Date(),
  };

  const db = mediaDbOverride || mediaDB;
  const latestItem = (item?.id && typeof db.getById === 'function' ? db.getById(item.id) : null) || item;
  const existingCustom = Array.isArray(latestItem.custom_subtitles) ? latestItem.custom_subtitles : [];
  const mergedCustom = [...existingCustom.filter((s) => s.id !== subId), subRecord];
  const savedItem = await db.upsert({
    ...latestItem,
    custom_subtitles: mergedCustom,
  });

  return { track: subRecord, vtt: normalizedVtt, item: savedItem || { ...latestItem, custom_subtitles: mergedCustom } };
}

/**
 * Deletes a custom uploaded subtitle from MongoDB, local cache, and GCS.
 */
export async function deleteCustomSubtitle(item, subId) {
  const existingCustom = Array.isArray(item.custom_subtitles) ? item.custom_subtitles : [];
  const target = existingCustom.find((s) => s.id === subId);
  if (!target) {
    return false;
  }

  const remaining = existingCustom.filter((s) => s.id !== subId);
  await mediaDB.upsert({
    ...item,
    custom_subtitles: remaining,
  });

  const localFile = path.join(subsDir, `${item.id}_${subId}.vtt`);
  try { if (fs.existsSync(localFile)) fs.unlinkSync(localFile); } catch (_) {}

  if (target.gcs_path) {
    try {
      const bucket = getBucket();
      await bucket.file(target.gcs_path).delete({ ignoreNotFound: true });
    } catch (_) {}
  }

  return true;
}

/**
 * Serves complete WebVTT subtitles (embedded track or persisted custom upload).
 */
export async function streamSubtitles(gcsPath, trackIndex = 0, req, res, options = {}) {
  try {
    const mediaId = options.mediaId || req.params?.id;
    const customSub = options.customSub || null;

    let vttContent = null;
    if (customSub) {
      vttContent = await getCustomSubtitleContent(mediaId, customSub);
    } else {
      vttContent = await getOrExtractSubtitles(mediaId, gcsPath, trackIndex);
    }

    if (res.destroyed || res.writableEnded) return;

    if (vttContent && vttContent.includes('-->')) {
      res.writeHead(200, {
        'Content-Type': 'text/vtt; charset=utf-8',
        'Cache-Control': 'public, max-age=86400',
      });
      res.end(vttContent);
    } else {
      // Never cache empty/failed subtitle extractions!
      res.writeHead(200, {
        'Content-Type': 'text/vtt; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
      });
      res.end('WEBVTT\n\nNOTE No text subtitles available for this track\n');
    }
  } catch (err) {
    console.error('[Subtitle Error]:', err.message);
    if (!res.headersSent) {
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.status(200).send('WEBVTT\n\nNOTE Subtitle extraction unavailable\n');
    }
  }
}

const MIN_CINEMATIC_SIZE = 10000; // 10 KB - non-cinematic black screens & logo bumpers are ~4-7 KB

// In-memory inventory of valid GCS thumbnail keys (.thumbnails/...) and cached Signed URLs
let gcsThumbInventory = null;
let gcsInventoryPromise = null;
const signedThumbUrlCache = new Map();

async function ensureThumbInventory() {
  if (gcsThumbInventory) return gcsThumbInventory;
  if (gcsInventoryPromise) return gcsInventoryPromise;

  gcsInventoryPromise = (async () => {
    try {
      const bucket = getBucket();
      const [gcsFiles] = await bucket.getFiles({ prefix: '.thumbnails/' });
      const validSet = new Set();
      for (const f of gcsFiles) {
        if (parseInt(f.metadata?.size || 0, 10) >= MIN_CINEMATIC_SIZE) {
          validSet.add(f.name);
        }
      }
      gcsThumbInventory = validSet;
      return gcsThumbInventory;
    } catch (err) {
      console.warn('[Thumbnail Inventory Warning]:', err.message);
      return new Set();
    } finally {
      gcsInventoryPromise = null;
    }
  })();

  return gcsInventoryPromise;
}

/**
 * Resolves a direct GCS Signed Read URL for a cached thumbnail if available in GCS,
 * avoiding downloading or proxying image bytes through Cloud Run.
 */
export async function getThumbnailRedirectUrl(mediaId, gcsPath, requestedVariant = 'random') {
  let variant = requestedVariant;
  if (!variant || variant === 'random') {
    variant = Math.random() < 0.5 ? '42' : '69';
  }
  if (variant !== '42' && variant !== '69') {
    variant = '42';
  }

  const inventory = await ensureThumbInventory();
  const candidates = [
    `.thumbnails/${mediaId}_${variant}.jpg`,
    `.thumbnails/${mediaId}_${variant === '42' ? '69' : '42'}.jpg`,
    `.thumbnails/${mediaId}.jpg`,
  ];

  const matchedKey = candidates.find((k) => inventory.has(k));
  if (matchedKey) {
    const cached = signedThumbUrlCache.get(matchedKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.url;
    }
    try {
      // Sign for 24 hours, cache in memory for 12 hours
      const url = await getSignedReadUrl(matchedKey, 24 * 60);
      signedThumbUrlCache.set(matchedKey, {
        url,
        expiresAt: Date.now() + 12 * 60 * 60 * 1000,
      });
      return url;
    } catch (_) {}
  }

  return null;
}

/**
 * Generates and caches cinematic video frame screenshot thumbnails.
 * Backed by permanent GCS cloud storage (.thumbnails/) across all container deployments.
 */
export async function getOrGenerateThumbnail(mediaId, gcsPath, requestedVariant = 'random') {
  let variant = requestedVariant;
  if (!variant || variant === 'random') {
    variant = Math.random() < 0.5 ? '42' : '69';
  }
  if (variant !== '42' && variant !== '69') {
    variant = '42';
  }

  const cacheFile = path.join(thumbsDir, `${mediaId}_${variant}.jpg`);
  const legacyFile = path.join(thumbsDir, `${mediaId}.jpg`);
  const altFile = path.join(thumbsDir, `${mediaId}_${variant === '42' ? '69' : '42'}.jpg`);

  // 1. Check local ephemeral disk for any valid variant of this item
  if (fs.existsSync(cacheFile) && fs.statSync(cacheFile).size >= MIN_CINEMATIC_SIZE) return cacheFile;
  if (fs.existsSync(altFile) && fs.statSync(altFile).size >= MIN_CINEMATIC_SIZE) return altFile;
  if (fs.existsSync(legacyFile) && fs.statSync(legacyFile).size >= MIN_CINEMATIC_SIZE) return legacyFile;

  // 2. In-flight promise deduplication to prevent multiple concurrent extractions
  const dedupKey = `${mediaId}_${variant}`;
  if (inFlightThumbs.has(dedupKey)) {
    return inFlightThumbs.get(dedupKey);
  }

  const thumbPromise = (async () => {
    try {
      const bucket = getBucket();
      const inventory = await ensureThumbInventory();

      // 3. Check persistent GCS cache (.thumbnails/) for any valid variant before running FFmpeg
      const gcsKey = `.thumbnails/${mediaId}_${variant}.jpg`;
      const altGcsKey = `.thumbnails/${mediaId}_${variant === '42' ? '69' : '42'}.jpg`;
      const legacyGcsKey = `.thumbnails/${mediaId}.jpg`;

      const downloadIfCinematic = async (key, dest) => {
        try {
          if (inventory.size > 0 && !inventory.has(key)) return null;
          const file = bucket.file(key);
          const [exists] = await file.exists().catch(() => [false]);
          if (!exists) return null;
          const [meta] = await file.getMetadata().catch(() => [{}]);
          const sz = parseInt(meta?.size || 0, 10);
          if (sz >= MIN_CINEMATIC_SIZE) {
            await file.download({ destination: dest });
            if (fs.existsSync(dest) && fs.statSync(dest).size >= MIN_CINEMATIC_SIZE) {
              inventory.add(key);
              return dest;
            }
          }
        } catch (_) {}
        return null;
      };

      const primaryCached = await downloadIfCinematic(gcsKey, cacheFile);
      if (primaryCached) return primaryCached;

      const altCached = await downloadIfCinematic(altGcsKey, altFile);
      if (altCached) return altCached;

      const legacyCached = await downloadIfCinematic(legacyGcsKey, legacyFile);
      if (legacyCached) return legacyCached;

      // 4. Generate with FFmpeg ONLY if no valid thumbnail exists in GCS for this mediaId
      if (!gcsPath) return null;

      const item = mediaDB.getById(mediaId);
      let duration = (item && item.duration > 0) ? item.duration : 0;
      if (!duration || duration <= 0) {
        try {
          duration = await getOrProbeDuration(mediaId, gcsPath);
        } catch (_) {}
      }

      // True cinematic candidate timestamps (deep into actual narrative/action, avoiding intros & bumpers)
      let candidates = [];
      if (duration > 60) {
        if (variant === '42') {
          candidates = [
            Math.round(duration * 0.42),
            Math.round(duration * 0.46),
            Math.round(duration * 0.38),
          ];
        } else {
          candidates = [
            Math.round(duration * 0.68),
            Math.round(duration * 0.72),
            Math.round(duration * 0.64),
          ];
        }
      } else if (duration > 10) {
        candidates = variant === '42'
          ? [Math.round(duration * 0.42), Math.round(duration * 0.50)]
          : [Math.round(duration * 0.68), Math.round(duration * 0.75)];
      } else {
        // Unknown duration: seek deep into full-length media (10-25 mins)
        candidates = variant === '42' ? [600, 780, 960] : [1200, 1500, 1800];
      }

      const signedUrl = await getCachedSignedReadUrl(gcsPath, 120);

      const extractFrame = (targetSeek) => {
        return new Promise((resolve, reject) => {
          let command = null;
          const timeout = setTimeout(() => {
            try { if (command) command.kill('SIGKILL'); } catch (_) {}
            reject(new Error('Thumbnail extraction timed out'));
          }, 15000);

          command = ffmpeg(signedUrl)
            .inputOptions([
              '-probesize 1000000',
              '-analyzeduration 1000000',
              '-fflags +nobuffer+fastseek',
            ])
            .seekInput(targetSeek)
            .outputOptions([
              '-map 0:v:0',
              '-vframes 1',
              '-vf scale=640:-1,format=yuv420p',
              '-f image2',
              '-c:v mjpeg',
              '-q:v 2',
            ])
            .save(cacheFile)
            .on('end', () => {
              clearTimeout(timeout);
              if (fs.existsSync(cacheFile) && fs.statSync(cacheFile).size > 500) {
                resolve(fs.statSync(cacheFile).size);
              } else {
                reject(new Error('Empty frame output'));
              }
            })
            .on('error', (err) => {
              clearTimeout(timeout);
              try { if (fs.existsSync(cacheFile)) fs.unlinkSync(cacheFile); } catch (_) {}
              reject(err);
            });
        });
      };

      let bestSize = 0;
      let generated = false;

      for (const seekSec of candidates) {
        try {
          const sz = await extractFrame(seekSec);
          if (sz >= MIN_CINEMATIC_SIZE) {
            bestSize = sz;
            generated = true;
            break; // Found high-detail cinematic frame!
          } else if (sz > bestSize) {
            bestSize = sz;
            generated = true;
          }
        } catch (_) {}
      }

      if (generated && fs.existsSync(cacheFile) && fs.statSync(cacheFile).size > 500) {
        // Upload to GCS and register in inventory so future requests get a direct 302 GCS redirect
        bucket.upload(cacheFile, {
          destination: gcsKey,
          metadata: {
            contentType: 'image/jpeg',
            cacheControl: 'public, max-age=31536000',
          },
        }).then(() => {
          if (gcsThumbInventory) gcsThumbInventory.add(gcsKey);
        }).catch((err) => console.warn(`[GCS Thumb Upload Error for ${mediaId}]:`, err.message));

        return cacheFile;
      }

      return null;
    } catch (err) {
      try { if (fs.existsSync(cacheFile) && fs.statSync(cacheFile).size < 500) fs.unlinkSync(cacheFile); } catch (_) {}
      console.warn(`[Thumbnail Generation Warning for ${mediaId}]:`, err.message);
      return null;
    } finally {
      inFlightThumbs.delete(dedupKey);
    }
  })();

  inFlightThumbs.set(dedupKey, thumbPromise);
  return thumbPromise;
}

const subtitleTracksCache = new Map();
const audioTracksCache = new Map();
const inFlightMediaProbes = new Map();
const BITMAP_SUBTITLE_CODECS = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle', 'xsub']);

const LANGUAGE_ALIASES = {
  en: 'eng',
  eng: 'eng',
  es: 'spa',
  spa: 'spa',
  fr: 'fra',
  fre: 'fra',
  fra: 'fra',
  de: 'deu',
  ger: 'deu',
  deu: 'deu',
  it: 'ita',
  ita: 'ita',
  pt: 'por',
  por: 'por',
  ru: 'rus',
  rus: 'rus',
  uk: 'ukr',
  ukr: 'ukr',
  zh: 'zho',
  chi: 'zho',
  zho: 'zho',
  ja: 'jpn',
  jpn: 'jpn',
  ko: 'kor',
  kor: 'kor',
  ar: 'ara',
  ara: 'ara',
  hi: 'hin',
  hin: 'hin',
  tr: 'tur',
  tur: 'tur',
  pl: 'pol',
  pol: 'pol',
  nl: 'nld',
  dut: 'nld',
  nld: 'nld',
  sv: 'swe',
  swe: 'swe',
  da: 'dan',
  dan: 'dan',
  fi: 'fin',
  fin: 'fin',
  no: 'nor',
  nor: 'nor',
  nob: 'nor',
  cs: 'ces',
  cze: 'ces',
  ces: 'ces',
  el: 'ell',
  gre: 'ell',
  ell: 'ell',
  he: 'heb',
  heb: 'heb',
  hu: 'hun',
  hun: 'hun',
  id: 'ind',
  ind: 'ind',
  ro: 'ron',
  rum: 'ron',
  ron: 'ron',
  th: 'tha',
  tha: 'tha',
  vi: 'vie',
  vie: 'vie',
  bg: 'bul',
  bul: 'bul',
  hr: 'hrv',
  hrv: 'hrv',
  sl: 'slv',
  slv: 'slv',
  sk: 'slk',
  slo: 'slk',
  slk: 'slk',
  et: 'est',
  est: 'est',
  lv: 'lav',
  lav: 'lav',
  lt: 'lit',
  lit: 'lit',
  fa: 'fas',
  per: 'fas',
  fas: 'fas',
  sr: 'srp',
  srp: 'srp',
  scc: 'srp',
  ca: 'cat',
  cat: 'cat',
  tl: 'tgl',
  fil: 'tgl',
  tgl: 'tgl',
  ms: 'msa',
  may: 'msa',
  msa: 'msa',
  sw: 'swa',
  swa: 'swa',
  ta: 'tam',
  tam: 'tam',
  te: 'tel',
  tel: 'tel',
  bn: 'ben',
  ben: 'ben',
  ur: 'urd',
  urd: 'urd',
};

const LANGUAGE_MAP = {
  eng: 'English',
  en: 'English',
  spa: 'Spanish',
  es: 'Spanish',
  fre: 'French',
  fra: 'French',
  fr: 'French',
  ger: 'German',
  deu: 'German',
  de: 'German',
  ita: 'Italian',
  it: 'Italian',
  por: 'Portuguese',
  pt: 'Portuguese',
  rus: 'Russian',
  ru: 'Russian',
  ukr: 'Ukrainian',
  uk: 'Ukrainian',
  chi: 'Chinese',
  zho: 'Chinese',
  zh: 'Chinese',
  jpn: 'Japanese',
  ja: 'Japanese',
  kor: 'Korean',
  ko: 'Korean',
  ara: 'Arabic',
  ar: 'Arabic',
  hin: 'Hindi',
  hi: 'Hindi',
  tur: 'Turkish',
  tr: 'Turkish',
  pol: 'Polish',
  pl: 'Polish',
  dut: 'Dutch',
  nld: 'Dutch',
  nl: 'Dutch',
  swe: 'Swedish',
  sv: 'Swedish',
  dan: 'Danish',
  da: 'Danish',
  fin: 'Finnish',
  fi: 'Finnish',
  nor: 'Norwegian',
  nob: 'Norwegian',
  no: 'Norwegian',
  cze: 'Czech',
  ces: 'Czech',
  cs: 'Czech',
  gre: 'Greek',
  ell: 'Greek',
  el: 'Greek',
  heb: 'Hebrew',
  he: 'Hebrew',
  hun: 'Hungarian',
  hu: 'Hungarian',
  ind: 'Indonesian',
  id: 'Indonesian',
  rum: 'Romanian',
  ron: 'Romanian',
  ro: 'Romanian',
  tha: 'Thai',
  th: 'Thai',
  vie: 'Vietnamese',
  vi: 'Vietnamese',
  bul: 'Bulgarian',
  bg: 'Bulgarian',
  hrv: 'Croatian',
  hr: 'Croatian',
  slv: 'Slovenian',
  sl: 'Slovenian',
  slo: 'Slovak',
  slk: 'Slovak',
  sk: 'Slovak',
  est: 'Estonian',
  et: 'Estonian',
  lav: 'Latvian',
  lv: 'Latvian',
  lit: 'Lithuanian',
  lt: 'Lithuanian',
  per: 'Persian',
  fas: 'Persian',
  fa: 'Persian',
  srp: 'Serbian',
  scc: 'Serbian',
  sr: 'Serbian',
  cat: 'Catalan',
  ca: 'Catalan',
  fil: 'Filipino',
  tgl: 'Filipino',
  tl: 'Filipino',
  may: 'Malay',
  msa: 'Malay',
  ms: 'Malay',
  swa: 'Swahili',
  sw: 'Swahili',
  tam: 'Tamil',
  ta: 'Tamil',
  tel: 'Telugu',
  te: 'Telugu',
  ben: 'Bengali',
  bn: 'Bengali',
  urd: 'Urdu',
  ur: 'Urdu',
};

export function canonicalizeLanguageCode(code) {
  const raw = String(code || '').toLowerCase().trim().split(/[-_]/)[0];
  if (!raw || raw === 'und' || raw === 'unk') return 'und';
  return LANGUAGE_ALIASES[raw] || raw;
}

export function getLanguageDisplayName(code) {
  const raw = String(code || '').toLowerCase().trim().split(/[-_]/)[0];
  if (!raw || raw === 'und' || raw === 'unk') return null;
  const canonical = LANGUAGE_ALIASES[raw] || raw;
  return LANGUAGE_MAP[canonical] || LANGUAGE_MAP[raw] || null;
}

export function parseAudioTrackParam(rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === '' || rawValue === 'auto') {
    return null;
  }
  const str = String(rawValue).trim();
  if (!/^\d+$/.test(str)) return null;
  const idx = Number.parseInt(str, 10);
  if (!Number.isInteger(idx) || idx < 0 || idx > 64) return null;
  return idx;
}

export function formatChannelLayoutLabel(channels, channelLayout = '') {
  const layout = String(channelLayout || '').toLowerCase();
  const ch = Number(channels) || 0;
  if (ch === 8 || layout.includes('7.1')) return '7.1';
  if (ch === 6 || layout.includes('5.1')) return '5.1';
  if (ch === 2 || layout.includes('stereo')) return 'Stereo';
  if (ch === 1 || layout.includes('mono')) return 'Mono';
  if (ch > 0) return `${ch}ch`;
  return '';
}

export function parseAudioStreamsFromProbe(streams = []) {
  if (!Array.isArray(streams)) return [];
  const audioStreams = [];
  let audioIndex = 0;

  for (const s of streams) {
    if (s?.codec_type !== 'audio') continue;
    const rawLang = (s.tags?.language || 'und').toLowerCase().trim();
    const langCode = canonicalizeLanguageCode(rawLang);
    const langName = LANGUAGE_MAP[langCode] || LANGUAGE_MAP[rawLang] || (langCode !== 'und' ? langCode.toUpperCase() : '');
    const rawTitle = String(s.tags?.title || '').trim();

    let label = '';
    if (rawTitle) {
      if (langName && rawTitle.toLowerCase().includes(langName.toLowerCase())) {
        label = rawTitle;
      } else if (langName) {
        label = `${langName} (${rawTitle})`;
      } else {
        label = rawTitle;
      }
    } else if (langName) {
      label = langName;
    } else {
      label = `Audio ${audioIndex + 1}`;
    }

    const disp = s.disposition || {};
    const isDefault = Boolean(disp.default === 1);
    const isOriginal = Boolean(disp.original === 1) || /\boriginal\b/i.test(rawTitle);
    const isCommentary =
      Boolean(disp.comment === 1) || /\b(commentary|director'?s?\s+commentary)\b/i.test(rawTitle);
    const isAudioDescription =
      Boolean(disp.visual_impaired === 1 || disp.descriptions === 1) ||
      /\b(audio\s*description|descriptive|visually\s*impaired|narration)\b/i.test(rawTitle) ||
      /(?:^|[\s(\[-])AD(?:$|[\s)\]-])/.test(rawTitle);

    audioStreams.push({
      trackIndex: audioIndex,
      language: langCode,
      label,
      title: rawTitle,
      codec: String(s.codec_name || '').toLowerCase(),
      channels: Number(s.channels) || 0,
      channelLayout: formatChannelLayoutLabel(s.channels, s.channel_layout),
      isDefault,
      isOriginal,
      isCommentary,
      isAudioDescription,
    });
    audioIndex++;
  }

  return audioStreams;
}

export function parseSubtitleStreamsFromProbe(streams = []) {
  if (!Array.isArray(streams)) return [];
  const subStreams = [];
  let subIndex = 0;

  for (const s of streams) {
    if (s?.codec_type !== 'subtitle') continue;
    const isBitmap = BITMAP_SUBTITLE_CODECS.has(s.codec_name);
    const rawLang = (s.tags?.language || 'und').toLowerCase().trim();
    const langCode = canonicalizeLanguageCode(rawLang);
    const langName = LANGUAGE_MAP[langCode] || LANGUAGE_MAP[rawLang] || (langCode !== 'und' ? langCode.toUpperCase() : 'Unknown');
    const customTitle = s.tags?.title;
    const label = customTitle
      ? (customTitle.toLowerCase().includes(langName.toLowerCase()) ? customTitle : `${langName} (${customTitle})`)
      : langName;

    if (!isBitmap) {
      subStreams.push({
        id: `embedded_${subIndex}`,
        trackIndex: subIndex,
        language: rawLang || 'und',
        label: label || `Track ${subIndex + 1}`,
        codec: s.codec_name,
        isCustom: false,
      });
    }
    subIndex++;
  }

  return subStreams;
}

/**
 * Selects the best audio track index for a preferred language (defaulting to English).
 * Strongly avoids commentary and audio-description tracks when a main track exists,
 * and falls back cleanly to the container's default track for non-English titles.
 */
export function selectPreferredAudioTrackIndex(tracks, preferredLang = 'eng') {
  if (!Array.isArray(tracks) || tracks.length === 0) return 0;
  if (tracks.length === 1) return tracks[0].trackIndex ?? 0;

  const targetLang = canonicalizeLanguageCode(preferredLang || 'eng');
  const targetLangName = LANGUAGE_MAP[targetLang]?.toLowerCase() || '';

  const trackMatchesLang = (t) => {
    if (!t || targetLang === 'und') return false;
    if (canonicalizeLanguageCode(t.language) === targetLang) return true;
    if (targetLangName) {
      const hay = `${t.label || ''} ${t.title || ''}`.toLowerCase();
      return new RegExp(`\\b${targetLangName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(hay);
    }
    return false;
  };

  const scoreTrack = (t, isLangMatch) => {
    let score = 0;
    if (isLangMatch) score += 1000;
    if (!t.isCommentary) score += 200;
    if (!t.isAudioDescription) score += 200;
    if (t.isOriginal) score += 40;
    if (!isLangMatch && t.isDefault) score += 60;
    if (isLangMatch && t.isDefault) score += 15;
    if (t.channels >= 6) score += 10;
    else if (t.channels >= 2) score += 5;
    return score;
  };

  const matching = tracks.filter(trackMatchesLang);
  const pool = matching.length > 0 ? matching : tracks;
  const isLangPool = matching.length > 0;

  let best = pool[0];
  let bestScore = scoreTrack(best, isLangPool);
  for (let i = 1; i < pool.length; i++) {
    const cand = pool[i];
    const candScore = scoreTrack(cand, isLangPool);
    if (
      candScore > bestScore ||
      (candScore === bestScore && (cand.trackIndex ?? i) < (best.trackIndex ?? 0))
    ) {
      best = cand;
      bestScore = candScore;
    }
  }

  return Number.isInteger(best?.trackIndex) && best.trackIndex >= 0 ? best.trackIndex : 0;
}

/**
 * Resolves the safe FFmpeg audio stream index (0:a:<index>?) given an optional
 * requested index, available tracks, and preferred fallback language.
 */
export function resolveEffectiveAudioTrackIndex(requestedIndex, tracks = null, preferredLang = 'eng') {
  const hasTracks = Array.isArray(tracks) && tracks.length > 0;
  if (requestedIndex !== null && Number.isInteger(requestedIndex) && requestedIndex >= 0) {
    if (!hasTracks) return requestedIndex;
    if (tracks.some((t) => t.trackIndex === requestedIndex)) {
      return requestedIndex;
    }
    return selectPreferredAudioTrackIndex(tracks, preferredLang);
  }
  if (hasTracks) {
    return selectPreferredAudioTrackIndex(tracks, preferredLang);
  }
  return 0;
}

async function resolveStreamAudioTrackIndex(item, gcsPath, options = {}, req = null) {
  const requestedRaw =
    options.audioTrackIndex !== undefined ? options.audioTrackIndex : req?.query?.audio;
  const requestedIndex = parseAudioTrackParam(requestedRaw);
  const preferredLang = options.preferredAudioLang || req?.query?.audioLang || 'eng';

  let tracks =
    (item?.id && audioTracksCache.get(item.id)) ||
    (Array.isArray(item?.audio_tracks) && item.audio_tracks.length > 0 ? item.audio_tracks : null);

  if (requestedIndex !== null) {
    return resolveEffectiveAudioTrackIndex(requestedIndex, tracks, preferredLang);
  }

  if (!tracks && item?.id && gcsPath) {
    try {
      tracks = await getAudioTracks(item.id, gcsPath);
    } catch (_) {
      tracks = null;
    }
  }

  return resolveEffectiveAudioTrackIndex(null, tracks, preferredLang);
}

/**
 * Unified single-pass ffprobe for embedded audio tracks, text subtitle tracks, and duration/codecs.
 * Deduplicates concurrent probes for the same media item and persists audio_tracks to MongoDB.
 */
export async function probeMediaTracks(mediaId, gcsPath) {
  const cacheKey = mediaId || gcsPath;
  if (inFlightMediaProbes.has(cacheKey)) {
    return inFlightMediaProbes.get(cacheKey);
  }

  const probePromise = (async () => {
    try {
      const signedUrl = await getCachedSignedReadUrl(gcsPath, 120);
      const metadata = await new Promise((resolve) => {
        let settled = false;
        const finish = (val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(val);
        };
        const timer = setTimeout(() => finish(null), 15000);
        ffmpeg.ffprobe(signedUrl, (err, data) => {
          if (err || !data || !Array.isArray(data.streams)) {
            return finish(null);
          }
          finish(data);
        });
      });

      if (!metadata) {
        return { audioTracks: [], subtitleTracks: [] };
      }

      const audioTracks = parseAudioStreamsFromProbe(metadata.streams);
      const subtitleTracks = parseSubtitleStreamsFromProbe(metadata.streams);

      if (mediaId) {
        audioTracksCache.set(mediaId, audioTracks);
        subtitleTracksCache.set(mediaId, subtitleTracks);

        const existing = mediaDB.getById(mediaId);
        if (existing) {
          const dur = metadata.format?.duration ? Math.round(parseFloat(metadata.format.duration)) : 0;
          const br = metadata.format?.bit_rate ? Math.round(parseInt(metadata.format.bit_rate, 10) / 1000) : 0;
          const vStream = metadata.streams.find((s) => s.codec_type === 'video');
          const needsAudioPersist =
            audioTracks.length > 0 &&
            (!Array.isArray(existing.audio_tracks) || existing.audio_tracks.length !== audioTracks.length);
          const needsDurationPersist = dur > 0 && (!existing.duration || existing.duration <= 0);

          if (needsAudioPersist || needsDurationPersist) {
            const computedKbps =
              br ||
              (existing.size_bytes > 0 && dur > 0 ? Math.round((existing.size_bytes * 8) / (dur * 1000)) : 0);
            mediaDB
              .upsert({
                ...existing,
                ...(audioTracks.length > 0 ? { audio_tracks: audioTracks } : {}),
                duration: existing.duration > 0 ? existing.duration : dur,
                bitrate_kbps: existing.bitrate_kbps > 0 ? existing.bitrate_kbps : computedKbps,
                video_codec: existing.video_codec || vStream?.codec_name || undefined,
                audio_codec: existing.audio_codec || audioTracks[0]?.codec || undefined,
              })
              .catch((err) => console.warn(`[Audio Tracks Persist Warning]: ${err.message}`));
          }
        }
      }

      return { audioTracks, subtitleTracks };
    } catch (err) {
      console.warn(`[Media Tracks Probe Error]: ${err.message}`);
      return { audioTracks: [], subtitleTracks: [] };
    } finally {
      inFlightMediaProbes.delete(cacheKey);
    }
  })();

  inFlightMediaProbes.set(cacheKey, probePromise);
  return probePromise;
}

/**
 * Returns embedded audio tracks for a media item (serving immediately from memory or MongoDB cache when present).
 */
export async function getAudioTracks(mediaId, gcsPath) {
  const cached = mediaId ? audioTracksCache.get(mediaId) : null;
  if (Array.isArray(cached) && cached.length > 0) {
    return cached;
  }

  const item = mediaId ? mediaDB.getById(mediaId) : null;
  if (Array.isArray(item?.audio_tracks) && item.audio_tracks.length > 0) {
    audioTracksCache.set(mediaId, item.audio_tracks);
    return item.audio_tracks;
  }

  if (!gcsPath) return [];
  const { audioTracks } = await probeMediaTracks(mediaId, gcsPath);
  return audioTracks;
}

/**
 * Probes media file with ffprobe to retrieve all available embedded text subtitle streams,
 * merged with any permanently uploaded custom subtitles in GCS/MongoDB.
 */
export async function getSubtitleTracks(mediaId, gcsPath) {
  let embeddedTracks = subtitleTracksCache.get(mediaId);

  if (!embeddedTracks) {
    const probed = await probeMediaTracks(mediaId, gcsPath);
    embeddedTracks = probed.subtitleTracks || [];
  }

  const item = mediaDB.getById(mediaId);
  const customList = Array.isArray(item?.custom_subtitles)
    ? item.custom_subtitles.map((c) => ({
        id: c.id,
        customId: c.id,
        trackIndex: null,
        language: c.language || 'und',
        label: c.label || 'Custom Subtitle',
        codec: 'webvtt',
        isCustom: true,
      }))
    : [];

  return [...customList, ...embeddedTracks];
}

/**
 * Probes and caches media duration (seconds), bitrate (kbps), and embedded audio tracks.
 * Automatically persists to database if missing.
 */
export async function getOrProbeDuration(mediaId, gcsPath) {
  const existing = mediaDB.getById(mediaId);
  if (existing && existing.duration > 0) {
    return existing.duration;
  }

  try {
    const signedUrl = await getCachedSignedReadUrl(gcsPath, 120);
    const probeResult = await new Promise((resolve) => {
      ffmpeg(signedUrl)
        .inputOptions([
          '-probesize 2000000',
          '-analyzeduration 2000000',
        ])
        .ffprobe((err, data) => {
          if (err || !data || !data.format || !data.format.duration) {
            return resolve({ duration: 0, bitrateKbps: 0, videoCodec: '', audioCodec: '', audioTracks: [] });
          }
          const dur = Math.round(parseFloat(data.format.duration));
          const br = data.format.bit_rate ? Math.round(parseInt(data.format.bit_rate, 10) / 1000) : 0;
          const vStream = (data.streams || []).find((s) => s.codec_type === 'video');
          const audioTracks = parseAudioStreamsFromProbe(data.streams || []);
          resolve({
            duration: dur > 0 ? dur : 0,
            bitrateKbps: br > 0 ? br : 0,
            videoCodec: vStream?.codec_name || '',
            audioCodec: audioTracks[0]?.codec || '',
            audioTracks,
          });
        });
    });

    if (probeResult.duration > 0 && existing) {
      const computedKbps = probeResult.bitrateKbps ||
        (existing.size_bytes > 0 ? Math.round((existing.size_bytes * 8) / (probeResult.duration * 1000)) : 0);

      if (probeResult.audioTracks.length > 0) {
        audioTracksCache.set(mediaId, probeResult.audioTracks);
      }

      await mediaDB.upsert({
        ...existing,
        duration: probeResult.duration,
        bitrate_kbps: computedKbps,
        video_codec: existing.video_codec || probeResult.videoCodec || undefined,
        audio_codec: existing.audio_codec || probeResult.audioCodec || undefined,
        ...(probeResult.audioTracks.length > 0 ? { audio_tracks: probeResult.audioTracks } : {}),
      });
      console.log(
        `[Duration Cached]: ${existing.title} -> ${probeResult.duration}s (${Math.floor(probeResult.duration / 60)}m ${probeResult.duration % 60}s, ~${computedKbps} kbps, ${probeResult.audioTracks.length} audio track(s))`
      );
    }

    return probeResult.duration;
  } catch (err) {
    console.warn(`[Duration Probe Error]: ${err.message}`);
    return 0;
  }
}

/**
 * Background warmer: ensures all media items in MongoDB have pre-rendered thumbnails in GCS.
 * Runs with low concurrency (1 at a time) so streaming CPU is never impacted.
 */
export async function startThumbnailWarmer() {
  setTimeout(async () => {
    try {
      const bucket = getBucket();
      const items = mediaDB.getAll({ limit: 1000 });
      console.log(`[Thumbnail Warmer] Checking ${items.length} media items in catalog...`);

      const [gcsFiles] = await bucket.getFiles({ prefix: '.thumbnails/' });
      const validGcsThumbSet = new Set(
        gcsFiles
          .filter((f) => parseInt(f.metadata?.size || 0, 10) >= MIN_CINEMATIC_SIZE)
          .map((f) => f.name.replace('.thumbnails/', ''))
      );
      console.log(`[Thumbnail Warmer] Found ${validGcsThumbSet.size} pre-rendered cinematic thumbnails in GCS.`);

      let warmed = 0;
      for (const item of items) {
        if (!item.gcs_path) continue;
        const key42 = `${item.id}_42.jpg`;
        const key69 = `${item.id}_69.jpg`;
        const hasThumb = validGcsThumbSet.has(key42) || validGcsThumbSet.has(key69);

        if (!hasThumb) {
          try {
            await getOrGenerateThumbnail(item.id, item.gcs_path, '42');
            warmed++;
            // Gentle pacing: 250ms delay between items
            await new Promise((r) => setTimeout(r, 250));
          } catch (_) {}
        }
      }
      if (warmed > 0) {
        console.log(`[Thumbnail Warmer] Successfully warmed and uploaded ${warmed} missing thumbnails to GCS.`);
      } else {
        console.log('[Thumbnail Warmer] All media items already have persistent thumbnails in GCS.');
      }
    } catch (err) {
      console.warn('[Thumbnail Warmer Error]:', err.message);
    }
  }, 5000); // Wait 5s after startup
}

// Detect encoders at module initialization
detectAvailableEncoders();

export default {
  RESOLUTION_PROFILES,
  detectAvailableEncoders,
  resolveTargetCodec,
  computeEffectiveTranscodePlan,
  buildOriginalRemuxOptions,
  registerActiveStream,
  getActiveStreamCount,
  canonicalizeLanguageCode,
  getLanguageDisplayName,
  parseAudioTrackParam,
  formatChannelLayoutLabel,
  parseAudioStreamsFromProbe,
  parseSubtitleStreamsFromProbe,
  selectPreferredAudioTrackIndex,
  resolveEffectiveAudioTrackIndex,
  probeMediaTracks,
  convertSubtitleToWebVTT,
  getOrExtractSubtitles,
  saveCustomSubtitle,
  deleteCustomSubtitle,
  streamOriginalDirect,
  streamOriginalRemux,
  streamTranscodedVideo,
  streamSubtitles,
  getThumbnailRedirectUrl,
  getOrGenerateThumbnail,
  getAudioTracks,
  getSubtitleTracks,
  getOrProbeDuration,
  startThumbnailWarmer,
};
