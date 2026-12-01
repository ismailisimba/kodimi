import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildOriginalRemuxOptions,
  parseAudioTrackParam,
  parseAudioStreamsFromProbe,
  selectPreferredAudioTrackIndex,
  resolveEffectiveAudioTrackIndex,
  canonicalizeLanguageCode,
} from '../server/services/transcoder.js';
import { mediaDB } from '../server/db/database.js';
import {
  KodimiPlayer,
  selectClientAudioTrackIndex,
  formatAudioTrackShortCode,
  formatAudioTrackMeta,
  getAudioPrefScopeKey,
} from '../public/js/player.js';
import { api } from '../public/js/api.js?v=34';

function setupMockPlayerDom(t) {
  const createClassList = (initial = []) => {
    const set = new Set(initial);
    return {
      add: (...cls) => cls.forEach((c) => set.add(c)),
      remove: (...cls) => cls.forEach((c) => set.delete(c)),
      contains: (c) => set.has(c),
      toggle: (c, force) => {
        const shouldAdd = force !== undefined ? Boolean(force) : !set.has(c);
        if (shouldAdd) set.add(c);
        else set.delete(c);
        return shouldAdd;
      },
    };
  };

  const makeElement = (id = '', tagName = 'DIV', initialClasses = []) => {
    const listeners = new Map();
    const attrs = new Map();
    return {
      id,
      tagName,
      style: { display: '' },
      dataset: {},
      textContent: '',
      innerHTML: '',
      title: '',
      value: '1',
      src: '',
      alt: '',
      classList: createClassList(initialClasses),
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      contains() {
        return false;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatchEvent(type, payload = {}) {
        const fns = listeners.get(type) || [];
        for (const fn of fns) {
          fn({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...payload });
        }
      },
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      appendChild() {},
      remove() {},
      removeAttribute(attr) {
        attrs.delete(attr);
        if (attr === 'src') this.src = '';
      },
      focus() {},
      getBoundingClientRect() {
        return { left: 0, width: 1000 };
      },
    };
  };

  const elements = new Map();
  const getOrMake = (id) => {
    if (!elements.has(id)) {
      const initialCls = id === 'player-container' ? ['player-hidden'] : [];
      elements.set(id, makeElement(id, 'DIV', initialCls));
    }
    return elements.get(id);
  };

  const video = makeElement('player-video', 'VIDEO');
  video.currentTime = 0;
  video.duration = NaN;
  video.paused = true;
  video.ended = false;
  video.readyState = 4;
  video.playbackRate = 1;
  video.volume = 1;
  video.muted = false;
  video.error = null;
  video.buffered = { length: 0, end: () => 0 };
  video.canPlayType = (mime) => (mime.includes('av01') || mime.includes('hvc1') ? 'probably' : '');
  video.load = () => {};
  video.play = () => {
    video.paused = false;
    video.ended = false;
    return Promise.resolve();
  };
  video.pause = () => {
    video.paused = true;
  };
  elements.set('player-video', video);

  const loaderText = makeElement('player-loader-text', 'SPAN');
  const storageMap = new Map();

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevStorage = globalThis.localStorage;
  const prevSessionStorage = globalThis.sessionStorage;
  const prevCustomEvent = globalThis.CustomEvent;

  globalThis.document = {
    body: { style: {} },
    visibilityState: 'visible',
    fullscreenElement: null,
    getElementById: (id) => (id === 'kodimi-sub-track' ? null : getOrMake(id)),
    querySelector: (sel) => (sel === '.player-loader-text' ? loaderText : makeElement()),
    createElement: (tag) => makeElement('', tag.toUpperCase()),
    addEventListener() {},
    exitFullscreen: () => Promise.resolve(),
  };

  globalThis.window = {
    location: { protocol: 'https:' },
    addEventListener() {},
    dispatchEvent() {},
  };

  globalThis.localStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k),
  };

  globalThis.sessionStorage = {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  };

  if (typeof globalThis.CustomEvent === 'undefined') {
    globalThis.CustomEvent = class CustomEvent {
      constructor(type, opts = {}) {
        this.type = type;
        this.detail = opts.detail;
      }
    };
  }

  t.after(() => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.localStorage = prevStorage;
    globalThis.sessionStorage = prevSessionStorage;
    globalThis.CustomEvent = prevCustomEvent;
  });

  return { elements, video, loaderText, storageMap };
}

