import { afterEach, describe, expect, it } from 'vitest';
import type { Effort, SessionConfig } from '@cosyee/shared';
import { ACP_ENGINES, acpCaps } from '../types.js';
import { acpMainFixture } from './acpMainFixture.js';
import { SID, until, type Host } from './crashFixture.js';

let f: ReturnType<typeof acpMainFixture> | undefined;
afterEach(async () => { await f?.dispose(); f = undefined; });

const CONFIG = { model: 'one', effort: 'default' } as SessionConfig;
const status = (h: Host) => h.manager['runners'].get(SID)?.status;
const texts = () => f!.requests.map(r => r.messages.flatMap(m => m.content.map(c => c.type === 'text' ? c.text : '')).join(''));
const idle = (h: Host) => until(() => h.errors.length || status(h) === 'idle' && !h.dual.queue.outstanding(SID) && !h.store.hasStaged(SID), '会话没有回到空闲');
function post(h: Host, text: string, o: { isNew?: boolean; mode?: 'next' | 'later'; config?: SessionConfig } = {}) {
  const config = o.config ?? CONFIG;
  h.manager['configs']!.set(SID, config);
  h.manager['sendInternal'](SID, h.cwd, text, config, { msgId: crypto.randomUUID(), mode: o.mode ?? 'later', isNew: !!o.isNew });
}
async function chat(h: Host, text: string, isNew = false, config?: SessionConfig) {
  post(h, text, { isNew, config });
  await until(() => h.errors.length || texts().some(t => t.includes(text)), text);
  expect(h.errors).toEqual([]);
  await idle(h);
}

