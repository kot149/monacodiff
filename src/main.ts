import './style.css';
import {
  DEFAULT_VIEW_SETTINGS,
  RIGHT,
  THEMES,
  WORKTREE,
  changedFileKey,
  parseChangedFileKey,
  type Theme,
  type ChangedFile,
  type RepoState,
  type ViewSettings,
} from '../shared/types.ts';
import { api } from './api.ts';
import { branchItems, CommitTree } from './commitTree.ts';
import { compareItems, pathItems, showCopyMenu } from './contextMenu.ts';
import { DiffRequest } from './diff-request.ts';
import { Explorer } from './explorer.ts';
import { Section } from './section.ts';
import { h, loadingRow, type Child } from './dom.ts';
import { FileTree } from './fileTree.ts';
import { RefreshOrder } from './refresh-order.ts';
import { diffTarget, rowIds, type DiffTarget, type Selection } from './selection.ts';
import { TreeCache } from './tree-cache.ts';
import { Viewer, type ViewOptions } from './viewer.ts';

const options: ViewSettings = await api.settings().catch(() => ({ ...DEFAULT_VIEW_SETTINGS }));

function saveSettings(patch: Partial<ViewSettings>) {
  api.saveSettings(patch).catch(showError);
}

let state: RepoState | null = null;
let selection: Selection | null = null;
let target: DiffTarget | null = null;
let files: ChangedFile[] = [];
let currentKey: string | null = null;
let currentFile: ChangedFile | null = null;
const treeCache = new TreeCache();
const diffRequest = new DiffRequest();

const commitTree = new CommitTree((sel) => {
  selection = sel;
  void loadFiles(false);
});
const fileMenu = (path: string) => (state?.compare ? compareItems(state.compare, path) : pathItems(state?.root, path));
const fileTree = new FileTree(
  (file) => openFile(file),
  fileMenu,
  options.committedInSubmoduleCollapsed,
  (collapsed) => {
    options.committedInSubmoduleCollapsed = collapsed;
    saveSettings({ committedInSubmoduleCollapsed: collapsed });
  },
);
const viewer = new Viewer(options, fileMenu);

// ---------- layout ----------

const repoTitle = h('span', { class: 'repo' });
const branchTitle = h('span', {
  class: 'branch',
  oncontextmenu: (e: MouseEvent) => state && showCopyMenu(e, branchItems(state)),
});
const prLink = h('a', { class: 'pr-link', target: '_blank', rel: 'noreferrer', hidden: true });
const errorBox = h('div', { class: 'error', hidden: true });
const selTitle = h('div', { class: 'sel-title' });
const selDetail = h('div', { class: 'sel-detail' });
const fileSummary = h('span', { class: 'summary' });
const filterInput = h('input', {
  class: 'filter',
  type: 'search',
  placeholder: 'Filter files',
  spellcheck: 'false',
  oninput: (e: Event) => fileTree.setFilter((e.target as HTMLInputElement).value),
}) as HTMLInputElement;

function toggle(key: keyof ViewOptions, label: string, icon: string, title: string) {
  const btn = h(
    'button',
    {
      class: `toggle${options[key] ? ' on' : ''}`,
      title,
      'aria-pressed': String(options[key]),
      onclick: () => {
        options[key] = !options[key];
        saveSettings({ [key]: options[key] });
        btn.classList.toggle('on', options[key]);
        btn.setAttribute('aria-pressed', String(options[key]));
        viewer.setOptions(options);
      },
    },
    h('span', { class: `codicon codicon-${icon}` }),
    h('span', {}, label),
  );
  return btn;
}

const THEME_LABELS: Record<Theme, string> = {
  system: 'System',
  light: 'Light',
  dark: 'Dark',
  'hc-dark': 'High contrast dark',
  'hc-light': 'High contrast light',
};

