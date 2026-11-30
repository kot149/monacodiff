import './style.css';
import { DEFAULT_VIEW_SETTINGS, THEMES, WORKTREE, type Theme, type ChangedFile, type RepoState, type ViewSettings } from '../shared/types.ts';
import { api } from './api.ts';
import { CommitTree } from './commitTree.ts';
import { h } from './dom.ts';
import { FileTree } from './fileTree.ts';
import { diffTarget, rowIds, type DiffTarget, type Selection } from './selection.ts';
import { Viewer, type ViewOptions } from './viewer.ts';

const options: ViewSettings = await api.settings().catch(() => ({ ...DEFAULT_VIEW_SETTINGS }));

function saveSettings(patch: Partial<ViewSettings>) {
  api.saveSettings(patch).catch(showError);
}

let state: RepoState | null = null;
let selection: Selection | null = null;
let target: DiffTarget | null = null;
let files: ChangedFile[] = [];
let currentPath: string | null = null;
let loadSeq = 0;

const commitTree = new CommitTree((sel) => {
  selection = sel;
  void loadFiles(false);
});
const fileTree = new FileTree((file) => openFile(file));
const viewer = new Viewer(options);

// ---------- layout ----------

const repoTitle = h('span', { class: 'repo' });
const branchTitle = h('span', { class: 'branch' });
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
    { class: 'icon-button', title: 'Refresh (r); also fetches a pull request again', onclick: () => void refresh(false, true) },
    h('span', { class: 'codicon codicon-refresh' }),
  ),
  h(
    'button',
    {
      class: 'icon-button',
      title: 'Keys: ↑/↓ or j/k move in lists (Shift extends the commit range) · n/p next/previous file · F7/Shift+F7 next/previous change · r refresh · / filter',
    },
    h('span', { class: 'codicon codicon-keyboard' }),
  ),
);

const commitsSection = h(
  'section',
  { class: 'section commits' },
  h('div', { class: 'section-title' }, h('span', {}, 'Commits'), h('span', { class: 'hint' }, 'Shift+click to select a range')),
  commitTree.el,
);
const filesSection = h(
  'section',
  { class: 'section files' },
  h('div', { class: 'selection' }, selTitle, selDetail),
  h(
    'div',
    { class: 'section-title' },
    h('span', {}, 'Files'),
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
  ),
  h('div', { class: 'filter-wrap' }, filterInput),
  fileTree.el,
);
const hSplitter = h('div', { class: 'splitter horizontal', role: 'separator', 'aria-orientation': 'horizontal' });
const sidebar = h('aside', { class: 'sidebar' }, commitsSection, hSplitter, filesSection);
const vSplitter = h('div', { class: 'splitter vertical', role: 'separator', 'aria-orientation': 'vertical' });

document.querySelector('#app')!.replaceChildren(
  h('header', { class: 'topbar' }, h('span', { class: 'codicon codicon-diff app-icon' }), repoTitle, prLink, branchTitle, h('span', { class: 'spacer' }), toolbar),
  errorBox,
  h('div', { class: 'body' }, sidebar, vSplitter, viewer.el),
);

function dragResize(
  handle: HTMLElement,
  key: 'sidebarWidth' | 'commitsHeight',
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
dragResize(
  hSplitter,
  'commitsHeight',
  (px) => commitsSection.style.setProperty('height', `${Math.min(Math.max(px, 80), sidebar.clientHeight - 120)}px`),
  (e) => e.clientY - sidebar.getBoundingClientRect().top,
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
  if (currentPath) params.set('file', currentPath);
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
  if (!target) return;
  currentPath = file.path;
  fileTree.setCurrent(file.path);
  writeHash();
  viewer.open(file, target.from, target.to, keepView).catch(showError);
}

async function loadFiles(keepView: boolean) {
  if (!state) return;
  const seq = ++loadSeq;
  target = diffTarget(state, selection);
  writeHash();
  if (!target) return;
  selTitle.textContent = target.label;
  selDetail.textContent = target.detail;
  try {
    const result = await api.files(target.from, target.to);
    if (seq !== loadSeq) return;
    files = result;
  } catch (err) {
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

  const keep = files.find((f) => f.path === currentPath);
  fileTree.setFiles(files, keep?.path ?? null);
  const next = keep ?? fileTree.order()[0];
  if (next) openFile(next, keepView && !!keep);
  else {
    currentPath = null;
    writeHash();
    viewer.showPlaceholder(target.worktree && target.commits.length === 0 && !state.dirty ? 'Working tree is clean' : 'No changes');
  }
}

/** With `fetchPr`, a pull request is fetched from the remote again; refreshes on window focus stay local. */
async function refresh(initial = false, fetchPr = false) {
  try {
    state = await api.state(fetchPr);
    errorBox.hidden = true;
  } catch (err) {
    showError(err);
    return;
  }
  repoTitle.textContent = state.name;
  repoTitle.title = state.root;
  if (state.pr) {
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

  if (initial) {
    const fromHash = readHash();
    selection = validSelection(state, fromHash.sel) ? fromHash.sel : defaultSelection(state);
    currentPath = fromHash.file;
  } else if (!validSelection(state, selection)) {
    selection = defaultSelection(state);
  }
  commitTree.update(state, selection);
  await loadFiles(!initial);
}

// ---------- keyboard & lifecycle ----------

document.addEventListener('keydown', (e) => {
  const t = e.target as HTMLElement;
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
  else if (e.key === 'r') void refresh(false, true);
  else if (e.key === '/') filterInput.focus();
  else if (e.key === 'F7') viewer.goToDiff(e.shiftKey ? 'previous' : 'next');
  else return;
  e.preventDefault();
});

window.addEventListener('focus', () => void refresh());

void refresh(true);
