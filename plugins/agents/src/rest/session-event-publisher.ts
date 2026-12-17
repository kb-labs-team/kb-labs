import type { AgentEvent } from '../contracts/index.js';

/** Preserve event order while batching text chunks for durable session writes. */
export class SessionEventPublisher {
  private pending: Extract<AgentEvent, { type: 'llm:stream' }> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private tail: Promise<void> = Promise.resolve();
  private readonly awaitingFirstText = new Set<string>();

  constructor(
    private readonly save: (event: AgentEvent) => Promise<void>,
    private readonly onError: (error: unknown) => void,
  ) {}

  publish(event: AgentEvent): void {
    const caller = JSON.stringify([event.agentId, event.parentAgentId ?? null]);
    if (event.type === 'llm:stream') {
      if (!event.data.chunk) { return; }
      if (this.awaitingFirstText.delete(caller)) {
        this.flush();
        this.enqueue(event);
        return;
      }
      if (this.pending && (this.pending.agentId !== event.agentId || this.pending.parentAgentId !== event.parentAgentId)) {
        this.flush();
      }
      if (this.pending) {
        this.pending = { ...this.pending, data: { ...this.pending.data, chunk: this.pending.data.chunk + event.data.chunk } };
      } else {
        this.pending = event;
      }
      if (!this.timer) { this.timer = setTimeout(() => this.flush(), 50); }
      return;
    }
    this.flush();
    if (event.type === 'llm:start') { this.awaitingFirstText.add(caller); }
    if (event.type === 'llm:end' || event.type === 'agent:end' || event.type === 'agent:error') {
      this.awaitingFirstText.delete(caller);
    }
    this.enqueue(event);
  }

  private enqueue(event: AgentEvent): void {
    this.tail = this.tail.then(() => this.save(event)).catch(error => { this.onError(error); });
  }

  private flush(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    if (this.pending) { this.enqueue(this.pending); this.pending = undefined; }
  }

  async drain(): Promise<void> {
    this.flush();
    await this.tail;
  }
}
