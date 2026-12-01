/**
 * Kodimi Material 3 Video Player Controller
 * Enhanced with AV1/HEVC Low-Bandwidth Codec Negotiation, Smart 1080p-Low,
 * Multi-Audio Track Switching, Debounced Zero-429 Seeking, and Persistent GCS Manual Subtitles (.SRT / .VTT / .ASS)
 */
import { api, vaultState, profileState } from './api.js?v=34';

function escapePlayerHtml(str) {
  if (!str) return '';
  return String(str).replace(/[&<>'"]/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    "'": '&#39;',
    '"': '&quot;',
  }[ch] || ch));
}

/**
 * Parses WebVTT (.vtt), SubRip (.srt), or SubStation Alpha (.ass / .ssa) text into sorted cues:
 * [{ start: number, end: number, text: string }, ...]
 */
export function parseSubtitleText(rawText, filename = '') {
  if (!rawText || typeof rawText !== 'string') return [];

  const text = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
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
  if (lowerName.endsWith('.ass') || lowerName.endsWith('.ssa') || /^\[Events\]/im.test(text)) {
    const cues = [];
    const lines = text.split('\n');
    let inEvents = false;
    let formatCols = ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];

    const parseAssSec = (t) => {
      const m = t.trim().match(/^(\d+):(\d{2}):(\d{2})[.,](\d{1,3})$/);
      if (!m) return null;
      const h = parseInt(m[1], 10);
      const mins = parseInt(m[2], 10);
      const secs = parseInt(m[3], 10);
      const msStr = m[4].length === 2 ? `${m[4]}0` : m[4].padEnd(3, '0').slice(0, 3);
      return h * 3600 + mins * 60 + secs + parseInt(msStr, 10) / 1000;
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
        if (/\{\\p[1-9]\}/i.test(parts[textIdx])) continue;

        const start = parseAssSec(parts[startIdx]);
        const end = parseAssSec(parts[endIdx]);
        if (start === null || end === null) continue;

        const cueText = cleanAssOverrides(parts[textIdx])
          .replace(/\\N/g, '\n')
          .replace(/\\n/g, '\n')
          .replace(/\\h/g, ' ')
          .trim();

        if (cueText) {
          cues.push({ start, end, text: cueText });
        }
      }
    }

    cues.sort((a, b) => a.start - b.start || a.end - b.end);
    indexCuePrefixMaxEnd(cues);
    return cues;
  }

  // 2. WebVTT (.vtt) & SubRip (.srt) unified parser (supports '.' or ',' decimals)
  const cues = [];
  const lines = text.split('\n');
  const timeRegex = /(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s*-->\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/;

  const parseSec = (h, m, s, ms) => {
    const hours = h ? parseInt(h, 10) : 0;
    const mins = parseInt(m, 10);
    const secs = parseInt(s, 10);
    const millis = parseInt(ms.padEnd(3, '0').slice(0, 3), 10);
    return hours * 3600 + mins * 60 + secs + millis / 1000;
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    const timeMatch = line.match(timeRegex);
    if (timeMatch) {
      const start = parseSec(timeMatch[1], timeMatch[2], timeMatch[3], timeMatch[4]);
      const end = parseSec(timeMatch[5], timeMatch[6], timeMatch[7], timeMatch[8]);

      let cueText = '';
      i++;
      while (i < lines.length && lines[i].trim() !== '') {
        cueText += (cueText ? '\n' : '') + lines[i].trim();
        i++;
      }
      const cleaned = cleanAssOverrides(cueText).trim();
      if (cleaned) {
        cues.push({ start, end, text: cleaned });
      }
    } else {
      i++;
    }
  }

  cues.sort((a, b) => a.start - b.start || a.end - b.end);
  indexCuePrefixMaxEnd(cues);
  return cues;
}

function indexCuePrefixMaxEnd(cues) {
  if (!Array.isArray(cues)) return [];
  const maxEnds = new Array(cues.length);
  let runningMax = -Infinity;
  for (let i = 0; i < cues.length; i++) {
    if (cues[i].end > runningMax) runningMax = cues[i].end;
    maxEnds[i] = runningMax;
  }
  Object.defineProperty(cues, '_prefixMaxEnd', {
    value: maxEnds,
    writable: true,
    configurable: true,
    enumerable: false,
  });
  return maxEnds;
}

/**
 * O(log N) binary-search subtitle lookup supporting arbitrary overlapping dialogue cues.
 */
export function findActiveSubtitleCues(cues, timeSec) {
  if (!Array.isArray(cues) || cues.length === 0 || !Number.isFinite(timeSec)) {
    return [];
  }

  const maxEnds = cues._prefixMaxEnd && cues._prefixMaxEnd.length === cues.length
    ? cues._prefixMaxEnd
    : indexCuePrefixMaxEnd(cues);

  // Upper-bound binary search: last cue index with start <= timeSec
  let lo = 0;
  let hi = cues.length - 1;
  let upperIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid].start <= timeSec) {
      upperIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (upperIdx === -1) return [];

  const matched = [];
  for (let idx = upperIdx; idx >= 0; idx--) {
    if (maxEnds[idx] < timeSec) break;
    const c = cues[idx];
    if (timeSec >= c.start && timeSec <= c.end) {
      matched.push(c);
    }
  }

  if (matched.length > 1) matched.reverse();
  return matched;
}

function formatVttTimestamp(totalSeconds) {
  const clamped = Math.max(0, Number(totalSeconds) || 0);
  const totalMs = Math.round(clamped * 1000);
  const h = Math.floor(totalMs / 3600000);
  const m = Math.floor((totalMs % 3600000) / 60000);
  const s = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

/**
 * Builds a shifted WebVTT document for attaching to a native <track> element
 * (accounting for server-side remux/transcode seek offsets and manual subtitle timing offset).
 */
export function buildShiftedWebVtt(cues, shiftSec = 0) {
  let out = 'WEBVTT\n\n';
  if (!Array.isArray(cues) || cues.length === 0) return out;

  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    const start = c.start + shiftSec;
    const end = c.end + shiftSec;
    if (end <= 0.02) continue;
    const clampedStart = Math.max(0, start);
    if (end <= clampedStart) continue;
    out += `${formatVttTimestamp(clampedStart)} --> ${formatVttTimestamp(end)}\n${c.text}\n\n`;
  }
  return out;
}

export function isSmartTvUserAgent(ua = '') {
  if (!ua || typeof ua !== 'string') return false;
  return /\b(VIDAA|Hisense|SmartTV|SMART-TV|Tizen|Web0S|WebOS|NetCast|HbbTV|Viera|Bravia|AFT[A-Z0-9]+|CrKey)\b/i.test(ua);
}

export function canDirectPlayNativeMp4(media) {
  if (!media) return false;
  const pathStr = String(media.gcs_path || media.filename || '').toLowerCase();
  if (!pathStr.endsWith('.mp4') && !pathStr.endsWith('.m4v')) return false;
  const vCodec = String(media.video_codec || '').toLowerCase();
  const aCodec = String(media.audio_codec || '').toLowerCase();
  const isNativeVideo = !vCodec || /^(h264|x264|avc1)$/i.test(vCodec);
  const isNativeAudio = /^(aac|mp4a|mp3)$/i.test(aCodec);
  return isNativeVideo && isNativeAudio;
}

const CLIENT_AUDIO_LANG_ALIASES = {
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
  fa: 'fas',
  per: 'fas',
  fas: 'fas',
  sr: 'srp',
  srp: 'srp',
  scc: 'srp',
  ms: 'msa',
  may: 'msa',
  msa: 'msa',
  sw: 'swa',
  swa: 'swa',
  tl: 'tgl',
  fil: 'tgl',
  tgl: 'tgl',
};

const CLIENT_AUDIO_LANG_NAMES = {
  eng: 'english',
  spa: 'spanish',
  fra: 'french',
  deu: 'german',
  ita: 'italian',
  por: 'portuguese',
  rus: 'russian',
  ukr: 'ukrainian',
  zho: 'chinese',
  jpn: 'japanese',
  kor: 'korean',
  ara: 'arabic',
  hin: 'hindi',
  tur: 'turkish',
  pol: 'polish',
  nld: 'dutch',
  swe: 'swedish',
  dan: 'danish',
  fin: 'finnish',
  nor: 'norwegian',
  ces: 'czech',
  ell: 'greek',
  heb: 'hebrew',
  hun: 'hungarian',
  ind: 'indonesian',
  ron: 'romanian',
  tha: 'thai',
  vie: 'vietnamese',
  fas: 'persian',
  srp: 'serbian',
  msa: 'malay',
  swa: 'swahili',
  tgl: 'filipino',
};

export function normalizeClientAudioLang(code) {
  const raw = String(code || '').toLowerCase().trim().split(/[-_]/)[0];
  if (!raw || raw === 'und' || raw === 'unk') return 'und';
  return CLIENT_AUDIO_LANG_ALIASES[raw] || raw;
}

export function getAudioPrefScopeKey(media) {
  if (!media) return null;
  if (media.type === 'series' || media.series_name) {
    const rawName = (
      media.series_name ||
      String(media.title || '').replace(/\s*[-–:]\s*[sS]\d+[eE]\d+.*$/, '')
    ).trim();
    const norm = rawName.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (norm) return `series:${norm}`;
  }
  return media.id ? `media:${media.id}` : null;
}

export function formatAudioTrackShortCode(track) {
  if (!track) return 'AUD';
  const normLang = normalizeClientAudioLang(track.language);
  if (normLang && normLang !== 'und') {
    return normLang.slice(0, 3).toUpperCase();
  }
  const letters = String(track.label || '').replace(/[^a-zA-Z]/g, '');
  if (letters.length >= 2) {
    return letters.slice(0, 3).toUpperCase();
  }
  const idx = Number.isInteger(track.trackIndex) ? track.trackIndex : 0;
  return `A${idx + 1}`;
}

export function formatAudioTrackMeta(track) {
  if (!track) return '';
  const parts = [];
  let layout = track.channelLayout || '';
  if (!layout && track.channels) {
    if (track.channels === 8) layout = '7.1';
    else if (track.channels === 6) layout = '5.1';
    else if (track.channels === 2) layout = 'Stereo';
    else if (track.channels === 1) layout = 'Mono';
    else layout = `${track.channels}ch`;
  }
  if (layout) parts.push(layout);
  if (track.codec) parts.push(String(track.codec).toUpperCase());
  if (track.isOriginal) parts.push('Original');
  if (track.isCommentary) parts.push('Commentary');
  if (track.isAudioDescription) parts.push('Audio description');
  if (track.isDefault) parts.push('Default');
  return parts.join(' • ');
}

/**
 * Selects the best audio track index on the client given available tracks and an optional
 * user/series preference ({ language, label }), defaulting to the main English track when present.
 */
