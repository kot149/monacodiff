import { describe, expect, test } from 'bun:test';
import { EMPTY, LEFT, RIGHT, WORKTREE, type Commit, type RepoState } from '../shared/types.ts';
import { diffTarget, rowIds, selectedRange } from './selection.ts';

function commit(sha: string, parents: string[]): Commit {
  return {
    sha,
    short: sha.slice(0, 3),
    subject: `subject ${sha}`,
    message: `subject ${sha}`,
    author: 'Test',
    date: '2026-01-01T00:00:00Z',
    parents,
  };
}

/** Branch `feature` with c3 (newest), c2, c1 on top of merge-base m0, whose first parent is p0. */
function branchState(overrides: Partial<RepoState> = {}): RepoState {
  return {
    name: 'repo',
    pr: null,
    compare: null,
    root: '/repo',
    branch: 'feature',
    head: 'c3',
    base: 'main',
    mergeBase: 'm0',
    dirty: true,
    commits: [commit('c3', ['c2']), commit('c2', ['c1']), commit('c1', ['p0'])],
    truncated: false,
    ...overrides,
  };
}

const sel = (anchor: string, focus = anchor) => ({ anchor, focus });

describe('rowIds and selectedRange', () => {
  test('puts the working tree row first', () => {
    expect(rowIds(branchState())).toEqual([WORKTREE, 'c3', 'c2', 'c1']);
  });

  test('has no working tree row for a pull request', () => {
    const state = branchState({ pr: prInfo() });
    expect(rowIds(state)).toEqual(['c3', 'c2', 'c1']);
  });

  test('orders the range regardless of selection direction', () => {
    const state = branchState();
    expect(selectedRange(state, sel('c1', 'c3'))).toEqual([1, 3]);
    expect(selectedRange(state, sel('c3', 'c1'))).toEqual([1, 3]);
  });

  test('returns null without a selection or for unknown rows', () => {
    const state = branchState();
    expect(selectedRange(state, null)).toBeNull();
    expect(selectedRange(state, sel('gone', 'c1'))).toBeNull();
    expect(diffTarget(state, sel('gone'))).toBeNull();
  });
});

describe('diffTarget', () => {
  test('diffs HEAD against the working tree for the working tree row', () => {
    expect(diffTarget(branchState(), sel(WORKTREE))).toEqual({
      from: 'c3',
      to: WORKTREE,
      label: 'Uncommitted changes',
      detail: 'HEAD → working tree',
      commits: [],
      worktree: true,
    });
  });

  test('diffs the empty tree against the working tree without HEAD', () => {
    const state = branchState({ head: null, base: null, mergeBase: null, commits: [] });
    expect(diffTarget(state, sel(WORKTREE))).toMatchObject({
      from: EMPTY,
      to: WORKTREE,
      detail: 'empty tree → working tree',
    });
  });

  test('diffs a single commit against its first parent', () => {
    const t = diffTarget(branchState(), sel('c2'))!;
    expect(t).toMatchObject({ from: 'c1', to: 'c2', label: 'subject c2', worktree: false });
    expect(t.detail.startsWith('c2 · Test · ')).toBe(true);
  });

  test('diffs a root commit against the empty tree', () => {
    const state = branchState({ base: null, mergeBase: null, commits: [commit('r1', [])] });
    expect(diffTarget(state, sel('r1'))).toMatchObject({ from: EMPTY, to: 'r1' });
  });

  test('diffs a commit range from the parent of the oldest commit', () => {
    expect(diffTarget(branchState(), sel('c3', 'c2'))).toMatchObject({
      from: 'c1',
      to: 'c3',
      label: '2 commits',
      detail: 'c2^..c3',
    });
  });

  test('extends a commit range to the working tree', () => {
    expect(diffTarget(branchState(), sel(WORKTREE, 'c2'))).toMatchObject({
      from: 'c1',
      to: WORKTREE,
      label: '2 commits + uncommitted',
      detail: 'c2^..c3 → working tree',
      worktree: true,
    });
  });

  test('diffs the whole branch from the merge-base', () => {
    expect(diffTarget(branchState(), sel('c1', 'c3'))).toMatchObject({
      from: 'm0',
      to: 'c3',
      label: 'Branch changes',
      detail: 'main...HEAD (3 commits)',
    });
    expect(diffTarget(branchState(), sel('c1', WORKTREE))).toMatchObject({
      from: 'm0',
      to: WORKTREE,
      label: 'Branch changes + uncommitted',
      detail: 'main...working tree (3 commits)',
    });
  });

  test('uses the merge-base for the oldest branch commit alone', () => {
    expect(diffTarget(branchState(), sel('c1'))).toMatchObject({ from: 'm0', to: 'c1', label: 'subject c1' });
  });

  test('uses the parent instead of the merge-base when the list is truncated', () => {
    expect(diffTarget(branchState({ truncated: true }), sel('c1', 'c3'))).toMatchObject({
      from: 'p0',
      label: '3 commits',
    });
  });

  test('uses the parent when the list is recent history without a base', () => {
    expect(diffTarget(branchState({ base: null, mergeBase: null }), sel('c1', 'c3'))).toMatchObject({
      from: 'p0',
      label: '3 commits',
    });
  });

  test('labels the whole pull request with its number and title', () => {
    const state = branchState({ pr: prInfo(), base: 'main', dirty: false });
    expect(diffTarget(state, sel('c3', 'c1'))).toMatchObject({
      from: 'm0',
      to: 'c3',
      label: '#12 Add feature',
      detail: 'main...feature (3 commits)',
      worktree: false,
    });
  });

  test('compares the two sides of a path comparison regardless of the selection', () => {
    const state = branchState({
      compare: { kind: 'dir', left: '/a', right: '/b' },
      commits: [],
      head: null,
      base: null,
      mergeBase: null,
    });
    expect(diffTarget(state, null)).toEqual({
      from: LEFT,
      to: RIGHT,
      label: 'Directory comparison',
      detail: '/a → /b',
      commits: [],
      worktree: false,
    });
  });
});

function prInfo() {
  return {
    number: 12,
    title: 'Add feature',
    url: 'https://github.com/octo/app/pull/12',
    state: 'OPEN',
    author: 'octo',
    repo: 'octo/app',
    baseRefName: 'main',
    headRefName: 'feature',
  };
}
