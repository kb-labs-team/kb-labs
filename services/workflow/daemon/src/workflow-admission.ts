/** Tracks the lifetime of admitted HTTP mutations independently of the socket. */
export class WorkflowAdmission {
  private open = true;
  private readonly pending = new Set<Promise<void>>();

  get isOpen(): boolean { return this.open; }

  close(): void { this.open = false; }

  async run<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.open) { throw new Error("Workflow daemon is stopping"); }
    let finish!: () => void;
    const completion = new Promise<void>((resolve) => { finish = resolve; });
    this.pending.add(completion);
    try {
      return await operation();
    } finally {
      this.pending.delete(completion);
      finish();
    }
  }

  async drain(): Promise<void> {
    if (this.open) { throw new Error("Close workflow admission before draining"); }
    await Promise.all(this.pending);
  }
}
