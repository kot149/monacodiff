import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Repo } from './git.ts';
import { openPr, parsePrUrl, rememberClone, remoteKey, run, type PrRef, type Runner } from './pr.ts';
import { loadSettings, settingsPath, updateSettings } from './settings.ts';
import { TestRepo, isolateGit, restoreEnv } from './testRepo.ts';

describe('openPr', () => {
  const ref: PrRef = { host: 'github.com', owner: 'octo', repo: 'app', number: 7 };
  const REMOTE_URL = 'git@github.com:octo/app.git';

  let restoreGit: () => Promise<void>;
  let saved: { config?: string; cache?: string };
  let configDir: string;
  let cacheDir: string;
  let cleanup: TestRepo[];
  let logSpy: ReturnType<typeof spyOn>;

  /** GitHub stand-in: main has m1; the PR branch `feature` adds f1 and f2 and is published as refs/pull/7/head. */
  let upstream: TestRepo;
  let m1: string;
  let f1: string;
  let f2: string;

  beforeAll(async () => {
    restoreGit = await isolateGit();
  });
  afterAll(() => restoreGit());

  beforeEach(async () => {
    configDir = await mkdtemp(path.join(tmpdir(), 'monacodiff-config-'));
    cacheDir = await mkdtemp(path.join(tmpdir(), 'monacodiff-cache-'));
    saved = { config: process.env.XDG_CONFIG_HOME, cache: process.env.XDG_CACHE_HOME };
    process.env.XDG_CONFIG_HOME = configDir;
    process.env.XDG_CACHE_HOME = cacheDir;
    logSpy = spyOn(console, 'log').mockImplementation(() => {});

    upstream = await TestRepo.create();
    await upstream.write('a.txt', '1\n');
    m1 = upstream.commit('m1');
    upstream.git('checkout', '--quiet', '-b', 'feature');
    f1 = upstream.commit('f1');
    await upstream.write('a.txt', '2\n');
    f2 = upstream.commit('f2');
    upstream.git('checkout', '--quiet', 'main');
    upstream.git('update-ref', 'refs/pull/7/head', f2);
    cleanup = [upstream];
  });

  afterEach(async () => {
    logSpy.mockRestore();
    restoreEnv('XDG_CONFIG_HOME', saved.config);
    restoreEnv('XDG_CACHE_HOME', saved.cache);
    await Promise.all(cleanup.map((r) => r.remove()));
    await rm(configDir, { recursive: true, force: true });
    await rm(cacheDir, { recursive: true, force: true });
  });

  /** A clone of `upstream` whose origin URL names the PR's GitHub repository. */
  async function localClone(): Promise<TestRepo> {
    const clone = await TestRepo.create();
    cleanup.push(clone);
    clone.git('remote', 'add', 'origin', REMOTE_URL);
    return clone;
  }

  /** Answers `gh` from `view`, clones and fetches from `upstream` instead of GitHub, and records every call. */
  function fakeRunner(view: Record<string, unknown>) {
    const calls: string[][] = [];
    const runner: Runner = async (cmd, args, cwd) => {
      calls.push([cmd, ...args]);
      if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'view') return JSON.stringify(view);
      if (cmd === 'gh' && args[0] === 'repo' && args[1] === 'clone') {
        return run('git', ['clone', '--quiet', '--bare', upstream.dir, args[3]]);
      }
      if (cmd === 'git' && args[0] === 'fetch') {
        const remote = args.find((arg) => !arg.startsWith('-') && arg !== 'fetch')!;
        const originalUrl = await run('git', ['remote', 'get-url', remote], cwd);
        await run('git', ['remote', 'set-url', remote, upstream.dir], cwd);
        try {
          return await run('git', args, cwd);
        } finally {
          await run('git', ['remote', 'set-url', remote, originalUrl.trim()], cwd);
        }
      }
      return run(cmd, args, cwd);
    };
    return { runner, calls };
  }

  const openView = {
    number: 7,
    title: 'Add feature',
    url: 'https://github.com/octo/app/pull/7',
    state: 'OPEN',
    baseRefName: 'main',
    baseRefOid: 'unused',
    headRefName: 'feature',
    author: { login: 'alice' },
    isCrossRepository: false,
    headRepositoryOwner: { login: 'octo' },
  };

  const sameRoot = (a: string, b: string) => expect(path.resolve(a)).toBe(path.resolve(b));

  test('fetches the PR into the clone given as dir and lists its commits', async () => {
    const clone = await localClone();
    const { runner, calls } = fakeRunner(openView);

    const { repo, pr } = await openPr(ref, clone.dir, runner);
    sameRoot(repo.root, clone.dir);
    expect(pr.info).toEqual({
      number: 7,
      title: 'Add feature',
      url: 'https://github.com/octo/app/pull/7',
      state: 'OPEN',
      author: 'alice',
      repo: 'octo/app',
      baseRefName: 'main',
      headRefName: 'feature',
    });
    expect(calls.find((c) => c[1] === 'fetch')).toEqual([
      'git',
      'fetch',
      '--quiet',
      '--no-tags',
      '--refmap=',
      'origin',
      `+refs/heads/main:${pr.baseRef}`,
      `+refs/pull/7/head:${pr.headRef}`,
    ]);
    expect(clone.git('rev-parse', pr.baseRef)).toBe(m1);
    expect(clone.git('rev-parse', pr.headRef)).toBe(f2);
    expect(clone.git('for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes')).toBe('');

    const state = await repo.state({ pr, maxCommits: 10 });
    expect(state).toMatchObject({ name: 'octo/app', base: 'main', branch: 'feature', head: f2, mergeBase: m1 });
    expect(state.commits.map((c) => c.sha)).toEqual([f2, f1]);

    expect((await loadSettings()).clones).toEqual({ 'github.com/octo/app': repo.root });
  });

  test('keeps same-numbered PR refs separate for different repositories', async () => {
    const clone = await localClone();
    clone.git('remote', 'add', 'upstream', 'git@github.com:other/app.git');
    const first = await openPr(ref, clone.dir, fakeRunner(openView).runner);

    upstream.git('checkout', '--quiet', 'feature');
    const nextHead = upstream.commit('next head');
    upstream.git('update-ref', 'refs/pull/7/head', nextHead);
    const otherRef = { ...ref, owner: 'other' };
    const otherView = { ...openView, title: 'Other PR', url: 'https://github.com/other/app/pull/7' };
    const second = await openPr(otherRef, clone.dir, fakeRunner(otherView).runner);

    expect(first.pr.baseRef).not.toBe(second.pr.baseRef);
    expect(first.pr.headRef).not.toBe(second.pr.headRef);
    expect(first.pr.info.title).toBe('Add feature');
    expect(second.pr.info.title).toBe('Other PR');
    expect(await first.repo.state({ pr: first.pr, maxCommits: 10 })).toMatchObject({ head: f2, mergeBase: m1 });
    expect(await second.repo.state({ pr: second.pr, maxCommits: 10 })).toMatchObject({ head: nextHead, mergeBase: m1 });
  });

  test('does not update remote-tracking branches when fetching or refreshing a PR', async () => {
    const clone = await localClone();
    clone.git('fetch', '--quiet', upstream.dir, 'refs/pull/7/head');
    clone.git('update-ref', 'refs/remotes/origin/main', f1);
    const { pr } = await openPr(ref, clone.dir, fakeRunner(openView).runner);

    expect(clone.git('rev-parse', 'refs/remotes/origin/main')).toBe(f1);
    expect(clone.git('rev-parse', pr.baseRef)).toBe(m1);
    expect(clone.git('rev-parse', pr.headRef)).toBe(f2);
    await pr.fetch();
    expect(clone.git('rev-parse', 'refs/remotes/origin/main')).toBe(f1);
    expect(clone.git('rev-parse', pr.baseRef)).toBe(m1);
    expect(clone.git('rev-parse', pr.headRef)).toBe(f2);
  });

  test('names the head branch of a cross-repository PR with the fork owner', async () => {
    const clone = await localClone();
    const { runner } = fakeRunner({ ...openView, isCrossRepository: true, headRepositoryOwner: { login: 'bob' } });
    const { pr } = await openPr(ref, clone.dir, runner);
    expect(pr.info.headRefName).toBe('bob:feature');
  });

  test('measures a merged PR from the base as of the merge', async () => {
    upstream.git('merge', '--quiet', '--no-ff', '--no-edit', 'feature');
    const clone = await localClone();
    const { runner } = fakeRunner({ ...openView, state: 'MERGED', baseRefOid: m1 });

    const { repo, pr } = await openPr(ref, clone.dir, runner);
    expect(clone.git('rev-parse', pr.baseRef)).toBe(m1);
    const state = await repo.state({ pr, maxCommits: 10 });
    expect(state.commits.map((c) => c.sha)).toEqual([f2, f1]);
  });

  test('uses the clone remembered in the settings when dir is not a clone', async () => {
    const clone = await localClone();
    const elsewhere = await TestRepo.create();
    cleanup.push(elsewhere);
    await updateSettings((s) => {
      s.clones['github.com/octo/app'] = clone.dir;
    });

    const { runner, calls } = fakeRunner(openView);
    const { repo } = await openPr(ref, elsewhere.dir, runner);
    sameRoot(repo.root, clone.dir);
    expect(calls.some((c) => c[0] === 'gh' && c[1] === 'repo')).toBe(false);
  });

  test('forgets a stale remembered clone and falls back to a bare cache clone', async () => {
    const stale = await TestRepo.create();
    cleanup.push(stale);
    stale.git('remote', 'add', 'origin', 'git@github.com:someone/else.git');
    await updateSettings((s) => {
      s.clones['github.com/octo/app'] = stale.dir;
    });

    const { runner, calls } = fakeRunner(openView);
    const { repo, pr } = await openPr(ref, stale.dir, runner);
    expect(repo.bare).toBe(true);
    sameRoot(repo.root, path.join(cacheDir, 'monacodiff', 'github.com', 'octo', 'app.git'));
    expect(calls.find((c) => c[1] === 'repo')?.slice(-3)).toEqual(['--', '--bare', '--filter=blob:none']);
    expect(await repo.blob(pr.headRef, 'a.txt')).toEqual({ kind: 'text', text: '2\n' });
    expect((await loadSettings()).clones).toEqual({});

    // A second run reuses the cache clone.
    const second = fakeRunner(openView);
    await openPr(ref, stale.dir, second.runner);
    expect(second.calls.some((c) => c[0] === 'gh' && c[1] === 'repo')).toBe(false);
  });
});