describe.each(ACP_ENGINES)('%s 作主代理', engine => {
  it('主会话能力与适配器声明一致', () => {
    f = acpMainFixture(engine);
    const h = f.boot();
    const { capabilities } = h.dual.local.registry['local'](engine).adapter;
    const has = (id: string) => capabilities.some(c => c.id === id && !c.disabledReason);
    expect({ steer: acpCaps.steer, rewind: acpCaps.rewind, fork: acpCaps.fork, images: acpCaps.images, compact: acpCaps.compact === 'native' })
      .toEqual({ steer: has('steer'), rewind: has('rewind'), fork: has('fork'), images: has('images'), compact: has('compact') });
  });

  it('新建、续聊、断电重启后续接同一个原生会话，默认强度不发给引擎', async () => {
    f = acpMainFixture(engine);
    const h = f.boot();
    await chat(h, '第一句', true);
    const row = h.store.get(SID)!;
    expect(row).toMatchObject({ kind: 'chat', model: 'one', account: { type: engine, accountId: 'a' }, native: { kind: 'acp' } });
    expect(h.engines.get(SID)).toEqual({ engine, accountId: 'a', nativeId: row.native!.id });
    await chat(h, '第二句');
    expect(f.starts).toHaveLength(1);
    expect(f.starts[0]).toMatchObject({ accountId: 'a', model: 'one' });
    const home = f.crash();
    await h.close();
    const n = f.boot(home);
    n.recover();
    await chat(n, '第三句');
    expect(f.starts).toHaveLength(2);
    expect(f.starts[1]).toMatchObject({ accountId: 'a', native: row.native!.id });
    for (const x of [...f.starts, ...f.requests, ...f.configured]) expect(JSON.stringify(x)).not.toContain('"effort":"default"');
    expect(f.leases.every(l => l.family === (engine === 'kirocli' ? 'claude' : engine) && l.id === 'a')).toBe(true);
    expect(f.leases.length).toBeGreaterThan(0);
  }, 40_000);

  it('运行中发的消息排队，不插话', async () => {
    f = acpMainFixture(engine);
    const h = f.boot();
    f.script([{ kind: 'gate', id: 'busy' }, { kind: 'text', text: '好' }, { kind: 'end' }]);
    post(h, '先做这个', { isNew: true });
    await until(() => f!.requests.length === 1);
    post(h, '再做那个', { mode: 'next' });
    await until(() => h.dual.queue.outstanding(SID));
    expect(f.requests).toHaveLength(1);
    f.release('busy');
    await until(() => h.errors.length || f!.requests.length === 2);
    await idle(h);
    expect(h.errors).toEqual([]);
    expect(texts()[1]).toContain('再做那个');
    expect(f.steers).toEqual([]);
  }, 40_000);

  it('换账号后带着原生会话继续，占用记在对应的账号家族上', async () => {
    f = acpMainFixture(engine);
    const h = f.boot();
    await chat(h, '第一句', true);
    const native = h.store.get(SID)!.native!.id;
    f.leases.length = 0;
    expect(await h.manager.switchSessionAccount(SID, 'b')).toMatchObject({ ok: true });
    expect(f.leases).toContainEqual({ family: engine === 'kirocli' ? 'claude' : engine, id: 'b' });
    await chat(h, '第二句');
    expect(f.starts.at(-1)).toMatchObject({ accountId: 'b', native });
    expect(h.engines.get(SID)).toMatchObject({ engine, accountId: 'b' });
  }, 40_000);

  it('停用账号时停掉它的会话', async () => {
    f = acpMainFixture(engine);
    const h = f.boot();
    f.script([{ kind: 'gate', id: 'busy' }, { kind: 'end' }]);
    post(h, '做事', { isNew: true });
    await until(() => f!.requests.length === 1);
    await h.manager.stopAccounts(id => id === 'b');
    expect(h.manager['runners'].has(SID)).toBe(true);
    await h.manager.stopAccounts(id => id === 'a');
    expect(h.manager['runners'].get(SID)?.exited ?? true).toBe(true);
  }, 40_000);

  it('拒绝回退和分支，不为此启动进程', async () => {
    f = acpMainFixture(engine);
    const h = f.boot();
    await chat(h, '第一句', true);
    const home = f.crash();
    await h.close();
    const n = f.boot(home);
    const count = f.starts.length;
    await expect(n.manager.fork(SID, n.cwd)).rejects.toThrow('不支持分支');
    expect(() => n.manager['checkRewind'](SID)).toThrow('当前引擎不支持回退');
    expect(f.starts).toHaveLength(count);
    expect(n.manager['runners'].has(SID)).toBe(false);
  }, 40_000);

  it('没有新引擎时明确报错，不落到其他实现', () => {
    f = acpMainFixture(engine);
    const h = f.boot();
    Object.assign(h.manager, { dual: undefined });
    expect(() => post(h, '你好', { isNew: true })).toThrow('引擎不可用');
    expect(h.manager['runners'].has(SID)).toBe(false);
    expect(f.starts).toEqual([]);
  });

  it('旧编号没有运行记录时报错，不新开一个冒充', async () => {
    f = acpMainFixture(engine);
    const h = f.boot();
    h.engines.set(SID, { engine, accountId: 'a', nativeId: 'old-native' });
    post(h, '继续');
    await until(() => h.errors.length);
    expect(h.errors.join()).toContain('找不到这个会话的运行记录，请新建会话');
    expect(f.starts).toEqual([]);
  }, 40_000);

  it('手动压缩：只有 DeepSeek Harness 不把重点交给引擎', async () => {
    f = acpMainFixture(engine);
    const h = f.boot();
    await chat(h, '第一句', true);
    post(h, '/compact 保留结论');
    await until(() => h.errors.length || f!.compacts.length);
    await idle(h);
    expect(h.errors).toEqual([]);
    expect(f.compacts).toHaveLength(1);
    if (engine === 'dsh') expect(f.compacts[0]).toBeUndefined();
    else expect(f.compacts[0]).toContain('保留结论');
  }, 40_000);

  it('有后台命令时，只有会重启进程的 DeepSeek Harness 拒绝压缩', async () => {
    f = acpMainFixture(engine);
    const h = f.boot();
    await chat(h, '第一句', true);
    f.emit({ kind: 'background', data: { tasks: [{ taskId: 'job', state: 'running' }] } });
    post(h, '/compact');
    await until(() => h.errors.length || f!.compacts.length);
    if (engine === 'dsh') {
      expect(h.errors.join()).toContain('压缩会重启 DeepSeek Harness，请先结束正在运行的后台命令');
      expect(f.compacts).toEqual([]);
    } else expect(h.errors).toEqual([]);
  }, 40_000);

  it.each(['low', 'max'] as const)('思考强度 %s：只发模型支持的档位', async effort => {
    f = acpMainFixture(engine);
    const h = f.boot();
    await h.manager.engineList('a', false, engine);
    const config = h.manager['applyModelToSession'](SID, 'a', 'one', effort as Effort) as SessionConfig;
    expect(config).toMatchObject({ model: 'one', effort: engine !== 'kirocli' && effort === 'low' ? 'low' : 'default' });
  });
});
