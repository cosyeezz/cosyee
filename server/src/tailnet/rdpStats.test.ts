import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { CollabPeer, RemoteHostSessions, RemoteSessionStats, TailnetNode } from '@cosyee/shared';
import { TAILSCALE_MODE } from '../security.js';
import {
  RdpStatsSampler,
  gradeQuality,
  parseCounterSample,
  parseNetstatIncomingRdp,
  type SpawnedSamplerProcess,
} from './rdpStats.js';
import {
  RdpOutgoingMonitor,
  parseNetstatOutgoingRdp,
  resolveHostSessions,
} from './rdpOutgoing.js';

describe('netstat 解析', () => {
  it('parseNetstatIncomingRdp：解析 Windows 本机 3389 ESTABLISHED，去重并去 ::ffff:', () => {
    const out = [
      'Active Connections',
      '  Proto  Local Address          Foreign Address        State',
      '  TCP    0.0.0.0:3389           0.0.0.0:0              LISTENING',
      '  TCP    100.64.0.1:3389        100.64.0.2:54321       ESTABLISHED',
      '  TCP    [::ffff:100.64.0.1]:3389 [::ffff:100.64.0.2]:54322 ESTABLISHED',
      '  TCP    100.64.0.1:50000       100.64.0.9:3389        ESTABLISHED',
      '  TCP    [fd7a:115c:a1e0::1]:3389 [fd7a:115c:a1e0::2]:49152 ESTABLISHED',
      '  TCP    100.64.0.1:3389        100.64.0.3:50001       TIME_WAIT',
    ].join('\r\n');
    expect(parseNetstatIncomingRdp(out)).toEqual(['100.64.0.2', 'fd7a:115c:a1e0::2']);
  });

  it('parseNetstatOutgoingRdp：Windows 格式只保留远端 3389 且在 Tailscale 网段的连接', () => {
    const out = [
      '  TCP    100.64.0.1:51234       100.64.0.8:3389        ESTABLISHED',
      '  TCP    100.64.0.1:51235       100.64.0.8:3389        ESTABLISHED',
      '  TCP    192.168.1.5:51236      192.168.1.9:3389       ESTABLISHED',
      '  TCP    100.64.0.1:3389        100.64.0.2:55555       ESTABLISHED',
      '  TCP    [fd7a:115c:a1e0::1]:51237 [fd7a:115c:a1e0::9]:3389 ESTABLISHED',
      '  TCP    100.64.0.1:51238       100.64.0.7:3389        SYN_SENT',
    ].join('\r\n');
    expect(parseNetstatOutgoingRdp(out, 'win32')).toEqual(['100.64.0.8', 'fd7a:115c:a1e0::9']);
  });

  it('parseNetstatOutgoingRdp：macOS 格式（点分隔端口）', () => {
    const out = [
      'Active Internet connections (including servers)',
      'Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)',
      'tcp4       0      0  100.64.0.2.51234       100.64.0.10.3389       ESTABLISHED',
      'tcp4       0      0  192.168.1.2.51235      192.168.1.10.3389      ESTABLISHED',
      'tcp4       0      0  100.64.0.2.51236       100.64.0.11.22         ESTABLISHED',
      'tcp6       0      0  fd7a:115c:a1e0::2.51237 fd7a:115c:a1e0::10%utun3.3389 ESTABLISHED',
      'tcp4       0      0  100.64.0.2.51238       100.64.0.12.3389       CLOSED',
    ].join('\n');
    expect(parseNetstatOutgoingRdp(out, 'darwin')).toEqual(['100.64.0.10', 'fd7a:115c:a1e0::10']);
  });
});

