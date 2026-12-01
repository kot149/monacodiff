import { h, spinner, type Child } from './dom.ts';

/** Sidebar pane whose title row collapses it to just that row. Buttons in the title keep their own action. */
export class Section {
  readonly el: HTMLElement;
  readonly title: HTMLElement;
  private twisty: HTMLElement;
  private busy: HTMLElement;
  private pending = 0;
  private collapsed: boolean;
  private onToggle: (collapsed: boolean) => void;

  constructor(opts: {
    name: string;
    className: string;
    collapsed: boolean;
    titleExtras?: Child[];
    body: Child[];
    onToggle: (collapsed: boolean) => void;
  }) {
    this.collapsed = opts.collapsed;
    this.onToggle = opts.onToggle;
    this.twisty = h('span', { class: 'twisty codicon' });
    this.busy = spinner();
    this.busy.hidden = true;
    this.title = h(
      'div',
      {
        class: 'section-title collapsible',
        role: 'button',
        tabindex: 0,
        onclick: (e: MouseEvent) => {
          if (!(e.target as Element).closest('button, input')) this.setCollapsed(!this.collapsed);
        },
        onkeydown: (e: KeyboardEvent) => {
          if (e.target === this.title && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            this.setCollapsed(!this.collapsed);
          }
        },
      },
      this.twisty,
      h('span', {}, opts.name),
      this.busy,
      ...(opts.titleExtras ?? []),
    );
    this.el = h('section', { class: `section ${opts.className}` }, this.title, ...opts.body);
    this.apply();
  }

  /** Shows a spinner in the title until `work` settles; with overlapping calls, until the last one does. */
  async track<T>(work: Promise<T>): Promise<T> {
    this.pending++;
    this.busy.hidden = false;
    try {
      return await work;
    } finally {
      if (--this.pending === 0) this.busy.hidden = true;
    }
  }

  isCollapsed(): boolean {
    return this.collapsed;
  }

  setCollapsed(collapsed: boolean) {
    if (collapsed === this.collapsed) return;
    this.collapsed = collapsed;
    this.apply();
    this.onToggle(collapsed);
  }

  private apply() {
    this.el.classList.toggle('collapsed', this.collapsed);
    this.title.setAttribute('aria-expanded', String(!this.collapsed));
    this.twisty.className = `twisty codicon codicon-chevron-${this.collapsed ? 'right' : 'down'}`;
  }
}
