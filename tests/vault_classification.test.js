import test from 'node:test';
import assert from 'node:assert/strict';

import {
  heuristicParseFilename,
  hasVaultPlaceholderMetadata,
  isGenericUnidentifiedTitle,
  enrichMediaMetadata,
  resetAIClient,
} from '../server/services/aiTagger.js';
import config from '../server/config/env.js';
import { mediaDB, shouldAutoVaultRecord } from '../server/db/database.js';
import {
  allocateUniqueGcsPath,
  releaseReservedGcsPath,
  _resetGcsReservationsForTests,
} from '../server/services/downloader.js';
import { renderSeriesModalContent } from '../public/js/components.js';

test('Two-tier adult heuristic exempts episodic TV shows from soft words while keeping hard & standalone protection', () => {
  // 1. Mainstream TV episode with provocative official title ("The Body" S01E01: Slutty God)
  const theBodyEp1 = heuristicParseFilename(
    'The.Body.2026.S01E01.Slutty.God.1080p.ITA-ENG.MULTI.WEBRip.x265.AAC-V3SP4EV3R.mkv'
  );
  assert.equal(theBodyEp1.is_adult, false, 'The Body S01E01 ("Slutty God") must NOT be auto-vaulted');
  assert.equal(theBodyEp1.type, 'series');
  assert.equal(theBodyEp1.series_name, 'The Body');
  assert.equal(theBodyEp1.season, 1);
  assert.equal(theBodyEp1.episode, 1);
  assert.equal(theBodyEp1.year, 2026);

  // Other episodic TV shows with soft/profanity/ambiguous English words stay public
  const softEpisodicCases = [
    'The.End.of.the.Fucking.World.S01E01.1080p.NF.WEB-DL.mkv',
    'Succession.S01E05.Swallowed.Whole.1080p.WEB-DL.mkv',
    'Drama.Show.S02E03.Deeper.1080p.WEBRip.mkv',
    'Series.Name.Season.1.Episode.4.Lesbian.History.1080p.mkv',
  ];
  for (const fn of softEpisodicCases) {
    const parsed = heuristicParseFilename(fn);
    assert.equal(parsed.is_adult, false, `Expected episodic TV file "${fn}" to stay public`);
    assert.equal(parsed.type, 'series');
  }

  // 2. Episodic files with explicit hard adult / studio / XXX / hentai markers STILL auto-vault
  const hardEpisodicCases = [
    'Brazzers.S01E01.1080p.mp4',
    'Hentai.Series.S01E02.XXX.1080p.mkv',
    'OnlyFans.Show.S01E03.1080p.mp4',
    'PureTaboo.S01E01.1080p.mp4',
  ];
  for (const fn of hardEpisodicCases) {
    const parsed = heuristicParseFilename(fn);
    assert.equal(parsed.is_adult, true, `Expected hard adult episodic file "${fn}" to auto-vault`);
  }

  // 3. Standalone (non-episodic) files keep full soft + hard + scene + generic private protection
  const standaloneAdultCases = [
    'Slutty.Neighbor.1080p.mp4',
    'Brazzers.Scene.1.1080p.mp4',
    'Random.Clip.Scene.4.1080p.mp4',
    '0042.mp4',
    'vid_12345.mp4',
  ];
  for (const fn of standaloneAdultCases) {
    const parsed = heuristicParseFilename(fn);
    assert.equal(parsed.is_adult, true, `Expected standalone adult file "${fn}" to auto-vault`);
  }
});

test('Persistent vault_override protects Owner-approved public items across cache refresh and background upserts', async () => {
  const movieId = 'test-vault-override-moby-dick';
  const leakedId = 'test-vault-leaked-adult';

  try {
    // 1. Standalone movie matching a soft word ("dick") moved to Public with vault_override='public'
    const saved = await mediaDB.upsert(
      {
        id: movieId,
        filename: 'Moby.Dick.1956.1080p.BluRay.mkv',
        gcs_path: 'Movies/Moby.Dick.1956.1080p.BluRay.mkv',
        title: 'Moby Dick',
        type: 'movie',
        year: 1956,
        genres: ['Adventure', 'Drama'],
        tags: ['Classic'],
        plot: 'Captain Ahab hunts the great white whale across the seas.',
        is_adult: false,
        vault_override: 'public',
      },
      true
    );
    assert.equal(saved.is_adult, false);
    assert.equal(saved.vault_override, 'public');

    // Cache-refresh auto-vault check must NOT re-vault an Owner-approved public item
    assert.equal(shouldAutoVaultRecord(saved), false);

    // Subsequent background upsert WITHOUT allowVaultExit (e.g. duration probe / GCS timestamp sync)
    // must preserve is_adult=false and vault_override='public'
    const afterProbe = await mediaDB.upsert({
      ...saved,
      duration: 6960,
      bitrate_kbps: 4200,
    });
    assert.equal(afterProbe.is_adult, false, 'Background duration upsert must not re-vault overridden public item');
    assert.equal(afterProbe.vault_override, 'public');
    assert.equal(afterProbe.duration, 6960);

    // 2. An un-overridden leaked adult file (vault_override: null) MUST still be caught by shouldAutoVaultRecord
    const leaked = {
      id: leakedId,
      filename: 'Brazzers.Leaked.1080p.mp4',
      gcs_path: 'Brazzers.Leaked.1080p.mp4',
      is_adult: false,
      vault_override: null,
    };
    assert.equal(shouldAutoVaultRecord(leaked), true);
  } finally {
    await mediaDB.delete(movieId);
    await mediaDB.delete(leakedId);
  }
});