const themeSelect = h(
  'select',
  {
    class: 'theme-select',
    title: 'Theme',
    'aria-label': 'Theme',
    onchange: (e: Event) => {
      options.theme = (e.target as HTMLSelectElement).value as Theme;
      applyTheme();
      saveSettings({ theme: options.theme });
    },
  },
  ...THEMES.map((t) => h('option', { value: t, selected: options.theme === t }, THEME_LABELS[t])),
);

const toolbar = h(
  'div',
  { class: 'toolbar' },
  themeSelect,
  toggle('sideBySide', 'Side by side', 'split-horizontal', 'Side-by-side or inline view'),
  toggle('hideUnchanged', 'Collapse unchanged', 'fold', 'Hide unchanged regions'),
  toggle('ignoreWhitespace', 'Ignore whitespace', 'whitespace', 'Ignore leading/trailing whitespace changes'),
  toggle('wordWrap', 'Wrap', 'word-wrap', 'Word wrap'),
  h(
    'button',
    {
      class: 'icon-button',
      title: 'Refresh (r); also fetches a pull request again',
      onclick: () => void refreshOrder.request(true),
    },
    h('span', { class: 'codicon codicon-refresh' }),
  ),
  h(
    'button',
    {
      class: 'icon-button',
      title:
        'Keys: ↑/↓ or j/k move in lists (Shift extends the commit range) · n/p next/previous file · F7/Shift+F7 next/previous change · r refresh · / filter',
    },
    h('span', { class: 'codicon codicon-keyboard' }),
  ),
);

const explorer = new Explorer((path) => openPath(path), fileMenu);

type PaneKey = 'explorer' | 'commits' | 'changes';

function pane(key: PaneKey, name: string, titleExtras: Child[], body: Child[]): Section {
  const collapsedKey = `${key}Collapsed` as const;
  return new Section({
    name,
    className: key,
    collapsed: options[collapsedKey],
    titleExtras,
    body,
    onToggle: (collapsed) => {
      options[collapsedKey] = collapsed;
      saveSettings({ [collapsedKey]: collapsed });
      updateLayout();
      if (key === 'explorer' && !collapsed) {
        explorer.scrollToCurrent();
        void loadTree(true);
      }
    },
  });
}

const explorerPane = pane(
  'explorer',
  'Explorer',
  [
    explorer.meta,
    h('span', { class: 'spacer' }),
    h(
      'button',
      { class: 'icon-button small', title: 'Collapse folders', onclick: () => explorer.collapseFolders() },
      h('span', { class: 'codicon codicon-collapse-all' }),
    ),
  ],
  [explorer.el],
);
const commitsPane = pane(
  'commits',
  'Commits',
  [h('span', { class: 'hint' }, 'Shift+click to select a range')],
  [commitTree.el],
);
const changesPane = pane(
  'changes',
  'Changes',
  [
    fileSummary,
    h('span', { class: 'spacer' }),
    h(
      'button',
      { class: 'icon-button small', title: 'Expand all', onclick: () => fileTree.setAllCollapsed(false) },
      h('span', { class: 'codicon codicon-expand-all' }),
    ),
    h(
      'button',
      { class: 'icon-button small', title: 'Collapse all', onclick: () => fileTree.setAllCollapsed(true) },
      h('span', { class: 'codicon codicon-collapse-all' }),
    ),
  ],
  [h('div', { class: 'selection' }, selTitle, selDetail), h('div', { class: 'filter-wrap' }, filterInput), fileTree.el],
);
for (const tree of [explorer.el, commitTree.el, fileTree.el]) tree.replaceChildren(loadingRow());

const panes = [explorerPane, commitsPane, changesPane];
/** splitters[i] sits below panes[i] and resizes it. */
const splitters = [0, 1].map(() =>
  h('div', { class: 'splitter horizontal', role: 'separator', 'aria-orientation': 'horizontal' }),
);
const sidebar = h('aside', { class: 'sidebar' }, panes[0].el, splitters[0], panes[1].el, splitters[1], panes[2].el);
const vSplitter = h('div', { class: 'splitter vertical', role: 'separator', 'aria-orientation': 'vertical' });

