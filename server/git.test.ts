import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EMPTY, WORKTREE } from '../shared/types.ts';
import { Repo } from './git.ts';
import { TestRepo, isolateGit } from './testRepo.ts';

let restoreGit: () => Promise<void>;
beforeAll(async () => {
  restoreGit = await isolateGit();
});
afterAll(() => restoreGit());

let repos: TestRepo[] = [];
async function newRepo(opts?: { bare?: boolean }): Promise<TestRepo> {
  const r = await TestRepo.create(opts);
  repos.push(r);
  return r;
}
afterEach(async () => {
  await Promise.all(repos.map((r) => r.remove()));
  repos = [];
});

const LONG = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join('');

describe('Repo.open', () => {
  test('finds the top level from a subdirectory', async () => {
    const r = await newRepo();
    await mkdir(path.join(r.dir, 'a', 'b'), { recursive: true });
    const repo = await Repo.open(path.join(r.dir, 'a', 'b'));
    expect(repo.bare).toBe(false);
    expect(path.resolve(repo.root)).toBe(path.resolve(r.git('rev-parse', '--show-toplevel')));
  });

  test('opens a bare repository and refuses working-tree requests', async () => {
    const r = await newRepo({ bare: true });
    const repo = await Repo.open(r.dir);
    expect(repo.bare).toBe(true);
    await expect(repo.blob(WORKTREE, 'a.txt')).rejects.toThrow('bare repository has no working tree');
    await expect(repo.files(EMPTY, WORKTREE)).rejects.toThrow('bare repository has no working tree');
    await expect(repo.tree(WORKTREE)).rejects.toThrow('bare repository has no working tree');
  });

  test('rejects a directory outside any repository', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'monacodiff-norepo-'));
    const ceiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = path.dirname(dir);
    try {
      await expect(Repo.open(dir)).rejects.toThrow('not inside a git repository');
    } finally {
      if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = ceiling;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Repo.files', () => {
  test('lists added, modified, deleted and renamed files with line counts', async () => {
    const r = await newRepo();
    await r.write('a.txt', '1\n2\n');
    await r.write('b.txt', 'gone\n');
    await r.write('bin.dat', new Uint8Array([0, 1, 2]));
    await r.write('dir/old.txt', LONG);
    const c1 = r.commit('first');
    await r.write('a.txt', '1\nchanged\n3\n');
    await rm(path.join(r.dir, 'b.txt'));
    await rm(path.join(r.dir, 'dir/old.txt'));
    await r.write('dir/new.txt', LONG);
    await r.write('bin.dat', new Uint8Array([0, 9, 9]));
    const c2 = r.commit('second');

    const repo = await Repo.open(r.dir);
    expect(await repo.files(c1, c2)).toEqual([
      { status: 'M', path: 'a.txt', additions: 2, deletions: 1 },
      { status: 'D', path: 'b.txt', additions: 0, deletions: 1 },
      { status: 'M', path: 'bin.dat', additions: null, deletions: null },
      { status: 'R', path: 'dir/new.txt', oldPath: 'dir/old.txt', additions: 0, deletions: 0 },
    ]);
  });

  test('diffs a root commit against the empty tree', async () => {
    const r = await newRepo();
    await r.write('a.txt', 'x\n');
    const c1 = r.commit('root');
    const repo = await Repo.open(r.dir);
    expect(await repo.files(EMPTY, c1)).toEqual([{ status: 'A', path: 'a.txt', additions: 1, deletions: 0 }]);
  });

  test('compares recreated deletions without changing the index', async () => {
    const r = await newRepo();
    await r.write('a.txt', 'one\ntwo\n');
    const head = r.commit('first');
    const repo = await Repo.open(r.dir);
    r.git('rm', '--', 'a.txt');
    const index = r.git('diff', '--cached', '--name-status');
    expect(await repo.files(head, WORKTREE)).toEqual([{ status: 'D', path: 'a.txt', additions: 0, deletions: 2 }]);
    await r.write('a.txt', 'one\nchanged\nextra\n');
    await r.write('untracked.txt', 'new\n');
    const newObject = r.git('hash-object', 'a.txt');
    expect(() => r.git('cat-file', '-e', newObject)).toThrow();
    expect(await repo.files(head, WORKTREE)).toEqual([
      { status: 'M', path: 'a.txt', additions: 2, deletions: 1 },
      { status: 'A', path: 'untracked.txt', additions: 1, deletions: 0 },
    ]);
    expect(await repo.blob(head, 'a.txt')).toEqual({ kind: 'text', text: 'one\ntwo\n' });
    expect(await repo.blob(WORKTREE, 'a.txt')).toEqual({ kind: 'text', text: 'one\nchanged\nextra\n' });
    expect(r.git('diff', '--cached', '--name-status')).toBe(index);
    expect(() => r.git('cat-file', '-e', newObject)).toThrow();
    await r.write('a.txt', 'one\ntwo\n');
    expect(await repo.files(head, WORKTREE)).toEqual([
      { status: 'A', path: 'untracked.txt', additions: 1, deletions: 0 },
    ]);
    await r.write('a.txt', new Uint8Array([0, 1, 2]));
    expect(await repo.files(head, WORKTREE)).toEqual([
      { status: 'M', path: 'a.txt', additions: null, deletions: null },
      { status: 'A', path: 'untracked.txt', additions: 1, deletions: 0 },
    ]);
    expect(r.git('diff', '--cached', '--name-status')).toBe(index);
  });

  test('reconciles recreated rename sources without affecting other renames', async () => {
    const r = await newRepo();
    await r.write('a.txt', LONG);
    await r.write('other.txt', 'different content\n');
    const head = r.commit('first');
    r.git('mv', 'a.txt', 'b.txt');
    r.git('mv', 'other.txt', 'moved.txt');
    const index = r.git('diff', '--cached', '--name-status');
    const repo = await Repo.open(r.dir);
    expect(await repo.files(head, WORKTREE)).toEqual([
      { status: 'R', path: 'b.txt', oldPath: 'a.txt', additions: 0, deletions: 0 },
      { status: 'R', path: 'moved.txt', oldPath: 'other.txt', additions: 0, deletions: 0 },
    ]);
    await r.write('a.txt', LONG);
    expect(await repo.files(head, WORKTREE)).toEqual([
      { status: 'A', path: 'b.txt', additions: 20, deletions: 0 },
      { status: 'R', path: 'moved.txt', oldPath: 'other.txt', additions: 0, deletions: 0 },
    ]);
    await r.write('a.txt', `${LONG}extra\n`);
    expect(await repo.files(head, WORKTREE)).toEqual([
      { status: 'M', path: 'a.txt', additions: 1, deletions: 0 },
      { status: 'A', path: 'b.txt', additions: 20, deletions: 0 },
      { status: 'R', path: 'moved.txt', oldPath: 'other.txt', additions: 0, deletions: 0 },
    ]);
    expect(await repo.blob(WORKTREE, 'a.txt')).toEqual({ kind: 'text', text: `${LONG}extra\n` });
    expect(await repo.blob(WORKTREE, 'b.txt')).toEqual({ kind: 'text', text: LONG });
    expect(r.git('diff', '--cached', '--name-status')).toBe(index);
  });

  test('identifies repositories nested two levels deep', async () => {
    const r = await newRepo();
    await r.write('root.txt', 'root\n');
    const head = r.commit('root');
    await r.write('child/child.txt', 'child\n');
    const child = path.join(r.dir, 'child');
    r.git('-C', child, 'init', '--quiet');
    r.git('-C', child, 'add', '-A');
    r.git('-C', child, 'commit', '-qm', 'child');
    await r.write('child/grand/n.txt', 'old\n');
    const grand = path.join(child, 'grand');
    r.git('-C', grand, 'init', '--quiet');
    r.git('-C', grand, 'add', '-A');
    r.git('-C', grand, 'commit', '-qm', 'grand');
    const grandHead = r.git('-C', grand, 'rev-parse', 'HEAD');
    await r.write('child/grand/n.txt', 'new\n');
    expect(await (await Repo.open(r.dir)).files(head, WORKTREE)).toEqual([
      {
        status: 'M',
        path: 'child/grand/n.txt',
        additions: 1,
        deletions: 1,
        repo: 'child/grand',
        fromRev: grandHead,
        toRev: WORKTREE,
        phase: 'uncommitted',
      },
    ]);
  });

  test('identifies a submodule inside a nested repository', async () => {
    const sub = await newRepo();
    await sub.write('n.txt', 'old\n');
    const subHead = sub.commit('grand');
    const r = await newRepo();
    await r.write('root.txt', 'root\n');
    const head = r.commit('root');
    await r.write('child/child.txt', 'child\n');
    const child = path.join(r.dir, 'child');
    r.git('-C', child, 'init', '--quiet');
    r.git('-C', child, 'add', '-A');
    r.git('-C', child, 'commit', '-qm', 'child');
    r.git('-C', child, '-c', 'protocol.file.allow=always', 'submodule', 'add', sub.dir, 'grand');
    r.git('-C', child, 'commit', '-qm', 'add grand');
    await r.write('child/grand/n.txt', 'new\n');
    expect(await (await Repo.open(r.dir)).files(head, WORKTREE)).toEqual([
      {
        status: 'M',
        path: 'child/grand/n.txt',
        additions: 1,
        deletions: 1,
        repo: 'child/grand',
        fromRev: subHead,
        toRev: WORKTREE,
        phase: 'uncommitted',
      },
    ]);
  });

  test('includes untracked files and nested repositories but skips ignored files', async () => {
    const r = await newRepo();
    await r.write('.gitignore', 'ignored.txt\n');
    await r.write('a.txt', 'a\n');
    const head = r.commit('first');
    await r.write('a.txt', 'a\nb\n');
    await r.write('untracked.txt', 'x\ny');
    await r.write('empty.txt', '');
    await r.write('ignored.txt', 'nope\n');
    await r.write('nested/inner.txt', 'inner\n');
    r.git('-C', path.join(r.dir, 'nested'), 'init', '--quiet');

    const repo = await Repo.open(r.dir);
    expect(await repo.files(head, WORKTREE)).toEqual([
      { status: 'M', path: 'a.txt', additions: 1, deletions: 0 },
      { status: 'A', path: 'empty.txt', additions: 0, deletions: 0 },
      {
        status: 'A',
        path: 'nested/inner.txt',
        additions: 1,
        deletions: 0,
        repo: 'nested',
        fromRev: EMPTY,
        toRev: WORKTREE,
        phase: 'uncommitted',
      },
      { status: 'A', path: 'untracked.txt', additions: 2, deletions: 0 },
    ]);
  });

  test('shows changes inside a nested repository from its HEAD to its working tree', async () => {
    const r = await newRepo();
    await r.write('root.txt', 'root\n');
    r.commit('first');
    await r.write('nested/n.txt', 'n\n');
    r.git('-C', path.join(r.dir, 'nested'), 'init', '--quiet');
    r.git('-C', path.join(r.dir, 'nested'), 'add', '-A');
    r.git('-C', path.join(r.dir, 'nested'), 'commit', '--quiet', '-m', 'n');
    const inner = r.git('-C', path.join(r.dir, 'nested'), 'rev-parse', 'HEAD');
    await r.write('nested/n.txt', 'n\nmore\n');

    const repo = await Repo.open(r.dir);
    expect(await repo.files(EMPTY, WORKTREE)).toEqual([
      {
        status: 'M',
        path: 'nested/n.txt',
        additions: 1,
        deletions: 0,
        repo: 'nested',
        fromRev: inner,
        toRev: WORKTREE,
        phase: 'uncommitted',
      },
      { status: 'A', path: 'root.txt', additions: 1, deletions: 0 },
    ]);
  });

  test('shows submodule commits as the files they change', async () => {
    const sub = await newRepo();
    await sub.write('a.txt', '1\n');
    sub.commit('one');
    await sub.write('a.txt', '1\n2\n');
    const old = sub.commit('two');

    const r = await newRepo();
    await r.write('root.txt', 'root\n');
    r.commit('first');
    r.git('-c', 'protocol.file.allow=always', 'submodule', 'add', sub.dir, 'sub');
    const pointer = r.commit('add submodule');
    await sub.write('a.txt', '1\n2\n3\n');
    const updated = sub.commit('three');
    r.git('-C', path.join(r.dir, 'sub'), 'fetch', '--quiet', 'origin');
    r.git('-C', path.join(r.dir, 'sub'), 'checkout', '--quiet', updated);

    const repo = await Repo.open(r.dir);
    expect(await repo.files(pointer, WORKTREE)).toEqual([
      {
        status: 'M',
        path: 'sub/a.txt',
        additions: 1,
        deletions: 0,
        repo: 'sub',
        fromRev: old,
        toRev: updated,
        phase: 'committed',
      },
    ]);

    await r.write('sub/a.txt', '1\n2\n3\n4\n');
    expect(await repo.files(pointer, WORKTREE)).toEqual([
      {
        status: 'M',
        path: 'sub/a.txt',
        additions: 1,
        deletions: 0,
        repo: 'sub',
        fromRev: old,
        toRev: updated,
        phase: 'committed',
      },
      {
        status: 'M',
        path: 'sub/a.txt',
        additions: 1,
        deletions: 0,
        repo: 'sub',
        fromRev: updated,
        toRev: WORKTREE,
        phase: 'uncommitted',
      },
    ]);

    r.git('add', 'sub');
    const bumped = r.commit('bump submodule');
    expect(await repo.files(pointer, bumped)).toEqual([
      {
        status: 'M',
        path: 'sub/a.txt',
        additions: 1,
        deletions: 0,
        repo: 'sub',
        fromRev: old,
        toRev: updated,
      },
    ]);

    // The parent already records the new commit, so only edits on top of it remain.
    expect(await repo.files(bumped, WORKTREE)).toEqual([
      {
        status: 'M',
        path: 'sub/a.txt',
        additions: 1,
        deletions: 0,
        repo: 'sub',
        fromRev: updated,
        toRev: WORKTREE,
        phase: 'uncommitted',
      },
    ]);
  });

  test('lists the working tree of a repository without commits', async () => {
    const r = await newRepo();
    await r.write('a.txt', 'a\n');
    const repo = await Repo.open(r.dir);
    expect(await repo.files(EMPTY, WORKTREE)).toEqual([{ status: 'A', path: 'a.txt', additions: 1, deletions: 0 }]);
  });
});

