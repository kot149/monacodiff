import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { EMPTY, LEFT, RIGHT, WORKTREE } from '../shared/types.ts';
import { PathCompare } from './compare.ts';
import { Repo } from './git.ts';
import type { PrSession } from './pr.ts';
import { loadSettings, sanitizeView, updateSettings } from './settings.ts';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
};

const REV = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

export interface ServerOptions {
  source: Repo | PathCompare;
  staticDir: string | null;
  base?: string;
  maxCommits: number;
  pr?: PrSession;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Checks a revision parameter: a full sha or one of `allowed`; with `pseudoOnly`, only `allowed`. */
function rev(value: string | null, allowed: string[], pseudoOnly = false): string {
  if (value && ((!pseudoOnly && REV.test(value)) || allowed.includes(value))) return value;
  throw new HttpError(400, `invalid revision: ${value}`);
}

async function readBody(req: IncomingMessage, limit = 64 * 1024): Promise<string> {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) throw new HttpError(413, 'body too large');
  }
  return body;
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

/** Rejects requests whose Host is not a loopback name, so a DNS rebinding page cannot read the repository. */
function isLocalHost(req: IncomingMessage): boolean {
  const host = (req.headers.host ?? '').replace(/:\d+$/, '');
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
}

/** Opens a repository nested below `source`, refusing paths that leave it through `..` or symlinks. */
async function openNestedRepo(source: Repo | PathCompare, rel: string): Promise<Repo | null> {
  if (!(source instanceof Repo) || !rel || path.isAbsolute(rel)) return null;
  try {
    const outer = await realpath(source.root);
    const dir = await realpath(path.resolve(source.root, rel));
    if (!dir.startsWith(outer + path.sep)) return null;
    const repo = await Repo.open(dir);
    return (await realpath(repo.root)) === dir ? repo : null;
  } catch {
    return null;
  }
}

async function serveStatic(dir: string, urlPath: string, res: ServerResponse) {
  let rel = decodeURIComponent(urlPath);
  if (rel === '/' || rel === '') rel = '/index.html';
  let file = path.resolve(dir, '.' + rel);
  if (!file.startsWith(dir + path.sep)) throw new HttpError(403, 'forbidden');
  try {
    if (!(await stat(file)).isFile()) throw new Error();
  } catch {
    file = path.join(dir, 'index.html');
  }
  const body = await readFile(file);
  const immutable = file.includes(`${path.sep}assets${path.sep}`);
  res.writeHead(200, {
    'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  res.end(body);
}

export function createAppServer(opts: ServerOptions): Server {
  const { source } = opts;
  // A path comparison has only its two sides as revisions, never commits.
  const compare = source instanceof PathCompare;
  const revs = compare
    ? { from: [LEFT], to: [RIGHT], any: [LEFT, RIGHT] }
    : { from: [EMPTY], to: [WORKTREE], any: [EMPTY, WORKTREE] };
  /** Nested repositories named by changed files, opened on demand. Missing ones are retried on the next request. */
  const nestedRepos = new Map<string, Promise<Repo | null>>();
  function nestedRepo(rel: string): Promise<Repo | null> {
    const cached = nestedRepos.get(rel);
    if (cached) return cached;
    const repo = openNestedRepo(source, rel).then((opened) => {
      if (!opened) nestedRepos.delete(rel);
      return opened;
    });
    nestedRepos.set(rel, repo);
    return repo;
  }
  return createServer(async (req, res) => {
    try {
      if (!isLocalHost(req)) throw new HttpError(403, 'forbidden host');
      const url = new URL(req.url ?? '/', 'http://localhost');
      const q = url.searchParams;

      if (url.pathname === '/api/settings') {
        if (req.method === 'GET') return sendJson(res, 200, (await loadSettings()).view);
        if (req.method === 'PUT') {
          // Requiring JSON forces a CORS preflight, which this server never approves, so other sites cannot write.
          if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, 'expected JSON');
          const raw = await readBody(req);
          let body: unknown;
          try {
            body = JSON.parse(raw);
          } catch {
            throw new HttpError(400, 'invalid JSON');
          }
          const patch = sanitizeView(body);
          const saved = await updateSettings((s) => Object.assign(s.view, patch));
          return sendJson(res, 200, saved.view);
        }
      }
      if (req.method !== 'GET') throw new HttpError(405, 'method not allowed');

      const param = (name: string, allowed: string[]) => rev(q.get(name), allowed, compare);
      switch (url.pathname) {
        case '/api/state':
          if (opts.pr && q.get('fetch') === '1') await opts.pr.fetch();
          return sendJson(res, 200, await source.state({ base: opts.base, maxCommits: opts.maxCommits, pr: opts.pr }));
        case '/api/files':
          return sendJson(res, 200, await source.files(param('from', revs.from), param('to', revs.to)));
        case '/api/tree':
          return sendJson(res, 200, await source.tree(param('rev', revs.any)));
        case '/api/blob': {
          const p = q.get('path');
          if (!p) throw new HttpError(400, 'missing path');
          const repoRel = q
            .get('repo')
            ?.replaceAll('\\', '/')
            .replace(/^\/+|\/+$/g, '');
          if (repoRel) {
            const nested = await nestedRepo(repoRel);
            if (!nested) throw new HttpError(400, 'invalid repository path');
            const inner = p.startsWith(`${repoRel}/`) ? p.slice(repoRel.length + 1) : null;
            if (inner === null) throw new HttpError(400, 'path outside repository');
            return sendJson(res, 200, await nested.blob(param('rev', revs.any), inner));
          }
          return sendJson(res, 200, await source.blob(param('rev', revs.any), p));
        }
      }
      if (url.pathname.startsWith('/api/')) throw new HttpError(404, 'not found');
      if (!opts.staticDir) throw new HttpError(404, 'frontend is served by the Vite dev server');
      await serveStatic(opts.staticDir, url.pathname, res);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (!res.headersSent) sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
      else res.end();
    }
  });
}