test('hasVaultPlaceholderMetadata, isGenericUnidentifiedTitle, and ignoreAdultHeuristic work accurately', async () => {
  assert.equal(
    hasVaultPlaceholderMetadata({ plot: 'Private Media content.', genres: ['Adult'], tags: ['Private', '18+'] }),
    true
  );
  assert.equal(
    hasVaultPlaceholderMetadata({
      plot: 'Two detectives investigate a cold case in coastal Oregon.',
      genres: ['Drama', 'Mystery'],
      tags: ['HD'],
    }),
    false
  );

  assert.equal(isGenericUnidentifiedTitle('Unknown Video'), true);
  assert.equal(isGenericUnidentifiedTitle('Untitled Media'), true);
  assert.equal(isGenericUnidentifiedTitle('Unclassified file'), true);
  assert.equal(isGenericUnidentifiedTitle('The Body S01E01: Slutty God'), false);
  assert.equal(isGenericUnidentifiedTitle('213118281 456239246'), false);

  // Verify ignoreAdultHeuristic bypasses the adult short-circuit even on a soft-word standalone filename
  const prevKey = process.env.GEMINI_API_KEY;
  const prevConfigKey = config.geminiApiKey;
  delete process.env.GEMINI_API_KEY;
  config.geminiApiKey = '';
  resetAIClient();
  try {
    const blocked = await enrichMediaMetadata('Moby.Dick.1956.1080p.mkv', 1000, '', { ignoreAdultHeuristic: false });
    assert.equal(blocked.is_adult, true);
    assert.equal(blocked.plot, 'Private Media content.');

    const restored = await enrichMediaMetadata('Moby.Dick.1956.1080p.mkv', 1000, '', { ignoreAdultHeuristic: true });
    assert.equal(restored.is_adult, false);
    assert.notEqual(restored.plot, 'Private Media content.');
    assert.ok(!restored.genres.includes('Adult'));
  } finally {
    if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
    config.geminiApiKey = prevConfigKey;
    resetAIClient();
  }
});

test('Public & Private item renaming, series renaming, and filename search preserve boundaries and metadata', async () => {
  const pubId = 'test-rename-pub-1';
  const privId = 'test-rename-priv-1';
  const ep1Id = 'test-rename-ser-1';
  const ep2Id = 'test-rename-ser-2';

  try {
    await mediaDB.upsert({
      id: pubId,
      filename: '-213118281_456239246.mp4',
      gcs_path: '-213118281_456239246.mp4',
      title: '213118281 456239246',
      type: 'others',
      genres: ['Others'],
      tags: ['Others'],
      is_adult: false,
    });
    await mediaDB.upsert(
      {
        id: privId,
        filename: 'vid_720p-2.mp4',
        gcs_path: 'vid_720p-2.mp4',
        title: 'vid 720p-2',
        type: 'movie',
        genres: ['Adult'],
        tags: ['Private'],
        is_adult: true,
        vault_override: 'vault',
      },
      true
    );

    // Search by filename / gcs_path works even after renaming title
    const renamedPub = await mediaDB.rename(pubId, 'Documentary Lecture Clip');
    assert.equal(renamedPub.title, 'Documentary Lecture Clip');
    assert.equal(renamedPub.is_adult, false);
    assert.equal(renamedPub.vault_override, 'public');
    assert.equal(renamedPub.gcs_path, '-213118281_456239246.mp4');

    const byFilename = mediaDB.getAll({ search: '213118281', isAdult: false }).map((m) => m.id);
    assert.ok(byFilename.includes(pubId), 'Search must match original filename even after renaming display title');

    // Renaming a Private Vault item keeps it in Private Vault and preserves gcs_path
    const renamedPriv = await mediaDB.rename(privId, 'Custom Private Label');
    assert.equal(renamedPriv.title, 'Custom Private Label');
    assert.equal(renamedPriv.is_adult, true);
    assert.equal(renamedPriv.vault_override, 'vault');
    assert.equal(renamedPriv.gcs_path, 'vid_720p-2.mp4');

    const inPublic = mediaDB.getAll({ isAdult: false }).map((m) => m.id);
    const inVault = mediaDB.getAll({ isAdult: true }).map((m) => m.id);
    assert.ok(!inPublic.includes(privId), 'Renamed private item must never leak into Public Library');
    assert.ok(inVault.includes(privId), 'Renamed private item must remain in Private Vault');

    // Empty / whitespace title rejected
    await assert.rejects(() => mediaDB.rename(pubId, '   \n\t  '), /Title cannot be empty/i);

    // Series / Playlist rename updates series_name and episode title prefixes cleanly
    await mediaDB.upsert({
      id: ep1Id,
      type: 'series',
      series_name: 'Old Show Name',
      season: 1,
      episode: 1,
      title: 'Old Show Name S01E01: Pilot',
      filename: 'Old.Show.Name.S01E01.mkv',
      gcs_path: 'Shows/Old.Show.Name.S01E01.mkv',
      is_adult: false,
    });
    await mediaDB.upsert({
      id: ep2Id,
      type: 'series',
      series_name: 'Old Show Name',
      season: 1,
      episode: 2,
      title: 'Old Show Name S01E02: Second Chapter',
      filename: 'Old.Show.Name.S01E02.mkv',
      gcs_path: 'Shows/Old.Show.Name.S01E02.mkv',
      is_adult: false,
    });

    const renamedSeries = await mediaDB.renameSeries('Old Show Name', 'Fresh Show Title', false);
    assert.equal(renamedSeries.updatedCount, 2);
    assert.equal(renamedSeries.seriesName, 'Fresh Show Title');
    assert.equal(mediaDB.getById(ep1Id).series_name, 'Fresh Show Title');
    assert.equal(mediaDB.getById(ep1Id).title, 'Fresh Show Title S01E01: Pilot');
    assert.equal(mediaDB.getById(ep2Id).title, 'Fresh Show Title S01E02: Second Chapter');

    // Verify Owner sees series rename control while non-Owner members do not
    const seasonsData = mediaDB.getSeriesSeasons('Fresh Show Title', false);
    const ownerHtml = renderSeriesModalContent(seasonsData, 1, { isOwner: true });
    const memberHtml = renderSeriesModalContent(seasonsData, 1, { isOwner: false });
    assert.ok(ownerHtml.includes('series-rename-toggle-btn') && ownerHtml.includes('series-rename-form'));
    assert.ok(!memberHtml.includes('series-rename-toggle-btn') && !memberHtml.includes('series-rename-form'));
  } finally {
    await mediaDB.delete(pubId);
    await mediaDB.delete(privId);
    await mediaDB.delete(ep1Id);
    await mediaDB.delete(ep2Id);
  }
});

