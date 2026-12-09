import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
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
