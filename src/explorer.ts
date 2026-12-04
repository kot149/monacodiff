import type { ChangedFile } from '../shared/types.ts';
import { showCopyMenu, type CopyItem } from './contextMenu.ts';
import { h } from './dom.ts';
import { basename, buildTree, sortedDirs, STATUS_TITLE, type DirNode } from './treeModel.ts';

interface Row {
  key: string;
  kind: 'dir' | 'file';
  path: string;
  parent: string | null;
}

/**
 * Every file of the revision the current selection ends at.
 * Directories start collapsed and only expanded ones are rendered, so large repositories stay cheap.
 */
export class Explorer {
  /** The tree; the surrounding pane and its title are built by the caller. */
  readonly el: HTMLElement;
  /** Title text naming the revision and file count. */
  readonly meta: HTMLElement;
  private tree: HTMLElement;
  private root: DirNode<string> | null = null;
  private changes = new Map<string, ChangedFile>();
  private changedDirs = new Set<string>();
  private expanded = new Set<string>();
  private current: string | null = null;
  private focusKey: string | null = null;
  private rows: Row[] = [];
  private onOpen: (path: string) => void;
  private menuItems: (path: string) => CopyItem[];

  /** `menuItems` lists the context menu entries for a file or folder path. */
  constructor(onOpen: (path: string) => void, menuItems: (path: string) => CopyItem[]) {
    this.onOpen = onOpen;
    this.menuItems = menuItems;
    this.meta = h('span', { class: 'summary' });
    this.tree = h('div', { class: 'tree', tabindex: 0, role: 'tree', 'aria-label': 'Repository files' });
    this.tree.addEventListener('keydown', (e) => this.onKey(e));
    this.el = this.tree;
  }

  collapseFolders() {
    this.expanded.clear();
    this.render();
  }

  /** `label` names the revision, e.g. "working tree" or a short sha. */
  /** With `scroll`, the current file is scrolled into view; reloads of the same revision leave the scroll position alone. */
  setPaths(paths: string[], label: string, scroll: boolean) {
    this.root = buildTree(paths, (p) => p);
    this.meta.textContent = `${label} · ${paths.length} files`;
    this.render();
    if (scroll) this.scrollToCurrent();
  }

  setChanges(files: ChangedFile[]) {
    this.changes = new Map(files.map((f) => [f.path, f]));
    this.changedDirs.clear();
    for (const f of files) {
      const parts = f.path.split('/');
      for (let i = 1; i < parts.length; i++) this.changedDirs.add(parts.slice(0, i).join('/'));
    }
    this.render();
  }

  /** Selects `path`, expanding its folders and scrolling it into view, like VS Code's "reveal active file". */
  reveal(path: string) {
    this.current = path;
    this.focusKey = `f:${path}`;
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) this.expanded.add(parts.slice(0, i).join('/'));
    this.render();
    this.scrollToCurrent();
  }

  scrollToCurrent() {
    this.tree.querySelector<HTMLElement>('.row.file.selected')?.scrollIntoView({ block: 'nearest' });
  }

  private toggleDir(path: string, open?: boolean) {
    const next = open ?? !this.expanded.has(path);
    if (next) this.expanded.add(path);
    else this.expanded.delete(path);
    this.render();
  }

  private onKey(e: KeyboardEvent) {
    const i = this.rows.findIndex((r) => r.key === this.focusKey);
    const row = this.rows[i];
    const move = (j: number) => {
      const target = this.rows[Math.min(Math.max(j, 0), this.rows.length - 1)];
      if (!target) return;
      this.focusKey = target.key;
      this.render();
      this.tree.querySelector<HTMLElement>('.row.focus')?.scrollIntoView({ block: 'nearest' });
    };
    switch (e.key) {
      case 'ArrowDown':
      case 'j':
        move(i + 1);
        break;
      case 'ArrowUp':
      case 'k':
        move(i - 1);
        break;
      case 'ArrowRight':
      case 'l':
        if (row?.kind === 'dir') this.toggleDir(row.path, true);
        break;
      case 'ArrowLeft':
      case 'h':
        if (row?.kind === 'dir' && this.expanded.has(row.path)) this.toggleDir(row.path, false);
        else if (row?.parent !== null && row)
          move(this.rows.findIndex((r) => r.kind === 'dir' && r.path === row.parent));
        break;
      case 'Enter':
      case ' ':
        if (row?.kind === 'dir') this.toggleDir(row.path);
        else if (row) this.onOpen(row.path);
        break;
      default:
        return;
    }
    e.preventDefault();
  }

  private render() {
    if (!this.root) return;
    this.rows = [];
    const els: HTMLElement[] = [];
    const rowClass = (key: string, extra: string) => `row ${extra}${this.focusKey === key ? ' focus' : ''}`;

    const walk = (node: DirNode<string>, depth: number, parent: string | null) => {
      for (const dir of sortedDirs(node)) {
        const key = `d:${dir.path}`;
        const open = this.expanded.has(dir.path);
        this.rows.push({ key, kind: 'dir', path: dir.path, parent });
        els.push(
          h(
            'div',
            {
              class: rowClass(key, `dir${this.changedDirs.has(dir.path) ? ' changed' : ''}`),
              role: 'treeitem',
              'aria-expanded': String(open),
              style: `--depth:${depth}`,
              title: dir.path,
              oncontextmenu: (e: MouseEvent) => showCopyMenu(e, this.menuItems(dir.path)),
              onmousedown: (e: MouseEvent) => {
                if (e.button !== 0) return;
                e.preventDefault();
                this.tree.focus();
                this.focusKey = key;
                this.toggleDir(dir.path);
              },
            },
            h('span', { class: `twisty codicon codicon-chevron-${open ? 'down' : 'right'}` }),
            h('span', { class: `icon codicon codicon-folder${open ? '-opened' : ''}` }),
            h('span', { class: 'label' }, dir.name),
            this.changedDirs.has(dir.path) ? h('span', { class: 'dot' }) : null,
          ),
        );
        if (open) walk(dir, depth + 1, dir.path);
      }
      for (const path of [...node.files].toSorted((a, b) => basename(a).localeCompare(basename(b)))) {
        const key = `f:${path}`;
        const change = this.changes.get(path);
        const selected = path === this.current;
        this.rows.push({ key, kind: 'file', path, parent });
        els.push(
          h(
            'div',
            {
              class: rowClass(
                key,
                `file${selected ? ' selected sel-start sel-end' : ''}${change ? ` changed status-row-${change.status}` : ''}`,
              ),
              role: 'treeitem',
              style: `--depth:${depth}`,
              'data-path': path,
              title: path,
              oncontextmenu: (e: MouseEvent) => showCopyMenu(e, this.menuItems(path)),
              onmousedown: (e: MouseEvent) => {
                if (e.button !== 0) return;
                e.preventDefault();
                this.tree.focus();
                this.focusKey = key;
                this.onOpen(path);
              },
            },
            h('span', { class: 'twisty' }),
            h('span', { class: 'icon codicon codicon-file' }),
            h('span', { class: `label${change?.status === 'D' ? ' deleted' : ''}` }, basename(path)),
            change
              ? h(
                  'span',
                  {
                    class: `status status-${change.status} trailing`,
                    title: STATUS_TITLE[change.status] ?? change.status,
                  },
                  change.status,
                )
              : null,
          ),
        );
      }
    };
    walk(this.root, 0, null);
    if (els.length === 0) els.push(h('div', { class: 'empty' }, 'No files'));
    this.tree.replaceChildren(...els);
  }
}
