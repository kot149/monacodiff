import type { Blob, ChangedFile } from '../shared/types.ts';
import { api } from './api.ts';
import { showCopyMenu, type CopyItem } from './contextMenu.ts';
import { DiffRequest } from './diff-request.ts';
import { h, nodes, spinner } from './dom.ts';
import { monaco } from './monaco.ts';

export interface ViewOptions {
  sideBySide: boolean;
  ignoreWhitespace: boolean;
  hideUnchanged: boolean;
  wordWrap: boolean;
}

function blobText(blob: Blob): string | null {
  return blob.kind === 'text' ? blob.text : blob.kind === 'missing' ? '' : null;
}

function blobNote(blob: Blob): string {
  if (blob.kind === 'binary') return 'Binary file';
  if (blob.kind === 'tooLarge') return `File too large to display (${(blob.size / 1024 / 1024).toFixed(1)} MB)`;
  return '';
}

/** Button that copies `text` and shows a check mark for a moment once the copy succeeds. */
function copyButton(text: string): HTMLButtonElement {
  const icon = h('span', { class: 'codicon codicon-copy' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const button = h(
    'button',
    {
      class: 'icon-button small copy-path',
      title: 'Copy path',
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          return;
        }
        icon.className = 'codicon codicon-check';
        button.classList.add('copied');
        button.title = 'Copied';
        clearTimeout(timer);
        timer = setTimeout(() => {
          icon.className = 'codicon codicon-copy';
          button.classList.remove('copied');
          button.title = 'Copy path';
        }, 1500);
      },
    },
    icon,
  );
  return button;
}

/** Monaco diff editor for one file, plus the header and the placeholder shown when nothing can be diffed. */
export class Viewer {
  readonly el: HTMLElement;
  private header: HTMLElement;
  private host: HTMLElement;
  private placeholder: HTMLElement;
  private loading: HTMLElement;
  private editor: monaco.editor.IStandaloneDiffEditor;
  private request = new DiffRequest();
  private modelSeq = 0;
  private shown: { key: string; original: string; modified: string } | null = null;
  private menuItems: (path: string) => CopyItem[];

  /** `menuItems` lists the context menu entries for the file paths in the header. */
  constructor(opts: ViewOptions, menuItems: (path: string) => CopyItem[]) {
    this.menuItems = menuItems;
    this.header = h('div', { class: 'viewer-header' });
    this.host = h('div', { class: 'editor-host' });
    this.placeholder = h('div', { class: 'placeholder' });
    this.loading = h('div', { class: 'loading-overlay', role: 'status' }, spinner(), h('span', {}, 'Loading…'));
    this.el = h(
      'main',
      { class: 'viewer' },
      this.header,
      h('div', { class: 'editor-wrap' }, this.host, this.placeholder, this.loading),
    );

    this.editor = monaco.editor.createDiffEditor(this.host, {
      automaticLayout: true,
      readOnly: true,
      originalEditable: false,
      renderOverviewRuler: true,
      scrollBeyondLastLine: false,
      minimap: { enabled: false },
      fontSize: 13,
      diffWordWrap: 'inherit',
      useInlineViewWhenSpaceIsLimited: false,
      stickyScroll: { enabled: true },
      ...this.editorOptions(opts),
    });
    this.showPlaceholder('');
    this.setLoading(true);
  }

  /** Covers the editor with a spinner while the next content is on its way. */
  setLoading(loading: boolean) {
    this.loading.hidden = !loading;
  }

  invalidate() {
    this.request.begin();
    this.setLoading(false);
  }

  private editorOptions(opts: ViewOptions): monaco.editor.IDiffEditorOptions {
    return {
      renderSideBySide: opts.sideBySide,
      ignoreTrimWhitespace: opts.ignoreWhitespace,
      hideUnchangedRegions: {
        enabled: opts.hideUnchanged,
        contextLineCount: 3,
        minimumLineCount: 3,
        revealLineCount: 20,
      },
      wordWrap: opts.wordWrap ? 'on' : 'off',
    };
  }

  setOptions(opts: ViewOptions) {
    this.editor.updateOptions(this.editorOptions(opts));
  }

  goToDiff(target: 'next' | 'previous') {
    this.editor.goToDiff(target);
  }

  focus() {
    this.editor.getModifiedEditor().focus();
  }

  showPlaceholder(text: string) {
    this.invalidate();
    this.shown = null;
    this.placeholder.textContent = text;
    this.placeholder.hidden = false;
    this.setLoading(false);
    this.header.replaceChildren();
    this.setModels(null);
  }

  private setModels(models: { original: monaco.editor.ITextModel; modified: monaco.editor.ITextModel } | null) {
    const old = this.editor.getModel();
    this.editor.setModel(models);
    old?.original.dispose();
    old?.modified.dispose();
  }

