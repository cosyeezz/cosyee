import { createHash } from 'node:crypto';
import { HubError, type Actor, type Change, type Command, type HubTask, type Operation, type TaskStore } from './contract';

interface HubApiDeps {
  store: TaskStore;
  transition: (task: HubTask, actor: Actor, command: Command, now: number) => Change;
  workspaceAllowed: (id: string) => boolean;
  readSnapshot: () => unknown;
  mergeAvailable?: boolean;
  now: () => number;
  /** 只在首次提交完成后通知；重放不重复触发外部工作。 */
  notify: (saved: HubTask) => void;
  /** 同步登记问答/澄清；端口负责同库操作号去重、冲突检查和通知。 */
  routeAuto?: (op: Operation, text: string) => void;
  routeAction?: (key: string, target?: import('./intentRouter.js').IntentTarget) => void;
}

type Card = Extract<Command, { key: string }>;
const errors = {
  400: '管家请求格式有误', 403: '不允许此操作', 409: '任务或操作已变化，请刷新核对', 503: '暂时无法核实，请用原操作号重试',
};
function reject(status: HubError['status']): never {
  throw new HubError(status, errors[status]);
}

function fields(value: unknown, ...allowed: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) reject(400);
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) reject(400);
  if (Object.keys(value).some(k => !allowed.includes(k))) reject(400);
  return value as Record<string, unknown>;
}
function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) reject(400);
  return value;
}
function taskNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) reject(400);
  return value;
}
function card(value: unknown): Card {
  const a = fields(value, 'type', 'key', 'op', 'text', 'optionId', 'id', 'patch', 'itemId');
  const { type, op } = a;
  if (type === 'match' || type === 'workspace' || op === 'merge-push') reject(403);
  const key = text(a.key);
  if (type === 'decide') {
    fields(a, 'type', 'key', 'optionId');
    return { type, key, optionId: text(a.optionId) };
  }
  fields(a, 'type', 'key', 'op', 'text');
  if (type === 'intent' && op === 'correct') return { type, key, correction: text(a.text) };
  if (type === 'deliver' && op === 'revise') return { type, key, op, text: text(a.text) };
  if (a.text !== undefined) reject(400);
  if (type === 'intent' && op === 'confirm') return { type, key };
  if (type === 'deliver' && (op === 'merge' || op === 'abandon')) return { type, key, op };
  reject(400);
}

