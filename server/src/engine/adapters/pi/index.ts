import path from 'node:path';
import { adapter, homeSite, type AdapterOptions } from '../acp/adapter.js';
import { importPiFile } from '../acp/migrate.js';
import { fault } from '../../contract.js';
import { compactedIn } from '../compacted.js';
import { createPiDriver } from './driver.js';

export interface PiCompactionModel {
  provider: string;
  id: string;
  contextWindow: number | null;
}

export function createPiAdapter(o: AdapterOptions & {
  legacySessions?: string;
  takeReminders?(accountId: string, sessionId: string): Promise<string[]> | string[];
  returnReminders?(accountId: string, sessionId: string): Promise<void> | void;
  /** 启动进程前补全账号自定义接口的模型能力与缓存压缩设置。失败不影响普通启动 */
  prepare?(accountId: string, opts?: { refresh?: boolean }): Promise<{ ticket?: number } | void>;
  /** 强刷 RPC 返回后、读取能力与写入设置前复核账号目录未变成链接 */
  checkDir?(accountId: string): Promise<void> | void;
  /** 读到模型列表后按窗口写回 settings.json 自动压缩兜底设置 */
  noteModels?(accountId: string, payload: { ticket?: number; refresh?: boolean; models: readonly PiCompactionModel[] }): Promise<void> | void;
  /** 运行期认证成功或失败时回写账号服务 */
  noteAuth?(accountId: string, payload: { ok: true } | { ok: false; message: string }): Promise<void> | void;
}) {
  const pi = adapter('pi', 'Pi', ['compact', 'images', 'steer', 'rewind', 'fork', 'ask', 'plan', 'effort', 'login'],
    { ...o, quota: undefined }, (a, sandbox) => {
      const site = homeSite(a, sandbox, '.pi/agent');
      site.env = { PI_CODING_AGENT_DIR: site.home, PI_SKIP_VERSION_CHECK: '1', PI_TELEMETRY: '0',
        ...(a.provider && { COSYEE_PI_PROVIDER: a.provider }) };
      return site;
    }, async (ctx, cli) => createPiDriver(ctx, cli));
  const hostCall = pi.hostCall;
  pi.hostCall = async (op, payload, ctx) => {
    if (op === 'prepare') {
      const refresh = (payload as { refresh?: unknown } | null)?.refresh === true;
      return (await o.prepare?.(ctx.accountId, refresh ? { refresh: true } : undefined)) ?? null;
    }
    if (op === 'checkDir') {
      await o.checkDir?.(ctx.accountId);
      return null;
    }
    if (op === 'noteModels') {
      const p = payload as { ticket?: unknown; refresh?: unknown; models?: unknown } | null;
      if (p && Array.isArray(p.models)) {
        await o.noteModels?.(ctx.accountId, {
          ...(typeof p.ticket === 'number' ? { ticket: p.ticket } : {}),
          ...(p.refresh === true ? { refresh: true } : {}),
          models: p.models as PiCompactionModel[],
        });
      }
      return null;
    }
    if (op === 'noteAuth') {
      const p = payload as { ok?: unknown; message?: unknown } | null;
      if (p?.ok === true) await o.noteAuth?.(ctx.accountId, { ok: true });
      else if (p?.ok === false && typeof p.message === 'string') await o.noteAuth?.(ctx.accountId, { ok: false, message: p.message });
      return null;
    }
    if (op === 'takeReminders') {
      if (!ctx.sessionId) throw fault('UNSUPPORTED', '不支持该宿主操作');
      return o.takeReminders?.(ctx.accountId, ctx.sessionId) ?? [];
    }
    if (op === 'returnReminders') {
      if (!ctx.sessionId) throw fault('UNSUPPORTED', '不支持该宿主操作');
      await o.returnReminders?.(ctx.accountId, ctx.sessionId);
      return null;
    }
    if (!hostCall) throw fault('UNSUPPORTED', '不支持该宿主操作');
    return hostCall(op, payload, ctx);
  };
  pi.compactedAfter = async ({ native, accountId, since }) => {
    if (native.kind !== 'file' || path.basename(native.id) !== native.id) throw fault('SESSION_NOT_FOUND', '未找到 Pi 会话记录');
    const { home } = await pi.site(accountId, 'host');
    return compactedIn(path.join(home, 'sessions', native.id), since, '"compaction"', e => e.type === 'compaction');
  };
  const adopt = pi.adopt!;
  pi.adopt = async id => {
    const old = await adopt(id);
    if (old && old.native.kind === 'file' && o.legacySessions) {
      const site = await pi.site(old.accountId, 'host');
      return { ...old, native: await importPiFile(o.legacySessions, site.home, old.native.id) };
    }
    return old;
  };
  return pi;
}