const isOpen = (p: Section) => !p.el.hidden && !p.isCollapsed();

/**
 * The lowest open pane takes the remaining height; the others keep their own height.
 * A splitter is shown only below an open pane that has the filling pane somewhere under it.
 */
function updateLayout() {
  const fill = panes.map(isOpen).lastIndexOf(true);
  panes.forEach((p, i) => p.el.classList.toggle('fill', i === fill));
  splitters.forEach((sp, i) => {
    sp.hidden = !isOpen(panes[i]) || i >= fill;
  });
}
updateLayout();

document
  .querySelector('#app')!
  .replaceChildren(
    h(
      'header',
      { class: 'topbar' },
      h('span', { class: 'codicon codicon-diff app-icon' }),
      repoTitle,
      prLink,
      branchTitle,
      h('span', { class: 'spacer' }),
      toolbar,
    ),
    errorBox,
    h('div', { class: 'body' }, sidebar, vSplitter, viewer.el),
  );

function dragResize(
  handle: HTMLElement,
  key: 'sidebarWidth' | 'explorerHeight' | 'commitsHeight',
  apply: (px: number) => void,
  measure: (e: PointerEvent) => number,
) {
  if (options[key] > 0) apply(options[key]);
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add('resizing');
    const move = (ev: PointerEvent) => apply(measure(ev));
    const up = (ev: PointerEvent) => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      document.body.classList.remove('resizing');
      options[key] = Math.round(measure(ev));
      saveSettings({ [key]: options[key] });
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
  });
}

dragResize(
  vSplitter,
  'sidebarWidth',
  (px) => sidebar.style.setProperty('width', `${Math.min(Math.max(px, 200), window.innerWidth - 300)}px`),
  (e) => e.clientX,
);
/** Height a pane may take while the other open panes keep at least 80px each. */
function maxPaneHeight(i: number): number {
  const others = panes.reduce((n, p, j) => (j === i ? n : n + (isOpen(p) ? 80 : p.el.offsetHeight)), 0);
  return sidebar.clientHeight - others;
}

dragResize(
  splitters[0],
  'explorerHeight',
  (px) => explorerPane.el.style.setProperty('height', `${Math.min(Math.max(px, 80), maxPaneHeight(0))}px`),
  (e) => e.clientY - explorerPane.el.getBoundingClientRect().top,
);
dragResize(
  splitters[1],
  'commitsHeight',
  (px) => commitsPane.el.style.setProperty('height', `${Math.min(Math.max(px, 80), maxPaneHeight(1))}px`),
  (e) => e.clientY - commitsPane.el.getBoundingClientRect().top,
);

const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');

/** Applies the theme to the page (CSS variables keyed by data attributes) and to Monaco. */
function applyTheme() {
  const t = options.theme;
  const dark = t === 'dark' || t === 'hc-dark' || (t === 'system' && darkQuery.matches);
  const high = t === 'hc-dark' || t === 'hc-light';
  const root = document.documentElement;
  root.dataset.theme = dark ? 'dark' : 'light';
  if (high) root.dataset.contrast = 'high';
  else delete root.dataset.contrast;
  viewer.setTheme(high ? (dark ? 'hc-black' : 'hc-light') : dark ? 'vs-dark' : 'vs');
}
applyTheme();
darkQuery.addEventListener('change', applyTheme);

// ---------- state ----------

function showError(err: unknown) {
  errorBox.textContent = err instanceof Error ? err.message : String(err);
  errorBox.hidden = false;
}

function writeHash() {
  const params = new URLSearchParams();
  if (selection) params.set('sel', `${selection.anchor}..${selection.focus}`);
  if (currentKey) params.set('file', currentKey);
  history.replaceState(null, '', `#${params}`);
}

function readHash(): { sel: Selection | null; file: string | null } {
  const params = new URLSearchParams(location.hash.slice(1));
  const [anchor, focus] = (params.get('sel') ?? '').split('..');
  return { sel: anchor && focus ? { anchor, focus } : null, file: params.get('file') };
}

