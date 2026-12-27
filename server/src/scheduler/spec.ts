import { delegateEfforts } from '../workspaces.js';
import { EFFORTS, isDelegateBackendId, scheduledViaSession, type ScheduleJudge, type ScheduleTaskPayload, type ScheduleTaskSpec } from '@cosyee/shared';
import { isSafeId } from '../engine/shared/pathIds.js';
import { nextCronTime } from './cron.js';

export class ScheduleError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export function badSpec(message: string): never {
  throw new ScheduleError(400, 'bad_spec', message);
}

export function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) badSpec(field + ' 必须是对象');
  return value as Record<string, unknown>;
}

export function requiredText(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) badSpec(field + ' 不能为空');
  return value;
}

function optionalText(value: unknown, field: string): string | undefined {
  if (value === undefined || value === '') return undefined;
  return requiredText(value, field);
}

function optionalId(value: unknown, field: string): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (!isSafeId(value)) badSpec(field + ' 格式不合法');
  return value;
}

function integer(value: unknown, field: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    badSpec(field + ' 必须是 ' + min + ' 到 ' + max + ' 的整数');
  }
  return value;
}

function optionalInteger(value: unknown, field: string, min: number, max?: number): number | undefined {
  return value === undefined ? undefined : integer(value, field, min, max);
}

function optionalBool(value: unknown, field: string): boolean | undefined {
  if (value !== undefined && typeof value !== 'boolean') badSpec(field + ' 必须是布尔值');
  return value;
}

function oneOf<const T extends string>(value: unknown, values: readonly T[], field: string): T {
  if (typeof value !== 'string' || !values.includes(value as T)) badSpec(field + ' 必须是 ' + values.join('、') + ' 之一');
  return value as T;
}

