import crypto from 'crypto';
import path from 'path';
import { Writable } from 'stream';
import {
  canonicalizeLanguageCode,
  getLanguageDisplayName,
  saveCustomSubtitle,
} from './transcoder.js';
import {
  computeSharedBoundaryPieces,
  getFilePieceRange,
  streamTorrentFileToWritable,
} from './torrentStream.js';

export const SUBTITLE_EXTENSIONS = new Set(['.srt', '.vtt', '.ass', '.ssa']);
export const MAX_BUNDLED_SUBTITLE_BYTES = 10 * 1024 * 1024; // 10 MiB (matches manual upload limit)
export const MAX_BUNDLED_SUBTITLES_PER_VIDEO = 30;

const SAMPLE_FILE_RE = /(?:^|[\s._\-\[\(\/\\])sample(?:$|[\s._\-\]\)\/\\])/i;
const GENERIC_SUBS_DIR_RE = /^(?:subs?|subtitles?|captions?|srt|vtt|ass|ssa)$/i;

// Full language names and common torrent aliases -> { code, label }
const LANGUAGE_NAME_TABLE = {
  english: { code: 'eng', label: 'English' },
  spanish: { code: 'spa', label: 'Spanish' },
  espanol: { code: 'spa', label: 'Spanish' },
  castilian: { code: 'spa', label: 'Spanish' },
  french: { code: 'fra', label: 'French' },
  francais: { code: 'fra', label: 'French' },
  german: { code: 'deu', label: 'German' },
  deutsch: { code: 'deu', label: 'German' },
  italian: { code: 'ita', label: 'Italian' },
  italiano: { code: 'ita', label: 'Italian' },
  portuguese: { code: 'por', label: 'Portuguese' },
  portugues: { code: 'por', label: 'Portuguese' },
  brazilian: { code: 'por', label: 'Portuguese (Brazil)' },
  russian: { code: 'rus', label: 'Russian' },
  ukrainian: { code: 'ukr', label: 'Ukrainian' },
  chinese: { code: 'zho', label: 'Chinese' },
  mandarin: { code: 'zho', label: 'Chinese (Mandarin)' },
  cantonese: { code: 'zho', label: 'Chinese (Cantonese)' },
  chs: { code: 'zho', label: 'Chinese (Simplified)' },
  cht: { code: 'zho', label: 'Chinese (Traditional)' },
  japanese: { code: 'jpn', label: 'Japanese' },
  korean: { code: 'kor', label: 'Korean' },
  arabic: { code: 'ara', label: 'Arabic' },
  hindi: { code: 'hin', label: 'Hindi' },
  turkish: { code: 'tur', label: 'Turkish' },
  polish: { code: 'pol', label: 'Polish' },
  dutch: { code: 'nld', label: 'Dutch' },
  nederlands: { code: 'nld', label: 'Dutch' },
  flemish: { code: 'nld', label: 'Dutch' },
  swedish: { code: 'swe', label: 'Swedish' },
  svenska: { code: 'swe', label: 'Swedish' },
  danish: { code: 'dan', label: 'Danish' },
  dansk: { code: 'dan', label: 'Danish' },
  finnish: { code: 'fin', label: 'Finnish' },
  suomi: { code: 'fin', label: 'Finnish' },
  norwegian: { code: 'nor', label: 'Norwegian' },
  norsk: { code: 'nor', label: 'Norwegian' },
  bokmal: { code: 'nor', label: 'Norwegian' },
  czech: { code: 'ces', label: 'Czech' },
  greek: { code: 'ell', label: 'Greek' },
  hebrew: { code: 'heb', label: 'Hebrew' },
  hungarian: { code: 'hun', label: 'Hungarian' },
  indonesian: { code: 'ind', label: 'Indonesian' },
  romanian: { code: 'ron', label: 'Romanian' },
  thai: { code: 'tha', label: 'Thai' },
  vietnamese: { code: 'vie', label: 'Vietnamese' },
  bulgarian: { code: 'bul', label: 'Bulgarian' },
  croatian: { code: 'hrv', label: 'Croatian' },
  slovenian: { code: 'slv', label: 'Slovenian' },
  slovak: { code: 'slk', label: 'Slovak' },
  estonian: { code: 'est', label: 'Estonian' },
  latvian: { code: 'lav', label: 'Latvian' },
  lithuanian: { code: 'lit', label: 'Lithuanian' },
  persian: { code: 'fas', label: 'Persian' },
  farsi: { code: 'fas', label: 'Persian' },
  serbian: { code: 'srp', label: 'Serbian' },
  catalan: { code: 'cat', label: 'Catalan' },
  filipino: { code: 'tgl', label: 'Filipino' },
  tagalog: { code: 'tgl', label: 'Filipino' },
  malay: { code: 'msa', label: 'Malay' },
  swahili: { code: 'swa', label: 'Swahili' },
  kiswahili: { code: 'swa', label: 'Swahili' },
  tamil: { code: 'tam', label: 'Tamil' },
  telugu: { code: 'tel', label: 'Telugu' },
  bengali: { code: 'ben', label: 'Bengali' },
  urdu: { code: 'urd', label: 'Urdu' },
};

