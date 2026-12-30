/** Pseudo revision for the empty tree, used as the "from" side of a root commit or of a repository without HEAD. */
export const EMPTY = 'EMPTY';
/** Pseudo revision for the working tree (staged + unstaged + untracked). */
export const WORKTREE = 'WORKTREE';
/** Pseudo revisions for the two sides of a file or directory comparison. */
export const LEFT = 'LEFT';
export const RIGHT = 'RIGHT';

export const THEMES = ['system', 'light', 'dark', 'hc-dark', 'hc-light'] as const;
export type Theme = (typeof THEMES)[number];

export interface ViewSettings {
  theme: Theme;
  sideBySide: boolean;
  ignoreWhitespace: boolean;
  hideUnchanged: boolean;
  hideTests: boolean;
  wordWrap: boolean;
  explorerCollapsed: boolean;
  commitsCollapsed: boolean;
  changesCollapsed: boolean;
  committedInSubmoduleCollapsed: boolean;
  /** Pane sizes in px; 0 keeps the CSS default. */
  sidebarWidth: number;
  explorerHeight: number;
  commitsHeight: number;
}

export const DEFAULT_VIEW_SETTINGS: ViewSettings = {
  theme: 'system',
  sideBySide: true,
  ignoreWhitespace: false,
  hideUnchanged: false,
  hideTests: false,
  wordWrap: false,
  explorerCollapsed: false,
  commitsCollapsed: false,
  changesCollapsed: false,
  committedInSubmoduleCollapsed: true,
  sidebarWidth: 0,
  explorerHeight: 0,
  commitsHeight: 0,
};

export interface Commit {
  sha: string;
  short: string;
  subject: string;
  /** Full commit message: the subject line followed by the body. */
  message: string;
  author: string;
  date: string;
  parents: string[];
}

export interface PullRequestInfo {
  number: number;
  title: string;
  url: string;
  state: string;
  author: string;
  repo: string;
  baseRefName: string;
  headRefName: string;
}

/** Two files or two directories compared outside git history, given as absolute paths. */
export interface CompareInfo {
  kind: 'file' | 'dir';
  left: string;
  right: string;
}

export interface RepoState {
  name: string;
  /** Set when viewing a pull request; there is no working tree row then. */
  pr: PullRequestInfo | null;
  /** Set when comparing two paths; there are no commits then, and the diff is always LEFT → RIGHT. */
  compare: CompareInfo | null;
  root: string;
  branch: string | null;
  head: string | null;
  /** Base ref the commit list is measured against, or null when the list shows recent history. */
  base: string | null;
  /** merge-base of `base` and HEAD, used as the "from" side when the whole branch is selected. */
  mergeBase: string | null;
  dirty: boolean;
  commits: Commit[];
  truncated: boolean;
}

export type FileStatus = 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U';

/** Which part of a submodule or nested repository a change comes from. */
export type ChangePhase = 'committed' | 'uncommitted';

export interface ChangedFile {
  status: FileStatus;
  path: string;
  oldPath?: string;
  additions: number | null;
  deletions: number | null;
  /** Set on files opened from the explorer that the selected diff does not touch. */
  unchanged?: boolean;
  /** Path of the nested repository this file belongs to, relative to the outer repository root. */
  repo?: string;
  /** Revisions of that nested repository for the original and modified sides. */
  fromRev?: string;
  toRev?: string;
  /** Set when the file is part of a submodule's committed or uncommitted changes. */
  phase?: ChangePhase;
}

/** Row identity in the Changes pane; the same path can appear once per phase. */
export function changedFileKey(file: Pick<ChangedFile, 'path' | 'phase'>): string {
  return file.phase ? `${file.phase}:${file.path}` : file.path;
}

/** Reads a key produced by `changedFileKey`. */
export function parseChangedFileKey(key: string): { path: string; phase?: ChangePhase } {
  for (const phase of ['committed', 'uncommitted'] as const) {
    if (key.startsWith(`${phase}:`)) return { phase, path: key.slice(phase.length + 1) };
  }
  return { path: key };
}

export type Blob =
  | { kind: 'text'; text: string }
  | { kind: 'binary' }
  | { kind: 'tooLarge'; size: number }
  | { kind: 'missing' };