describe('gradeQuality', () => {
  const base = {
    fps: 60,
    inputFps: 60,
    skipped: { client: 0, network: 0, server: 0 },
    encodeMs: 8,
    rttMs: 12,
    lossPct: 0,
  };

  it('各档阈值判断', () => {
    expect(gradeQuality(base)).toBe('good');
    // fair：rtt > 60 / loss > 1 / skipRatio > 0.1 / encodeMs > 25
    expect(gradeQuality({ ...base, rttMs: 61 })).toBe('fair');
    expect(gradeQuality({ ...base, lossPct: 1.5 })).toBe('fair');
    expect(gradeQuality({ ...base, encodeMs: 26 })).toBe('fair');
    expect(gradeQuality({ ...base, fps: 40, skipped: { client: 0, network: 5, server: 0 } })).toBe('fair');
    // poor：rtt > 150 / loss > 5 / skipRatio > 0.3 / encodeMs > 50
    expect(gradeQuality({ ...base, rttMs: 151 })).toBe('poor');
    expect(gradeQuality({ ...base, lossPct: 6 })).toBe('poor');
    expect(gradeQuality({ ...base, encodeMs: 51 })).toBe('poor');
    expect(gradeQuality({ ...base, fps: 30, skipped: { client: 10, network: 5, server: 0 } })).toBe('poor');
    // idle：无 poor/fair 且 fps 与 inputFps 都 <= 0.5
    expect(gradeQuality({ ...base, fps: 0, inputFps: 0.4 })).toBe('idle');
    // 即使静止，如果 RTT 很高也应报 poor 而不是 idle
    expect(gradeQuality({ ...base, fps: 0, inputFps: 0, rttMs: 200 })).toBe('poor');
  });
});

describe('parseCounterSample', () => {
  it('大小写不敏感合并 Graphics 与 Network 实例（UDP）并配对单一 clientIp', () => {
    const stats = parseCounterSample(
      {
        res: '3840x2160',
        samples: [
          { p: '\\\\WINBOX\\RemoteFX Graphics(RDP-Tcp 0)\\Output Frames/Second', v: 59.8 },
          { p: '\\\\WINBOX\\RemoteFX Graphics(RDP-Tcp 0)\\Input Frames/Second', v: 60 },
          { p: '\\\\WINBOX\\RemoteFX Graphics(RDP-Tcp 0)\\Average Encoding Time', v: 6.5 },
          { p: '\\\\WINBOX\\RemoteFX Graphics(RDP-Tcp 0)\\Frame Quality', v: 92 },
          { p: '\\\\WINBOX\\RemoteFX Graphics(RDP-Tcp 0)\\Frames Skipped/Second - Insufficient Client Resources', v: 0 },
          { p: '\\\\WINBOX\\RemoteFX Graphics(RDP-Tcp 0)\\Frames Skipped/Second - Insufficient Network Resources', v: 0 },
          { p: '\\\\WINBOX\\RemoteFX Graphics(RDP-Tcp 0)\\Frames Skipped/Second - Insufficient Server Resources', v: 0 },
          { p: '\\\\WINBOX\\RemoteFX Network(rdp-tcp 0)\\Current UDP RTT', v: 18 },
          { p: '\\\\WINBOX\\RemoteFX Network(rdp-tcp 0)\\Current UDP Bandwidth', v: 45000 },
          { p: '\\\\WINBOX\\RemoteFX Network(rdp-tcp 0)\\Loss Rate', v: 0 },
          { p: '\\\\WINBOX\\RemoteFX Network(rdp-tcp 0)\\Total Sent Rate', v: 1200 },
          { p: '\\\\WINBOX\\RemoteFX Network(rdp-tcp 0)\\Current TCP RTT', v: 400 },
        ],
      },
      ['100.64.0.2'],
      123456,
    );
    expect(stats).toHaveLength(1);
    expect(stats[0]).toMatchObject({
      id: 'RDP-Tcp 0',
      clientIp: '100.64.0.2',
      resolution: '3840x2160',
      fps: 59.8,
      inputFps: 60,
      encodeMs: 6.5,
      frameQuality: 92,
      rttMs: 18,
      bandwidthKbps: 45000,
      lossPct: 0,
      sentKbps: 1200,
      transport: 'udp',
      quality: 'good',
      at: 123456,
    });
  });

  it('TCP 模式：400/512 未使用占位值置 null，真实 TCP RTT 保留，bandwidthKbps 为 null', () => {
    const placeholder = parseCounterSample(
      {
        res: null,
        samples: [
          { p: '\\RemoteFX Graphics(rdp-tcp 0)\\Output Frames/Second', v: 30 },
          { p: '\\RemoteFX Graphics(rdp-tcp 0)\\Input Frames/Second', v: 30 },
          { p: '\\RemoteFX Network(rdp-tcp 0)\\Current UDP RTT', v: 0 },
          { p: '\\RemoteFX Network(rdp-tcp 0)\\Current UDP Bandwidth', v: 0 },
          { p: '\\RemoteFX Network(rdp-tcp 0)\\Current TCP RTT', v: 400 },
          { p: '\\RemoteFX Network(rdp-tcp 0)\\Current TCP Bandwidth', v: 512 },
        ],
      },
      ['100.64.0.2'],
      100,
    );
    expect(placeholder[0]).toMatchObject({
      transport: 'tcp',
      rttMs: null,
      bandwidthKbps: null,
      quality: 'good',
    });

    const realTcp = parseCounterSample(
      {
        res: '1920x1080',
        samples: [
          { p: '\\RemoteFX Graphics(rdp-tcp 0)\\Output Frames/Second', v: 30 },
          { p: '\\RemoteFX Graphics(rdp-tcp 0)\\Input Frames/Second', v: 30 },
          { p: '\\RemoteFX Network(rdp-tcp 0)\\Current UDP RTT', v: 0 },
          { p: '\\RemoteFX Network(rdp-tcp 0)\\Current UDP Bandwidth', v: 0 },
          { p: '\\RemoteFX Network(rdp-tcp 0)\\Current TCP RTT', v: 35 },
          { p: '\\RemoteFX Network(rdp-tcp 0)\\Current TCP Bandwidth', v: 8000 },
        ],
      },
      ['100.64.0.2', '100.64.0.3'],
      200,
    );
    expect(realTcp[0]).toMatchObject({
      transport: 'tcp',
      rttMs: 35,
      bandwidthKbps: null,
      clientIp: null,
    });
  });
});

