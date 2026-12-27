import path from 'node:path';
import { ENGINE_LABELS, REQUIRED_CAPS } from '@cosyee/shared';
import { ADAPTER_DECLARATIONS } from '../declarations.js';
import { fault, type EngineAdapter, type GuestInstall, type NativeSessionRef } from '../../contract.js';
import { AccountSites, type AccountOptions } from './accounts.js';
import { createDriver } from './driver.js';
import type { ClaudeIdleOptions } from './session.js';
import { ClaudeHistory, type ClaudeMessageMeta, type LegacySession } from './history.js';

export interface ClaudeOptions extends AccountOptions {
  idle?: ClaudeIdleOptions;
  guest?: GuestInstall;
  /** 已安装的宿主 CLI 版本，由组件管理服务提供。 */
  version(): Promise<string>;
  legacy?(id: string): LegacySession | undefined;
  messageMeta?: ClaudeMessageMeta;
  /** 仅在压缩钩子调用。自动压缩前有清单才暂缓一次，压缩后补回委派、计划和纪要。 */
  compactContext?(q: { sessionId: string; accountId: string; phase: 'before' | 'after'; planMode: boolean }): Promise<string | null>;
  /** 每次执行工具前询问，返回拒绝理由 */
  toolGate?(sessionId: string): string | null;
  /** 每次执行 Bash 前询问，返回改写后的完整参数；null 表示照原样执行 */
  rewriteCommand?(sessionId: string, input: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  /** 主代理每批工具执行完后询问，返回要附带的提醒 */
  toolBatch?(sessionId: string, calls: { name: string; input: unknown }[]): string | null;
  toHost?(guest: string): string | null;
  watchAccounts?(cb: () => void): () => void;
}

const capabilities = [...REQUIRED_CAPS, ...ADAPTER_DECLARATIONS.claude.optional].map(id => ({ id, version: 1 }));

export function createClaudeAdapter(o: ClaudeOptions): EngineAdapter & Pick<AccountSites, 'loginProfile'> {
  const sites = new AccountSites(o);
  const history = new ClaudeHistory(sites, id => {
    const old = o.legacy?.(id);
    // 保留旧记录里的绑定，即使账号已被删除也不在这里改选默认账号。
    return { ...old, accountId: old?.accountId ?? o.accounts.sessionAccountState(id).id };
  }, cwd => {
    const host = o.toHost?.(cwd);
    if (host) return host;
    if ((o.platform ?? process.platform) === 'win32' && cwd.startsWith('/mnt/')) {
      const match = /^\/mnt\/([a-z])\/(.+)$/i.exec(cwd);
      if (!match) throw fault('INVALID_ARGUMENT', '无法映射 Claude 历史的项目路径');
      return path.win32.join(match[1].toUpperCase() + ':\\', match[2]);
    }
    return cwd;
  }, o.messageMeta);

  return {
    type: 'claude', label: ENGINE_LABELS.claude, icon: 'claude', capabilities, history: ADAPTER_DECLARATIONS.claude.history, skillLoopback: true,
    accounts: () => sites.list(),
    defaultAccount: ({ preferDelegate }) => sites.defaultAccount(preferDelegate),
    watchAccounts: o.watchAccounts,
    site: (id, where) => sites.site(id, where),
    projectMounts: async (id, p) => sites.projectMounts(id, p),
    login: (id, o) => sites.login(id, o),
    loginProfile: id => sites.loginProfile(id),
    async guestInstall() {
      if (o.guest) return o.guest;
      const version = await o.version();
      if (!/^\d+\.\d+\.\d+$/.test(version)) throw fault('ENGINE_UNAVAILABLE', '无法确定宿主机的 Claude CLI 版本');
      return { kind: 'npm', package: '@anthropic-ai/claude-code', version, bin: 'claude' };
    },
    createDriver: ctx => createDriver(ctx, o.idle),
    nativeHistory: history,
    compactedAfter: ({ native, cwd, since }) => history.compactedAfter(native, cwd, since),
    migrate: m => history.migrate(m),
    adopt: id => history.adopt(id),
    async hostCall(op, payload, ctx) {
      if (!ctx.sessionId || o.accounts.dirFor(ctx.accountId) === undefined) throw fault('INVALID_ARGUMENT', '无效的 Claude 会话');
      if (op === 'compactContext') {
        const data = payload as { phase: string; planMode: boolean };
        if (data?.phase !== 'before' && data?.phase !== 'after') throw fault('INVALID_ARGUMENT', '无效的压缩阶段');
        return o.compactContext?.({ sessionId: ctx.sessionId, accountId: ctx.accountId,
          phase: data.phase, planMode: data.planMode === true }) ?? null;
      }
      if (op === 'toolGate') return o.toolGate?.(ctx.sessionId) ?? null;
      if (op === 'toolBatch') return o.toolBatch?.(ctx.sessionId, payload as { name: string; input: unknown }[]) ?? null;
      if (op === 'rewriteCommand') return await o.rewriteCommand?.(ctx.sessionId, payload as Record<string, unknown>) ?? null;
      if (op !== 'fork') throw fault('UNSUPPORTED', '未知的 Claude 宿主操作');
      const data = payload as { native: NativeSessionRef; cwd: string; anchor?: string };
      if (typeof data?.cwd !== 'string') throw fault('INVALID_ARGUMENT', '无效的 Claude 分叉请求');
      return history.fork(data.native, data.cwd, data.anchor);
    },
  };
}
