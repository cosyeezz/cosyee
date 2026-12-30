import { isMainEngineId, type EngineQueueItem, type SessionConfig } from '@cosyee/shared';
import { DamagedRecord, notices, object, optionalText, text } from '../shared/persisted.js';
import type { RecordData } from './store.js';

const strings = (v: unknown) => Array.isArray(v) && v.every(text);

export function intentData<T>(kind: string, row: Record<string, unknown>): T {
  const d = JSON.parse(String(row.data));
  let valid = true;
  switch (kind) {
    case 'handoff':
      valid = object(d) && text(d.cwd) && optionalText(d.writer) && notices(d.notifications)
        && (row.step !== 'sending' && row.step !== 'done' || text(d.msgId) && text(d.toId));
      break;
    case 'switch':
      valid = object(d) && text(d.from) && text(d.target) && optionalText(d.model) && optionalText(d.effort);
      break;
    case 'fork':
      valid = object(d) && text(d.from) && text(d.cwd) && text(d.nativeId) && optionalText(d.messageId);
      break;
    case 'rewind':
      // 已回退只剩清理标记；旧意图未记录起始队列。
      valid = object(d) && (row.step === 'done' || text(d.messageId) && Number.isInteger(d.dropTurns)
        && optionalText(d.anchor) && (d.discard === undefined || strings(d.discard)));
      break;
  }
  if (!valid) throw new DamagedRecord('操作意图损坏');
  return d;
}

function rawSession(raw: unknown) {
  const d: unknown = JSON.parse(String(raw));
  if (!object(d) || !text(d.cwd) || !object(d.account) || !text(d.account.type) || !text(d.account.machine)
      || typeof d.account.accountId !== 'string' || (d.requests !== undefined && (!Array.isArray(d.requests)
        || !d.requests.every(r => object(r) && text(r.requestId) && (r.kind === 'plan' || r.kind === 'question'))))) {
    throw new DamagedRecord('会话记录损坏');
  }
  return d;
}

export function hasRetiredRequest(raw: unknown): boolean {
  const { requests } = rawSession(raw);
  return Array.isArray(requests) && requests.some(r => r.kind === 'plan');
}

export function sessionData(raw: unknown): RecordData {
  const d = rawSession(raw);
  if (Array.isArray(d.requests) && d.requests.length) d.requests = d.requests.filter(r => r.kind === 'question');
  return d as unknown as RecordData;
}

export function compactionData(raw: unknown) {
  const d = JSON.parse(String(raw));
  if (!object(d) || !text(d.id) || !text(d.origin) || !['manual', 'request', 'threshold', 'native', 'quota'].includes(d.origin)
      || !text(d.stage) || !['waiting', 'check', 'compact', 'inject'].includes(d.stage) || !Number.isInteger(d.attempt)
      || typeof d.resume !== 'boolean' || typeof d.startedAt !== 'number' || !optionalText(d.focus) || !optionalText(d.userFocus)) {
    throw new DamagedRecord('压缩记录损坏');
  }
  return d;
}

export function turnData(raw: unknown) {
  const d = JSON.parse(String(raw));
  if (!d || !strings(d.messageIds) || (d.consumedSteerIds !== undefined && !strings(d.consumedSteerIds))) {
    throw new DamagedRecord('回合记录损坏');
  }
  return d;
}

export function content(value: unknown): value is EngineQueueItem['content'] {
  return Array.isArray(value) && value.every(part => part && (part.type === 'text' ? typeof part.text === 'string'
    : part.type === 'file' ? text(part.path) : part.type === 'image' && optionalText(part.path) && optionalText(part.data)));
}

type ConfigChecks = { [K in keyof SessionConfig]-?: {
  optional: {} extends Pick<SessionConfig, K> ? true : false;
  valid: (value: unknown) => boolean;
} };
const string = (value: unknown) => typeof value === 'string';
const configChecks = {
  model: { optional: false, valid: string },
  effort: { optional: false, valid: string },
  engine: { optional: true, valid: isMainEngineId },
  ultracode: { optional: true, valid: v => typeof v === 'boolean' },
  permissionMode: { optional: true, valid: v => v === 'auto' },
} satisfies ConfigChecks;
export type InputConfigField = keyof SessionConfig;
const configFields = Object.keys(configChecks) as InputConfigField[];
function validConfig(config: unknown) {
  if (!object(config)) return false;
  for (const field of configFields) {
    const check = configChecks[field], value = config[field];
    if (value === undefined ? !check.optional : !check.valid(value)) return false;
  }
  return true;
}

export function inputItem(raw: unknown, id: unknown): EngineQueueItem {
  const item: EngineQueueItem = JSON.parse(String(raw));
  const meta = item?.meta, config = meta?.config;
  // 旧受限原件按非法权限隔离，不得将其改为自动权限后重放。
  if (!item || !text(item.messageId) || item.messageId !== id || !content(item.content)
      || (item.mode !== 'queue' && item.mode !== 'steer' && item.mode !== 'now') || typeof item.at !== 'number'
      // 未知状态和暂扣原因仍要展示；是否放行由信箱按白名单判断。
      || !optionalText(item.state) || !optionalText(item.heldReason)
      || (meta !== undefined && !object(meta)) || (meta?.holdReasons !== undefined && !strings(meta.holdReasons))
      || (config !== undefined && !validConfig(config))) {
    throw new DamagedRecord('信箱原件损坏');
  }
  return item;
}