describe('RdpStatsSampler', () => {
  it('非 Windows 返回 supported=false 且不调用 netstat / PowerShell', async () => {
    const execFileFn = vi.fn();
    const spawnFn = vi.fn();
    const sampler = new RdpStatsSampler({ platform: 'darwin', execFileFn, spawnFn });
    expect(await sampler.sample()).toEqual({ supported: false, sessions: [] });
    expect(execFileFn).not.toHaveBeenCalled();
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('Windows 无 3389 连接时不启动 PowerShell；有连接时拉起并解析样本', async () => {
    let hasConn = false;
    let now = 1000;
    const execFileFn = vi.fn(async () => ({
      code: 0,
      stdout: hasConn ? '  TCP  100.64.0.1:3389  100.64.0.5:50000  ESTABLISHED\r\n' : '  TCP  0.0.0.0:3389  0.0.0.0:0  LISTENING\r\n',
      stderr: '',
    }));
    let killed = false;
    const stdout = new PassThrough();
    const ee = new EventEmitter();
    const spawnFn = vi.fn((): SpawnedSamplerProcess => ({
      stdout,
      kill: () => {
        killed = true;
        ee.emit('exit', 0);
        return true;
      },
      once: (ev, fn) => ee.once(ev, fn),
    }));

    const sampler = new RdpStatsSampler({
      platform: 'win32',
      now: () => now,
      execFileFn,
      spawnFn,
      firstSampleWaitMs: 500,
      idleTimeoutMs: 15_000,
    });

    try {
      expect(await sampler.sample()).toEqual({ supported: true, sessions: [] });
      expect(spawnFn).not.toHaveBeenCalled();

      hasConn = true;
      now += 3000; // 超过 netstat 2 秒缓存
      const pending = sampler.sample();
      await new Promise((r) => setTimeout(r, 10));
      stdout.write(
        JSON.stringify({
          res: '2560x1440',
          samples: [
            { p: '\\RemoteFX Graphics(rdp-tcp 0)\\Output Frames/Second', v: 55 },
            { p: '\\RemoteFX Graphics(rdp-tcp 0)\\Input Frames/Second', v: 55 },
            { p: '\\RemoteFX Network(rdp-tcp 0)\\Current UDP RTT', v: 10 },
            { p: '\\RemoteFX Network(rdp-tcp 0)\\Current UDP Bandwidth', v: 30000 },
          ],
        }) + '\n',
      );
      const res = await pending;
      expect(spawnFn).toHaveBeenCalledTimes(1);
      expect(res.supported).toBe(true);
      expect(res.sessions).toHaveLength(1);
      expect(res.sessions[0]).toMatchObject({ clientIp: '100.64.0.5', resolution: '2560x1440', fps: 55, transport: 'udp' });
    } finally {
      sampler.stop();
      expect(killed).toBe(true);
    }
  });
});

describe('resolveHostSessions（/api/remote/host/sessions 鉴权与过滤）', () => {
  const sampleData: RemoteHostSessions = {
    supported: true,
    sessions: [
      {
        id: 'rdp-tcp 0',
        clientIp: '100.64.0.2',
        resolution: '1920x1080',
        fps: 60,
        inputFps: 60,
        skipped: { client: 0, network: 0, server: 0 },
        encodeMs: 5,
        frameQuality: 90,
        rttMs: 10,
        bandwidthKbps: 50000,
        lossPct: 0,
        sentKbps: 800,
        transport: 'udp',
        quality: 'good',
        at: 1000,
      },
      {
        id: 'rdp-tcp 1',
        clientIp: '100.64.0.3',
        resolution: '1920x1080',
        fps: 30,
        inputFps: 30,
        skipped: { client: 0, network: 0, server: 0 },
        encodeMs: 8,
        frameQuality: 85,
        rttMs: 20,
        bandwidthKbps: 40000,
        lossPct: 0,
        sentKbps: 500,
        transport: 'udp',
        quality: 'good',
        at: 1000,
      },
    ],
  };

  const peerOf = (name: string, ip: string): CollabPeer => ({
    name,
    agent: `remote:${name}`,
    url: `http://${ip}:7878`,
    online: true,
    os: 'macos',
  });

  it('本机返回全部会话', async () => {
    const r = await resolveHostSessions({
      local: true,
      bindHost: '127.0.0.1',
      remoteAddress: '127.0.0.1',
      sampler: { sample: async () => sampleData },
    });
    expect(r).toEqual({ ok: true, data: sampleData });
  });

  it('非本机：非 Tailscale 模式返回 403', async () => {
    const r = await resolveHostSessions({
      local: false,
      bindHost: '0.0.0.0',
      remoteAddress: '100.64.0.2',
      peers: { list: () => [peerOf('mac', '100.64.0.2')], refresh: async () => [] },
      sampler: { sample: async () => sampleData },
    });
    expect(r).toEqual({ ok: false, status: 403, error: '只允许 tailnet 里装了 Cosyee 的设备读取' });
  });

  it('非本机：Tailscale 模式且命中已发现对端时只返回来源 IP 自己的会话（未命中先 refresh 再比）', async () => {
    let list: CollabPeer[] = [];
    const refresh = vi.fn(async () => {
      list = [peerOf('mac', '100.64.0.2')];
      return list;
    });
    const r = await resolveHostSessions({
      local: false,
      bindHost: TAILSCALE_MODE,
      remoteAddress: '::ffff:100.64.0.2',
      peers: { list: () => list, refresh },
      sampler: { sample: async () => sampleData },
    });
    expect(refresh).toHaveBeenCalledWith();
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data.sessions).toHaveLength(1);
      expect(r.data.sessions[0]!.clientIp).toBe('100.64.0.2');
    }
  });

  it('非本机：不在 collabPeers 中返回 403', async () => {
    const refresh = vi.fn(async () => [peerOf('mac', '100.64.0.2')]);
    const r = await resolveHostSessions({
      local: false,
      bindHost: TAILSCALE_MODE,
      remoteAddress: '100.64.0.99',
      peers: { list: () => [peerOf('mac', '100.64.0.2')], refresh },
      sampler: { sample: async () => sampleData },
    });
    expect(r).toEqual({ ok: false, status: 403, error: '只允许 tailnet 里装了 Cosyee 的设备读取' });
  });
});