// 对象字段顺序不影响重试；数组顺序、原文和显式目标都是操作语义的一部分。
function operation(actor: Actor, clientId: string, request: unknown, at: number): Operation {
  const id = JSON.stringify(actor.role === 'user' ? ['user', text(clientId)] : ['session', actor.sessionId, text(clientId)]);
  const json = JSON.stringify(request, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  return { id, actor, at, fingerprint: createHash('sha256').update(json).digest('hex') };
}

export class HubApi {
  constructor(private readonly deps: HubApiDeps) {}

  handle(method: string, path: string, body: unknown): { status: number; body: unknown } {
    try {
      if (method === 'POST' && path === '/api/hub/send') this.send(body);
      else if (method === 'POST' && path === '/api/hub/action') this.action(body);
      else if (method !== 'GET' || path !== '/api/hub') reject(400);
      const snapshot = this.deps.readSnapshot() as Record<string, unknown>;
      const { revision, items, flow, workspaces } = snapshot;
      if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 ||
          !Array.isArray(items) || !Array.isArray(flow) || !Array.isArray(workspaces)) reject(503);
      return { status: 200, body: { revision, items, flow, workspaces } };
    } catch (error) {
      const status = error instanceof HubError ? error.status : 503;
      return { status, body: { error: errors[status] } };
    }
  }

  // 仅宿主调用。会话来自已认证的执行上下文，不从命令或 HTTP 解析。
  submit(sessionId: string, clientId: string, taskId: number, revision: number, command: Command, handledLetterId?: string): HubTask {
    const task = this.deps.store.bySession(text(sessionId));
    // 宿主重放会直接取回历史任务，必须在读回执前按当前授权核验。
    if (!task || task.id !== taskNumber(taskId) || !this.deps.workspaceAllowed(task.workspaceId)) reject(403);
    const analyst = task.owners.analyst === sessionId;
    if (analyst === (task.owners.architect === sessionId)) reject(403);
    const actor: Actor = { role: analyst ? 'analyst' : 'architect', sessionId };
    if (!Number.isSafeInteger(revision) || revision < 0) reject(400);
    if (!command || typeof command !== 'object') reject(400);
    if (['actor', 'role', 'sessionId', 'revision', 'workspaceId', 'path', 'taskId', 'handledLetterId'].some(k => k in command)) reject(400);
    if (!['baseline', 'ask', 'propose', 'review', 'expand', 'submit', 'accept'].includes(command.type)) reject(403);
    // 只关联宿主明确指出的来信，不从任务最近的受理回执推断已处理。
    const link = handledLetterId === undefined ? {} : { handledLetterId: text(handledLetterId) };
    const op = { ...operation(actor, clientId, { taskId, revision, command, ...link }, this.deps.now()), ...link };
    return this.once(op, () => {
      if (task.revision !== revision) reject(409);
      return this.apply(op, task, command);
    });
  }

  /** 内部分流确认不递归读取快照；将复核版本一直传到存储 CAS 使用的同一个任务对象。 */
  sendReviewed(body: unknown, revision: number | undefined) {
    this.send(body, revision);
  }

  private send(body: unknown, revision?: number) {
    const b = fields(body, 'clientId', 'text', 'target');
    const original = text(b.text);
    const target = fields(b.target, 'kind', 'workspaceId', 'itemId');
    const op = operation({ role: 'user' }, text(b.clientId), { original, target }, this.deps.now());
    switch (target.kind) {
      case 'auto':
        fields(target, 'kind');
        if (!this.deps.routeAuto) reject(503);
        return this.deps.routeAuto(op, original);
      case 'new': {
        fields(target, 'kind', 'workspaceId');
        const workspace = text(target.workspaceId);
        if (/[\\/:\0]/.test(workspace) || workspace === '.' || workspace === '..') reject(400);
        return this.once(op, () => {
          if (!this.deps.workspaceAllowed(workspace)) reject(403);
          return this.deps.store.create(op, workspace, original);
        });
      }
      case 'task': {
        fields(target, 'kind', 'itemId');
        const id = taskNumber(target.itemId);
        return this.once(op, () => {
          const task = this.deps.store.get(id) ?? reject(409);
          if (revision !== undefined && task.revision !== revision) reject(409);
          return this.apply(op, task, { type: 'supplement', text: original });
        });
      }
      default: reject(400);
    }
  }

  private action(body: unknown) {
    const b = fields(body, 'clientId', 'action');
    if (this.deps.routeAction && (b.action as { type?: unknown } | null)?.type === 'route') {
      text(b.clientId);
      const a = fields(b.action, 'type', 'key', 'op', 'target');
      if (a.op === 'confirm' && !('target' in a)) return this.deps.routeAction(text(a.key));
      if (a.op !== 'pick') reject(400);
      const target = fields(a.target, 'kind', 'workspaceId', 'itemId');
      if (target.kind === 'task' && !('workspaceId' in target)) return this.deps.routeAction(text(a.key), { kind: 'task', itemId: taskNumber(target.itemId) });
      if (target.kind === 'new' && !('itemId' in target)) return this.deps.routeAction(text(a.key), { kind: 'new', workspaceId: text(target.workspaceId) });
      reject(400);
    }
    const command = card(b.action);
    // key 就是不可复用的目标；重放不能依赖已经收起的卡或最新 revision。
    const op = operation({ role: 'user' }, text(b.clientId), command, this.deps.now());
    return this.once(op, () => {
      // 形如「任务号:卡种:版本」的 key 可直接定位；前缀只用于查找，不能代替全值核验。
      const prefix = /^([1-9]\d*):(?:intent|decision|delivery):\d+$/.exec(command.key);
      const candidates = prefix
        ? [this.deps.store.get(taskNumber(Number(prefix[1]))) ?? reject(409)]
        : this.deps.store.snapshot().tasks;
      const matches = candidates.filter(task => {
        if (command.type === 'intent') return task.intentKey === command.key;
        if (command.type === 'deliver') return task.deliveryKey === command.key;
        const decisions = task.decisions.filter(d => d.key === command.key);
        if (decisions.length > 1) reject(409);
        return decisions.length === 1;
      });
      if (matches.length !== 1) reject(409);
      return this.apply(op, matches[0], command);
    });
  }

  private apply(op: Operation, task: HubTask, command: Command): HubTask {
    // HTTP 重放不返回历史任务，只由 handle 重新读取当前授权快照。
    if (op.actor.role === 'user' && !this.deps.workspaceAllowed(task.workspaceId)) reject(403);
    if (command.type === 'deliver' && command.op === 'merge' && this.deps.mergeAvailable === false) reject(503);
    const expected = task.revision;
    const change = this.deps.transition(task, op.actor, command, op.at);
    return this.deps.store.commit(op, expected, command, change);
  }

  private once(op: Operation, write: () => HubTask): HubTask {
    const replay = this.deps.store.replay(op.id, op.fingerprint);
    if (replay) return replay;
    const result = write();
    try {
      Promise.resolve(this.deps.notify(result)).catch(() => {});
    } catch { /* 已受理；通知失败由宿主恢复，不重做写入。 */ }
    return result;
  }
}
