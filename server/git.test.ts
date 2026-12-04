import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WORKTREE } from '../shared/types.ts';
import { Repo } from './git.ts';

test('reads a working-tree file and rejects paths outside the repository', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'monacodiff-'));
  try {
    execFileSync('git', ['init', '--quiet'], { cwd: dir });
    await mkdir(path.join(dir, 'nested'));
    await writeFile(path.join(dir, 'nested', 'file.txt'), 'hello\n');

    const repo = await Repo.open(dir);
    expect(await repo.blob(WORKTREE, 'nested/file.txt')).toEqual({ kind: 'text', text: 'hello\n' });
    await expect(repo.blob(WORKTREE, `../${path.basename(dir)}-other/file.txt`)).rejects.toThrow(
      'path outside repository',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
