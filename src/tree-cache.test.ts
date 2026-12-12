import { expect, test } from 'bun:test';
import { RIGHT, WORKTREE } from '../shared/types.ts';
import { TreeCache } from './tree-cache.ts';

function harness(rev: string) {
  const cache = new TreeCache();
  const requests: { resolve: (paths: string[]) => void; reject: (error: unknown) => void }[] = [];
  const errors: unknown[] = [];
  let paths: string[] = [];
  let current = rev;
  const load = (force = false, collapsed = false) => {
    if (force) cache.invalidate();
    return cache.load(
      current,
      collapsed,
      () => current,
      () => {
        const request = Promise.withResolvers<string[]>();
        requests.push(request);
        return request.promise;
      },
      (result) => {
        paths = result;
      },
      (error) => {
        errors.push(error);
      },
    );
  };
  return {
    cache,
    requests,
    errors,
    load,
    paths: () => paths,
    select: (next: string) => {
      current = next;
      cache.select(next);
    },
  };
}

test.each([WORKTREE, RIGHT])('%s is invalidated while collapsed and fetched once on expansion', async (rev) => {
  const h = harness(rev);
  const initial = h.load();
  h.requests[0].resolve(['old']);
  await initial;
  await h.load(true, true);
  expect(h.requests).toHaveLength(1);
  const expanded = h.load();
  h.requests[1].resolve(['new']);
  await expanded;
  await h.load();
  expect(h.requests).toHaveLength(2);
  expect(h.paths()).toEqual(['new']);
});

test('a fixed revision is reused and a failed request can be retried', async () => {
  const h = harness('abc123');
  const first = h.load();
  h.requests[0].reject(new Error('tree failed'));
  await first;
  const retry = h.load();
  h.requests[1].resolve(['file']);
  await retry;
  await h.load(false, true);
  await h.load();
  expect(h.requests).toHaveLength(2);
  expect(h.paths()).toEqual(['file']);
  expect(h.errors).toHaveLength(1);
});

test.each(['success', 'failure'])('newer success ignores older %s for the same revision', async (outcome) => {
  const h = harness(WORKTREE);
  const a = h.load(true);
  const b = h.load(true);
  h.requests[1].resolve(['new']);
  await b;
  if (outcome === 'success') h.requests[0].resolve(['old']);
  else h.requests[0].reject(new Error('stale'));
  await a;
  await h.load();
  expect(h.paths()).toEqual(['new']);
  expect(h.errors).toEqual([]);
  expect(h.requests).toHaveLength(2);
});

test('older success after newer failure is not cached', async () => {
  const h = harness(WORKTREE);
  const a = h.load(true);
  const b = h.load(true);
  h.requests[1].reject(new Error('new failure'));
  await b;
  h.requests[0].resolve(['old']);
  await a;
  const retry = h.load();
  expect(h.requests).toHaveLength(3);
  h.requests[2].resolve(['new']);
  await retry;
  expect(h.paths()).toEqual(['new']);
  expect(h.errors).toHaveLength(1);
});

test('collapsed invalidation discards an in-flight response', async () => {
  const h = harness(WORKTREE);
  const old = h.load();
  await h.load(true, true);
  h.requests[0].resolve(['old']);
  await old;
  expect(h.paths()).toEqual([]);
  const expanded = h.load();
  h.requests[1].resolve(['new']);
  await expanded;
  expect(h.requests).toHaveLength(2);
  expect(h.paths()).toEqual(['new']);
});

test('changing revisions invalidates an in-flight request even if switched back', async () => {
  const h = harness('a');
  const old = h.load();
  h.select('b');
  h.select('a');
  h.requests[0].resolve(['old']);
  await old;
  const fresh = h.load();
  h.requests[1].resolve(['new']);
  await fresh;
  expect(h.paths()).toEqual(['new']);
});
