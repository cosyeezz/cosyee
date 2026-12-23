import fs from 'node:fs';
import path from 'node:path';
import { vi } from 'vitest';
import type { EngineAdapter } from '../contract.js';
import { fakeAdapter } from '../runtime/fake-adapter.js';
import * as assemble from './assemble.js';
import { crashFixture, SID, type Host } from './crashFixture.js';

// 借用断电副本、账号目录和配置存储；三家都在驱动边界记录调用，不替换 Manager、runner 或 Session。
export function planApprovalFixture(engine: 'codex' | 'pi' | 'agy') {
  const f = crashFixture('codex');
  const create = assemble.createLocalDualRuntime;
  let host: Host;
  const turns: { planning: boolean; text: string; saved?: string; running?: string }[] = [];
  const switches: boolean[] = [];
  const starts: string[] = [];
  const fake = fakeAdapter();
  const base = fake.adapter;
  function adapter(home: string): EngineAdapter {
    return {
      ...base, type: engine,
      async accounts() { return [{ ref: { machine: 'local', type: engine, accountId: 'a' }, label: 'A', state: 'ready', isDefault: true }]; },
      async site() { return { home, env: {}, mounts: [] }; },
      async createDriver(ctx) {
        const driver = await base.createDriver(ctx);
        return { ...driver,
          async models() { return [{ id: 'sonnet', label: 'sonnet', images: false, efforts: ['low'] }]; },
          async start(spec, emit) {
            const native = spec.native ?? (engine === 'pi' ? { kind: 'file', id: SID + '.jsonl' }
              : { kind: engine === 'agy' ? 'session' : 'thread', id: crypto.randomUUID() });
            if (engine === 'pi' && !spec.native) {
              fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
              fs.writeFileSync(path.join(home, 'sessions', native.id), JSON.stringify({ type: 'session', id: SID, cwd: spec.cwd }) + '\n');
            }
            starts.push(native.id);
            const live = await driver.start({ ...spec, native }, emit);
            // DriverStart 不携带权限。新驱动默认可写，只有实际 plan 调用能改变后续 prompt 的权限。
            let planning = false;
            const report = () => emit({ kind: 'settings', data: { permissionMode: planning ? 'plan' : 'auto' } });
            return { ...live,
              async plan(on) { switches.push(on); planning = on; report(); },
              async prompt(turn) {
                // 在驱动上报 settings 之前取样，防止回写配置掩盖未切换就发消息的回归。
                turns.push({ planning, saved: host.manager['configs']!.get(SID)?.permissionMode,
                  running: host.manager['runners'].get(SID)?.config.permissionMode,
                  text: turn.messages.flatMap(m => m.content.map(c => c.type === 'text' ? c.text : '')).join('') });
                report();
                await live.prompt(turn);
              },
            };
          },
        };
      },
    };
  }
  vi.spyOn(assemble, 'createLocalDualRuntime').mockImplementation(o => {
    const a = adapter(o.codexAccounts.accountFor('a')!.dir!);
    const local = create({ ...o, piAdapter: engine === 'pi' ? a : undefined,
      agy: engine === 'agy' ? { accounts: o.codexAccounts as never } : undefined });
    if (engine !== 'pi') Object.assign(local.registry['local'](engine).adapter, a);
    return local;
  });
  return { ...f, starts, turns, switches, script: fake.script,
    boot(from?: string) {
      const h = host = f.boot(from);
      // crashFixture 默认没开 Pi 新引擎，在创建任何 runner 之前启用。
      if (engine === 'pi') Object.assign(h.manager, { piV2: true });
      if (!from) h.engines.set(SID, { engine, accountId: 'a' });
      return h;
    },
    async dispose() { try { await f.dispose(); } finally { vi.restoreAllMocks(); } },
  };
}
