import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** Isolates git from the user's global and system config (hooks, signing, autocrlf) for every git process. */
export async function isolateGit(): Promise<() => Promise<void>> {
  const dir = await mkdtemp(path.join(tmpdir(), 'monacodiff-gitconfig-'));
  const file = path.join(dir, 'gitconfig');
  await writeFile(
    file,
    '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n',
  );
  const saved = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM };
  process.env.GIT_CONFIG_GLOBAL = file;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  return async () => {
    restoreEnv('GIT_CONFIG_GLOBAL', saved.global);
    restoreEnv('GIT_CONFIG_NOSYSTEM', saved.nosystem);
    await rm(dir, { recursive: true, force: true });
  };
}

export function restoreEnv(key: string, value: string | undefined) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

export class TestRepo {
  readonly dir: string;

  private constructor(dir: string) {
    this.dir = dir;
  }

  static async create(opts: { bare?: boolean } = {}): Promise<TestRepo> {
    const repo = new TestRepo(await mkdtemp(path.join(tmpdir(), 'monacodiff-')));
    repo.git('init', '--quiet', ...(opts.bare ? ['--bare'] : []));
    return repo;
  }

  git(...args: string[]): string {
    return execFileSync('git', args, { cwd: this.dir, encoding: 'utf8' }).trim();
  }

  async write(rel: string, content: string | Uint8Array) {
    const file = path.join(this.dir, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }

  /** Stages everything and commits; returns the new commit's sha. */
  commit(message: string): string {
    this.git('add', '-A');
    this.git('commit', '--quiet', '--allow-empty', '-m', message);
    return this.git('rev-parse', 'HEAD');
  }

  async remove() {
    await rm(this.dir, { recursive: true, force: true });
  }
}
