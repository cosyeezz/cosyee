import { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { fault, type DriverProcess } from '../contract.js';
import { fixture } from './fake-adapter.js';
import { RuntimeGate, withAccount } from './gate.js';

const a = { type: 'scripted', machine: 'local', accountId: 'a' };
const b = { ...a, accountId: 'b' };

function latch() {
  let done!: () => void;
  const wait = new Promise<void>((resolve) => { done = resolve; });
  return { done, wait };
}

describe('账号闸门', () => {
  it('每个账号最后一个会话退出才通知，归零可重复，探测、重复关闭和停机不误报', async () => {
    const onProcessesIdle = vi.fn();
    const f = fixture(true, { onProcessesIdle });
    try {
      const engine = await f.registry.get(f.type);
      const first = await engine.open({ cwd: f.cwd, account: a });
      const second = await engine.open({ cwd: f.cwd, account: a, kind: 'delegate' });
      const other = await engine.open({ cwd: f.cwd, account: b });
      await engine.models({ account: a });
      await Promise.all([first.warm(), second.warm(), other.warm()]);
      await first.close();
      expect(onProcessesIdle).not.toHaveBeenCalled();
      await other.close();
      await other.close();
      expect(onProcessesIdle.mock.calls).toEqual([[b]]);
      await f.registry.gate.exclusive(a, '排空', async () => {});
      expect(onProcessesIdle.mock.calls).toEqual([[b], [a]]);
      await first.warm();
      await first.close();
      await second.warm();
    } finally { await f.dispose(); }
    expect(onProcessesIdle.mock.calls).toEqual([[b], [a], [a]]);
  });

  it.each([
    ['会话', '成功'],
    ['会话', '失败'],
    ['查询', '成功'],
    ['查询', '失败'],
  ])('%s先结束，模型查询%s时也只在同账号最后一个会话关闭时通知', async (first, result) => {
    const onProcessesIdle = vi.fn();
    const f = fixture(true, { onProcessesIdle });
    const { gate, placement } = f.registry;
    try {
      const engine = await f.registry.get(f.type);
      const session = await engine.open({ cwd: f.cwd, account: b });
      await session.warm();
      const { driver } = await placement.driver(b);
      const started = latch();
      const release = latch();
      const models = vi.spyOn(driver, 'models').mockImplementationOnce(async () => {
        started.done();
        await release.wait;
        if (result === '失败') throw fault('MODEL_UNAVAILABLE', '查询失败');
        return [];
      });
      const settled = vi.fn();
      const query = engine.models({ account: b }).finally(settled);
      try {
        await Promise.race([started.wait, query]);
        const sessionHolder = { sessionId: session.sessionId };
        const queryHolder = { label: '查询模型', sessionId: undefined };
        expect(gate.holders(b)).toMatchObject([sessionHolder, queryHolder]);
        expect(settled).not.toHaveBeenCalled();
        expect(onProcessesIdle).not.toHaveBeenCalled();

        if (first === '会话') {
          await session.close();
          expect(onProcessesIdle.mock.calls).toEqual([[b]]);
          expect(settled).not.toHaveBeenCalled();
          expect(gate.holders(b)).toEqual([queryHolder]);
        }
        release.done();
        if (result === '失败') await expect(query).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
        else await expect(query).resolves.toEqual([]);
        expect(onProcessesIdle.mock.calls).toEqual(first === '会话' ? [[b]] : []);
        expect(gate.holders(b)).toMatchObject(first === '会话' ? [] : [sessionHolder]);

        await session.close();
        expect(onProcessesIdle.mock.calls).toEqual([[b]]);
        expect(gate.holders(b)).toEqual([]);
      } finally {
        release.done();
        await Promise.allSettled([query]);
        models.mockRestore();
      }
    } finally { await f.dispose(); }
  });

  it('归零监听器拿到账号副本，异常不影响退出和再次启动', async () => {
    const log = vi.fn();
    const f = fixture(true, { log, onProcessesIdle(ref) {
      ref.accountId = 'changed';
      throw new Error('listener');
    } });
    try {
      const session = await (await f.registry.get(f.type)).open({ cwd: f.cwd, account: a });
      await session.warm();
      await session.close();
      expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('归零'));
      expect((await session.info()).account).toEqual(a);
      await session.warm();
      expect(session.live).toBeDefined();
    } finally { await f.dispose(); }
  });

  it('全部占用者并行停止，排空失败禁止写入，新登记按账号隔离且等待所有独占操作', async () => {
    const gate = new RuntimeGate();
    const stopped = latch();
    const order: string[] = [];
    const first = vi.fn(async () => { order.push('stop'); await stopped.wait; });
    const retry = vi.fn(async () => {}).mockRejectedValueOnce(fault('CONFLICT', '排空失败'));
    await gate.enter(a, { label: '登录', stop: first });
    await gate.enter(a, { label: '探测', stop: retry });
    const bad = gate.exclusive(a, '重登', async () => { order.push('bad'); });
    const good = gate.exclusive(a, '换出口', async () => { order.push('exclusive'); });
    const work = withAccount(gate, a, '查询', async () => { order.push('new'); });
    await withAccount(gate, b, '查询', async () => { order.push('b'); });
    expect(order).toEqual(['stop', 'b']);
    expect(retry).toHaveBeenCalledOnce();
    stopped.done();
    await expect(bad).rejects.toMatchObject({ code: 'CONFLICT' });
    await Promise.all([good, work]);
    expect(order).toEqual(['stop', 'b', 'exclusive', 'new']);
    expect(retry).toHaveBeenCalledTimes(2);
    expect(first).toHaveBeenCalledOnce();
    expect(gate.holders(a)).toEqual([]);
  });

  it('拓扑只列指定账号活动会话，独占等待多会话、模型查询和常驻驱动释放', async () => {
    const f = fixture();
    const r = f.registry;
    const engine = await r.get(f.type);
    const s1 = await engine.open({ cwd: f.cwd, title: '工作' });
    const s2 = await engine.open({ cwd: f.cwd, kind: 'delegate' });
    const other = await engine.open({ cwd: f.cwd, account: b });
    await engine.open({ cwd: f.cwd });
    f.script([{ kind: 'gate', id: 'run' }]);
    await s1.send({ messageId: 'one', content: [{ type: 'text', text: 'hi' }] });
    await Promise.all([s2.warm(), other.warm()]);
    const { driver } = await r.placement.driver(a);
    const release = vi.spyOn(driver, 'release');
    const model = latch();
    const queryStarted = latch();
    vi.spyOn(driver, 'models').mockImplementationOnce(async () => { queryStarted.done(); await model.wait; return []; });
    const query = engine.models({ account: a });
    await queryStarted.wait;
    expect(await r.byAccounts([a, a])).toEqual([
      { effect: 'stop', sessionId: s1.sessionId, title: '工作', kind: 'chat', type: a.type, accountId: 'a', running: true },
      { effect: 'stop', sessionId: s2.sessionId, kind: 'delegate', type: a.type, accountId: 'a', running: false },
    ]);
    expect(await r.byAccounts([{ ...a, machine: 'peer' }])).toEqual([]);
    const hold1 = f.holdClose(s1.sessionId);
    const hold2 = f.holdClose(s2.sessionId);
    const change = vi.fn(async () => {
      expect(r.gate.holders(a)).toEqual([]);
      expect(release).toHaveBeenCalledWith('a');
    });
    const transfer = r.gate.exclusive(a, '换出口', change);
    try {
      await Promise.all([hold1.entered, hold2.entered]);
      expect(change).not.toHaveBeenCalled();
      hold1.release();
      hold2.release();
      await Promise.all([s1.close(), s2.close()]);
      expect(change).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      model.done();
      await Promise.all([transfer, query]);
      expect(await r.byAccounts([a])).toEqual([]);
      expect(await r.byAccounts([b])).toHaveLength(1);
      expect(change).toHaveBeenCalledOnce();
    } finally {
      hold1.release(); hold2.release(); model.done(); f.release('run');
      await f.dispose();
    }
  });

  it('读完响应释放，排空取消未读流并等到命令真正退出', async () => {
    const cancel = vi.fn();
    const exited = latch();
    const stop = vi.fn(async () => {});
    const child: DriverProcess = { pid: 123, child: new ChildProcess(), stop,
      exited: exited.wait.then(() => ({ code: 0, signal: null })) };
    const f = fixture(undefined, {
      spawn: () => child,
      fetch: async (url) => String(url).endsWith('stream') ? new Response(new ReadableStream({ cancel }))
        : new Response('done', { status: 201 }),
    });
    const { gate, placement } = f.registry;
    try {
      const response = await placement.fetch(a, 'https://fake.invalid');
      expect(response.status).toBe(201);
      expect(await response.text()).toBe('done');
      expect(gate.holders(a)).toEqual([]);
      const body = await placement.fetch(a, 'https://fake.invalid/stream');
      const process = await placement.spawn(a, 'fake', []);
      expect(process).toBe(child);
      expect(gate.holders(a)).toHaveLength(2);
      const apply = vi.fn(async () => {});
      const change = gate.exclusive(a, '重登', apply);
      await expect(body.text()).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(stop).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledOnce();
      expect(apply).not.toHaveBeenCalled();
      exited.done();
      await change;
      expect(gate.holders(a)).toEqual([]);
      expect(apply).toHaveBeenCalledOnce();
    } finally { exited.done(); await f.dispose(); }
  });

  it('模型配置与排空并发时不等待本会话已占用的闸门', async () => {
    const f = fixture();
    const s = await (await f.registry.get(f.type)).open({ cwd: f.cwd });
    await s.warm();
    const config = s.configure({ model: 'two' });
    await Promise.all([config, f.registry.gate.exclusive(a, '排空', async () => {})]);
    expect(s.state().status).toBe('exited');
    await f.dispose();
  });

  it('注销时回收未读响应，旧入口不能再代发', async () => {
    const cancel = vi.fn();
    const f = fixture(true, { fetch: async () => new Response(new ReadableStream({ cancel })) });
    const { placement, gate } = f.registry;
    try {
      await placement.fetch(a, 'https://fake.invalid');
      await f.disposeEngine();
      expect(cancel).toHaveBeenCalledOnce();
      expect(gate.holders(a)).toEqual([]);
      await expect(placement.fetch(a, 'https://fake.invalid')).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    } finally { await f.dispose(); }
  });

  it('换号时同时保护来源与目标，迁移失败不提交新绑定', async () => {
    const f = fixture();
    const s = await (await f.registry.get(f.type)).open({ cwd: f.cwd });
    const { gate } = f.registry;
    const migrating = latch();
    const finish = latch();
    f.adapter.migrate = async () => {
      migrating.done();
      await finish.wait;
      throw fault('CONFLICT', '目标已存在');
    };
    try {
      await s.warm();
      const switched = s.configure({ account: b });
      await migrating.wait;
      const apply = vi.fn(async () => {});
      const changes = [a, b].map((ref) => {
        expect(gate.holders(ref)).toMatchObject([{ label: '迁移会话' }]);
        return gate.exclusive(ref, '切换', apply);
      });
      await Promise.resolve();
      expect(apply).not.toHaveBeenCalled();
      finish.done();
      await Promise.all(changes);
      expect((await switched).fields.account?.error?.code).toBe('CONFLICT');
      expect((await s.info()).account).toEqual(a);
      expect(apply).toHaveBeenCalledTimes(2);
    } finally { finish.done(); await f.dispose(); }
  });
});
