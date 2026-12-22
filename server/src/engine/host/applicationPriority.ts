import { setTimeout as delay } from 'node:timers/promises';

/**
 * Give interactive sends a chance to reach the socket before a background
 * retry starts another local CLI. One bounded window per foreground burst.
 */
export class ApplicationPriority {
  private active?: { ids: Set<string>; ready: Promise<void>; done(): void };

  begin(id: string) {
    if (!this.active) {
      let resolve!: () => void;
      const ready = new Promise<void>(finish => { resolve = finish; });
      const done = () => {
        clearTimeout(deadline);
        this.active = undefined;
        resolve();
      };
      // A queued send, approval or slow model must never starve timed work.
      const deadline = setTimeout(done, 250);
      deadline.unref();
      this.active = { ids: new Set(), ready, done };
    }
    this.active.ids.add(id);
  }

  observe(id: string, data: unknown) {
    if (!this.active?.ids.has(id)) return;
    const frame = data as { type?: string; parent_tool_use_id?: unknown;
      event?: { delta?: { type?: string; text?: unknown } } } | null;
    if (!frame || frame.parent_tool_use_id) return;
    const delta = frame.event?.delta;
    if (frame.type === 'result' || (frame.type === 'stream_event' &&
        delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length)) this.end(id);
  }

  end(id: string) {
    if (this.active?.ids.delete(id) && !this.active.ids.size) this.active.done();
  }

  close() { this.active?.done(); }

  async beforeRetry() {
    // Consecutive check-phase callbacks can both precede an incoming WS
    // frame. Coalesce timer work briefly and let the socket become readable.
    await delay(8);
    const burst = this.active;
    if (burst) {
      await burst.ready;
      await delay(1);
    }
  }
}