// Regional language compound tags checked before single-token matching
const REGIONAL_PATTERNS = [
  { re: /\b(?:pt[-_.\s]?br|pob|portuguese[-_.\s]?(?:br|brazil(?:ian)?))\b/i, code: 'por', label: 'Portuguese (Brazil)' },
  { re: /\b(?:pt[-_.\s]?pt|portuguese[-_.\s]?(?:pt|european|iberian))\b/i, code: 'por', label: 'Portuguese (Portugal)' },
  { re: /\b(?:zh[-_.\s]?(?:hans|cn|sg|chs)|chinese[-_.\s]?simplified|simplified[-_.\s]?chinese)\b/i, code: 'zho', label: 'Chinese (Simplified)' },
  { re: /\b(?:zh[-_.\s]?(?:hant|tw|hk|cht)|chinese[-_.\s]?traditional|traditional[-_.\s]?chinese)\b/i, code: 'zho', label: 'Chinese (Traditional)' },
  { re: /\b(?:es[-_.\s]?(?:419|la|lat|latam|mx)|spanish[-_.\s]?(?:latin|latam|la|mx))\b/i, code: 'spa', label: 'Spanish (Latin America)' },
  { re: /\b(?:es[-_.\s]?es|spanish[-_.\s]?(?:spain|european|castilian))\b/i, code: 'spa', label: 'Spanish (Spain)' },
  { re: /\b(?:fr[-_.\s]?ca|french[-_.\s]?(?:canadian|canada|qc))\b/i, code: 'fra', label: 'French (Canadian)' },
  { re: /\b(?:en[-_.\s]?us)\b/i, code: 'eng', label: 'English (US)' },
  { re: /\b(?:en[-_.\s]?gb|en[-_.\s]?uk)\b/i, code: 'eng', label: 'English (UK)' },
];

export function normalizeTorrentPath(rawPath) {
  return String(rawPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^\.\//, '');
}

export function getTorrentFilePath(file) {
  return normalizeTorrentPath(file?.path || file?.name || '');
}

export function getTorrentFileName(file) {
  const rel = getTorrentFilePath(file);
  return rel ? path.posix.basename(rel) : '';
}

export function isSamplePath(rawPath) {
  return SAMPLE_FILE_RE.test(normalizeTorrentPath(rawPath));
}

export function isSupportedSubtitleFile(file, options = {}) {
  if (!file) return false;
  const maxBytes = options.maxBytes ?? MAX_BUNDLED_SUBTITLE_BYTES;
  const excludeSample = options.excludeSample ?? false;
  const relPath = getTorrentFilePath(file);
  if (!relPath) return false;
  const ext = path.posix.extname(relPath).toLowerCase();
  if (!SUBTITLE_EXTENSIONS.has(ext)) return false;

  const length = Number(file.length);
  if (!Number.isFinite(length) || length <= 0 || length > maxBytes) return false;

  if (excludeSample && isSamplePath(relPath)) return false;
  return true;
}

/**
 * Decodes raw subtitle file bytes into a clean JS string, handling UTF-8 BOM,
 * UTF-16 LE/BE (with or without BOM), strict UTF-8, and Windows-1252 fallback.
 */
export function decodeSubtitleBuffer(buffer) {
  if (typeof buffer === 'string') return buffer;
  if (!buffer || buffer.length === 0) return '';

  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);

  // 1. Explicit BOM checks
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }

  // 2. BOM-less UTF-16 null-byte heuristic on leading sample
  const sampleLen = Math.min(bytes.length, 256);
  if (sampleLen >= 8) {
    let evenNulls = 0;
    let oddNulls = 0;
    for (let i = 0; i < sampleLen; i++) {
      if (bytes[i] === 0) {
        if (i % 2 === 0) evenNulls++;
        else oddNulls++;
      }
    }
    const half = sampleLen / 2;
    if (oddNulls / half > 0.3 && evenNulls / half < 0.05) {
      return new TextDecoder('utf-16le').decode(bytes);
    }
    if (evenNulls / half > 0.3 && oddNulls / half < 0.05) {
      return new TextDecoder('utf-16be').decode(bytes);
    }
  }

  // 3. Strict UTF-8, falling back to Windows-1252 for legacy Western scene .srt files
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (_) {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/**
 * Bounded in-memory Node Writable stream for small torrent files (subtitles),
 * compatible with streamTorrentFileToWritable so pieces are streamed and evicted cleanly.
 */
export function createBoundedBufferWritable(maxBytes = MAX_BUNDLED_SUBTITLE_BYTES) {
  const chunks = [];
  let totalBytes = 0;

  const stream = new Writable({
    write(chunk, _encoding, cb) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        cb(new Error(`Bundled subtitle exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB safety limit`));
        return;
      }
      chunks.push(buf);
      cb();
    },
  });

  return {
    stream,
    getBuffer: () => Buffer.concat(chunks, totalBytes),
    getBytes: () => totalBytes,
  };
}

