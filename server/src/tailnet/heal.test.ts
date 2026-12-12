import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DirectHealer } from './heal.js';
import { buildPaths } from './paths.js';
import type { PingResult } from './cli.js';

describe('DirectHealer', () => {
  let home: string;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-heal-')); });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  function setup() {
    const state = {
      now: 0, network: 'wifi', bypass: true, udp: true, supported: true,
      ids: ['a'], direct: [] as string[], success: [] as string[],
    };
    const opts = {
      dataHome: home, now: () => state.now, networkKey: () => state.network,
      readBypass: () => state.bypass,
      applyBypass: vi.fn(async (v: boolean) => { state.bypass = v; }),
      netcheck: async () => ({ udp: state.udp, ipv4: { ip: '1.2.3.4', port: 123 }, at: state.now, portMapping: [] }),
      delay: vi.fn(async (_ms: number) => {}),
      rebind: vi.fn(async () => {}),
      collect: async () => buildPaths({
        Version: state.supported ? '1.106.1-cosyee1.3.0' : '1.106.1-cosyee1.2.1', BackendState: 'Running',
        Peer: Object.fromEntries(state.ids.map((id) => [id, {
          ID: id, HostName: id, DNSName: id, OS: 'linux', Online: true, Active: true, TailscaleIPs: [id], CurAddr: state.direct.includes(id) ? 'addr' : '',
        }])),
      }, {}),
      ping: vi.fn(async (ip: string, count: number): Promise<PingResult> => {
        expect(count).toBe(10);
        return { kind: state.success.includes(ip) ? 'direct' : 'derp', via: 'addr', latencyMs: 9, tail: '' };
      }),
    };
    const healer = new DirectHealer(opts);
    const tick = async (minutes = 0) => { state.now += minutes * 60_000; await healer.tick(); };
    const memory = () => JSON.parse(fs.readFileSync(path.join(home, 'tailnet', 'direct-memory.json'), 'utf8'));
    return { state, opts, healer, tick, memory };
  }

  it('按 1/2/5/10/30 分钟退避，第三轮才重绑，下一轮仍失败才给中继建议', async () => {
    const { tick, opts, healer } = setup();
    await tick();
    for (const [i, gap] of [1, 2, 5, 10, 30].entries()) {
      await tick(gap - 1);
      expect(opts.ping).toHaveBeenCalledTimes(i + 1);
      await tick(1);
      expect(opts.rebind).toHaveBeenCalledTimes(i === 0 ? 0 : i === 4 ? 2 : 1);
      expect(healer.exhausted.has('a')).toBe(i >= 2);
    }
  });

  it('UDP 失败也不打断其他直连', async () => {
    const { tick, state, opts } = setup();
    state.udp = false;
    state.ids.push('b');
    state.direct = ['b'];
    await tick();
    await tick(1);
    await tick(2);
    expect(opts.applyBypass).not.toHaveBeenCalled();
    expect(opts.rebind).not.toHaveBeenCalled();
  });

  it('刚打通一个对端就保护它，成功记录含公网端点、地址和延迟', async () => {
    const { tick, state, opts, memory } = setup();
    state.ids.push('b');
    state.success = ['b'];
    state.udp = false;
    await tick();
    expect(opts.applyBypass).not.toHaveBeenCalled();
    expect(memory()[0].peers[0].successes[0]).toMatchObject({
      bypass: true, local: { ip: '1.2.3.4', port: 123 }, via: 'addr', latencyMs: 9, at: 0,
    });
  });

  it('无记忆且 UDP 失败才试切，20 秒后复测，不循环切换', async () => {
    const { tick, state, opts } = setup();
    await tick();
    expect(opts.applyBypass).not.toHaveBeenCalled();
    state.udp = false;
    await tick(1);
    expect(opts.delay).toHaveBeenCalledWith(20_000);
    expect(opts.ping).toHaveBeenCalledTimes(3);
    await tick(2);
    expect(opts.applyBypass).toHaveBeenCalledTimes(1);
  });

  it('组件不支持绕行时跳过开关', async () => {
    const { tick, state, opts } = setup();
    state.udp = state.supported = false;
    await tick();
    expect(opts.applyBypass).not.toHaveBeenCalled();
  });

  it('记忆覆盖现有直连且多一个才切，复测变少回滚并记失败', async () => {
    const { tick, state, opts, memory } = setup();
    state.ids.push('b');
    state.direct = ['a', 'b'];
    await tick();
    state.bypass = false;
    state.direct = ['a'];
    await tick(1);
    expect(opts.applyBypass.mock.calls.map(([v]) => v)).toEqual([true, false]);
    expect(memory()[0].failed).toBe(true);
    await tick(1);
    expect(opts.applyBypass).toHaveBeenCalledTimes(2);
  });

  it('重启读回记忆，换网先恢复开关再探测全部在线节点', async () => {
    const { tick, state, opts } = setup();
    state.direct = ['a'];
    await tick();
    state.network = 'mobile';
    state.bypass = false;
    const next = new DirectHealer(opts);
    await next.tick();
    state.network = 'wifi';
    await next.tick();
    expect(state.bypass).toBe(true);
    expect(opts.applyBypass.mock.invocationCallOrder[0]).toBeLessThan(opts.ping.mock.invocationCallOrder[0]!);
    expect(opts.rebind).not.toHaveBeenCalled();
  });

  it('只留最近 20 个网络和每网络 50 个对端', async () => {
    const { tick, state, memory } = setup();
    state.ids = state.direct = Array.from({ length: 52 }, (_, i) => String(i));
    await tick();
    expect(memory()[0].peers).toHaveLength(50);
    state.ids = [];
    for (let i = 0; i < 21; i++) {
      state.network = String(i);
      await tick(1);
    }
    expect(memory()).toHaveLength(20);
    expect(memory()[19].network).toBe('1');
  });
});
