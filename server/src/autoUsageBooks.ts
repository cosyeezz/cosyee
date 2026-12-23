import { statSync } from 'node:fs';
import path from 'node:path';
import type { UsageBooks, UsageBooksOptions } from './usageBooks.js';
import type { OfficialUsageHost } from './usageService/host.js';
import type { ImportResult } from './usageService/migration.js';

/** 实时用量只写新账本。旧文件只读，后台迁入不阻塞监听，失败不切回旧账。 */
export async function openAutoUsageBooks(o: Omit<UsageBooksOptions, 'enabled'>) {
  const file = path.join(o.dir, 'usage-ledger.sqlite');
  let host: OfficialUsageHost;
  try {
    const { openOfficialUsageHost } = await import('./usageService/host.js');
    host = await openOfficialUsageHost({ dir: path.join(o.dir, 'usage-v2'), price: o.prices, accountInfo: o.accountInfo, verifyImport: true });
  } catch (error) {
    console.warn('[usage-v2] 初始化失败，用量不可用，不回写旧账本', error);
    return { api: null, sink: null, reader: undefined, engine: undefined, official: () => false, stop: async () => {} };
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
      status: () => ({ ...host.status(), official: true, adoption }),
      request: host.request,
      /** 兼容原接口：只允许失败后重试，不再切换读写来源。 */
      adopt() {
        if (closed || adoption.running || !adoption.error) return false;
        importing = migrate();
        return true;
      },
    } satisfies NonNullable<UsageBooks['api']>,
    stop: () => closed ??= (async () => {
      abort.abort();
      await importing;
      await host.stop();
    })(),
  };
}
