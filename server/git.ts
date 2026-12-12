import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  EMPTY,
  WORKTREE,
  type Blob,
  type ChangePhase,
  type ChangedFile,
  type Commit,
  type FileStatus,
  type RepoState,
} from '../shared/types.ts';
import type { PrSession } from './pr.ts';

const EMPTY_TREE_SHA1 = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const EMPTY_TREE_SHA256 = '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321';
const MAX_BLOB_BYTES = 5 * 1024 * 1024;

export class GitError extends Error {}

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  execFile('git', args, { cwd, env, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (err) reject(new GitError(`git ${args.join(' ')}: ${stderr.toString().trim() || err.message}`, { cause: err }));
    else resolve(stdout);
  });
  return promise;
}

async function gitText(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return (await git(cwd, args, env)).toString('utf8');
}

async function gitOk(cwd: string, args: string[]): Promise<string | null> {
  try {
    return (await gitText(cwd, args)).trim();
  } catch {
    return null;
  }
}

function applyStats(files: Map<string, ChangedFile>, numstat: string) {
  const records = numstat.split('\0');
  for (let i = 0; i < records.length - 1;) {
    const record = records[i++];
    const first = record.indexOf('\t');
    const second = record.indexOf('\t', first + 1);
    const name = record.slice(second + 1);
    // A rename stores both paths in the next two NUL-delimited fields.
    const file = files.get(name || (i++, records[i++]));
    if (file && record[0] !== '-') {
      file.additions = Number(record.slice(0, first));
      file.deletions = Number(record.slice(first + 1, second));
    }
  }
}

export class Repo {
  /** Working tree root, or the git directory of a bare repository. */
  readonly root: string;
  readonly bare: boolean;
  private emptyTree: string;
  private prBases = new Map<string, Promise<string | null>>();
  private detectedBase?: { key: string; ref: string };

  private constructor(root: string, bare: boolean, emptyTree: string) {
    this.root = root;
    this.bare = bare;
    this.emptyTree = emptyTree;
  }

  static async open(dir: string): Promise<Repo> {
    let root = await gitOk(dir, ['rev-parse', '--show-toplevel']);
    let bare = false;
    if (!root && (await gitOk(dir, ['rev-parse', '--is-bare-repository'])) === 'true') {
      root = path.resolve(dir, (await gitOk(dir, ['rev-parse', '--git-dir'])) ?? '.');
      bare = true;
    }
    if (!root) throw new GitError(`not inside a git repository: ${dir}`);
    const format = await gitOk(root, ['rev-parse', '--show-object-format']);
    return new Repo(root, bare, format === 'sha256' ? EMPTY_TREE_SHA256 : EMPTY_TREE_SHA1);
  }

  private assertWorktree(rev: string) {
    if (rev === WORKTREE && this.bare) throw new GitError('bare repository has no working tree');
  }

