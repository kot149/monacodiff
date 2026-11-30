import type { ChangedFile } from '../shared/types.ts';
import { h } from './dom.ts';

interface DirNode {
  name: string;
  path: string;
  dirs: Map<string, DirNode>;
  files: ChangedFile[];
}

const STATUS_TITLE: Record<string, string> = {
  A: 'Added',
  M: 'Modified',
  D: 'Deleted',
  R: 'Renamed',
  C: 'Copied',
  T: 'Type changed',
  U: 'Unmerged',
};

function buildTree(files: ChangedFile[]): DirNode {
  const root: DirNode = { name: '', path: '', dirs: new Map(), files: [] };
  for (const f of files) {
    const parts = f.path.split('/');
    let node = root;
    for (const part of parts.slice(0, -1)) {
      let child = node.dirs.get(part);
      if (!child) {
        child = { name: part, path: node.path ? `${node.path}/${part}` : part, dirs: new Map(), files: [] };
        node.dirs.set(part, child);
      }
      node = child;
    }
    node.files.push(f);
  }
  return root;
}

/** Joins directories that only contain one subdirectory, like VS Code's compact folders. */
function compact(node: DirNode): DirNode {
  let n = node;
  while (n.files.length === 0 && n.dirs.size === 1) {
    const only = [...n.dirs.values()][0];
    n = { ...only, name: `${n.name}/${only.name}` };
  }
  return n;
}

function basename(p: string) {
  return p.slice(p.lastIndexOf('/') + 1);
}

/** Directory tree of the files changed by the current selection. */
export class FileTree {
  readonly el: HTMLElement;
  private files: ChangedFile[] = [];
  private filter = '';
  private current: string | null = null;
  private collapsed = new Set<string>();
  private visibleFiles: ChangedFile[] = [];
  private onOpen: (file: ChangedFile) => void;

  constructor(onOpen: (file: ChangedFile) => void) {
    this.onOpen = onOpen;
    this.el = h('div', { class: 'tree', tabindex: 0, role: 'tree', 'aria-label': 'Changed files' });
    this.el.addEventListener('keydown', (e) => this.onKey(e));
  }

  setFiles(files: ChangedFile[], current: string | null) {
    this.files = files;
    this.current = current;
    this.render();
  }

  setFilter(filter: string) {
    this.filter = filter.toLowerCase();
    this.render();
  }

  setCurrent(path: string | null) {
    this.current = path;
    for (const row of this.el.querySelectorAll<HTMLElement>('.row.file')) {
      row.classList.toggle('selected', row.dataset.path === path);
      row.classList.toggle('sel-start', row.dataset.path === path);
      row.classList.toggle('sel-end', row.dataset.path === path);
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
    const i = list.findIndex((f) => f.path === this.current);
    const next = i < 0 ? (delta > 0 ? 0 : list.length - 1) : Math.min(Math.max(i + delta, 0), list.length - 1);
    if (next !== i) this.onOpen(list[next]);
  }

  setAllCollapsed(collapsed: boolean) {
    this.collapsed.clear();
    if (collapsed) {
      for (const f of this.files) {
        const parts = f.path.split('/');
        for (let i = 1; i < parts.length; i++) this.collapsed.add(parts.slice(0, i).join('/'));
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
    const files = this.filter ? this.files.filter((f) => f.path.toLowerCase().includes(this.filter)) : this.files;
    this.visibleFiles = [];
    const rows: HTMLElement[] = [];

    const walk = (node: DirNode, depth: number) => {
      const dirs = [...node.dirs.values()].map(compact).sort((a, b) => a.name.localeCompare(b.name));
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
              onmousedown: (e: MouseEvent) => {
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
      for (const f of node.files) {
        this.visibleFiles.push(f);
        const selected = f.path === this.current;
        rows.push(
          h(
            'div',
            {
              class: `row file${selected ? ' selected sel-start sel-end' : ''}`,
              role: 'treeitem',
              style: `--depth:${depth}`,
              'data-path': f.path,
              title: f.oldPath ? `${f.oldPath} → ${f.path}` : f.path,
              onmousedown: (e: MouseEvent) => {
                e.preventDefault();
                this.el.focus();
                this.onOpen(f);
              },
            },
            h('span', { class: 'twisty' }),
            h('span', { class: `status status-${f.status}`, title: STATUS_TITLE[f.status] ?? f.status }, f.status),
            h('span', { class: `label${f.status === 'D' ? ' deleted' : ''}` }, basename(f.path)),
            f.oldPath && h('span', { class: 'meta' }, `← ${basename(f.oldPath) === basename(f.path) ? f.oldPath : basename(f.oldPath)}`),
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
    walk(buildTree(files), 0);

    if (rows.length === 0) {
      rows.push(h('div', { class: 'empty' }, this.files.length === 0 ? 'No changes' : 'No files match the filter'));
    }
    this.el.replaceChildren(...rows);
  }
}
