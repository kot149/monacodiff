import { WORKTREE, type RepoState } from '../shared/types.ts';
import { showCopyMenu, type CopyItem } from './contextMenu.ts';
import { h, relativeTime } from './dom.ts';
import { rowIds, selectedRange, type RowId, type Selection } from './selection.ts';

/** Copy items for the branch being viewed and the branch it is compared against. */
export function branchItems(state: RepoState): CopyItem[] {
  if (state.pr) {
    return [
      { label: 'Copy branch name', text: state.pr.headRefName },
      { label: 'Copy base branch name', text: state.pr.baseRefName },
    ];
  }
  const items: CopyItem[] = [];
  if (state.branch) items.push({ label: 'Copy branch name', text: state.branch });
  if (state.base) items.push({ label: 'Copy base branch name', text: state.base });
  return items;
}

/** Commit list on the left: the working tree row and a collapsible group of commits, selectable as a contiguous range. */
export class CommitTree {
  private state: RepoState | null = null;
  private sel: Selection | null = null;
  private collapsed = false;
  readonly el: HTMLElement;
  private onChange: (sel: Selection) => void;

  constructor(onChange: (sel: Selection) => void) {
    this.onChange = onChange;
    this.el = h('div', {
      class: 'tree',
      tabindex: 0,
      role: 'tree',
      'aria-multiselectable': 'true',
      'aria-label': 'Commits',
    });
    this.el.addEventListener('keydown', (e) => this.onKey(e));
  }

  update(state: RepoState, sel: Selection | null) {
    this.state = state;
    this.sel = sel;
    this.render();
  }

  private select(id: RowId, extend: boolean) {
    this.sel = extend && this.sel ? { anchor: this.sel.anchor, focus: id } : { anchor: id, focus: id };
    this.render();
    this.el.querySelector<HTMLElement>('.row.focus')?.scrollIntoView({ block: 'nearest' });
    this.onChange(this.sel);
  }

  private selectGroup(extend: boolean) {
    const commits = this.state?.commits ?? [];
    if (commits.length === 0) return;
    const last = commits[commits.length - 1].sha;
    // Anchored at the oldest commit, so a following Shift+click on the working tree row adds it to the whole branch.
    this.sel = extend && this.sel ? { anchor: this.sel.anchor, focus: last } : { anchor: last, focus: commits[0].sha };
    this.render();
    this.onChange(this.sel);
  }

  private onKey(e: KeyboardEvent) {
    if (!this.state) return;
    const ids = rowIds(this.state);
    const cur = this.sel ? ids.indexOf(this.sel.focus) : -1;
    let next: number;
    switch (e.key) {
      case 'ArrowDown':
      case 'j':
        next = Math.min(cur + 1, ids.length - 1);
        break;
      case 'ArrowUp':
      case 'k':
        next = Math.max(cur - 1, 0);
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = ids.length - 1;
        break;
      default:
        return;
    }
    e.preventDefault();
    if (this.collapsed && next > 0) this.collapsed = false;
    this.select(ids[next], e.shiftKey);
  }

  private render() {
    const state = this.state;
    if (!state) return;
    const range = selectedRange(state, this.sel);
    const ids = rowIds(state);
    const rowClass = (id: RowId) => {
      const i = ids.indexOf(id);
      const inSel = range && i >= range[0] && i <= range[1];
      return [
        'row',
        inSel && 'selected',
        inSel && i === range[0] && 'sel-start',
        inSel && i === range[1] && 'sel-end',
        this.sel?.focus === id && 'focus',
      ]
        .filter(Boolean)
        .join(' ');
    };
    const onRowClick = (id: RowId) => (e: MouseEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      this.el.focus();
      this.select(id, e.shiftKey);
    };

    const rows: HTMLElement[] = [];
    if (!state.pr) {
      rows.push(
        h(
          'div',
          {
            class: rowClass(WORKTREE) + (state.dirty ? '' : ' muted'),
            role: 'treeitem',
            onmousedown: onRowClick(WORKTREE),
          },
          h('span', { class: 'twisty' }),
          h('span', {
            class: `icon codicon codicon-${state.dirty ? 'circle-filled' : 'circle-outline'} worktree-icon`,
          }),
          h('span', { class: 'label' }, 'Uncommitted changes'),
          h('span', { class: 'meta' }, state.dirty ? 'staged + unstaged' : 'clean'),
        ),
      );
    }

    if (state.commits.length > 0) {
      const groupLabel = state.pr
        ? `Pull request #${state.pr.number}`
        : state.base
          ? 'Branch changes'
          : state.head
            ? 'Recent commits'
            : 'Commits';
      const rangeLabel = state.pr
        ? `${state.pr.baseRefName}..${state.pr.headRefName}`
        : state.base
          ? `${state.base}..HEAD`
          : 'HEAD';
      rows.push(
        h(
          'div',
          {
            class: 'row group',
            role: 'treeitem',
            'aria-expanded': String(!this.collapsed),
            title: 'Click: select all commits / Shift+click: extend selection',
            onmousedown: (e: MouseEvent) => {
              if (e.button !== 0) return;
              e.preventDefault();
              this.el.focus();
              this.selectGroup(e.shiftKey);
            },
            oncontextmenu: (e: MouseEvent) => showCopyMenu(e, branchItems(state)),
          },
          h('span', {
            class: `twisty codicon codicon-chevron-${this.collapsed ? 'right' : 'down'}`,
            onmousedown: (e: MouseEvent) => {
              if (e.button !== 0) return;
              e.stopPropagation();
              e.preventDefault();
              this.collapsed = !this.collapsed;
              this.render();
            },
          }),
          h('span', { class: 'icon codicon codicon-git-branch' }),
          h('span', { class: 'label' }, groupLabel),
          h('span', { class: 'meta', title: rangeLabel }, rangeLabel),
          h('span', { class: 'count' }, String(state.commits.length) + (state.truncated ? '+' : '')),
        ),
      );
      if (!this.collapsed) {
        for (const c of state.commits) {
          rows.push(
            h(
              'div',
              {
                class: rowClass(c.sha) + ' commit',
                role: 'treeitem',
                title: `${c.sha}\n${c.author} · ${new Date(c.date).toLocaleString()}\n\n${c.subject}`,
                onmousedown: onRowClick(c.sha),
                oncontextmenu: (e: MouseEvent) =>
                  showCopyMenu(e, [
                    { label: 'Copy commit hash', text: c.sha },
                    { label: 'Copy commit message', text: c.message },
                  ]),
              },
              h('span', { class: 'twisty' }),
              h('span', { class: 'icon codicon codicon-git-commit' }),
              h('span', { class: 'sha' }, c.short),
              h('span', { class: 'label' }, c.subject),
              c.parents.length > 1 && h('span', { class: 'badge' }, 'merge'),
              h('span', { class: 'meta' }, relativeTime(c.date)),
            ),
          );
        }
        if (state.truncated) {
          rows.push(
            h('div', { class: 'row note' }, h('span', { class: 'label' }, 'Older commits hidden (--max-commits)')),
          );
        }
      }
    }
    this.el.replaceChildren(...rows);
  }
}
