import { EMPTY, WORKTREE, changedFileKey, type ChangePhase, type ChangedFile } from '../shared/types.ts';
import { showCopyMenu, type CopyItem } from './contextMenu.ts';
import { h } from './dom.ts';
import { basename, isTestPath, STATUS_TITLE } from './treeModel.ts';

interface TreeNode {
  name: string;
  /** Real directory path, or a stable key for a phase group. */
  path: string;
  phase?: ChangePhase;
  dirs: Map<string, TreeNode>;
  groups: Map<ChangePhase, TreeNode>;
  files: ChangedFile[];
}

const PHASE_LABEL: Record<ChangePhase, string> = {
  committed: 'Committed in submodule',
  uncommitted: 'Uncommitted',
};

function dirNode(name: string, path: string): TreeNode {
  return { name, path, dirs: new Map(), groups: new Map(), files: [] };
}

function groupKey(repo: string, phase: ChangePhase): string {
  return `group:${phase}:${repo}`;
}

function groupNode(repo: string, phase: ChangePhase): TreeNode {
  return {
    name: PHASE_LABEL[phase],
    path: groupKey(repo, phase),
    phase,
    dirs: new Map(),
    groups: new Map(),
    files: [],
  };
}

function ensureDir(node: TreeNode, parts: string[]): TreeNode {
  let current = node;
  for (const part of parts) {
    let child = current.dirs.get(part);
    if (!child) {
      child = dirNode(part, current.path ? `${current.path}/${part}` : part);
      current.dirs.set(part, child);
    }
    current = child;
  }
  return current;
}

function addFile(node: TreeNode, parts: string[], file: ChangedFile) {
  ensureDir(node, parts.slice(0, -1)).files.push(file);
}

/** Joins directories that only contain one subdirectory, like VS Code's compact folders. */
function compact(node: TreeNode): TreeNode {
  let current = node;
  while (current.files.length === 0 && current.groups.size === 0 && current.dirs.size === 1) {
    const only = [...current.dirs.values()][0];
    current = { ...only, name: `${current.name}/${only.name}` };
  }
  return current;
}

function firstFile(node: TreeNode): ChangedFile | null {
  if (node.files.length > 0) return node.files[0];
  for (const dir of node.dirs.values()) {
    const file = firstFile(dir);
    if (file) return file;
  }
  return null;
}

function shortRev(rev: string | undefined): string {
  if (!rev) return '';
  if (rev === WORKTREE) return 'working tree';
  if (rev === EMPTY) return 'empty';
  return rev.slice(0, 7);
}

function groupDetail(group: TreeNode): string {
  const file = firstFile(group);
  if (!file) return '';
  if (group.phase === 'committed') {
    const from = shortRev(file.fromRev);
    const to = shortRev(file.toRev);
    return from && to ? `${from}..${to}` : '';
  }
  return file.fromRev && file.fromRev !== EMPTY ? `${shortRev(file.fromRev)} → working tree` : 'working tree';
}

/** Groups the changes of a submodule into its committed and uncommitted parts. */
function buildTree(files: ChangedFile[], filter: string): TreeNode {
  const root = dirNode('', '');
  for (const file of files) {
    if (filter && !file.path.toLowerCase().includes(filter)) continue;
    if (!file.phase || !file.repo) {
      addFile(root, file.path.split('/'), file);
      continue;
    }
    const repo = ensureDir(root, file.repo.split('/'));
    let group = repo.groups.get(file.phase);
    if (!group) {
      group = groupNode(file.repo, file.phase);
      repo.groups.set(file.phase, group);
    }
    const inner = file.path.startsWith(`${file.repo}/`) ? file.path.slice(file.repo.length + 1) : file.path;
    addFile(group, inner.split('/'), file);
  }
  return root;
}

/** Directory tree of the files changed by the current selection. */
export class FileTree {
  readonly el: HTMLElement;
  readonly summary = h('span', { class: 'summary' });
  private files: ChangedFile[] = [];
  private hasChanges = false;
  private filter = '';
  private current: string | null = null;
  private collapsed = new Set<string>();
  private committedCollapsed: boolean;
  private onCommittedToggle: (collapsed: boolean) => void;
  private visibleFiles: ChangedFile[] = [];
  private onOpen: (file: ChangedFile) => void;
  private menuItems: (path: string) => CopyItem[];

