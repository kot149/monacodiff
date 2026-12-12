import { execFile } from 'node:child_process';
import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  LEFT,
  RIGHT,
  type Blob,
  type ChangedFile,
  type CompareInfo,
  type FileStatus,
  type RepoState,
} from '../shared/types.ts';
import { GitError, readFileBlob } from './git.ts';

/** Runs `git diff --no-index`, which exits with 1 when the inputs differ. */
function diffNoIndex(cwd: string, args: string[], exclusions: string[] = []): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['diff', '--no-index', '-z', '--no-color', '--no-ext-diff', ...args, ...exclusions],
      { cwd, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err && err.code === 129 && exclusions.length > 0) {
          // Older Git versions reject pathspecs in no-index comparisons.
          resolve(diffNoIndex(cwd, args));
        } else if (err && err.code !== 1)
          reject(new GitError(`git diff --no-index: ${stderr.toString().trim() || err.message}`));
        else resolve(stdout.toString('utf8'));
      },
    );
  });
}

const isGitDir = (rel: string) => rel.split('/').includes('.git');

/**
 * Two files or two directories compared with `git diff --no-index`, as the LEFT and RIGHT pseudo revisions.
 * Paths are relative to each directory; a file comparison has one path per side, the file's name.
 * `.git` directories are left out.
 */
export class PathCompare {
  readonly info: CompareInfo;

  private constructor(info: CompareInfo) {
    this.info = info;
  }

  static async open(left: string, right: string): Promise<PathCompare> {
    const [l, r] = await Promise.all(
      [left, right].map(async (p) => {
        let st;
        try {
          st = await stat(p);
        } catch {
          throw new GitError(`no such file or directory: ${p}`);
        }
        if (st.isDirectory()) return { abs: path.resolve(p), dir: true };
        if (!st.isFile()) throw new GitError(`not a regular file or directory: ${p}`);
        // A symlinked file is compared by its content, so both sides are resolved to real files.
        return { abs: await realpath(p), dir: false };
      }),
    );
    if (l.dir !== r.dir) throw new GitError('cannot compare a file with a directory');
    return new PathCompare({ kind: l.dir ? 'dir' : 'file', left: l.abs, right: r.abs });
  }

  /** Directory that paths of `rev` are relative to. */
  private root(rev: string): string {
    const p = this.side(rev);
    return this.info.kind === 'dir' ? p : path.dirname(p);
  }

  private side(rev: string): string {
    if (rev === LEFT) return this.info.left;
    if (rev === RIGHT) return this.info.right;
    throw new GitError(`invalid revision: ${rev}`);
  }

  async state(): Promise<RepoState> {
    const { left, right } = this.info;
    return {
      name: `${path.basename(left)} ↔ ${path.basename(right)}`,
      pr: null,
      compare: this.info,
      root: this.root(RIGHT),
      branch: null,
      head: null,
      base: null,
      mergeBase: null,
      dirty: false,
      commits: [],
      truncated: false,
    };
  }

  /** The path relative to whichever compared directory it lies in; with nested directories, the inner one. */
  private rel(p: string): string {
    const slashes = (s: string) => (path.sep === '\\' ? s.replaceAll('\\', '/') : s);
    const file = slashes(p);
    const prefixes = [this.info.left, this.info.right]
      .map((d) => `${slashes(d)}/`)
      .filter((d) => file.startsWith(d))
      .toSorted((a, b) => b.length - a.length);
    return prefixes.length > 0 ? file.slice(prefixes[0].length) : file;
  }

  /** Changed files from LEFT to RIGHT, the only direction there is. */
  async files(from: string, to: string): Promise<ChangedFile[]> {
    if (from !== LEFT || to !== RIGHT) throw new GitError(`invalid range: ${from}..${to}`);
    const { kind, left, right } = this.info;
    const cwd = path.dirname(left);
    const rename = kind === 'dir' ? ['-M'] : [];
    const exclusions = kind === 'dir' ? [':(exclude,glob)**/.git', ':(exclude,glob)**/.git/**'] : [];
    const [nameStatus, numstat] = await Promise.all([
      diffNoIndex(cwd, [...rename, '--name-status', '--', left, right], exclusions),
      diffNoIndex(cwd, [...rename, '--numstat', '--', left, right], exclusions),
    ]);

    if (kind === 'file') {
      if (!nameStatus) return [];
      const [add, del] = numstat.split('\t');
      const name = path.basename(right);
      const oldName = path.basename(left);
      return [
        {
          status: 'M',
          path: name,
          ...(oldName !== name && { oldPath: oldName }),
          additions: add === '-' ? null : Number(add),
          deletions: del === '-' ? null : Number(del),
        },
      ];
    }

    const files = new Map<string, ChangedFile>();
    const ns = nameStatus.split('\0');
    for (let i = 0; i < ns.length - 1;) {
      const code = ns[i++];
      const status = code[0] as FileStatus;
      const oldPath = status === 'R' || status === 'C' ? this.rel(ns[i++]) : undefined;
      const p = this.rel(ns[i++]);
      if (isGitDir(p) || (oldPath && isGitDir(oldPath))) continue;
      files.set(p, { status, path: p, ...(oldPath && { oldPath }), additions: null, deletions: null });
    }

    // Every --no-index numstat record names both sides ("add\tdel\t", old, new), with /dev/null for a missing one.
    const nm = numstat.split('\0');
    for (let i = 0; i < nm.length - 1;) {
      const [add, del, p] = nm[i++].split('\t');
      let target = p;
      if (p === '') {
        const oldP = nm[i++];
        const newP = nm[i++];
        target = newP === '/dev/null' ? oldP : newP;
      }
      const f = files.get(this.rel(target));
      if (f && add !== '-') {
        f.additions = Number(add);
        f.deletions = Number(del);
      }
    }
    return [...files.values()].toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  /** Every file path of one side. Symlinked directories are listed as files, not followed. */
  async tree(rev: string): Promise<string[]> {
    if (this.info.kind === 'file') return [path.basename(this.side(rev))];
    const out: string[] = [];
    const walk = async (dir: string, prefix: string) => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        if (e.name === '.git') continue;
        if (e.isDirectory()) await walk(path.join(dir, e.name), `${prefix}${e.name}/`);
        else out.push(prefix + e.name);
      }
    };
    await walk(this.root(rev), '');
    return out.toSorted();
  }

  async blob(rev: string, rel: string): Promise<Blob> {
    if (this.info.kind === 'file' && rel !== path.basename(this.side(rev))) return { kind: 'missing' };
    return readFileBlob(this.root(rev), rel);
  }
}
