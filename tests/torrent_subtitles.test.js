import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import WebTorrent from 'webtorrent';

import {
  MAX_BUNDLED_SUBTITLES_PER_VIDEO,
  isSupportedSubtitleFile,
  decodeSubtitleBuffer,
  createBoundedBufferWritable,
  computeBundledSubtitleId,
  inferSubtitleMetadata,
  matchTorrentSubtitlesToVideos,
  ingestBundledSubtitlesForMedia,
} from '../server/services/torrentSubtitles.js';
import {
  EvictingChunkStore,
  computeSharedBoundaryPieces,
  streamTorrentFileToWritable,
} from '../server/services/torrentStream.js';
import { saveCustomSubtitle } from '../server/services/transcoder.js';

function createMockBucketAndDb(initialItem) {
  const savedObjects = new Map();
  const bucket = {
    file: (key) => ({
      save: async (buf, opts) => {
        savedObjects.set(key, {
          text: Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf),
          opts,
        });
      },
    }),
  };

  const store = new Map();
  store.set(initialItem.id, { ...initialItem });
  const mediaDb = {
    getById: (id) => store.get(id) || null,
    upsert: async (doc) => {
      const next = { ...doc };
      store.set(next.id, next);
      return next;
    },
  };

  return { bucket, mediaDb, savedObjects, store };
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

test('decodeSubtitleBuffer handles UTF-8, UTF-8 BOM, UTF-16 LE/BE, and Windows-1252', () => {
  const utf8Text = '1\n00:00:01,000 --> 00:00:03,000\n功夫 — Kung Fu Hustle!\n';
  assert.equal(decodeSubtitleBuffer(Buffer.from(utf8Text, 'utf8')), utf8Text);

  const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(utf8Text, 'utf8')]);
  assert.equal(decodeSubtitleBuffer(utf8Bom), utf8Text);

  const asciiSrt = '1\n00:00:02,000 --> 00:00:04,500\nHello from UTF-16!\n';
  const utf16LeBom = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(asciiSrt, 'utf16le')]);
  assert.equal(decodeSubtitleBuffer(utf16LeBom), asciiSrt);

  // BOM-less UTF-16 LE
  assert.equal(decodeSubtitleBuffer(Buffer.from(asciiSrt, 'utf16le')), asciiSrt);

  // UTF-16 BE with BOM
  const lePayload = Buffer.from(asciiSrt, 'utf16le');
  const bePayload = Buffer.alloc(lePayload.length);
  for (let i = 0; i < lePayload.length; i += 2) {
    bePayload[i] = lePayload[i + 1];
    bePayload[i + 1] = lePayload[i];
  }
  const utf16BeBom = Buffer.concat([Buffer.from([0xfe, 0xff]), bePayload]);
  assert.equal(decodeSubtitleBuffer(utf16BeBom), asciiSrt);

  // Windows-1252 (invalid UTF-8 bytes: 0x93/0x94 smart quotes, 0xEB = ë, 0xE9 = é)
  const win1252Bytes = Buffer.from([
    ...Buffer.from('1\n00:00:05,000 --> 00:00:08,000\n', 'ascii'),
    0x93, ...Buffer.from('Caf', 'ascii'), 0xe9, 0x20, ...Buffer.from('Belgi', 'ascii'), 0xeb, 0x94,
  ]);
  const decodedWin = decodeSubtitleBuffer(win1252Bytes);
  assert.ok(decodedWin.includes('Café Belgi'), `Expected decoded Windows-1252 accents, got: ${decodedWin}`);
  assert.ok(decodedWin.includes('België'), `Expected ë in Windows-1252 text, got: ${decodedWin}`);
  assert.ok(!decodedWin.includes('\uFFFD'), 'Should not contain replacement characters');
});