test('allocateUniqueGcsPath prevents sequential and concurrent overwrites on duplicate filenames like vid_720p.mp4', async () => {
  _resetGcsReservationsForTests();

  try {
    const existingGcs = new Set(['vid_720p.mp4']);
    const existingMedia = new Set();
    const activeDownloads = new Set();

    const makeDeps = (delayMs = 0) => ({
      checkGcsExists: async (p) => {
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        return existingGcs.has(p);
      },
      checkMediaExists: (p) => existingMedia.has(p),
      getActiveDownloadPaths: async () => new Set(activeDownloads),
    });

    // 1. Existing vid_720p.mp4 in GCS -> allocates vid_720p-2.mp4
    const first = await allocateUniqueGcsPath('vid_720p.mp4', {
      jobId: 'job-1',
      ...makeDeps(5),
    });
    assert.equal(first, 'vid_720p-2.mp4');

    // 2. Three concurrent direct downloads all named vid_720p.mp4 launched simultaneously
    const [c1, c2, c3] = await Promise.all([
      allocateUniqueGcsPath('vid_720p.mp4', { jobId: 'job-2', ...makeDeps(15) }),
      allocateUniqueGcsPath('vid_720p.mp4', { jobId: 'job-3', ...makeDeps(10) }),
      allocateUniqueGcsPath('vid_720p.mp4', { jobId: 'job-4', ...makeDeps(5) }),
    ]);

    const allocated = [first, c1, c2, c3];
    assert.deepEqual(
      allocated,
      ['vid_720p-2.mp4', 'vid_720p-3.mp4', 'vid_720p-4.mp4', 'vid_720p-5.mp4'],
      'Concurrent downloads with identical filenames must receive distinct sequential GCS paths'
    );

    // 3. Resuming job-2 reuses its own path cleanly
    const resumed = await allocateUniqueGcsPath('vid_720p.mp4', {
      jobId: 'job-2',
      excludeJobId: 'job-2',
      reusePath: c1,
      ...makeDeps(0),
    });
    assert.equal(resumed, 'vid_720p-3.mp4');

    // 4. Releasing a failed/cancelled reservation frees the path for future jobs
    releaseReservedGcsPath('vid_720p-4.mp4', 'job-3');
    const reusedAfterRelease = await allocateUniqueGcsPath('vid_720p.mp4', {
      jobId: 'job-5',
      ...makeDeps(0),
    });
    assert.equal(reusedAfterRelease, 'vid_720p-4.mp4');

    // 5. Also respects cross-instance active MongoDB downloads even without in-memory reservation
    releaseReservedGcsPath('vid_720p-2.mp4', 'job-1');
    activeDownloads.add('vid_720p-2.mp4');
    const respectsDbActive = await allocateUniqueGcsPath('vid_720p.mp4', {
      jobId: 'job-6',
      ...makeDeps(0),
    });
    assert.equal(respectsDbActive, 'vid_720p-6.mp4');
  } finally {
    _resetGcsReservationsForTests();
  }
});
