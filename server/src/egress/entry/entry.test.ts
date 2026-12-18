import { once } from 'node:events';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { fault, type NamespaceNetwork, type VmStatus } from '../../engine/contract.js';
import { transportPair, waitFor } from '../../vm/testkit.ts';
import { serveNamespaceTunnel, type NamespaceDial } from '../../../../engine-host/egress-guest.ts';
import {
  createNamespaceEntries, createTunnelHost,
  type MihomoUpstream, type NamespaceEntry, type NamespaceEntryEvent,
  type NamespaceEntryState, type TunnelHost,
} from './index.js';
import {
  connectBuffered, fakeMihomo, startTcpServer,
  type BufferedSocket, type FakeMihomo, type TcpServerHandle,
} from './testSupport.js';

type NetworkState = ReturnType<NamespaceNetwork['state']>;

function makeVm(initial: VmStatus['state']) {
  let status: VmStatus = { kind: 'wsl2', state: initial };
  const listeners = new Set<(status: VmStatus) => void>();
  let calls = 0;
  const source = {
    async status(): Promise<VmStatus> { calls++; return status; },
    onState(cb: (status: VmStatus) => void) {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
  };
  return {
    source,
    statusCalls: () => calls,
    listenerCount: () => listeners.size,
    state: () => status.state,
    set(state: VmStatus['state'], reason?: string) {
      status = { kind: 'wsl2', state, ...(reason ? { reason } : {}) };
      for (const cb of [...listeners]) cb(status);
    },
  };
}

function makeNetwork(initial: Record<string, NetworkState>) {
  const states = new Map(Object.entries(initial));
  const listeners = new Set<(namespaceId: string, state: NetworkState) => void>();
  const source = {
    state(namespaceId: string): NetworkState { return states.get(namespaceId) ?? 'idle'; },
    onState(cb: (namespaceId: string, state: NetworkState) => void) {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
  };
  return {
    source,
    listenerCount: () => listeners.size,
    set(namespaceId: string, state: NetworkState) {
      states.set(namespaceId, state);
      for (const cb of [...listeners]) cb(namespaceId, state);
    },
  };
}

function tcpDial(upstream: MihomoUpstream, signal: AbortSignal): Promise<Duplex> {
  return new Promise<Duplex>((resolve, reject) => {
    if (signal.aborted) { reject(fault('CANCELLED', '取消')); return; }
    const socket = connect({ host: upstream.host, port: upstream.port, allowHalfOpen: true });
    const onAbort = () => {
      socket.destroy();
      reject(fault('CANCELLED', '取消'));
    };
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    socket.on('error', () => {});
    socket.once('connect', () => {
      cleanup();
      resolve(socket);
    });
    socket.once('error', err => {
      cleanup();
      reject(fault('EGRESS_BLOCKED', '连接失败', { cause: err, retryable: true }));
    });
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function setup(options: {
  vmState?: VmStatus['state'];
  namespaceState?: NetworkState;
  handshakeTimeoutMs?: number;
  maxConnections?: number;
  namespaces?: Record<string, MihomoUpstream>;
  dial?: NamespaceDial;
} = {}) {
  const gateway = await fakeMihomo();
  const origin = await startTcpServer(socket => {
    socket.on('data', chunk => socket.write(Buffer.concat([Buffer.from('ORIGIN:'), chunk])));
    socket.on('end', () => socket.end());
  });
  const pair = transportPair();
  await pair.open();
  const dialCalls: MihomoUpstream[] = [];
  const baseDial: NamespaceDial = options.dial ?? tcpDial;
  const stopGuest = serveNamespaceTunnel(pair.server, {
    namespaces: options.namespaces ?? { ns1: { host: '127.0.0.1', port: gateway.port } },
    dial: async (upstream, signal) => {
      dialCalls.push(upstream);
      return baseDial(upstream, signal);
    },
  });
  const tunnel: TunnelHost = createTunnelHost(pair.client);
  const vm = makeVm(options.vmState ?? 'running');
  const network = makeNetwork({ ns1: options.namespaceState ?? 'ok' });
  const entries = createNamespaceEntries({
    tunnel,
    vm: vm.source,
    network: network.source,
    handshakeTimeoutMs: options.handshakeTimeoutMs,
    maxConnections: options.maxConnections,
  });
  const events: NamespaceEntryEvent[] = [];
  const offEvents = entries.onState(event => events.push(event));
  const entry = await entries.namespaceEntry('ns1');
  const entryStates: NamespaceEntryState[] = [];
  const offEntry = entry.onState(state => entryStates.push(state));
  let closed = false;
  return {
    gateway, origin, pair, dialCalls, stopGuest, tunnel, vm, network,
    entries, events, entry, entryStates,
    async close() {
      if (closed) return;
      closed = true;
      offEntry();
      offEvents();
      await entries.close();
      tunnel.close();
      stopGuest();
      pair.close();
      await origin.close();
      await gateway.close();
    },
  };
}

function parseEntry(entry: NamespaceEntry) {
  const http = /^http:\/\/([^:]+):([^@]+)@127\.0\.0\.1:(\d+)$/.exec(entry.httpProxyUrl);
  const socks = /^socks5:\/\/([^:]+):([^@]+)@127\.0\.0\.1:(\d+)$/.exec(entry.socksUrl);
  expect(http, entry.httpProxyUrl.replace(/:\/\/.*@/, '://***@')).toBeTruthy();
  expect(socks, entry.socksUrl.replace(/:\/\/.*@/, '://***@')).toBeTruthy();
  const user = decodeURIComponent(http![1]!);
  const pass = decodeURIComponent(http![2]!);
  const port = Number(http![3]!);
  const socksUser = decodeURIComponent(socks![1]!);
  const socksPass = decodeURIComponent(socks![2]!);
  const socksPort = Number(socks![3]!);
  expect(socksPort).toBe(port);
  expect(socksUser).toBe(user);
  expect(socksPass).toBe(pass);
  expect(user.length).toBeGreaterThan(16);
  expect(pass.length).toBeGreaterThan(16);
  return { user, pass, port };
}

function authHeader(user: string, pass: string, mode: 'ok' | 'missing' | 'wrong') {
  if (mode === 'missing') return '';
  if (mode === 'wrong') return `Proxy-Authorization: Basic ${Buffer.from('bad:bad').toString('base64')}\r\n`;
  return `Proxy-Authorization: Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}\r\n`;
}

function readHttpHeadText(head: Buffer): string {
  return head.toString('latin1');
}

function headerValue(head: string, name: string): string | undefined {
  const match = new RegExp(`^${name}:\\s*(.+)$`, 'im').exec(head);
  return match?.[1]?.trim();
}

async function readHttpResponse(client: BufferedSocket) {
  const head = readHttpHeadText(await client.readUntil('\r\n\r\n'));
  const length = Number(headerValue(head, 'content-length') ?? 0);
  const body = length > 0 ? (await client.read(length)).toString('utf8') : '';
  return { head, body };
}

async function httpConnect(
  port: number, user: string, pass: string, mode: 'ok' | 'missing' | 'wrong' = 'ok',
  target = 'example.test:443',
) {
  const client = await connectBuffered(port);
  client.write(
    `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${authHeader(user, pass, mode)}\r\n`,
  );
  return { client };
}

async function httpGet(port: number, user: string, pass: string, mode: 'ok' | 'missing' | 'wrong' = 'ok') {
  const client = await connectBuffered(port);
  client.write(
    `GET http://example.test/path HTTP/1.1\r\nHost: example.test\r\n${authHeader(user, pass, mode)}\r\n`,
  );
  return client;
}

interface SocksResult {
  client: BufferedSocket;
  selection: Buffer;
  authReply?: Buffer;
  reply?: Buffer;
  rep?: number;
}

async function socksAttempt(
  port: number,
  user: string,
  pass: string,
  options: {
    methods?: number[];
    authUser?: string;
    authPass?: string;
    command?: number;
    domain?: string;
  } = {},
): Promise<SocksResult> {
  const client = await connectBuffered(port);
  const methods = options.methods ?? [0, 2];
  client.write(Buffer.from([0x05, methods.length, ...methods]));
  const selection = await client.read(2);
  if (selection[0] !== 0x05 || selection[1] === 0xff) {
    return { client, selection };
  }
  if (selection[1] === 0x02) {
    const username = Buffer.from(options.authUser ?? user, 'utf8');
    const password = Buffer.from(options.authPass ?? pass, 'utf8');
    client.write(Buffer.concat([
      Buffer.from([0x01, username.length]), username,
      Buffer.from([password.length]), password,
    ]));
    const authReply = await client.read(2);
    if (authReply[0] !== 0x01 || authReply[1] !== 0x00) {
      return { client, selection, authReply };
    }
    const command = options.command ?? 0x01;
    const domain = options.domain !== undefined ? Buffer.from(options.domain, 'utf8') : undefined;
    const request = domain
      ? Buffer.concat([Buffer.from([0x05, command, 0x00, 0x03, domain.length]), domain, Buffer.from([0x00, 0x50])])
      : Buffer.from([0x05, command, 0x00, 0x01, 127, 0, 0, 1, 0x00, 0x50]);
    client.write(request);
    const head = await client.read(4);
    let address: Buffer = Buffer.alloc(0);
    if (head[3] === 0x01) address = await client.read(4);
    else if (head[3] === 0x04) address = await client.read(16);
    else if (head[3] === 0x03) {
      const len = (await client.read(1))[0]!;
      address = len ? await client.read(len) : Buffer.alloc(0);
    }
    const replyPort = await client.read(2);
    const reply = Buffer.concat([head, address, replyPort]);
    return { client, selection, authReply, reply, rep: head[1] };
  }
  return { client, selection };
}

let activeEnv: Awaited<ReturnType<typeof setup>> | undefined;

async function useEnv(options?: Parameters<typeof setup>[0]) {
  activeEnv = await setup(options);
  return activeEnv;
}

async function teardown() {
  const env = activeEnv;
  activeEnv = undefined;
  if (env) await env.close();
}

async function expectDisconnected(client: BufferedSocket) {
  try {
    await waitFor(() => client.socket.readableEnded || client.socket.destroyed, 1000);
  } finally {
    client.destroy();
  }
}

describe('Namespace 本地代理入口', () => {
  it('HTTP CONNECT 与普通 HTTP 经隧道交给 mihomo，剥离本地凭据头，回显/响应正常', async () => {
    const env = await useEnv();
    try {
      const { user, pass, port } = parseEntry(env.entry);
      expect(env.entry.state().status).toBe('up');
      expect(env.vm.statusCalls()).toBe(1);
      expect(env.dialCalls).toEqual([]);

      const connectClient = await httpConnect(port, user, pass);
      const connectHead = readHttpHeadText(await connectClient.client.readUntil('\r\n\r\n'));
      expect(connectHead.startsWith('HTTP/1.1 200')).toBe(true);
      connectClient.client.write('ping-connect');
      expect((await connectClient.client.read(12)).toString('utf8')).toBe('ping-connect');
      expect(env.gateway.requests[0]).toMatchObject({ kind: 'http', target: 'example.test:443' });
      expect(env.gateway.requests[0]!.line).toBe('CONNECT example.test:443 HTTP/1.1');
      expect(env.gateway.requests[0]!.raw).not.toMatch(/proxy-authorization/i);
      expect(env.dialCalls[0]).toEqual({ host: '127.0.0.1', port: env.gateway.port });
      connectClient.client.destroy();

      const getClient = await httpGet(port, user, pass);
      const response = await readHttpResponse(getClient);
      expect(response.head).toContain('200 OK');
      expect(response.head).toContain('X-Fake-Gateway: math');
      expect(response.body).toBe('hello\n');
      expect(env.gateway.requests[1]!.line).toBe('GET http://example.test/path HTTP/1.1');
      expect(env.gateway.requests[1]!.raw).not.toMatch(/proxy-authorization/i);
      getClient.destroy();
    } finally {
      await teardown();
    }
  });

  it('SOCKS5 用户名密码认证后 CONNECT 回显，greeting 必须提供 0x02', async () => {
    const env = await useEnv();
    try {
      const { user, pass, port } = parseEntry(env.entry);
      const success = await socksAttempt(port, user, pass, { domain: 'example.test' });
      expect(success.selection).toEqual(Buffer.from([0x05, 0x02]));
      expect(success.authReply).toEqual(Buffer.from([0x01, 0x00]));
      expect(success.rep).toBe(0);
      success.client.write('socks-echo');
      expect((await success.client.read(10)).toString('utf8')).toBe('socks-echo');
      expect(env.gateway.requests[0]).toMatchObject({ kind: 'socks', target: 'example.test:80' });
      expect(env.gateway.requests[0]!.line).toBe('CONNECT example.test:80');
      success.client.destroy();

      const noAuthOnly = await socksAttempt(port, user, pass, { methods: [0] });
      expect(noAuthOnly.selection).toEqual(Buffer.from([0x05, 0xff]));
      noAuthOnly.client.destroy();
      expect(env.gateway.requests.length).toBe(1);

      const unknownAtypClient = await connectBuffered(port);
      unknownAtypClient.write(Buffer.from([0x05, 0x01, 0x02]));
      expect(await unknownAtypClient.read(2)).toEqual(Buffer.from([0x05, 0x02]));
      const u = Buffer.from(user);
      const p = Buffer.from(pass);
      unknownAtypClient.write(Buffer.concat([
        Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p,
      ]));
      expect(await unknownAtypClient.read(2)).toEqual(Buffer.from([0x01, 0x00]));
      unknownAtypClient.write(Buffer.from([0x05, 0x01, 0x00, 0x09, 0x00, 0x00]));
      const reply = await unknownAtypClient.read(10);
      expect(reply[1]).toBe(0x08);
      unknownAtypClient.destroy();
    } finally {
      await teardown();
    }
  });

  it.each([
    { name: '空域名', command: 0x01, domain: '', rep: 0x01 },
    { name: 'BIND', command: 0x02, domain: 'example.test', rep: 0x07 },
    { name: 'UDP ASSOCIATE', command: 0x03, domain: 'example.test', rep: 0x07 },
  ])('SOCKS5 入口拒绝 $name 并关闭，不拨号', async ({ command, domain, rep }) => {
    const env = await useEnv();
    try {
      const { user, pass, port } = parseEntry(env.entry);
      const result = await socksAttempt(port, user, pass, { methods: [2], command, domain });
      expect(result.selection).toEqual(Buffer.from([0x05, 0x02]));
      expect(result.authReply).toEqual(Buffer.from([0x01, 0x00]));
      expect(result.reply).toEqual(Buffer.from([0x05, rep, 0, 1, 0, 0, 0, 0, 0, 0]));
      expect(env.dialCalls).toEqual([]);
      expect(env.gateway.requests).toEqual([]);
      await expectDisconnected(result.client);
    } finally {
      await teardown();
    }
  });

  it('SOCKS4 和非大写 ASCII 首字节立即断开，不等握手超时、不拨号', async () => {
    const env = await useEnv();
    try {
      const { port } = parseEntry(env.entry);
      for (const first of [Buffer.from([4, 1, 0, 80, 127, 0, 0, 1, 0]), 'c', '@', '[', Buffer.from([0xff])]) {
        const client = await connectBuffered(port);
        client.write(first);
        await expectDisconnected(client);
      }
      expect(env.dialCalls).toEqual([]);
    } finally {
      await teardown();
    }
  });

  it('握手总时限覆盖首字节、HTTP 半包、SOCKS5 greeting、认证和请求半包，不拨号', async () => {
    const env = await useEnv({ handshakeTimeoutMs: 150 });
    try {
      const { user, pass, port } = parseEntry(env.entry);
      const greeting = Buffer.from([5, 1, 2]);
      const auth = Buffer.concat([Buffer.from([1, user.length]), Buffer.from(user), Buffer.from([pass.length]), Buffer.from(pass)]);
      await Promise.all([
        null,
        'CONNECT example.test:443 HTTP/1.1\r\nHost: example.test\r\n',
        Buffer.from([5, 2, 2]),
        Buffer.concat([greeting, auth.subarray(0, -1)]),
        Buffer.concat([greeting, auth, Buffer.from([5, 1, 0, 3, 2, 97])]),
      ].map(async data => {
        const client = await connectBuffered(port);
        if (data) client.write(data);
        await expectDisconnected(client);
      }));
      expect(env.dialCalls).toEqual([]);
      expect(env.gateway.connections()).toBe(0);
    } finally {
      await teardown();
    }
  });

  it('SOCKS5 认证成功不重置握手总时限', async () => {
    const env = await useEnv({ handshakeTimeoutMs: 100 });
    try {
      const { user, pass, port } = parseEntry(env.entry);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const client = await connectBuffered(port);
      const selected = once(client.socket, 'data');
      client.write(Buffer.from([5, 1, 2]));
      expect((await selected)[0]).toEqual(Buffer.from([5, 2]));
      vi.advanceTimersByTime(80);
      const authenticated = once(client.socket, 'data');
      client.write(Buffer.concat([
        Buffer.from([1, user.length]), Buffer.from(user), Buffer.from([pass.length]), Buffer.from(pass),
      ]));
      expect((await authenticated)[0]).toEqual(Buffer.from([1, 0]));
      vi.advanceTimersByTime(20);
      vi.useRealTimers();
      await expectDisconnected(client);
      expect(env.dialCalls).toEqual([]);
    } finally {
      vi.useRealTimers();
      await teardown();
    }
  });

  it('慢握手占用唯一名额，到期释放，新连接和已建立隧道正常传输', async () => {
    const env = await useEnv({ maxConnections: 1, handshakeTimeoutMs: 250 });
    try {
      const { user, pass, port } = parseEntry(env.entry);
      const slow = await connectBuffered(port);
      try {
        slow.write(Buffer.from([5, 1, 2]));
        expect(await slow.read(2)).toEqual(Buffer.from([5, 2]));
        const excess = await connectBuffered(port);
        await expectDisconnected(excess);
        expect(slow.socket.readableEnded || slow.socket.destroyed).toBe(false);
        // 保留客户端写端，验证入口自行回收名额。
        await waitFor(() => slow.socket.readableEnded || slow.socket.destroyed, 1000);
        expect(env.dialCalls).toEqual([]);

        const { client } = await httpConnect(port, user, pass);
        expect((await readHttpResponse(client)).head).toContain('200 Connection Established');
        await new Promise(resolve => setTimeout(resolve, 300));
        expect(client.socket.readableEnded || client.socket.destroyed).toBe(false);
        client.write('ping');
        expect((await client.read(4)).toString()).toBe('ping');
        client.destroy();
        expect(env.dialCalls).toHaveLength(1);
      } finally {
        slow.destroy();
      }
    } finally {
      await teardown();
    }
  });

  it('拒绝应答后不依赖客户端关闭写端即释放连接名额，后续连接可正常握手拨号', async () => {
    const env = await useEnv({ maxConnections: 1 });
    let rejected: BufferedSocket | undefined;
    let accepted: BufferedSocket | undefined;
    try {
      const { user, pass, port } = parseEntry(env.entry);
      rejected = await connectBuffered(port);
      rejected.write(
        `CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n${authHeader(user, pass, 'wrong')}\r\n`,
      );
      const response = await readHttpResponse(rejected);
      expect(response.head.startsWith('HTTP/1.1 407')).toBe(true);
      // 保留客户端写端，验证入口拒绝后自行销毁连接并释放名额，不等客户端回送 FIN。
      expect(rejected.socket.writableEnded).toBe(false);

      const deadline = Date.now() + 1000;
      let lastError: unknown;
      while (Date.now() < deadline) {
        let candidate: BufferedSocket | undefined;
        try {
          candidate = (await httpConnect(port, user, pass)).client;
          const head = readHttpHeadText(await candidate.readUntil('\r\n\r\n'));
          if (!head.startsWith('HTTP/1.1 200')) throw new Error(`意外应答：${head.split('\r\n')[0]}`);
          accepted = candidate;
          break;
        } catch (err) {
          lastError = err;
          candidate?.destroy();
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      if (!accepted) throw lastError ?? new Error('等待连接名额释放超时');
      accepted.write('after-reject');
      expect((await accepted.read(12)).toString('utf8')).toBe('after-reject');
      expect(env.gateway.requests).toHaveLength(1);
      expect(env.gateway.requests[0]!.line).toBe('CONNECT example.test:443 HTTP/1.1');
      expect(env.dialCalls).toHaveLength(1);
    } finally {
      rejected?.destroy();
      accepted?.destroy();
      await teardown();
    }
  });

  it('HTTP 缺/错凭据返回 407，SOCKS 错凭据 auth 失败，均不拨号、不连 origin', async () => {
    const env = await useEnv();
    try {
      const { user, pass, port } = parseEntry(env.entry);
      for (const mode of ['missing', 'wrong'] as const) {
        const client = await httpConnect(port, user, pass, mode);
        const { head, body } = await readHttpResponse(client.client);
        expect(head.startsWith('HTTP/1.1 407')).toBe(true);
        expect(headerValue(head, 'proxy-authenticate')).toContain('Basic realm=');
        expect(body).toContain('凭据');
        client.client.destroy();
      }
      expect(env.dialCalls).toEqual([]);
      expect(env.gateway.requests).toEqual([]);
      expect(env.origin.connections()).toBe(0);

      const badSocks = await socksAttempt(port, user, pass, { authUser: 'bad', authPass: 'bad' });
      expect(badSocks.selection).toEqual(Buffer.from([0x05, 0x02]));
      expect(badSocks.authReply).toEqual(Buffer.from([0x01, 0x01]));
      badSocks.client.destroy();
      expect(env.dialCalls).toEqual([]);
      expect(env.gateway.requests).toEqual([]);
      expect(env.origin.connections()).toBe(0);
    } finally {
      await teardown();
    }
  });

  it('Namespace 停止、VM 未运行、隧道断开时 HTTP 返回 502、SOCKS 返回失败码，且不直连', async () => {
    for (const scenario of [
      { name: 'namespace', options: { namespaceState: 'idle' as const }, reason: 'Namespace 已停止' },
      { name: 'vm', options: { vmState: 'stopped' as const }, reason: '虚拟机未运行' },
    ]) {
      const env = await useEnv(scenario.options);
      try {
        const { user, pass, port } = parseEntry(env.entry);
        expect(env.entry.state().status).toBe('down');
        expect(env.entry.state().reason).toBe(scenario.reason);
        const connectClient = await httpConnect(port, user, pass, 'ok', `127.0.0.1:${env.origin.port}`);
        const response = await readHttpResponse(connectClient.client);
        expect(response.head.startsWith('HTTP/1.1 502')).toBe(true);
        expect(response.head).toContain('Connection: close');
        expect(response.body).toContain(scenario.reason);
        connectClient.client.destroy();

        const socks = await socksAttempt(port, user, pass);
        expect(socks.selection).toEqual(Buffer.from([0x05, 0x02]));
        expect(socks.authReply).toEqual(Buffer.from([0x01, 0x00]));
        expect(socks.rep).toBe(0x01);
        socks.client.destroy();

        expect(env.dialCalls).toEqual([]);
        expect(env.gateway.requests).toEqual([]);
        expect(env.origin.connections()).toBe(0);
        expect(env.gateway.connections()).toBe(0);
      } finally {
        await teardown();
      }
    }

    const env = await useEnv();
    try {
      const { user, pass, port } = parseEntry(env.entry);
      env.pair.close();
      await waitFor(() => env.tunnel.state().state === 'down');
      const connectClient = await httpConnect(port, user, pass, 'ok', `127.0.0.1:${env.origin.port}`);
      const response = await readHttpResponse(connectClient.client);
      expect(response.head.startsWith('HTTP/1.1 502')).toBe(true);
      expect(response.body).toContain('隧道已断开');
      connectClient.client.destroy();

      const socks = await socksAttempt(port, user, pass);
      expect(socks.selection).toEqual(Buffer.from([0x05, 0x02]));
      expect(socks.authReply).toEqual(Buffer.from([0x01, 0x00]));
      expect(socks.rep).toBe(0x01);
      socks.client.destroy();

      expect(env.dialCalls).toEqual([]);
      expect(env.gateway.requests).toEqual([]);
      expect(env.origin.connections()).toBe(0);
    } finally {
      await teardown();
    }
  });

  it('隧道主动关闭立即通知入口 down，后续请求返回 502 / REP 0x01 且不再打开流', async () => {
    const env = await useEnv();
    try {
      const { user, pass, port } = parseEntry(env.entry);
      const open = vi.spyOn(env.tunnel, 'open');
      env.tunnel.close();
      expect(env.tunnel.state()).toEqual({ state: 'down', reason: '隧道已关闭' });
      await waitFor(() => env.entry.state().status === 'down', 500);
      expect(env.entries.state('ns1')).toEqual({ status: 'down', reason: '隧道已关闭' });
      const { client } = await httpConnect(port, user, pass, 'ok', '127.0.0.1:' + env.origin.port);
      const response = await readHttpResponse(client);
      expect(response.head).toContain('502 Bad Gateway');
      expect(response.body).toBe('代理入口不可用：隧道已关闭');
      client.destroy();
      const socks = await socksAttempt(port, user, pass);
      expect(socks.rep).toBe(0x01);
      socks.client.destroy();
      expect(open).not.toHaveBeenCalled();
      expect(env.dialCalls).toEqual([]);
      expect(env.origin.connections()).toBe(0);
      expect(env.entryStates).toEqual([{ status: 'down', reason: '隧道已关闭' }]);
    } finally {
      await teardown();
    }
  });

  it('已建立的流随隧道关闭，入口保持 down', async () => {
    const env = await useEnv();
    try {
      const { user, pass, port } = parseEntry(env.entry);
      const { client } = await httpConnect(port, user, pass);
      expect((await readHttpResponse(client)).head).toContain('200 Connection Established');
      env.tunnel.close();
      await expectDisconnected(client);
      expect(env.entry.state()).toEqual({ status: 'down', reason: '隧道已关闭' });
      expect(env.entryStates).toEqual([env.entry.state()]);
    } finally {
      await teardown();
    }
  });

  it('打开流期间关闭隧道，取消错误不会覆盖 down 或 502 原因', async () => {
    const env = await useEnv({
      dial: (_upstream, signal) => new Promise<Duplex>((_, reject) => {
        signal.addEventListener('abort', () => reject(fault('CANCELLED', '取消拨号')), { once: true });
      }),
    });
    try {
      const { user, pass, port } = parseEntry(env.entry);
      const { client } = await httpConnect(port, user, pass);
      await waitFor(() => env.dialCalls.length === 1);
      env.tunnel.close();
      const response = await readHttpResponse(client);
      expect(response.head).toContain('502 Bad Gateway');
      expect(response.body).toBe('代理入口不可用：隧道已关闭');
      client.destroy();
      expect(env.entryStates).toEqual([{ status: 'down', reason: '隧道已关闭' }]);
    } finally {
      await teardown();
    }
  });

  it('隧道打开失败（客户端不在 guest 白名单）返回 502 并发出 error 事件', async () => {
    const env = await useEnv({ namespaces: { other: { host: '127.0.0.1', port: 1 } } });
    try {
      const { user, pass, port } = parseEntry(env.entry);
      expect(env.entry.state().status).toBe('up');
      const client = await httpConnect(port, user, pass);
      const response = await readHttpResponse(client.client);
      expect(response.head.startsWith('HTTP/1.1 502')).toBe(true);
      expect(response.body).toContain('目标不在允许列表');
      client.client.destroy();
      expect(env.entry.state()).toMatchObject({ status: 'error', reason: '目标不在允许列表' });
      await waitFor(() => env.events.some(event => event.status === 'error' && event.reason === '目标不在允许列表'));
      expect(env.dialCalls).toEqual([]);
      expect(env.gateway.requests).toEqual([]);
      expect(env.origin.connections()).toBe(0);
    } finally {
      await teardown();
    }
  });

  it('状态事件 up/down/error 转换完整、不含凭据；console 无凭据输出', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(method =>
      vi.spyOn(console, method).mockImplementation(() => {}));
    let env: Awaited<ReturnType<typeof setup>> | undefined;
    try {
      env = await useEnv();
      const { user, pass, port } = parseEntry(env.entry);
      await waitFor(() => env!.events.some(event => event.status === 'up'));
      expect(env.events.filter(event => event.status === 'up').length).toBeGreaterThanOrEqual(1);

      env.network.set('ns1', 'idle');
      await waitFor(() => env!.entry.state().status === 'down' && env!.entry.state().reason === 'Namespace 已停止');
      env.network.set('ns1', 'ok');
      await waitFor(() => env!.entry.state().status === 'up');
      env.vm.set('stopped');
      await waitFor(() => env!.entry.state().status === 'down' && env!.entry.state().reason === '虚拟机未运行');
      env.vm.set('running');
      await waitFor(() => env!.entry.state().status === 'up');
      for (const [state, reason] of [
        ['blocked', 'Namespace 没有可用节点'],
        ['applying', 'Namespace 正在切换出口'],
        ['fault', 'Namespace 网关故障'],
      ] as const) {
        env.network.set('ns1', state);
        await waitFor(() => env!.entry.state().status === 'down' && env!.entry.state().reason === reason);
        env.network.set('ns1', 'ok');
        await waitFor(() => env!.entry.state().status === 'up');
      }
      await waitFor(() => env!.events.some(event => event.status === 'down'));
      expect(env.entryStates.some(state => state.status === 'down')).toBe(true);
      expect(env.entryStates.some(state => state.status === 'up')).toBe(true);
      const serialized = JSON.stringify({ events: env.events, states: env.entryStates });
      expect(serialized).not.toContain(user);
      expect(serialized).not.toContain(pass);
      expect(serialized).not.toContain(env.entry.httpProxyUrl);
      expect(serialized).not.toContain(env.entry.socksUrl);

      env.pair.close();
      await waitFor(() => env!.entry.state().status === 'down' && env!.entry.state().reason === '隧道已断开');
      await waitFor(() => env!.events.some(event => event.status === 'down' && event.reason === '隧道已断开'));
    } finally {
      await teardown();
      const calls = spies.flatMap(spy => spy.mock.calls).map(args => args.map(String).join(' ')).join('\n');
      for (const spy of spies) spy.mockRestore();
      if (env) {
        const { user, pass } = parseEntry(env.entry);
        expect(calls).not.toContain(user);
        expect(calls).not.toContain(pass);
      }
    }
  });

  it('VM 初始化超时后可重试，并发共享初始化，迟到的状态不覆盖重试结果', async () => {
    const vm = makeVm('running');
    let finishLate!: (status: VmStatus) => void;
    const status = vi.spyOn(vm.source, 'status').mockImplementationOnce(() =>
      new Promise(resolve => { finishLate = resolve; }));
    const entries = createNamespaceEntries({ vm: vm.source, vmInitTimeoutMs: 50 });
    try {
      const timeout = { code: 'TIMEOUT', message: '虚拟机状态初始化超时', error: { retryable: true } };
      await Promise.all(['ns1', 'ns2'].map(id => expect(entries.namespaceEntry(id)).rejects.toMatchObject(timeout)));
      expect(status).toHaveBeenCalledTimes(1);
      expect(entries.state('ns1')).toBeUndefined();
      const entry = await entries.namespaceEntry('ns1');
      expect(status).toHaveBeenCalledTimes(2);
      expect(entry.state().reason).toBe('隧道未连接');
      finishLate({ kind: 'wsl2', state: 'stopped' });
      await new Promise(resolve => setImmediate(resolve));
      const other = await entries.namespaceEntry('ns2');
      expect(other.state().reason).toBe('隧道未连接');
      expect(status).toHaveBeenCalledTimes(2);
    } finally {
      await entries.close();
    }
  }, 1500);

  it('VM 状态悬挂时 close 立即取消所有等待并拒绝新的获取', async () => {
    const vm = makeVm('running');
    const status = vi.spyOn(vm.source, 'status').mockImplementation(() => new Promise(() => {}));
    const entries = createNamespaceEntries({ vm: vm.source });
    const cancelled = { code: 'CANCELLED', message: '入口管理器已关闭' };
    const pending = ['ns1', 'ns1', 'ns2'].map(id => entries.namespaceEntry(id));
    await waitFor(() => status.mock.calls.length === 1);
    const closing = entries.close();
    pending.push(entries.namespaceEntry('ns3'));
    await Promise.all([closing, ...pending.map(p => expect(p).rejects.toMatchObject(cancelled))]);
    await expect(entries.namespaceEntry('ns1')).rejects.toMatchObject(cancelled);
    expect(vm.listenerCount()).toBe(0);
    expect(entries.state('ns1')).toBeUndefined();
  }, 1500);

  it('close 与新建或复用入口并发时均拒绝交付句柄', async () => {
    const entries = createNamespaceEntries({});
    const entry = await entries.namespaceEntry('ns1');
    const pending = [entries.namespaceEntry('ns1'), entries.namespaceEntry('ns2')];
    const closing = entries.close();
    const results = await Promise.allSettled(pending);
    await closing;
    for (const result of results) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected') expect(result.reason.code).toBe('CANCELLED');
    }
    expect(entry.state().reason).toBe('入口已关闭');
    expect(entries.state('ns2')).toBeUndefined();
  });

  it('close 幂等，清理监听/在途连接/隧道流，重复获取和重建入口语义正确', async () => {
    const env = await useEnv();
    try {
      const { user, pass, port } = parseEntry(env.entry);
      expect(await env.entries.namespaceEntry('ns1')).toBe(env.entry);
      const inFlight = await httpConnect(port, user, pass);
      expect(readHttpHeadText(await inFlight.client.readUntil('\r\n\r\n')).startsWith('HTTP/1.1 200')).toBe(true);
      await env.entries.close();
      await env.entries.close();
      await waitFor(() => inFlight.client.socket.readableEnded || inFlight.client.socket.destroyed);
      inFlight.client.destroy();
      expect(env.vm.listenerCount()).toBe(0);
      expect(env.network.listenerCount()).toBe(0);
      await expect(env.entries.namespaceEntry('ns1')).rejects.toMatchObject({ code: 'CANCELLED' });
      await expect(env.entries.namespaceEntry('bad id')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect(env.entries.state('ns1')).toBeUndefined();
      expect(env.events.some(event => event.status === 'down' && event.reason === '入口已关闭')).toBe(true);

      const fresh = await setup();
      try {
        const parsed = parseEntry(fresh.entry);
        const oldPort = parsed.port;
        await fresh.entry.close();
        expect(fresh.entry.state()).toMatchObject({ status: 'down', reason: '入口已关闭' });
        await expect(connectBuffered(oldPort)).rejects.toThrow();
        const recreated = await fresh.entries.namespaceEntry('ns1');
        expect(recreated).not.toBe(fresh.entry);
        expect(parseEntry(recreated).port).not.toBe(oldPort);
        expect(await fresh.entries.namespaceEntry('ns1')).toBe(recreated);
      } finally {
        await fresh.close();
      }
    } finally {
      await teardown();
    }
  });

  it('HTTP 请求头超过 64 KiB 直接关闭连接，不拨号', async () => {
    const env = await useEnv();
    try {
      const { user, pass, port } = parseEntry(env.entry);
      const client = await connectBuffered(port);
      const closed = new Promise<void>(resolve => {
        client.socket.once('end', resolve);
        client.socket.once('close', resolve);
      });
      client.write(
        `GET http://example.test/ HTTP/1.1\r\nHost: example.test\r\n` +
        `X-Big: ${'a'.repeat(70 * 1024)}\r\n${authHeader(user, pass, 'ok')}\r\n`,
      );
      await Promise.race([
        closed,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('连接未关闭')), 3000)),
      ]);
      client.destroy();
      expect(env.dialCalls).toEqual([]);
      expect(env.gateway.requests).toEqual([]);
      expect(env.origin.connections()).toBe(0);
    } finally {
      await teardown();
    }
  });
});
