import type { CompareInfo } from '../shared/types.ts';
import { h } from './dom.ts';

export interface CopyItem {
  label: string;
  text: string;
}

let close: (() => void) | null = null;

/** Opens a menu at the pointer whose items copy their text to the clipboard. Without items the browser menu is left alone. */
export function showCopyMenu(e: MouseEvent, items: CopyItem[]) {
  close?.();
  if (items.length === 0) return;
  e.preventDefault();
  e.stopPropagation();

  const restoreFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const buttons = items.map((item) =>
    h(
      'button',
      {
        class: 'context-menu-item',
        role: 'menuitem',
        title: item.text,
        onclick: () => {
          dismiss();
          navigator.clipboard.writeText(item.text).catch(() => {});
        },
      },
      h('span', { class: 'codicon codicon-copy' }),
      h('span', {}, item.label),
    ),
  );
  const menu = h('div', { class: 'context-menu', role: 'menu' }, ...buttons);

  const onKey = (ev: KeyboardEvent) => {
    ev.stopPropagation();
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (ev.key === 'Escape') dismiss();
    else if (ev.key === 'ArrowDown') buttons[(i + 1) % buttons.length].focus();
    else if (ev.key === 'ArrowUp') buttons[(i - 1 + buttons.length) % buttons.length].focus();
    else if (ev.key === 'Tab') dismiss();
    else return;
    ev.preventDefault();
  };
  const onOutside = (ev: Event) => {
    if (!menu.contains(ev.target as Node)) dismiss(false);
  };
  const onLost = () => dismiss(false);

  function dismiss(refocus = true) {
    if (close !== dismiss) return;
    close = null;
    menu.remove();
    document.removeEventListener('mousedown', onOutside, true);
    document.removeEventListener('scroll', onLost, true);
    window.removeEventListener('blur', onLost);
    window.removeEventListener('resize', onLost);
    if (refocus) restoreFocus?.focus();
  }

  menu.addEventListener('keydown', onKey);
  menu.addEventListener('contextmenu', (ev) => ev.preventDefault());
  document.addEventListener('mousedown', onOutside, true);
  document.addEventListener('scroll', onLost, true);
  window.addEventListener('blur', onLost);
  window.addEventListener('resize', onLost);
  close = dismiss;

  document.body.append(menu);
  const { width, height } = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(0, Math.min(e.clientX, window.innerWidth - width - 4))}px`;
  menu.style.top = `${Math.max(0, Math.min(e.clientY, window.innerHeight - height - 4))}px`;
  buttons[0].focus();
}

/** Items copying a path of a comparison and its full path on each side; a file comparison has one file per side. */
export function compareItems(compare: CompareInfo, path: string): CopyItem[] {
  if (compare.kind === 'file') {
    return [
      { label: 'Copy left path', text: compare.left },
      { label: 'Copy right path', text: compare.right },
    ];
  }
  const join = (root: string) => `${root.replace(/\/+$/, '')}/${path}`;
  return [
    { label: 'Copy relative path', text: path },
    { label: 'Copy left path', text: join(compare.left) },
    { label: 'Copy right path', text: join(compare.right) },
  ];
}

/** Items copying a repository-relative path and the same path joined to the repository root. */
export function pathItems(root: string | undefined, path: string): CopyItem[] {
  const items = [{ label: 'Copy relative path', text: path }];
  if (root) items.push({ label: 'Copy full path', text: `${root.replace(/\/+$/, '')}/${path}` });
  return items;
}