test('parseAudioStreamsFromProbe and selectPreferredAudioTrackIndex resolve Trinity (Russian/Ukrainian/English) to English', () => {
  const trinityProbeStreams = [
    { index: 0, codec_type: 'video', codec_name: 'h264' },
    {
      index: 1,
      codec_type: 'audio',
      codec_name: 'eac3',
      channels: 6,
      channel_layout: '5.1(side)',
      tags: { language: 'rus', title: 'Russian' },
      disposition: { default: 1, original: 0, comment: 0, visual_impaired: 0 },
    },
    {
      index: 2,
      codec_type: 'audio',
      codec_name: 'eac3',
      channels: 6,
      channel_layout: '5.1(side)',
      tags: { language: 'ukr', title: 'Ukrainian' },
      disposition: { default: 0, original: 0, comment: 0, visual_impaired: 0 },
    },
    {
      index: 3,
      codec_type: 'audio',
      codec_name: 'eac3',
      channels: 6,
      channel_layout: '5.1(side)',
      tags: { language: 'eng', title: 'English' },
      disposition: { default: 0, original: 0, comment: 0, visual_impaired: 0 },
    },
  ];

  const tracks = parseAudioStreamsFromProbe(trinityProbeStreams);
  assert.equal(tracks.length, 3);
  assert.deepEqual(
    tracks.map((t) => ({
      trackIndex: t.trackIndex,
      language: t.language,
      label: t.label,
      channelLayout: t.channelLayout,
      isDefault: t.isDefault,
    })),
    [
      { trackIndex: 0, language: 'rus', label: 'Russian', channelLayout: '5.1', isDefault: true },
      { trackIndex: 1, language: 'ukr', label: 'Ukrainian', channelLayout: '5.1', isDefault: false },
      { trackIndex: 2, language: 'eng', label: 'English', channelLayout: '5.1', isDefault: false },
    ]
  );

  // Default preference ('eng') selects Track 2 (English) instead of Track 0 (Russian default)
  assert.equal(selectPreferredAudioTrackIndex(tracks, 'eng'), 2);
  assert.equal(selectPreferredAudioTrackIndex(tracks, 'en'), 2);
  assert.equal(selectPreferredAudioTrackIndex(tracks, 'rus'), 0);
  assert.equal(selectPreferredAudioTrackIndex(tracks, 'uk'), 1);

  // Out-of-bounds requested track falls back safely to English instead of muting stream
  assert.equal(resolveEffectiveAudioTrackIndex(9, tracks, 'eng'), 2);
  assert.equal(resolveEffectiveAudioTrackIndex(1, tracks, 'eng'), 1);
  assert.equal(resolveEffectiveAudioTrackIndex(null, tracks, 'eng'), 2);
});

test('selectPreferredAudioTrackIndex avoids commentary/audio-description tracks and preserves container default for non-English titles', () => {
  const mixedEnglishTracks = parseAudioStreamsFromProbe([
    {
      codec_type: 'audio',
      codec_name: 'eac3',
      channels: 2,
      tags: { language: 'eng', title: 'English (Audio Description)' },
      disposition: { default: 1, visual_impaired: 1 },
    },
    {
      codec_type: 'audio',
      codec_name: 'aac',
      channels: 2,
      tags: { language: 'eng', title: 'Director Commentary' },
      disposition: { comment: 1 },
    },
    {
      codec_type: 'audio',
      codec_name: 'eac3',
      channels: 6,
      channel_layout: '5.1(side)',
      tags: { language: 'eng', title: 'English' },
      disposition: { original: 1 },
    },
  ]);

  assert.equal(mixedEnglishTracks[0].isAudioDescription, true);
  assert.equal(mixedEnglishTracks[1].isCommentary, true);
  assert.equal(mixedEnglishTracks[2].isOriginal, true);
  assert.equal(selectPreferredAudioTrackIndex(mixedEnglishTracks, 'eng'), 2);

  // Non-English-only anime (Japanese main + Japanese commentary) -> picks main track 0
  const animeTracks = parseAudioStreamsFromProbe([
    {
      codec_type: 'audio',
      codec_name: 'aac',
      channels: 2,
      tags: { language: 'jpn', title: 'Japanese' },
      disposition: { default: 1 },
    },
    {
      codec_type: 'audio',
      codec_name: 'aac',
      channels: 2,
      tags: { language: 'jpn', title: 'Cast Commentary' },
      disposition: { comment: 1 },
    },
  ]);
  assert.equal(selectPreferredAudioTrackIndex(animeTracks, 'eng'), 0);

  // parseAudioTrackParam & canonicalizeLanguageCode validation
  assert.equal(parseAudioTrackParam(undefined), null);
  assert.equal(parseAudioTrackParam('auto'), null);
  assert.equal(parseAudioTrackParam('-1'), null);
  assert.equal(parseAudioTrackParam('0;evil'), null);
  assert.equal(parseAudioTrackParam('99'), null);
  assert.equal(parseAudioTrackParam('0'), 0);
  assert.equal(parseAudioTrackParam('2'), 2);
  assert.equal(canonicalizeLanguageCode('en-US'), 'eng');
  assert.equal(canonicalizeLanguageCode('uk'), 'ukr');
});