describe('Repo.tree', () => {
  test('lists files at a commit and in the working tree', async () => {
    const r = await newRepo();
    await r.write('.gitignore', 'ignored.txt\n');
    await r.write('src/b.ts', 'b\n');
    await r.write('a.txt', 'a\n');
    const c1 = r.commit('first');
    await r.write('new.txt', 'n\n');
    await r.write('ignored.txt', 'i\n');

    const repo = await Repo.open(r.dir);
    expect(await repo.tree(EMPTY)).toEqual([]);
    expect(await repo.tree(c1)).toEqual(['.gitignore', 'a.txt', 'src/b.ts']);
    expect(await repo.tree(WORKTREE)).toEqual(['.gitignore', 'a.txt', 'new.txt', 'src/b.ts']);
  });
});

describe('Repo.blob', () => {
  test('reads a working-tree file and rejects paths outside the repository', async () => {
    const r = await newRepo();
    await r.write('nested/file.txt', 'hello\n');

    const repo = await Repo.open(r.dir);
    expect(await repo.blob(WORKTREE, 'nested/file.txt')).toEqual({ kind: 'text', text: 'hello\n' });
    await expect(repo.blob(WORKTREE, `../${path.basename(r.dir)}-other/file.txt`)).rejects.toThrow(
      'path outside repository',
    );
  });

  test('reports missing, binary and directory paths in the working tree', async () => {
    const r = await newRepo();
    await r.write('bin.dat', new Uint8Array([1, 0, 2]));
    await mkdir(path.join(r.dir, 'dir'));

    const repo = await Repo.open(r.dir);
    expect(await repo.blob(WORKTREE, 'nope.txt')).toEqual({ kind: 'missing' });
    expect(await repo.blob(WORKTREE, 'bin.dat')).toEqual({ kind: 'binary' });
    expect(await repo.blob(WORKTREE, 'dir')).toEqual({ kind: 'missing' });
  });

  test('reads files at a commit', async () => {
    const r = await newRepo();
    await r.write('a.txt', 'old\n');
    await r.write('bin.dat', new Uint8Array([1, 0, 2]));
    const c1 = r.commit('first');
    await r.write('a.txt', 'new\n');

    const repo = await Repo.open(r.dir);
    expect(await repo.blob(c1, 'a.txt')).toEqual({ kind: 'text', text: 'old\n' });
    expect(await repo.blob(c1, 'bin.dat')).toEqual({ kind: 'binary' });
    expect(await repo.blob(c1, 'nope.txt')).toEqual({ kind: 'missing' });
    expect(await repo.blob(EMPTY, 'a.txt')).toEqual({ kind: 'missing' });
  });

  test('reads gitlink pointers when their commits are absent', async () => {
    const sub = await newRepo();
    await sub.write('n.txt', 'one\n');
    const one = sub.commit('one');
    await sub.write('n.txt', 'two\n');
    const two = sub.commit('two');
    const r = await newRepo();
    r.git('update-index', '--add', '--cacheinfo', '160000', one, 'deps/lib');
    r.git('commit', '-qm', 'one');
    const first = r.git('rev-parse', 'HEAD');
    r.git('update-index', '--add', '--cacheinfo', '160000', two, 'deps/lib');
    r.git('commit', '-qm', 'two');
    const second = r.git('rev-parse', 'HEAD');
    expect(() => r.git('cat-file', '-e', one)).toThrow();
    expect(() => r.git('cat-file', '-e', two)).toThrow();
    const repo = await Repo.open(r.dir);
    expect(await repo.files(first, second)).toEqual([{ status: 'M', path: 'deps/lib', additions: 1, deletions: 1 }]);
    expect(await repo.blob(first, 'deps/lib')).toEqual({ kind: 'text', text: `Subproject commit ${one}\n` });
    expect(await repo.blob(second, 'deps/lib')).toEqual({ kind: 'text', text: `Subproject commit ${two}\n` });
    expect(await repo.blob(first, 'deps/missing')).toEqual({ kind: 'missing' });
  });

  test('reports files over the size limit without reading them', async () => {
    const r = await newRepo();
    const size = 5 * 1024 * 1024 + 1;
    await r.write('big.txt', new Uint8Array(size).fill(0x61));
    const c1 = r.commit('big');

    const repo = await Repo.open(r.dir);
    expect(await repo.blob(WORKTREE, 'big.txt')).toEqual({ kind: 'tooLarge', size });
    expect(await repo.blob(c1, 'big.txt')).toEqual({ kind: 'tooLarge', size });
  });
});

