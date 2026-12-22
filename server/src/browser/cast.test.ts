import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { CdpConn } from './cdpConn.js';
import { Cast } from './cast.js';

describe('Cast 推流与不可见原生界面处理', () => {
  let cdpWss: WebSocketServer;
  let clientWss: WebSocketServer;
  let cdpConn: CdpConn;
  let serverSent: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }>;
  let cdpSocket: WebSocket | null = null;
  let evalHandler: ((expr: string) => unknown) | null = null;
  let attachHandler: ((target: string) => Promise<string>) | undefined;
  let mouseDelay = 0;
  let evalDelayMs = 0;
  let evalGate: (() => Promise<void>) | null = null;
  let evalHang = false;
  let cast: Cast;
  let panelSizes: Array<{ width: number; height: number }>;
  let panelGoneCount: number;
  let frameViewports: Array<{ width: number; height: number }>;

  beforeEach(async () => {
    serverSent = [];
    attachHandler = undefined;
    mouseDelay = 0;
    evalHandler = null;
    evalDelayMs = 0;
    evalGate = null;
    evalHang = false;
    panelSizes = [];
    panelGoneCount = 0;
    frameViewports = [];
    cdpWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => cdpWss.once('listening', r));
    cdpWss.on('connection', (ws) => {
      cdpSocket = ws;
      ws.on('message', async (data) => {
        const m = JSON.parse(String(data)) as { id: number; method: string; params?: Record<string, unknown>; sessionId?: string };
        serverSent.push({ method: m.method, params: m.params, sessionId: m.sessionId });
        if (m.method === 'Input.dispatchMouseEvent' && mouseDelay) await new Promise(r => setTimeout(r, mouseDelay));
        if (m.method === 'Runtime.evaluate' && evalDelayMs) await new Promise((r) => setTimeout(r, evalDelayMs));
        if (m.method === 'Runtime.evaluate' && evalGate) await evalGate();
        if (m.method === 'Target.getTargets') {
          ws.send(JSON.stringify({
            id: m.id,
            result: { targetInfos: [{ targetId: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', type: 'page', url: 'https://example.com', title: 'Ex' }] },
          }));
        } else if (m.method === 'Target.attachToTarget') {
          ws.send(JSON.stringify({ id: m.id, result: { sessionId: attachHandler ? await attachHandler(String(m.params?.targetId)) : m.params?.targetId === 'B'.repeat(32) ? 'S2' : 'S1' } }));
        } else if (m.method === 'Runtime.evaluate' && evalHang) {
          // 模拟页面卡住：不回应
        } else if (m.method === 'Runtime.evaluate' && evalHandler) {
          ws.send(JSON.stringify({ id: m.id, result: { result: { value: evalHandler(String(m.params?.expression ?? '')) } } }));
        } else {
          ws.send(JSON.stringify({ id: m.id, result: {} }));
        }
      });
    });

    clientWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => clientWss.once('listening', r));

    cdpConn = await CdpConn.connect(`ws://127.0.0.1:${(cdpWss.address() as AddressInfo).port}/devtools/browser/cast`);
    cast = new Cast({
      keepaliveTargetId: () => null,
      isHiddenTarget: () => false,
      shouldInterceptFiles: () => true,
      consumeUploadFiles: () => ['C:/tmp/a.txt'],
      cleanupUpload: () => {},
      onPanelSize: (width, height) => panelSizes.push({ width, height }),
      onPanelGone: () => { panelGoneCount++; },
      onFrameViewport: (width, height) => frameViewports.push({ width, height }),
    });
    await cast.bind(cdpConn);
  });

  afterEach(async () => {
    cast.closeAllClients();
    cast.unbind();
    cdpConn.close();
    await new Promise<void>((r) => clientWss.close(() => r()));
    await new Promise<void>((r) => cdpWss.close(() => r()));
  });

  async function connectViewer(view: 'full' | 'state') {
    const msgs: Record<string, unknown>[] = [];
    const serverReady = new Promise<WebSocket>((resolve) => clientWss.once('connection', resolve));
    const client = new WebSocket(`ws://127.0.0.1:${(clientWss.address() as AddressInfo).port}`);
    client.on('message', (d) => msgs.push(JSON.parse(String(d))));
    const [serverSide] = await Promise.all([serverReady, new Promise<void>((r) => client.once('open', r))]);
    cast.addClient(serverSide, view);
    await new Promise((r) => setTimeout(r, 30));
    return { client, msgs, serverSide };
  }

  it('悬停共享附着，切页后迟到的会话全部关闭，最终会话继续处理 Fetch', async () => {
    const { msgs } = await connectViewer('full');
    const sessions = new Map<string, string>();
    for (let i = 0; i < 15; i++) {
      let release!: () => void;
      let started!: () => void;
      const blocked = new Promise<void>(resolve => { release = resolve; });
      const attaching = new Promise<void>(resolve => { started = resolve; });
      attachHandler = async target => {
        const sid = 'sid' + sessions.size;
        sessions.set(sid, target);
        if (target === 'slow' + i) {
          started();
          await blocked;
        }
        return sid;
      };
      const slow = cast.setTarget('slow' + i);
      await attaching;
      const hover = cast.hover(1, 1);
      await cast.setTarget('final' + i);
      release();
      await Promise.all([slow, hover]);
    }
    expect(sessions.size).toBe(30);
    const detached = () => serverSent.filter(m => m.method === 'Target.detachFromTarget').map(m => m.params?.sessionId);
    const live = [...sessions.keys()].filter(sid => !detached().includes(sid));
    expect(live).toEqual(['sid29']);
    expect(sessions.get(live[0]!)).toBe('final14');
    for (const sid of detached()) expect(serverSent.some(m => m.method === 'Fetch.disable' && m.sessionId === sid)).toBe(true);
    for (const method of ['Fetch.requestPaused', 'Fetch.authRequired']) {
      cdpSocket!.send(JSON.stringify({ method, sessionId: live[0], params: { requestId: 'req' } }));
    }
    await vi.waitFor(() => {
      expect(serverSent.some(m => m.method === 'Fetch.continueRequest' && m.sessionId === live[0])).toBe(true);
      expect(msgs.some(m => m.type === 'cosyee_auth')).toBe(true);
    });
    cast.unbind();
    await vi.waitFor(() => expect(detached()).toContain(live[0]));
  });

  it('解绑后迟到的附着只在原连接清理，不接管新连接', async () => {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const attaching = new Promise<void>(resolve => { started = resolve; });
    attachHandler = async target => {
      if (target !== 'slow') return 'new';
      started();
      await blocked;
      return 'late';
    };
    const slow = cast.setTarget('slow');
    await attaching;
    const next = await CdpConn.connect('ws://127.0.0.1:' + (cdpWss.address() as AddressInfo).port);
    const detach = vi.spyOn(cdpConn, 'send');
    try {
      await cast.bind(next);
      release();
      await slow;
      expect(detach).toHaveBeenCalledWith('Fetch.disable', {}, 'late');
      expect(detach).toHaveBeenCalledWith('Target.detachFromTarget', { sessionId: 'late' });
      expect(cast['sessionId']).toBe('new');
    } finally {
      release();
      cast.unbind();
      next.close();
      detach.mockRestore();
    }
  });

  it('慢面板移动不阻塞其他面板，断开丢弃积压，同面板按序合并移动', async () => {
    const a = await connectViewer('full');
    const b = await connectViewer('full');
    const send = (ws: WebSocket, event: Record<string, unknown>) =>
      ws.send(JSON.stringify({ type: 'input_mouse', y: 1, ...event }));
    const dispatched = () => serverSent
      .filter(m => m.method === 'Input.dispatchMouseEvent')
      .map(m => ({ type: m.params?.type, x: m.params?.x }));
    const holdEval = () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      evalGate = () => gate;
      return release;
    };
    // 同连接消息保序：用 panel_size 回调确认此前的鼠标消息都已处理入队
    const markProcessed = async (ws: WebSocket, width: number) => {
      const before = panelSizes.length;
      ws.send(JSON.stringify({ type: 'panel_size', width, height: 100, dpr: 1 }));
      await vi.waitFor(() => expect(panelSizes.length).toBeGreaterThan(before));
    };

    // 左键按下会先 await 下拉框探测；探测卡住期间，后续移动入队并只保留最新一个
    const releaseA = holdEval();
    send(a.client, { eventType: 'mousePressed', button: 'left', x: 0 });
    for (let i = 1; i <= 10; i++) send(a.client, { eventType: 'mouseMoved', x: i });
    await markProcessed(a.client, 500);
    // 慢面板未放行时，另一个面板的事件照常派发
    send(b.client, { eventType: 'mousePressed', x: 40 });
    send(b.client, { eventType: 'mouseReleased', x: 41 });
    await vi.waitFor(() => expect(dispatched()).toEqual([
      { type: 'mousePressed', x: 40 },
      { type: 'mouseReleased', x: 41 },
    ]));
    releaseA();
    await vi.waitFor(() => expect(dispatched()).toEqual([
      { type: 'mousePressed', x: 40 },
      { type: 'mouseReleased', x: 41 },
      { type: 'mousePressed', x: 0 },
      { type: 'mouseMoved', x: 10 },
    ]));

    // 断开时丢弃积压：探测未回包前关闭连接，放行后不再派发按下/移动
    const releaseDrop = holdEval();
    send(a.client, { eventType: 'mousePressed', button: 'left', x: 20 });
    for (let i = 21; i <= 29; i++) send(a.client, { eventType: 'mouseMoved', x: i });
    await markProcessed(a.client, 501);
    a.client.close();
    await vi.waitFor(() => expect(cast['clients'].has(a.serverSide)).toBe(false));
    releaseDrop();
    await new Promise((r) => setTimeout(r, 50));
    expect(dispatched()).toEqual([
      { type: 'mousePressed', x: 40 },
      { type: 'mouseReleased', x: 41 },
      { type: 'mousePressed', x: 0 },
      { type: 'mouseMoved', x: 10 },
    ]);

    // 流水发送下最终派发顺序不乱序，合并保留的最后一个移动坐标正确
    const beforeTail = dispatched().length;
    for (let i = 50; i < 80; i++) send(b.client, { eventType: 'mouseMoved', x: i });
    send(b.client, { eventType: 'mousePressed', x: 80 });
    send(b.client, { eventType: 'mouseWheel', x: 81 });
    send(b.client, { eventType: 'mouseReleased', x: 82 });
    await vi.waitFor(() => expect(dispatched().some(e => e.x === 82)).toBe(true));
    const tail = dispatched().slice(beforeTail);
    const moves = tail.filter(e => e.type === 'mouseMoved').map(e => e.x as number);
    expect(moves.length).toBeGreaterThan(0);
    expect(moves.at(-1)).toBe(79);
    expect(moves).toEqual([...moves].sort((x, y) => x - y));
    expect(tail.slice(-3)).toEqual([
      { type: 'mousePressed', x: 80 },
      { type: 'mouseWheel', x: 81 },
      { type: 'mouseReleased', x: 82 },
    ]);
  });

  it('模拟只发给推流会话，切页签重设，清除后不再重设', async () => {
    const size = { width: 830, height: 2500 };
    await cast.setViewportOverride(size);
    await cast.setTarget('B'.repeat(32));
    const overrides = () => serverSent.filter((m) => m.method === 'Emulation.setDeviceMetricsOverride');
    expect(overrides()).toEqual(['S1', 'S2'].map((sessionId) => ({
      method: 'Emulation.setDeviceMetricsOverride', sessionId,
      params: { ...size, deviceScaleFactor: 0, mobile: false },
    })));
    await cast.setViewportOverride(null);
    expect(serverSent).toContainEqual({ method: 'Emulation.clearDeviceMetricsOverride', sessionId: 'S2', params: undefined });
    await cast.setTarget(null);
    expect(overrides()).toHaveLength(2);
  });

  it('view=state 不开启 Page.startScreencast，只收 tabs 等状态消息', async () => {
    const { client, msgs } = await connectViewer('state');
    expect(serverSent.some((x) => x.method === 'Page.startScreencast')).toBe(false);
    expect(msgs.some((m) => m.type === 'tabs')).toBe(true);
    client.close();
  });

  it('view=full 开启 Page.startScreencast 与 Fetch.enable，并处理 dialog / fileChooser / auth / input_text', async () => {
    const { client, msgs } = await connectViewer('full');
    expect(serverSent.some((x) => x.method === 'Page.startScreencast')).toBe(true);
    expect(serverSent.some((x) => x.method === 'Fetch.enable')).toBe(true);

    // 1. 触发 javascriptDialogOpening → 前端收到 cosyee_dialog → 回 answer_dialog
    cdpSocket!.send(JSON.stringify({
      method: 'Page.javascriptDialogOpening',
      sessionId: 'S1',
      params: { type: 'confirm', message: 'Are you sure?', defaultPrompt: '' },
    }));
    await new Promise((r) => setTimeout(r, 30));
    const dlg = msgs.find((m) => m.type === 'cosyee_dialog') as { id: string; message: string } | undefined;
    expect(dlg?.message).toBe('Are you sure?');

    client.send(JSON.stringify({ type: 'answer_dialog', id: dlg!.id, accept: true }));
    await new Promise((r) => setTimeout(r, 30));
    expect(serverSent.some((x) => x.method === 'Page.handleJavaScriptDialog' && x.params?.accept === true)).toBe(true);

    // 2. 触发 fileChooserOpened → 前端收到 cosyee_file → 回 answer_file{done:true}
    cdpSocket!.send(JSON.stringify({
      method: 'Page.fileChooserOpened',
      sessionId: 'S1',
      params: { backendNodeId: 77, mode: 'selectSingle' },
    }));
    await new Promise((r) => setTimeout(r, 30));
    const fc = msgs.find((m) => m.type === 'cosyee_file') as { id: string } | undefined;
    expect(fc).toBeTruthy();

    client.send(JSON.stringify({ type: 'answer_file', id: fc!.id, done: true }));
    await new Promise((r) => setTimeout(r, 30));
    expect(serverSent.some((x) => x.method === 'DOM.setFileInputFiles')).toBe(true);

    // 3. input_text → Input.insertText
    client.send(JSON.stringify({ type: 'input_text', text: '你好' }));
    await new Promise((r) => setTimeout(r, 30));
    expect(serverSent.some((x) => x.method === 'Input.insertText' && x.params?.text === '你好')).toBe(true);

    client.close();
  });

  it('answer_select 单选在前面有 disabled 项时跳过禁用项计数，选禁用项直接 dismiss 不提交', async () => {
    const options = [
      { label: '禁用0', disabled: true, selected: false },
      { label: '可用1', disabled: false, selected: true },
      { label: '禁用2', disabled: true, selected: false },
      { label: '可用3', disabled: false, selected: false },
      { label: '可用4', disabled: false, selected: false },
    ];
    evalHandler = (expr) => {
      if (expr.includes('getBoundingClientRect')) {
        return { rect: { x: 10, y: 20, w: 120, h: 30 }, options, selectedIndex: 1, multiple: false };
      }
      if (expr.includes('sel.focus()')) {
        return 1;
      }
      return true;
    };

    const { client, msgs } = await connectViewer('full');

    const triggerSelect = async () => {
      const before = msgs.length;
      client.send(JSON.stringify({ type: 'input_mouse', eventType: 'mousePressed', x: 50, y: 30, button: 'left' }));
      await new Promise((r) => setTimeout(r, 40));
      const sel = msgs.slice(before).find((m) => m.type === 'cosyee_select') as { id: string } | undefined;
      expect(sel).toBeTruthy();
      return sel!.id;
    };

    // 1. 选 index=3（前面有禁用0、可用1、禁用2）：Home 落在可用1，只需 1 次 ArrowDown + Enter
    const id1 = await triggerSelect();
    const sentBefore1 = serverSent.length;
    client.send(JSON.stringify({ type: 'answer_select', id: id1, index: 3 }));
    await new Promise((r) => setTimeout(r, 40));
    const keys1 = serverSent
      .slice(sentBefore1)
      .filter((x) => x.method === 'Input.dispatchKeyEvent' && x.params?.type === 'keyDown')
      .map((x) => x.params?.key);
    expect(keys1).toEqual(['Home', 'ArrowDown', 'Enter']);
    expect(msgs.some((m) => m.type === 'cosyee_dismiss' && m.id === id1)).toBe(true);

    // 2. 选 index=1（第一个可用项，前面有禁用0）：Home 即命中，0 次 ArrowDown
    const id2 = await triggerSelect();
    const sentBefore2 = serverSent.length;
    client.send(JSON.stringify({ type: 'answer_select', id: id2, index: 1 }));
    await new Promise((r) => setTimeout(r, 40));
    const keys2 = serverSent
      .slice(sentBefore2)
      .filter((x) => x.method === 'Input.dispatchKeyEvent' && x.params?.type === 'keyDown')
      .map((x) => x.params?.key);
    expect(keys2).toEqual(['Home', 'Enter']);
    expect(msgs.some((m) => m.type === 'cosyee_dismiss' && m.id === id2)).toBe(true);

    // 3. 选禁用项 index=2：不发按键、不调 Runtime.evaluate，直接 dismiss
    const id3 = await triggerSelect();
    const sentBefore3 = serverSent.length;
    client.send(JSON.stringify({ type: 'answer_select', id: id3, index: 2 }));
    await new Promise((r) => setTimeout(r, 40));
    const after3 = serverSent.slice(sentBefore3);
    expect(after3.some((x) => x.method === 'Input.dispatchKeyEvent')).toBe(false);
    expect(after3.some((x) => x.method === 'Runtime.evaluate')).toBe(false);
    expect(msgs.some((m) => m.type === 'cosyee_dismiss' && m.id === id3)).toBe(true);

    client.close();
  });

  it('state 客户端发 panel_size 无效；full 客户端上报触发 onPanelSize，最后一个 full 断开触发 onPanelGone', async () => {
    const stateConn = await connectViewer('state');
    stateConn.client.send(JSON.stringify({ type: 'panel_size', width: 420, height: 800 }));
    await new Promise((r) => setTimeout(r, 30));
    expect(panelSizes).toEqual([]);

    const full1 = await connectViewer('full');
    const full2 = await connectViewer('full');

    // 小于 100 忽略
    full1.client.send(JSON.stringify({ type: 'panel_size', width: 80, height: 800 }));
    // 合法尺寸触发回调（四舍五入）
    full1.client.send(JSON.stringify({ type: 'panel_size', width: 420.4, height: 810.6 }));
    await new Promise((r) => setTimeout(r, 30));
    expect(panelSizes).toEqual([{ width: 420, height: 811 }]);

    // screencast 帧记录 lastFrameViewport 并回调 onFrameViewport
    cdpSocket!.send(JSON.stringify({
      method: 'Page.screencastFrame',
      sessionId: 'S1',
      params: { sessionId: 1, data: '', metadata: { deviceWidth: 484, deviceHeight: 811 } },
    }));
    await new Promise((r) => setTimeout(r, 30));
    expect(cast.lastFrameViewport()).toEqual({ width: 484, height: 811 });
    expect(frameViewports).toEqual([{ width: 484, height: 811 }]);

    // 断开第一个 full：还有另一个 full，不触发 onPanelGone
    full1.client.close();
    await new Promise((r) => setTimeout(r, 30));
    expect(panelGoneCount).toBe(0);

    // 断开最后一个 full：触发 onPanelGone（即使 state 还在）
    full2.client.close();
    await new Promise((r) => setTimeout(r, 30));
    expect(panelGoneCount).toBe(1);

    // 断开 state 不重复触发 onPanelGone
    stateConn.client.close();
    await new Promise((r) => setTimeout(r, 30));
    expect(panelGoneCount).toBe(1);
  });
  it('cast_visible：全部隐藏时停截屏、不推帧，Fetch 与弹层照常；任一可见即恢复', async () => {
    const a = await connectViewer('full');
    const b = await connectViewer('full');
    const count = (method: string) => serverSent.filter((x) => x.method === method).length;
    const frame = (n: number) => cdpSocket!.send(JSON.stringify({
      method: 'Page.screencastFrame', sessionId: 'S1',
      params: { sessionId: n, data: 'x', metadata: { deviceWidth: 800, deviceHeight: 600 } },
    }));
    expect(count('Page.startScreencast')).toBe(1);
    expect(serverSent.find((x) => x.method === 'Page.startScreencast')?.params?.quality).toBe(70);

    // 只隐藏一个：仍在推流，但帧只发给可见的那个
    a.client.send(JSON.stringify({ type: 'cast_visible', visible: false }));
    await new Promise((r) => setTimeout(r, 30));
    expect(count('Page.stopScreencast')).toBe(0);
    expect(cast.visibleFullViewerCount()).toBe(1);
    frame(1);
    await new Promise((r) => setTimeout(r, 30));
    expect(a.msgs.some((m) => m.type === 'frame')).toBe(false);
    expect(b.msgs.some((m) => m.type === 'frame')).toBe(true);

    // 全部隐藏：停截屏，Fetch 不关；迟到的帧直接 ack 不转发
    b.client.send(JSON.stringify({ type: 'cast_visible', visible: false }));
    await new Promise((r) => setTimeout(r, 30));
    expect(count('Page.stopScreencast')).toBe(1);
    expect(count('Fetch.disable')).toBe(0);
    expect(cast.fullViewerCount()).toBe(2);
    const framesBefore = b.msgs.filter((m) => m.type === 'frame').length;
    frame(2);
    await new Promise((r) => setTimeout(r, 30));
    expect(b.msgs.filter((m) => m.type === 'frame').length).toBe(framesBefore);
    expect(serverSent.some((x) => x.method === 'Page.screencastFrameAck' && x.params?.sessionId === 2)).toBe(true);

    // 隐藏期间弹层仍发给客户端
    cdpSocket!.send(JSON.stringify({
      method: 'Page.javascriptDialogOpening', sessionId: 'S1',
      params: { type: 'alert', message: '隐藏也要收到', defaultPrompt: '' },
    }));
    await new Promise((r) => setTimeout(r, 30));
    expect(a.msgs.some((m) => m.type === 'cosyee_dialog')).toBe(true);
    expect(b.msgs.some((m) => m.type === 'cosyee_dialog')).toBe(true);

    // 重复上报隐藏不重复发命令；回到可见立即恢复
    b.client.send(JSON.stringify({ type: 'cast_visible', visible: false }));
    a.client.send(JSON.stringify({ type: 'cast_visible', visible: true }));
    await new Promise((r) => setTimeout(r, 30));
    expect(count('Page.stopScreencast')).toBe(1);
    expect(count('Page.startScreencast')).toBe(2);

    // 隐藏后断开最后一个可见的：停截屏
    a.client.close();
    await new Promise((r) => setTimeout(r, 30));
    expect(count('Page.stopScreencast')).toBe(2);
    b.client.close();
  });

  it('截屏按可见面板尺寸 × dpr（上限 2）限宽高，变化超过 10% 才重启', async () => {
    const v = await connectViewer('full');
    const starts = () => serverSent.filter((x) => x.method === 'Page.startScreencast');
    expect(starts()[0]?.params).toEqual({ format: 'jpeg', quality: 70, everyNthFrame: 1 });

    v.client.send(JSON.stringify({ type: 'panel_size', width: 800, height: 600, dpr: 3 }));
    await new Promise((r) => setTimeout(r, 30));
    expect(starts()).toHaveLength(2);
    expect(starts()[1]?.params).toMatchObject({ maxWidth: 1600, maxHeight: 1200, quality: 70 });

    // 5% 以内不重启
    v.client.send(JSON.stringify({ type: 'panel_size', width: 830, height: 610, dpr: 2 }));
    await new Promise((r) => setTimeout(r, 30));
    expect(starts()).toHaveLength(2);

    v.client.send(JSON.stringify({ type: 'panel_size', width: 1200, height: 610, dpr: 1 }));
    await new Promise((r) => setTimeout(r, 30));
    expect(starts()).toHaveLength(3);
    expect(starts()[2]?.params).toMatchObject({ maxWidth: 1200, maxHeight: 610 });
    // B04 两个面板分别贡献最大宽和最大高
    const other = await connectViewer('full');
    other.client.send(JSON.stringify({ type: 'panel_size', width: 600, height: 900 }));
    await vi.waitFor(() => expect(starts()[3]?.params).toMatchObject({ maxWidth: 1200, maxHeight: 900 }));
    other.client.close();
    v.client.close();
  });

  it('select 探测超过 150ms 不等，按普通点击派发', async () => {
    const v = await connectViewer('full');
    evalHang = true;
    v.client.send(JSON.stringify({ type: 'input_mouse', eventType: 'mousePressed', x: 10, y: 10, button: 'left', clickCount: 1 }));
    await new Promise((r) => setTimeout(r, 60));
    expect(serverSent.some((x) => x.method === 'Input.dispatchMouseEvent')).toBe(false);
    await new Promise((r) => setTimeout(r, 200));
    expect(serverSent.some((x) => x.method === 'Input.dispatchMouseEvent' && x.params?.type === 'mousePressed')).toBe(true);
    expect(v.msgs.some((m) => m.type === 'cosyee_select')).toBe(false);
    v.client.close();
  });

  it('B01 慢探测保持按下松开顺序', async () => {
    const { client } = await connectViewer('full');
    evalDelayMs = 20;
    for (const eventType of ['mousePressed', 'mouseReleased']) {
      client.send(JSON.stringify({ type: 'input_mouse', eventType, button: 'left', x: 1, y: 2 }));
    }
    await new Promise((r) => setTimeout(r, 100));
    expect(serverSent.filter((m) => m.method === 'Input.dispatchMouseEvent').map((m) => m.params?.type))
      .toEqual(['mousePressed', 'mouseReleased']);
  });

  it('B05 接受 8001 个双码元表情', async () => {
    const { client } = await connectViewer('full');
    client.send(JSON.stringify({ type: 'input_text', text: '😀'.repeat(8001) }));
    await new Promise((r) => setTimeout(r, 50));
    expect(serverSent.some((m) => m.method === 'Input.insertText')).toBe(true);
  });

  it('B08 仅新 full 连接补收当前弹窗', async () => {
    const first = await connectViewer('full');
    cdpSocket!.send(JSON.stringify({
      method: 'Page.javascriptDialogOpening', sessionId: 'S1',
      params: { type: 'prompt', message: 'Name?', defaultPrompt: 'A' },
    }));
    await new Promise((r) => setTimeout(r, 30));
    const next = await connectViewer('full');
    const dialogs = (v: typeof first) => v.msgs.filter((m) => m.type === 'cosyee_dialog');
    expect(dialogs(first)).toHaveLength(1);
    expect(dialogs(next)).toEqual(dialogs(first));
    await cast.setTarget('B'.repeat(32));
    expect(dialogs(await connectViewer('full'))).toEqual([]);
  });

  function frame(sessionId: number) {
    cdpSocket!.send(JSON.stringify({
      method: 'Page.screencastFrame', sessionId: 'S1', params: { sessionId, data: String(sessionId) },
    }));
  }

  it('B03 先确认旧帧，精确匹配 seq，切页丢弃旧确认', async () => {
    const { client, msgs } = await connectViewer('full');
    const acks = () => serverSent.filter((m) => m.method === 'Page.screencastFrameAck').map((m) => m.params?.sessionId);
    const frames = () => msgs.filter((m) => m.type === 'frame');
    const ack = async (seq: unknown) => {
      client.send(JSON.stringify({ type: 'ack', seq }));
      await new Promise((r) => setTimeout(r, 30));
    };
    frame(41);
    frame(42);
    await new Promise((r) => setTimeout(r, 40));
    expect(acks()).toEqual([41]);
    expect(frames()[0].gen).toEqual(expect.any(Number));
    await ack(frames()[0].seq);
    await ack(undefined);
    expect(acks()).toEqual([41]);
    await ack(frames()[1].seq);
    expect(acks()).toEqual([41, 42]);
    frame(43);
    await new Promise((r) => setTimeout(r, 40));
    await cast.setTarget('B'.repeat(32));
    await ack(frames()[2].seq);
    expect(acks()).toEqual([41, 42]);
  });

  it('B02 慢端只保留最新待发帧，快端继续收帧', async () => {
    const slow = await connectViewer('full');
    const fast = await connectViewer('full');
    const sent: string[] = [];
    const callbacks: Array<() => void> = [];
    vi.spyOn(slow.serverSide, 'send').mockImplementation((raw, cb: unknown) => {
      sent.push(JSON.parse(String(raw)).data);
      callbacks.push(cb as () => void);
    });
    for (const n of [1, 2, 3]) {
      frame(n);
      await vi.waitFor(() => expect(fast.msgs.filter((m) => m.type === 'frame')).toHaveLength(n));
    }
    expect(sent).toEqual(['1']);
    callbacks[0]();
    expect(sent).toEqual(['1', '3']);
    frame(4);
    slow.client.send(JSON.stringify({ type: 'cast_visible', visible: false }));
    await vi.waitFor(() => expect(cast.visibleFullViewerCount()).toBe(1));
    callbacks[1]();
    expect(sent).toEqual(['1', '3']);
  });

  it('发送积压超过阈值时丢弃画面帧，不关闭连接；积压回落后新帧继续发送', () => {
    const sent: string[] = [];
    const fake = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 5 * 1024 * 1024,
      send: vi.fn((raw: string, cb?: (err?: Error) => void) => {
        sent.push(raw);
        cb?.();
      }),
    };
    const anyCast = cast as unknown as {
      clients: Map<unknown, string>;
      frameSlots: Map<unknown, { sending: boolean; pending: string | null }>;
      broadcastFrame(msg: unknown): void;
    };
    anyCast.clients.set(fake, 'full');
    try {
      anyCast.broadcastFrame({ type: 'frame', data: 'blocked' });
      expect(fake.send).not.toHaveBeenCalled();
      expect(anyCast.frameSlots.get(fake)).toEqual({ sending: false, pending: null });

      fake.bufferedAmount = 0;
      anyCast.broadcastFrame({ type: 'frame', data: 'ok' });
      expect(fake.send).toHaveBeenCalledTimes(1);
      expect(sent.map((raw) => JSON.parse(raw).data)).toEqual(['ok']);
      expect(anyCast.frameSlots.get(fake)).toEqual({ sending: false, pending: null });
    } finally {
      anyCast.clients.delete(fake);
      anyCast.frameSlots.delete(fake);
    }
  });

  it('B06 可见性探测单飞，恢复可见立即刷新', async () => {
    const { client } = await connectViewer('full');
    cdpSocket!.send(JSON.stringify({
      method: 'Target.targetCreated',
      params: { targetInfo: { type: 'page', targetId: 'B'.repeat(32) } },
    }));
    evalDelayMs = 80;
    evalHandler = () => 'visible';
    const probes = () => serverSent.filter((m) => m.params?.expression === 'document.visibilityState');
    for (let i = 0; i < 2; i++) {
      cdpSocket!.send(JSON.stringify({
        method: 'Page.screencastVisibilityChanged', sessionId: 'S1', params: { visible: false },
      }));
    }
    await new Promise((r) => setTimeout(r, 150));
    expect(probes()).toHaveLength(1);
    for (const visible of [false, true]) client.send(JSON.stringify({ type: 'cast_visible', visible }));
    await vi.waitFor(() => expect(probes()).toHaveLength(2), { timeout: 400 });
  });
});
