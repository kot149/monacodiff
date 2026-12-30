import { describe, expect, test } from 'bun:test';
import { basename, buildTree, compact, isTestPath, sortedDirs } from './treeModel.ts';

const id = (p: string) => p;

describe('buildTree', () => {
  test('nests files under their directories', () => {
    const root = buildTree(['a.txt', 'src/b.ts', 'src/lib/c.ts'], id);
    expect(root.files).toEqual(['a.txt']);
    const src = root.dirs.get('src')!;
    expect(src).toMatchObject({ name: 'src', path: 'src', files: ['src/b.ts'] });
    expect(src.dirs.get('lib')).toMatchObject({ name: 'lib', path: 'src/lib', files: ['src/lib/c.ts'] });
  });
});

describe('compact', () => {
  test('joins chains of single-directory folders', () => {
    const root = buildTree(['a/b/c/file.ts'], id);
    const node = compact(root.dirs.get('a')!);
    expect(node.name).toBe('a/b/c');
    expect(node.path).toBe('a/b/c');
    expect(node.files).toEqual(['a/b/c/file.ts']);
  });

  test('stops at a directory with files or several subdirectories', () => {
    const root = buildTree(['a/x.ts', 'a/b/y.ts', 'p/q/1.ts', 'p/r/2.ts'], id);
    expect(compact(root.dirs.get('a')!).name).toBe('a');
    expect(compact(root.dirs.get('p')!).name).toBe('p');
  });
});

describe('sortedDirs', () => {
  test('sorts compacted subdirectories by name', () => {
    const root = buildTree(['zeta/1.ts', 'alpha/beta/2.ts', 'mid/3.ts'], id);
    expect(sortedDirs(root).map((d) => d.name)).toEqual(['alpha/beta', 'mid', 'zeta']);
  });
});

describe('isTestPath', () => {
  test('matches test files and everything inside test directories', () => {
    for (const path of [
      'foo.test.ts',
      'src/foo.spec.tsx',
      'foo_test.go',
      'lib/test_foo.py',
      'tests/data.json',
      'src/__tests__/foo.ts',
      'pkg/test/unit/helper.js',
    ]) {
      expect(isTestPath(path)).toBe(true);
    }
  });

  test('keeps similar names and non-test files', () => {
    for (const path of [
      'src/foo.ts',
      'contest.ts',
      'latest/user.ts',
      'tests-ui/index.ts',
      'foo.test.ts/assets/icon.svg',
      'src/test_utils.ts',
    ]) {
      expect(isTestPath(path)).toBe(false);
    }
  });
});

describe('basename', () => {
  test('returns the last path segment', () => {
    expect(basename('a/b/c.ts')).toBe('c.ts');
    expect(basename('c.ts')).toBe('c.ts');
  });
});
