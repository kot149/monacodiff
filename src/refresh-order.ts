export class RefreshOrder {
  private running = false;
  private pending = false;
  private fetchPr = false;
  private refresh: (fetchPr: boolean) => Promise<void>;
  private error: (err: unknown) => void;

  constructor(refresh: (fetchPr: boolean) => Promise<void>, error: (err: unknown) => void) {
    this.refresh = refresh;
    this.error = error;
  }

  async request(fetchPr = false): Promise<void> {
    if (this.running) {
      this.pending = true;
      this.fetchPr ||= fetchPr;
      return;
    }
    this.running = true;
    try {
      let fetch = fetchPr;
      do {
        this.pending = false;
        this.fetchPr = false;
        try {
          await this.refresh(fetch);
        } catch (err) {
          this.error(err);
        } finally {
          fetch = this.fetchPr;
        }
      } while (this.pending);
    } finally {
      this.running = false;
    }
  }
}
