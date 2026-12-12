export class TreeCache {
  private revision: string | null = null;
  private pending: string | null = null;
  private sequence = 0;
  private selected: string | null = null;

  select(rev: string | null) {
    if (this.selected === rev) return;
    this.selected = rev;
    this.pending = null;
    this.sequence++;
  }

  invalidate() {
    this.revision = null;
    this.pending = null;
    this.sequence++;
  }

  async load(
    rev: string,
    collapsed: boolean,
    current: () => string | undefined,
    fetch: () => Promise<string[]>,
    display: (paths: string[]) => void,
    error: (err: unknown) => void,
  ): Promise<void> {
    this.select(rev);
    if (collapsed || this.revision === rev || this.pending === rev) return;
    const sequence = ++this.sequence;
    this.pending = rev;
    try {
      const paths = await fetch();
      if (sequence !== this.sequence || current() !== rev) return;
      this.revision = rev;
      display(paths);
    } catch (err) {
      if (sequence !== this.sequence || current() !== rev) return;
      this.revision = null;
      error(err);
    } finally {
      if (sequence === this.sequence) this.pending = null;
    }
  }
}
