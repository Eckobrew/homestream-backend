import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeMediaLanguage } from '../src/lib/media-language';
import { getProfileMediaPrefs, setProfileMediaPrefs, setProfileSeriesOverride } from '../src/lib/profile-features';
import { closeStateDatabases } from '../src/state/database';
import { listNativeSubtitlesForFile } from '../src/lib/native-transcode';
import type { NativeMediaFileRow } from '../src/lib/native-media';

test('subtitle names, ISO aliases, and region variants select the same language', () => {
  for (const language of ['English', 'eng', 'en', 'EN_us', 'en-GB']) assert.equal(normalizeMediaLanguage(language), 'en');
  for (const language of ['French', 'fra', 'fre', 'fr-FR']) assert.equal(normalizeMediaLanguage(language), 'fr');
  for (const language of ['und', 'unknown', 'zxx', '']) assert.equal(normalizeMediaLanguage(language), undefined);
});

test('subtitle-only updates preserve audio and other profiles; English beats a foreign default track', async () => {
  const previous = process.env.DATA_DIR;
  const directory = await mkdtemp(join(tmpdir(), 'subtitle-preferences-'));
  process.env.DATA_DIR = directory;
  try {
    setProfileMediaPrefs('first', { audioLang: 'ja', subtitleLang: 'English', subtitleMode: 'always' });
    setProfileMediaPrefs('second', { audioLang: 'de', subtitleLang: 'de', subtitleMode: 'none' });
    setProfileMediaPrefs('first', { subtitleLang: 'fre' });
    assert.deepEqual(getProfileMediaPrefs('first').defaults, { audioLang: 'ja', subtitleLang: 'fr', subtitleMode: 'always' });
    assert.equal(getProfileMediaPrefs('second').defaults.subtitleMode, 'none');
    setProfileSeriesOverride('first', 'series', { audioLang: 'ko', subtitleLang: 'eng', subtitleMode: 'always' });
    setProfileSeriesOverride('first', 'series', { subtitleMode: 'none' });
    assert.equal(getProfileMediaPrefs('first', 'series').effective.audioLang, 'ko');
    assert.equal(getProfileMediaPrefs('first', 'series').effective.subtitleLang, 'en');
    setProfileMediaPrefs('first', { subtitleLang: '' });
    assert.equal(getProfileMediaPrefs('first').defaults.subtitleLang, undefined, 'an explicit blank clears the language');
    const file = { id: 'language-file', file_path: join(directory, 'video.mkv'), streams_json: JSON.stringify([
      { index: 3, codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'ita', title: 'Italian signs' }, disposition: { default: 1 } },
      { index: 4, codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'eng', title: 'English dialogue' } },
    ]) } as NativeMediaFileRow;
    for (const language of ['en', 'eng', 'English']) {
      const tracks = listNativeSubtitlesForFile(file, { subtitleLang: language, subtitleMode: 'always' });
      assert.deepEqual(tracks.filter(track => track.isDefault).map(track => track.index), [4]);
    }
  } finally {
    closeStateDatabases();
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
