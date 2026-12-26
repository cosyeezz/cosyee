import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import { describe, expect, it, vi } from 'vitest';
import { acceptWebSocket, createLink, webSocketConnector } from '../transport/index.js';
import { currentOpenSignal, withOpenSignal } from './openSignal.js';
import { connectSandbox } from './sandbox.js';
import { fixture } from './fake-adapter.js';

const a = { type: 'scripted', machine: 'local', accountId: 'a' };

function latch() {
  let done!: () => void;
  const wait = new Promise<void>(resolve => { done = resolve; });
  return { done, wait };
}

describe('openSignal 上下文切断', () => {
  it('被取消的委派打开期间创建虚拟机连接后，同账号主会话在连接上生成标题不得得到 CANCELLED', async () => {
    const http = createServer();
    const wss = new WebSocketServer({ server: http });
    await new Promise<void>(r => http.listen(0, '127.0.0.1', r));
    const guest = createLink();
    wss.on('connection', ws => void acceptWebSocket(guest, ws, () => true));
    guest.handle('driver.init', async () => null);

    const f = fixture();
    const block = latch();
    let client: { close(): void } | undefined;
    try {
      const engine = await f.registry.get(f.type);
      const realDriver = await f.registry.placement.driver(a);
      const origModels = realDriver.driver.models.bind(realDriver.driver);
      let firstModels = true;
      const modelsSpy = vi.spyOn(realDriver.driver, 'models').mockImplementation(async site => {
        if (firstModels) {
          firstModels = false;
          await block.wait;
        }
        return origModels(site);
      });

      const seen: { sync?: boolean; signal?: AbortSignal } = {};
      const host = {
        async callTool() {
          seen.signal = currentOpenSignal();
          seen.sync = currentOpenSignal()?.aborted;
          // 模拟同账号主会话在该虚拟机连接上触发一次性标题生成（LocalEngine.open）
          const titleSession = await engine.open({
            cwd: f.cwd,
            account: a,
            kind: 'oneshot',
            ephemeral: true,
            unattended: true,
          });
          await titleSession.close();
          return { content: [{ type: 'text', text: 'title-ok' }] };
        },
        api() {},
        async call() {},
      };

      const origPlacementDriver = f.registry.placement.driver.bind(f.registry.placement);
      let linked = false;
      vi.spyOn(f.registry.placement, 'driver').mockImplementation(async ref => {
        if (!linked) {
          linked = true;
          const link = createLink({
            connect: webSocketConnector(`ws://127.0.0.1:${(http.address() as AddressInfo).port}/`),
          });
          client = link;
          await connectSandbox(
            link,
            host as never,
            ref,
            { kind: 'npm', package: 't', version: '1', bin: 't' },
            { acquire: async () => ({ release() {} }) },
          );
        }
        return origPlacementDriver(ref);
      });

      // 委派打开期间懒建虚拟机连接，随后被用户取消
      const ac = new AbortController();
      const opening = withOpenSignal(ac.signal, () => engine.open({ cwd: f.cwd, account: a, kind: 'delegate' }));
      await vi.waitFor(() => expect(modelsSpy).toHaveBeenCalledOnce());
      ac.abort();
      await expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });

      // 放行首次探测后，同账号主会话在已建立的虚拟机连接上触发标题生成，不得得到 CANCELLED
      block.done();
      const res = await guest.call('host.callTool', {}) as { content: Array<{ text: string }> };
      expect(seen.signal).toBeUndefined();
      expect(seen.sync).toBeUndefined();
      expect(res.content[0].text).toBe('title-ok');
    } finally {
      block.done();
      client?.close();
      guest.close();
      wss.close();
      http.close();
      await f.dispose();
    }
  });

  it('本机场景：Codex 探测池等长期保留进程的回调读不到已中止的 openSignal', async () => {
    const f = fixture();
    const block = latch();
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const engine = await f.registry.get(f.type);
      const { driver } = await f.registry.placement.driver(a);
      const origModels = driver.models.bind(driver);
      const observed: Array<AbortSignal | undefined> = [];
      let readyResolve!: () => void;
      const ready = new Promise<void>(r => { readyResolve = r; });
      let pongResolve!: () => void;
      const pong = new Promise<void>(r => { pongResolve = r; });

      vi.spyOn(driver, 'models').mockImplementation(async site => {
        if (!child) {
          // 模拟 Codex 探测池在 open 期间懒启动并长期保留的子进程
          child = spawn(process.execPath, ['-e',
            'process.stdout.write("ready\\n"); process.stdin.on("data", d => { process.stdout.write("pong:" + d.toString().trim() + "\\n"); });',
          ], { stdio: ['pipe', 'pipe', 'ignore'] });
          child.stdout!.on('data', (chunk: Buffer) => {
            const text = chunk.toString('utf8');
            if (text.includes('ready')) readyResolve();
            if (text.includes('pong:')) {
              observed.push(currentOpenSignal());
              pongResolve();
            }
          });
        }
        await ready;
        await block.wait;
        return origModels(site);
      });

      const ac = new AbortController();
      const opening = withOpenSignal(ac.signal, () => engine.open({ cwd: f.cwd, account: a, kind: 'delegate' }));
      await ready;
      ac.abort();
      await expect(opening).rejects.toMatchObject({ code: 'CANCELLED' });

      // 取消后，长期保留在池里的进程继续收到事件，回调不得看到已中止的 openSignal
      child!.stdin!.write('after-cancel\n');
      await pong;
      expect(observed).toHaveLength(1);
      expect(observed[0]).toBeUndefined();
    } finally {
      block.done();
      if (child && !child.killed) {
        try { child.stdin?.end(); } catch {}
        child.kill();
      }
      await f.dispose();
    }
  });
});
