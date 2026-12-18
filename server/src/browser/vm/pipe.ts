import type { Readable, Writable } from 'node:stream';

export class PipeTimeoutError extends Error {}

// Chrome --remote-debugging-pipe 和窗口助手均为 NUL 分隔的 JSON。绝不把原始回应或错误交给 Link。
export class JsonPipe {
  private serial = 0;
  private buffer = '';
  private closed = false;
  private readonly pending = new Map<number, {
    resolve(value: unknown): void;
    reject(error: Error): void;
    timer: NodeJS.Timeout;
  }>();

  constructor(
    private readonly input: Writable,
    output: Readable,
    private readonly event: (method: string, params: any) => void,
    private readonly lost: () => void,
  ) {
    output.setEncoding('utf8').on('data', (chunk: string) => this.read(chunk));
    output.on('end', this.close).on('error', this.close).on('close', this.close);
    input.on('error', this.close);
  }

  readonly close = (): void => {
    if (this.closed) return;
    this.closed = true;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error('浏览器通道已关闭'));
    }
    this.pending.clear();
    this.buffer = '';
    this.lost();
  };

  private read(chunk: string): void {
    if (this.closed) return;
    this.buffer += chunk;
    if (this.buffer.length > 16 * 1024 * 1024) return this.close();
    let pos: number;
    while ((pos = this.buffer.indexOf('\0')) !== -1) {
      const data = this.buffer.slice(0, pos);
      this.buffer = this.buffer.slice(pos + 1);
      try {
        const msg = JSON.parse(data);
        if (msg.method) {
          this.event(msg.method, msg.params);
          continue;
        }
        const req = this.pending.get(msg.id);
        if (!req) continue;
        this.pending.delete(msg.id);
        clearTimeout(req.timer);
        if (msg.error) {
          // 只透传窗口助手明确标记的受控拒绝原因；Chrome 的错误对象仍保持通用文案。
          const reason = msg.code === 'INVALID_ARGUMENT' && typeof msg.reason === 'string' &&
            msg.reason.length > 0 && msg.reason.length <= 200
            ? msg.reason : '浏览器操作失败';
          const error = new Error(reason) as Error & { code?: string };
          if (msg.code === 'INVALID_ARGUMENT') error.code = 'INVALID_ARGUMENT';
          req.reject(error);
        } else req.resolve(msg.result);
      } catch {
        this.close();
      }
    }
  }

  async call<T>(method: string, params = {}, sessionId?: string): Promise<T> {
    if (this.closed || this.pending.size >= 64) throw new Error('浏览器通道不可用');
    const id = ++this.serial;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new PipeTimeoutError('浏览器操作超时'));
      }, 8000);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      this.input.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }
}
