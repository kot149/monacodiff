import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { request, type Server } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EMPTY, LEFT, RIGHT, WORKTREE } from '../shared/types.ts';
import { PathCompare } from './compare.ts';
import { Repo } from './git.ts';
import { createAppServer } from './server.ts';
import { TestRepo, isolateGit, restoreEnv } from './testRepo.ts';

interface Response {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function send(
  server: Server,
  urlPath: string,
  opts: { method?: string; host?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Response> {
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: urlPath,
        method: opts.method ?? 'GET',
        headers: { host: opts.host ?? `127.0.0.1:${port}`, ...opts.headers },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end(opts.body);
  });
}

function listen(server: Server): Promise<Server> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

let restoreGit: () => Promise<void>;
let repo: TestRepo;
let configDir: string;
let staticDir: string;
let savedConfigHome: string | undefined;
let api: Server;
let app: Server;
let head: string;

beforeAll(async () => {
  restoreGit = await isolateGit();
  repo = await TestRepo.create();
  await repo.write('a.txt', 'a\n');
  head = repo.commit('first');
  await repo.write('a.txt', 'a\nb\n');

  configDir = await mkdtemp(path.join(tmpdir(), 'monacodiff-config-'));
  savedConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = configDir;

  staticDir = await mkdtemp(path.join(tmpdir(), 'monacodiff-static-'));
  await mkdir(path.join(staticDir, 'assets'));
  await writeFile(path.join(staticDir, 'index.html'), '<!doctype html>index');
  await writeFile(path.join(staticDir, 'assets', 'app.js'), 'console.log(1)');
  await writeFile(path.join(path.dirname(staticDir), `${path.basename(staticDir)}-secret.txt`), 'secret');

  const r = await Repo.open(repo.dir);
  api = await listen(createAppServer({ source: r, staticDir: null, base: 'main', maxCommits: 10 }));
  app = await listen(createAppServer({ source: r, staticDir, base: 'main', maxCommits: 10 }));
});

afterAll(async () => {
  api.close();
  app.close();
  restoreEnv('XDG_CONFIG_HOME', savedConfigHome);
  await rm(path.join(path.dirname(staticDir), `${path.basename(staticDir)}-secret.txt`), { force: true });
  await Promise.all([repo.remove(), rm(configDir, { recursive: true }), rm(staticDir, { recursive: true })]);
  await restoreGit();
});

describe('API', () => {
  test('rejects requests for a non-loopback Host', async () => {
    const res = await send(api, '/api/state', { host: 'evil.example.com' });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: 'forbidden host' });
  });

  test('accepts localhost and IPv6 loopback Host names', async () => {
    expect((await send(api, '/api/state', { host: 'localhost:1234' })).status).toBe(200);
    expect((await send(api, '/api/state', { host: '[::1]:1234' })).status).toBe(200);
  });

  test('serves the repository state', async () => {
    const res = await send(api, '/api/state');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(JSON.parse(res.body)).toMatchObject({ head, dirty: true, branch: 'main' });
  });

  test('serves changed files, trees and blobs', async () => {
    const files = await send(api, `/api/files?from=${head}&to=${WORKTREE}`);
    expect(JSON.parse(files.body)).toEqual([{ status: 'M', path: 'a.txt', additions: 1, deletions: 0 }]);

    const tree = await send(api, `/api/tree?rev=${head}`);
    expect(JSON.parse(tree.body)).toEqual(['a.txt']);

    const blob = await send(api, `/api/blob?rev=${head}&path=a.txt`);
    expect(JSON.parse(blob.body)).toEqual({ kind: 'text', text: 'a\n' });
  });

  test('rejects revisions that are not full shas or allowed pseudo revisions', async () => {
    for (const p of [
      '/api/files?from=HEAD&to=WORKTREE',
      `/api/files?from=${head}&to=EMPTY`,
      '/api/tree?rev=--output=x',
      '/api/blob?rev=main&path=a.txt',
      '/api/tree',
    ]) {
      const res = await send(api, p);
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body).error).toStartWith('invalid revision');
    }
  });

  test('requires a path for blobs', async () => {
    const res = await send(api, `/api/blob?rev=${head}`);
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: 'missing path' });
  });

  test('rejects a working-tree path outside the repository', async () => {
    const res = await send(api, `/api/blob?rev=${WORKTREE}&path=../outside.txt`);
    expect(res.status).toBe(500);
    expect(JSON.parse(res.body).error).toContain('path outside repository');
  });

  test('answers unknown endpoints and methods', async () => {
    expect((await send(api, '/api/nope')).status).toBe(404);
    expect((await send(api, '/api/state', { method: 'POST' })).status).toBe(405);
    expect((await send(api, '/index.html')).status).toBe(404);
  });
});