test('inferSubtitleMetadata parses languages, regions, modifiers, and avoids title false positives', () => {
  // Real Kung Fu Hustle torrent filenames
  const en = inferSubtitleMetadata(
    'Kung Fu Hustle (2004) 1080p x264 DD5.1 EN NL Subs [Asian Torrenz]/Kung Fu Hustle 2004 1080p x264 EN.srt',
    'Kung Fu Hustle 2004 1080p x264.mkv'
  );
  assert.equal(en.language, 'eng');
  assert.equal(en.label, 'English');

  const nl = inferSubtitleMetadata(
    'Kung Fu Hustle (2004) 1080p x264 DD5.1 EN NL Subs [Asian Torrenz]/Kung Fu Hustle 2004 1080p x264 NL.srt',
    'Kung Fu Hustle 2004 1080p x264.mkv'
  );
  assert.equal(nl.language, 'nld');
  assert.equal(nl.label, 'Dutch');

  // RARBG-style Subs folder + SDH / HI / Forced / Hindi distinction
  const rarbgSdh = inferSubtitleMetadata('Movie/Subs/3_Eng_SDH.srt', 'Movie.2024.1080p.mkv');
  assert.equal(rarbgSdh.language, 'eng');
  assert.equal(rarbgSdh.label, 'English (SDH)');

  const engHi = inferSubtitleMetadata('Movie/Subs/4_English_HI.srt', 'Movie.2024.1080p.mkv');
  assert.equal(engHi.language, 'eng');
  assert.equal(engHi.label, 'English (SDH)');

  const hindi = inferSubtitleMetadata('Movie/Movie.2024.1080p.hi.srt', 'Movie.2024.1080p.mkv');
  assert.equal(hindi.language, 'hin');
  assert.equal(hindi.label, 'Hindi');

  // Regional tags & clean single-parentheses modifier formatting
  const ptBrSdh = inferSubtitleMetadata('Movie/Movie.2024.pt-BR.sdh.srt', 'Movie.2024.mkv');
  assert.equal(ptBrSdh.language, 'por');
  assert.equal(ptBrSdh.label, 'Portuguese (Brazil, SDH)');

  const zhHans = inferSubtitleMetadata('Movie/Movie.2024.zh-Hans.srt', 'Movie.2024.mkv');
  assert.equal(zhHans.language, 'zho');
  assert.equal(zhHans.label, 'Chinese (Simplified)');

  const esLatForced = inferSubtitleMetadata('Movie/Movie.2024.es-419.forced.srt', 'Movie.2024.mkv');
  assert.equal(esLatForced.language, 'spa');
  assert.equal(esLatForced.label, 'Spanish (Latin America, Forced)');

  // False-positive movie-title guards ("It", "No", torrent root folder containing "EN NL")
  const itCrowd = inferSubtitleMetadata('Show/The.It.Crowd.S01E01.srt', 'The.It.Crowd.S01E01.mkv');
  assert.equal(itCrowd.language, 'und');
  assert.equal(itCrowd.label, 'Subtitle');

  const noCountry = inferSubtitleMetadata('Movie/No.Country.For.Old.Men.2007.1080p.srt', 'No.Country.For.Old.Men.2007.1080p.mkv');
  assert.equal(noCountry.language, 'und');
  assert.equal(noCountry.label, 'Subtitle');

  const rootWithLangHint = inferSubtitleMetadata(
    'Kung Fu Hustle (2004) 1080p EN NL Subs/Kung Fu Hustle 2004 1080p.srt',
    'Kung Fu Hustle 2004 1080p.mkv'
  );
  assert.equal(rootWithLangHint.language, 'und');
  assert.equal(rootWithLangHint.label, 'Subtitle');

  // Nested language folder inside Subs/
  const nestedLangDir = inferSubtitleMetadata('MovieRoot/Subs/Dutch/movie.srt', 'Movie.2024.mkv');
  assert.equal(nestedLangDir.language, 'nld');
  assert.equal(nestedLangDir.label, 'Dutch');

  // Deterministic ID ignores Windows vs POSIX slash differences and case
  assert.equal(
    computeBundledSubtitleId('Root\\Subs\\2_English.srt'),
    computeBundledSubtitleId('root/subs/2_english.srt')
  );
});

