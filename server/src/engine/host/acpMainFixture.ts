import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import type { AcpEngineId } from '../types.js';
import type { DriverEvent, DriverStart, EngineAdapter } from '../contract.js';
import { fakeAdapter } from '../runtime/fake-adapter.js';
import * as assemble from './assemble.js';
import { crashFixture, SID, type Host } from './crashFixture.js';

/** 真 Manager、真宿主、真引擎库，能力声明取自真适配器，只有驱动是假的。仅供测试 */
export function acpMainFixture(engine: AcpEngineId) {
  const f = crashFixture('codex');
  const create = assemble.createLocalDualRuntime;
  const starts: { accountId: string; native?: string; effort?: string | null; model?: string }[] = [];
  const steers: string[] = [];
  const compacts: (string | undefined)[] = [];
  const configured: unknown[] = [];
  let last: (e: DriverEvent) => void = () => {};
  const leases: { family: string; id: string }[] = [];
  const models = vi.fn(async () => [{ id: 'one', name: 'One', efforts: ['low', 'high'] }]);
  const fake = fakeAdapter();
  const homes = (id: string) => path.join(f.root, 'acp-' + id);
  for (const id of ['a', 'b']) fs.mkdirSync(homes(id), { recursive: true });
  const row = (id: string) => ({ id, dir: homes(id), label: id, active: id === 'a', loggedIn: true });
  const rows = {
    list: () => ({ list: ['a', 'b'].map(row) }), noteQuota() {}, quotaSnapshots: () => [],
    accountFor: (id: string) => id === 'a' || id === 'b' ? row(id) : null,
  };
  const host = {
    codebuddy: { accounts: rows }, dsh: { accounts: rows },
    kirocli: { listKiroAccounts: () => rows.list().list, accountSource: { ...rows, activeAccount: () => row('a'), check: () => ({ usable: true }) },
      pool: {}, tokens: {}, service: { cachedBalance: () => null }, credentialIdOf: () => 1 },
  }[engine];
  const driver = (): Partial<EngineAdapter> => ({
    async accounts() {
      return ['a', 'b'].map(id => ({ ref: { machine: 'local', type: engine, accountId: id }, label: id, state: 'ready' as const, isDefault: id === 'a' }));
    },
    async defaultAccount() { return 'a'; },
    async site(id: string) { return { home: homes(id), env: {}, mounts: [] }; },
    migrate: async ({ native }) => native,
    async createDriver(ctx) {
      const base = await fake.adapter.createDriver(ctx);
      return { ...base,
        async models() { return [{ id: 'one', label: 'One', images: false, efforts: ['low', 'high'] }]; },
        async start(spec: DriverStart, emit) {
          last = emit;
          const native = spec.native ?? { kind: 'acp', id: randomUUID() };
          starts.push({ accountId: spec.account.accountId, native: spec.native?.id, effort: spec.effort, model: spec.model });
          const live = await base.start({ ...spec, native }, emit);
          return { ...live,
            async configure(patch) { configured.push(patch); return live.configure!(patch); },
            async steer(m) { steers.push(m.messageId); await live.steer!(m); },
            async compact(o) { compacts.push(o.focus); await live.compact!(o); },
          };
        },
      };
    },
  });
  vi.spyOn(assemble, 'createLocalDualRuntime').mockImplementation((o, main) => {
    const local = create({ ...o, [engine]: host } as never, main);
    Object.assign(local.registry['local'](engine).adapter, driver());
    return local;
  });
  return { ...f, starts, steers, compacts, configured, leases, models, homes, requests: fake.requests, script: fake.script, release: fake.release,
    /** 以最近启动的驱动身份上报事件 */
    emit: (e: DriverEvent) => last(e),
    boot(from?: string, accountId = 'a'): Host {
      const h = f.boot(from);
      Object.assign(h.manager, {
        engineAccount: (e: string, id = 'a') => e === engine ? rows.accountFor(id) : null,
        engineLoggedIn: (e: string, id: string) => e === engine && !!rows.accountFor(id),
        acpModels: models,
        useAccount: (use: { family: string; id: string }) => { leases.push(use); return { release() {} }; },
      });
      if (!from) h.sessionStore.bind(SID, { engine, accountId });
      return h;
    },
    async dispose() { try { await f.dispose(); } finally { vi.restoreAllMocks(); } },
  };
}
