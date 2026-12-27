import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { drivers } from '../../../engine-host/drivers.ts';
import { skillListener } from '../../../engine-host/ports.ts';
import { bindDriver } from '../../../engine-host/host.ts';
import { FakeClaude } from '../engine/adapters/claude/fake.ts';
import type { DriverEvent, HostServices } from '../engine/contract.ts';
import { connectSandbox } from '../engine/runtime/sandbox.ts';
import { testDriverStart } from '../engine/testing/specFixture.ts';
import { loopback } from './sandbox.ts';
import { memoryLink, tempDir, waitFor } from './testkit.ts';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function setup(url = 'http://127.0.0.1:18080') {
  const root = await tempDir('cosyee-vm-resources-');
  cleanup.push(root.remove);
  const { a, b } = memoryLink();
  const cli = new FakeClaude(root.path);
  const ref = { type: 'claude', accountId: 'a', machine: 'local' };
  const events: DriverEvent[] = [];
  const calls: number[] = [];
  const listening = new Set<number>();
  const stop = skillListener(b, 18080, '127.0.0.2', async (_, port) => {
    listening.add(port);
    return () => { listening.delete(port); };
  });
  cleanup.push(stop);
  const bridge = loopback(a, [], 18080, port => {
    calls.push(port);
    return Object.assign(new PassThrough(), { setTimeout() {} });
  });
  const host: HostServices = { call: vi.fn(), callTool: vi.fn(), api: async () => ({ url, token: randomUUID() }) };
  const dispose = await bindDriver(b, drivers.claude, {
    platform: 'linux', machine: ref.machine, workDir: root.path, spawn: cli.spawn, fetch: vi.fn(), log() {},
    cli: { command: 'fake', version: '2.1.357' }, host: { ...host, api: sessionId => b.call('host.api', { sessionId }) },
  });
  b.handle('driver.init', async () => {});
  b.handle('driver.dispose', dispose);
  const { driver } = await connectSandbox(a, host, ref, { kind: 'npm', package: 'fake', bin: 'fake', version: '1' },
    { acquire: async () => ({ release() {} }) }, bridge.grant);
  cleanup.push(async () => { await driver.dispose(); bridge(); a.close(); });
  async function start(ephemeral = false, skill = true) {
    const sessionId = randomUUID();
    const live = await driver.start(testDriverStart('claude', {
      sessionId, cwd: root.path, account: { accountId: 'a', home: root.path, env: {} }, ephemeral, systemPrompt: '',
      resources: { revision: '', tools: {}, mcp: [], cosyeeTools: [], skills: skill ? [
        { id: 'demo', name: 'demo', source: 'cosyee', mode: 'on', dir: root.path },
      ] : [] },
    }), e => events.push(e));
    const env = cli.processes.at(-1)?.env;
    return { live, sessionId, url: env?.COSYEE_API_URL, authorized: !!env?.COSYEE_AGENT_TOKEN };
  }
  async function denied(port: number) {
    const stream = await b.openStream('vm.loopback', port);
    await waitFor(() => stream.destroyed);
  }
  return { start, denied, b, calls, events, listening };
}

it('Claude 技能授权按会话共享端口，最后一个退出断开存量流', async () => {
  const f = await setup();
  await f.denied(18080);
  expect(f.listening.size).toBe(0);
  const one = await f.start(), two = await f.start();
  expect([...f.listening]).toEqual([18080]);
  expect(one.authorized && two.authorized).toBe(true);
  expect(one.url).toBe('http://127.0.0.1:18080');
  await f.denied(18081);
  const stream = await f.b.openStream('vm.loopback', 18080);
  const read = once(stream, 'data');
  stream.write('ping');
  expect(String((await read)[0])).toBe('ping');
  await one.live.close();
  expect(f.listening.size).toBe(1);
  expect(stream.destroyed).toBe(false);
  for (const s of [await f.start(true), await f.start(false, false)]) {
    expect(s.authorized).toBe(false);
    await expect(f.b.call('host.api', { sessionId: s.sessionId }).then(() => true, () => false)).resolves.toBe(false);
    await s.live.close();
  }
  await two.live.close();
  await waitFor(() => stream.destroyed && !f.listening.size);
  await f.denied(18080);
  expect(f.calls).toEqual([18080]);
});

it('非回环监听不发地址或授权，资源诊断说明原因', async () => {
  const f = await setup('http://192.0.2.1:18080');
  const s = await f.start();
  expect(s.authorized).toBe(false);
  expect(s.url).toBeUndefined();
  expect(f.events.some(e => e.kind === 'notice' && e.data.message.includes('回环'))).toBe(true);
  await f.denied(18080);
  await s.live.close();
});