describe('rememberClone', () => {
  let restoreGit: () => Promise<void>;
  let configDir: string;
  let saved: string | undefined;
  beforeAll(async () => {
    restoreGit = await isolateGit();
    configDir = await mkdtemp(path.join(tmpdir(), 'monacodiff-config-'));
    saved = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = configDir;
  });
  afterAll(async () => {
    restoreEnv('XDG_CONFIG_HOME', saved);
    await rm(configDir, { recursive: true, force: true });
    await restoreGit();
  });

  test('skips a bare repository', async () => {
    const r = await TestRepo.create({ bare: true });
    try {
      r.git('remote', 'add', 'origin', 'git@github.com:octo/app.git');
      await rememberClone(await Repo.open(r.dir));
      expect(existsSync(settingsPath())).toBe(false);
    } finally {
      await r.remove();
    }
  });

  test('records the clone for each remote', async () => {
    const r = await TestRepo.create();
    try {
      r.git('remote', 'add', 'origin', 'git@github.com:Octo/App.git');
      r.git('remote', 'add', 'upstream', 'https://github.com/up/app.git');
      r.git('remote', 'add', 'local', '/srv/git/app.git');
      const repo = await Repo.open(r.dir);
      await rememberClone(repo);
      expect((await loadSettings()).clones).toEqual({
        'github.com/octo/app': repo.root,
        'github.com/up/app': repo.root,
      });
    } finally {
      await r.remove();
    }
  });
});

