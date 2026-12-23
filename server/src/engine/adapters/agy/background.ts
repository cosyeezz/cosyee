// Agy 命令超过等待时间会转后台，但 ACP 不通知：只有转后台的命令才会写任务日志，
// 所以在有命令未完成时查看日志目录，出现新日志即为一条后台任务。
// Agy 没有单独停止一条任务的接口（取消整轮会全部停掉），因此只列出，不声明 background 能力。
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import type { EngineBackgroundTask } from '@cosyee/shared';
import type { Json } from '../codex/common/rpc.js';

interface Command { id: string; command?: string; description?: string; step?: number; task?: string }

const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;

export function taskDir(home: string, sessionId: string) {
  return path.join(home, 'brain', sessionId, '.system_generated', 'tasks');
}

export class AgyTasks {
  private commands = new Map<string, Command>();
  /** 钩子给的步骤号对应的工具编号；步骤号与任务日志的序号一致 */
  private steps = new Map<number, string>();
  private seen?: Set<string>;
  private tasks = new Map<string, EngineBackgroundTask>();
  private timer?: NodeJS.Timeout;
  private closed = false;
  private scanning?: Promise<void>;

  constructor(private dir: string, private sessionId: string,
    private report: (tasks: EngineBackgroundTask[]) => void, private pollMs = 500) {}

  /** 续接的会话目录里可能有以前的日志，先记下，不当作新任务。 */
  async open() {
    this.seen = new Set(await this.logs());
  }

  private async logs() {
    try { return (await readdir(this.dir)).filter(name => /^task-\d+\.log$/.test(name)); }
    catch { return []; }
  }

  /** PreToolUse 钩子：补上步骤号 */
  step(id: unknown, step: unknown) {
    if (typeof id !== 'string' || !id || typeof step !== 'number') return;
    this.steps.set(step, id);
    if (this.steps.size > 256) this.steps.delete(this.steps.keys().next().value!);
  }

  started(id: string, args: Json) {
    if (this.closed || this.commands.has(id)) return;
    this.commands.set(id, { id, command: text(args.CommandLine), description: text(args.toolSummary) });
    this.poll();
  }

  /** 命令真正结束（包括后台跑完）时才会收到完成帧 */
  async ended(id: string, state: 'done' | 'failed' | 'stopped') {
    const command = this.commands.get(id);
    if (!command) return;
    // 刚转后台就结束的，也要先登记出编号和日志位置。
    await this.scan();
    this.commands.delete(id);
    if (command.task) this.finish(command.task, state);
    if (this.commands.size) return;
    clearTimeout(this.timer);
    // 对不上命令的任务没有单独的结束信号，所有命令都结束时一并结束。
    for (const taskId of [...this.tasks.keys()]) this.finish(taskId, 'done');
  }

  /** 重启或关闭引擎进程会带走后台命令，动手前先问。刚转后台、还没轮询到的也算 */
  async running() {
    await this.scan();
    return this.tasks.size > 0;
  }

  /** 取消整轮会停掉该会话的全部后台命令 */
  stopAll() {
    this.commands.clear();
    clearTimeout(this.timer);
    for (const taskId of [...this.tasks.keys()]) this.finish(taskId, 'stopped');
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.commands.clear();
    if (this.tasks.size) this.report([]);
    this.tasks.clear();
  }

  private poll() {
    clearTimeout(this.timer);
    if (this.closed || !this.commands.size) return;
    this.timer = setTimeout(() => void this.scan().finally(() => this.poll()), this.pollMs);
    this.timer.unref();
  }

  private scan() {
    return this.scanning ??= this.read().finally(() => { this.scanning = undefined; });
  }

  private async read() {
    const names = await this.logs();
    if (this.closed || !this.seen) return;
    const fresh = names.filter(name => !this.seen!.has(name));
    if (!fresh.length || !this.commands.size) return;
    const found = fresh.map(name => ({ name, number: Number(name.slice(5, -4)) })).sort((a, b) => a.number - b.number);
    for (const { name, number } of found) {
      this.seen.add(name);
      const waiting = [...this.commands.values()].filter(c => !c.task);
      const known = this.commands.get(this.steps.get(number) ?? '');
      // 没有步骤号时，只有一条命令、一份日志才能确定是同一个，否则不猜。
      const command = known ?? (found.length === 1 && waiting.length === 1 && !this.steps.size ? waiting[0] : undefined);
      const taskId = this.sessionId + '/task-' + number;
      if (command) command.task = taskId;
      this.tasks.set(taskId, { taskId, kind: 'shell', state: 'running', startedAt: Date.now(),
        outputPath: path.join(this.dir, name), ...(command && { toolUseId: command.id,
          ...(command.command && { command: command.command }),
          ...(command.description && { description: command.description }) }) });
    }
    this.report([...this.tasks.values()]);
  }

  private finish(taskId: string, state: 'done' | 'failed' | 'stopped') {
    const task = this.tasks.get(taskId);
    if (!task) return;
    this.tasks.set(taskId, { ...task, state, endedAt: Date.now() });
    this.report([...this.tasks.values()]);
    // 结束状态只报一次，之后的列表只有仍在运行的。
    this.tasks.delete(taskId);
  }
}