  /** The candidate ref with the fewest commits between it and HEAD, preferring ancestors of HEAD. */
  async detectBase(): Promise<string> {
    let cacheable = true;
    const query = async (args: string[], allowMissing = false) => {
      try {
        return (await gitText(this.root, args)).trim();
      } catch (err) {
        const cause = err instanceof GitError ? err.cause : null;
        if (!allowMissing || !(cause instanceof Error && 'code' in cause && cause.code === 1)) cacheable = false;
        return null;
      }
    };
    const [origin, current, info, replacements, refs] = await Promise.all([
      query(['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'], true),
      query(['rev-parse', '--abbrev-ref', 'HEAD']),
      query(['rev-parse', '--is-shallow-repository', '--git-path', 'info/grafts', '--verify', 'HEAD^{commit}']),
      query([
        'for-each-ref',
        '--count=1',
        '--format=%(objectname)',
        process.env.GIT_REPLACE_REF_BASE || 'refs/replace',
      ]),
      query([
        'for-each-ref',
        '--sort=-committerdate',
        '--count=50',
        '--format=%(refname:short)%09%(objectname)',
        'refs/heads',
        'refs/remotes/origin',
      ]),
    ]);
    const defaultBase = origin || 'origin/main';
    const [shallow, grafts, head] = info?.split('\n') ?? [];
    if (!head) return defaultBase;
    const defaultOid = await query(['rev-parse', '--verify', '--quiet', `${defaultBase}^{commit}`], true);
    // Shallow boundaries, grafts and replacement objects can change ancestry without moving branch tips.
    if (shallow !== 'false' || replacements || (await Bun.file(path.resolve(this.root, grafts)).exists()))
      cacheable = false;
    const key = [head, current, defaultBase, defaultOid, refs].join('\n');
    if (cacheable && this.detectedBase?.key === key) return this.detectedBase.ref;
    const candidates = new Map<string, string>();
    if (defaultOid) candidates.set(defaultBase, defaultOid);
    for (const line of refs ? refs.split('\n') : []) {
      const [ref, oid] = line.split('\t');
      if (!candidates.has(ref)) candidates.set(ref, oid);
    }

    let best: { ref: string; rank: number; ahead: number } | null = null;
    for (const [ref, oid] of candidates) {
      if (!ref || ref === current || ref === `origin/${current}` || ref === 'origin/HEAD') continue;
      const ahead = Number(await query(['rev-list', '--count', `${oid}..${head}`]));
      if (!(ahead > 0)) continue;
      const ancestor = await query(['merge-base', '--is-ancestor', oid, head], true);
      let rank = 1;
      if (ancestor !== null) {
        // A branch merged through a second parent is an ancestor, but not a first-parent base.
        const n = await query(['rev-list', '--first-parent', '--count', `${oid}..${head}`]);
        if (n !== null && (await query(['rev-parse', '--verify', '--quiet', `${head}~${n}^{commit}`])) === oid)
          rank = 0;
      }
      if (!best || rank < best.rank || (rank === best.rank && ahead < best.ahead)) best = { ref, rank, ahead };
    }
    const ref = !best || best.ref === 'origin' ? defaultBase : best.ref;
    this.detectedBase = cacheable ? { key, ref } : undefined;
    return ref;
  }

  /** Base branch of the open pull request for `branch`, looked up once per branch with `gh`; null without one. */
  private prBase(branch: string): Promise<string | null> {
    let base = this.prBases.get(branch);
    if (!base) {
      base = this.lookupPrBase(branch);
      this.prBases.set(branch, base);
    }
    return base;
  }