test('matchTorrentSubtitlesToVideos matches single movies, season packs, trilogy folders, and enforces 30-track cap', () => {
  // 1. Single movie with Kung Fu Hustle layout + sample exclusion
  const singleVideos = [
    { name: 'Kung Fu Hustle 2004 1080p x264.mkv', path: 'KFH/Kung Fu Hustle 2004 1080p x264.mkv', length: 1_700_000_000 },
  ];
  const singleSubs = [
    { name: 'Kung Fu Hustle 2004 1080p x264 NL.srt', path: 'KFH/Kung Fu Hustle 2004 1080p x264 NL.srt', length: 42566 },
    { name: 'Kung Fu Hustle 2004 1080p x264 EN.srt', path: 'KFH/Kung Fu Hustle 2004 1080p x264 EN.srt', length: 42312 },
    { name: 'sample.srt', path: 'KFH/Sample/sample.srt', length: 1200 },
    { name: 'ASIAN TORRENZ.txt', path: 'KFH/ASIAN TORRENZ.txt', length: 424 },
  ];
  const singleMatched = matchTorrentSubtitlesToVideos(singleVideos, singleSubs);
  const kfhSubs = singleMatched.get(0);
  assert.equal(kfhSubs.length, 2);
  assert.equal(kfhSubs[0].label, 'English', 'English should be sorted first');
  assert.equal(kfhSubs[1].label, 'Dutch');

  // 2. Multi-episode season pack with RARBG Subs/<episode-stem>/ + SxxExx matching + duplicate disambiguation
  const epVideos = [
    { name: 'Show.S01E01.1080p.mkv', path: 'Show.S01/Show.S01E01.1080p.mkv', length: 900_000_000 },
    { name: 'Show.S01E02.1080p.mkv', path: 'Show.S01/Show.S01E02.1080p.mkv', length: 910_000_000 },
  ];
  const epSubs = [
    { name: '2_English.srt', path: 'Show.S01/Subs/Show.S01E01.1080p/2_English.srt', length: 30000 },
    { name: '3_English.srt', path: 'Show.S01/Subs/Show.S01E01.1080p/3_English.srt', length: 35000 },
    { name: 'Show.S01E02.French.srt', path: 'Show.S01/Subs/Show.S01E02.French.srt', length: 28000 },
    { name: 'unrelated_global.srt', path: 'Show.S01/Subs/unrelated_global.srt', length: 10000 },
  ];
  const epMatched = matchTorrentSubtitlesToVideos(epVideos, epSubs);
  assert.equal(epMatched.get(0).length, 2);
  assert.deepEqual(epMatched.get(0).map((s) => s.label), ['English', 'English 2']);
  assert.equal(epMatched.get(1).length, 1);
  assert.equal(epMatched.get(1)[0].label, 'French');

  // 3. Trilogy pack with one video per subfolder
  const trilogyVideos = [
    { name: 'film1.mkv', path: 'Trilogy/Part 1/film1.mkv', length: 1_000_000_000 },
    { name: 'film2.mkv', path: 'Trilogy/Part 2/film2.mkv', length: 1_000_000_000 },
  ];
  const trilogySubs = [
    { name: 'English.srt', path: 'Trilogy/Part 1/Subs/English.srt', length: 40000 },
    { name: 'Spanish.srt', path: 'Trilogy/Part 2/Subs/Spanish.srt', length: 41000 },
  ];
  const trilogyMatched = matchTorrentSubtitlesToVideos(trilogyVideos, trilogySubs);
  assert.equal(trilogyMatched.get(0).length, 1);
  assert.equal(trilogyMatched.get(0)[0].label, 'English');
  assert.equal(trilogyMatched.get(1).length, 1);
  assert.equal(trilogyMatched.get(1)[0].label, 'Spanish');

  // 4. Cap at 30 subtitles per video, preserving English at index 0
  const manySubs = [];
  for (let i = 1; i <= 40; i++) {
    manySubs.push({
      name: `${String(i).padStart(2, '0')}_French.srt`,
      path: `BigMovie/Subs/${String(i).padStart(2, '0')}_French.srt`,
      length: 25000,
    });
  }
  manySubs.push({
    name: '99_English.srt',
    path: 'BigMovie/Subs/99_English.srt',
    length: 26000,
  });
  const capped = matchTorrentSubtitlesToVideos(
    [{ name: 'BigMovie.mkv', path: 'BigMovie/BigMovie.mkv', length: 2_000_000_000 }],
    manySubs
  ).get(0);
  assert.equal(capped.length, MAX_BUNDLED_SUBTITLES_PER_VIDEO);
  assert.equal(capped[0].language, 'eng');
  assert.equal(capped[0].label, 'English');

  // 5. Rejects oversized or unsupported files
  assert.equal(isSupportedSubtitleFile({ name: 'huge.srt', length: 20 * 1024 * 1024 }), false);
  assert.equal(isSupportedSubtitleFile({ name: 'bitmap.sub', length: 50000 }), false);
  assert.equal(isSupportedSubtitleFile({ name: 'empty.srt', length: 0 }), false);
});

