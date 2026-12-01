export type Child = Node | string | null | undefined | false;

/** Small hyperscript helper: `on*` functions become listeners, other values become attributes. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, unknown> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on') && typeof value === 'function') {
      el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
    } else {
      el.setAttribute(key, value === true ? '' : String(value));
    }
  }
  el.append(...nodes(children));
  return el;
}

export function nodes(children: Child[]): (Node | string)[] {
  return children.filter((c): c is Node | string => c !== null && c !== undefined && c !== false);
}

/** Spinning loading icon. It fades in after a short delay, so loads that finish quickly show nothing. */
export function spinner(): HTMLElement {
  return h('span', { class: 'spinner codicon codicon-loading', 'aria-hidden': 'true' });
}

/** Placeholder row for a tree whose contents have not arrived yet. */
export function loadingRow(): HTMLElement {
  return h('div', { class: 'empty loading', role: 'status' }, spinner(), h('span', {}, 'Loading…'));
}

export function relativeTime(iso: string): string {
  const sec = (Date.now() - new Date(iso).getTime()) / 1000;
  if (sec < 60) return 'now';
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h`;
  if (sec < 86400 * 30) return `${Math.floor(sec / 86400)}d`;
  if (sec < 86400 * 365) return `${Math.floor(sec / (86400 * 30))}mo`;
  return `${Math.floor(sec / (86400 * 365))}y`;
}