  private async lookupPrBase(branch: string): Promise<string | null> {
    const out = await new Promise<string | null>((resolve) => {
      execFile(
        'gh',
        ['pr', 'view', branch, '--json', 'baseRefName,state'],
        { cwd: this.root, timeout: 15_000 },
        (err, stdout) => resolve(err ? null : stdout.toString()),
      );
    });
    let view: { baseRefName?: string; state?: string };
    try {
      view = JSON.parse(out ?? '');
    } catch {
      return null;
    }
    if (view.state !== 'OPEN' || !view.baseRefName) return null;
    const remote = (await gitOk(this.root, ['config', `branch.${branch}.remote`])) || 'origin';
    for (const ref of [`${remote}/${view.baseRefName}`, view.baseRefName]) {
      if (await gitOk(this.root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])) return ref;
    }
    return null;
  }

  async state(opts: { base?: string; maxCommits: number; pr?: PrSession }): Promise<RepoState> {
    if (opts.pr) return this.prState(opts.pr, opts.maxCommits);
    const head = await gitOk(this.root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    const branch = await gitOk(this.root, ['symbolic-ref', '--short', '--quiet', 'HEAD']);
    const status = await gitText(this.root, ['status', '--porcelain', '-z', '--untracked-files=all']);

    let base: string | null = null;
    let mergeBase: string | null = null;
    let commits: Commit[] = [];
    if (head) {
      const baseRef = opts.base ?? (branch && (await this.prBase(branch))) ?? (await this.detectBase());
      if (await gitOk(this.root, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`])) {
        commits = await this.log(`${baseRef}..HEAD`, opts.maxCommits + 1);
        if (commits.length > 0) {
          base = baseRef;
          mergeBase = await gitOk(this.root, ['merge-base', baseRef, 'HEAD']);
        }
      }
      if (commits.length === 0) commits = await this.log('HEAD', opts.maxCommits + 1);
    }
    const truncated = commits.length > opts.maxCommits;
    if (truncated) commits = commits.slice(0, opts.maxCommits);

    return {
      name: path.basename(this.root),
      pr: null,
      compare: null,
      root: this.root,
      branch,
      head,
      base,
      mergeBase,
      dirty: status.length > 0,
      commits,
      truncated,
    };
  }

  /** Commits of a pull request, measured from its base branch like GitHub's "Files changed" (`base...head`). */
  private async prState(pr: PrSession, maxCommits: number): Promise<RepoState> {
    const head = await gitOk(this.root, ['rev-parse', '--verify', '--quiet', `${pr.headRef}^{commit}`]);
    if (!head) throw new GitError(`PR head not fetched: ${pr.headRef}`);
    let commits = await this.log(`${pr.baseRef}..${head}`, maxCommits + 1);
    const truncated = commits.length > maxCommits;
    if (truncated) commits = commits.slice(0, maxCommits);
    return {
      name: pr.info.repo,
      pr: pr.info,
      compare: null,
      root: this.root,
      branch: pr.info.headRefName,
      head,
      base: pr.info.baseRefName,
      mergeBase: await gitOk(this.root, ['merge-base', pr.baseRef, head]),
      dirty: false,
      commits,
      truncated,
    };
  }

  private async log(range: string, max: number): Promise<Commit[]> {
    const out = await gitOk(this.root, [
      'log',
      '--first-parent',
      `-n${max}`,
      '--format=%H%x1f%h%x1f%P%x1f%an%x1f%aI%x1f%s%x1f%B%x1e',
      range,
      '--',
    ]);
    if (!out) return [];
    return out
      .split('\x1e')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((rec) => {
        const [sha, short, parents, author, date, subject, message] = rec.split('\x1f');
        return {
          sha,
          short,
          parents: parents ? parents.split(' ') : [],
          author,
          date,
          subject,
          message: message.trim(),
        };
      });
  }

  private treeish(rev: string): string {
    return rev === EMPTY ? this.emptyTree : rev;
  }

  /** Changed files from `from` to `to`, including changes inside submodules and nested repositories. */
  async files(from: string, to: string): Promise<ChangedFile[]> {
    this.assertWorktree(to);
    return this.filesAt(from, to, '', '', new Set([await realpath(this.root)]));
  }

  /**
   * Files of one repository, with `prefix` and `repoRel` naming where it sits under the outer repository.
   * A submodule is diffed between its recorded commits (or its committed and uncommitted changes), and an
   * untracked nested repository between its HEAD and its working tree. `phase` labels files of a nested
   * repository by the part of its history they come from.
   */
  private async filesAt(
    from: string,
    to: string,
    prefix: string,
    repoRel: string,
    seen: Set<string>,
    phase?: ChangePhase,
  ): Promise<ChangedFile[]> {
    this.assertWorktree(to);
    const range = to === WORKTREE ? [this.treeish(from)] : [this.treeish(from), to];
    const common = ['diff', '-M', '-z', '--no-color', '--no-ext-diff', '--ignore-submodules=none'];
    const [raw, numstat] = await Promise.all([
      gitText(this.root, [...common, '--raw', '--abbrev=64', ...range, '--']),
      gitText(this.root, [...common, '--numstat', ...range, '--']),
    ]);

    const files = new Map<string, ChangedFile>();
    /** Changed entries that point at a submodule commit on one or both sides. */
    const gitlinks = new Map<string, { oldSha: string | null; newSha: string | null }>();
    const records = raw.split('\0');
    for (let i = 0; i < records.length - 1;) {
      const meta = records[i++];
      if (!meta.startsWith(':')) continue;
      const [oldMode, newMode, oldSha, newSha, ...rest] = meta.slice(1).split(' ');
      const status = (rest.at(-1) ?? '')[0] as FileStatus;
      const oldPath = status === 'R' || status === 'C' ? records[i++] : undefined;
      const p = records[i++];
      files.set(p, { status, path: p, ...(oldPath && { oldPath }), additions: null, deletions: null });
      if (oldMode === '160000' || newMode === '160000') {
        gitlinks.set(p, {
          oldSha: oldMode === '160000' ? oldSha : null,
          newSha: newMode === '160000' ? newSha : null,
        });
      }
    }

    applyStats(files, numstat);

    const nested: ChangedFile[] = [];

    if (to === WORKTREE) {
      const untracked = new Set(
        (await gitText(this.root, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0'),
      );
      untracked.delete('');
      const recreated = new Set<string>();
      for (const file of files.values()) {
        if (file.status === 'D' && untracked.delete(file.path)) recreated.add(file.path);
        if (file.status === 'R' && file.oldPath && untracked.delete(file.oldPath)) {
          recreated.add(file.oldPath);
          recreated.add(file.path);
        }
      }
      if (recreated.size) await this.compareRecreated(from, recreated, files);
      for (const p of untracked) {
        if (files.has(p)) continue;
        // A nested repository is listed as "dir/"; show its own changes under that directory.
        if (p.endsWith('/')) {
          const rel = p.slice(0, -1);
          const child = await this.child(rel, seen);
          if (!child) continue;
          const head = await gitOk(child.root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
          try {
            nested.push(
              ...(await child.filesAt(
                head ?? EMPTY,
                WORKTREE,
                `${prefix}${rel}/`,
                `${prefix}${rel}`,
                new Set(seen),
                phase ?? 'uncommitted',
              )),
            );
          } catch {
            // Keep the untracked directory out of the list when its history cannot be read.
          }
          continue;
        }
        files.set(p, { status: 'A', path: p, additions: await this.countLines(p), deletions: 0 });
      }
    }

    for (const [rel, link] of gitlinks) {
      if (!files.has(rel)) continue;
      const child = await this.child(rel, seen);
      if (!child) continue;
      const childPrefix = `${prefix}${rel}/`;
      const childRepo = `${prefix}${rel}`;

      if (to !== WORKTREE) {
        if (!link.newSha) continue;
        try {
          const inner = await child.filesAt(link.oldSha ?? EMPTY, link.newSha, childPrefix, childRepo, new Set(seen));
          if (inner.length > 0) {
            files.delete(rel);
            nested.push(...inner);
          }
        } catch {
          // The commit may not be checked out here; the submodule pointer diff remains in the list.
        }
        continue;
      }

      // A submodule in the working tree has two parts: commits not yet recorded by the parent, and edits
      // on top of the submodule's HEAD. Keep them separate so the Changes pane can group them.
      const head = await gitOk(child.root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
      const committed: ChangedFile[] = [];
      const uncommitted: ChangedFile[] = [];
      let resolved = true;
      if (head) {
        try {
          committed.push(
            ...(await child.filesAt(link.oldSha ?? EMPTY, head, childPrefix, childRepo, new Set(seen), 'committed')),
          );
        } catch {
          resolved = false;
        }
      }
      if (resolved) {
        try {
          uncommitted.push(
            ...(await child.filesAt(head ?? EMPTY, WORKTREE, childPrefix, childRepo, new Set(seen), 'uncommitted')),
          );
        } catch {
          resolved = false;
        }
      }
      if (resolved && committed.length + uncommitted.length > 0) {
        files.delete(rel);
        nested.push(...committed, ...uncommitted);
      }
    }

    const own = [...files.values()].map((f) => ({
      ...f,
      path: prefix + f.path,
      ...(f.oldPath && { oldPath: prefix + f.oldPath }),
      ...(repoRel && { repo: repoRel, fromRev: from, toRev: to }),
      ...(phase && { phase }),
    }));
    return [...own, ...nested].toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  /** Compare recreated paths against the original tree without staging anything in the user's repo. */
  private async compareRecreated(from: string, recreated: Set<string>, files: Map<string, ChangedFile>) {
    const dir = await mkdtemp(path.join(tmpdir(), 'monacodiff-index-'));
    try {
      const objects = path.join(dir, 'objects');
      await mkdir(objects);
      const originalObjects = path.resolve(
        this.root,
        (await gitText(this.root, ['rev-parse', '--git-path', 'objects'])).trim(),
      );
      const env = {
        ...process.env,
        GIT_INDEX_FILE: path.join(dir, 'index'),
        GIT_OBJECT_DIRECTORY: objects,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: [
          JSON.stringify(originalObjects),
          process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES,
        ]
          .filter(Boolean)
          .join(path.delimiter),
      };
      const paths = [...recreated];
      await git(this.root, ['read-tree', this.treeish(from)], env);
      await git(this.root, ['--literal-pathspecs', 'add', '-f', '--', ...paths], env);
      const commonCached = ['--literal-pathspecs', 'diff', '--cached', '--no-renames', '-z'];
      const [names, stats] = await Promise.all([
        gitText(this.root, [...commonCached, '--name-status', this.treeish(from), '--', ...paths], env),
        gitText(this.root, [...commonCached, '--numstat', this.treeish(from), '--', ...paths], env),
      ]);
      for (const key of recreated) files.delete(key);
      const records = names.split('\0');
      for (let i = 0; i + 1 < records.length; i += 2) {
        const status = records[i] as FileStatus;
        const p = records[i + 1];
        if (status === 'A' || status === 'M' || status === 'T') {
          files.set(p, { status, path: p, additions: null, deletions: null });
        }
      }
      applyStats(files, stats);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Opens the repository rooted exactly at `rel`, when it is a real directory below this repository. */
  private async child(rel: string, seen: Set<string>): Promise<Repo | null> {
    try {
      const outer = await realpath(this.root);
      const dir = await realpath(path.join(this.root, rel));
      if (!dir.startsWith(outer + path.sep)) return null;
      const repo = await Repo.open(dir);
      if ((await realpath(repo.root)) !== dir || seen.has(dir)) return null;
      seen.add(dir);
      return repo;
    } catch {
      return null;
    }
  }

  /** Every file path at `rev`; for the working tree, tracked plus untracked but not ignored files. */
  async tree(rev: string): Promise<string[]> {
    if (rev === EMPTY) return [];
    this.assertWorktree(rev);
    const out =
      rev === WORKTREE
        ? await gitText(this.root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
        : await gitText(this.root, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', rev]);
    const paths = new Set(out.split('\0').filter((p) => p && !p.endsWith('/')));
    return [...paths].toSorted();
  }

  private async countLines(rel: string): Promise<number | null> {
    const blob = await this.blob(WORKTREE, rel);
    if (blob.kind !== 'text') return null;
    if (blob.text === '') return 0;
    const n = blob.text.split('\n').length;
    return blob.text.endsWith('\n') ? n - 1 : n;
  }

  async blob(rev: string, rel: string): Promise<Blob> {
    if (rev === EMPTY) return { kind: 'missing' };
    this.assertWorktree(rev);
    if (rev === WORKTREE) return readFileBlob(this.root, rel);
    const spec = `${rev}:${rel}`;
    const size = await gitOk(this.root, ['cat-file', '-s', spec]);
    if (size === null) {
      const tree = await gitOk(this.root, ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', rev, '--', rel]);
      for (const entry of tree?.split('\0') ?? []) {
        const tab = entry.indexOf('\t');
        if (tab < 0 || entry.slice(tab + 1) !== rel) continue;
        const [mode, type, oid] = entry.slice(0, tab).split(' ');
        if (mode === '160000' && type === 'commit') return { kind: 'text', text: `Subproject commit ${oid}\n` };
      }
      return { kind: 'missing' };
    }
    if (Number(size) > MAX_BLOB_BYTES) return { kind: 'tooLarge', size: Number(size) };
    // Submodule entries are commits, not blobs; show the pinned commit like `git diff` does.
    const type = await gitOk(this.root, ['cat-file', '-t', spec]);
    if (type === 'commit')
      return { kind: 'text', text: `Subproject commit ${await gitOk(this.root, ['rev-parse', spec])}\n` };
    return decodeBlob(await git(this.root, ['cat-file', 'blob', spec]));
  }
}

function decodeBlob(buf: Buffer): Blob {
  if (buf.subarray(0, 8000).includes(0)) return { kind: 'binary' };
  return { kind: 'text', text: new TextDecoder('utf-8').decode(buf) };
}

/**
 * Reads the file `rel` under the directory `root` from disk. A symlink is shown as its target, like git does.
 * Paths that leave `root`, also through a symlinked directory, are refused.
 */
export async function readFileBlob(root: string, rel: string): Promise<Blob> {
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(path.join(root, path.sep))) throw new GitError(`path outside repository: ${rel}`);
  let st;
  try {
    st = await lstat(abs);
  } catch {
    return { kind: 'missing' };
  }
  if (st.isSymbolicLink()) return { kind: 'text', text: await readlink(abs) };
  if (!st.isFile()) return { kind: 'missing' };
  const real = await realpath(abs);
  if (!real.startsWith(path.join(await realpath(root), path.sep)))
    throw new GitError(`path outside repository: ${rel}`);
  if (st.size > MAX_BLOB_BYTES) return { kind: 'tooLarge', size: st.size };
  return decodeBlob(await readFile(abs));
}