test('saveCustomSubtitle preserves sequential multi-track saves and deduplicates deterministic IDs', async () => {
  const initialItem = {
    id: 'media_seq_test_1',
    title: 'Kung Fu Hustle',
    gcs_path: 'Kung Fu Hustle 2004 1080p x264.mkv',
    custom_subtitles: [],
  };
  const { bucket, mediaDb, savedObjects } = createMockBucketAndDb(initialItem);

  const srtEn = '1\n00:00:01,000 --> 00:00:03,000\nWho is throwing handles?\n';
  const srtNl = '1\n00:00:01,000 --> 00:00:03,000\nWie gooit er handvatten?\n';

  // Intentionally pass the SAME stale initialItem object to both calls to prove no overwrite occurs
  const res1 = await saveCustomSubtitle(initialItem, {
    id: 'torrent_aaa111',
    filename: 'Kung Fu Hustle EN.srt',
    label: 'English',
    language: 'eng',
    content: srtEn,
    appendCustomSuffix: false,
    bucket,
    mediaDb,
    writeLocalCache: false,
  });

  const res2 = await saveCustomSubtitle(initialItem, {
    id: 'torrent_bbb222',
    filename: 'Kung Fu Hustle NL.srt',
    label: 'Dutch',
    language: 'nld',
    content: srtNl,
    appendCustomSuffix: false,
    bucket,
    mediaDb,
    writeLocalCache: false,
  });

  // Re-save same deterministic ID -> should update in place without duplicating
  await saveCustomSubtitle(initialItem, {
    id: 'torrent_aaa111',
    filename: 'Kung Fu Hustle EN.srt',
    label: 'English',
    language: 'eng',
    content: srtEn,
    appendCustomSuffix: false,
    bucket,
    mediaDb,
    writeLocalCache: false,
  });

  // Default manual upload still appends "(Custom)"
  const manual = await saveCustomSubtitle(initialItem, {
    filename: 'Spanish.srt',
    label: 'Spanish',
    language: 'spa',
    content: '1\n00:00:01,000 --> 00:00:02,000\nHola\n',
    bucket,
    mediaDb,
    writeLocalCache: false,
  });

  const finalItem = mediaDb.getById(initialItem.id);
  assert.equal(res1.track.label, 'English');
  assert.equal(res2.track.label, 'Dutch');
  assert.equal(manual.track.label, 'Spanish (Custom)');
  assert.equal(finalItem.custom_subtitles.length, 3, 'Should contain EN, NL, and manual Spanish without duplicates');
  assert.ok(savedObjects.has('.subtitles/media_seq_test_1_torrent_aaa111.vtt'));
  assert.ok(savedObjects.has('.subtitles/media_seq_test_1_torrent_bbb222.vtt'));
  assert.ok(savedObjects.get('.subtitles/media_seq_test_1_torrent_aaa111.vtt').text.includes('WEBVTT'));
});