  /** `menuItems` lists the context menu entries for a file or folder path. */
  constructor(
    onOpen: (file: ChangedFile) => void,
    menuItems: (path: string) => CopyItem[],
    committedCollapsed: boolean,
    onCommittedToggle: (collapsed: boolean) => void,
  ) {
    this.committedCollapsed = committedCollapsed;
    this.onCommittedToggle = onCommittedToggle;
    this.onOpen = onOpen;
    this.menuItems = menuItems;
    this.el = h('div', { class: 'tree', tabindex: 0, role: 'tree', 'aria-label': 'Changes' });
    this.el.addEventListener('keydown', (e) => this.onKey(e));
  }

  clear() {
    this.files = [];
    this.hasChanges = false;
    this.current = null;
    this.summary.replaceChildren();
    this.render();
  }

  setFiles(files: ChangedFile[], current: string | null, hideTests: boolean) {
    this.hasChanges = files.length > 0;
    this.files = hideTests ? files.filter((file) => !isTestPath(file.path)) : files;
    this.current = current;
    let adds = 0;
    let dels = 0;
    for (const file of this.files) {
      adds += file.additions ?? 0;
      dels += file.deletions ?? 0;
    }
    this.summary.replaceChildren(
      `${this.files.length} `,
      h('span', { class: 'add' }, `+${adds}`),
      ' ',
      h('span', { class: 'del' }, `−${dels}`),
    );
    this.render();
  }

  setFilter(filter: string) {
    this.filter = filter.toLowerCase();
    if (this.files.length) this.render();
  }

  setCurrent(key: string | null) {
    this.current = key;
    for (const row of this.el.querySelectorAll<HTMLElement>('.row.file')) {
      row.classList.toggle('selected', row.dataset.key === key);
      row.classList.toggle('sel-start', row.dataset.key === key);
      row.classList.toggle('sel-end', row.dataset.key === key);
    }
    this.el.querySelector<HTMLElement>('.row.file.selected')?.scrollIntoView({ block: 'nearest' });
  }

  /** Files in display order, used for next/previous navigation. */
  order(): ChangedFile[] {
    return this.visibleFiles;
  }

  step(delta: number) {
    const list = this.visibleFiles;
    if (list.length === 0) return;
    const i = list.findIndex((f) => changedFileKey(f) === this.current);
    const next = i < 0 ? (delta > 0 ? 0 : list.length - 1) : Math.min(Math.max(i + delta, 0), list.length - 1);
    if (next !== i) this.onOpen(list[next]);
  }

  private setCommittedCollapsed(collapsed: boolean) {
    if (this.committedCollapsed === collapsed) return;
    this.committedCollapsed = collapsed;
    this.onCommittedToggle(collapsed);
  }

  setAllCollapsed(collapsed: boolean) {
    this.collapsed.clear();
    if (this.files.some((file) => file.phase === 'committed')) this.setCommittedCollapsed(collapsed);
    if (collapsed) {
      for (const f of this.files) {
        const parts = f.path.split('/');
        for (let i = 1; i < parts.length; i++) this.collapsed.add(parts.slice(0, i).join('/'));
        if (!f.phase || !f.repo) continue;
        const key = groupKey(f.repo, f.phase);
        if (f.phase !== 'committed') this.collapsed.add(key);
        const inner = f.path.startsWith(`${f.repo}/`) ? f.path.slice(f.repo.length + 1) : f.path;
        const innerParts = inner.split('/');
        for (let i = 1; i < innerParts.length; i++) {
          this.collapsed.add(`${key}/${innerParts.slice(0, i).join('/')}`);
        }
      }
    }
    this.render();
  }

  private onKey(e: KeyboardEvent) {
    if (e.key === 'ArrowDown' || e.key === 'j') this.step(1);
    else if (e.key === 'ArrowUp' || e.key === 'k') this.step(-1);
    else return;
    e.preventDefault();
  }