/**
 * Deterministic subtitle track ID derived from the torrent-relative path,
 * ensuring idempotent retries and resumes without duplicate subtitle entries.
 */
export function computeBundledSubtitleId(subFile) {
  const relPath = typeof subFile === 'string'
    ? normalizeTorrentPath(subFile)
    : getTorrentFilePath(subFile);
  const hash = crypto
    .createHash('md5')
    .update(relPath.toLowerCase())
    .digest('hex')
    .slice(0, 12);
  return `torrent_${hash}`;
}

function stripExt(name) {
  const ext = path.posix.extname(name);
  return ext ? name.slice(0, -ext.length) : name;
}

function tokenizeNormalized(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[\[\]\(\)\{\}]/g, ' ')
    .split(/[\s._\-+]+/)
    .filter(Boolean);
}

function normalizeMatchKey(str) {
  return tokenizeNormalized(str).join(' ');
}

function extractSeasonEpisodeKey(rawPath) {
  const normalized = normalizeTorrentPath(rawPath);
  const base = path.posix.basename(normalized);
  const candidates = [base, normalized];
  for (const text of candidates) {
    const sxe = text.match(/(?:^|[^a-z0-9])s(\d{1,2})\s*[._\- ]?e(\d{1,3})(?:[^a-z0-9]|$)/i);
    if (sxe) {
      return `s${String(Number(sxe[1])).padStart(2, '0')}e${String(Number(sxe[2])).padStart(2, '0')}`;
    }
    const nxn = text.match(/(?:^|[^a-z0-9])(\d{1,2})x(\d{2,3})(?:[^a-z0-9]|$)/i);
    if (nxn) {
      return `s${String(Number(nxn[1])).padStart(2, '0')}e${String(Number(nxn[2])).padStart(2, '0')}`;
    }
  }
  return null;
}

/**
 * Extracts residual tokens from a subtitle stem after stripping the matching video stem
 * (or longest common leading token prefix) so movie-title words like "It", "No", "In"
 * never trigger false language-code matches.
 */