test('FFmpeg remux with audioTrackIndex=2 outputs English track audio instead of Russian track 0 (including mid-GOP seek)', async () => {
  const { spawnSync } = await import('node:child_process');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodimi-multiaudio-vol-'));
  const srcMkv = path.join(tmpDir, 'trinity_vol.mkv');
  const outTrack0 = path.join(tmpDir, 'out_rus.mp4');
  const outTrack1 = path.join(tmpDir, 'out_ukr.mp4');
  const outTrack2 = path.join(tmpDir, 'out_eng.mp4');
  const outTrack2Seek = path.join(tmpDir, 'out_eng_seek.mp4');

  try {
    // Build a 3-second MKV with 3 distinct audio tracks (FFmpeg sine default is ~-21 dB RMS):
    // Track 0 (rus, default): -40 dB (~-61 dB) | Track 1 (ukr): -15 dB (~-36 dB) | Track 2 (eng): +12 dB (~-9 dB)
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x180:rate=24',
        '-f', 'lavfi', '-i', 'sine=frequency=330:duration=3:sample_rate=48000',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3:sample_rate=48000',
        '-f', 'lavfi', '-i', 'sine=frequency=880:duration=3:sample_rate=48000',
        '-filter_complex', '[1:a]volume=-40dB[a0];[2:a]volume=-15dB[a1];[3:a]volume=+12dB[a2]',
        '-map', '0:v:0',
        '-map', '[a0]',
        '-map', '[a1]',
        '-map', '[a2]',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '24',
        '-c:a', 'aac', '-b:a', '96k',
        '-metadata:s:a:0', 'language=rus',
        '-metadata:s:a:0', 'title=Russian',
        '-disposition:a:0', 'default',
        '-metadata:s:a:1', 'language=ukr',
        '-metadata:s:a:1', 'title=Ukrainian',
        '-disposition:a:1', '0',
        '-metadata:s:a:2', 'language=eng',
        '-metadata:s:a:2', 'title=English',
        '-disposition:a:2', '0',
        srcMkv,
      ],
      { timeout: 30000 }
    );

    // Probe generated multi-audio MKV and verify smart selection picks track 2 (English)
    const probeJson = JSON.parse(
      execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', srcMkv], {
        encoding: 'utf8',
        timeout: 15000,
      })
    );
    const parsedTracks = parseAudioStreamsFromProbe(probeJson.streams);
    assert.equal(parsedTracks.length, 3);
    assert.equal(selectPreferredAudioTrackIndex(parsedTracks, 'eng'), 2);

    const runRemux = (idx, startSec, outFile) => {
      const opts = buildOriginalRemuxOptions(startSec, { audioTrackIndex: idx });
      assert.ok(opts.outputOptions.includes(`0:a:${idx}?`));
      const seekArgs = startSec > 0 ? ['-ss', String(startSec)] : [];
      execFileSync(
        'ffmpeg',
        ['-y', '-hide_banner', '-loglevel', 'error', ...opts.inputOptions, ...seekArgs, '-i', srcMkv, ...opts.outputOptions, '-f', 'mp4', outFile],
        { timeout: 20000 }
      );
    };

    runRemux(0, 0, outTrack0);
    runRemux(1, 0, outTrack1);
    runRemux(2, 0, outTrack2);
    runRemux(2, 1.3, outTrack2Seek);

    const getMeanVolumeDb = (filePath) => {
      const proc = spawnSync('ffmpeg', ['-hide_banner', '-i', filePath, '-af', 'volumedetect', '-f', 'null', '-'], {
        encoding: 'utf8',
        timeout: 15000,
      });
      const match = String(proc.stderr || '').match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/);
      assert.ok(match, `Expected volumedetect mean_volume in stderr for ${filePath}`);
      return parseFloat(match[1]);
    };

    const rusDb = getMeanVolumeDb(outTrack0);
    const ukrDb = getMeanVolumeDb(outTrack1);
    const engDb = getMeanVolumeDb(outTrack2);
    const engSeekDb = getMeanVolumeDb(outTrack2Seek);
    assert.ok(rusDb < -50, `Track 0 (Russian) should be quiet (~-61 dB), got ${rusDb} dB`);
    assert.ok(ukrDb > -45 && ukrDb < -25, `Track 1 (Ukrainian) should be medium (~-36 dB), got ${ukrDb} dB`);
    assert.ok(engDb > -15, `Track 2 (English) should be loud (~-9 dB), got ${engDb} dB`);
    assert.ok(engSeekDb > -15, `Seeked Track 2 (English) should remain loud (~-9 dB), got ${engSeekDb} dB`);
    assert.ok(engDb - ukrDb > 18 && ukrDb - rusDb > 18, `Expected distinct separation across all 3 tracks (rus=${rusDb}, ukr=${ukrDb}, eng=${engDb})`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mediaDB.upsert preserves cached audio_tracks across partial AI metadata re-tags', async () => {
  const testId = '__test_preserve_audio_tracks__';
  try {
    await mediaDB.upsert({
      id: testId,
      title: 'Trinity S01E01',
      type: 'series',
      series_name: 'Trinity',
      gcs_path: '__test_trinity_audio__.mkv',
      audio_tracks: [
        { trackIndex: 0, language: 'rus', label: 'Russian', codec: 'eac3', channels: 6, channelLayout: '5.1', isDefault: true },
        { trackIndex: 1, language: 'ukr', label: 'Ukrainian', codec: 'eac3', channels: 6, channelLayout: '5.1', isDefault: false },
        { trackIndex: 2, language: 'eng', label: 'English', codec: 'eac3', channels: 6, channelLayout: '5.1', isDefault: false },
      ],
    });

    await mediaDB.upsert({
      id: testId,
      title: 'Trinity S01E01: The Boat Comes First',
      type: 'series',
      series_name: 'Trinity',
      gcs_path: '__test_trinity_audio__.mkv',
      genres: ['Thriller'],
    });

    const saved = mediaDB.getById(testId);
    assert.equal(saved.audio_tracks.length, 3);
    assert.equal(saved.audio_tracks[2].language, 'eng');
  } finally {
    await mediaDB.delete(testId);
  }
});