describe('API for nested repositories', () => {
  let outer: TestRepo;
  let nestedServer: Server;
  let nestedHead: string;

  beforeAll(async () => {
    outer = await TestRepo.create();
    await outer.write('root.txt', 'root\n');
    outer.commit('first');
    await outer.write('nested/n.txt', 'old\n');
    outer.git('-C', path.join(outer.dir, 'nested'), 'init', '--quiet');
    outer.git('-C', path.join(outer.dir, 'nested'), 'add', '-A');
    outer.git('-C', path.join(outer.dir, 'nested'), 'commit', '--quiet', '-m', 'n');
    nestedHead = outer.git('-C', path.join(outer.dir, 'nested'), 'rev-parse', 'HEAD');
    await outer.write('nested/n.txt', 'new\n');
    nestedServer = await listen(
      createAppServer({ source: await Repo.open(outer.dir), staticDir: null, maxCommits: 10 }),
    );
  });

  afterAll(async () => {
    nestedServer.close();
    await outer.remove();
  });

  test('lists nested files and reads either side from the nested repository', async () => {
    const files = await send(nestedServer, `/api/files?from=${EMPTY}&to=${WORKTREE}`);
    expect(JSON.parse(files.body)).toEqual([
      {
        status: 'M',
        path: 'nested/n.txt',
        additions: 1,
        deletions: 1,
        repo: 'nested',
        fromRev: nestedHead,
        toRev: WORKTREE,
        phase: 'uncommitted',
      },
      { status: 'A', path: 'root.txt', additions: 1, deletions: 0 },
    ]);

    const oldBlob = await send(nestedServer, `/api/blob?rev=${nestedHead}&path=nested/n.txt&repo=nested`);
    expect(JSON.parse(oldBlob.body)).toEqual({ kind: 'text', text: 'old\n' });
    const newBlob = await send(nestedServer, `/api/blob?rev=${WORKTREE}&path=nested/n.txt&repo=nested`);
    expect(JSON.parse(newBlob.body)).toEqual({ kind: 'text', text: 'new\n' });
  });

  test('serves both sides of a repository nested two levels deep', async () => {
    const root = await TestRepo.create();
    let server: Server | undefined;
    try {
      await root.write('root.txt', 'root\n');
      const rootHead = root.commit('root');
      await root.write('child/child.txt', 'child\n');
      const child = path.join(root.dir, 'child');
      root.git('-C', child, 'init', '--quiet');
      root.git('-C', child, 'add', '-A');
      root.git('-C', child, 'commit', '-qm', 'child');
      await root.write('child/grand/n.txt', 'old\n');
      const grand = path.join(child, 'grand');
      root.git('-C', grand, 'init', '--quiet');
      root.git('-C', grand, 'add', '-A');
      root.git('-C', grand, 'commit', '-qm', 'grand');
      const grandHead = root.git('-C', grand, 'rev-parse', 'HEAD');
      await root.write('child/grand/n.txt', 'new\n');
      server = await listen(createAppServer({ source: await Repo.open(root.dir), staticDir: null, maxCommits: 10 }));
      const response = await send(server, `/api/files?from=${rootHead}&to=${WORKTREE}`);
      expect(response.status).toBe(200);
      const [file] = JSON.parse(response.body);
      expect(file).toMatchObject({
        path: 'child/grand/n.txt',
        repo: 'child/grand',
        fromRev: grandHead,
        toRev: WORKTREE,
      });
      for (const [rev, text] of [
        [file.fromRev, 'old\n'],
        [file.toRev, 'new\n'],
      ]) {
        const params = new URLSearchParams({ rev, path: file.path, repo: file.repo });
        const blob = await send(server, `/api/blob?${params}`);
        expect(blob.status).toBe(200);
        expect(JSON.parse(blob.body)).toEqual({ kind: 'text', text });
      }
    } finally {
      server?.close();
      await root.remove();
    }
  });

  test('rejects repository paths that are not a nested repository', async () => {
    for (const repoRel of ['..', 'nope', path.basename(outer.dir)]) {
      const res = await send(
        nestedServer,
        `/api/blob?rev=WORKTREE&path=nested/n.txt&repo=${encodeURIComponent(repoRel)}`,
      );
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body)).toEqual({ error: 'invalid repository path' });
    }
    const outside = await send(nestedServer, `/api/blob?rev=WORKTREE&path=root.txt&repo=nested`);
    expect(outside.status).toBe(400);
    expect(JSON.parse(outside.body)).toEqual({ error: 'path outside repository' });
  });
});