  private renderHeader(file: ChangedFile, note = '') {
    this.header.replaceChildren(
      ...nodes([
        file.unchanged ? null : h('span', { class: `status status-${file.status}` }, file.status),
        file.phase
          ? h(
              'span',
              { class: 'badge', title: file.phase === 'committed' ? 'Committed in submodule' : 'Uncommitted' },
              file.phase === 'committed' ? 'committed' : 'uncommitted',
            )
          : null,
        file.oldPath
          ? h(
              'span',
              { class: 'path old', oncontextmenu: (e: MouseEvent) => showCopyMenu(e, this.menuItems(file.oldPath!)) },
              file.oldPath,
            )
          : null,
        file.oldPath ? h('span', { class: 'arrow codicon codicon-arrow-right' }) : null,
        h(
          'span',
          { class: 'path', oncontextmenu: (e: MouseEvent) => showCopyMenu(e, this.menuItems(file.path)) },
          file.path,
        ),
        copyButton(file.path),
        h(
          'span',
          { class: 'stat' },
          file.additions ? h('span', { class: 'add' }, `+${file.additions}`) : null,
          file.deletions ? h('span', { class: 'del' }, `−${file.deletions}`) : null,
        ),
        note ? h('span', { class: 'note' }, note) : null,
        h('span', { class: 'spacer' }),
        h(
          'button',
          { class: 'icon-button', title: 'Previous change (Shift+F7)', onclick: () => this.goToDiff('previous') },
          h('span', { class: 'codicon codicon-arrow-up' }),
        ),
        h(
          'button',
          { class: 'icon-button', title: 'Next change (F7)', onclick: () => this.goToDiff('next') },
          h('span', { class: 'codicon codicon-arrow-down' }),
        ),
      ]),
    );
  }

  /**
   * Shows the diff of `file` between two revisions. With `keepView`, the scroll position is kept and
   * nothing is redrawn when both sides are unchanged, so periodic refreshes do not disturb reading.
   */
  async open(file: ChangedFile, from: string, to: string, keepView = false): Promise<void> {
    const seq = this.request.begin();
    if (!keepView) this.setLoading(true);
    try {
      await this.load(seq, file, from, to, keepView);
    } catch (err) {
      if (this.request.isCurrent(seq)) throw err;
    } finally {
      if (this.request.isCurrent(seq)) this.setLoading(false);
    }
  }

  private async load(seq: number, file: ChangedFile, from: string, to: string, keepView: boolean): Promise<void> {
    // Files inside a submodule or a nested repository are read from that repository at its own revisions.
    const repo = file.repo;
    const fromRev = file.fromRev ?? from;
    const toRev = file.toRev ?? to;
    const key = `${repo ?? ''}:${fromRev}:${toRev}:${file.oldPath ?? ''}:${file.path}`;
    // A file the selection does not touch is the same on both sides, so one read is enough.
    const [orig, mod] = file.unchanged
      ? await api.blob(toRev, file.path, repo).then((b) => [b, b])
      : await Promise.all([
          file.status === 'A'
            ? Promise.resolve<Blob>({ kind: 'missing' })
            : api.blob(fromRev, file.oldPath ?? file.path, repo),
          file.status === 'D' ? Promise.resolve<Blob>({ kind: 'missing' }) : api.blob(toRev, file.path, repo),
        ]);
    if (!this.request.isCurrent(seq)) return;

    const original = blobText(orig);
    const modified = blobText(mod);
    if (original === null || modified === null) {
      this.showPlaceholder(blobNote(original === null ? orig : mod));
      this.renderHeader(file);
      return;
    }
    if (keepView && this.shown?.key === key && this.shown.original === original && this.shown.modified === modified) {
      this.renderHeader(file);
      return;
    }

    const viewState = keepView && this.shown?.key === key ? this.editor.saveViewState() : null;
    const id = ++this.modelSeq;
    const originalModel = monaco.editor.createModel(
      original,
      undefined,
      monaco.Uri.from({ scheme: 'original', path: `/${id}/${file.oldPath ?? file.path}` }),
    );
    const modifiedModel = monaco.editor.createModel(
      modified,
      undefined,
      monaco.Uri.from({ scheme: 'modified', path: `/${id}/${file.path}` }),
    );
    this.placeholder.hidden = true;
    const note = file.unchanged
      ? 'Not changed in this selection'
      : original !== modified
        ? ''
        : file.status === 'A' || file.status === 'D'
          ? 'Empty file'
          : 'No content changes (mode or rename only)';
    this.renderHeader(file, note);
    this.setModels({ original: originalModel, modified: modifiedModel });
    this.shown = { key, original, modified };

    if (viewState) {
      this.editor.restoreViewState(viewState);
      return;
    }
    const sub = this.editor.onDidUpdateDiff(() => {
      sub.dispose();
      const first = this.editor.getLineChanges()?.[0];
      if (first) {
        const line = first.modifiedEndLineNumber > 0 ? first.modifiedStartLineNumber : first.originalStartLineNumber;
        const target =
          first.modifiedEndLineNumber > 0 ? this.editor.getModifiedEditor() : this.editor.getOriginalEditor();
        target.revealLineNearTop(line);
      }
    });
  }

  /** One of Monaco's built-in themes: vs, vs-dark, hc-black, hc-light. */
  setTheme(name: string) {
    monaco.editor.setTheme(name);
  }
}
