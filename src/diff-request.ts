export class DiffRequest {
  private sequence = 0;
  private ready = false;

  begin(): number {
    this.ready = false;
    return ++this.sequence;
  }

  isCurrent(sequence: number): boolean {
    return sequence === this.sequence;
  }

  accept(sequence: number): boolean {
    if (!this.isCurrent(sequence)) return false;
    this.ready = true;
    return true;
  }

  canOpen(): boolean {
    return this.ready;
  }
}
