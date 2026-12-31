import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DIRECT_NAMESPACE_ID, TOPOLOGY_ROUTES, type EngineVmStatus, type TopologyImpact, type TopologyMember,
  type TopologyChange, type TopologyNode, type TopologyView,
} from '@cosyee/shared';
import { buildLayout } from './layout';
import { namespaceName, plainText, requiresReview, TopologyModel } from './topology';

const socketMock = vi.hoisted(() => {
  const listeners = new Set<(msg: unknown) => void>();
  const reconnects = new Set<() => void>();
  return {
    on(listener: (msg: unknown) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    onReconnect(listener: () => void) {
      reconnects.add(listener);
      return () => { reconnects.delete(listener); };
    },
    emit(msg: unknown) { [...listeners].forEach(listener => listener(msg)); },
    reconnect() { [...reconnects].forEach(listener => listener()); },
    counts() { return { listeners: listeners.size, reconnects: reconnects.size }; },
    reset() { listeners.clear(); reconnects.clear(); },
  };
});
vi.mock('../../../core/api', () => ({ socket: socketMock }));

type Reply = { status: number; body: unknown };
type Handler = (url: string, body: any) => Reply | Promise<Reply>;

function reply(status: number, body: unknown): Reply {
  return { status, body };
}

function stubFetch(handler: Handler) {
  const fn = vi.fn(async (input: string, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const r = await handler(String(input), body);
    return { ok: r.status >= 200 && r.status < 300, status: r.status, text: async () => JSON.stringify(r.body) };
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));
async function settle() { await tick(); await tick(); }

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const lockedMember: TopologyMember = { kind: 'account', type: 'codex', accountId: 'a2' };

function makeView(over: Partial<TopologyView> = {}): TopologyView {
  return {
    machine: 'test-pc',
    version: 1,
    vm: { kind: 'wsl2', state: 'running' },
    namespaces: [
      { id: 'ns-1', name: '工作', nodeId: 'n-1', state: 'ok' },
      { id: 'ns-2', name: '备用', nodeId: null, state: 'idle' },
    ],
    nodes: [
      { id: 'n-1', name: '东京', protocol: 'ss', address: 'jp.example:443', source: 'manual', state: 'ok', latencyMs: 42 },
      {
        id: 'n-2', name: '新加坡', protocol: 'trojan', address: 'sg.example:443', source: 'subscription',
        subscriptionId: 'sub-1', state: 'ok', latencyMs: 80,
      },
    ],
    subscriptions: [
      { id: 'sub-1', name: '机场', nodeCount: 2, usedBytes: 1024, totalBytes: 2048, updatedAt: 1000 },
    ],
    members: [
      {
        member: { kind: 'account', type: 'claude', accountId: 'a1' }, label: '工作号', groupLabel: 'Claude',
        icon: 'claude', namespaceId: 'ns-1', active: 1,
      },
      { member: { kind: 'browser', profileId: 'p1' }, label: '资料', groupLabel: '浏览器', namespaceId: null, active: 0 },
      {
        member: lockedMember, label: '锁定号', groupLabel: 'Codex', icon: 'codex',
        namespaceId: null, locked: '共用登录态，不能单独移动', active: 0,
      },
    ],
    importable: { nodes: 1, subscriptions: 1 },
    ...over,
  };
}

function makeImpact(over: Partial<TopologyImpact> = {}): TopologyImpact {
  return {
    token: 'preview-token', sessions: [], browsers: [], moves: [], warnings: [], ...over,
  };
}

afterEach(() => {
  socketMock.reset();
  vi.unstubAllGlobals();
});

describe('TopologyModel 连接与推送', () => {
  it.each([
    ['{"error":"暂不可用"}', '暂不可用'],
    ['{"error":{"code":"INVALID","message":"参数错误"}}', '参数错误'],
    ['<html>private</html>', '虚拟机与网络请求失败'],
  ])('读取拓扑错误，不回显非 JSON：%s', async (body, expected) => {
    vi.stubGlobal('fetch', async () => new Response(body, { status: 502 }));
    const model = new TopologyModel();
    const stop = model.connect();
    await settle();
    expect(model.snapshot().error).toBe(expected);
    stop();
  });
  it('连接拉取视图，只接受同机器不降版的推送，重连重新拉取，断开清理监听和请求', async () => {
    const v1 = makeView();
    let latest: TopologyView = v1;
    const fetchFn = stubFetch(url => {
      if (url !== TOPOLOGY_ROUTES.view) throw new Error('unexpected ' + url);
      return reply(200, latest);
    });
    const model = new TopologyModel();
    const stop = model.connect();
    await settle();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(model.snapshot().view).toEqual(v1);
    expect(namespaceName(v1, 'ns-1')).toBe('工作');
    expect(namespaceName(v1, null)).toBe('没选网络');
    expect(namespaceName(v1, DIRECT_NAMESPACE_ID)).toBe('直连');
    expect(namespaceName({ ...v1, readOnly: true }, null)).toBe('本机网络');
    expect(namespaceName(v1, 'missing')).toBe('未知分组');

    const v2 = makeView({ version: 2, namespaces: [{ id: 'ns-1', name: '新工作', nodeId: 'n-1', state: 'ok' }] });
    socketMock.emit({ t: 'engine.topology', view: v2 });
    expect(model.snapshot().view?.version).toBe(2);
    expect(model.snapshot().view?.namespaces[0].name).toBe('新工作');

    socketMock.emit({ t: 'engine.topology', view: v1 });
    expect(model.snapshot().view?.version).toBe(2);
    socketMock.emit({ t: 'engine.topology', view: makeView({ version: 9, machine: 'other-pc' }) });
    expect(model.snapshot().view?.version).toBe(2);

    // 同版本的进度 / 延迟推送只更新画面
    const progress = makeView({ version: 2, vm: { kind: 'wsl2', state: 'installing', progress: 0.4 } });
    socketMock.emit({ t: 'engine.topology', view: progress });
    expect(model.snapshot().view?.vm.state).toBe('installing');
    expect(model.snapshot().view?.version).toBe(2);

    latest = makeView({ version: 3 });
    socketMock.reconnect();
    await settle();
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(model.snapshot().view?.version).toBe(3);

    stop();
    expect(socketMock.counts()).toEqual({ listeners: 0, reconnects: 0 });
    socketMock.emit({ t: 'engine.topology', view: makeView({ version: 4 }) });
    expect(model.snapshot().view).toBeUndefined();
  });

  it('断开时中止在途拉取，迟到的响应不写入快照', async () => {
    const pending = deferred<Reply>();
    stubFetch(() => pending.promise);
    const model = new TopologyModel();
    const stop = model.connect();
    await Promise.resolve();
    stop();
    pending.resolve(reply(200, makeView()));
    await settle();
    expect(model.snapshot()).toEqual({});
  });
});

describe('TopologyModel 预览、确认与密钥', () => {
  it('预览不带令牌进快照，确认后才带令牌应用并清空评审', async () => {
    const v1 = makeView();
    const v2 = makeView({ version: 2, namespaces: [{ id: 'ns-1', name: '新名', nodeId: 'n-1', state: 'ok' }] });
    const calls: { url: string; body: any }[] = [];
    stubFetch((url, body) => {
      calls.push({ url, body });
      if (url === TOPOLOGY_ROUTES.preview) {
        return reply(200, makeImpact({
          token: 'token-1',
          sessions: [{
            effect: 'stop', sessionId: 's1', title: '会话一', kind: 'chat', type: 'claude', accountId: 'a1', running: true,
          }],
          browsers: [{ effect: 'reconnect', profileId: 'p1', label: '资料', tabs: 2 }],
          moves: [{
            member: { kind: 'account', type: 'claude', accountId: 'a1' }, label: '工作号',
            from: 'ns-1', to: 'ns-2',
          }],
          warnings: ['会短暂断网'],
        }));
      }
      if (url === TOPOLOGY_ROUTES.apply) return reply(200, v2);
      throw new Error('unexpected ' + url);
    });
    const model = new TopologyModel();
    Object.assign(model['state'], { view: v1 });
    const change = { op: 'namespace.rename' as const, id: 'ns-1', name: '新名' };

    const previewing = model.preview(change);
    expect(model.snapshot().busy).toBe('preview');
    await previewing;
    expect(model.snapshot().busy).toBeUndefined();
    expect(model.snapshot().review?.title).toContain('将 工作 改名为 新名');
    expect(model.snapshot().review?.impact?.sessions[0].title).toBe('会话一');
    expect(JSON.stringify(model.snapshot())).not.toContain('token-1');
    expect(calls.filter(c => c.url === TOPOLOGY_ROUTES.apply)).toHaveLength(0);

    await model.confirm();
    expect(calls[0]).toMatchObject({
      url: TOPOLOGY_ROUTES.preview, body: { version: 1, changes: [change] },
    });
    expect(calls[1]).toMatchObject({
      url: TOPOLOGY_ROUTES.apply, body: { version: 1, changes: [change], token: 'token-1' },
    });
    expect(model.snapshot().view).toEqual(v2);
    expect(model.snapshot().review).toBeUndefined();
    expect(model.snapshot().busy).toBeUndefined();
  });

  it('blocked、锁定成员与缺替换节点的删除在本地拦下，不发请求', async () => {
    const fetchFn = stubFetch(() => {
      throw new Error('不应发起请求');
    });
    const model = new TopologyModel();
    Object.assign(model['state'], { view: makeView() });

    await model.preview({ op: 'bind', member: lockedMember, namespaceId: 'ns-1' });
    expect(model.snapshot().review?.invalid).toBe('共用登录态，不能单独移动');
    expect(fetchFn).not.toHaveBeenCalled();
    model.replay();
    expect(fetchFn).not.toHaveBeenCalled();
    model.cancel();
    expect(model.snapshot().review).toBeUndefined();

    await model.preview({ op: 'node.remove', id: 'n-1' });
    expect(model.snapshot().review?.invalid).toContain('请选择替换节点，或选“不换，直接断网”');
    expect(fetchFn).not.toHaveBeenCalled();

    await model.preview({ op: 'node.remove', id: 'n-1', replaceWith: 'n-1' });
    expect(model.snapshot().review?.invalid).toBe('目标已变更，请关闭后重新选择。');
    expect(fetchFn).not.toHaveBeenCalled();

    await model.preview({ op: 'subscription.remove', id: 'sub-1', replaceWith: 'n-2' });
    expect(model.snapshot().review?.invalid).toBe('目标已变更，请关闭后重新选择。');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('blocked 影响禁止确认；取消清空请求与令牌', async () => {
    const fetchFn = stubFetch((url, body) => {
      if (url === TOPOLOGY_ROUTES.preview) {
        expect(body).toEqual({ version: 1, changes: [{ op: 'namespace.remove', id: 'ns-1' }] });
        return reply(200, makeImpact({ token: 'token-stop', blocked: '节点故障，应用会阻断网络' }));
      }
      throw new Error('不应应用');
    });
    const model = new TopologyModel();
    Object.assign(model['state'], { view: makeView() });
    await model.preview({ op: 'namespace.remove', id: 'ns-1' });
    expect(model.snapshot().review?.impact?.blocked).toBe('节点故障，应用会阻断网络');
    await model.confirm();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(model.snapshot().review?.impact?.blocked).toBeTruthy();
    model.cancel();
    expect(model.snapshot().review).toBeUndefined();
  });

  it('新增节点或订阅失败时不回显输入内容，错误文案通用化', async () => {
    const secretUri = 'ss://super-secret@host.example:443#node';
    const secretUrl = 'https://user:super-secret@example.com/sub';
    stubFetch((url) => {
      if (url === TOPOLOGY_ROUTES.preview) {
        return reply(500, { error: { code: 'INTERNAL', message: '解析失败 ' + secretUri + ' ' + secretUrl, retryable: false } });
      }
      throw new Error('unexpected ' + url);
    });
    const model = new TopologyModel();
    Object.assign(model['state'], { view: makeView() });

    await model.preview({ op: 'node.add', id: 'n-new', uri: secretUri });
    expect(model.snapshot().error).toBe('未能添加，请检查输入和网络后重试。');
    expect(JSON.stringify(model.snapshot())).not.toContain('super-secret');
    expect(model.snapshot().review?.title).not.toContain('super-secret');

    model.cancel();
    await model.preview({ op: 'subscription.add', id: 'sub-new', url: secretUrl });
    expect(model.snapshot().error).toBe('未能添加，请检查输入和网络后重试。');
    expect(JSON.stringify(model.snapshot())).not.toContain('super-secret');
  });
});

describe('TopologyModel 版本冲突与推送重放', () => {
  it('预览 409 带新视图与影响时直接改用新令牌，确认时带最新版本', async () => {
    const v1 = makeView();
    const v2 = makeView({ version: 2 });
    const v3 = makeView({ version: 3 });
    const bodies: { url: string; body: any }[] = [];
    let previewCount = 0;
    stubFetch((url, body) => {
      bodies.push({ url, body });
      if (url === TOPOLOGY_ROUTES.preview) {
        previewCount++;
        return reply(409, {
          error: { code: 'CONFLICT', message: '配置已更新', retryable: false },
          view: v2,
          impact: makeImpact({ token: 'token-2', warnings: ['新影响'] }),
        });
      }
      if (url === TOPOLOGY_ROUTES.apply) return reply(200, v3);
      throw new Error('unexpected ' + url);
    });
    const model = new TopologyModel();
    Object.assign(model['state'], { view: v1 });
    const change = { op: 'subscription.refresh' as const, id: 'sub-1' };
    await model.preview(change);
    expect(previewCount).toBe(1);
    expect(model.snapshot().view).toEqual(v2);
    expect(model.snapshot().review).toMatchObject({
      conflict: true, impact: { warnings: ['新影响'] },
    });
    expect(JSON.stringify(model.snapshot())).not.toContain('token-2');

    await model.confirm();
    expect(bodies.at(-1)).toMatchObject({
      url: TOPOLOGY_ROUTES.apply, body: { version: 2, changes: [change], token: 'token-2' },
    });
    expect(model.snapshot().view).toEqual(v3);
  });

  it('409 不带影响时提示按最新视图重新预览，重放后使用最新版本', async () => {
    const v1 = makeView();
    const v2 = makeView({ version: 2, nodes: [...makeView().nodes, {
      id: 'n-3', name: '新节点', protocol: 'hysteria2', source: 'manual', state: 'unknown',
    }] });
    const v3 = makeView({ version: 3 });
    const previews: any[] = [];
    stubFetch((url, body) => {
      if (url === TOPOLOGY_ROUTES.preview) {
        previews.push(body);
        if (previews.length === 1) {
          return reply(409, { error: { code: 'CONFLICT', message: '版本过期', retryable: false }, view: v2 });
        }
        return reply(200, makeImpact({ token: 'replayed-token' }));
      }
      if (url === TOPOLOGY_ROUTES.apply) return reply(200, v3);
      throw new Error('unexpected ' + url);
    });
    const model = new TopologyModel();
    Object.assign(model['state'], { view: v1 });
    const change = { op: 'namespace.rename' as const, id: 'ns-1', name: '改名' };
    await model.preview(change);
    expect(model.snapshot().view).toEqual(v2);
    expect(model.snapshot().review?.conflict).toBe(true);
    expect(model.snapshot().review?.impact).toBeUndefined();
    await model.confirm();
    expect(previews).toHaveLength(1);

    model.replay();
    await settle();
    expect(previews).toHaveLength(2);
    expect(previews[1]).toEqual({ version: 2, changes: [change] });
    expect(model.snapshot().review?.impact).toBeTruthy();
    await model.confirm();
    expect(previews).toHaveLength(2);
  });

  it('应用 409 带新影响时保留用户已确认的修改，再次确认使用新令牌', async () => {
    const v1 = makeView();
    const v2 = makeView({ version: 2 });
    const applies: any[] = [];
    stubFetch((url, body) => {
      if (url === TOPOLOGY_ROUTES.preview) return reply(200, makeImpact({ token: 'old-token' }));
      if (url === TOPOLOGY_ROUTES.apply) {
        applies.push(body);
        if (applies.length === 1) {
          return reply(409, {
            error: { code: 'CONFLICT', message: '影响范围变化', retryable: false },
            view: v2,
            impact: makeImpact({ token: 'new-token', warnings: ['影响已变化'] }),
          });
        }
        return reply(200, makeView({ version: 3 }));
      }
      throw new Error('unexpected ' + url);
    });
    const model = new TopologyModel();
    Object.assign(model['state'], { view: v1 });
    const change = { op: 'namespace.node' as const, id: 'ns-1', nodeId: 'n-2' };
    await model.preview(change);
    await model.confirm();
    expect(applies).toHaveLength(1);
    expect(applies[0]).toMatchObject({ version: 1, token: 'old-token' });
    expect(model.snapshot().view).toEqual(v2);
    expect(model.snapshot().review?.conflict).toBe(true);
    expect(model.snapshot().review?.impact?.warnings).toEqual(['影响已变化']);

    await model.confirm();
    expect(applies).toHaveLength(2);
    expect(applies[1]).toMatchObject({ version: 2, changes: [change], token: 'new-token' });
    expect(model.snapshot().view?.version).toBe(3);
  });

  it('评审期间版本推送让旧令牌失效，需要按新视图重新预览；同版本状态推送不打断确认', async () => {
    const v1 = makeView();
    const v2 = makeView({ version: 2 });
    const previews: any[] = [];
    stubFetch((url, body) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, v1);
      if (url === TOPOLOGY_ROUTES.preview) {
        previews.push(body);
        return reply(200, makeImpact({ token: 'token-' + previews.length }));
      }
      if (url === TOPOLOGY_ROUTES.apply) return reply(200, makeView({ version: 3 }));
      throw new Error('unexpected ' + url);
    });
    const model = new TopologyModel();
    const stop = model.connect();
    await settle();
    const change = { op: 'namespace.rename' as const, id: 'ns-1', name: '新名' };
    await model.preview(change);
    expect(model.snapshot().review?.impact).toBeTruthy();

    // 同版本状态 / 进度推送只更新视图，不影响已拿到的确认
    socketMock.emit({
      t: 'engine.topology',
      view: makeView({ version: 1, vm: { kind: 'wsl2', state: 'installing', progress: 0.5 } }),
    });
    expect(model.snapshot().view?.vm.progress).toBe(0.5);
    expect(model.snapshot().review?.impact).toBeTruthy();
    expect(model.snapshot().review?.conflict).toBe(false);

    // 版本变化：旧确认失效，confirm 不得发应用请求
    socketMock.emit({ t: 'engine.topology', view: v2 });
    expect(model.snapshot().view?.version).toBe(2);
    expect(model.snapshot().review?.conflict).toBe(true);
    expect(model.snapshot().review?.impact).toBeUndefined();
    await model.confirm();
    expect(previews).toHaveLength(1);

    model.replay();
    await settle();
    expect(previews[1]).toEqual({ version: 2, changes: [change] });
    await model.confirm();
    expect(model.snapshot().view?.version).toBe(3);
    stop();
  });
});

describe('TopologyModel 独立操作', () => {
  it('不推送的服务端：安装时轮询进度，期间不占住页面，断线不误报，结束即停', async () => {
    vi.useFakeTimers();
    try {
      const vmReply = deferred<Reply>();
      let vm: EngineVmStatus = { kind: 'wsl2', state: 'missing' };
      const fetchFn = stubFetch(url => url === TOPOLOGY_ROUTES.vm ? vmReply.promise : reply(200, makeView({ vm })));
      const views = () => fetchFn.mock.calls.filter(([url]) => url === TOPOLOGY_ROUTES.view).length;
      const model = new TopologyModel();
      const stop = model.connect();
      await vi.advanceTimersByTimeAsync(5000);
      expect(views()).toBe(1);

      const running = model.run({ action: 'install' });
      vm = { kind: 'wsl2', state: 'installing', progress: 0.2 };
      await vi.advanceTimersByTimeAsync(1600);
      expect(model.snapshot().view?.vm.progress).toBe(0.2);
      expect(model.snapshot().busy).toBeUndefined();

      vm = { kind: 'wsl2', state: 'installing', progress: 0.6 };
      vmReply.reject(new TypeError('network'));
      await running;
      expect(model.snapshot().error).toBeUndefined();
      expect(model.snapshot().view?.vm.progress).toBe(0.6);

      vm = { kind: 'wsl2', state: 'stopped', version: '1' };
      await vi.advanceTimersByTimeAsync(1600);
      expect(model.snapshot().view?.vm.state).toBe('stopped');
      const settled = views();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(views()).toBe(settled);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('虚拟机与节点测试只在视图未变时回写，推送之后迟到的响应不覆盖', async () => {
    const vmReply = deferred<Reply>();
    const testReply = deferred<Reply>();
    const bodies: { url: string; body: any }[] = [];
    const view = makeView();
    stubFetch((url, body) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, view);
      bodies.push({ url, body });
      if (url === TOPOLOGY_ROUTES.vm) return vmReply.promise;
      if (url === TOPOLOGY_ROUTES.test) return testReply.promise;
      throw new Error('unexpected ' + url);
    });
    const model = new TopologyModel();
    const stop = model.connect();
    await settle();

    const running = model.run({ action: 'install' });
    expect(model.snapshot().busy).toBe('vm');
    expect(bodies[0]).toMatchObject({ url: TOPOLOGY_ROUTES.vm, body: { action: 'install' } });
    const pushedVm: EngineVmStatus = { kind: 'wsl2', state: 'installing', progress: 0.4 };
    socketMock.emit({ t: 'engine.topology', view: { ...view, vm: pushedVm } });
    vmReply.resolve(reply(200, { kind: 'wsl2', state: 'stopped' }));
    await running;
    expect(model.snapshot().busy).toBeUndefined();
    expect(model.snapshot().view?.vm).toEqual(pushedVm);

    const testing = model.run({ nodeId: 'n-1' });
    expect(model.snapshot().busy).toBe('test');
    const testedNode: TopologyNode = {
      id: 'n-1', name: '东京', protocol: 'ss', address: 'jp.example:443', source: 'manual',
      state: 'ok', latencyMs: 12,
    };
    socketMock.emit({
      t: 'engine.topology',
      view: { ...model.snapshot().view!, nodes: [testedNode, model.snapshot().view!.nodes[1]] },
    });
    testReply.resolve(reply(200, { ...testedNode, latencyMs: 99 }));
    await testing;
    expect(model.snapshot().view?.nodes[0].latencyMs).toBe(12);

    // 测试失败显示错误，且评审打开时不发起独立操作
    stubFetch((url) => {
      if (url === TOPOLOGY_ROUTES.test) return reply(500, { error: { code: 'INTERNAL', message: '测试失败', retryable: true } });
      throw new Error('unexpected ' + url);
    });
    await model.run({ nodeId: 'n-1' });
    expect(model.snapshot().error).toBe('测试失败');
    expect(model.snapshot().busy).toBeUndefined();
    stop();
  });

  it('评审打开时拒绝独立操作，取消后恢复', async () => {
    const fetchFn = stubFetch((url) => {
      if (url === TOPOLOGY_ROUTES.preview) return reply(200, makeImpact());
      throw new Error('不应发起 ' + url);
    });
    const model = new TopologyModel();
    Object.assign(model['state'], { view: makeView() });
    await model.preview({ op: 'subscription.refresh', id: 'sub-1' });
    await model.run({ action: 'start' });
    await model.run({ nodeId: 'n-1' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    model.cancel();
    expect(model.snapshot().review).toBeUndefined();
  });
});

describe('批量修改与确认条件', () => {
  it('previewMany 提交完整 changes，批量标题合并且保留首个无效项', async () => {
    const view = makeView();
    const bodies: any[] = [];
    stubFetch((url, body) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, view);
      if (url === TOPOLOGY_ROUTES.preview) {
        bodies.push(body);
        return reply(200, makeImpact({
          moves: [{ member: { kind: 'account', type: 'claude', accountId: 'a1' }, label: '工作号', from: 'ns-1', to: 'ns-2' }],
        }));
      }
      throw new Error('unexpected ' + url);
    });
    const model = new TopologyModel();
    const stop = model.connect();
    await settle();

    const changes = [
      { op: 'bind' as const, member: { kind: 'account' as const, type: 'claude' as const, accountId: 'a1' }, namespaceId: 'ns-2' },
      { op: 'namespace.rename' as const, id: 'ns-1', name: '新工作' },
    ];
    const review = await model.previewMany(changes);
    expect(bodies[0]).toEqual({ version: 1, changes });
    expect(review?.title).toBe('工作号 → 备用；将 工作 改名为 新工作');
    expect(review?.destructive).toBe(false);
    expect(review?.invalid).toBeUndefined();

    // 批量中任一无效：不请求服务端，标题保留各个操作
    const invalid = await model.previewMany([
      { op: 'namespace.remove', id: 'ns-1' },
      { op: 'bind', member: { kind: 'account', type: 'codex', accountId: 'a2' }, namespaceId: 'ns-2' },
    ]);
    expect(bodies).toHaveLength(1);
    expect(invalid?.title).toBe('删除分组 工作，里面的账号会断网，要重新选网络；锁定号 → 备用');
    expect(invalid?.destructive).toBe(true);
    expect(invalid?.invalid).toBe('共用登录态，不能单独移动');
    stop();
  });

  it('requiresReview 覆盖删除、linked 与非本次直接指定的移动', () => {
    const bind = {
      op: 'bind' as const,
      member: { kind: 'account' as const, type: 'claude' as const, accountId: 'a1' },
      namespaceId: 'ns-2' as const,
    };
    const move = { member: { kind: 'account' as const, type: 'claude' as const, accountId: 'a1' }, label: '工作号', from: 'ns-1', to: 'ns-2' };
    const quiet = { sessions: [], browsers: [], moves: [], warnings: [] };
    expect(requiresReview([bind], quiet)).toBe(false);
    expect(requiresReview([bind], { ...quiet, moves: [move] })).toBe(false);
    expect(requiresReview([bind], { ...quiet, moves: [move], sessions: [{ effect: 'stop', sessionId: 's1', kind: 'cli', type: 'claude', accountId: 'a1', running: true }] })).toBe(true);
    expect(requiresReview([bind], { ...quiet, warnings: ['会暂时断网'] })).toBe(true);
    expect(requiresReview([bind], { ...quiet, blocked: '虚拟机不可用' })).toBe(true);
    expect(requiresReview([bind], { ...quiet, browsers: [{ effect: 'stop', profileId: 'p1', label: '资料', tabs: 1 }] })).toBe(true);
    expect(requiresReview([{ op: 'namespace.remove', id: 'ns-1' }], quiet)).toBe(true);
    expect(requiresReview([bind], { ...quiet, moves: [{ ...move, linked: true }] })).toBe(true);
    const assign = { op: 'assign' as const, member: bind.member, nodeId: 'n-2' };
    expect(requiresReview([assign], { ...quiet, moves: [move] })).toBe(false);
    expect(requiresReview([assign], { ...quiet, moves: [{ ...move, linked: true }] })).toBe(true);
    expect(requiresReview([bind], {
      ...quiet,
      moves: [{ ...move, member: { kind: 'account', type: 'claude', accountId: 'a9' } }],
    })).toBe(true);
  });
});

describe('按账号选节点', () => {
  it('标题写账号和节点；锁定、已是当前设置、目标已删除时不提交', async () => {
    const bodies: any[] = [];
    stubFetch((url, body) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, makeView());
      bodies.push(body);
      return reply(200, makeImpact({ warnings: ['需要确认'] }));
    });
    const model = new TopologyModel();
    const stop = model.connect();
    await settle();
    const member = { kind: 'account' as const, type: 'claude', accountId: 'a1' };
    const review = async (who: TopologyMember, nodeId: string | null) => {
      const r = await model.previewMany([{ op: 'assign', member: who, nodeId }]);
      model.cancel();
      return r;
    };
    expect(await review(member, 'n-2')).toMatchObject({ title: '把“工作号”换到 新加坡' });
    expect((await review(member, null))?.title).toBe('清除“工作号”的网络设置');
    expect(bodies).toHaveLength(2);
    expect((await review(member, 'n-1'))?.invalid).toBe('已经是这个设置');
    expect((await review(lockedMember, 'n-1'))?.invalid).toBe('共用登录态，不能单独移动');
    expect((await review(member, 'gone'))?.invalid).toBeTruthy();
    expect(bodies).toHaveLength(2);
    stop();
  });

  it('改为直连：assign 和 bind 都可以；已直连、锁定、只能直连却选节点时不提交', async () => {
    const view = makeView();
    view.members[1] = { ...view.members[1], namespaceId: DIRECT_NAMESPACE_ID };
    const only: TopologyMember = { kind: 'account', type: 'dsh', accountId: 'd1' };
    view.members.push({ member: only, label: '深度号', groupLabel: 'DeepSeek Harness', namespaceId: null, directOnly: '只能直连', active: 0 });
    const bodies: any[] = [];
    stubFetch((url, body) => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, view);
      bodies.push(body);
      return reply(200, makeImpact({ warnings: ['需要确认'] }));
    });
    const model = new TopologyModel();
    const stop = model.connect();
    await settle();
    const review = async (change: TopologyChange) => {
      const r = await model.previewMany([change]);
      model.cancel();
      return r;
    };
    const work = view.members[0].member;
    expect(await review({ op: 'assign', member: work, direct: true })).toMatchObject({ title: '把“工作号”改为直连' });
    expect(await review({ op: 'bind', member: only, namespaceId: DIRECT_NAMESPACE_ID })).toMatchObject({ title: '深度号 → 直连' });
    expect(bodies).toHaveLength(2);
    expect((await review({ op: 'assign', member: view.members[1].member, direct: true }))?.invalid).toBe('已经是这个设置');
    expect((await review({ op: 'assign', member: lockedMember, direct: true }))?.invalid).toBe('共用登录态，不能单独移动');
    expect((await review({ op: 'assign', member: only, nodeId: 'n-1' }))?.invalid).toBe('只能直连');
    expect((await review({ op: 'bind', member: only, namespaceId: 'ns-1' }))?.invalid).toBe('只能直连');
    expect(bodies).toHaveLength(2);
    stop();
  });

  it('本机框的连线：有在用的直连账号才亮；虚拟机停了只有在本机运行的还亮', () => {
    const on = (patch: Partial<TopologyView['members'][number]>, over: Partial<TopologyView> = {}) => {
      const view = makeView(over);
      view.namespaces.push({ id: DIRECT_NAMESPACE_ID, name: '直连', kind: 'direct', nodeId: null, state: 'ok' });
      view.members = [{ ...view.members[0], namespaceId: DIRECT_NAMESPACE_ID, active: 1, ...patch }];
      const layout = buildLayout(view, 1200, 700, {});
      expect(layout.groups.map(g => g.ns.id)).toEqual(['ns-1', 'ns-2']);
      expect(layout.direct).toHaveLength(1);
      return layout.nativeOn;
    };
    const stopped = { vm: { kind: 'wsl2', state: 'stopped' } as EngineVmStatus };
    expect(on({})).toBe(true);
    expect(on({ active: 0 })).toBe(false);
    expect(on({ namespaceId: null })).toBe(false);
    expect(on({}, stopped)).toBe(false);
    expect(on({ directOnly: '只能直连' }, stopped)).toBe(true);
  });

  it('实例图每个已选直连的账号都有独立接点，只读时也不把未选出口画成直连', () => {
    const view = makeView({ readOnly: true });
    view.namespaces.push({ id: DIRECT_NAMESPACE_ID, name: '直连', kind: 'direct', nodeId: null, state: 'ok' });
    view.members = [DIRECT_NAMESPACE_ID, null, DIRECT_NAMESPACE_ID].map((namespaceId, i) => ({
      ...view.members[0], member: { kind: 'account', type: 'codex', accountId: `a${i}` }, namespaceId,
    }));
    const layout = buildLayout(view, 800, 400, {}, true);
    const ports = layout.pins.filter(pin => pin.color === 'native' && pin.x === layout.ar);
    expect(ports.map(p => p.y).sort()).toEqual(layout.direct.filter(row => row.info.namespaceId).map(row => row.y + row.h / 2).sort());
  });

  it('本机框的线从真正直连的账号引出；都没选网络时不写“直接连接”', () => {
    const at = (ids: (string | null)[], active: number[], readOnly = false) => {
      const view = makeView({ readOnly });
      view.namespaces.push({ id: DIRECT_NAMESPACE_ID, name: '直连', kind: 'direct', nodeId: null, state: 'ok' });
      view.members = ids.map((namespaceId, i) => ({
        ...view.members[0], member: { kind: 'account', type: 'codex', accountId: `x${i}` }, namespaceId, active: active[i],
      }));
      const layout = buildLayout(view, 1200, 700, {});
      const row = layout.direct.find(item => item.y + item.h / 2 === layout.directCy);
      return { from: row?.info.member.kind === 'account' ? row.info.member.accountId : undefined, text: layout.directText };
    };
    expect(at([null, DIRECT_NAMESPACE_ID, DIRECT_NAMESPACE_ID], [1, 0, 1])).toEqual({ from: 'x2', text: true });
    expect(at([null, DIRECT_NAMESPACE_ID], [1, 0])).toEqual({ from: 'x1', text: true });
    expect(at([null], [1]).text).toBe(false);
    expect(at([null, null], [0, 1], true)).toEqual({ from: 'x1', text: true });
  });

  it('plainText 换掉内部说法', () => {
    expect(plainText('请先断开 Namespace 接线')).not.toMatch(/Namespace|接线/);
    expect(plainText('解除后该账号将无法联网')).toBe('不使用节点后该账号将无法联网');
    expect(plainText('连接超时')).toBe('连接超时');
  });

  it('批量测速中一个请求失败就停下并报错', async () => {
    const view = makeView();
    view.nodes = Array.from({ length: 8 }, (_, i) => ({ ...view.nodes[0], id: `m-${i}` }));
    let tests = 0;
    stubFetch(url => {
      if (url === TOPOLOGY_ROUTES.view) return reply(200, view);
      tests++;
      return reply(503, { error: { code: 'INTERNAL', message: '虚拟机没有运行' } });
    });
    const model = new TopologyModel();
    const stop = model.connect();
    await settle();
    await model.testNodes(view.nodes.map(n => n.id));
    expect(tests).toBe(3);
    expect(model.snapshot()).toMatchObject({ testing: undefined, error: '虚拟机没有运行' });
    stop();
  });
});
