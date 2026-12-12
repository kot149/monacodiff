import { expect, test } from 'bun:test';
import { RefreshOrder } from './refresh-order.ts';

function harness() {
  const requests: { fetch: boolean; response: { resolve: () => void; reject: (error: unknown) => void } }[] = [];
  const errors: unknown[] = [];
  const secondStarted = Promise.withResolvers<void>();
  let active = 0;
  let maxActive = 0;
  let initialized = false;
  let hashApplications = 0;
  const queue = new RefreshOrder(
    async (fetch) => {
      active++;
      maxActive = Math.max(maxActive, active);
      const response = Promise.withResolvers<void>();
      requests.push({ fetch, response });
      if (requests.length === 2) secondStarted.resolve();
      try {
        await response.promise;
        if (!initialized) {
          initialized = true;
          hashApplications++;
        }
      } finally {
        active--;
      }
    },
    (error) => {
      errors.push(error);
    },
  );
  return {
    queue,
    requests,
    errors,
    secondStarted: secondStarted.promise,
    maxActive: () => maxActive,
    hashApplications: () => hashApplications,
  };
}

test('initial loading serializes a queued focus refresh and applies hash only once', async () => {
  const h = harness();
  const done = h.queue.request();
  void h.queue.request();
  expect(h.requests).toHaveLength(1);
  h.requests[0].response.resolve();
  await h.secondStarted;
  expect(h.requests.map((r) => r.fetch)).toEqual([false, false]);
  h.requests[1].response.resolve();
  await done;
  expect(h.maxActive()).toBe(1);
  expect(h.hashApplications()).toBe(1);
});

test('coalesces a manual refresh and focus behind a focus without losing fetch', async () => {
  const h = harness();
  const done = h.queue.request();
  void h.queue.request(true);
  void h.queue.request();
  h.requests[0].response.resolve();
  await h.secondStarted;
  expect(h.requests.map((r) => r.fetch)).toEqual([false, true]);
  h.requests[1].response.resolve();
  await done;
  expect(h.maxActive()).toBe(1);
});

test('a focus alone remains local', async () => {
  const h = harness();
  const done = h.queue.request();
  h.requests[0].response.resolve();
  await done;
  expect(h.requests.map((r) => r.fetch)).toEqual([false]);
});

test('an initial failure runs the queued retry and applies hash on its first success', async () => {
  const h = harness();
  const done = h.queue.request();
  void h.queue.request();
  h.requests[0].response.reject(new Error('initial'));
  await h.secondStarted;
  expect(h.hashApplications()).toBe(0);
  expect(h.requests).toHaveLength(2);
  h.requests[1].response.resolve();
  await done;
  expect(h.hashApplications()).toBe(1);
  expect(h.errors).toHaveLength(1);
});

test('a failed manual refresh permits later refreshes', async () => {
  const h = harness();
  const first = h.queue.request(true);
  h.requests[0].response.reject(new Error('manual'));
  await first;
  const next = h.queue.request();
  h.requests[1].response.resolve();
  await next;
  expect(h.requests.map((r) => r.fetch)).toEqual([true, false]);
  expect(h.errors).toHaveLength(1);
});
