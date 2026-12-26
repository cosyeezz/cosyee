import path from 'node:path';
import { onTestFinished, vi } from 'vitest';
import type { Manager } from '../../claude/manager.js';
import type { ApplicationContext, DualApplication } from '../host/application.js';
import type { MainMailboxHost } from '../host/localTypes.js';

/** 与生产一样只登记一次。同步工厂仍然懒开库；断电和关闸测试可自己决定放行时点。 */
export function registerTestMailbox(dual: DualApplication, stateDir: string,
    owner: Manager | ApplicationContext, manual = false) {
  const manager = 'init' in owner ? undefined : owner;
  const queue = (id: string) => {
    const items = dual.local.mailbox.queue(id);
    if ('init' in owner) owner.init.hooks.onQueue?.(items);
    else owner['emit'](id, { t: 'queue', sessionId: id, items, compression: owner['compression'].snapshot(id) });
    return items;
  };
  const host: MainMailboxHost = {
    matches(id, target) {
      if (target.machine !== 'local') return false;
      if ('init' in owner) return id === owner.init.sessionId && target.engine === owner.engine
        && target.accountId === owner.accountId && target.cwd === owner.init.cwd;
      const cwd = owner['cwdOf'].get(id) ?? owner['runners'].get(id)?.cwd ?? dual.record(id)?.cwd;
      if (!cwd || cwd !== target.cwd) return false;
      const binding = owner['knownBinding'](id, cwd);
      const account = binding.accountId ?? (binding.engine === 'claude' ? owner['accounts']?.boundAccount?.(id) : undefined);
      return target.engine === binding.engine && target.accountId === account;
    },
    create(id, target, config) {
      if (!host.matches(id, target)) throw new Error('会话账号或目录已变更');
      if ('init' in owner) return dual.create({ ...owner, init: { ...owner.init, isNew: target.isNew,
        config: config ?? owner.init.config } });
      return owner['createEngine'](id, target.cwd, target.isNew,
        config ?? owner['sessionStore'].configOf(id) ?? owner['defaultFallbackConfig'](id), false);
    },
    onQueueChange: vi.fn(queue),
    onQueueEmpty: vi.fn(queue),
    onDeliveryDeferred: vi.fn((id, key, error, cause) => {
      if (error) manager?.['emit'](id, { t: 'error', message: error });
      if ('init' in owner && error) owner.onSendFailed(key, cause ?? new Error(error));
    }),
    onDeliveryUnknown: vi.fn((id, key, error) => {
      manager?.['stopUndelivered'](id);
      if ('init' in owner) owner.onSendFailed(key, new Error(error ?? '投递结果不明'));
      queue(id);
    }),
  };
  dual.connectMailbox(host);
  const startup = (box: DualApplication['local']['mailbox']) => {
    // 已存在的中断轮和未决回执由恢复流程接管，不能先抢发普通消息。
    return box.startup(path.join(stateDir, 'queues'), () => new Map(box.pendingSessions().map(id => {
      const store = dual.local.store;
      // 独立压缩夹具由 loadSession 接管压缩轮，没有 Manager 恢复任务。
      const compactOwner = 'init' in owner && owner.init.sessionId === id && store.readCompaction(id);
      const recovering = box.hasBlockedDelivery(id) || (store.hasAnyInflight(id) && !compactOwner);
      return [id, recovering ? 'recovery' : 'ready'] as const;
    })));
  };
  let started: ReturnType<typeof startup> | undefined;
  const start = () => {
    const box = dual.local.mailbox; // 首次访问可能同步触发 whenReady。
    return started ??= startup(box);
  };
  if (!manual) {
    onTestFinished(async () => { await started; });
    dual.whenReady(() => {
      // 立即处理拒绝；测试结束时等待同一 Promise 并报告原错误。
      void start().catch(() => undefined);
    });
  }
  return { host, start };
}