  private render() {
    this.visibleFiles = [];
    const rows: HTMLElement[] = [];

    const walk = (node: TreeNode, depth: number) => {
      const dirs = [...node.dirs.values()].map(compact).toSorted((a, b) => a.name.localeCompare(b.name));
      for (const dir of dirs) {
        const collapsed = this.collapsed.has(dir.path) && !this.filter;
        rows.push(
          h(
            'div',
            {
              class: 'row dir',
              role: 'treeitem',
              'aria-expanded': String(!collapsed),
              style: `--depth:${depth}`,
              title: dir.path,
              oncontextmenu: (e: MouseEvent) => showCopyMenu(e, this.menuItems(dir.path)),
              onmousedown: (e: MouseEvent) => {
                if (e.button !== 0) return;
                e.preventDefault();
                if (collapsed) this.collapsed.delete(dir.path);
                else this.collapsed.add(dir.path);
                this.render();
              },
            },
            h('span', { class: `twisty codicon codicon-chevron-${collapsed ? 'right' : 'down'}` }),
            h('span', { class: `icon codicon codicon-folder${collapsed ? '' : '-opened'}` }),
            h('span', { class: 'label' }, dir.name),
          ),
        );
        if (!collapsed) walk(dir, depth + 1);
      }

      const groups = [...node.groups.values()].toSorted(
        (a, b) => (a.phase === 'committed' ? 0 : 1) - (b.phase === 'committed' ? 0 : 1),
      );
      for (const group of groups) {
        const committed = group.phase === 'committed';
        const collapsed = !this.filter && (committed ? this.committedCollapsed : this.collapsed.has(group.path));
        const detail = groupDetail(group);
        rows.push(
          h(
            'div',
            {
              class: 'row dir group',
              role: 'treeitem',
              'aria-expanded': String(!collapsed),
              style: `--depth:${depth}`,
              title: detail ? `${group.name} · ${detail}` : group.name,
              onmousedown: (e: MouseEvent) => {
                if (e.button !== 0) return;
                e.preventDefault();
                if (committed) this.setCommittedCollapsed(!collapsed);
                else if (collapsed) this.collapsed.delete(group.path);
                else this.collapsed.add(group.path);
                this.render();
              },
            },
            h('span', { class: `twisty codicon codicon-chevron-${collapsed ? 'right' : 'down'}` }),
            h('span', {
              class: `icon codicon codicon-${group.phase === 'committed' ? 'git-commit' : 'edit'}`,
            }),
            h('span', { class: 'label' }, group.name),
            detail ? h('span', { class: 'meta' }, detail) : null,
          ),
        );
        if (!collapsed) walk(group, depth + 1);
      }

      for (const f of [...node.files].toSorted((a, b) => basename(a.path).localeCompare(basename(b.path)))) {
        this.visibleFiles.push(f);
        const key = changedFileKey(f);
        const selected = key === this.current;
        rows.push(
          h(
            'div',
            {
              class: `row file${selected ? ' selected sel-start sel-end' : ''}`,
              role: 'treeitem',
              style: `--depth:${depth}`,
              'data-key': key,
              'data-path': f.path,
              title: f.oldPath ? `${f.oldPath} → ${f.path}` : f.path,
              oncontextmenu: (e: MouseEvent) => showCopyMenu(e, this.menuItems(f.path)),
              onmousedown: (e: MouseEvent) => {
                if (e.button !== 0) return;
                e.preventDefault();
                this.el.focus();
                this.onOpen(f);
              },
            },
            h('span', { class: 'twisty' }),
            h('span', { class: `status status-${f.status}`, title: STATUS_TITLE[f.status] ?? f.status }, f.status),
            h('span', { class: `label${f.status === 'D' ? ' deleted' : ''}` }, basename(f.path)),
            f.oldPath &&
              h(
                'span',
                { class: 'meta' },
                `← ${basename(f.oldPath) === basename(f.path) ? f.oldPath : basename(f.oldPath)}`,
              ),
            h(
              'span',
              { class: 'stat' },
              f.additions === null ? 'bin' : '',
              f.additions ? h('span', { class: 'add' }, `+${f.additions}`) : null,
              f.deletions ? h('span', { class: 'del' }, `−${f.deletions}`) : null,
            ),
          ),
        );
      }
    };

    walk(buildTree(this.files, this.filter), 0);

    if (rows.length === 0) {
      rows.push(h('div', { class: 'empty' }, this.hasChanges ? 'No files match the filter' : 'No changes'));
    }
    this.el.replaceChildren(...rows);
  }
}