describe('Repo.state', () => {
  /** main: m1 - m2; feature: m2 - f1 - f2. */
  async function branchRepo() {
    const r = await newRepo();
    await r.write('a.txt', '1\n');
    const m1 = r.commit('m1');
    const m2 = r.commit('m2');
    r.git('checkout', '--quiet', '-b', 'feature');
    const f1 = r.commit('f1');
    await r.write('a.txt', '2\n');
    const f2 = r.commit('f2\n\nbody');
    return { r, m1, m2, f1, f2 };
  }

  test('lists the branch commits against the given base', async () => {
    const { r, m2, f1, f2 } = await branchRepo();
    const repo = await Repo.open(r.dir);
    const state = await repo.state({ base: 'main', maxCommits: 10 });

    expect(state).toMatchObject({
      name: path.basename(repo.root),
      pr: null,
      branch: 'feature',
      head: f2,
      base: 'main',
      mergeBase: m2,
      dirty: false,
      truncated: false,
    });
    expect(state.commits.map((c) => c.sha)).toEqual([f2, f1]);
    expect(state.commits[0]).toMatchObject({ subject: 'f2', message: 'f2\n\nbody', author: 'Test', parents: [f1] });
  });

  test('truncates the list at maxCommits', async () => {
    const { r, f2 } = await branchRepo();
    const repo = await Repo.open(r.dir);
    const state = await repo.state({ base: 'main', maxCommits: 1 });
    expect(state.truncated).toBe(true);
    expect(state.commits.map((c) => c.sha)).toEqual([f2]);
  });

  test('falls back to recent history when the base has nothing to compare', async () => {
    const { r, m1, m2, f1, f2 } = await branchRepo();
    await r.write('untracked.txt', 'x\n');
    const repo = await Repo.open(r.dir);
    const state = await repo.state({ base: 'feature', maxCommits: 10 });
    expect(state.base).toBeNull();
    expect(state.mergeBase).toBeNull();
    expect(state.dirty).toBe(true);
    expect(state.commits.map((c) => c.sha)).toEqual([f2, f1, m2, m1]);
  });

  test('ignores a base that does not resolve', async () => {
    const { r } = await branchRepo();
    const repo = await Repo.open(r.dir);
    const state = await repo.state({ base: 'no-such-branch', maxCommits: 10 });
    expect(state.base).toBeNull();
    expect(state.commits).toHaveLength(4);
  });

  test('handles a repository without commits', async () => {
    const r = await newRepo();
    const repo = await Repo.open(r.dir);
    expect(await repo.state({ maxCommits: 10 })).toMatchObject({
      branch: 'main',
      head: null,
      base: null,
      mergeBase: null,
      dirty: false,
      commits: [],
      truncated: false,
    });
  });

  test('reports a detached HEAD without a branch', async () => {
    const { r, f1 } = await branchRepo();
    r.git('checkout', '--quiet', '--detach', f1);
    const repo = await Repo.open(r.dir);
    const state = await repo.state({ base: 'main', maxCommits: 10 });
    expect(state.branch).toBeNull();
    expect(state.commits.map((c) => c.sha)).toEqual([f1]);
  });
});