test('createBoundedBufferWritable enforces maxBytes limit cleanly', async () => {
  const { stream } = createBoundedBufferWritable(32);
  let writeErr = null;
  await new Promise((resolve) => {
    stream.on('error', (err) => {
      writeErr = err;
      resolve();
    });
    stream.write(Buffer.alloc(20, 0x41));
    stream.write(Buffer.alloc(20, 0x42));
  });
  assert.ok(writeErr && /safety limit/i.test(writeErr.message));
});

test('End-to-end offline WebTorrent streams video + shared-piece EN/NL .srt files, handles corrupt sub non-fatally, and evicts RAM to 0', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodimi-sub-torrent-'));
  const contentDir = path.join(tmpDir, 'Kung Fu Hustle (2004)');
  fs.mkdirSync(contentDir, { recursive: true });

  // 300 KiB video + two small .srt files + one corrupt .srt that all share the final piece
  const videoBytes = crypto.randomBytes(300 * 1024);
  const videoSha = crypto.createHash('sha256').update(videoBytes).digest('hex');
  const enSrtBytes = Buffer.from(
    '1\n00:00:01,200 --> 00:00:03,800\nSing enters Pig Sty Alley.\n\n2\n00:00:04,000 --> 00:00:06,500\nAxe Gang arrives!\n',
    'utf8'
  );
  // Windows-1252 encoded Dutch .srt with ë and é
  const nlSrtBytes = Buffer.concat([
    Buffer.from('1\n00:00:01,200 --> 00:00:03,800\nBelgi', 'ascii'),
    Buffer.from([0xeb]),
    Buffer.from(' en caf', 'ascii'),
    Buffer.from([0xe9]),
    Buffer.from('\n', 'ascii'),
  ]);
  const corruptSrtBytes = Buffer.from('not a valid subtitle file at all\njust random text\n', 'utf8');

  fs.writeFileSync(path.join(contentDir, 'Kung Fu Hustle 2004 1080p x264.mkv'), videoBytes);
  fs.writeFileSync(path.join(contentDir, 'Kung Fu Hustle 2004 1080p x264 EN.srt'), enSrtBytes);
  fs.writeFileSync(path.join(contentDir, 'Kung Fu Hustle 2004 1080p x264 NL.srt'), nlSrtBytes);
  fs.writeFileSync(path.join(contentDir, 'Kung Fu Hustle 2004 1080p x264 FR.srt'), corruptSrtBytes);
  fs.writeFileSync(path.join(contentDir, 'README.txt'), Buffer.from('tracker info', 'utf8'));

  const seeder = createOfflineWebTorrentClient();
  const leecher = createOfflineWebTorrentClient();

  try {
    const seederPort = await waitClientListening(seeder);

    const seededTorrent = await new Promise((resolve, reject) => {
      const t = seeder.seed(contentDir, { pieceLength: 64 * 1024 }, () => resolve(t));
      t.on('error', reject);
    });

    let chunkStore = null;
    const dlTorrent = leecher.add(seededTorrent.torrentFile, {
      deselect: true,
      destroyStoreOnDestroy: true,
      store: EvictingChunkStore,
      storeCacheSlots: 0,
      storeOpts: {
        onCreate: (s) => { chunkStore = s; },
      },
    });

    await new Promise((resolve, reject) => {
      if (dlTorrent.ready) return resolve();
      dlTorrent.once('ready', resolve);
      dlTorrent.once('error', reject);
    });

    dlTorrent.deselect(0, dlTorrent.pieces.length - 1);
    dlTorrent.addPeer(`127.0.0.1:${seederPort}`);

    const videoFiles = dlTorrent.files.filter((f) => f.name.endsWith('.mkv'));
    const subFiles = dlTorrent.files.filter((f) => isSupportedSubtitleFile(f));
    const matchedMap = matchTorrentSubtitlesToVideos(videoFiles, subFiles);
    const matchedSubs = matchedMap.get(0);

    assert.equal(videoFiles.length, 1);
    assert.equal(matchedSubs.length, 3, 'Should match EN, NL, and FR .srt files (ignoring README.txt)');
    assert.equal(matchedSubs[0].label, 'English');

    // Unified sequence preserves the shared boundary piece between MKV and all .srt files
    const plannedSequence = [videoFiles[0], ...matchedSubs.map((s) => s.file)];
    const keepAfterVideo = computeSharedBoundaryPieces(plannedSequence, 0, dlTorrent.pieceLength);
    assert.ok(keepAfterVideo.size > 0, 'Final MKV piece should be retained as shared boundary with .srt files');

    // 1. Stream video
    const videoCollector = createBoundedBufferWritable(5 * 1024 * 1024);
    await streamTorrentFileToWritable({
      torrent: dlTorrent,
      file: videoFiles[0],
      chunkStore,
      writeStream: videoCollector.stream,
      keepPiecesAfterFile: keepAfterVideo,
      stallTimeoutMs: 15000,
    });
    assert.equal(crypto.createHash('sha256').update(videoCollector.getBuffer()).digest('hex'), videoSha);
    assert.ok(chunkStore.bytesStored > 0, 'Shared boundary piece should still be in RAM before subtitle ingestion');

    // Count verified events during subtitle ingestion — must be 0 because shared piece is already cached!
    let extraVerifiedDuringSubs = 0;
    const onExtraVerified = () => { extraVerifiedDuringSubs++; };
    dlTorrent.on('verified', onExtraVerified);

    const mediaItem = {
      id: 'kfh_e2e_test',
      title: 'Kung Fu Hustle',
      gcs_path: 'Kung Fu Hustle 2004 1080p x264.mkv',
      custom_subtitles: [],
    };
    const { bucket, mediaDb, savedObjects } = createMockBucketAndDb(mediaItem);

    // 2. Ingest bundled subtitles
    const subResult = await ingestBundledSubtitlesForMedia({
      torrent: dlTorrent,
      chunkStore,
      mediaItem,
      matchedSubtitles: matchedSubs,
      plannedSequence,
      subPlanIndices: matchedSubs.map((_, idx) => idx + 1),
      saveSubtitleFn: (item, opts) => saveCustomSubtitle(item, { ...opts, bucket, mediaDb, writeLocalCache: false }),
      stallTimeoutMs: 15000,
    });

    dlTorrent.removeListener('verified', onExtraVerified);

    assert.equal(extraVerifiedDuringSubs, 0, 'Subtitles sharing final video piece should require 0 re-downloaded pieces');
    assert.equal(subResult.imported.length, 2, 'EN and NL .srt files should import cleanly');
    assert.equal(subResult.failed.length, 1, 'Corrupt FR .srt should be isolated as a non-fatal failure');
    assert.equal(chunkStore.bytesStored, 0, 'Chunk store RAM must drop back to 0 after last subtitle evicts shared piece');

    const persisted = mediaDb.getById(mediaItem.id);
    assert.equal(persisted.custom_subtitles.length, 2);
    assert.deepEqual(persisted.custom_subtitles.map((s) => s.label), ['English', 'Dutch']);

    const enKey = persisted.custom_subtitles.find((s) => s.language === 'eng').gcs_path;
    const nlKey = persisted.custom_subtitles.find((s) => s.language === 'nld').gcs_path;
    assert.ok(savedObjects.get(enKey).text.includes('Sing enters Pig Sty Alley.'));
    assert.ok(savedObjects.get(nlKey).text.includes('België en café'));

    // 3. Re-running on resume skips already-attached tracks with 0 duplicates
    const resumeResult = await ingestBundledSubtitlesForMedia({
      torrent: dlTorrent,
      chunkStore,
      mediaItem: persisted,
      matchedSubtitles: matchedSubs.filter((s) => s.language !== 'fra'),
      plannedSequence,
      subPlanIndices: [1, 2],
      saveSubtitleFn: (item, opts) => saveCustomSubtitle(item, { ...opts, bucket, mediaDb, writeLocalCache: false }),
      stallTimeoutMs: 15000,
    });
    assert.equal(resumeResult.imported.length, 0);
    assert.equal(resumeResult.skipped.length, 2);
    assert.equal(mediaDb.getById(mediaItem.id).custom_subtitles.length, 2);
  } finally {
    await destroyClient(leecher);
    await destroyClient(seeder);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