/** The initial selection: uncommitted changes when there are any, otherwise the whole branch, otherwise HEAD. */
function defaultSelection(s: RepoState): Selection {
  if (s.dirty || s.commits.length === 0) return { anchor: WORKTREE, focus: WORKTREE };
  if (s.base) return { anchor: s.commits[s.commits.length - 1].sha, focus: s.commits[0].sha };
  return { anchor: s.commits[0].sha, focus: s.commits[0].sha };
}

function validSelection(s: RepoState, sel: Selection | null): sel is Selection {
  const ids = rowIds(s);
  return !!sel && ids.includes(sel.anchor) && ids.includes(sel.focus);
}

function openFile(file: ChangedFile, keepView = false) {
  if (!target || !diffRequest.canOpen()) return;
  currentKey = changedFileKey(file);
  currentFile = file;
  fileTree.setCurrent(currentKey);
  // Periodic refreshes reopen the same file; revealing again would undo the user's scrolling in the explorer.
  if (!keepView) explorer.reveal(file.path);
  writeHash();
  viewer.open(file, target.from, target.to, keepView).catch(showError);
}

/** Opens a path picked in the explorer: its diff when the selection changes it, otherwise its content. */
function openPath(path: string) {
  if (!diffRequest.canOpen()) return;
  openFile(
    files.find((f) => f.path === path) ?? { status: 'M', path, additions: null, deletions: null, unchanged: true },
  );
}

/** Whether `rev` is read from disk and can change between refreshes, unlike a commit. */
const onDisk = (rev: string) => rev === WORKTREE || rev === RIGHT;

/** Loads the explorer's file list for the selection's end revision; commit trees never change, so only files on disk are reloaded. */
async function loadTree(scroll: boolean) {
  if (!target) return;
  const rev = target.to;
  await treeCache.load(
    rev,
    explorerPane.isCollapsed(),
    () => target?.to,
    () => explorerPane.track(api.tree(rev)),
    (paths) => {
      const label = rev === WORKTREE ? 'working tree' : rev === RIGHT ? 'right' : rev.slice(0, 7);
      explorer.setPaths(paths, label, scroll);
    },
    showError,
  );
}

async function loadFiles(keepView: boolean) {
  if (!state) return;
  const seq = diffRequest.begin();
  const previous = target;
  target = diffTarget(state, selection);
  treeCache.select(target?.to ?? null);
  const refreshDisk = keepView && !!target && onDisk(target.to);
  keepView = keepView && !!target && previous?.from === target.from && previous.to === target.to;
  if (refreshDisk) treeCache.invalidate();
  viewer.invalidate();
  if (!keepView) {
    files = [];
    fileTree.setFiles([], null);
    explorer.setChanges([]);
    fileSummary.textContent = '';
    viewer.showPlaceholder('');
    if (previous) currentFile = null;
  }
  writeHash();
  if (!target) {
    selTitle.textContent = '';
    selDetail.textContent = '';
    currentKey = null;
    currentFile = null;
    writeHash();
    return;
  }
  selTitle.textContent = target.label;
  selDetail.textContent = target.detail;
  if (!keepView) viewer.setLoading(true);
  try {
    const result = await changesPane.track(api.files(target.from, target.to));
    if (!diffRequest.accept(seq)) return;
    files = result;
  } catch (err) {
    if (!diffRequest.isCurrent(seq)) return;
    files = [];
    currentKey = null;
    currentFile = null;
    fileTree.setFiles([], null);
    explorer.setChanges([]);
    fileSummary.textContent = '';
    writeHash();
    viewer.showPlaceholder('');
    showError(err);
    return;
  }
  const adds = files.reduce((n, f) => n + (f.additions ?? 0), 0);
  const dels = files.reduce((n, f) => n + (f.deletions ?? 0), 0);
  fileSummary.replaceChildren(
    `${files.length} `,
    h('span', { class: 'add' }, `+${adds}`),
    ' ',
    h('span', { class: 'del' }, `−${dels}`),
  );

  explorer.setChanges(files);
  void loadTree(!refreshDisk);

  // A file opened from the explorer stays open when the selection does not change it.
  const keep =
    files.find((f) => changedFileKey(f) === currentKey) ??
    (currentFile?.unchanged && changedFileKey(currentFile) === currentKey ? currentFile : undefined);
  fileTree.setFiles(files, keep && !keep.unchanged ? currentKey : null);
  const next = keep ?? fileTree.order()[0];
  if (next) openFile(next, keepView && !!keep);
  else {
    currentKey = null;
    currentFile = null;
    writeHash();
    viewer.showPlaceholder(
      target.worktree && target.commits.length === 0 && !state.dirty ? 'Working tree is clean' : 'No changes',
    );
  }
}

