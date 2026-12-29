import fs from 'node:fs';
import path from 'node:path';
import { isMainEngineId, type EngineQueueItem } from '@cosyee/shared';
import type { Store } from '../engine/runtime/store.js';
import { DamagedRecord } from '../engine/shared/persisted.js';
import { isSafeId } from '../engine/shared/pathIds.js';
import type { HoldReason, IncomingMessage } from './types.js';

export interface LegacyImportOptions {
  allowed?: (id: string) => boolean;
  renameFile?: (from: string, to: string) => void;
}
export interface LegacyImportReport {
  importedFiles: number;
  importedMessages: number;
  skippedDuplicates: number;
  corruptFiles: string[];
  failedFiles: string[];
}

type Logger = Pick<Console, 'warn'>;
const nonempty = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

// 旧发送意图存的是本机普通发送的实参，数组里的 undefined 经 JSON 变成 null。
function parseSend(sessionId: string, messageId: string, data: unknown): IncomingMessage {
  const invalid = new DamagedRecord('旧发送意图数据不完整');
  if (!object(data) || !Array.isArray(data.args) || !nonempty(sessionId) || !nonempty(messageId)
      || !nonempty(data.cwd) || !isMainEngineId(data.engine) || !nonempty(data.accountId)
      || typeof data.isNew !== 'boolean') throw invalid;
  const [text, config, id, mode, origin, source, auto] = data.args;
  if (typeof text !== 'string' || id !== messageId || !object(config)
      || (mode != null && mode !== 'next' && mode !== 'later')
      || (source != null && source !== 'system' && source !== 'peer') || (auto != null && typeof auto !== 'boolean')
      || (origin != null && !['compact-request', 'compact-presend', 'compact-check', 'continue', 'idle-check'].includes(origin))) throw invalid;
  return { sessionId, messageId, text, config: config as unknown as IncomingMessage['config'], mode: mode ?? 'next',
    origin: origin ?? undefined, source: source ?? undefined, auto: auto || undefined,
    opening: { cwd: data.cwd, engine: data.engine, accountId: data.accountId, machine: 'local', isNew: data.isNew } };
}

export function migrateSends(store: Store, isolate: (id: string, error: unknown) => void, insert: (m: IncomingMessage) => void,
    allowed?: (id: string) => boolean) {
  const report = { migrated: 0, duplicates: 0, failed: 0 };
  for (const { session, id, raw } of store.rawSendIntents()) {
    if (allowed && !allowed(session)) continue;
    try {
      const key = store.transaction(() => {
        if (!store.hasSendIntent(session, id, raw)) return;
        const duplicate = store.seen(session, id) || store.receipts.stateOf(session, id) !== undefined;
        if (!duplicate) {
          insert(parseSend(session, id, JSON.parse(raw)));
          // 与普通投递共用原件读取边界，校验失败连同新建绑定一起回滚。
          if (!store.inputState(session, id).item) throw new DamagedRecord('旧发送原件缺失');
        }
        store.finishIntent(session, 'send', id);
        return duplicate ? 'duplicates' : 'migrated';
      });
      if (key) report[key]++;
    } catch (error) {
      isolate(session, error);
      report.failed++;
    }
  }
  return report;
}

function pickImportedTarget(filePath: string): string {
  const base = `${filePath}.imported`;
  if (!fs.existsSync(base)) return base;
  for (let i = 1; ; i++) {
    const candidate = `${base}.${i}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
}

export function importQueues(queuesDir: string, options: LegacyImportOptions | undefined, store: Store,
    logger: Logger, now: () => number, hold: (item: EngineQueueItem, reasons: HoldReason[]) => EngineQueueItem) {
  const report: LegacyImportReport = { importedFiles: 0, importedMessages: 0, skippedDuplicates: 0, corruptFiles: [], failedFiles: [] };
  if (!fs.existsSync(queuesDir)) return report;
  const rename = options?.renameFile ?? fs.renameSync;
  for (const name of fs.readdirSync(queuesDir).sort()) {
    if (!name.endsWith('.json')) continue;
    const sessionId = name.slice(0, -5);
    if (isSafeId(sessionId) && options?.allowed && !options.allowed(sessionId)) continue;
    const file = path.join(queuesDir, name);
    let raw: unknown[];
    try {
      if (!isSafeId(sessionId)) throw new Error('非法旧队列文件名');
      const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(rows)) throw new Error('旧队列格式非法');
      raw = rows;
    } catch (error) {
      logger.warn(`[mailbox] 旧队列文件损坏，原样保留: ${name}`, error);
      report.corruptFiles.push(name);
      continue;
    }
    const seen = new Set<string>();
    const items: EngineQueueItem[] = [];
    for (const r of raw) {
      if (!object(r) || typeof r.id !== 'string' || !r.id || typeof r.text !== 'string' || seen.has(r.id)) continue;
      seen.add(r.id);
      if (r.state === 'started') continue;
      items.push(hold({ messageId: r.id, content: [{ type: 'text', text: r.text }],
        mode: r.mode === 'later' ? 'queue' : 'steer',
        at: typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : now(),
        ...(r.source === 'system' || r.source === 'peer' ? { source: r.source } : {}),
        ...(r.auto === true ? { meta: { auto: true } } : {}),
      }, [r.state !== 'held' ? 'imported' : r.heldReason === 'compact' ? 'compact' : 'restart']));
    }
    try {
      const count = store.transaction(() => {
        let n = 0;
        for (const item of items) {
          if (store.seen(sessionId, item.messageId) || store.receipts.stateOf(sessionId, item.messageId) !== undefined) continue;
          store.enqueue(sessionId, item);
          n++;
        }
        return n;
      });
      report.importedMessages += count;
      report.skippedDuplicates += items.length - count;
      rename(file, pickImportedTarget(file));
      report.importedFiles++;
    } catch (error) {
      logger.warn(`[mailbox] 导入旧队列写库或改名失败，保留原文件: ${name}`, error);
      report.failedFiles.push(name);
    }
  }
  return report;
}
