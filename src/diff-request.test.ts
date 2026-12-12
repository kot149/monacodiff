import { expect, test } from 'bun:test';
import { DiffRequest } from './diff-request.ts';

function deferred<T>() {
  return Promise.withResolvers<T>();
}

function harness() {
  const lists = new DiffRequest();
  const blobs = new DiffRequest();
  let files: string[] = [];
  let selection = '';
  let header = '';
  let display = '';
  const errors: unknown[] = [];
  const requests: string[] = [];

  async function select(next: string, work: Promise<string[]>) {
    const seq = lists.begin();
    blobs.begin();
    selection = next;
    files = [];
    header = '';
    display = '';
    try {
      const result = await work;
      if (!lists.accept(seq)) return;
      files = result;
      if (!files.length) display = 'clean';
    } catch (error) {
      if (lists.isCurrent(seq)) errors.push(error);
    }
  }

  async function open(path: string, work: Promise<string>) {
    if (!lists.canOpen()) return;
    const seq = blobs.begin();
    requests.push(`${selection}:${path}:${files.includes(path) ? 'changed' : 'unchanged'}`);
    header = path;
    try {
      const result = await work;
      if (blobs.isCurrent(seq)) display = result;
    } catch (error) {
      if (blobs.isCurrent(seq)) errors.push(error);
    }
  }

  return { select, open, snapshot: () => ({ selection, header, display, files, errors, requests }) };
}

test.each(['success', 'failure'])('an old blob %s cannot replace a clean selection', async (outcome) => {
  const ui = harness();
  await ui.select('commit', Promise.resolve(['b.txt']));
  const blob = deferred<string>();
  const opening = ui.open('b.txt', blob.promise);
  await ui.select('worktree', Promise.resolve([]));
  if (outcome === 'success') blob.resolve('old content');
  else blob.reject(new Error('old error'));
  await opening;
  expect(ui.snapshot()).toMatchObject({ selection: 'worktree', header: '', display: 'clean', errors: [] });
});

test('stale list failures cannot replace the latest list or re-enable old paths', async () => {
  const ui = harness();
  await ui.select('commit', Promise.resolve(['b.txt']));
  const old = deferred<string[]>();
  const pending = ui.select('old', old.promise);
  const fresh = deferred<string[]>();
  const latest = ui.select('worktree', fresh.promise);
  await ui.open('b.txt', Promise.resolve('should not load'));
  old.reject(new Error('stale'));
  await pending;
  await ui.open('b.txt', Promise.resolve('should not load'));
  fresh.resolve(['new.txt']);
  await latest;
  expect(ui.snapshot()).toMatchObject({ selection: 'worktree', files: ['new.txt'], errors: [], requests: [] });
});

test('failed current list blocks Explorer and navigation until a successful retry', async () => {
  const ui = harness();
  await ui.select('commit', Promise.resolve(['b.txt']));
  const list = deferred<string[]>();
  const pending = ui.select('worktree', list.promise);
  await ui.open('b.txt', Promise.resolve('stale'));
  list.reject(new Error('list error'));
  await pending;
  await ui.open('b.txt', Promise.resolve('stale'));
  expect(ui.snapshot()).toMatchObject({ selection: 'worktree', header: '', files: [], requests: [] });
  expect(ui.snapshot().errors).toHaveLength(1);
  await ui.select('worktree', Promise.resolve([]));
  await ui.open('b.txt', Promise.resolve('content'));
  expect(ui.snapshot()).toMatchObject({ header: 'b.txt', display: 'content', requests: ['worktree:b.txt:unchanged'] });
});

test('a current blob error is reported and a current success is displayed', async () => {
  const ui = harness();
  await ui.select('commit', Promise.resolve(['b.txt']));
  await ui.open('b.txt', Promise.reject(new Error('blob error')));
  await ui.open('b.txt', Promise.resolve('content'));
  expect(ui.snapshot()).toMatchObject({
    display: 'content',
    requests: ['commit:b.txt:changed', 'commit:b.txt:changed'],
  });
  expect(ui.snapshot().errors).toHaveLength(1);
});