const initialHash = readHash();
let initialized = false;

/** With `fetchPr`, a pull request is fetched from the remote again; refreshes on window focus stay local. */
async function refresh(fetchPr: boolean) {
  try {
    state = await commitsPane.track(api.state(fetchPr));
    errorBox.hidden = true;
  } catch (err) {
    if (!initialized) viewer.setLoading(false);
    showError(err);
    return;
  }
  repoTitle.textContent = state.name;
  repoTitle.title = state.compare ? `${state.compare.left}\n${state.compare.right}` : state.root;
  commitsPane.el.hidden = !!state.compare;
  updateLayout();
  if (state.compare) {
    prLink.hidden = true;
    branchTitle.textContent = '';
    document.title = `${state.name} · monacodiff`;
  } else if (state.pr) {
    prLink.textContent = `#${state.pr.number} ${state.pr.title}`;
    prLink.href = state.pr.url;
    prLink.title = `${state.pr.state} · ${state.pr.author}`;
    prLink.hidden = false;
    branchTitle.textContent = `${state.pr.headRefName} → ${state.pr.baseRefName}`;
    document.title = `#${state.pr.number} ${state.pr.title} · monacodiff`;
  } else {
    prLink.hidden = true;
    branchTitle.textContent = state.branch ?? (state.head ? `detached at ${state.head.slice(0, 7)}` : 'no commits');
    document.title = `${state.name} · monacodiff`;
  }

  const initial = !initialized;
  if (initial) {
    initialized = true;
    selection = validSelection(state, initialHash.sel) ? initialHash.sel : defaultSelection(state);
    const fromHash = initialHash;
    const fromFile = fromHash.file ? parseChangedFileKey(fromHash.file) : null;
    currentKey = fromHash.file;
    currentFile = fromFile
      ? {
          status: 'M',
          path: fromFile.path,
          ...(fromFile.phase && { phase: fromFile.phase }),
          additions: null,
          deletions: null,
          unchanged: true,
        }
      : null;
  } else if (!validSelection(state, selection)) {
    selection = defaultSelection(state);
  }
  if (state.compare) selection = null;
  commitTree.update(state, selection);
  await loadFiles(!initial);
}

const refreshOrder = new RefreshOrder(refresh, showError);

// ---------- keyboard & lifecycle ----------

document.addEventListener('keydown', (e) => {
  const t = e.target instanceof HTMLElement ? e.target : document.body;
  if (t.closest('.monaco-editor') || t instanceof HTMLInputElement) {
    if (e.key === 'Escape' && t === filterInput) {
      filterInput.value = '';
      fileTree.setFilter('');
      fileTree.el.focus();
    }
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'n') fileTree.step(1);
  else if (e.key === 'p') fileTree.step(-1);
  else if (e.key === 'r') void refreshOrder.request(true);
  else if (e.key === '/') filterInput.focus();
  else if (e.key === 'F7') viewer.goToDiff(e.shiftKey ? 'previous' : 'next');
  else return;
  e.preventDefault();
});

window.addEventListener('focus', () => void refreshOrder.request());

void refreshOrder.request();