describe('Repo.detectBase', () => {
  test('skips repeated history walks and invalidates the result when refs change', async () => {
    const r = await newRepo();
    const root = r.commit('root');
    r.git('checkout', '-qb', 'parent');
    const parent = r.commit('parent');
    r.git('checkout', '-qb', 'child');
    r.commit('child');
    const child = Bun.spawn(
      [
        process.execPath,
        '-e',
        `
      import { Repo } from './git.ts';
      const repo = await Repo.open(process.env.TEST_REPO);
      for (const name of ['first', 'second']) {
        process.env.GIT_TRACE2_EVENT = process.env.TEST_REPO + '/.git/' + name;
        console.log(await repo.detectBase());
      }
    `,
      ],
      { cwd: import.meta.dir, env: { ...process.env, TEST_REPO: r.dir }, stdout: 'pipe', stderr: 'inherit' },
    );
    expect(await child.exited).toBe(0);
    expect((await new Response(child.stdout).text()).trim().split('\n')).toEqual(['parent', 'parent']);
    const walks = async (name: string) =>
      (await Bun.file(path.join(r.dir, '.git', name)).text())
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .filter((e) => e.event === 'start' && ['rev-list', 'merge-base'].includes(e.argv[1])).length;
    expect(await walks('first')).toBeGreaterThan(0);
    expect(await walks('second')).toBe(0);

    const repo = await Repo.open(r.dir);
    const check = async () => expect(await repo.detectBase()).toBe(await (await Repo.open(r.dir)).detectBase());
    await check();
    r.git('branch', '-f', 'parent', root);
    await check();
    r.git('branch', '-D', 'parent');
    await check();
    r.git('update-ref', 'refs/remotes/origin/main', parent);
    await check();
    r.git('branch', '-m', 'main-topic');
    await check();
    r.git('update-ref', 'refs/remotes/origin/main', root);
    await check();
    r.git('update-ref', '-d', 'refs/remotes/origin/main');
    await check();
    r.commit('next');
    await check();
  });

  test('picks the closest branch HEAD grew from', async () => {
    const r = await newRepo();
    r.commit('m1');
    r.git('checkout', '--quiet', '-b', 'parent');
    r.commit('p1');
    r.git('checkout', '--quiet', '-b', 'child');
    r.commit('c1');

    const repo = await Repo.open(r.dir);
    expect(await repo.detectBase()).toBe('parent');
  });

  test('prefers a first-parent ancestor over a branch merged into HEAD', async () => {
    const r = await newRepo();
    r.commit('m1');
    r.git('checkout', '--quiet', '-b', 'other');
    r.commit('o1');
    r.git('checkout', '--quiet', 'main');
    r.commit('m2');
    r.git('checkout', '--quiet', '-b', 'feature');
    r.git('merge', '--quiet', '--no-ff', '--no-edit', 'other');
    r.commit('f1');

    // `other..HEAD` has fewer commits than `main..HEAD`, but HEAD only merged it.
    const repo = await Repo.open(r.dir);
    expect(await repo.detectBase()).toBe('main');
  });

  test('falls back to origin/main without a candidate', async () => {
    const r = await newRepo();
    r.commit('m1');
    const repo = await Repo.open(r.dir);
    expect(await repo.detectBase()).toBe('origin/main');
  });
});