function extractSubtitleSuffixText(subStem, videoStem) {
  const rawSub = String(subStem || '').trim();
  const rawVid = String(videoStem || '').trim();
  if (!rawSub) return '';

  // Direct case-insensitive prefix match on the raw filename stem
  if (rawVid && rawSub.toLowerCase().startsWith(rawVid.toLowerCase())) {
    const remainder = rawSub.slice(rawVid.length);
    if (remainder === '' || /^[\s._\-\[\(\+]/.test(remainder)) {
      return remainder.replace(/^[\s._\-\[\(\+]+/, '').trim();
    }
  }

  const subTokens = tokenizeNormalized(rawSub);
  const vidTokens = tokenizeNormalized(rawVid);

  let commonCount = 0;
  while (
    commonCount < subTokens.length &&
    commonCount < vidTokens.length &&
    subTokens[commonCount] === vidTokens[commonCount]
  ) {
    commonCount++;
  }

  // Require at least 2 common tokens (or exact full match) before stripping prefix
  if (commonCount >= 2 || (commonCount > 0 && commonCount === vidTokens.length)) {
    return subTokens.slice(commonCount).join(' ');
  }

  // Strip leading numeric track indices common in RARBG/scene Subs folders (e.g. "2_English", "03.Eng.SDH")
  return rawSub.replace(/^\d{1,3}[\s._\-]+/, '').trim();
}

function detectLanguageFromText(text) {
  const clean = String(text || '').trim();
  if (!clean) return null;

  // 1. Regional compound patterns first (pt-BR, zh-Hans, es-419, etc.)
  for (const entry of REGIONAL_PATTERNS) {
    if (entry.re.test(clean)) {
      return { code: entry.code, label: entry.label };
    }
  }

  const tokens = tokenizeNormalized(clean);
  if (tokens.length === 0) return null;

  // 2. Full language names anywhere in residual tokens (checked right-to-left)
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i];
    if (LANGUAGE_NAME_TABLE[t]) {
      return { ...LANGUAGE_NAME_TABLE[t] };
    }
  }

  // 3. 3-letter ISO-639-2/3 codes (checked right-to-left)
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i];
    if (t.length === 3) {
      const display = getLanguageDisplayName(t);
      if (display) {
        return { code: canonicalizeLanguageCode(t), label: display };
      }
    }
  }

  // 4. 2-letter ISO-639-1 codes (checked right-to-left; defer "hi" if another language is absent)
  let deferredHi = null;
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i];
    if (t.length === 2) {
      if (t === 'hi') {
        deferredHi = { code: 'hin', label: 'Hindi' };
        continue;
      }
      const display = getLanguageDisplayName(t);
      if (display) {
        return { code: canonicalizeLanguageCode(t), label: display };
      }
    }
  }

  if (deferredHi) return deferredHi;
  return null;
}

function detectModifiers(text, resolvedLangCode) {
  const tokens = new Set(tokenizeNormalized(text));
  const modifiers = [];
  const hasSdh =
    tokens.has('sdh') ||
    tokens.has('cc') ||
    (tokens.has('hi') && resolvedLangCode && resolvedLangCode !== 'hin');

  if (hasSdh) modifiers.push('SDH');
  if (tokens.has('forced') || tokens.has('foreign')) modifiers.push('Forced');
  if (tokens.has('signs') || tokens.has('songs')) modifiers.push('Signs');
  if (tokens.has('commentary')) modifiers.push('Commentary');
  return modifiers;
}

/**
 * Infers canonical ISO language code, clean display label, and deterministic ID
 * for a bundled subtitle file inside a torrent.
 */
export function inferSubtitleMetadata(subFile, videoFilename = '') {
  const relPath = typeof subFile === 'string'
    ? normalizeTorrentPath(subFile)
    : getTorrentFilePath(subFile);
  const subName = path.posix.basename(relPath);
  const subStem = stripExt(subName);
  const videoName = path.posix.basename(normalizeTorrentPath(videoFilename || ''));
  const videoStem = stripExt(videoName);

  const residualText = extractSubtitleSuffixText(subStem, videoStem);
  let langMatch = detectLanguageFromText(residualText);

  // If basename suffix yielded no language, inspect immediate nested non-generic parent folder
  // (e.g. TorrentRoot/Subs/English/sub.srt — never the top-level torrent root folder).
  if (!langMatch) {
    const parentDir = path.posix.dirname(relPath);
    if (parentDir && parentDir !== '.' && parentDir.includes('/')) {
      const parentBase = path.posix.basename(parentDir);
      const parentTokens = tokenizeNormalized(parentBase);
      if (
        parentBase &&
        parentTokens.length > 0 &&
        parentTokens.length <= 3 &&
        !GENERIC_SUBS_DIR_RE.test(parentBase) &&
        normalizeMatchKey(parentBase) !== normalizeMatchKey(videoStem)
      ) {
        langMatch = detectLanguageFromText(parentBase);
      }
    }
  }

  const language = langMatch?.code || 'und';
  const modifiers = detectModifiers(residualText, language);

  let label;
  if (langMatch) {
    if (modifiers.length > 0) {
      if (langMatch.label.endsWith(')')) {
        label = `${langMatch.label.slice(0, -1)}, ${modifiers.join(', ')})`;
      } else {
        label = `${langMatch.label} (${modifiers.join(', ')})`;
      }
    } else {
      label = langMatch.label;
    }
  } else if (modifiers.length > 0) {
    label = `Subtitle (${modifiers.join(', ')})`;
  } else {
    label = 'Subtitle';
  }

  return {
    id: computeBundledSubtitleId(relPath),
    language,
    label: label.slice(0, 60),
    relPath,
    filename: subName,
    isSdh: modifiers.includes('SDH'),
    isForced: modifiers.includes('Forced'),
  };
}