describe('RdpOutgoingMonitor', () => {
  const sampleStats: RemoteSessionStats = {
    id: 'rdp-tcp 0',
    clientIp: '100.64.0.1',
    resolution: '3840x2160',
    fps: 60,
    inputFps: 60,
    skipped: { client: 0, network: 0, server: 0 },
    encodeMs: 7,
    frameQuality: 95,
    rttMs: 12,
    bandwidthKbps: 50000,
    lossPct: 0,
    sentKbps: 900,
    transport: 'udp',
    quality: 'good',
    at: 2000,
  };

  it('按对端状态返回指标或原因，并缓存 1.5 秒', async () => {
    let now = 10_000;
    const execFileFn = vi.fn(async () => ({
      code: 0,
      stdout: [
        '  TCP  100.64.0.1:50001  100.64.0.10:3389  ESTABLISHED',
        '  TCP  100.64.0.1:50002  100.64.0.11:3389  ESTABLISHED',
        '  TCP  100.64.0.1:50003  100.64.0.12:3389  ESTABLISHED',
      ].join('\r\n'),
      stderr: '',
    }));
    const nodes: Record<string, TailnetNode> = {
      '100.64.0.10': { id: 'n10', name: 'win-a', dns: 'win-a.ts.net', hostName: 'win-a', os: 'windows', ip: '100.64.0.10', ips: ['100.64.0.10'], self: false, online: true, lastSeen: null, keyExpiry: null, expired: false, cosyee: null },
      '100.64.0.11': { id: 'n11', name: 'win-b', dns: 'win-b.ts.net', hostName: 'win-b', os: 'windows', ip: '100.64.0.11', ips: ['100.64.0.11'], self: false, online: true, lastSeen: null, keyExpiry: null, expired: false, cosyee: null },
      '100.64.0.12': { id: 'n12', name: 'win-c', dns: 'win-c.ts.net', hostName: 'win-c', os: 'windows', ip: '100.64.0.12', ips: ['100.64.0.12'], self: false, online: true, lastSeen: null, keyExpiry: null, expired: false, cosyee: null },
    };
    const peers: Record<string, CollabPeer> = {
      'win-a': { name: 'win-a', agent: 'remote:win-a', url: 'http://100.64.0.10:7878', online: true, os: 'windows' },
      'win-b': { name: 'win-b', agent: 'remote:win-b', url: 'http://100.64.0.11:7878', online: true, os: 'windows' },
    };
    const fetchFn = vi.fn(async (url: string | URL | Request) => {
      const s = String(url);
      if (s.includes('100.64.0.10')) {
        return new Response(JSON.stringify({ supported: true, sessions: [sampleStats] }), { status: 200 });
      }
      if (s.includes('100.64.0.11')) {
        return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 });
      }
      return new Response('', { status: 500 });
    }) as unknown as typeof fetch;

    const mon = new RdpOutgoingMonitor({
      platform: 'win32',
      now: () => now,
      execFileFn,
      fetchFn,
      tailnetNodes: {
        resolve: async (ip) => {
          const n = nodes[ip];
          if (!n) throw new Error('not found');
          return { ip, node: n };
        },
      },
      collabPeers: {
        resolve: (name) => peers[name],
        refresh: async () => Object.values(peers),
      },
    });

    const first = await mon.list();
    expect(first.sessions).toHaveLength(3);
    expect(first.sessions[0]).toEqual({ nodeId: 'n10', name: 'win-a', host: '100.64.0.10', stats: sampleStats });
    expect(first.sessions[1]).toMatchObject({ nodeId: 'n11', name: 'win-b', stats: null, reason: '对方开启了访问令牌或不在 Tailscale 模式，看不到指标' });
    expect(first.sessions[2]).toMatchObject({ nodeId: 'n12', name: 'win-c', stats: null, reason: '对方没有安装 Cosyee，看不到指标' });

    // 1.5 秒内命中缓存
    now += 1000;
    await mon.list();
    expect(execFileFn).toHaveBeenCalledTimes(1);

    // 超过 1.5 秒重新拉取
    now += 1000;
    await mon.list();
    expect(execFileFn).toHaveBeenCalledTimes(2);
  });
});
