import { existsSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { LedgerBackend, LedgerSummaryRange, PriceTable } from '@cosyee/shared';
import { createLedger, type LedgerService, type LedgerWindowFilter } from './ledger/service.js';
import type { LedgerSink } from './ledger/sink.js';
import { writeJsonAtomicSync } from './state.js';
import type { ImportResult } from './usageService/migration.js';
import type { OfficialUsageHost } from './usageService/host.js';

type Report = Awaited<ReturnType<OfficialUsageHost['reconcile']>>;
interface Adoption {
  running: boolean;
  imported?: ImportResult;
  report?: Report;
  error?: string;
}

export interface UsageBooksOptions {
  /** 数据目录：旧账本文件和新账本目录都在这里 */
  dir: string;
  /** 新账本开关 */
  enabled: boolean;
  prices: () => PriceTable;
  accountInfo: (backend: LedgerBackend, account: string) => { name: string | null } | null;
}

/**
 * 新旧用量账本的唯一入口，决定写哪本、读哪本。
 * - 只有旧账本：开关关闭。
 * - 对账期：开关打开、旧账还没迁完。两本都写，读旧账本。
 * - 正式：没有旧账，或 adopt 核对通过。只写、只读新账本，旧文件原样保留。
 * 正式后新账本打不开时，用量先记进旧文件，读取报错；下次正常启动会补进新账本。
 */
export async function openUsageBooks(o: UsageBooksOptions) {
  const file = path.join(o.dir, 'usage-ledger.sqlite'), root = path.join(o.dir, 'usage-v2');
  const marker = path.join(root, 'official.json');
  let host: OfficialUsageHost | undefined;
  let old: LedgerService | undefined;
  /** 切换核对期间暂不写旧账本的用量；核对没通过再补写 */
  let held: ((sink: LedgerSink) => void)[] | undefined;
  let adoption: Adoption = { running: false };
  let adopting: Promise<void> | undefined;
  let closed: Promise<void> | undefined;
  const adopted = existsSync(marker);
  let official = false;

  if (o.enabled) {
    try {
      const { openOfficialUsageHost } = await import('./usageService/host.js');
      host = await openOfficialUsageHost({ dir: root, price: o.prices, accountInfo: o.accountInfo });
      official = adopted || !existsSync(file);
      if (official && !adopted) mark();
    } catch (error) {
      await host?.stop();
      host = undefined;
      official = false;
      console.warn('[usage-v2] 初始化失败，用量先记入旧账本', error);
    }
  }
  /** 该读新账本但它打不开：报错，不能拿停写后的旧账冒充 */
  const broken = o.enabled && !host && adopted;
  if (!official) {
    try {
      const created = createLedger({ path: file, prices: o.prices, accountInfo: o.accountInfo });
      if (created.enabled()) old = created;
    } catch (error) { console.warn('[ledger] 初始化失败，已停用账本（不影响服务启动）:', error); }
  } else if (adopted && existsSync(file)) {
    // 新账本打不开或退回旧版期间记进旧文件的，这里补上；旧文件没变化时直接跳过。
    void host!.importLegacy(file).catch(error => { if (!closed) console.warn('[usage-v2] 补录旧账本失败', error); });
  }

  function mark() { writeJsonAtomicSync(marker, { at: Date.now() }, 'official'); }

  function send(write: (sink: LedgerSink) => void) {
    if (host) write(host.sink);
    if (official) return;
    if (held) held.push(write);
    else if (old) write(old.sink);
  }

  function book() {
    if (official) return host!.reader;
    if (broken || !old) throw new Error('用量账本不可用');
    return old;
  }

  async function adopt() {
    const target = host!, ledger = old!;
    try {
      // 先导完大头，停写旧账本的时间才短。
      await target.importLegacy(file);
      held = [];
      ledger.flush?.();
      adoption.imported = await target.importLegacy(file);
      // 提交确认先于逐笔投影。只重查，不重复导入；真实缺笔仍要退出并恢复旧账写入。
      let left = 0;
      for (const delay of [0, 100, 400, 1000, 2000]) {
        if (delay) await sleep(delay);
        if (closed) throw new Error('服务正在关闭，未切换');
        const report = adoption.report = await target.reconcile(file);
        left = report.missing + report.snapshots.missing;
        if (!left) break;
      }
      if (left) throw new Error(`有 ${left} 笔旧账没有进入新账本，未切换`);
      if (closed) throw new Error('服务正在关闭，未切换');
      mark();
      official = true;
      held = undefined;
      old = undefined;
      ledger.close();
    } catch (error) {
      adoption.error = error instanceof Error ? error.message : String(error);
      const rest = held ?? [];
      held = undefined;
      if (!official) for (const write of rest) write(ledger.sink);
    } finally { adoption.running = false; }
  }

  return {
    sink: {
      record: r => send(s => s.record(r)),
      snapshot: s => send(sink => sink.snapshot(s)),
    } satisfies LedgerSink,
    /** 两本都没有时不提供读取，接口照旧回“未启用” */
    reader: old || official || broken ? {
      list: async (filter: LedgerWindowFilter) => book().list(filter),
      detail: async (id: string) => book().detail(id),
      summary: async (range: LedgerSummaryRange) => book().summary(range),
      sessionRequests: async (id: string) => book().sessionRequests(id),
    } : undefined,
    official: () => official,
    /** 引擎事件的记账消费者；新账本没打开时没有 */
    engine: host?.engine,
    /** 界面接口：undefined 是没开启，null 是开启了但初始化失败 */
    api: !o.enabled ? undefined : host ? {
      status: () => ({ ...host!.status(), official, adoption }),
      request: host.request,
      /** 迁入旧账并核对，通过后改以新账本为准。立即返回，结果看 status。 */
      adopt() {
        if (official || adopting || closed || !old) return false;
        adoption = { running: true };
        adopting = adopt().finally(() => { adopting = undefined; });
        return true;
      },
    } : null,
    /** 先停全部用量来源再调用。没送完的留在待投递表，下次启动接着送。 */
    stop: () => closed ??= (async () => {
      await Promise.resolve();
      await host?.stop();
      await adopting;
      old?.close();
    })(),
  };
}

export type UsageBooks = Awaited<ReturnType<typeof openUsageBooks>>;
