import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DEFAULT_VIEW_SETTINGS } from '../shared/types.ts';
import { loadSettings, sanitizeView, settingsPath, updateSettings } from './settings.ts';
import { restoreEnv } from './testRepo.ts';

describe('sanitizeView', () => {
  test('keeps known keys with the expected types', () => {
    expect(sanitizeView({ theme: 'dark', sideBySide: false, sidebarWidth: 300 })).toEqual({
      theme: 'dark',
      sideBySide: false,
      sidebarWidth: 300,
    });
  });

  test('drops unknown keys, wrong types, non-finite numbers and unknown themes', () => {
    expect(
      sanitizeView({
        extra: 1,
        sideBySide: 'yes',
        wordWrap: 1,
        sidebarWidth: Number.NaN,
        explorerHeight: Infinity,
        commitsHeight: '10',
        theme: 'neon',
      }),
    ).toEqual({});
  });

  test('returns nothing for non-objects', () => {
    expect(sanitizeView(null)).toEqual({});
    expect(sanitizeView('dark')).toEqual({});
    expect(sanitizeView(42)).toEqual({});
  });
});

describe('loadSettings and updateSettings', () => {
  let dir: string;
  let saved: string | undefined;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'monacodiff-config-'));
    saved = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = dir;
  });
  afterEach(async () => {
    restoreEnv('XDG_CONFIG_HOME', saved);
    await rm(dir, { recursive: true, force: true });
  });

  test('stores the file under XDG_CONFIG_HOME', () => {
    expect(settingsPath()).toBe(path.join(dir, 'monacodiff', 'settings.json'));
  });

  test('starts from the defaults without a file', async () => {
    expect(await loadSettings()).toEqual({ view: DEFAULT_VIEW_SETTINGS, clones: {} });
  });

  test('starts from the defaults when the file is not valid JSON', async () => {
    await mkdir(path.dirname(settingsPath()), { recursive: true });
    await writeFile(settingsPath(), '{ broken');
    expect(await loadSettings()).toEqual({ view: DEFAULT_VIEW_SETTINGS, clones: {} });
  });

  test('merges saved view settings over the defaults and drops invalid values', async () => {
    await mkdir(path.dirname(settingsPath()), { recursive: true });
    await writeFile(
      settingsPath(),
      JSON.stringify({ view: { theme: 'light', wordWrap: 'no' }, clones: { 'github.com/a/b': '/src/b' } }),
    );
    expect(await loadSettings()).toEqual({
      view: { ...DEFAULT_VIEW_SETTINGS, theme: 'light' },
      clones: { 'github.com/a/b': '/src/b' },
    });
  });

  test('writes changes and keeps changes made by other instances', async () => {
    await updateSettings((s) => {
      s.view.theme = 'dark';
    });
    await updateSettings((s) => {
      s.clones['github.com/a/b'] = '/src/b';
    });

    const written = JSON.parse(await readFile(settingsPath(), 'utf8'));
    expect(written.view.theme).toBe('dark');
    expect(written.clones).toEqual({ 'github.com/a/b': '/src/b' });
  });
});