describe('parsePrUrl', () => {
  test('parses pull request URLs, with or without a trailing page', () => {
    const ref = { host: 'github.com', owner: 'octo', repo: 'app', number: 42 };
    expect(parsePrUrl('https://github.com/octo/app/pull/42')).toEqual(ref);
    expect(parsePrUrl('https://github.com/octo/app/pull/42/files')).toEqual(ref);
    expect(parsePrUrl('https://github.com/octo/app/pull/42?w=1#diff')).toEqual(ref);
    expect(parsePrUrl('https://ghe.example.com:8443/octo/app/pull/7')).toEqual({
      host: 'ghe.example.com:8443',
      owner: 'octo',
      repo: 'app',
      number: 7,
    });
  });

  test('rejects paths and other URLs', () => {
    expect(parsePrUrl('.')).toBeNull();
    expect(parsePrUrl('C:\\repo')).toBeNull();
    expect(parsePrUrl('https://github.com/octo/app')).toBeNull();
    expect(parsePrUrl('https://github.com/octo/app/pull/42abc')).toBeNull();
    expect(parsePrUrl('https://github.com/octo/app/issues/42')).toBeNull();
  });
});

describe('remoteKey', () => {
  test('normalizes SSH and HTTPS remotes to host/owner/repo', () => {
    for (const url of [
      'git@github.com:Octo/App.git',
      'git@github.com:octo/app',
      'ssh://git@github.com/octo/app.git',
      'ssh://git@github.com:22/octo/app.git',
      'https://github.com/octo/app.git',
      'https://user:token@github.com/octo/app/',
      'git://github.com/octo/app.git',
    ]) {
      expect(remoteKey(url)).toBe('github.com/octo/app');
    }
  });

  test('maps an SSH host alias back to the real host', () => {
    expect(remoteKey('git@github.com-work:octo/app.git')).toBe('github.com/octo/app');
  });

  test('keeps hyphens inside a host name', () => {
    expect(remoteKey('git@git-server.example.com:octo/app.git')).toBe('git-server.example.com/octo/app');
  });

  test('rejects local paths', () => {
    expect(remoteKey('/srv/git/app.git')).toBeNull();
    expect(remoteKey('C:/repos/app')).toBeNull();
  });
});
