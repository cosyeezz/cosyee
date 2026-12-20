import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Json } from '../../transcript.js';
import type { EngineCore } from '../kit/core.js';

export class Acp {
  private seq = 0;
  private pending = new Map<number, (msg: Json) => void>();
  private readonly child;
  closed = false;
  private ended = false;

  constructor(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv,
    private update: (params: Json) => void, private request: (method: string, params: Json) => Promise<Json>,
    onClose: (reason: string) => void) {
    const child = this.child = spawn(bin, args, { cwd, env, windowsHide: true, stdio: 'pipe' });
    const close = (message: string) => {
      if (this.closed) return;
      this.closed = true;
      for (const settle of this.pending.values()) settle({ error: { message } });
      onClose(message);
    };
    child.stderr.resume();
    child.stdin.on('error', () => this.stop());
    child.once('exit', () => { this.ended = true; });
    let spawned = child.pid !== undefined;
    child.once('spawn', () => { spawned = true; });
    child.on('error', () => {
      if (!spawned && child.pid === undefined) return close('无法启动 agy ACP');
      // kill 失败也会发 error。请求立即失败，但目录占用必须等 close。
      for (const settle of this.pending.values()) settle({ error: { message: 'agy ACP 进程错误' } });
    });
    child.once('close', code => close('agy ACP 已退出 (' + code + ')'));
    createInterface({ input: child.stdout }).on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg?.method === 'session/update') this.update(msg.params);
      else if (msg?.method && msg.id != null) {
        const id = msg.id;
        void this.request(msg.method, msg.params).then(result => this.write({ id, result }),
          e => this.write({ id, error: { code: -32601, message: String(e) } }));
      } else this.pending.get(msg?.id)?.(msg);
    });
  }

  get pid() { return this.ended || this.closed ? undefined : this.child.pid; }

  write(msg: Json) {
    if (!this.closed) this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  }

  call(method: string, params: Json, timeout = 30000): Promise<Json> {
    if (this.closed) return Promise.reject(Error('agy ACP 已断开'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = timeout ? setTimeout(() => {
        this.pending.delete(id);
        reject(Error(method + ' 超时'));
      }, timeout) : undefined;
      this.pending.set(id, msg => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (msg.error) reject(Error(msg.error.message));
        else resolve(msg.result ?? {});
      });
      this.write({ id, method, params });
    });
  }

  stop(grace = 0) {
    if (this.closed || this.ended) return;
    if (!grace) { this.child.kill(); return; }
    this.child.stdin.end();
    const timer = setTimeout(() => this.stop(), grace);
    this.child.once('close', () => clearTimeout(timer));
  }
}

export async function elicit(core: EngineCore, params: Json) {
  const fields = Object.entries<Json>(params.requestedSchema?.properties ?? {});
  if (!fields.length) return { action: 'decline' };
  const questions = fields.map(([key, field]) => ({
    header: field.title ?? key, question: field.description || field.title || params.message || key,
    options: (field.oneOf ?? []).map((o: Json) => ({ label: o.title ?? String(o.const), description: o.description })),
  }));
  const reply = await core.openCard({ kind: 'question', toolUseId: params.toolCallId, input: { questions } });
  if (!('behavior' in reply) || reply.behavior !== 'allow') return { action: 'decline' };
  const answers = reply.updatedInput.answers as Json;
  const content: Json = Object.create(null);
  for (const [i, [key, field]] of fields.entries()) {
    const answer = answers[questions[i].question] ?? answers[key];
    const choice = field.oneOf?.find((o: Json) => o.title === answer || String(o.const) === answer);
    if (answer == null || (field.oneOf && !choice)) return { action: 'decline' };
    content[key] = choice ? choice.const : answer;
  }
  return { action: 'accept', content };
}
