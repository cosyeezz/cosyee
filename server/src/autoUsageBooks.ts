import { statSync } from 'node:fs';
import path from 'node:path';
import type { LedgerBackend, PriceTable } from '@cosyee/shared';
import type { OfficialUsageHost } from './usageService/host.js';
import type { ImportResult } from './usageService/migration.js';

export interface UsageBooksOptions {
  /** 数据目录：旧账本文件和新账本目录都在这里 */
  dir: string;
  prices: () => PriceTable;
  accountInfo: (backend: LedgerBackend, account: string) => { name: string | null } | null;
}

/** 读失败要报出来，回空会被当成没有用量。 */
const unavailable = async (): Promise<never> => { throw new Error('用量账本不可用'); };
const broken: OfficialUsageHost['reader'] = { list: unavailable, detail: unavailable, summary: unavailable, sessionRequests: unavailable };

/** 实时用量只写新账本。旧文件只读，后台迁入不阻塞监听，失败不切回旧账。 */
export async function openAutoUsageBooks(o: UsageBooksOptions) {
  const file = path.join(o.dir, 'usage-ledger.sqlite');
  let host: OfficialUsageHost;
  try {
    const { openOfficialUsageHost } = await import('./usageService/host.js');
    host = await openOfficialUsageHost({ dir: path.join(o.dir, 'usage-v2'), price: o.prices, accountInfo: o.accountInfo, verifyImport: true });
  } catch (error) {
    console.warn('[usage-v2] 初始化失败，用量不可用，不回写旧账本', error);
    return { api: null, sink: null, reader: broken, engine: undefined, official: () => false, stop: async () => {} };
  }

  const abort = new AbortController();
  let closed: Promise<void> | undefined;
  let adoption: { running: boolean; imported?: ImportResult; error?: string } = { running: false };
  async function migrate() {
    adoption = { running: true };
    try {
      if (!statSync(file, { throwIfNoEntry: false })) return;
      adoption.imported = await host.importLegacy(file, abort.signal);
      if (adoption.imported.failed) throw new Error('旧账存在未入账请求');
    } catch {
      if (!abort.signal.aborted) {
        adoption.error = '旧账迁入未完成，可重试或重启后自动补录';
        console.warn('[usage-v2]', adoption.error);
      }
    } finally { adoption.running = false; }
  }
  let importing = migrate();
  return {
    sink: host.sink, reader: host.reader, engine: host.engine, official: () => true,
    api: {
      status: () => ({ ...host.status(), adoption }),
      request: host.request,
      /** 迁入失败后由用户重试；正在迁入或已迁完返回 false。 */
      retry() {
        if (closed || adoption.running || !adoption.error) return false;
        importing = migrate();
        return true;
      },
    },
    stop: () => closed ??= (async () => {
      abort.abort();
      await importing;
      await host.stop();
    })(),
  };
}

export type UsageBooks = Awaited<ReturnType<typeof openAutoUsageBooks>>;