function getEffectiveScopeDir(relPath) {
  let dir = path.posix.dirname(normalizeTorrentPath(relPath));
  if (!dir || dir === '.') return '';
  const base = path.posix.basename(dir);
  if (GENERIC_SUBS_DIR_RE.test(base)) {
    const parent = path.posix.dirname(dir);
    return !parent || parent === '.' ? '' : parent;
  }
  return dir;
}

/**
 * Matches valid bundled subtitle files in a torrent to their corresponding video files.
 * Returns Map<videoIndex, Array<{ file, id, language, label, relPath, filename }>>
 * with English tracks sorted first, duplicate labels disambiguated, and capped per video.
 */
export function matchTorrentSubtitlesToVideos(videoFiles = [], subtitleFiles = [], options = {}) {
  const maxBytes = options.maxBytes ?? MAX_BUNDLED_SUBTITLE_BYTES;
  const maxPerVideo = options.maxPerVideo ?? MAX_BUNDLED_SUBTITLES_PER_VIDEO;
  const matched = new Map();

  for (let i = 0; i < videoFiles.length; i++) {
    matched.set(i, []);
  }

  if (!Array.isArray(videoFiles) || videoFiles.length === 0 || !Array.isArray(subtitleFiles) || subtitleFiles.length === 0) {
    return matched;
  }

  const validSubs = subtitleFiles.filter((f) => isSupportedSubtitleFile(f, { maxBytes, excludeSample: false }));
  if (validSubs.length === 0) {
    return matched;
  }

  const videoInfos = videoFiles.map((file, index) => {
    const relPath = getTorrentFilePath(file);
    const name = path.posix.basename(relPath);
    const stem = stripExt(name);
    const dir = path.posix.dirname(relPath);
    return {
      index,
      file,
      relPath,
      name,
      stem,
      stemLower: stem.toLowerCase(),
      stemKey: normalizeMatchKey(stem),
      dir: !dir || dir === '.' ? '' : dir,
      epKey: extractSeasonEpisodeKey(relPath),
      isSample: isSamplePath(relPath),
    };
  });

  const findVideoIndexForSubtitle = (sub) => {
    const subRelPath = getTorrentFilePath(sub);
    const subName = path.posix.basename(subRelPath);
    const subStem = stripExt(subName);
    const subStemLower = subStem.toLowerCase();
    const subStemKey = normalizeMatchKey(subStem);
    const subIsSample = isSamplePath(subRelPath);
    const subScopeDir = getEffectiveScopeDir(subRelPath);

    // Single-video torrent: all valid non-sample subtitles belong to the movie
    if (videoInfos.length === 1) {
      if (subIsSample && !videoInfos[0].isSample) return -1;
      return 0;
    }

    const candidates = subIsSample
      ? videoInfos
      : videoInfos.filter((v) => !v.isSample);
    const pool = candidates.length > 0 ? candidates : videoInfos;

    // 1. Exact or prefix video-stem match (longest stem wins; prefer same directory scope)
    let bestStemMatch = null;
    for (const v of pool) {
      if (!v.stemLower) continue;
      let isPrefix = false;
      if (subStemLower === v.stemLower) {
        isPrefix = true;
      } else if (subStemLower.startsWith(v.stemLower)) {
        const nextChar = subStemLower[v.stemLower.length];
        if (/[\s._\-\[\(\+]/.test(nextChar)) {
          isPrefix = true;
        }
      } else if (v.stemKey && (subStemKey === v.stemKey || subStemKey.startsWith(`${v.stemKey} `))) {
        isPrefix = true;
      }

      if (isPrefix) {
        const sameScope = v.dir === subScopeDir ? 1 : 0;
        const score = sameScope * 10000 + v.stemLower.length;
        if (!bestStemMatch || score > bestStemMatch.score) {
          bestStemMatch = { index: v.index, score };
        }
      }
    }
    if (bestStemMatch) return bestStemMatch.index;

    // 2. Per-episode subtitle subfolder match (e.g. Subs/Show.S01E01.1080p/2_English.srt)
    const dirSegments = subRelPath.split('/').slice(0, -1);
    let bestFolderMatch = null;
    for (let s = dirSegments.length - 1; s >= 0; s--) {
      const segKey = normalizeMatchKey(dirSegments[s]);
      if (!segKey || GENERIC_SUBS_DIR_RE.test(dirSegments[s])) continue;
      for (const v of pool) {
        if (v.stemKey && (segKey === v.stemKey || segKey.startsWith(`${v.stemKey} `) || v.stemKey.startsWith(`${segKey} `))) {
          const score = Math.min(segKey.length, v.stemKey.length);
          if (!bestFolderMatch || score > bestFolderMatch.score) {
            bestFolderMatch = { index: v.index, score };
          }
        }
      }
      if (bestFolderMatch) return bestFolderMatch.index;
    }

    // 3. Unique Season/Episode token match (S01E02 / 1x02)
    const subEpKey = extractSeasonEpisodeKey(subRelPath);
    if (subEpKey) {
      const epMatches = pool.filter((v) => v.epKey === subEpKey);
      if (epMatches.length === 1) {
        return epMatches[0].index;
      }
    }

    // 4. Directory-scoped fallback: exactly one non-sample video lives in this subtitle's effective directory
    const dirVideos = pool.filter((v) => v.dir === subScopeDir);
    if (dirVideos.length === 1) {
      return dirVideos[0].index;
    }

    return -1;
  };

  for (const sub of validSubs) {
    const vidIdx = findVideoIndexForSubtitle(sub);
    if (vidIdx === -1) continue;
    const videoInfo = videoInfos[vidIdx];
    const meta = inferSubtitleMetadata(sub, videoInfo.name);
    matched.get(vidIdx).push({
      file: sub,
      ...meta,
    });
  }

  // Sort English first, disambiguate duplicate labels, and enforce per-video cap
  for (const [vidIdx, entries] of matched.entries()) {
    entries.sort((a, b) => {
      const aEng = a.language === 'eng' ? 0 : 1;
      const bEng = b.language === 'eng' ? 0 : 1;
      if (aEng !== bEng) return aEng - bEng;

      if (a.language === b.language) {
        const aFlags = (a.isForced ? 2 : 0) + (a.isSdh ? 1 : 0);
        const bFlags = (b.isForced ? 2 : 0) + (b.isSdh ? 1 : 0);
        if (aFlags !== bFlags) return aFlags - bFlags;
      }

      const aUnd = a.language === 'und' ? 1 : 0;
      const bUnd = b.language === 'und' ? 1 : 0;
      if (aUnd !== bUnd) return aUnd - bUnd;

      const labelCmp = a.label.localeCompare(b.label);
      if (labelCmp !== 0) return labelCmp;
      return a.relPath.localeCompare(b.relPath);
    });

    const capped = entries.slice(0, maxPerVideo);

    const seenLabelCounts = new Map();
    for (const entry of capped) {
      const key = entry.label.toLowerCase();
      const count = (seenLabelCounts.get(key) || 0) + 1;
      seenLabelCounts.set(key, count);
      if (count > 1) {
        entry.label = `${entry.label} ${count}`.slice(0, 60);
      }
    }

    matched.set(vidIdx, capped);
  }

  return matched;
}

/**
 * Streams matched bundled subtitle files from an active WebTorrent instance into bounded RAM buffers,
 * decodes text encoding, converts to WebVTT, uploads to GCS (.subtitles/), and attaches them to mediaItem.
 * Each subtitle failure is isolated and non-fatal so a corrupt .srt never breaks a video download.
 */
export async function ingestBundledSubtitlesForMedia({
  torrent,
  chunkStore,
  mediaItem,
  matchedSubtitles = [],
  plannedSequence = null,
  subPlanIndices = null,
  signal = null,
  onStatus = null,
  onAbortController = null,
  shouldStop = null,
  saveSubtitleFn = saveCustomSubtitle,
  maxBytes = MAX_BUNDLED_SUBTITLE_BYTES,
  stallTimeoutMs = 45000,
} = {}) {
  const imported = [];
  const skipped = [];
  const failed = [];

  if (!torrent || !chunkStore || !mediaItem || !Array.isArray(matchedSubtitles) || matchedSubtitles.length === 0) {
    return { imported, skipped, failed, mediaItem };
  }

  let currentItem = mediaItem;
  const sequence = Array.isArray(plannedSequence) && plannedSequence.length > 0
    ? plannedSequence
    : matchedSubtitles.map((entry) => entry.file);

  const evictSubRangeSafely = (file, keepSet) => {
    if (!file || !chunkStore) return;
    try {
      const range = getFilePieceRange(file, torrent.pieceLength);
      if (!range.empty) {
        chunkStore.evictRange(range.startPiece, range.endPiece, keepSet);
      }
    } catch (_) {}
  };

  for (let si = 0; si < matchedSubtitles.length; si++) {
    const subEntry = matchedSubtitles[si];
    const planIdx = Array.isArray(subPlanIndices) && typeof subPlanIndices[si] === 'number'
      ? subPlanIndices[si]
      : si;
    const keepAfterSub = computeSharedBoundaryPieces(sequence, planIdx, torrent.pieceLength);

    if (signal?.aborted || shouldStop?.()) {
      break;
    }

    const existingSubs = Array.isArray(currentItem?.custom_subtitles) ? currentItem.custom_subtitles : [];
    if (existingSubs.some((s) => s.id === subEntry.id)) {
      skipped.push(subEntry);
      evictSubRangeSafely(subEntry.file, keepAfterSub);
      continue;
    }

    onStatus?.({
      index: si + 1,
      total: matchedSubtitles.length,
      entry: subEntry,
    });

    const subAbortController = new AbortController();
    const onParentAbort = () => subAbortController.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) subAbortController.abort(signal.reason);
      else signal.addEventListener('abort', onParentAbort, { once: true });
    }
    onAbortController?.(subAbortController);

    try {
      const collector = createBoundedBufferWritable(maxBytes);
      await streamTorrentFileToWritable({
        torrent,
        file: subEntry.file,
        chunkStore,
        writeStream: collector.stream,
        keepPiecesAfterFile: keepAfterSub,
        signal: subAbortController.signal,
        stallTimeoutMs,
      });

      const rawBuffer = collector.getBuffer();
      const rawText = decodeSubtitleBuffer(rawBuffer);
      const saved = await saveSubtitleFn(currentItem, {
        id: subEntry.id,
        filename: subEntry.filename,
        label: subEntry.label,
        language: subEntry.language,
        content: rawText,
        appendCustomSuffix: false,
      });

      if (saved?.item) {
        currentItem = saved.item;
      } else if (saved?.track) {
        const prev = Array.isArray(currentItem.custom_subtitles) ? currentItem.custom_subtitles : [];
        currentItem = {
          ...currentItem,
          custom_subtitles: [...prev.filter((s) => s.id !== saved.track.id), saved.track],
        };
      }

      imported.push(saved?.track || subEntry);
      console.log(
        `[Subtitles] Imported bundled subtitle "${subEntry.label}" (${subEntry.language}) ` +
        `from "${subEntry.relPath}" for "${currentItem.title || currentItem.filename}"`
      );
    } catch (err) {
      evictSubRangeSafely(subEntry.file, keepAfterSub);
      failed.push({ entry: subEntry, error: err.message });
      console.warn(
        `[Subtitles] Skipped bundled subtitle "${subEntry.relPath}" ` +
        `for "${currentItem.title || currentItem.filename}": ${err.message}`
      );
    } finally {
      onAbortController?.(null);
      if (signal) {
        signal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  return { imported, skipped, failed, mediaItem: currentItem };
}

export default {
  SUBTITLE_EXTENSIONS,
  MAX_BUNDLED_SUBTITLE_BYTES,
  MAX_BUNDLED_SUBTITLES_PER_VIDEO,
  normalizeTorrentPath,
  getTorrentFilePath,
  getTorrentFileName,
  isSamplePath,
  isSupportedSubtitleFile,
  decodeSubtitleBuffer,
  createBoundedBufferWritable,
  computeBundledSubtitleId,
  inferSubtitleMetadata,
  matchTorrentSubtitlesToVideos,
  ingestBundledSubtitlesForMedia,
};
