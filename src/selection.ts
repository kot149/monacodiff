import { EMPTY, LEFT, RIGHT, WORKTREE, type Commit, type RepoState } from '../shared/types.ts';

/** Row id in the commit list: the working tree pseudo row or a commit sha. */
export type RowId = typeof WORKTREE | string;

export interface Selection {
  anchor: RowId;
  focus: RowId;
}

export interface DiffTarget {
  from: string;
  to: string;
  label: string;
  detail: string;
  commits: Commit[];
  worktree: boolean;
}

/** Rows in display order: the working tree first (not for a pull request), then commits newest first. */
export function rowIds(state: RepoState): RowId[] {
  const commits = state.commits.map((c) => c.sha);
  return state.pr ? commits : [WORKTREE, ...commits];
}

export function selectedRange(state: RepoState, sel: Selection | null): [number, number] | null {
  if (!sel) return null;
  const ids = rowIds(state);
  const a = ids.indexOf(sel.anchor);
  const f = ids.indexOf(sel.focus);
  if (a < 0 || f < 0) return null;
  return [Math.min(a, f), Math.max(a, f)];
}

/**
 * Turns a contiguous selection into a diff: from the parent of the oldest selected commit to the newest one,
 * or to the working tree when it is part of the selection. A path comparison has one diff and no selection.
 */
export function diffTarget(state: RepoState, sel: Selection | null): DiffTarget | null {
  if (state.compare) {
    const { kind, left, right } = state.compare;
    return {
      from: LEFT,
      to: RIGHT,
      label: kind === 'dir' ? 'Directory comparison' : 'File comparison',
      detail: `${left} → ${right}`,
      commits: [],
      worktree: false,
    };
  }
  const range = selectedRange(state, sel);
  if (!range) return null;
  const [lo, hi] = range;
  const ids = rowIds(state).slice(lo, hi + 1);
  const worktree = ids[0] === WORKTREE;
  const commits = state.commits.filter((c) => ids.includes(c.sha));

  if (commits.length === 0) {
    return {
      from: state.head ?? EMPTY,
      to: WORKTREE,
      label: 'Uncommitted changes',
      detail: state.head ? 'HEAD → working tree' : 'empty tree → working tree',
      commits,
      worktree,
    };
  }

  const newest = commits[0];
  const oldest = commits[commits.length - 1];
  const isFirstBranchCommit =
    state.base && !state.truncated && oldest.sha === state.commits[state.commits.length - 1].sha;
  const from = isFirstBranchCommit && state.mergeBase ? state.mergeBase : (oldest.parents[0] ?? EMPTY);
  const to = worktree ? WORKTREE : newest.sha;

  let label: string;
  let detail: string;
  if (commits.length === 1) {
    label = newest.subject;
    detail = `${newest.short} · ${newest.author} · ${new Date(newest.date).toLocaleString()}`;
  } else {
    label = `${commits.length} commits`;
    detail = `${oldest.short}^..${newest.short}`;
  }
  if (worktree) {
    label += ' + uncommitted';
    detail += ' → working tree';
  }
  if (isFirstBranchCommit && state.base && commits.length === state.commits.length) {
    if (state.pr) {
      label = `#${state.pr.number} ${state.pr.title}`;
      detail = `${state.pr.baseRefName}...${state.pr.headRefName} (${commits.length} commits)`;
    } else {
      label = worktree ? 'Branch changes + uncommitted' : 'Branch changes';
      detail = `${state.base}...${worktree ? 'working tree' : 'HEAD'} (${commits.length} commits)`;
    }
  }
  return { from, to, label, detail, commits, worktree };
}