test('KodimiPlayer hides audio control for single-audio titles, defaults Trinity to English, switches mid-playback, and carries preference across episodes', async (t) => {
  const { elements, video } = setupMockPlayerDom(t);

  const trinityTracks = [
    { trackIndex: 0, language: 'rus', label: 'Russian', codec: 'eac3', channels: 6, channelLayout: '5.1', isDefault: true },
    { trackIndex: 1, language: 'ukr', label: 'Ukrainian', codec: 'eac3', channels: 6, channelLayout: '5.1', isDefault: false },
    { trackIndex: 2, language: 'eng', label: 'English', codec: 'eac3', channels: 6, channelLayout: '5.1', isDefault: false },
  ];

  assert.equal(formatAudioTrackShortCode(trinityTracks[2]), 'ENG');
  assert.equal(formatAudioTrackMeta(trinityTracks[0]), '5.1 • EAC3 • Default');
  assert.equal(formatAudioTrackMeta(trinityTracks[2]), '5.1 • EAC3');
  assert.equal(selectClientAudioTrackIndex(trinityTracks), 2);
  assert.equal(getAudioPrefScopeKey({ id: 'ep1', type: 'series', series_name: 'Trinity' }), 'series:trinity');

  const origGetSubTracks = api.getSubtitleTracks;
  const origGetAudioTracks = api.getAudioTracks;
  const origGetSeasons = api.getSeriesSeasons;
  const origSaveProgress = api.saveProgress;

  api.getSubtitleTracks = async () => ({ tracks: [] });
  api.getAudioTracks = async (id) => {
    if (id === 'single_audio_movie') {
      return { tracks: [{ trackIndex: 0, language: 'eng', label: 'English', codec: 'aac', channels: 2, channelLayout: 'Stereo', isDefault: true }], defaultTrackIndex: 0 };
    }
    return { tracks: trinityTracks, defaultTrackIndex: 2 };
  };
  api.getSeriesSeasons = async () => ({
    series: { series_name: 'Trinity' },
    seasonNumbers: [1],
    seasons: {
      1: [
        { id: 'trinity_ep1', title: 'Trinity S01E01: The Boat Comes First', type: 'series', series_name: 'Trinity', season: 1, episode: 1, duration: 2097, audio_tracks: trinityTracks },
        { id: 'trinity_ep2', title: 'Trinity S01E02: Follow the Code', type: 'series', series_name: 'Trinity', season: 1, episode: 2, duration: 2165, audio_tracks: trinityTracks },
      ],
    },
  });
  api.saveProgress = async () => ({ success: true });

  t.after(() => {
    api.getSubtitleTracks = origGetSubTracks;
    api.getAudioTracks = origGetAudioTracks;
    api.getSeriesSeasons = origGetSeasons;
    api.saveProgress = origSaveProgress;
  });

  const player = new KodimiPlayer();
  t.after(() => {
    player.cancelPendingTimers();
    player.stopPlaybackSyncLoop();
    if (player.progressInterval) clearInterval(player.progressInterval);
  });

  // 1. Single-audio movie -> audio switcher stays hidden
  player.open({ id: 'single_audio_movie', title: 'Solo Audio Film', type: 'movie', duration: 5400 }, 0);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(elements.get('player-audio-wrapper').style.display, 'none');

  // 2. Unprobed Trinity episode -> initial stream includes audioLang=eng, probe reveals switcher without forcing reload
  player.open({ id: 'trinity_unprobed', title: 'Trinity S01E01', type: 'series', series_name: 'Trinity', season: 1, episode: 1, duration: 2097 }, 0);
  const initialSrc = video.src;
  assert.ok(initialSrc.includes('audioLang=eng'), `Unprobed stream should request audioLang=eng, got ${initialSrc}`);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(player.selectedAudioTrack, 2);
  assert.equal(elements.get('player-audio-wrapper').style.display, 'block');
  assert.equal(elements.get('player-audio-label').textContent, 'ENG');
  assert.equal(video.src, initialSrc, 'Should not needlessly reload stream when server already matched English');

  // 3. Cached Trinity S01E01 -> immediately starts with explicit &audio=2 (English!)
  player.open(
    { id: 'trinity_ep1', title: 'Trinity S01E01: The Boat Comes First', type: 'series', series_name: 'Trinity', season: 1, episode: 1, duration: 2097, audio_tracks: trinityTracks },
    0
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(video.src.includes('audio=2'), `Expected cached Trinity S01E01 to immediately request audio=2 (English), got ${video.src}`);
  assert.equal(elements.get('player-audio-label').textContent, 'ENG');

  // 4. Advance to 425.5s, switch to Ukrainian (track 1) -> reloads at time=425.50&audio=1
  video.paused = false;
  video.currentTime = 425.5;
  video.dispatchEvent('playing');
  video.dispatchEvent('timeupdate');

  player.setAudioTrack(1);
  assert.equal(player.selectedAudioTrack, 1);
  assert.equal(elements.get('player-audio-label').textContent, 'UKR');
  assert.ok(video.src.includes('time=425.50'), `Expected mid-playback audio switch to preserve timestamp, got ${video.src}`);
  assert.ok(video.src.includes('audio=1'), `Expected mid-playback audio switch to map audio=1, got ${video.src}`);

  // 5. Switch quality to 720p -> preserves audio=1
  player.changeQuality('720p');
  assert.ok(video.src.includes('quality=720p') && video.src.includes('audio=1'), `Quality switch must preserve audio=1, got ${video.src}`);

  // 6. Switch back to direct raw mode, then switch audio to Russian (0) -> switches off direct to original AAC remux
  player.changeQuality('direct');
  assert.equal(player.selectedQuality, 'direct');
  player.setAudioTrack(0);
  assert.equal(player.selectedQuality, 'original', 'Switching audio track from direct mode must fall back to original AAC remux');
  assert.ok(video.src.includes('audio=0'), `Expected audio=0 after switching to Russian, got ${video.src}`);

  // 7. Autoplay transition to Trinity S01E02 -> carries Russian preference for Trinity!
  player.playNextEpisode();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(player.currentMedia.id, 'trinity_ep2');
  assert.equal(player.selectedAudioTrack, 0, 'Autoplay next episode should preserve user-chosen Russian track for Trinity');
  assert.ok(video.src.includes('audio=0'), `Next episode URL should carry audio=0, got ${video.src}`);

  // 8. Opening a DIFFERENT multi-audio series still defaults to English!
  player.open(
    { id: 'other_show_ep1', title: 'Other Show S01E01', type: 'series', series_name: 'Other Show', season: 1, episode: 1, duration: 2400, audio_tracks: trinityTracks },
    0
  );
  assert.equal(player.selectedAudioTrack, 2, 'A different series should still default to English');
  assert.ok(video.src.includes('audio=2'), `Other series should request audio=2, got ${video.src}`);
});
