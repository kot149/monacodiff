import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PullRequestInfo } from '../shared/types.ts';
import { GitError, Repo } from './git.ts';
import { loadSettings, updateSettings } from './settings.ts';

export interface PrRef {
  host: string;
  owner: string;
  repo: string;
  number: number;
}

/** Refs the PR is fetched into, kept out of refs/heads and refs/remotes so they do not show up as branches. */
export interface PrSession {
  info: PullRequestInfo;
  baseRef: string;
  headRef: string;
  fetch(): Promise<void>;
}

/** Runs a command and resolves with its stdout. */
export type Runner = (cmd: string, args: string[], cwd?: string) => Promise<string>;

export function run(cmd: string, args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new GitError(`${cmd} ${args.join(' ')}: ${stderr.toString().trim() || err.message}`));
      else resolve(stdout.toString());
    });
  });
}

export function parsePrUrl(arg: string): PrRef | null {
  let url: URL;
  try {
    url = new URL(arg);
  } catch {
    return null;
  }
  const m = url.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/(\d+)(\/|$)/);
  if (!m) return null;
  return { host: url.host, owner: m[1], repo: m[2], number: Number(m[3]) };
}

/**
 * `host/owner/repo` of a remote URL. SSH host aliases such as `git@github.com-work:owner/repo.git`
 * are mapped back to the real host by dropping the suffix after the domain.
 */
export function remoteKey(remoteUrl: string): string | null {
  const m =
    remoteUrl.match(/^(?:ssh:\/\/)?[^@/]+@([^:/]+)(?::\d+)?[:/](.+?)(?:\.git)?\/?$/) ??
    remoteUrl.match(/^(?:https?|git):\/\/(?:[^@/]+@)?([^/]+)\/(.+?)(?:\.git)?\/?$/);
  if (!m) return null;
  const host = m[1].toLowerCase().replace(/^(.*\.[a-z]+)-[^.]*$/, '$1');
  return `${host}/${m[2].toLowerCase()}`;
}

function prKey(ref: PrRef): string {
  return `${ref.host}/${ref.owner}/${ref.repo}`.toLowerCase();
}

async function remotes(repo: Repo): Promise<{ name: string; key: string }[]> {
  const out = await run('git', ['remote', '-v'], repo.root).catch(() => '');
  return out.split('\n').flatMap((line) => {
    const [name, url, kind] = line.split(/\s+/);
    const key = kind === '(fetch)' ? remoteKey(url) : null;
    return key ? [{ name, key }] : [];
  });
}

async function findRemote(dir: string, ref: PrRef): Promise<{ repo: Repo; remote: string } | null> {
  let repo: Repo;
  try {
    repo = await Repo.open(dir);
  } catch {
    return null;
  }
  const remote = (await remotes(repo)).find((r) => r.key === prKey(ref));
  return remote ? { repo, remote: remote.name } : null;
}

/** Records `repo` in the settings as the local clone of each of its remotes, writing only when something changes. */
export async function rememberClone(repo: Repo): Promise<void> {
  if (repo.bare) return;
  const keys = [...new Set((await remotes(repo)).map((r) => r.key))];
  const settings = await loadSettings();
  if (keys.every((k) => settings.clones[k] === repo.root)) return;
  await updateSettings((s) => {
    for (const k of keys) s.clones[k] = repo.root;
  });
}

/** The clone to fetch into: `dir` if it matches, then the clone remembered in the settings, else null. */
async function localClone(ref: PrRef, dir: string): Promise<{ repo: Repo; remote: string } | null> {
  const here = await findRemote(dir, ref);
  if (here) {
    await rememberClone(here.repo);
    return here;
  }
  const saved = (await loadSettings()).clones[prKey(ref)];
  if (!saved) return null;
  const there = await findRemote(saved, ref);
  if (!there) {
    await updateSettings((s) => {
      if (s.clones[prKey(ref)] === saved) delete s.clones[prKey(ref)];
    });
  }
  return there;
}

function cacheDir(ref: PrRef): string {
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(base, 'monacodiff', ref.host, ref.owner, `${ref.repo}.git`);
}

/**
 * Makes the PR's base and head commits available locally: in `dir` when it is a clone of the PR's repository,
 * else in the clone remembered in the settings, else in a blob-less bare clone under the cache directory,
 * whose file contents are downloaded on demand. `runner` runs the `gh` and network-facing `git` commands.
 */
export async function openPr(ref: PrRef, dir: string, runner: Runner = run): Promise<{ repo: Repo; pr: PrSession }> {
  const url = `https://${ref.host}/${ref.owner}/${ref.repo}/pull/${ref.number}`;

  let found = await localClone(ref, dir);
  if (!found) {
    const cache = cacheDir(ref);
    if (!existsSync(cache)) {
      await mkdir(path.dirname(cache), { recursive: true });
      console.log(`monacodiff: cloning ${ref.owner}/${ref.repo} into ${cache}`);
      await runner('gh', [
        'repo',
        'clone',
        `https://${ref.host}/${ref.owner}/${ref.repo}`,
        cache,
        '--',
        '--bare',
        '--filter=blob:none',
      ]);
    }
    found = { repo: await Repo.open(cache), remote: 'origin' };
  }

  const { repo, remote } = found;
  const prefix = `refs/monacodiff/pr/${createHash('sha256').update(prKey(ref)).digest('hex')}/${ref.number}`;
  const pr: PrSession = {
    info: {
      number: ref.number,
      title: '',
      url,
      state: '',
      author: '',
      repo: `${ref.owner}/${ref.repo}`,
      baseRefName: '',
      headRefName: '',
    },
    baseRef: `${prefix}/base`,
    headRef: `${prefix}/head`,
    async fetch() {
      const view = JSON.parse(
        await runner('gh', [
          'pr',
          'view',
          url,
          '--json',
          'number,title,url,state,baseRefName,baseRefOid,headRefName,author,isCrossRepository,headRepositoryOwner',
        ]),
      );
      Object.assign(pr.info, {
        title: view.title,
        url: view.url,
        state: view.state,
        author: view.author?.login ?? '',
        baseRefName: view.baseRefName,
        headRefName: view.isCrossRepository
          ? `${view.headRepositoryOwner?.login}:${view.headRefName}`
          : view.headRefName,
      });
      await runner(
        'git',
        [
          'fetch',
          '--quiet',
          '--no-tags',
          '--refmap=',
          remote,
          `+refs/heads/${view.baseRefName}:${pr.baseRef}`,
          `+refs/pull/${ref.number}/head:${pr.headRef}`,
        ],
        repo.root,
      );
      // A merged PR is already contained in its base branch; the base as of the merge (baseRefOid) gives its own changes.
      if (view.state === 'MERGED' && view.baseRefOid) {
        await runner('git', ['update-ref', pr.baseRef, view.baseRefOid], repo.root).catch(() => {});
      }
    },
  };
  console.log(`monacodiff: fetching PR #${ref.number} into ${repo.root}`);
  await pr.fetch();
  return { repo, pr };
}