describe('API for a path comparison', () => {
  let dir: string;
  let compare: Server;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'monacodiff-compare-'));
    await writeFile(path.join(dir, 'a.txt'), 'a\n');
    await writeFile(path.join(dir, 'b.txt'), 'b\n');
    const source = await PathCompare.open(path.join(dir, 'a.txt'), path.join(dir, 'b.txt'));
    compare = await listen(createAppServer({ source, staticDir: null, maxCommits: 10 }));
  });

  afterAll(async () => {
    compare.close();
    await rm(dir, { recursive: true, force: true });
  });

  test('serves the comparison through LEFT and RIGHT', async () => {
    const files = await send(compare, `/api/files?from=${LEFT}&to=${RIGHT}`);
    expect(JSON.parse(files.body)).toEqual([
      { status: 'M', path: 'b.txt', oldPath: 'a.txt', additions: 1, deletions: 1 },
    ]);
    const blob = await send(compare, `/api/blob?rev=${LEFT}&path=a.txt`);
    expect(JSON.parse(blob.body)).toEqual({ kind: 'text', text: 'a\n' });
  });

  test('rejects commit revisions and the repository pseudo revisions', async () => {
    for (const p of [
      `/api/files?from=${RIGHT}&to=${LEFT}`,
      `/api/files?from=${'0'.repeat(40)}&to=${RIGHT}`,
      `/api/tree?rev=${WORKTREE}`,
      `/api/blob?rev=${'0'.repeat(40)}&path=a.txt`,
    ]) {
      const res = await send(compare, p);
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body).error).toStartWith('invalid revision');
    }
  });
});

describe('settings API', () => {
  test('requires a JSON content type to write', async () => {
    const res = await send(api, '/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'text/plain' },
      body: '{"theme":"dark"}',
    });
    expect(res.status).toBe(415);
  });

  test('rejects invalid JSON', async () => {
    const res = await send(api, '/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    expect(res.status).toBe(400);
  });

  test('rejects a body over the size limit', async () => {
    const res = await send(api, '/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(70 * 1024) }),
    });
    expect(res.status).toBe(413);
  });

  test('saves only valid view settings and returns them', async () => {
    const put = await send(api, '/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ theme: 'dark', wordWrap: true, sideBySide: 'no', bogus: 1 }),
    });
    expect(put.status).toBe(200);
    expect(JSON.parse(put.body)).toMatchObject({ theme: 'dark', wordWrap: true, sideBySide: true });
    expect(JSON.parse(put.body)).not.toHaveProperty('bogus');

    const get = await send(api, '/api/settings');
    expect(JSON.parse(get.body)).toMatchObject({ theme: 'dark', wordWrap: true });
  });
});

describe('static files', () => {
  test('serves index.html for the root and unknown paths', async () => {
    for (const p of ['/', '/some/client/route']) {
      const res = await send(app, p);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(res.headers['cache-control']).toBe('no-cache');
      expect(res.body).toBe('<!doctype html>index');
    }
  });

  test('serves hashed assets as immutable', async () => {
    const res = await send(app, '/assets/app.js');
    expect(res.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(res.headers['cache-control']).toContain('immutable');
  });

  test('refuses paths that escape the static directory', async () => {
    const res = await send(app, `/..%2f${path.basename(staticDir)}-secret.txt`);
    expect(res.status).toBe(403);
    expect(res.body).not.toContain('secret');
  });
});