export function selectClientAudioTrackIndex(tracks, preference = {}) {
  if (!Array.isArray(tracks) || tracks.length === 0) return null;
  if (tracks.length === 1) return tracks[0].trackIndex ?? 0;

  const prefLang = normalizeClientAudioLang(preference?.language || 'eng');
  const prefLabel = String(preference?.label || '').trim().toLowerCase();

  if (prefLabel) {
    const exactMatch = tracks.find((t) => {
      const lbl = String(t.label || '').trim().toLowerCase();
      if (lbl !== prefLabel) return false;
      if (prefLang === 'und') return true;
      return normalizeClientAudioLang(t.language) === prefLang;
    });
    if (exactMatch && Number.isInteger(exactMatch.trackIndex)) {
      return exactMatch.trackIndex;
    }
  }

  const targetLangName = CLIENT_AUDIO_LANG_NAMES[prefLang] || '';
  const trackMatchesLang = (t) => {
    if (!t || prefLang === 'und') return false;
    if (normalizeClientAudioLang(t.language) === prefLang) return true;
    if (targetLangName) {
      const hay = `${t.label || ''} ${t.title || ''}`.toLowerCase();
      return new RegExp(`\\b${targetLangName}\\b`, 'i').test(hay);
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
 * Hybrid Monotonic Playback Clock for Smart TV resilience (Hisense VIDAA / Tizen / webOS).
 * Tracks `video.currentTime` natively whenever it advances, and smoothly extrapolates via
 * wall-clock `Date.now()` if the TV's hardware overlay freezes `video.currentTime` (>900ms)
 * on progressive `empty_moov` fMP4 streams while audio/video playback continues.
 */
export class HybridPlaybackClock {
  constructor(nowFn = () => Date.now(), stallThresholdMs = 900) {
    this.nowFn = nowFn;
    this.stallThresholdMs = stallThresholdMs;
    this.reset();
  }

  reset({ seekOffsetSec = 0, isDirectMode = false, initialRawSec = 0, durationSec = 0 } = {}) {
    const now = this.nowFn();
    this.seekOffsetSec = Math.max(0, Number(seekOffsetSec) || 0);
    this.isDirectMode = Boolean(isDirectMode);
    this.anchorMediaSec = Math.max(0, Number(initialRawSec) || 0);
    this.anchorWallMs = now;
    this.lastRawVideoSec = this.anchorMediaSec;
    this.lastRawAdvanceWallMs = now;
    this.hasRawSample = false;
    this.isPlaying = false;
    this.wasExtrapolating = false;
    this.playbackRate = 1;
    this.durationSec = Math.max(0, Number(durationSec) || 0);
  }

  setDuration(durationSec) {
    if (Number.isFinite(durationSec) && durationSec > 0) {
      this.durationSec = durationSec;
    }
  }

  onRawTimeSample(rawSec, nowMs = this.nowFn()) {
    if (!Number.isFinite(rawSec) || rawSec < 0) return false;
    const advanced = !this.hasRawSample || Math.abs(rawSec - this.lastRawVideoSec) > 0.015;
    if (advanced) {
      this.hasRawSample = true;
      this.lastRawVideoSec = rawSec;
      this.lastRawAdvanceWallMs = nowMs;
      this.anchorMediaSec = rawSec;
      this.anchorWallMs = nowMs;
      this.wasExtrapolating = false;
      return true;
    }
    return false;
  }

  isExtrapolating(nowMs = this.nowFn()) {
    if (!this.isPlaying) return this.wasExtrapolating;
    return this.wasExtrapolating || (nowMs - this.lastRawAdvanceWallMs > this.stallThresholdMs);
  }

  getStreamMediaTime(rawSec, nowMs = this.nowFn()) {
    this.onRawTimeSample(rawSec, nowMs);

    if (!this.isPlaying) {
      return this.anchorMediaSec;
    }

    if (this.isExtrapolating(nowMs)) {
      this.wasExtrapolating = true;
      const elapsedSec = Math.max(0, (nowMs - this.anchorWallMs) / 1000) * (this.playbackRate || 1);
      return this.anchorMediaSec + elapsedSec;
    }

    return this.anchorMediaSec;
  }

  getEffectiveTime(rawSec, nowMs = this.nowFn()) {
    const streamSec = this.getStreamMediaTime(rawSec, nowMs);
    const effective = this.isDirectMode ? streamSec : this.seekOffsetSec + streamSec;
    if (this.durationSec > 0) {
      return Math.min(this.durationSec, Math.max(0, effective));
    }
    return Math.max(0, effective);
  }

  onPlaying(rawSec, playbackRate = 1, nowMs = this.nowFn()) {
    const rawMoved = this.onRawTimeSample(rawSec, nowMs);
    this.playbackRate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;
    this.anchorWallMs = nowMs;
    if (!rawMoved && this.wasExtrapolating) {
      // Preserve monotonic anchor across pause/resume when TV's video.currentTime remains frozen
      this.lastRawAdvanceWallMs = nowMs - this.stallThresholdMs - 1;
    } else if (!rawMoved) {
      this.lastRawAdvanceWallMs = nowMs;
    }
    this.isPlaying = true;
  }

  onPauseOrWait(rawSec, nowMs = this.nowFn()) {
    const frozenStreamSec = this.getStreamMediaTime(rawSec, nowMs);
    this.anchorMediaSec = frozenStreamSec;
    this.anchorWallMs = nowMs;
    this.isPlaying = false;
  }
}

/**
 * Escapes arbitrary HTML while preserving safe inline subtitle formatting tags (<i>, <b>, <u>).
 */
export function renderSafeSubtitleHtml(text) {
  if (!text) return '';
  const escaped = text.replace(/[&<>'"]/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    "'": '&#39;',
    '"': '&quot;',
  }[ch] || ch));

  return escaped.replace(/&lt;(\/?(?:i|b|u))&gt;/gi, '<$1>');
}

/**
 * Mirrors server completion logic (>= 92% on movies/episodes > 60s or explicit ended).
 */
export function isVodPlaybackCompleted(currentTimeSec, totalDurationSec, explicitEnded = false) {
  if (Boolean(explicitEnded)) return true;
  const cur = Number(currentTimeSec) || 0;
  const dur = Number(totalDurationSec) || 0;
  if (dur > 60 && cur / dur >= 0.92) return true;
  if (dur > 0 && dur <= 60 && cur / dur >= 0.95) return true;
  return false;
}

/**
 * Detects when a progressive empty_moov fMP4 stream closes early (e.g. Cloud Run 3600s timeout
 * or instance drain on a fragment boundary), causing <video> to emit premature 'ended'.
 */
export function isPrematureStreamEnd(currentTimeSec, totalDurationSec) {
  const cur = Number(currentTimeSec) || 0;
  const dur = Number(totalDurationSec) || 0;
  if (dur <= 90) return false;
  const remainingMargin = Math.max(45, dur * 0.05);
  return cur >= 0 && cur < dur - remainingMargin;
}

/**
 * Formats an episode label like "S01E02 • The Avatar Returns".
 */
export function formatEpisodeCode(ep) {
  if (!ep) return '';
  const s = String(ep.season || 1).padStart(2, '0');
  const e = String(ep.episode || 1).padStart(2, '0');
  const code = `S${s}E${e}`;
  const cleanTitle = String(ep.title || '')
    .replace(/^.*?[sS]\d+[eE]\d+\s*[-:•]?\s*/, '')
    .trim();
  if (cleanTitle && cleanTitle.toLowerCase() !== code.toLowerCase()) {
    return `${code} • ${cleanTitle}`;
  }
  return code;
}

/**
 * Resolves the current episode position and next chronologically available episode
 * across all seasons of a series (handles missing episode numbers and S01 -> S02 transitions).
 */
export function resolveNextSeriesEpisode(seasonsData, currentMedia) {
  if (!seasonsData || !seasonsData.seasons || !currentMedia) {
    return { currentIndex: -1, totalEpisodes: 0, nextEpisode: null };
  }

  const seasonsMap = seasonsData.seasons || {};
  const seasonNums = Array.isArray(seasonsData.seasonNumbers) && seasonsData.seasonNumbers.length > 0
    ? [...seasonsData.seasonNumbers].map(Number).filter(Number.isFinite).sort((a, b) => a - b)
    : Object.keys(seasonsMap).map(Number).filter(Number.isFinite).sort((a, b) => a - b);

  const flat = [];
  const seenIds = new Set();

  for (const sNum of seasonNums) {
    const eps = Array.isArray(seasonsMap[sNum]) ? [...seasonsMap[sNum]] : [];
    eps.sort((a, b) => (a.episode || 0) - (b.episode || 0));
    for (const ep of eps) {
      if (!ep || !ep.id || seenIds.has(ep.id)) continue;
      seenIds.add(ep.id);
      flat.push(ep);
    }
  }

  let currentIndex = flat.findIndex((ep) => ep.id === currentMedia.id);
  if (currentIndex === -1 && currentMedia.episode != null) {
    const targetSeason = currentMedia.season || 1;
    const targetEpisode = currentMedia.episode;
    currentIndex = flat.findIndex(
      (ep) => (ep.season || 1) === targetSeason && ep.episode === targetEpisode
    );
  }

  const nextEpisode =
    currentIndex >= 0 && currentIndex + 1 < flat.length ? flat[currentIndex + 1] : null;

  return {
    currentIndex,
    totalEpisodes: flat.length,
    nextEpisode,
  };
}

export class KodimiPlayer {
  constructor() {
    this.container = document.getElementById('player-container');
    this.video = document.getElementById('player-video');
    this.playBtn = document.getElementById('player-play-btn');
    this.playIcon = document.getElementById('player-play-icon');
    this.nextEpBtn = document.getElementById('player-next-ep-btn');
    this.autoplayBtn = document.getElementById('player-autoplay-btn');
    this.autoplayIcon = document.getElementById('player-autoplay-icon');
    this.upNextCard = document.getElementById('player-upnext-card');
    this.upNextThumb = document.getElementById('player-upnext-thumb');
    this.upNextBadge = document.getElementById('player-upnext-badge');
    this.upNextTitle = document.getElementById('player-upnext-title');
    this.upNextPlayBtn = document.getElementById('player-upnext-play-btn');
    this.upNextPlayLabel = document.getElementById('player-upnext-play-label');
    this.upNextCancelBtn = document.getElementById('player-upnext-cancel-btn');
    this.progressContainer = document.getElementById('player-progress-container');
    this.progressTooltip = document.getElementById('player-progress-tooltip');
    this.progressBuffer = document.getElementById('player-progress-buffer');
    this.progressFill = document.getElementById('player-progress-fill');
    this.timeDisplay = document.getElementById('player-time-display');
    this.volumeBtn = document.getElementById('player-volume-btn');
    this.volumeIcon = document.getElementById('player-volume-icon');
    this.volumeSlider = document.getElementById('player-volume-slider');
    this.qualityBtn = document.getElementById('player-quality-btn');
    this.qualityLabel = document.getElementById('player-quality-label');
    this.qualityMenu = document.getElementById('player-quality-menu');
    this.fullscreenBtn = document.getElementById('player-fullscreen-btn');
    this.fullscreenIcon = document.getElementById('player-fullscreen-icon');
    this.audioWrapper = document.getElementById('player-audio-wrapper');
    this.audioBtn = document.getElementById('player-audio-btn');
    this.audioLabel = document.getElementById('player-audio-label');
    this.audioMenu = document.getElementById('player-audio-menu');
    this.audioFocusGroup = document.getElementById('player-audio-focusgroup');
    this.audioOptions = document.getElementById('player-audio-options');
    this.srAnnouncer = document.getElementById('sr-announcer');
    this.subtitlesBtn = document.getElementById('player-subtitles-btn');
    this.subtitlesIcon = document.getElementById('player-subtitles-icon');
    this.subtitlesMenu = document.getElementById('player-subtitles-menu');
    this.subtitlesOptions = document.getElementById('player-subtitles-options');
    this.subtitleDisplay = document.getElementById('player-subtitle-display');
    this.subtitleUploadBtn = document.getElementById('player-subtitle-upload-btn');
    this.subtitleUploadText = document.getElementById('player-subtitle-upload-text');
    this.subtitleFileInput = document.getElementById('player-subtitle-file-input');
    this.subOffsetMinusBtn = document.getElementById('player-sub-offset-minus');
    this.subOffsetResetBtn = document.getElementById('player-sub-offset-reset');
    this.subModeOverlayBtn = document.getElementById('player-sub-mode-overlay');
    this.subModeNativeBtn = document.getElementById('player-sub-mode-native');
    this.subOffsetPlusBtn = document.getElementById('player-sub-offset-plus');
    this.loader = document.getElementById('player-loader');
    this.loaderText = document.querySelector('.player-loader-text');
    this.liveErrorCard = document.getElementById('player-live-error');
    this.liveErrorText = document.getElementById('player-live-error-text');
    this.liveRetryProxyBtn = document.getElementById('player-live-retry-proxy-btn');
    this.liveTryTranscodeBtn = document.getElementById('player-live-try-transcode-btn');
    this.liveErrorCloseBtn = document.getElementById('player-live-error-close-btn');
    this.backBtn = document.getElementById('player-back-btn');
    this.titleDisplay = document.getElementById('player-title-display');
    this.overlayTop = document.getElementById('player-overlay-top');
    this.overlayBottom = document.getElementById('player-overlay-bottom');

    this.currentMedia = null;
    this.selectedQuality = 'original';
    this.userSelectedQuality = null;
    this.totalDuration = 0;
    this.seekTimeOffset = 0;
    this.lastKnownEffectiveTime = 0;
    this.hasEstablishedPlayback = false;
    this.recoveryAttempts = 0;
    this.maxRecoveryAttempts = 4;
    this.recoveryResetTimer = null;
    this.stallWatchdogTimer = null;
    this.isPendingSeek = false;
    this.pendingSeekTarget = 0;
    this.seekDebounceTimer = null;
    this.streamSessionId = null;
    this.retryTimer = null;
    this.hasRetriedCurrentLoad = false;

    this.isSmartTv = isSmartTvUserAgent(typeof navigator !== 'undefined' ? navigator.userAgent : '');
    this.playbackClock = new HybridPlaybackClock();
    this.syncHeartbeatTimer = null;
    this.rvfcHandle = null;
    this.wakeLockSentinel = null;
    this.nativeTrackBlobUrl = null;
    this._lastSubtitleHtml = null;
    this._lastTimeText = '';

    this.supportedCodecs = this.detectSupportedCodecs();
    this.codecPreference = this.readStorage('kodimi_codec_pref', 'auto');
    this.useNativeSubtitles = this.readStorage('kodimi_native_subtitles', '0') === '1';
    this.autoplayEnabled = this.readStorage('kodimi_autoplay_next', '1') !== '0';

    this.currentVolume = 1;
    this.isMuted = false;
    this.availableAudioTracks = [];
    this.selectedAudioTrack = null;
    this.preferredAudioPref = null;
    this._audioBtnPointerDown = false;
    this.subtitlesEnabled = false;
    this.availableSubtitles = [];
    this.activeSubtitleId = 'off';
    this.preferredSubtitlePref = null;
    this.subtitleCues = [];
    this.subtitleOffsetSec = 0;
    this.controlsTimeout = null;
    this.progressInterval = null;
    this.hls = null;
    this.liveTranscodeQuality = null;
    this.liveUrlCandidates = [];
    this.liveUrlIndex = 0;
    this.liveMediaErrorCount = 0;
    this.liveTriedTranscode = false;

    // Series Autoplay queue state
    this.seriesSeasonsCache = new Map();
    this.nextEpisode = null;
    this.upNextDismissedForId = null;
    this.upNextCountdownTimer = null;
    this.upNextSecondsLeft = 0;
    this.upNextMode = null;

    this.updateSubtitleModeButtons();
    this.updateAutoplayButtonUI();
    this.initEvents();
  }

  readStorage(key, fallback = '') {
    try {
      if (typeof localStorage !== 'undefined' && localStorage) {
        const val = localStorage.getItem(key);
        return val !== null ? val : fallback;
      }
    } catch (_) {}
    return fallback;
  }

  writeStorage(key, val) {
    try {
      if (typeof localStorage !== 'undefined' && localStorage) {
        localStorage.setItem(key, val);
      }
    } catch (_) {}
  }

  detectSupportedCodecs() {
    const checkMime = (mime) => {
      try {
        if (typeof window !== 'undefined' && window.MediaSource && typeof window.MediaSource.isTypeSupported === 'function') {
          if (window.MediaSource.isTypeSupported(mime)) return true;
        }
        if (this.video && typeof this.video.canPlayType === 'function') {
          const res = this.video.canPlayType(mime);
          return res === 'probably';
        }
      } catch (_) {}
      return false;
    };

    const av1 =
      checkMime('video/mp4; codecs="av01.0.08M.08,mp4a.40.2"') ||
      checkMime('video/mp4; codecs="av01.0.05M.08"');
    const hevc =
      checkMime('video/mp4; codecs="hvc1.1.6.L120.90,mp4a.40.2"') ||
      checkMime('video/mp4; codecs="hvc1.1.6.L93.B0"');

    return { av1, hevc, h264: true };
  }

  getAutoDetectedCodec() {
    if (this.supportedCodecs.av1) return 'av1';
    if (this.supportedCodecs.hevc) return 'hevc';
    return 'h264';
  }

  getEffectiveCodec() {
    if (this.codecPreference === 'av1' && this.supportedCodecs.av1) return 'av1';
    if (this.codecPreference === 'hevc' && this.supportedCodecs.hevc) return 'hevc';
    if (this.codecPreference === 'h264') return 'h264';
    return this.getAutoDetectedCodec();
  }

  setCodecPreference(pref) {
    this.codecPreference = pref;
    try {
      localStorage.setItem('kodimi_codec_pref', pref);
    } catch (_) {}
    this.renderVodQualityMenu();

    // If currently streaming a transcoded profile, seamlessly reload with the selected codec
    if (!this.isLive && this.currentMedia && this.selectedQuality !== 'original' && this.selectedQuality !== 'direct') {
      const cur = this.getEffectiveCurrentTime();
      this.updateQualityBadgeLabel();
      this.seekTimeOffset = cur;
      const newUrl = this.buildVodStreamUrl(this.selectedQuality, cur);
      this.loadVideoSource(newUrl, cur);
    }
  }

  buildVodStreamUrl(quality, timeSec) {
    const hasExplicitAudio = Number.isInteger(this.selectedAudioTrack) && this.selectedAudioTrack >= 0;
    const desiredLang = !hasExplicitAudio ? this.getDesiredAudioLanguage(this.currentMedia) : '';
    return api.getStreamUrl(this.currentMedia.id, quality, timeSec, {
      codec: this.getEffectiveCodec(),
      sid: this.streamSessionId,
      av1: this.supportedCodecs.av1,
      hevc: this.supportedCodecs.hevc,
      ...(hasExplicitAudio ? { audioTrack: this.selectedAudioTrack } : {}),
      ...(desiredLang ? { audioLang: desiredLang } : {}),
    });
  }

  readAudioPrefForMedia(media) {
    const scopeKey = getAudioPrefScopeKey(media);
    if (!scopeKey) return null;
    try {
      const raw = this.readStorage('kodimi_audio_prefs', '{}');
      const parsed = JSON.parse(raw || '{}');
      const entry = parsed && typeof parsed === 'object' ? parsed[scopeKey] : null;
      if (entry && (entry.language || entry.label)) {
        return {
          language: normalizeClientAudioLang(entry.language),
          label: String(entry.label || ''),
        };
      }
    } catch (_) {}
    return null;
  }

  saveAudioPrefForMedia(media, track) {
    const scopeKey = getAudioPrefScopeKey(media);
    if (!scopeKey || !track) return;
    try {
      const raw = this.readStorage('kodimi_audio_prefs', '{}');
      const parsed = JSON.parse(raw || '{}');
      const map = parsed && typeof parsed === 'object' ? parsed : {};
      map[scopeKey] = {
        language: normalizeClientAudioLang(track.language),
        label: String(track.label || ''),
        updatedAt: Date.now(),
      };
      const keys = Object.keys(map);
      if (keys.length > 50) {
        keys
          .sort((a, b) => (map[a]?.updatedAt || 0) - (map[b]?.updatedAt || 0))
          .slice(0, keys.length - 50)
          .forEach((k) => delete map[k]);
      }
      this.writeStorage('kodimi_audio_prefs', JSON.stringify(map));
    } catch (_) {}
  }

  getEffectiveAudioPreference(media = this.currentMedia, preserveSession = false) {
    if (preserveSession && this.preferredAudioPref) {
      return this.preferredAudioPref;
    }
    const saved = this.readAudioPrefForMedia(media);
    if (saved) return saved;
    return { language: 'eng', label: '' };
  }

  getDesiredAudioLanguage(media = this.currentMedia, preserveSession = false) {
    const pref = this.getEffectiveAudioPreference(media, preserveSession);
    const norm = normalizeClientAudioLang(pref?.language || 'eng');
    return norm !== 'und' ? norm : 'eng';
  }

  initEvents() {
    // Video Events
    this.video.addEventListener('play', () => {
      this.updatePlayIcon(true);
      this.hideLoader();
    });
    this.video.addEventListener('pause', () => {
      this.clearStallWatchdog();
      this.playbackClock.onPauseOrWait(this.video.currentTime);
      this.stopPlaybackSyncLoop();
      this.releaseWakeLock();
      this.updatePlayIcon(false);
      this.onTimeUpdate(true);
      if (!this.isLive && this.currentMedia && !this.video.ended && !this.isPendingSeek) {
        this.persistPlaybackProgress();
      }
    });
    this.video.addEventListener('ended', () => {
      this.clearStallWatchdog();
      this.playbackClock.onPauseOrWait(this.video.currentTime);
      this.stopPlaybackSyncLoop();
      this.releaseWakeLock();
      this.updatePlayIcon(false);

      if (!this.isLive && this.currentMedia && !this.isPendingSeek) {
        const cur = this.getEffectiveCurrentTime();
        const dur = this.getEffectiveDuration();

        // Catch premature 'ended' when Cloud Run cuts an empty_moov fMP4 stream between fragments
        if (isPrematureStreamEnd(cur, dur)) {
          this.reconnectVodStream('premature-ended');
          return;
        }

        // Genuine end of movie/episode: persist completion immediately
        this.persistPlaybackProgress({ completed: true });
        this.onTimeUpdate(true);
        this.handleGenuineEnded();
        return;
      }

      this.onTimeUpdate(true);
    });
    this.video.addEventListener('timeupdate', () => {
      this.playbackClock.onRawTimeSample(this.video.currentTime);
      this.onTimeUpdate();
    });
    this.video.addEventListener('ratechange', () => {
      if (!this.video.paused) {
        this.playbackClock.onPlaying(this.video.currentTime, this.video.playbackRate || 1);
      }
    });
    this.video.addEventListener('loadedmetadata', () => {
      this.isPendingSeek = false;
      this.hasRetriedCurrentLoad = false;
      this.onMetadataLoaded();
      this.hideLoader();
    });
    this.video.addEventListener('click', () => this.togglePlay());

    // Video Buffering & Loading Listeners
    this.video.addEventListener('loadstart', () => {
      // If browser spontaneously restarts HTTP loading mid-stream (without loadVideoSource/seek),
      // prevent resetting clock to 0 and take over with time-synced reconnect.
      if (!this.isLive && this.currentMedia && !this.isPendingSeek && this.hasEstablishedPlayback) {
        this.reconnectVodStream('unexpected-browser-loadstart');
        return;
      }
      this.playbackClock.onPauseOrWait(0);
      this.showLoader('Loading stream...');
    });
    this.video.addEventListener('waiting', () => {
      this.playbackClock.onPauseOrWait(this.video.currentTime);
      this.showLoader('Buffering...');
      this.armStallWatchdog('waiting');
    });
    this.video.addEventListener('stalled', () => {
      if (this.video.readyState < 3) {
        this.playbackClock.onPauseOrWait(this.video.currentTime);
        this.armStallWatchdog('stalled');
      }
    });
    this.video.addEventListener('seeking', () => {
      this.playbackClock.onPauseOrWait(this.video.currentTime);
      this.showLoader('Seeking...');
    });
    this.video.addEventListener('canplay', () => {
      this.clearStallWatchdog();
      this.isPendingSeek = false;
      this.hideLoader();
    });
    this.video.addEventListener('playing', () => {
      this.clearStallWatchdog();
      this.isPendingSeek = false;
      this.hasRetriedCurrentLoad = false;
      this.playbackClock.onPlaying(this.video.currentTime, this.video.playbackRate || 1);
      this.startPlaybackSyncLoop();
      this.requestWakeLock();
      this.hideLoader();
      this.onTimeUpdate();
    });
    this.video.addEventListener('seeked', () => {
      this.clearStallWatchdog();
      this.playbackClock.onRawTimeSample(this.video.currentTime);
      if (!this.video.paused) {
        this.playbackClock.onPlaying(this.video.currentTime, this.video.playbackRate || 1);
      }
      this.hideLoader();
      this.onTimeUpdate(true);
    });

    // Graceful Codec Fallback & Mid-Stream Handoff Recovery
    this.video.addEventListener('error', () => {
      this.clearStallWatchdog();
      this.playbackClock.onPauseOrWait(this.video.currentTime);
      this.stopPlaybackSyncLoop();
      if (this.isLive || !this.currentMedia || this.isPendingSeek) return;
      const mediaErr = this.video.error;
      if (!mediaErr) return;

      const cur = this.getSafeResumeTime();
      const activeCodec = this.getEffectiveCodec();

      // 1. Mid-stream interruption after playback was already established (e.g. Cloud Run 3600s timeout
      //    or instance switch severing fMP4 mid-fragment -> code 2 NETWORK or code 3 DECODE):
      //    Reconnect seamlessly at exact effective timestamp WITHOUT disabling AV1/HEVC.
      if (this.hasEstablishedPlayback && (mediaErr.code === 2 || mediaErr.code === 3)) {
        this.reconnectVodStream(`mid-stream-error-${mediaErr.code}`);
        return;
      }

      // 2. Startup Direct Raw MP4 failure on Smart TV -> fall back to Universal AAC Remux
      if ((mediaErr.code === 3 || mediaErr.code === 4) && this.selectedQuality === 'direct') {
        console.warn('[Player] Direct Raw MP4 playback failed, falling back to Universal AAC Remux...');
        this.selectedQuality = 'original';
        this.seekTimeOffset = cur;
        this.updateQualityBadgeLabel();
        this.renderVodQualityMenu();
        const retryUrl = this.buildVodStreamUrl('original', cur);
        this.loadVideoSource(retryUrl, cur);
        return;
      }

      // 3. Startup decode / format unsupported fallback: AV1 -> HEVC -> H.264
      if (
        !this.hasEstablishedPlayback &&
        (mediaErr.code === 3 || mediaErr.code === 4) &&
        this.selectedQuality !== 'original' &&
        this.selectedQuality !== 'direct' &&
        activeCodec !== 'h264'
      ) {
        if (activeCodec === 'av1') {
          this.supportedCodecs.av1 = false;
        } else if (activeCodec === 'hevc') {
          this.supportedCodecs.hevc = false;
        }
        const fallbackCodec = this.getEffectiveCodec();
        console.warn(`[Player] Codec ${activeCodec.toUpperCase()} decode failed, falling back to ${fallbackCodec.toUpperCase()}...`);
        this.seekTimeOffset = cur;
        this.updateQualityBadgeLabel();
        this.renderVodQualityMenu();
        const retryUrl = this.buildVodStreamUrl(this.selectedQuality, cur);
        this.loadVideoSource(retryUrl, cur);
        return;
      }

      // 4. Transient network / startup stream error -> bounded time-synced reconnect
      if (mediaErr.code === 2 || mediaErr.code === 3) {
        this.reconnectVodStream(`startup-error-${mediaErr.code}`);
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (!this.currentMedia || this.container.classList.contains('player-hidden')) return;
      if (document.visibilityState === 'visible') {
        if (!this.video.paused) {
          this.requestWakeLock();
          this.startPlaybackSyncLoop();
        }
        this.onTimeUpdate(true);
      } else if (!this.isLive) {
        this.persistPlaybackProgress({ keepalive: true });
      }
    });

    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', () => {
        if (!this.isLive && this.currentMedia && !this.container.classList.contains('player-hidden')) {
          this.persistPlaybackProgress({ keepalive: true });
        }
      });
    }

    // Controls Action Listeners
    this.playBtn.addEventListener('click', () => this.togglePlay());
    document.getElementById('player-rewind-btn').addEventListener('click', () => this.skip(-10));
    document.getElementById('player-forward-btn').addEventListener('click', () => this.skip(10));
    if (this.nextEpBtn) {
      this.nextEpBtn.addEventListener('click', () => this.playNextEpisode());
    }
    if (this.autoplayBtn) {
      this.autoplayBtn.addEventListener('click', () => this.toggleAutoplay());
    }
    if (this.upNextPlayBtn) {
      this.upNextPlayBtn.addEventListener('click', () => this.playNextEpisode());
    }
    if (this.upNextCancelBtn) {
      this.upNextCancelBtn.addEventListener('click', () => this.dismissUpNext());
    }

    // Progress Bar Scrubber
    this.progressContainer.addEventListener('click', (e) => this.seek(e));

    this.progressContainer.addEventListener('mousemove', (e) => {
      const rect = this.progressContainer.getBoundingClientRect();
      const pos = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const dur = this.getEffectiveDuration();
      const hoverTime = pos * dur;

      if (this.progressTooltip) {
        this.progressTooltip.textContent = this.formatTime(hoverTime);
        this.progressTooltip.style.left = `${pos * 100}%`;
      }
    });

    // Volume
    this.volumeSlider.addEventListener('input', (e) => this.setVolume(parseFloat(e.target.value)));
    this.volumeBtn.addEventListener('click', () => this.toggleMute());

    // Audio Track Menu & Keyboard Support (native focusgroup + fallback)
    if (this.audioBtn && this.audioMenu) {
      this.audioBtn.addEventListener('pointerdown', () => {
        this._audioBtnPointerDown = true;
      });
      this.audioBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const openedByPointer = this._audioBtnPointerDown;
        this._audioBtnPointerDown = false;
        const willOpen = !this.audioMenu.classList.contains('open');
        this.setAudioMenuOpen(willOpen, { focusMenu: willOpen && !openedByPointer });
      });
      this.audioBtn.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          e.stopPropagation();
          this.setAudioMenuOpen(true, { focusMenu: true });
        }
      });
      this.audioMenu.addEventListener('click', (e) => e.stopPropagation());
      this.audioMenu.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          this.setAudioMenuOpen(false, { restoreFocus: true });
        } else if (e.key === 'Tab') {
          this.setAudioMenuOpen(false);
        }
      });

      const hasNativeFocusgroup =
        typeof HTMLElement !== 'undefined' && 'focusGroup' in HTMLElement.prototype;
      if (!hasNativeFocusgroup && this.audioFocusGroup) {
        if (typeof this.audioFocusGroup.setAttribute === 'function') {
          this.audioFocusGroup.setAttribute('role', 'menu');
        }
        this.audioFocusGroup.addEventListener(
          'keydown',
          (e) => {
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
            const items = Array.from(this.audioFocusGroup.querySelectorAll('.player-audio-option')).filter(
              (item) => !item.disabled && (typeof item.getAttribute !== 'function' || item.getAttribute('aria-disabled') !== 'true')
            );
            if (items.length === 0) return;
            const current = items.indexOf(document.activeElement);
            let nextIdx = 0;
            if (e.key === 'Home') nextIdx = 0;
            else if (e.key === 'End') nextIdx = items.length - 1;
            else if (current < 0) nextIdx = 0;
            else nextIdx = (current + (e.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
            e.preventDefault();
            e.stopPropagation();
            if (typeof items[nextIdx].focus === 'function') {
              items[nextIdx].focus({ preventScroll: true });
            }
          },
          true
        );
      }
    }

    // Subtitles Menu & Controls
    if (this.subtitlesBtn) {
      this.subtitlesBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (this.qualityMenu) this.qualityMenu.classList.remove('open');
        this.setAudioMenuOpen(false);
        this.subtitlesMenu.classList.toggle('open');
      });
    }
    if (this.subtitlesMenu) {
      this.subtitlesMenu.addEventListener('click', (e) => e.stopPropagation());
    }

    if (this.subtitleUploadBtn && this.subtitleFileInput) {
      this.subtitleUploadBtn.addEventListener('click', () => {
        this.subtitleFileInput.click();
      });
      this.subtitleFileInput.addEventListener('change', (e) => {
        const file = e.target.files?.[0];
        if (file) {
          this.handleManualSubtitleFile(file);
        }
        this.subtitleFileInput.value = '';
      });
    }

    if (this.subOffsetMinusBtn) {
      this.subOffsetMinusBtn.addEventListener('click', () => this.adjustSubtitleOffset(-0.5));
    }
    if (this.subOffsetResetBtn) {
      this.subOffsetResetBtn.addEventListener('click', () => this.adjustSubtitleOffset(0, true));
    }
    if (this.subOffsetPlusBtn) {
      this.subOffsetPlusBtn.addEventListener('click', () => this.adjustSubtitleOffset(0.5));
    }
    if (this.subModeOverlayBtn) {
      this.subModeOverlayBtn.addEventListener('click', () => this.setNativeSubtitleMode(false));
    }
    if (this.subModeNativeBtn) {
      this.subModeNativeBtn.addEventListener('click', () => this.setNativeSubtitleMode(true));
    }

    // Quality Menu
    this.qualityBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.subtitlesMenu) this.subtitlesMenu.classList.remove('open');
      this.setAudioMenuOpen(false);
      this.qualityMenu.classList.toggle('open');
    });
    if (this.qualityMenu) {
      this.qualityMenu.addEventListener('click', (e) => e.stopPropagation());
    }

    document.addEventListener('click', () => {
      if (this.qualityMenu) this.qualityMenu.classList.remove('open');
      if (this.subtitlesMenu) this.subtitlesMenu.classList.remove('open');
      this.setAudioMenuOpen(false);
    });

    document.addEventListener('focusin', (e) => {
      if (
        this.audioMenu &&
        this.audioMenu.classList.contains('open') &&
        this.audioWrapper &&
        typeof this.audioWrapper.contains === 'function' &&
        e.target &&
        !this.audioWrapper.contains(e.target)
      ) {
        this.setAudioMenuOpen(false);
      }
    });

    // Fullscreen
    this.fullscreenBtn.addEventListener('click', () => this.toggleFullscreen());
    this.backBtn.addEventListener('click', () => this.close());

    if (this.liveRetryProxyBtn) {
      this.liveRetryProxyBtn.addEventListener('click', () => {
        if (!this.currentMedia || !this.isLive) return;
        this.hideLiveError();
        this.liveMediaErrorCount = 0;
        this.liveTriedTranscode = false;
        const url = this.liveUrlCandidates[this.liveUrlIndex] || this.currentMedia.streamUrl;
        if (url) {
          this.showLoader(`Connecting via Kodimi Proxy...`);
          this.startHlsStream(api.getLiveProxyUrl(url, this.currentMedia.id), url);
        }
      });
    }
    if (this.liveTryTranscodeBtn) {
      this.liveTryTranscodeBtn.addEventListener('click', () => {
        if (!this.currentMedia || !this.isLive) return;
        this.hideLiveError();
        this.liveTriedTranscode = true;
        this.setFixedLiveQuality('720p');
      });
    }
    if (this.liveErrorCloseBtn) {
      this.liveErrorCloseBtn.addEventListener('click', () => this.close());
    }

    // Activity auto-hide
    this.container.addEventListener('mousemove', () => this.onUserActivity());

    // Keyboard Shortcuts
    document.addEventListener('keydown', (e) => this.onKeyDown(e));
  }

  open(media, initialTime = 0, options = {}) {
    const preserveSession = Boolean(options.preserveSessionSettings);
    this.cancelPendingTimers();
    this.stopPlaybackSyncLoop();
    this.hideUpNextCard();
    this.hideLiveError();
    if (this.subtitleUploadBtn) {
      this.subtitleUploadBtn.style.display = profileState.isOwner() ? 'flex' : 'none';
    }
    this.isLive = false;
    this.liveTranscodeQuality = null;
    this.currentMedia = media;
    this.streamSessionId = `sid_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    this.setAudioMenuOpen(false);
    if (!preserveSession) {
      this.preferredAudioPref = null;
    }

    // Preserve user-selected VOD quality across autoplay episode transitions when compatible
    const preferDirectOnTv = this.isSmartTv && canDirectPlayNativeMp4(media);
    if (preserveSession && this.userSelectedQuality) {
      if (this.userSelectedQuality === 'direct' && !canDirectPlayNativeMp4(media)) {
        this.selectedQuality = 'original';
      } else {
        this.selectedQuality = this.userSelectedQuality;
      }
    } else {
      this.userSelectedQuality = null;
      this.selectedQuality = preferDirectOnTv ? 'direct' : 'original';
    }

    const cachedAudioTracks =
      Array.isArray(media?.audio_tracks) && media.audio_tracks.length > 0 ? media.audio_tracks : [];
    if (cachedAudioTracks.length > 0) {
      this.availableAudioTracks = cachedAudioTracks;
      this.selectedAudioTrack = selectClientAudioTrackIndex(
        cachedAudioTracks,
        this.getEffectiveAudioPreference(media, preserveSession)
      );
      if (this.selectedQuality === 'direct' && cachedAudioTracks.length > 1 && this.selectedAudioTrack > 0) {
        this.selectedQuality = 'original';
      }
    } else {
      this.availableAudioTracks = [];
      this.selectedAudioTrack = null;
    }
    this.updateAudioControlsVisibility();

    const startSec = Math.max(0, Number(initialTime) || 0);

    this.updateQualityBadgeLabel();
    this.renderVodQualityMenu();
    this.titleDisplay.textContent = media.title;
    this.totalDuration = (media && media.duration > 0) ? media.duration : 0;
    this.seekTimeOffset = this.selectedQuality === 'direct' ? 0 : startSec;
    this.lastKnownEffectiveTime = startSec;
    this.hasEstablishedPlayback = false;
    this.recoveryAttempts = 0;
    this.isPendingSeek = false;
    this.pendingSeekTarget = startSec;
    this.hasRetriedCurrentLoad = false;
    this.subtitlesEnabled = false;
    this.activeSubtitleId = 'off';
    this.subtitleOffsetSec = 0;
    this._lastSubtitleHtml = null;
    this._lastTimeText = '';

    this.nextEpisode = null;
    this.upNextDismissedForId = null;
    this.updateSeriesControlsVisibility();
    this.loadSeriesQueueForMedia(media);

    this.playbackClock.reset({
      seekOffsetSec: this.seekTimeOffset,
      isDirectMode: this.selectedQuality === 'direct',
      initialRawSec: this.selectedQuality === 'direct' ? startSec : 0,
      durationSec: this.totalDuration,
    });

    this.updateSubtitleOffsetLabel();
    this.updateSubtitleModeButtons();
    this.updateSubtitlesIcon(false);

    // If total duration is unknown, probe it asynchronously
    if (this.totalDuration <= 0 && media && media.id) {
      api.getMediaDuration(media.id).then((res) => {
        if (res && res.duration > 0 && this.currentMedia && this.currentMedia.id === media.id) {
          this.totalDuration = res.duration;
          this.currentMedia.duration = res.duration;
          this.playbackClock.setDuration(res.duration);
          this.onTimeUpdate(true);
        }
      }).catch(() => {});
    }

    // Remove existing subtitle tracks
    this.clearSubtitleTracks();

    // Fetch audio tracks if not already persisted on the media record
    if (this.availableAudioTracks.length === 0 && media?.id) {
      this.loadAudioTracks(media.id, { preserveSession });
    }

    // Fetch and populate available subtitle tracks (auto-selecting preferred language on episode transitions)
    this.loadSubtitleTracks(media.id, { autoSelectPreferred: preserveSession });

    this.container.classList.remove('player-hidden');
    if (typeof document !== 'undefined' && document.body) {
      document.body.style.overflow = 'hidden';
    }

    // Start VOD stream
    const url = this.buildVodStreamUrl(this.selectedQuality, startSec);
    this.loadVideoSource(url, startSec);

    this.onUserActivity();

    // Start periodic progress sync (every 15s to minimize background HTTP & DB load)
    if (this.progressInterval) {
      clearInterval(this.progressInterval);
    }
    this.progressInterval = setInterval(() => {
      if (this.currentMedia && !this.isLive && !this.video.paused) {
        this.persistPlaybackProgress();
      }
    }, 15000);
  }

  openLive(channel) {
    this.cancelPendingTimers();
    this.stopPlaybackSyncLoop();
    this.hideUpNextCard();
    this.hideLiveError();
    this.isLive = true;
    this.liveTranscodeQuality = null;
    this.availableAudioTracks = [];
    this.selectedAudioTrack = null;
    this.setAudioMenuOpen(false);
    this.updateAudioControlsVisibility();
    this.liveUrlCandidates = Array.from(
      new Set([channel.streamUrl, ...(Array.isArray(channel.fallbackUrls) ? channel.fallbackUrls : [])].filter(Boolean))
    );
    this.liveUrlIndex = 0;
    this.liveMediaErrorCount = 0;
    this.liveTriedTranscode = false;
    this.nextEpisode = null;
    this.upNextDismissedForId = null;
    this.currentMedia = {
      ...channel,
      is_live: true,
      title: channel.name,
    };
    this.updateSeriesControlsVisibility();
    this.selectedQuality = 'live';
    this.qualityLabel.textContent = channel.resolution || 'LIVE';
    this.renderLiveQualityMenu();
    this.titleDisplay.innerHTML = `
      <span class="live-badge" style="margin-right: 8px;">🔴 LIVE</span>
      <span>${escapePlayerHtml(channel.name)}</span>
      ${channel.currentProgram ? `<span style="font-size: 13px; opacity: 0.8; font-weight: 400; margin-left: 8px;">• ${escapePlayerHtml(channel.currentProgram.title)}</span>` : ''}
    `;
    this.totalDuration = 0;
    this.seekTimeOffset = 0;
    this.lastKnownEffectiveTime = 0;
    this.hasEstablishedPlayback = false;
    this.recoveryAttempts = 0;
    this.isPendingSeek = false;
    this.subtitlesEnabled = false;
    this.activeSubtitleId = 'off';
    this._lastSubtitleHtml = null;
    this._lastTimeText = '';
    this.playbackClock.reset({
      seekOffsetSec: 0,
      isDirectMode: false,
      initialRawSec: 0,
      durationSec: 0,
    });
    this.updateSubtitlesIcon(false);
    this.clearSubtitleTracks();

    if (this.timeDisplay) {
      this.timeDisplay.innerHTML = `<span style="color: #ff3b30; font-weight: 800;">🔴 LIVE BROADCAST</span>`;
    }
    if (this.progressFill) {
      this.progressFill.style.width = '100%';
    }

    this.container.classList.remove('player-hidden');
    if (typeof document !== 'undefined' && document.body) {
      document.body.style.overflow = 'hidden';
    }

    this.loadLiveSource(channel.streamUrl);
    this.onUserActivity();
  }

  startPlaybackSyncLoop() {
    this.stopPlaybackSyncLoop();

    // Driver 1: 250ms heartbeat timer (continues when rAF/timeupdate stalls on Smart TV overlays)
    this.syncHeartbeatTimer = setInterval(() => {
      if (!this.currentMedia || this.isLive || this.video.paused) return;
      this.onTimeUpdate();
    }, 250);

    // Driver 2: requestVideoFrameCallback tied directly to decoded video frames where supported
    if (this.video && typeof this.video.requestVideoFrameCallback === 'function') {
      let lastRvfcMs = 0;
      const onVideoFrame = (now) => {
        this.rvfcHandle = null;
        if (!this.currentMedia || this.isLive || this.video.paused) return;
        if (now - lastRvfcMs >= 110) {
          lastRvfcMs = now;
          this.onTimeUpdate();
        }
        if (!this.video.paused && typeof this.video.requestVideoFrameCallback === 'function') {
          this.rvfcHandle = this.video.requestVideoFrameCallback(onVideoFrame);
        }
      };
      this.rvfcHandle = this.video.requestVideoFrameCallback(onVideoFrame);
    }
  }

  stopPlaybackSyncLoop() {
    if (this.syncHeartbeatTimer) {
      clearInterval(this.syncHeartbeatTimer);
      this.syncHeartbeatTimer = null;
    }
    if (this.rvfcHandle !== null && this.video && typeof this.video.cancelVideoFrameCallback === 'function') {
      try {
        this.video.cancelVideoFrameCallback(this.rvfcHandle);
      } catch (_) {}
      this.rvfcHandle = null;
    } else {
      this.rvfcHandle = null;
    }
  }

  async requestWakeLock() {
    try {
      if (this.wakeLockSentinel) return;
      if (typeof navigator !== 'undefined' && navigator.wakeLock && typeof navigator.wakeLock.request === 'function') {
        this.wakeLockSentinel = await navigator.wakeLock.request('screen');
        this.wakeLockSentinel.addEventListener('release', () => {
          this.wakeLockSentinel = null;
        });
      }
    } catch (_) {
      // Screen Wake Lock may be unsupported or disallowed over plain HTTP LAN
    }
  }

  async releaseWakeLock() {
    if (!this.wakeLockSentinel) return;
    try {
      await this.wakeLockSentinel.release();
    } catch (_) {}
    this.wakeLockSentinel = null;
  }

  cancelPendingTimers() {
    if (this.seekDebounceTimer) {
      clearTimeout(this.seekDebounceTimer);
      this.seekDebounceTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.recoveryResetTimer) {
      clearTimeout(this.recoveryResetTimer);
      this.recoveryResetTimer = null;
    }
    this.clearStallWatchdog();
    this.stopUpNextCountdown();
  }

  armStallWatchdog(reason = 'stalled') {
    if (this.isLive || !this.currentMedia || this.isPendingSeek || !this.hasEstablishedPlayback) return;
    if (this.stallWatchdogTimer) return;
    const anchorAtArm = this.getSafeResumeTime();
    this.stallWatchdogTimer = setTimeout(() => {
      this.stallWatchdogTimer = null;
      if (this.isLive || !this.currentMedia || this.isPendingSeek || this.video.paused || this.video.ended) {
        return;
      }
      const nowPos = this.getSafeResumeTime();
      if (Math.abs(nowPos - anchorAtArm) < 0.25 && this.video.readyState < 3) {
        this.reconnectVodStream(`stall-watchdog-${reason}`);
      }
    }, 18000);
  }

  clearStallWatchdog() {
    if (this.stallWatchdogTimer) {
      clearTimeout(this.stallWatchdogTimer);
      this.stallWatchdogTimer = null;
    }
  }

  reconnectVodStream(reason = 'stream-interrupted') {
    if (this.isLive || !this.currentMedia || this.isPendingSeek) return false;
    if (this.retryTimer) return true; // Reconnect already scheduled

    if (this.recoveryAttempts >= this.maxRecoveryAttempts) {
      this.showLoader('Stream interrupted — press Play to resume');
      return false;
    }

    const resumeTime = this.getSafeResumeTime();
    this.recoveryAttempts += 1;
    const delayMs = this.recoveryAttempts === 1 ? 800 : Math.min(5000, 1200 * this.recoveryAttempts);

    console.warn(
      `[Player] Stream handoff/recovery #${this.recoveryAttempts} (${reason}) at ${resumeTime.toFixed(2)}s (quality=${this.selectedQuality}, codec=${this.getEffectiveCodec()})`
    );

    // Lock offset and monotonic timestamp immediately so UI & subtitles never snap backward
    this.hasEstablishedPlayback = false;
    this.lastKnownEffectiveTime = resumeTime;
    this.seekTimeOffset = this.selectedQuality === 'direct' ? 0 : resumeTime;
    this.showLoader('Reconnecting stream...');

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.currentMedia || this.isLive || this.isPendingSeek) return;
      this.streamSessionId = `sid_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const retryUrl = this.buildVodStreamUrl(this.selectedQuality, resumeTime);
      this.loadVideoSource(retryUrl, resumeTime);
    }, delayMs);

    return true;
  }

  persistPlaybackProgress(options = {}) {
    if (!this.currentMedia || this.isLive) return Promise.resolve();
    const mediaId = this.currentMedia.id;
    const cur = this.getEffectiveCurrentTime();
    const dur = this.getEffectiveDuration();
    if (!mediaId || dur <= 0) return Promise.resolve();

    const completed = isVodPlaybackCompleted(cur, dur, options.completed) ? 1 : 0;
    const savedTime = options.completed && dur > 0 ? Math.max(cur, dur) : cur;
    return api
      .saveProgress(mediaId, savedTime, dur, completed, { keepalive: Boolean(options.keepalive) })
      .catch(() => {});
  }

  abortVideoStream() {
    try {
      this.video.pause();
      this.video.removeAttribute('src');
      this.video.load();
    } catch (_) {}
  }

  destroyHls() {
    if (this.hls) {
      try {
        this.hls.destroy();
      } catch (err) {
        console.warn('[Player] Error destroying Hls instance:', err);
      }
      this.hls = null;
    }
  }

  showLiveError(message = 'Live stream is currently unreachable') {
    this.hideLoader();
    if (this.liveErrorCard) {
      if (this.liveErrorText) this.liveErrorText.textContent = message;
      this.liveErrorCard.style.display = 'flex';
    } else {
      this.showLoader(message);
    }
  }

  hideLiveError() {
    if (this.liveErrorCard) {
      this.liveErrorCard.style.display = 'none';
    }
  }

  tryNextLiveFallbackOrFail(reason = 'stream-unreachable') {
    if (!this.isLive || !this.currentMedia) return false;
    if (this.liveUrlIndex + 1 < this.liveUrlCandidates.length) {
      this.liveUrlIndex += 1;
      const nextUrl = this.liveUrlCandidates[this.liveUrlIndex];
      console.log(`[Live TV] Switching to fallback stream #${this.liveUrlIndex + 1}: ${nextUrl}`);
      this.liveMediaErrorCount = 0;
      this.loadLiveSource(nextUrl);
      return true;
    }

    if (this.currentMedia.id) {
      api.reportLiveChannelOffline(this.currentMedia.id, reason).catch(() => {});
    }
    this.destroyHls();
    this.showLiveError(`${this.currentMedia.name || 'Live channel'} is currently unavailable (${reason}).`);
    return false;
  }

  loadLiveSource(streamUrl) {
    this.destroyHls();
    this.hideLiveError();
    this.video.pause();
    this.video.volume = this.currentVolume;
    this.video.muted = this.isMuted;

    this.showLoader(`Connecting to ${this.currentMedia?.name || 'Live Channel'}...`);

    const isMixedContent = window.location.protocol === 'https:' && streamUrl.startsWith('http:');
    const mustUseProxy =
      Boolean(this.currentMedia?.requiresProxy) ||
      isMixedContent ||
      streamUrl.startsWith('http://');

    const initialUrl = mustUseProxy
      ? api.getLiveProxyUrl(streamUrl, this.currentMedia?.id || '')
      : streamUrl;

    this.startHlsStream(initialUrl, streamUrl);
  }

  startHlsStream(playUrl, originalStreamUrl) {
    this.destroyHls();

    const channelId = this.currentMedia?.id || '';

    if (window.Hls && window.Hls.isSupported()) {
      const hls = new window.Hls({
        enableWorker: true,
        lowLatencyMode: true,
        backBufferLength: 30,
        maxBufferLength: 30,
        maxMaxBufferLength: 60,
        manifestLoadingTimeOut: 15000,
        manifestLoadingMaxRetry: 2,
        levelLoadingTimeOut: 15000,
        fragLoadingTimeOut: 15000,
      });
      this.hls = hls;

      hls.loadSource(playUrl);
      hls.attachMedia(this.video);

      hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        console.log('[Live TV] HLS manifest parsed successfully with', this.hls?.levels?.length, 'levels');
        this.liveMediaErrorCount = 0;
        this.renderLiveQualityMenu();
        this.syncLiveAudioTracks();
        this.hideLoader();
        this.hideLiveError();
        this.video.play().catch((err) => {
          console.warn('[Live TV] Autoplay prevented:', err.message);
        });
      });

      if (window.Hls.Events.AUDIO_TRACKS_UPDATED) {
        hls.on(window.Hls.Events.AUDIO_TRACKS_UPDATED, () => {
          this.syncLiveAudioTracks();
        });
      }
      if (window.Hls.Events.AUDIO_TRACK_SWITCHED) {
        hls.on(window.Hls.Events.AUDIO_TRACK_SWITCHED, () => {
          this.syncLiveAudioTracks();
        });
      }

      hls.on(window.Hls.Events.LEVEL_SWITCHED, (event, data) => {
        if (this.hls && this.hls.currentLevel === -1 && this.hls.levels && this.hls.levels[data.level]) {
          const activeLevel = this.hls.levels[data.level];
          if (activeLevel && activeLevel.height) {
            this.qualityLabel.textContent = `AUTO (${activeLevel.height}P)`;
          }
        }
      });

      hls.on(window.Hls.Events.ERROR, (event, data) => {
        console.warn('[HLS.js Event Error]:', data.type, data.details, 'Fatal:', data.fatal);
        if (data.fatal) {
          switch (data.type) {
            case window.Hls.ErrorTypes.NETWORK_ERROR:
              if (playUrl === originalStreamUrl) {
                console.log('[Live TV] Direct stream network/CORS error, switching to Kodimi proxy...');
                this.showLoader('Routing through Kodimi Proxy...');
                this.startHlsStream(api.getLiveProxyUrl(originalStreamUrl, channelId), originalStreamUrl);
                return;
              }
              console.warn('[Live TV] Fatal network error on stream proxy, checking fallbacks...');
              this.tryNextLiveFallbackOrFail(data.details || 'network-error');
              break;
            case window.Hls.ErrorTypes.MEDIA_ERROR:
              this.liveMediaErrorCount += 1;
              if (this.liveMediaErrorCount <= 2) {
                console.log(`[Live TV] Fatal media error (#${this.liveMediaErrorCount}), recovering...`);
                hls.recoverMediaError();
              } else if (!this.liveTriedTranscode) {
                console.warn('[Live TV] Persistent media/codec error — switching to Live H.264/AAC Transcode fallback...');
                this.liveTriedTranscode = true;
                this.setFixedLiveQuality('720p');
              } else {
                this.tryNextLiveFallbackOrFail(data.details || 'codec-error');
              }
              break;
            default:
              console.error('[Live TV] Fatal unrecoverable HLS error:', data.details);
              this.tryNextLiveFallbackOrFail(data.details || 'playback-error');
              break;
          }
        }
      });
    } else if (this.video.canPlayType('application/vnd.apple.mpegurl')) {
      this.video.src = playUrl;
      const playPromise = this.video.play();
      if (playPromise !== undefined) {
        playPromise.catch(() => {
          if (playUrl === originalStreamUrl) {
            console.warn('[Live TV] Native HLS failed, trying proxy...');
            this.video.src = api.getLiveProxyUrl(originalStreamUrl, channelId);
            this.video.play().catch(() => {
              this.tryNextLiveFallbackOrFail('native-hls-error');
            });
          } else {
            this.tryNextLiveFallbackOrFail('native-hls-proxy-error');
          }
        });
      }
    } else {
      this.showLiveError('HLS playback is not supported on this browser.');
    }
  }

  loadVideoSource(url, startTime = 0) {
    this.destroyHls();
    this.stopPlaybackSyncLoop();
    this.clearStallWatchdog();
    if (this.recoveryResetTimer) {
      clearTimeout(this.recoveryResetTimer);
      this.recoveryResetTimer = null;
    }

    const normalizedStart = Math.max(0, Number(startTime) || 0);
    // CRITICAL INVARIANT: Always synchronize seekTimeOffset with startTime inside loadVideoSource
    // so error recovery, Cloud Run timeout handoffs, codec switches, and seeks stay 100% locked.
    this.seekTimeOffset = this.selectedQuality === 'direct' ? 0 : normalizedStart;
    this.lastKnownEffectiveTime = normalizedStart;
    this.hasEstablishedPlayback = false;

    this.abortVideoStream();

    this.playbackClock.reset({
      seekOffsetSec: this.seekTimeOffset,
      isDirectMode: this.selectedQuality === 'direct',
      initialRawSec: this.selectedQuality === 'direct' ? normalizedStart : 0,
      durationSec: this.totalDuration,
    });

    this.video.src = url;

    // Preserve audio settings
    this.video.volume = this.currentVolume;
    this.video.muted = this.isMuted;

    if (this.selectedQuality === 'direct' && normalizedStart > 0) {
      try {
        this.video.currentTime = normalizedStart;
      } catch (_) {}
    }

    // Re-attach shifted <track> so cuechange wakeups / TV Native Captions match the new seek offset
    this.syncNativeTextTrack();

    this.video.play().catch(() => {});
  }

  close() {
    this.cancelPendingTimers();
    this.stopPlaybackSyncLoop();
    this.releaseWakeLock();
    this.destroyHls();
    this.hideUpNextCard();
    this.hideLiveError();

    const savePromise = (!this.isLive && this.currentMedia)
      ? this.persistPlaybackProgress({ keepalive: true })
      : Promise.resolve();

    this.isLive = false;
    this.liveTranscodeQuality = null;
    this.isPendingSeek = false;
    this.hasEstablishedPlayback = false;
    this.recoveryAttempts = 0;
    this.userSelectedQuality = null;
    this.availableAudioTracks = [];
    this.selectedAudioTrack = null;
    this.preferredAudioPref = null;
    this.setAudioMenuOpen(false);
    this.updateAudioControlsVisibility();
    this.nextEpisode = null;
    this.upNextDismissedForId = null;
    this.streamSessionId = null;

    if (this.progressInterval) {
      clearInterval(this.progressInterval);
      this.progressInterval = null;
    }

    this.abortVideoStream();
    this.clearSubtitleTracks();
    this.container.classList.add('player-hidden');
    if (typeof document !== 'undefined' && document.body) {
      document.body.style.overflow = '';
    }
    this.currentMedia = null;
    this.updateSeriesControlsVisibility();

    if (typeof document !== 'undefined' && document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }

    // Dispatch after progress save settles (or max 250ms timeout) so Continue Watching reflects latest state
    let dispatched = false;
    const notifyClosed = () => {
      if (dispatched) return;
      dispatched = true;
      if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
        window.dispatchEvent(new CustomEvent('kodimi_player_closed'));
      }
    };
    const fallbackTimer = setTimeout(notifyClosed, 250);
    savePromise.finally(() => {
      clearTimeout(fallbackTimer);
      notifyClosed();
    });
  }

  togglePlay() {
    if (!this.isLive && this.currentMedia && this.recoveryAttempts >= this.maxRecoveryAttempts) {
      this.recoveryAttempts = 0;
      this.reconnectVodStream('manual-play-retry');
      return;
    }
    if (this.video.paused) {
      const p = this.video.play();
      if (p !== undefined) {
        p.catch(() => {});
      }
    } else {
      this.video.pause();
    }
  }

  updatePlayIcon(isPlaying) {
    this.playIcon.textContent = isPlaying ? 'pause' : 'play_arrow';
  }

  getSafeResumeTime() {
    if (this.isPendingSeek) return Math.max(0, this.pendingSeekTarget || 0);
    const cur = this.getEffectiveCurrentTime();
    return Math.max(cur, this.lastKnownEffectiveTime || 0, this.seekTimeOffset || 0);
  }

  getEffectiveCurrentTime() {
    if (this.isPendingSeek) {
      return this.pendingSeekTarget;
    }
    const rawSec = this.video ? this.video.currentTime : 0;
    const computed = this.playbackClock.getEffectiveTime(rawSec);
    // Protect against unsolicited browser raw currentTime drops to 0 before error/reconnect fires
    if (
      this.hasEstablishedPlayback &&
      this.lastKnownEffectiveTime > 0 &&
      computed + 2.5 < this.lastKnownEffectiveTime
    ) {
      return this.lastKnownEffectiveTime;
    }
    if (Number.isFinite(computed) && computed >= 0) {
      if (computed > this.lastKnownEffectiveTime || !this.hasEstablishedPlayback) {
        this.lastKnownEffectiveTime = computed;
      }
    }
    return computed;
  }

  getEffectiveDuration() {
    if (this.totalDuration > 0) {
      return this.totalDuration;
    }
    const rawDur = this.video.duration;
    if (this.selectedQuality === 'direct' && Number.isFinite(rawDur) && rawDur > 0) {
      this.totalDuration = rawDur;
      this.playbackClock.setDuration(rawDur);
      return rawDur;
    }
    return this.totalDuration || 1;
  }

  skip(seconds) {
    if (this.isLive || !this.currentMedia) return;
    const cur = this.getEffectiveCurrentTime();
    const dur = this.getEffectiveDuration();
    const target = Math.max(0, Math.min(dur, cur + seconds));
    this.seekToTime(target);
    this.onUserActivity();
  }

  seek(e) {
    if (this.isLive || !this.currentMedia) return;
    const rect = this.progressContainer.getBoundingClientRect();
    const pos = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const dur = this.getEffectiveDuration();
    const targetTime = pos * dur;
    this.seekToTime(targetTime);
  }

  seekToTime(targetTime) {
    if (!this.currentMedia) return;
    const clampedTarget = Math.max(0, Number(targetTime) || 0);
    this.stopUpNextCountdown();

    if (this.selectedQuality === 'direct') {
      this.hasEstablishedPlayback = false;
      this.lastKnownEffectiveTime = clampedTarget;
      this.playbackClock.reset({
        seekOffsetSec: 0,
        isDirectMode: true,
        initialRawSec: clampedTarget,
        durationSec: this.totalDuration,
      });
      if (!this.video.paused) {
        this.playbackClock.onPlaying(clampedTarget, this.video.playbackRate || 1);
      }
      this.video.currentTime = clampedTarget;
      this.onTimeUpdate(true);
      return;
    }

    // Immediate UI feedback (0ms) while coalescing rapid seeks into a single FFmpeg request (280ms debounce)
    this.isPendingSeek = true;
    this.pendingSeekTarget = clampedTarget;
    this.seekTimeOffset = clampedTarget;
    this.lastKnownEffectiveTime = clampedTarget;
    this.hasEstablishedPlayback = false;
    this.recoveryAttempts = 0;
    this.hasRetriedCurrentLoad = false;
    this.showLoader(`Seeking to ${this.formatTime(clampedTarget)}...`);
    this.onTimeUpdate(true);

    if (this.seekDebounceTimer) {
      clearTimeout(this.seekDebounceTimer);
    }

    this.seekDebounceTimer = setTimeout(() => {
      this.seekDebounceTimer = null;
      if (!this.currentMedia || this.isLive) return;
      const finalTarget = this.pendingSeekTarget;
      this.seekTimeOffset = finalTarget;
      const newUrl = this.buildVodStreamUrl(this.selectedQuality, finalTarget);
      this.loadVideoSource(newUrl, finalTarget);
    }, 280);
  }

  updateQualityBadgeLabel() {
    const codecBadge = this.getEffectiveCodec().toUpperCase();
    const labelMap = {
      'original': 'ORIGINAL (AAC)',
      'direct': 'ORIGINAL (DIRECT)',
      '1080p-low': `1080P LOW (${codecBadge})`,
      '720p': `720P (${codecBadge})`,
      '480p': `480P (${codecBadge})`,
      '360p': `360P (${codecBadge})`,
      '240p': `240P (${codecBadge})`,
      '144p': `144P (${codecBadge})`,
    };
    this.qualityLabel.textContent = labelMap[this.selectedQuality] || this.selectedQuality.toUpperCase();
  }

  changeQuality(quality) {
    if (this.isLive || !this.currentMedia || quality === this.selectedQuality) return;

    this.cancelPendingTimers();
    const currentTime = this.getEffectiveCurrentTime();
    this.selectedQuality = quality;
    this.userSelectedQuality = quality;
    this.isPendingSeek = false;
    this.recoveryAttempts = 0;
    this.hasRetriedCurrentLoad = false;

    this.updateQualityBadgeLabel();
    this.qualityMenu.classList.remove('open');
    this.renderVodQualityMenu();

    if (quality === 'direct') {
      this.seekTimeOffset = 0;
      const newUrl = this.buildVodStreamUrl('direct', currentTime);
      this.loadVideoSource(newUrl, currentTime);
    } else {
      this.seekTimeOffset = currentTime;
      const newUrl = this.buildVodStreamUrl(quality, currentTime);
      this.loadVideoSource(newUrl, currentTime);
    }
  }

  renderVodQualityMenu() {
    if (!this.qualityMenu) return;

    const activeCodec = this.getEffectiveCodec().toUpperCase();
    const autoCodec = this.getAutoDetectedCodec().toUpperCase();

    const vodOptions = [
      { id: 'original', label: 'Original (Universal AAC)', note: 'Native video • Synced stereo AAC' },
      { id: '1080p-low', label: '1080p HD (Low Data)', note: `${activeCodec} ~200MB/ep • Smart Copy if optimized` },
      { id: '720p', label: '720p HD (Low Data)', note: `${activeCodec} ~115MB/ep • Capped below source` },
      { id: '480p', label: '480p SD', note: `${activeCodec} ~68MB/ep` },
      { id: '360p', label: '360p (Mobile)', note: `${activeCodec} ~44MB/ep` },
      { id: '240p', label: '240p (Low Bandwidth)', note: `${activeCodec} ~28MB/ep` },
      { id: '144p', label: '144p (Data Saver)', note: `${activeCodec} ~18MB/ep` },
      { id: 'direct', label: 'Original (Direct Raw)', note: 'HTTP 206 byte-range passthrough' },
    ];

    let html = `
      <div style="padding: 6px 16px; font-size: 11px; font-weight: 700; color: var(--md-sys-color-outline); text-transform: uppercase;">
        Adaptive Resolutions
      </div>
    `;

    vodOptions.forEach((opt) => {
      const isSelected = this.selectedQuality === opt.id;
      html += `
        <button class="quality-option ${isSelected ? 'active' : ''}" data-quality="${opt.id}">
          <div style="display: flex; flex-direction: column; align-items: flex-start; text-align: left;">
            <span>${opt.label}</span>
            <span style="font-size: 10px; opacity: 0.65; font-weight: 400; margin-top: 1px;">${opt.note}</span>
          </div>
          ${isSelected ? '<span class="material-symbols-outlined" style="font-size: 16px;">check</span>' : ''}
        </button>
      `;
    });

    html += `
      <div class="codec-menu-footer">
        <div class="subtitle-offset-row">
          <span class="subtitle-offset-label">Codec</span>
          <div class="codec-pill-row">
            <button type="button" class="codec-pill-btn ${this.codecPreference === 'auto' ? 'active' : ''}" data-codec-pref="auto" title="Auto-detected: ${autoCodec}">
              Auto
            </button>
            <button type="button" class="codec-pill-btn ${this.codecPreference === 'av1' ? 'active' : ''}" data-codec-pref="av1" ${!this.supportedCodecs.av1 ? 'disabled title="AV1 not supported by this browser"' : 'title="AV1 (Lowest bandwidth)"'}>
              AV1
            </button>
            <button type="button" class="codec-pill-btn ${this.codecPreference === 'hevc' ? 'active' : ''}" data-codec-pref="hevc" ${!this.supportedCodecs.hevc ? 'disabled title="HEVC not supported by this browser"' : 'title="HEVC / x265"'}>
              HEVC
            </button>
            <button type="button" class="codec-pill-btn ${this.codecPreference === 'h264' ? 'active' : ''}" data-codec-pref="h264" title="H.264 (Maximum device compatibility)">
              H.264
            </button>
          </div>
        </div>
      </div>
    `;

    this.qualityMenu.innerHTML = html;

    this.qualityMenu.querySelectorAll('.quality-option').forEach((opt) => {
      opt.addEventListener('click', (e) => {
        const quality = e.currentTarget.dataset.quality;
        this.changeQuality(quality);
      });
    });

    this.qualityMenu.querySelectorAll('.codec-pill-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (btn.disabled) return;
        const pref = e.currentTarget.dataset.codecPref;
        this.setCodecPreference(pref);
      });
    });
  }

  renderLiveQualityMenu() {
    if (!this.qualityMenu) return;

    const headerHtml = `
      <div style="padding: 6px 16px; font-size: 11px; font-weight: 700; color: var(--md-sys-color-outline); text-transform: uppercase;">
        Live Stream Resolution
      </div>
    `;

    if (this.hls && this.hls.levels && this.hls.levels.length > 1) {
      const currentLvl = this.hls.currentLevel;

      let optionsHtml = `
        ${headerHtml}
        <button class="quality-option ${currentLvl === -1 ? 'active' : ''}" data-live-level="-1">
          <span>Auto (Adaptive Bitrate)</span>
          ${currentLvl === -1 ? '<span class="material-symbols-outlined" style="font-size: 16px;">check</span>' : ''}
        </button>
      `;

      const indexedLevels = this.hls.levels
        .map((lvl, idx) => ({ ...lvl, index: idx }))
        .sort((a, b) => (b.height || 0) - (a.height || 0));

      indexedLevels.forEach((lvl) => {
        const isSelected = currentLvl === lvl.index;
        const label = lvl.height ? `${lvl.height}p` : `Level ${lvl.index + 1}`;
        const bitrateKbps = lvl.bitrate ? ` (${Math.round(lvl.bitrate / 1000)} kbps)` : '';
        optionsHtml += `
          <button class="quality-option ${isSelected ? 'active' : ''}" data-live-level="${lvl.index}">
            <span>${label}${bitrateKbps}</span>
            ${isSelected ? '<span class="material-symbols-outlined" style="font-size: 16px;">check</span>' : ''}
          </button>
        `;
      });

      this.qualityMenu.innerHTML = optionsHtml;

      this.qualityMenu.querySelectorAll('.quality-option').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          const levelIdx = parseInt(e.currentTarget.dataset.liveLevel, 10);
          this.setLiveQualityLevel(levelIdx);
          this.qualityMenu.classList.remove('open');
        });
      });
      return;
    }

    const activeQuality = this.liveTranscodeQuality || 'source';
    const sourceRes = this.currentMedia?.resolution || '1080P';

    const transcodeOptions = [
      { id: 'source', label: `${sourceRes} (Source Broadcast - Free)`, note: 'Native direct live feed' },
      { id: '720p', label: '720p HD (Live Transcode)', note: 'Downscaled on-the-fly' },
      { id: '480p', label: '480p SD (Live Transcode)', note: 'Low data usage' },
      { id: '360p', label: '360p (Live Transcode)', note: 'Data saver' },
    ];

    let optionsHtml = headerHtml;
    transcodeOptions.forEach((opt) => {
      const isSelected = activeQuality === opt.id;
      optionsHtml += `
        <button class="quality-option ${isSelected ? 'active' : ''}" data-fixed-quality="${opt.id}">
          <div style="display: flex; flex-direction: column; align-items: flex-start;">
            <span>${opt.label}</span>
            <span style="font-size: 10px; opacity: 0.65; margin-top: 1px;">${opt.note}</span>
          </div>
          ${isSelected ? '<span class="material-symbols-outlined" style="font-size: 16px;">check</span>' : ''}
        </button>
      `;
    });

    this.qualityMenu.innerHTML = optionsHtml;

    this.qualityMenu.querySelectorAll('.quality-option').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        const quality = e.currentTarget.dataset.fixedQuality;
        this.setFixedLiveQuality(quality);
        this.qualityMenu.classList.remove('open');
      });
    });
  }

  setLiveQualityLevel(levelIndex) {
    if (!this.hls) return;

    this.hls.currentLevel = levelIndex;

    if (levelIndex === -1) {
      this.qualityLabel.textContent = 'AUTO';
    } else {
      const lvl = this.hls.levels[levelIndex];
      this.qualityLabel.textContent = lvl && lvl.height ? `${lvl.height}P` : `LVL ${levelIndex + 1}`;
    }

    this.renderLiveQualityMenu();
  }

  setFixedLiveQuality(quality) {
    if (!this.currentMedia) return;

    if (quality === 'source' || quality === '1080p') {
      this.liveTranscodeQuality = null;
      this.qualityLabel.textContent = this.currentMedia.resolution || '1080P';
      this.renderLiveQualityMenu();
      this.loadLiveSource(this.currentMedia.streamUrl);
      return;
    }

    this.liveTranscodeQuality = quality;
    this.qualityLabel.textContent = `${quality.toUpperCase()} (LIVE)`;
    this.renderLiveQualityMenu();

    this.destroyHls();
    this.hideLiveError();
    this.video.pause();
    this.showLoader(`Starting Live ${quality.toUpperCase()} Transcode...`);

    const activeStreamUrl = this.liveUrlCandidates[this.liveUrlIndex] || this.currentMedia.streamUrl;
    const transcodeUrl = api.getLiveTranscodeUrl(activeStreamUrl, quality, this.currentMedia.id || '');
    this.video.src = transcodeUrl;
    this.video.load();
    this.video.play().catch((err) => {
      console.warn('[Live Transcode Play Warning]:', err.message);
      this.showLiveError('Live transcode stream is currently unavailable.');
    });
  }

  showLoader(text = 'Buffering Stream...') {
    if (this.loader) {
      if (this.loaderText) this.loaderText.textContent = text;
      this.loader.style.display = 'flex';
    }
  }

  hideLoader() {
    if (this.loader) {
      this.loader.style.display = 'none';
    }
  }

  setAudioMenuOpen(isOpen, options = {}) {
    if (!this.audioMenu) return;
    const open = Boolean(isOpen);
    if (open) {
      if (this.qualityMenu) this.qualityMenu.classList.remove('open');
      if (this.subtitlesMenu) this.subtitlesMenu.classList.remove('open');
      this.audioMenu.classList.add('open');
      if (this.audioBtn && typeof this.audioBtn.setAttribute === 'function') {
        this.audioBtn.setAttribute('aria-expanded', 'true');
      }
      this.onUserActivity();
      if (options.focusMenu && this.audioOptions) {
        const activeItem =
          this.audioOptions.querySelector('.player-audio-option[aria-checked="true"]') ||
          this.audioOptions.querySelector('.player-audio-option');
        if (activeItem && typeof activeItem.focus === 'function') {
          activeItem.focus({ preventScroll: true });
        }
      }
    } else {
      const wasOpen = this.audioMenu.classList.contains('open');
      this.audioMenu.classList.remove('open');
      if (this.audioBtn && typeof this.audioBtn.setAttribute === 'function') {
        this.audioBtn.setAttribute('aria-expanded', 'false');
      }
      if (wasOpen && options.restoreFocus && this.audioBtn && typeof this.audioBtn.focus === 'function') {
        this.audioBtn.focus({ preventScroll: true });
      }
    }
  }

  announceAudioStatus(message) {
    if (!this.srAnnouncer || !message) return;
    this.srAnnouncer.textContent = '';
    setTimeout(() => {
      if (this.srAnnouncer) {
        this.srAnnouncer.textContent = message;
      }
    }, 30);
  }

  updateAudioControlsVisibility() {
    const hasMultiple = Array.isArray(this.availableAudioTracks) && this.availableAudioTracks.length > 1;
    if (this.audioWrapper) {
      this.audioWrapper.style.display = hasMultiple ? 'block' : 'none';
    }
    if (!hasMultiple) {
      this.setAudioMenuOpen(false);
      return;
    }

    const activeTrack =
      this.availableAudioTracks.find((t) => t.trackIndex === this.selectedAudioTrack) ||
      this.availableAudioTracks[0];
    if (this.audioLabel && activeTrack) {
      this.audioLabel.textContent = formatAudioTrackShortCode(activeTrack);
    }
    this.renderAudioTracksList();
  }

  renderAudioTracksList() {
    if (!this.audioOptions) return;

    const activeIdx = Number.isInteger(this.selectedAudioTrack)
      ? this.selectedAudioTrack
      : (this.availableAudioTracks[0]?.trackIndex ?? 0);

    let html = '';
    this.availableAudioTracks.forEach((t) => {
      const isSelected = t.trackIndex === activeIdx;
      const safeLabel = escapePlayerHtml(t.label || `Audio ${t.trackIndex + 1}`);
      const meta = formatAudioTrackMeta(t);
      const safeMeta = meta ? escapePlayerHtml(meta) : '';
      html += `
        <button
          type="button"
          class="quality-option player-audio-option ${isSelected ? 'active' : ''}"
          role="menuitemradio"
          aria-checked="${isSelected ? 'true' : 'false'}"
          data-audio-index="${t.trackIndex}"
        >
          <span class="player-audio-option-body">
            <span class="player-audio-option-label">${safeLabel}</span>
            ${safeMeta ? `<span class="player-audio-option-meta">${safeMeta}</span>` : ''}
          </span>
        </button>
      `;
    });

    this.audioOptions.innerHTML = html;

    this.audioOptions.querySelectorAll('.player-audio-option').forEach((opt) => {
      opt.addEventListener('click', (e) => {
        const idx = Number.parseInt(e.currentTarget.dataset.audioIndex, 10);
        if (Number.isInteger(idx) && idx >= 0) {
          this.setAudioTrack(idx, { restoreFocus: e.detail === 0 });
        }
      });
    });
  }

  async loadAudioTracks(mediaId, options = {}) {
    if (!mediaId || typeof api.getAudioTracks !== 'function') return;
    try {
      const res = await api.getAudioTracks(mediaId);
      if (!this.currentMedia || this.currentMedia.id !== mediaId || this.isLive) return;

      const tracks = Array.isArray(res?.tracks) ? res.tracks : [];
      this.availableAudioTracks = tracks;
      if (tracks.length > 0) {
        this.currentMedia.audio_tracks = tracks;
      }

      if (tracks.length === 0) {
        this.updateAudioControlsVisibility();
        return;
      }

      const pref = this.getEffectiveAudioPreference(this.currentMedia, Boolean(options.preserveSession));
      const desiredIdx = selectClientAudioTrackIndex(tracks, pref);
      const serverExpectedIdx = selectClientAudioTrackIndex(tracks, {
        language: this.getDesiredAudioLanguage(this.currentMedia, Boolean(options.preserveSession)),
        label: '',
      });

      if (this.selectedAudioTrack === null) {
        this.selectedAudioTrack = desiredIdx;
      }
      this.updateAudioControlsVisibility();

      // If Smart TV direct raw started on a multi-audio MP4 whose preferred track isn't track 0,
      // or an explicit label preference differs from the server's language-only match, switch cleanly.
      const needsDirectSwitch =
        this.selectedQuality === 'direct' && tracks.length > 1 && this.selectedAudioTrack > 0;
      const needsLabelReload =
        tracks.length > 1 && desiredIdx !== null && desiredIdx !== serverExpectedIdx && this.selectedAudioTrack === desiredIdx;

      if (needsDirectSwitch || needsLabelReload) {
        const cur = this.getEffectiveCurrentTime();
        if (needsDirectSwitch) {
          this.selectedQuality = 'original';
          this.updateQualityBadgeLabel();
          this.renderVodQualityMenu();
        }
        this.seekTimeOffset = cur;
        const newUrl = this.buildVodStreamUrl(this.selectedQuality, cur);
        this.loadVideoSource(newUrl, cur);
      }
    } catch (_) {
      // Silently ignore probe failures; stream continues safely on default audio
    }
  }

  syncLiveAudioTracks() {
    if (!this.isLive || !this.hls || !Array.isArray(this.hls.audioTracks)) {
      this.availableAudioTracks = [];
      this.updateAudioControlsVisibility();
      return;
    }

    const hlsTracks = this.hls.audioTracks;
    if (hlsTracks.length <= 1) {
      this.availableAudioTracks = [];
      this.updateAudioControlsVisibility();
      return;
    }

    this.availableAudioTracks = hlsTracks.map((t, idx) => ({
      trackIndex: idx,
      language: normalizeClientAudioLang(t.lang || 'und'),
      label: t.name || t.lang || `Audio ${idx + 1}`,
      title: t.name || '',
      codec: '',
      channels: 0,
      channelLayout: '',
      isDefault: Boolean(t.default),
    }));
    this.selectedAudioTrack =
      Number.isInteger(this.hls.audioTrack) && this.hls.audioTrack >= 0 ? this.hls.audioTrack : 0;
    this.updateAudioControlsVisibility();
  }

  setAudioTrack(trackIndex, options = {}) {
    if (!this.currentMedia) return;
    const targetIdx = Number.parseInt(trackIndex, 10);
    if (!Number.isInteger(targetIdx) || targetIdx < 0) return;

    const track = this.availableAudioTracks.find((t) => t.trackIndex === targetIdx);
    if (!track) return;

    if (this.isLive) {
      if (this.hls && Array.isArray(this.hls.audioTracks) && this.hls.audioTracks[targetIdx]) {
        this.hls.audioTrack = targetIdx;
        this.selectedAudioTrack = targetIdx;
        this.updateAudioControlsVisibility();
        this.announceAudioStatus(`Audio switched to ${track.label}`);
      }
      this.setAudioMenuOpen(false, { restoreFocus: Boolean(options.restoreFocus) });
      return;
    }

    const alreadySelected = this.selectedAudioTrack === targetIdx;
    this.setAudioMenuOpen(false, { restoreFocus: Boolean(options.restoreFocus) });
    if (alreadySelected) return;

    this.cancelPendingTimers();
    const currentTime = this.getEffectiveCurrentTime();
    this.selectedAudioTrack = targetIdx;
    this.preferredAudioPref = {
      language: normalizeClientAudioLang(track.language),
      label: String(track.label || ''),
    };
    this.saveAudioPrefForMedia(this.currentMedia, track);

    // Raw byte-range passthrough cannot remap streams server-side; switch to Universal AAC Remux
    if (this.selectedQuality === 'direct') {
      this.selectedQuality = 'original';
      if (this.userSelectedQuality === 'direct') {
        this.userSelectedQuality = 'original';
      }
      this.updateQualityBadgeLabel();
      this.renderVodQualityMenu();
    }

    this.isPendingSeek = false;
    this.recoveryAttempts = 0;
    this.hasRetriedCurrentLoad = false;
    this.updateAudioControlsVisibility();
    this.showLoader(`Switching audio to ${track.label}...`);
    this.announceAudioStatus(`Audio switched to ${track.label}`);

    this.seekTimeOffset = currentTime;
    const newUrl = this.buildVodStreamUrl(this.selectedQuality, currentTime);
    this.loadVideoSource(newUrl, currentTime);
  }

  async loadSubtitleTracks(mediaId, options = {}) {
    if (!this.subtitlesOptions) return;
    this.subtitlesOptions.innerHTML = `
      <button class="quality-option active" data-track-id="off">
        <span>Off</span>
        <span class="material-symbols-outlined" style="font-size: 16px;">check</span>
      </button>
      <div style="padding: 8px 16px; font-size: 11px; color: var(--md-sys-color-outline);">Scanning tracks...</div>
    `;

    try {
      const res = await api.getSubtitleTracks(mediaId);
      if (!this.currentMedia || this.currentMedia.id !== mediaId) return;

      this.availableSubtitles = (res.tracks || []).map((t) => ({
        ...t,
        id: t.id || (t.customId ? t.customId : `embedded_${t.trackIndex}`),
      }));
      this.renderSubtitleTracksList();

      // Carry over subtitle preference across autoplayed episodes
      if (
        options.autoSelectPreferred &&
        this.preferredSubtitlePref?.enabled &&
        this.availableSubtitles.length > 0 &&
        this.activeSubtitleId === 'off'
      ) {
        const prefLang = this.preferredSubtitlePref.language;
        const prefLabel = this.preferredSubtitlePref.label;
        const matched =
          (prefLang && prefLang !== 'und'
            ? this.availableSubtitles.find((t) => String(t.language || '').toLowerCase() === prefLang)
            : null) ||
          (prefLabel
            ? this.availableSubtitles.find((t) => String(t.label || '').toLowerCase() === prefLabel)
            : null) ||
          this.availableSubtitles.find((t) => /eng|english/i.test(`${t.language || ''} ${t.label || ''}`)) ||
          this.availableSubtitles[0];

        if (matched) {
          this.setSubtitleTrackById(matched.id, { preservePreference: true });
        }
      }
    } catch (err) {
      console.warn('Failed to load subtitle tracks:', err);
      this.availableSubtitles = [];
      this.renderSubtitleTracksList();
    }
  }

  renderSubtitleTracksList() {
    if (!this.subtitlesOptions) return;

    const isOff = this.activeSubtitleId === 'off';
    let html = `
      <button class="quality-option ${isOff ? 'active' : ''}" data-track-id="off">
        <span>Off</span>
        ${isOff ? '<span class="material-symbols-outlined" style="font-size: 16px;">check</span>' : ''}
      </button>
    `;

    if (this.availableSubtitles.length === 0) {
      html += `<div style="padding: 8px 16px; font-size: 11px; color: var(--md-sys-color-outline);">No subtitles yet — upload .SRT/.VTT below</div>`;
    } else {
      this.availableSubtitles.forEach((t) => {
        const isActive = this.activeSubtitleId === t.id;
        const safeLabel = (t.label || 'Subtitle').replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));
        if (t.isCustom && t.customId && profileState.isOwner()) {
          html += `
            <div class="subtitle-track-row">
              <button class="quality-option ${isActive ? 'active' : ''}" data-track-id="${t.id}">
                <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${safeLabel}</span>
                ${isActive ? '<span class="material-symbols-outlined" style="font-size: 16px;">check</span>' : ''}
              </button>
              <button type="button" class="subtitle-delete-btn" data-delete-sub="${t.customId}" title="Delete uploaded subtitle from GCS">
                <span class="material-symbols-outlined" style="font-size: 16px;">delete</span>
              </button>
            </div>
          `;
        } else {
          html += `
            <button class="quality-option ${isActive ? 'active' : ''}" data-track-id="${t.id}">
              <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${safeLabel}</span>
              ${isActive ? '<span class="material-symbols-outlined" style="font-size: 16px;">check</span>' : ''}
            </button>
          `;
        }
      });
    }

    this.subtitlesOptions.innerHTML = html;

    this.subtitlesOptions.querySelectorAll('.quality-option').forEach((opt) => {
      opt.addEventListener('click', (e) => {
        const trackId = e.currentTarget.dataset.trackId;
        this.setSubtitleTrackById(trackId);
        this.subtitlesMenu.classList.remove('open');
      });
    });

    this.subtitlesOptions.querySelectorAll('.subtitle-delete-btn').forEach((delBtn) => {
      delBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const subId = e.currentTarget.dataset.deleteSub;
        if (!subId || !this.currentMedia) return;
        try {
          await api.deleteCustomSubtitle(this.currentMedia.id, subId);
          this.availableSubtitles = this.availableSubtitles.filter((t) => t.customId !== subId);
          if (this.activeSubtitleId === subId) {
            this.setSubtitleTrackById('off');
          } else {
            this.renderSubtitleTracksList();
          }
        } catch (err) {
          console.warn('Failed to delete custom subtitle:', err);
        }
      });
    });
  }

  async setSubtitleTrackById(trackId, options = {}) {
    this.activeSubtitleId = trackId;
    this.clearSubtitleTracks();

    if (!trackId || trackId === 'off') {
      this.activeSubtitleId = 'off';
      this.subtitlesEnabled = false;
      if (!options.preservePreference) {
        this.preferredSubtitlePref = { enabled: false, language: '', label: '' };
      }
      this.updateSubtitlesIcon(false);
      this.updateSubtitleDisplay('');
      this.renderSubtitleTracksList();
      return;
    }

    const track = this.availableSubtitles.find((t) => t.id === trackId);
    if (!track || !this.currentMedia) {
      this.renderSubtitleTracksList();
      return;
    }

    this.subtitlesEnabled = true;
    this.preferredSubtitlePref = {
      enabled: true,
      language: String(track.language || '').toLowerCase(),
      label: String(track.label || '').toLowerCase(),
    };
    this.updateSubtitlesIcon(true);
    this.renderSubtitleTracksList();

    const targetMediaId = this.currentMedia.id;
    if (!this.useNativeSubtitles) {
      this.updateSubtitleDisplay('<i>Loading full subtitle track...</i>');
    }

    try {
      const subUrl = track.isCustom
        ? api.getSubtitleUrl(targetMediaId, { customId: track.customId })
        : api.getSubtitleUrl(targetMediaId, { trackIndex: track.trackIndex });

      const res = await fetch(subUrl);
      if (!this.currentMedia || this.currentMedia.id !== targetMediaId || this.activeSubtitleId !== trackId) {
        return;
      }

      if (res.ok) {
        const vttText = await res.text();
        this.subtitleCues = parseSubtitleText(vttText, 'track.vtt');
        console.log(`[Subtitles] Loaded ${this.subtitleCues.length} full-episode cues for ${track.label}`);
        this.syncNativeTextTrack();
        this.updateSubtitles();
      } else {
        this.updateSubtitleDisplay('');
      }
    } catch (err) {
      console.warn('Failed to fetch/parse subtitle track:', err);
      this.updateSubtitleDisplay('');
    }
  }

  async handleManualSubtitleFile(file, targetMedia = this.currentMedia) {
    if (!file || !targetMedia) return;

    try {
      const rawText = await file.text();
      const parsedCues = parseSubtitleText(rawText, file.name);
      if (parsedCues.length === 0) {
        alert('Could not find valid subtitle timestamps in that file (.srt, .vtt, or .ass).');
        return;
      }

      // 1. Activate immediately in player with 0ms interruption if currently watching this item
      const isPlayingTarget = this.currentMedia && this.currentMedia.id === targetMedia.id;
      const tempId = `local_${Date.now()}`;
      const cleanName = file.name.replace(/\.(srt|vtt|ass|ssa)$/i, '').slice(0, 48) || 'Uploaded';

      if (isPlayingTarget) {
        this.subtitleCues = parsedCues;
        this.activeSubtitleId = tempId;
        this.subtitlesEnabled = true;
        this.updateSubtitlesIcon(true);
        this.syncNativeTextTrack();
        this.updateSubtitles();
        if (this.subtitleUploadText) {
          this.subtitleUploadText.textContent = 'Saving to GCS...';
        }
      }

      // 2. Persist permanently to Google Cloud Storage (.subtitles/) + MongoDB
      const res = await api.uploadCustomSubtitle(targetMedia.id, {
        filename: file.name,
        label: cleanName,
        content: rawText,
      });

      if (res && res.track) {
        const savedTrack = { ...res.track, id: res.track.id || res.track.customId };
        if (isPlayingTarget) {
          this.availableSubtitles = [
            savedTrack,
            ...this.availableSubtitles.filter((t) => t.id !== savedTrack.id),
          ];
          this.activeSubtitleId = savedTrack.id;
          this.renderSubtitleTracksList();
          if (this.subtitleUploadText) {
            this.subtitleUploadText.textContent = '✓ Saved to Cloud!';
            setTimeout(() => {
              if (this.subtitleUploadText) {
                this.subtitleUploadText.textContent = 'Upload .SRT / .VTT / .ASS';
              }
            }, 2200);
          }
        }
      }
      return res;
    } catch (err) {
      console.error('Manual subtitle upload error:', err);
      if (this.subtitleUploadText) {
        this.subtitleUploadText.textContent = 'Upload .SRT / .VTT / .ASS';
      }
      alert(`Subtitle upload failed: ${err.message}`);
      return null;
    }
  }

  adjustSubtitleOffset(deltaSec, reset = false) {
    if (reset) {
      this.subtitleOffsetSec = 0;
    } else {
      this.subtitleOffsetSec = Math.round((this.subtitleOffsetSec + deltaSec) * 10) / 10;
    }
    this.updateSubtitleOffsetLabel();
    this.syncNativeTextTrack();
    this.updateSubtitles();
  }

  updateSubtitleOffsetLabel() {
    if (!this.subOffsetResetBtn) return;
    const val = this.subtitleOffsetSec;
    const sign = val > 0 ? '+' : '';
    this.subOffsetResetBtn.textContent = `${sign}${val.toFixed(1)}s`;
  }

  setNativeSubtitleMode(enabled) {
    this.useNativeSubtitles = Boolean(enabled);
    this.writeStorage('kodimi_native_subtitles', this.useNativeSubtitles ? '1' : '0');
    this.updateSubtitleModeButtons();
    this.syncNativeTextTrack();
    this.updateSubtitles();
  }

  updateSubtitleModeButtons() {
    if (this.subModeOverlayBtn) {
      this.subModeOverlayBtn.classList.toggle('active', !this.useNativeSubtitles);
    }
    if (this.subModeNativeBtn) {
      this.subModeNativeBtn.classList.toggle('active', Boolean(this.useNativeSubtitles));
    }
  }

  revokeNativeTrackBlob() {
    if (this.nativeTrackBlobUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(this.nativeTrackBlobUrl);
      } catch (_) {}
    }
    this.nativeTrackBlobUrl = null;
  }

  syncNativeTextTrack() {
    const existing = document.getElementById('kodimi-sub-track');
    if (existing) existing.remove();
    this.revokeNativeTrackBlob();

    if (!this.video || this.isLive || !this.subtitlesEnabled || this.subtitleCues.length === 0) {
      return;
    }
    if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return;
    }

    // Shift episode timestamps to match raw video.currentTime coordinates (+ manual offset)
    const streamShiftSec = this.subtitleOffsetSec - (this.selectedQuality === 'direct' ? 0 : this.seekTimeOffset);
    const vttText = buildShiftedWebVtt(this.subtitleCues, streamShiftSec);
    const blob = new Blob([vttText], { type: 'text/vtt' });
    this.nativeTrackBlobUrl = URL.createObjectURL(blob);

    const trackEl = document.createElement('track');
    trackEl.id = 'kodimi-sub-track';
    trackEl.kind = 'subtitles';
    trackEl.label = 'Kodimi Subtitles';
    trackEl.srclang = 'en';
    trackEl.default = true;
    trackEl.src = this.nativeTrackBlobUrl;

    const applyTrackMode = () => {
      try {
        if (!trackEl.track) return;
        trackEl.track.mode = (this.subtitlesEnabled && this.useNativeSubtitles) ? 'showing' : 'hidden';
        // Driver 3: C++ media pipeline cuechange event wakes JS on cue boundaries even when timers are throttled
        trackEl.track.oncuechange = () => {
          if (!this.currentMedia || this.isLive) return;
          this.playbackClock.onRawTimeSample(this.video.currentTime);
          this.onTimeUpdate();
        };
      } catch (_) {}
    };

    trackEl.addEventListener('load', applyTrackMode);
    this.video.appendChild(trackEl);
    applyTrackMode();
  }

  updateSubtitles() {
    if (!this.subtitlesEnabled || this.subtitleCues.length === 0 || this.useNativeSubtitles) {
      this.updateSubtitleDisplay('');
      return;
    }

    // Positive offset delays subtitles (shows them later), negative shows them earlier
    const cur = this.getEffectiveCurrentTime() - this.subtitleOffsetSec;
    const activeCues = findActiveSubtitleCues(this.subtitleCues, cur);

    if (activeCues.length > 0) {
      const combinedText = activeCues.map((c) => c.text).join('\n');
      this.updateSubtitleDisplay(renderSafeSubtitleHtml(combinedText));
    } else {
      this.updateSubtitleDisplay('');
    }
  }

  updateSubtitleDisplay(safeHtml) {
    if (!this.subtitleDisplay) return;
    const normalized = safeHtml || '';
    if (this._lastSubtitleHtml === normalized) return;
    this._lastSubtitleHtml = normalized;

    if (normalized) {
      this.subtitleDisplay.innerHTML = normalized;
      this.subtitleDisplay.style.display = 'block';
    } else {
      this.subtitleDisplay.innerHTML = '';
      this.subtitleDisplay.style.display = 'none';
    }
  }

  toggleSubtitles() {
    if (!this.currentMedia || this.availableSubtitles.length === 0) return;
    if (this.activeSubtitleId === 'off') {
      this.setSubtitleTrackById(this.availableSubtitles[0].id);
    } else {
      this.setSubtitleTrackById('off');
    }
  }

  clearSubtitleTracks() {
    const existing = document.getElementById('kodimi-sub-track');
    if (existing) existing.remove();
    this.revokeNativeTrackBlob();
    this.subtitleCues = [];
    this.updateSubtitleDisplay('');
  }

  updateSubtitlesIcon(active) {
    if (this.subtitlesBtn) {
      if (active) {
        this.subtitlesBtn.classList.add('active');
        this.subtitlesIcon.textContent = 'closed_caption';
      } else {
        this.subtitlesBtn.classList.remove('active');
        this.subtitlesIcon.textContent = 'subtitles';
      }
    }
  }

  setVolume(val) {
    this.currentVolume = val;
    this.video.volume = val;
    this.isMuted = val === 0;
    this.video.muted = this.isMuted;
    this.volumeIcon.textContent = val === 0 ? 'volume_off' : 'volume_up';
  }

  toggleMute() {
    this.isMuted = !this.video.muted;
    this.video.muted = this.isMuted;
    this.volumeIcon.textContent = this.isMuted ? 'volume_off' : 'volume_up';
    if (!this.isMuted && this.video.volume === 0) {
      this.setVolume(0.5);
      this.volumeSlider.value = 0.5;
    }
  }

  toggleFullscreen() {
    if (!document.fullscreenElement) {
      this.container.requestFullscreen().catch(() => {});
      this.fullscreenIcon.textContent = 'fullscreen_exit';
    } else {
      document.exitFullscreen().catch(() => {});
      this.fullscreenIcon.textContent = 'fullscreen';
    }
  }

  onTimeUpdate(forceControlsDom = false) {
    if (this.isLive) {
      if (this.timeDisplay && this._lastTimeText !== 'LIVE') {
        this._lastTimeText = 'LIVE';
        this.timeDisplay.innerHTML = `<span style="color: #ff3b30; font-weight: 800;">🔴 LIVE</span>`;
      }
      return;
    }

    // Sample effective clock on every tick even when controls are hidden so monotonic state & Up Next stay live
    const cur = this.getEffectiveCurrentTime();
    const dur = this.getEffectiveDuration();
    this.updateStreamEstablishment(cur);
    this.evaluateUpNextPreview(cur, dur);

    // Always keep subtitles synchronized on every tick
    this.updateSubtitles();

    // Avoid unnecessary layout/paint reflows on Smart TV CPUs while the bottom bar is auto-hidden
    const controlsHidden = !forceControlsDom && this.overlayBottom && this.overlayBottom.classList.contains('player-hidden');
    if (controlsHidden) {
      return;
    }

    const pct = Math.min(100, Math.max(0, (cur / dur) * 100));
    if (this.progressFill) {
      this.progressFill.style.width = `${pct.toFixed(2)}%`;
    }

    const formattedTime = `${this.formatTime(cur)} / ${this.formatTime(dur)}`;
    if (this.timeDisplay && this._lastTimeText !== formattedTime) {
      this._lastTimeText = formattedTime;
      this.timeDisplay.textContent = formattedTime;
    }

    if (!this.isPendingSeek && this.progressBuffer && this.video.buffered && this.video.buffered.length > 0 && dur > 0) {
      try {
        const bufferedEnd = this.video.buffered.end(this.video.buffered.length - 1);
        const effectiveBuffered = this.selectedQuality === 'direct' ? bufferedEnd : this.seekTimeOffset + bufferedEnd;
        const bufPct = Math.min(100, Math.max(0, (effectiveBuffered / dur) * 100));
        this.progressBuffer.style.width = `${bufPct.toFixed(2)}%`;
      } catch (_) {}
    }
  }

  updateStreamEstablishment(cur) {
    if (this.isLive || !this.currentMedia || this.isPendingSeek || !this.video || this.video.paused) {
      return;
    }
    const streamAdvance = this.selectedQuality === 'direct'
      ? Math.max(0, (this.video.currentTime || 0) - (this.pendingSeekTarget || 0))
      : Math.max(0, cur - this.seekTimeOffset);
    if (!this.hasEstablishedPlayback && streamAdvance >= 1.5) {
      this.hasEstablishedPlayback = true;
      if (this.recoveryAttempts > 0 && !this.recoveryResetTimer) {
        this.recoveryResetTimer = setTimeout(() => {
          this.recoveryResetTimer = null;
          if (this.hasEstablishedPlayback && !this.video.paused) {
            this.recoveryAttempts = 0;
          }
        }, 4000);
      }
    }
  }

  isSeriesEpisode(media = this.currentMedia) {
    return Boolean(media && !media.is_live && (media.type === 'series' || media.series_name));
  }

  updateAutoplayButtonUI() {
    if (!this.autoplayBtn) return;
    this.autoplayBtn.classList.toggle('active', Boolean(this.autoplayEnabled));
    this.autoplayBtn.style.opacity = this.autoplayEnabled ? '1' : '0.6';
    this.autoplayBtn.title = `Autoplay Next Episode: ${this.autoplayEnabled ? 'ON' : 'OFF'}`;
    if (this.autoplayIcon) {
      this.autoplayIcon.textContent = this.autoplayEnabled ? 'playlist_play' : 'playlist_remove';
    }
  }

  toggleAutoplay() {
    this.autoplayEnabled = !this.autoplayEnabled;
    this.writeStorage('kodimi_autoplay_next', this.autoplayEnabled ? '1' : '0');
    this.updateAutoplayButtonUI();
    if (!this.autoplayEnabled) {
      this.stopUpNextCountdown();
      if (this.upNextMode === 'preview') {
        this.hideUpNextCard();
    this.hideLiveError();
      } else if (this.upNextMode === 'countdown' && this.nextEpisode) {
        this.showUpNextCard('manual');
      }
    } else if (this.currentMedia && this.video?.ended && this.nextEpisode && this.upNextDismissedForId !== this.currentMedia.id) {
      this.startUpNextCountdown(5);
    }
  }

  updateSeriesControlsVisibility() {
    const isEp = !this.isLive && this.isSeriesEpisode(this.currentMedia);
    if (this.autoplayBtn) {
      this.autoplayBtn.style.display = isEp ? 'flex' : 'none';
      this.updateAutoplayButtonUI();
    }
    if (this.nextEpBtn) {
      if (isEp && this.nextEpisode) {
        this.nextEpBtn.style.display = 'flex';
        this.nextEpBtn.title = `Next: ${formatEpisodeCode(this.nextEpisode)} (Shift+N)`;
      } else {
        this.nextEpBtn.style.display = 'none';
      }
    }
  }

  async loadSeriesQueueForMedia(media) {
    if (!this.isSeriesEpisode(media)) {
      this.nextEpisode = null;
      this.updateSeriesControlsVisibility();
      return;
    }

    const rawSeriesName =
      media.series_name ||
      String(media.title || '')
        .replace(/\s*-\s*[sS]\d+[eE]\d+.*$/, '')
        .trim();
    if (!rawSeriesName) {
      this.updateSeriesControlsVisibility();
      return;
    }

    const cacheKey = `${rawSeriesName.toLowerCase()}::${Boolean(media.is_adult)}`;
    try {
      let seasonsData = this.seriesSeasonsCache.get(cacheKey);
      let resolved = seasonsData ? resolveNextSeriesEpisode(seasonsData, media) : null;

      if (!seasonsData || !resolved || resolved.currentIndex === -1) {
        seasonsData = await api.getSeriesSeasons(
          rawSeriesName,
          media.is_adult ? { adult: 'true' } : {}
        );
        if (seasonsData && seasonsData.seasons) {
          this.seriesSeasonsCache.set(cacheKey, seasonsData);
        }
        resolved = resolveNextSeriesEpisode(seasonsData, media);
      }

      if (!this.currentMedia || this.currentMedia.id !== media.id) return;
      this.nextEpisode = resolved?.nextEpisode || null;
      this.updateSeriesControlsVisibility();
    } catch (err) {
      console.warn('[Player] Failed to resolve series episode queue:', err?.message || err);
    }
  }

  evaluateUpNextPreview(cur, dur) {
    if (this.isLive || !this.currentMedia || !this.nextEpisode || this.upNextCountdownTimer) {
      return;
    }
    if (!this.autoplayEnabled || this.upNextDismissedForId === this.currentMedia.id) {
      return;
    }
    if (dur < 20 || cur <= 0) return;

    const previewWindow = dur < 120 ? Math.min(8, Math.max(4, Math.floor(dur * 0.15))) : 20;
    const remaining = dur - cur;
    if (remaining > 0 && remaining <= previewWindow) {
      if (this.upNextMode !== 'preview') {
        this.showUpNextCard('preview');
      }
    } else if (this.upNextMode === 'preview' && remaining > previewWindow + 3) {
      this.hideUpNextCard();
      this.hideLiveError();
    }
  }

  handleGenuineEnded() {
    if (!this.currentMedia || !this.nextEpisode) return;

    if (this.autoplayEnabled && this.upNextDismissedForId !== this.currentMedia.id) {
      this.startUpNextCountdown(5);
    } else {
      this.showUpNextCard('manual');
    }
  }

  showUpNextCard(mode = 'preview', secondsLeft = 0) {
    if (!this.upNextCard || !this.nextEpisode) return;
    this.upNextMode = mode;

    const ep = this.nextEpisode;
    const codeLabel = formatEpisodeCode(ep);
    const pin = vaultState?.getPin ? vaultState.getPin() : null;
    const pinParam = ep.is_adult && pin ? `&pin=${encodeURIComponent(pin)}` : '';
    const thumbUrl = `/api/media/${ep.id}/thumbnail?variant=42${pinParam}`;

    if (this.upNextThumb && this.upNextThumb.dataset.epId !== ep.id) {
      this.upNextThumb.dataset.epId = ep.id;
      this.upNextThumb.src = thumbUrl;
      this.upNextThumb.alt = codeLabel;
    }
    if (this.upNextTitle) {
      this.upNextTitle.textContent = codeLabel;
    }
    if (this.upNextBadge) {
      this.upNextBadge.textContent =
        mode === 'countdown' ? `UP NEXT • PLAYING IN ${secondsLeft}S` : 'UP NEXT';
    }
    if (this.upNextPlayLabel) {
      this.upNextPlayLabel.textContent = mode === 'countdown' ? `Play Now (${secondsLeft}s)` : 'Play Next';
    }
    if (this.upNextCancelBtn) {
      this.upNextCancelBtn.textContent = mode === 'countdown' ? 'Cancel' : 'Dismiss';
    }

    this.upNextCard.style.display = 'flex';
  }

  hideUpNextCard() {
    this.stopUpNextCountdown();
    this.upNextMode = null;
    if (this.upNextCard) {
      this.upNextCard.style.display = 'none';
    }
  }

  dismissUpNext() {
    if (this.currentMedia) {
      this.upNextDismissedForId = this.currentMedia.id;
    }
    this.hideUpNextCard();
    this.hideLiveError();
  }

  startUpNextCountdown(seconds = 5) {
    if (!this.nextEpisode) return;
    this.stopUpNextCountdown();
    this.upNextSecondsLeft = Math.max(1, Math.round(seconds));
    this.showUpNextCard('countdown', this.upNextSecondsLeft);
    if (this.upNextPlayBtn && typeof this.upNextPlayBtn.focus === 'function') {
      try {
        this.upNextPlayBtn.focus();
      } catch (_) {}
    }

    this.upNextCountdownTimer = setInterval(() => {
      if (!this.currentMedia || !this.nextEpisode || !this.autoplayEnabled) {
        this.stopUpNextCountdown();
        return;
      }
      this.upNextSecondsLeft -= 1;
      if (this.upNextSecondsLeft <= 0) {
        this.stopUpNextCountdown();
        this.playNextEpisode();
        return;
      }
      this.showUpNextCard('countdown', this.upNextSecondsLeft);
    }, 1000);
  }

  stopUpNextCountdown() {
    if (this.upNextCountdownTimer) {
      clearInterval(this.upNextCountdownTimer);
      this.upNextCountdownTimer = null;
    }
    this.upNextSecondsLeft = 0;
  }

  playNextEpisode() {
    if (this.isLive || !this.nextEpisode) return false;
    const targetEpisode = this.nextEpisode;

    // Mark the current episode completed if we're transitioning near the end or after ended
    if (this.currentMedia) {
      const cur = this.getEffectiveCurrentTime();
      const dur = this.getEffectiveDuration();
      const nearEnd = this.video?.ended || (dur > 0 && (cur / dur >= 0.85 || dur - cur <= 60));
      this.persistPlaybackProgress({ completed: nearEnd });
    }

    this.hideUpNextCard();
    this.hideLiveError();
    this.open(targetEpisode, 0, { preserveSessionSettings: true });
    return true;
  }

  onMetadataLoaded() {
    if (this.selectedQuality === 'direct') {
      const rawDur = this.video.duration;
      if (Number.isFinite(rawDur) && rawDur > 0) {
        this.totalDuration = rawDur;
        this.playbackClock.setDuration(rawDur);
      }
    }
    this.onTimeUpdate(true);
  }

  formatTime(secs) {
    if (isNaN(secs) || secs < 0) return '0:00';
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = Math.floor(secs % 60);
    if (h > 0) {
      return `${h}:${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}`;
    }
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  }

  onUserActivity() {
    const wasHidden = this.overlayBottom && this.overlayBottom.classList.contains('player-hidden');
    this.overlayTop.classList.remove('player-hidden');
    this.overlayBottom.classList.remove('player-hidden');

    if (wasHidden) {
      this.onTimeUpdate(true);
    }

    if (this.controlsTimeout) clearTimeout(this.controlsTimeout);
    this.controlsTimeout = setTimeout(() => {
      const menuOpen =
        (this.qualityMenu && this.qualityMenu.classList.contains('open')) ||
        (this.subtitlesMenu && this.subtitlesMenu.classList.contains('open')) ||
        (this.audioMenu && this.audioMenu.classList.contains('open'));
      if (!this.video.paused && !menuOpen) {
        this.overlayTop.classList.add('player-hidden');
        this.overlayBottom.classList.add('player-hidden');
      }
    }, 3500);
  }

  onKeyDown(e) {
    if (this.container.classList.contains('player-hidden')) return;
    if (e.target && ['INPUT', 'TEXTAREA'].includes(e.target.tagName)) return;

    const key = e.key;
    const isInteractiveFocus =
      e.target && ['BUTTON', 'A', 'SELECT'].includes(e.target.tagName);

    // Wake player overlay on Smart TV D-pad or media remote keys
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', 'MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaFastForward', 'MediaRewind'].includes(key)) {
      this.onUserActivity();
    }

    if (key === ' ' || key === 'k' || key === 'MediaPlayPause') {
      if (key === ' ' && isInteractiveFocus) return;
      e.preventDefault();
      this.togglePlay();
    } else if (key === 'MediaPlay') {
      e.preventDefault();
      if (this.video.paused) this.togglePlay();
    } else if (key === 'MediaPause') {
      e.preventDefault();
      if (!this.video.paused) this.togglePlay();
    } else if (key === 'Enter' && !isInteractiveFocus) {
      e.preventDefault();
      this.togglePlay();
    } else if (key === 'ArrowLeft' || key === 'MediaRewind') {
      if (key === 'ArrowLeft' && isInteractiveFocus) return;
      e.preventDefault();
      this.skip(-10);
    } else if (key === 'ArrowRight' || key === 'MediaFastForward') {
      if (key === 'ArrowRight' && isInteractiveFocus) return;
      e.preventDefault();
      this.skip(10);
    } else if ((key === 'N' && e.shiftKey) || key === 'MediaTrackNext') {
      if (this.nextEpisode) {
        e.preventDefault();
        this.playNextEpisode();
      }
    } else if ((key === 'a' || key === 'A') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (this.availableAudioTracks.length > 1) {
        e.preventDefault();
        const willOpen = !(this.audioMenu && this.audioMenu.classList.contains('open'));
        this.setAudioMenuOpen(willOpen, { focusMenu: willOpen, restoreFocus: !willOpen });
        this.onUserActivity();
      }
    } else if (key === 'c') {
      e.preventDefault();
      this.toggleSubtitles();
    } else if (key === 'f') {
      e.preventDefault();
      this.toggleFullscreen();
    } else if (key === 'm') {
      e.preventDefault();
      this.toggleMute();
    } else if (key === 'Escape' || key === 'Backspace' || key === 'GoBack' || key === 'XF86Back') {
      if (this.upNextMode === 'countdown' || this.upNextMode === 'preview') {
        e.preventDefault();
        this.dismissUpNext();
        return;
      }
      const audioMenuOpen = Boolean(this.audioMenu && this.audioMenu.classList.contains('open'));
      const menuOpen =
        audioMenuOpen ||
        (this.qualityMenu && this.qualityMenu.classList.contains('open')) ||
        (this.subtitlesMenu && this.subtitlesMenu.classList.contains('open'));
      if (menuOpen) {
        e.preventDefault();
        if (this.qualityMenu) this.qualityMenu.classList.remove('open');
        if (this.subtitlesMenu) this.subtitlesMenu.classList.remove('open');
        if (audioMenuOpen) this.setAudioMenuOpen(false, { restoreFocus: true });
        return;
      }
      if (!document.fullscreenElement) {
        e.preventDefault();
        this.close();
      }
    }
  }
}

export default KodimiPlayer;