function list<T>(value: unknown, field: string, parse: (item: unknown) => T): T[] {
  if (!Array.isArray(value)) badSpec(field + ' 必须是数组');
  return value.map(parse);
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const MAX_TIMEOUT_MS = 0x7fffffff - 300_000;
export const DEFAULT_TIMEOUT_MS = 30 * 60_000;

/** 旧任务可能带有当时合法、现在后端不支持的强度；从来不合法的值留给 parsePayload 拒绝。 */
export function normalizeStoredPayload(p: Record<string, unknown>): void {
  if (p.kind === 'agent' && EFFORTS.some(e => e.id === p.effort) && isDelegateBackendId(p.backend) && !delegateEfforts(p.backend, 'task').length) delete p.effort;
}

export function parsePayload(raw: unknown): ScheduleTaskPayload {
  const p = object(raw, 'payload');
  const kind = oneOf(p.kind, ['script', 'remind', 'agent'], 'payload.kind');
  if (kind === 'remind') {
    const sessionId = optionalId(p.sessionId, '提醒会话 ID');
    if (!sessionId) badSpec('提醒会话 ID 不能为空');
    return { kind, sessionId, text: requiredText(p.text, '提醒内容') };
  }
  if (kind === 'script') {
    let env: Record<string, string> | undefined;
    if (p.env !== undefined) {
      env = Object.fromEntries(Object.entries(object(p.env, 'env')).map(([key, value]) => {
        if (!ENV_NAME.test(key) || typeof value !== 'string' || value.includes('\0')) badSpec('环境变量名称或值不合法');
        return [key, value];
      }));
    }
    const vaultRefs = p.vaultRefs === undefined ? undefined : list(p.vaultRefs, 'vaultRefs', (item) => {
      const ref = object(item, 'vaultRefs 元素');
      const itemId = optionalId(ref.itemId, 'Vault 条目 ID');
      const key = requiredText(ref.key, 'Vault 字段名');
      const env = requiredText(ref.env, 'Vault 环境变量名');
      if (!itemId || !ENV_NAME.test(env)) badSpec('Vault 条目 ID 或环境变量名不合法');
      return { itemId, key, env };
    });
    return {
      kind, shell: oneOf(p.shell, ['pwsh', 'bash'], '脚本解释器'),
      command: requiredText(p.command, '脚本命令'), cwd: optionalText(p.cwd, '工作目录'), env, vaultRefs,
    };
  }
  const backend = p.backend;
  if (!isDelegateBackendId(backend)) badSpec('智能体后端不合法');
  const efforts = delegateEfforts(backend, 'task');
  if (!efforts.length && p.effort !== undefined && p.effort !== '') badSpec('该后端不支持思考强度');
  const effort = p.effort === undefined || p.effort === '' ? undefined : oneOf(p.effort, efforts, '思考强度');
  // Claude 执行器没有只读模式；放行会让任务以 auto 权限写文件。
  if (scheduledViaSession(backend) && p.readOnly === true) badSpec('Claude 后端不支持只读运行');
  return {
    kind, prompt: requiredText(p.prompt, '提示词'), cwd: requiredText(p.cwd, '工作目录'),
    backend, account: optionalId(p.account, '账号 ID'), model: optionalText(p.model, '模型'), effort,
    session: oneOf(p.session, ['new', 'reuse'], '会话策略'), sessionId: optionalId(p.sessionId, '复用会话 ID'),
    readOnly: optionalBool(p.readOnly, '只读开关'), maxRunsPerDay: optionalInteger(p.maxRunsPerDay, '每日运行上限', 1),
  };
}

export function parseJudge(raw: unknown): ScheduleJudge {
  const j = object(raw ?? { type: 'exit' }, 'judge');
  const type = oneOf(j.type, ['exit', 'match', 'report', 'change'], '判定方式');
  if (type !== 'match') return { type };
  const pattern = requiredText(j.pattern, '正则表达式');
  const flags = optionalText(j.flags, '正则标志');
  try {
    new RegExp(pattern, flags);
  } catch {
    badSpec('输出正则表达式或标志不合法');
  }
  return { type, pattern, flags };
}

export function parseSpec(raw: unknown, originSessionId?: string): ScheduleTaskSpec {
  const spec = object(raw, 'spec');
  const t = object(spec.trigger, 'trigger');
  const type = oneOf(t.type, ['cron', 'interval', 'once'], '触发类型');
  let trigger: ScheduleTaskSpec['trigger'];
  if (type === 'cron') {
    const expr = requiredText(t.expr, 'cron 表达式');
    try {
      nextCronTime(expr, Date.now());
    } catch {
      throw new ScheduleError(400, 'bad_cron', 'cron 表达式无法解析或没有下一次触发时间');
    }
    trigger = { type, expr };
  } else if (type === 'interval') {
    trigger = { type, everyMs: integer(t.everyMs, '执行周期（毫秒）', 10_000, 8.64e15 - Date.now()),
      jitterMs: optionalInteger(t.jitterMs, '抖动（毫秒）', 0, MAX_TIMEOUT_MS) };
  } else {
    trigger = { type, at: integer(t.at, '触发时间戳', 1, 8.64e15) };
  }
  let window: ScheduleTaskSpec['window'];
  if (spec.window !== undefined) {
    const rawWindow = object(spec.window, 'window');
    const start = requiredText(rawWindow.start, '窗口开始时间');
    const end = requiredText(rawWindow.end, '窗口结束时间');
    const time = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
    if (!time.test(start) || !time.test(end)) badSpec('窗口时间必须使用 HH:MM 格式');
    const days = rawWindow.days === undefined ? undefined : list(rawWindow.days, '窗口星期', (day) => integer(day, '星期', 0, 6));
    if (days?.length === 0) badSpec('窗口星期至少选择一天');
    window = { start, end, days };
  }
  const stop = object(spec.stop ?? {}, 'stop');
  const notify = object(spec.notify ?? { on: [], channels: [] }, 'notify');
  const machine = optionalText(spec.machine, '机器名')?.trim();
  if (machine && !/^[A-Za-z0-9_.-]{1,253}$/.test(machine)) badSpec('机器名格式不合法');
  return {
    name: requiredText(spec.name, '任务名称').trim(),
    enabled: optionalBool(spec.enabled, '启用状态') ?? true,
    trigger, window, machine,
    stop: {
      onSuccess: optionalBool(stop.onSuccess, '成功后停止'),
      maxRuns: optionalInteger(stop.maxRuns, '运行次数上限', 1),
      until: optionalInteger(stop.until, '截止时间戳', 1, 8.64e15),
      maxConsecutiveFailures: optionalInteger(stop.maxConsecutiveFailures, '连续失败上限', 1),
    },
    missed: oneOf(spec.missed ?? (type === 'interval' ? 'skip' : 'once'), ['skip', 'once'], '错过触发策略'),
    timeoutMs: optionalInteger(spec.timeoutMs, '超时（毫秒）', 1, MAX_TIMEOUT_MS),
    backoff: optionalBool(spec.backoff, '失败退避'),
    judge: parseJudge(spec.judge),
    notify: {
      on: [...new Set(list(notify.on, '通知事件', (value) => oneOf(value, ['success', 'attention', 'failure', 'stopped'], '通知事件')))],
      channels: [...new Set(list(notify.channels, '通知渠道', (value) => oneOf(value, ['app', 'system', 'session'], '通知渠道')))],
      sessionId: optionalId(notify.sessionId, '通知会话 ID'),
    },
    payload: parsePayload(spec.payload),
    originSessionId: optionalId(spec.originSessionId, '来源会话 ID') ?? optionalId(originSessionId, '来源会话 ID'),
  };
}
