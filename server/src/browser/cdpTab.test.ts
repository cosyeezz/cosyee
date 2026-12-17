import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import { cdpCall, isBackgroundTarget, listBackgroundTargetIds, withBackgroundTab } from './cdpTab.js';
import { filterStreamTabsMessage } from './manager.js';

interface Req {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

type Handler = (msg: Req, ws: WebSocket) => void;

describe('cdpTab', () => {
  let wss: WebSocketServer | null = null;
  afterEach(async () => {
    vi.unstubAllGlobals();
    if (wss) {
      await new Promise<void>((r) => wss!.close(() => r()));
      wss = null;
    }
  });

  const serve = async (handler: Handler) => {
    const seen: Req[] = [];
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss!.once('listening', () => r()));
    wss.on('connection', (ws) => {
      ws.on('message', (d) => {
        const msg = JSON.parse(String(d)) as Req;
        seen.push(msg);
        handler(msg, ws);
      });
    });
    return {
      url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/devtools/browser/test`,
      seen,
    };
  };

  it.each(['不支持', '协议不可读', '忽略参数', '创建失败', '导航失败', '断连', '取消', '超时', '成功'])(
    '隐藏核验页：%s', async mode => {
      const protocol = vi.fn(async () => Response.json({ domains: [{
        domain: 'Target', commands: [{ name: 'createTarget', parameters: mode === '不支持' ? [] : [
          { name: 'hidden', type: 'boolean' },
        ] }],
      }] }));
      if (mode === '协议不可读') protocol.mockRejectedValueOnce(new Error('offline'));
      vi.stubGlobal('fetch', protocol);
      const controller = new AbortController();
      const { url, seen } = await serve((m, ws) => {
        const reply = (result: object) => ws.send(JSON.stringify({ id: m.id, result }));
        const fail = (message: string) => ws.send(JSON.stringify({ id: m.id, error: { message } }));
        switch (m.method) {
          case 'Target.createTarget':
            return mode === '创建失败' ? fail('unsupported') : reply({ targetId: 'hidden' });
          case 'Browser.getWindowForTarget':
            return mode === '忽略参数' ? reply({ windowId: 1 }) : fail('Browser window not found');
          case 'Target.attachToTarget': return reply({ sessionId: 'session' });
          case 'Page.navigate':
            if (mode === '导航失败') return reply({ errorText: 'failed' });
            if (mode === '断连') return ws.close();
            if (mode === '取消') return controller.abort();
            if (mode === '超时') return;
            reply({ frameId: 'main' });
            return ws.send(JSON.stringify({ method: 'Page.loadEventFired', sessionId: 'session' }));
          default: return reply({});
        }
      });
      const result = withBackgroundTab(url, 'about:blank', async () => listBackgroundTargetIds(url), {
        hidden: true, dwellMs: [0, 0], signal: controller.signal, timeoutMs: mode === '超时' ? 300 : 3000,
      });
      if (mode === '成功') await expect(result).resolves.toEqual(['hidden']);
      else await expect(result).rejects.toThrow();
      expect(protocol).toHaveBeenCalledWith(new URL('/json/protocol', url.replace('ws:', 'http:')), expect.anything());
      expect(listBackgroundTargetIds(url)).toEqual([]);
      if (mode === '不支持' || mode === '协议不可读') return expect(seen).toEqual([]);
      expect(seen.filter(m => m.method === 'Target.createTarget').map(m => m.params))
        .toEqual([{ url: 'about:blank', hidden: true, background: true }]);
      if (mode === '忽略参数') expect(seen.some(m => m.method === 'Page.navigate')).toBe(false);
      if (mode !== '创建失败' && mode !== '断连') {
        expect(seen.at(-1)).toMatchObject({ method: 'Target.closeTarget', params: { targetId: 'hidden' } });
      }
    },
  );

  it('完整流程：创建后台标签 → attach → 导航 → 读取数据与响应 → 关闭标签，且不激活标签', async () => {
    let tidCounter = 0;
    const s = await serve((m, ws) => {
      if (m.method === 'Target.createTarget') {
        ws.send(JSON.stringify({ id: m.id, result: { targetId: `BG_${++tidCounter}` } }));
      } else if (m.method === 'Target.attachToTarget') {
        ws.send(JSON.stringify({ id: m.id, result: { sessionId: 'S_BG' } }));
      } else if (m.method === 'Network.enable' || m.method === 'Page.enable' || m.method === 'Runtime.enable') {
        ws.send(JSON.stringify({ id: m.id, result: {} }));
      } else if (m.method === 'Page.navigate') {
        ws.send(JSON.stringify({ id: m.id, result: { frameId: 'F_MAIN' } }));
        // 推送主文档响应 + API 响应（base64）+ 静态资源响应（不应取 body）
        ws.send(JSON.stringify({
          method: 'Network.responseReceived',
          sessionId: 'S_BG',
          params: {
            requestId: 'R_DOC',
            frameId: 'F_MAIN',
            type: 'Document',
            response: { url: 'https://example.com/final', status: 200, mimeType: 'text/html' },
          },
        }));
        ws.send(JSON.stringify({ method: 'Network.loadingFinished', sessionId: 'S_BG', params: { requestId: 'R_DOC' } }));
        ws.send(JSON.stringify({
          method: 'Network.responseReceived',
          sessionId: 'S_BG',
          params: {
            requestId: 'R_API',
            frameId: 'F_MAIN',
            type: 'XHR',
            response: { url: 'https://example.com/api/detail?id=1', status: 200, mimeType: 'application/json' },
          },
        }));
        ws.send(JSON.stringify({ method: 'Network.loadingFinished', sessionId: 'S_BG', params: { requestId: 'R_API' } }));
        ws.send(JSON.stringify({
          method: 'Network.responseReceived',
          sessionId: 'S_BG',
          params: {
            requestId: 'R_IMG',
            frameId: 'F_MAIN',
            type: 'Image',
            response: { url: 'https://example.com/logo.png', status: 200, mimeType: 'image/png' },
          },
        }));
        ws.send(JSON.stringify({ method: 'Network.loadingFinished', sessionId: 'S_BG', params: { requestId: 'R_IMG' } }));
        ws.send(JSON.stringify({ method: 'Page.loadEventFired', sessionId: 'S_BG', params: {} }));
      } else if (m.method === 'Network.getResponseBody') {
        const reqId = m.params?.requestId;
        if (reqId === 'R_API') {
          ws.send(JSON.stringify({
            id: m.id,
            result: { body: Buffer.from('{"ok":true,"title":"测试"}').toString('base64'), base64Encoded: true },
          }));
        } else {
          ws.send(JSON.stringify({ id: m.id, result: { body: '<html>ok</html>', base64Encoded: false } }));
        }
      } else if (m.method === 'Runtime.evaluate') {
        const expr = String(m.params?.expression ?? '');
        if (expr === 'window.location.href') {
          ws.send(JSON.stringify({ id: m.id, result: { result: { value: 'https://example.com/final' } } }));
        } else if (expr === 'throw_err') {
          ws.send(JSON.stringify({
            id: m.id,
            result: { exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: boom' } } },
          }));
        } else {
          ws.send(JSON.stringify({ id: m.id, result: { result: { value: 'Example Domain' } } }));
        }
      } else if (m.method === 'Target.closeTarget') {
        ws.send(JSON.stringify({ id: m.id, result: { success: true } }));
      }
    });

    let activeDuring = false;
    let filteredTabsJson = '';
    const out = await withBackgroundTab(
      s.url,
      'https://example.com/',
      async (tab) => {
        activeDuring = isBackgroundTarget('BG_1');
        filteredTabsJson = filterStreamTabsMessage(JSON.stringify({
          type: 'tabs',
          tabs: [
            { targetId: 'USER_1', active: false, url: 'https://user.example/' },
            { targetId: 'BG_1', active: true, url: 'https://example.com/final' },
          ],
        }));
        const title = await tab.evaluate<string>('document.title');
        await expect(tab.evaluate('throw_err')).rejects.toThrow('Error: boom');
        const curUrl = await tab.url();
        const status = tab.status();
        const resps = await tab.responses(/\/api\/detail/g);
        const waited = await tab.waitForResponse(/\/api\/detail/, 100);
        const missing = await tab.waitForResponse(/\/not-found/, 30);
        return { title, curUrl, status, resps, waited, missing };
      },
      { dwellMs: [10, 20], random: () => 0.5 },
    );

    expect(activeDuring).toBe(true);
    expect(isBackgroundTarget('BG_1')).toBe(false);
    expect(JSON.parse(filteredTabsJson)).toEqual({
      type: 'tabs',
      tabs: [{ targetId: 'USER_1', active: true, url: 'https://user.example/' }],
    });

    expect(out.title).toBe('Example Domain');
    expect(out.curUrl).toBe('https://example.com/final');
    expect(out.status).toBe(200);
    expect(out.resps).toEqual([
      { url: 'https://example.com/api/detail?id=1', status: 200, mimeType: 'application/json', body: '{"ok":true,"title":"测试"}' },
    ]);
    expect(out.waited?.body).toBe('{"ok":true,"title":"测试"}');
    expect(out.missing).toBeNull();

    const methods = s.seen.map((m) => m.method);
    expect(methods[0]).toBe('Target.createTarget');
    expect(s.seen[0]!.params).toEqual({ url: 'about:blank', newWindow: true, background: true });
    expect(methods[1]).toBe('Target.attachToTarget');
    expect(methods).not.toContain('Runtime.enable');
    expect(methods).not.toContain('Target.activateTarget');
    expect(methods[methods.length - 1]).toBe('Target.closeTarget');
    // 只对匹配的 R_API 取了 body，没有对 R_IMG / R_DOC 取 body
    const bodyReqs = s.seen.filter((m) => m.method === 'Network.getResponseBody').map((m) => m.params?.requestId);
    expect(bodyReqs).toEqual(['R_API']);
  });

  it('waitForResponse 能等到后到达的响应', async () => {
    const s = await serve((m, ws) => {
      if (m.method === 'Target.createTarget') ws.send(JSON.stringify({ id: m.id, result: { targetId: 'BG_WAIT' } }));
      else if (m.method === 'Target.attachToTarget') ws.send(JSON.stringify({ id: m.id, result: { sessionId: 'S_W' } }));
      else if (m.method === 'Network.enable' || m.method === 'Page.enable' || m.method === 'Runtime.enable') ws.send(JSON.stringify({ id: m.id, result: {} }));
      else if (m.method === 'Page.navigate') {
        ws.send(JSON.stringify({ id: m.id, result: { frameId: 'F1' } }));
        ws.send(JSON.stringify({ method: 'Page.loadEventFired', sessionId: 'S_W', params: {} }));
        setTimeout(() => {
          ws.send(JSON.stringify({
            method: 'Network.responseReceived',
            sessionId: 'S_W',
            params: { requestId: 'R_LATE', frameId: 'F1', type: 'Fetch', response: { url: 'https://example.com/late', status: 200, mimeType: 'text/plain' } },
          }));
          ws.send(JSON.stringify({ method: 'Network.loadingFinished', sessionId: 'S_W', params: { requestId: 'R_LATE' } }));
        }, 40);
      } else if (m.method === 'Network.getResponseBody') {
        ws.send(JSON.stringify({ id: m.id, result: { body: 'late-body', base64Encoded: false } }));
      } else if (m.method === 'Target.closeTarget') {
        ws.send(JSON.stringify({ id: m.id, result: { success: true } }));
      }
    });

    const resp = await withBackgroundTab(
      s.url,
      'https://example.com/',
      (tab) => tab.waitForResponse(/\/late$/, 500),
      { dwellMs: [0, 0] },
    );
    expect(resp).toEqual({ url: 'https://example.com/late', status: 200, mimeType: 'text/plain', body: 'late-body' });
  });

  it('全程超时时一定 closeTarget 并退出', async () => {
    const s = await serve((m, ws) => {
      if (m.method === 'Target.createTarget') ws.send(JSON.stringify({ id: m.id, result: { targetId: 'BG_TIMEOUT' } }));
      else if (m.method === 'Target.attachToTarget') ws.send(JSON.stringify({ id: m.id, result: { sessionId: 'S_TO' } }));
      else if (m.method === 'Network.enable' || m.method === 'Page.enable' || m.method === 'Runtime.enable') ws.send(JSON.stringify({ id: m.id, result: {} }));
      else if (m.method === 'Page.navigate') {
        ws.send(JSON.stringify({ id: m.id, result: { frameId: 'F1' } }));
        ws.send(JSON.stringify({ method: 'Page.loadEventFired', sessionId: 'S_TO', params: {} }));
      } else if (m.method === 'Target.closeTarget') {
        ws.send(JSON.stringify({ id: m.id, result: { success: true } }));
      }
    });

    await expect(
      withBackgroundTab(
        s.url,
        'https://example.com/',
        () => new Promise<void>(() => { /* 永远不结束 */ }),
        { timeoutMs: 80, dwellMs: [0, 0] },
      ),
    ).rejects.toThrow('超时');

    expect(s.seen.some((m) => m.method === 'Target.closeTarget' && m.params?.targetId === 'BG_TIMEOUT')).toBe(true);
    expect(isBackgroundTarget('BG_TIMEOUT')).toBe(false);
  });

  it('外部 signal 取消时一定 closeTarget 并退出', async () => {
    const ac = new AbortController();
    const s = await serve((m, ws) => {
      if (m.method === 'Target.createTarget') ws.send(JSON.stringify({ id: m.id, result: { targetId: 'BG_ABORT' } }));
      else if (m.method === 'Target.attachToTarget') ws.send(JSON.stringify({ id: m.id, result: { sessionId: 'S_AB' } }));
      else if (m.method === 'Network.enable' || m.method === 'Page.enable' || m.method === 'Runtime.enable') ws.send(JSON.stringify({ id: m.id, result: {} }));
      else if (m.method === 'Page.navigate') {
        ws.send(JSON.stringify({ id: m.id, result: { frameId: 'F1' } }));
        // 故意不发 loadEventFired，在等待加载期间取消
        setTimeout(() => ac.abort(new Error('用户取消')), 40);
      } else if (m.method === 'Target.closeTarget') {
        ws.send(JSON.stringify({ id: m.id, result: { success: true } }));
      }
    });

    await expect(
      withBackgroundTab(s.url, 'https://example.com/', async () => 'never', { signal: ac.signal, dwellMs: [0, 0] }),
    ).rejects.toThrow('用户取消');

    expect(s.seen.some((m) => m.method === 'Target.closeTarget' && m.params?.targetId === 'BG_ABORT')).toBe(true);
    expect(isBackgroundTarget('BG_ABORT')).toBe(false);
  });

  it('模块级互斥串行：第二个任务在第一个 closeTarget 后才开始；排队中取消不阻塞后续任务', async () => {
    const events: string[] = [];
    let seq = 0;
    const s = await serve((m, ws) => {
      if (m.method === 'Target.createTarget') {
        const id = `BG_${++seq}`;
        events.push(`create:${id}`);
        ws.send(JSON.stringify({ id: m.id, result: { targetId: id } }));
      } else if (m.method === 'Target.attachToTarget') {
        ws.send(JSON.stringify({ id: m.id, result: { sessionId: `S_${seq}` } }));
      } else if (m.method === 'Network.enable' || m.method === 'Page.enable' || m.method === 'Runtime.enable') {
        ws.send(JSON.stringify({ id: m.id, result: {} }));
      } else if (m.method === 'Page.navigate') {
        ws.send(JSON.stringify({ id: m.id, result: { frameId: 'F1' } }));
        ws.send(JSON.stringify({ method: 'Page.loadEventFired', sessionId: `S_${seq}`, params: {} }));
      } else if (m.method === 'Target.closeTarget') {
        events.push(`close:${String(m.params?.targetId)}`);
        ws.send(JSON.stringify({ id: m.id, result: { success: true } }));
      }
    });

    const cancelQueued = new AbortController();
    const p1 = withBackgroundTab(
      s.url,
      'https://example.com/1',
      async () => {
        await new Promise((r) => setTimeout(r, 60));
        return 1;
      },
      { dwellMs: [0, 0] },
    );
    const p2 = withBackgroundTab(
      s.url,
      'https://example.com/2',
      async () => 2,
      { signal: cancelQueued.signal, dwellMs: [0, 0] },
    );
    const p3 = withBackgroundTab(
      s.url,
      'https://example.com/3',
      async () => 3,
      { dwellMs: [0, 0] },
    );
    cancelQueued.abort(new Error('排队取消'));

    await expect(p2).rejects.toThrow('排队取消');
    expect(await Promise.all([p1, p3])).toEqual([1, 3]);
    expect(events).toEqual(['create:BG_1', 'close:BG_1', 'create:BG_2', 'close:BG_2']);
  });

  it('cdpCall 能调用浏览器级命令并处理错误', async () => {
    const s = await serve((m, ws) => {
      if (m.method === 'Browser.getVersion') {
        ws.send(JSON.stringify({ id: m.id, result: { userAgent: 'Chrome/150.0' } }));
      } else {
        ws.send(JSON.stringify({ id: m.id, error: { message: 'unknown method' } }));
      }
    });

    await expect(cdpCall<{ userAgent: string }>(s.url, 'Browser.getVersion')).resolves.toEqual({ userAgent: 'Chrome/150.0' });
    await expect(cdpCall(s.url, 'Nope.method')).rejects.toThrow('unknown method');
  });

  it('不同 cdpUrl 的后台任务并发执行，后台 target 按实例隔离', async () => {
    let seq = 0;
    const s = await serve((m, ws) => {
      if (m.method === 'Target.createTarget') {
        const id = `BG_ISO_${++seq}`;
        ws.send(JSON.stringify({ id: m.id, result: { targetId: id } }));
      } else if (m.method === 'Target.attachToTarget') {
        ws.send(JSON.stringify({ id: m.id, result: { sessionId: `S_ISO_${seq}` } }));
      } else if (m.method === 'Network.enable' || m.method === 'Page.enable') {
        ws.send(JSON.stringify({ id: m.id, result: {} }));
      } else if (m.method === 'Page.navigate') {
        ws.send(JSON.stringify({ id: m.id, result: { frameId: 'F_ISO' } }));
        ws.send(JSON.stringify({ method: 'Page.loadEventFired', sessionId: `S_ISO_${seq}`, params: {} }));
      } else if (m.method === 'Target.closeTarget') {
        ws.send(JSON.stringify({ id: m.id, result: { success: true } }));
      }
    });
    const aUrl = `${s.url}?instance=a`;
    const bUrl = `${s.url}?instance=b`;
    let entered = 0;
    const releases: Array<() => void> = [];
    const both = new Promise<void>((resolve) => {
      const timer = setInterval(() => { if (entered === 2) { clearInterval(timer); resolve(); } }, 1);
    });
    const hold = async () => {
      entered++;
      await both;
      await new Promise<void>((r) => { releases.push(r); });
    };
    const pa = withBackgroundTab(aUrl, 'https://a.example/', hold, { dwellMs: [0, 0] });
    const pb = withBackgroundTab(bUrl, 'https://b.example/', hold, { dwellMs: [0, 0] });
    await new Promise((r) => setTimeout(r, 20));
    expect(entered).toBe(2);
    expect(listBackgroundTargetIds(aUrl)).toHaveLength(1);
    expect(listBackgroundTargetIds(bUrl)).toHaveLength(1);
    expect(listBackgroundTargetIds(aUrl)).not.toEqual(listBackgroundTargetIds(bUrl));
    for (const release of releases) release();
    await Promise.all([pa, pb]);
  });
});
