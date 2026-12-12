import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LEFT, RIGHT } from '../shared/types.ts';
import { PathCompare } from './compare.ts';
import { isolateGit } from './testRepo.ts';

let restoreGit: () => Promise<void>;
let dir: string;
let left: string;
let right: string;

async function write(rel: string, content: string | Uint8Array) {
  const file = path.join(dir, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

beforeAll(async () => {
  restoreGit = await isolateGit();
  dir = await mkdtemp(path.join(tmpdir(), 'monacodiff-compare-'));
  left = path.join(dir, 'left');
  right = path.join(dir, 'right');
  await write('left/same.txt', 'same\n');
  await write('right/same.txt', 'same\n');
  await write('left/changed.txt', 'a\nb\n');
  await write('right/changed.txt', 'a\nB\nc\n');
  await write('left/sub/gone.txt', 'gone\n');
  await write('right/sub/new.txt', 'new\n');
  await write('left/old-name.txt', 'one\ntwo\nthree\nfour\n');
  await write('right/sub/new-name.txt', 'one\ntwo\nthree\nfour\n');
  await write('left/data.bin', new Uint8Array([0, 1, 2]));
  await write('right/data.bin', new Uint8Array([0, 1, 3]));
  await write('left/.git/HEAD', 'x\n');
  await write('right/.git/HEAD', 'y\n');
  await write('outside.txt', 'secret\n');
  await symlink(dir, path.join(right, 'escape'));
  await write('one.txt', '1\n2\n');
  await write('two.txt', '1\n3\n');
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  await restoreGit();
});

describe('PathCompare.open', () => {
  test('rejects a missing path and a file compared with a directory', async () => {
    await expect(PathCompare.open(left, path.join(dir, 'nope'))).rejects.toThrow('no such file or directory');
    await expect(PathCompare.open(left, path.join(dir, 'one.txt'))).rejects.toThrow('cannot compare a file');
  });
});

describe('directory comparison', () => {
  test('lists changed, added, deleted and renamed files without .git', async () => {
    const c = await PathCompare.open(left, right);
    expect(await c.files(LEFT, RIGHT)).toEqual([
      { status: 'M', path: 'changed.txt', additions: 2, deletions: 1 },
      { status: 'M', path: 'data.bin', additions: null, deletions: null },
      { status: 'A', path: 'escape', additions: 1, deletions: 0 },
      { status: 'D', path: 'sub/gone.txt', additions: 0, deletions: 1 },
      { status: 'R', path: 'sub/new-name.txt', oldPath: 'old-name.txt', additions: 0, deletions: 0 },
      { status: 'A', path: 'sub/new.txt', additions: 1, deletions: 0 },
    ]);
  });

  test('excludes .git before matching renames at every depth and in both directions', async () => {
    for (const prefix of ['', 'nested/']) {
      const fixture = prefix ? 'nested-collision' : 'root-collision';
      for (const side of ['left', 'clean-left']) await write(`${fixture}/${side}/${prefix}old.txt`, 'same\ntext\n');
      for (const side of ['right', 'clean-right']) await write(`${fixture}/${side}/${prefix}new.txt`, 'same\ntext\n');
      await write(`${fixture}/left/${prefix}.git/new.txt`, 'same\ntext\n');
      await write(`${fixture}/right/${prefix}.git/old.txt`, 'same\ntext\n');

      const actual = await PathCompare.open(path.join(dir, fixture, 'left'), path.join(dir, fixture, 'right'));
      const clean = await PathCompare.open(
        path.join(dir, fixture, 'clean-left'),
        path.join(dir, fixture, 'clean-right'),
      );
      const files = await actual.files(LEFT, RIGHT);
      expect(files).toEqual([
        { status: 'R', path: `${prefix}new.txt`, oldPath: `${prefix}old.txt`, additions: 0, deletions: 0 },
      ]);
      expect(files).toEqual(await clean.files(LEFT, RIGHT));
      expect(await actual.tree(LEFT)).toEqual([`${prefix}old.txt`]);
      expect(await actual.tree(RIGHT)).toEqual([`${prefix}new.txt`]);

      const reverse = await PathCompare.open(path.join(dir, fixture, 'right'), path.join(dir, fixture, 'left'));
      const cleanReverse = await PathCompare.open(
        path.join(dir, fixture, 'clean-right'),
        path.join(dir, fixture, 'clean-left'),
      );
      const reversed = await reverse.files(LEFT, RIGHT);
      expect(reversed).toEqual([
        { status: 'R', path: `${prefix}old.txt`, oldPath: `${prefix}new.txt`, additions: 0, deletions: 0 },
      ]);
      expect(reversed).toEqual(await cleanReverse.files(LEFT, RIGHT));
    }
  });

  test('preserves additions, deletions, binaries and symlinks when .git content matches', async () => {
    await write('excluded/left/.git/new.txt', 'new\nfile\n');
    await write('excluded/right/new.txt', 'new\nfile\n');
    await write('excluded/right/nested/.git/gone.txt', 'gone\naway\n');
    await write('excluded/left/nested/gone.txt', 'gone\naway\n');
    await write('excluded/left/data.bin', new Uint8Array([0, 1]));
    await write('excluded/right/data.bin', new Uint8Array([0, 2]));
    await symlink('new.txt', path.join(dir, 'excluded/right/link'));
    const c = await PathCompare.open(path.join(dir, 'excluded/left'), path.join(dir, 'excluded/right'));
    expect(await c.files(LEFT, RIGHT)).toEqual([
      { status: 'M', path: 'data.bin', additions: null, deletions: null },
      { status: 'A', path: 'link', additions: 1, deletions: 0 },
      { status: 'D', path: 'nested/gone.txt', additions: 0, deletions: 2 },
      { status: 'A', path: 'new.txt', additions: 2, deletions: 0 },
    ]);
    expect(await c.tree(LEFT)).toEqual(['data.bin', 'nested/gone.txt']);
    expect(await c.tree(RIGHT)).toEqual(['data.bin', 'link', 'new.txt']);
  });

  test('excludes a .git file from rename candidates', async () => {
    await write('git-file/left/.git', 'same\ntext\n');
    await write('git-file/left/old.txt', 'same\ntext\n');
    await write('git-file/right/new.txt', 'same\ntext\n');
    const c = await PathCompare.open(path.join(dir, 'git-file/left'), path.join(dir, 'git-file/right'));
    expect(await c.files(LEFT, RIGHT)).toEqual([
      { status: 'R', path: 'new.txt', oldPath: 'old.txt', additions: 0, deletions: 0 },
    ]);
  });

  test('falls back to the original comparison when Git rejects pathspecs', async () => {
    const realGit = Bun.which('git');
    if (!realGit) throw new Error('git not found');
    const bin = path.join(dir, 'old-git-bin');
    await mkdir(bin);
    const wrapper = path.join(bin, 'git');
    await writeFile(
      wrapper,
      `#!/bin/sh
for arg do
  case "$arg" in
    ':(exclude,glob)'*) echo 'usage: git diff --no-index' >&2; exit 129 ;;
  esac
done
exec ${JSON.stringify(realGit)} "$@"
`,
    );
    await chmod(wrapper, 0o755);
    const originalPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ''}`;
    try {
      const c = await PathCompare.open(left, right);
      expect(await c.files(LEFT, RIGHT)).toEqual([
        { status: 'M', path: 'changed.txt', additions: 2, deletions: 1 },
        { status: 'M', path: 'data.bin', additions: null, deletions: null },
        { status: 'A', path: 'escape', additions: 1, deletions: 0 },
        { status: 'D', path: 'sub/gone.txt', additions: 0, deletions: 1 },
        { status: 'R', path: 'sub/new-name.txt', oldPath: 'old-name.txt', additions: 0, deletions: 0 },
        { status: 'A', path: 'sub/new.txt', additions: 1, deletions: 0 },
      ]);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  test('only diffs from left to right', async () => {
    const c = await PathCompare.open(left, right);
    await expect(c.files(RIGHT, LEFT)).rejects.toThrow('invalid range');
  });

  test('lists each side without .git and without following symlinked directories', async () => {
    const c = await PathCompare.open(left, right);
    expect(await c.tree(LEFT)).toEqual(['changed.txt', 'data.bin', 'old-name.txt', 'same.txt', 'sub/gone.txt']);
    expect(await c.tree(RIGHT)).toEqual([
      'changed.txt',
      'data.bin',
      'escape',
      'same.txt',
      'sub/new-name.txt',
      'sub/new.txt',
    ]);
  });

  test('reads files of each side and refuses paths outside it', async () => {
    const c = await PathCompare.open(left, right);
    expect(await c.blob(LEFT, 'changed.txt')).toEqual({ kind: 'text', text: 'a\nb\n' });
    expect(await c.blob(RIGHT, 'changed.txt')).toEqual({ kind: 'text', text: 'a\nB\nc\n' });
    expect(await c.blob(LEFT, 'sub/new.txt')).toEqual({ kind: 'missing' });
    await expect(c.blob(RIGHT, '../outside.txt')).rejects.toThrow('path outside');
    await expect(c.blob(RIGHT, 'escape/outside.txt')).rejects.toThrow('path outside');
  });

  test('reports itself as a comparison without commits', async () => {
    const c = await PathCompare.open(left, right);
    expect(await c.state()).toMatchObject({
      name: 'left ↔ right',
      compare: { kind: 'dir', left, right },
      root: right,
      commits: [],
      dirty: false,
    });
  });
});

describe('file comparison', () => {
  test('shows one entry named after the right file, with the left name as the old path', async () => {
    const c = await PathCompare.open(path.join(dir, 'one.txt'), path.join(dir, 'two.txt'));
    expect(await c.files(LEFT, RIGHT)).toEqual([
      { status: 'M', path: 'two.txt', oldPath: 'one.txt', additions: 1, deletions: 1 },
    ]);
    expect(await c.tree(LEFT)).toEqual(['one.txt']);
    expect(await c.blob(LEFT, 'one.txt')).toEqual({ kind: 'text', text: '1\n2\n' });
    expect(await c.blob(RIGHT, 'two.txt')).toEqual({ kind: 'text', text: '1\n3\n' });
    expect(await c.blob(RIGHT, 'outside.txt')).toEqual({ kind: 'missing' });
  });

  test('has no changes for identical files', async () => {
    const c = await PathCompare.open(path.join(left, 'same.txt'), path.join(right, 'same.txt'));
    expect(await c.files(LEFT, RIGHT)).toEqual([]);
  });
});
