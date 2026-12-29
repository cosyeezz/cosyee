import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { BUILTIN_PRICES, type CollabInfo, type TailnetNode, type TailnetOverview } from '@cosyee/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CollabDb } from './db.js';
import { Mailbox } from './mailbox.js';
import { COLLAB_PORT, CollabPeers } from './peers.js';
import { createHandler } from '../http.js';
import { StateStore, Workspaces } from '../workspaces.js';
import { TestStores } from '../../test-setup/state-stores.js';
import { DotState } from '../state.js';
import { defaultCollabWorkspace } from '../paths.js';
import { testSessions } from '../session/sessionFixture.js';
import { Pins } from '../pins.js';
import { Trash } from '../trash.js';
import { Previews } from '../preview.js';
import { Manager } from '../claude/manager.js';
import { testDual, testSessionStore } from '../engine/testing/testDual.js';

function makeNode(partial: Partial<TailnetNode> & { id: string; name: string }): TailnetNode {
  return {
    dns: `${partial.name}.tail1234.ts.net`,
    hostName: partial.name,
    ip: '100.64.0.10',
    ips: ['100.64.0.10'],
    os: 'macOS',
    self: false,
    online: true,
    lastSeen: null,
    keyExpiry: null,
    expired: false,
    cosyee: null,
    ...partial,
  };
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('CollabPeers', () => {
  it('并发探测可协同机器并过滤 android / ios / 离线 / 无 IP / 探测失败的节点，结果缓存 30s', async () => {
    let now = 10_000;
    const overview = vi.fn<() => Promise<TailnetOverview>>(async () => ({
      backendState: 'Running',
      version: '1.80.0',
      tailnet: 'tail1234.ts.net',
      self: makeNode({ id: 'self', name: 'Win-Box.tail1234.ts.net.', ip: '100.64.0.1', os: 'windows', self: true }),
      peers: [
        makeNode({ id: '1', name: 'Mac-Mini.tail1234.ts.net', ip: '100.64.0.2', os: 'macOS', online: true }),
        makeNode({ id: '2', name: 'ubuntu-srv', ip: '100.64.0.3', os: 'linux', online: true }),
        makeNode({ id: '3', name: 'pixel', ip: '100.64.0.4', os: 'android', online: true }),
        makeNode({ id: '4', name: 'iphone', ip: '100.64.0.5', os: 'iOS', online: true }),
        makeNode({ id: '5', name: 'offline-pc', ip: '100.64.0.6', os: 'windows', online: false }),
        makeNode({ id: '6', name: 'no-ip', ip: '', ips: [], os: 'linux', online: true }),
        makeNode({ id: '7', name: 'not-cosyee', ip: '100.64.0.7', os: 'linux', online: true }),
      ],
    }));

    const probedUrls: string[] = [];
    const fetchMock: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      probedUrls.push(url);
      if (url === `http://100.64.0.2:${COLLAB_PORT}/api/collab/info`) {
        const info: CollabInfo = {
          version: '0.5.0',
          machine: 'mac-mini',
          workspace: '/Users/alice',
          defaults: { model: 'sonnet', effort: 'medium' },
          os: 'macOS',
        };
        return jsonRes(info);
      }
      if (url === `http://100.64.0.3:${COLLAB_PORT}/api/collab/info`) {
        const info: CollabInfo = {
          version: '0.5.1',
          machine: 'ubuntu-srv',
          workspace: '/home/ubuntu',
          defaults: { model: 'opus', effort: 'high' },
        };
        return jsonRes(info);
      }
      return new Response('not found', { status: 404 });
    });

    const peers = new CollabPeers({
      overview,
      fetch: fetchMock,
      localAgentNames: () => ['Explore', 'Plan'],
      env: {},
      now: () => now,
      hostname: () => 'FALLBACK-HOST.local',
    });

    // 首次刷新未完成前同步返回空，selfName 兜底为 hostname 小写短名
    expect(peers.list()).toEqual([]);
    expect(peers.selfName()).toBe('fallback-host');

    const first = await peers.refresh();
    expect(probedUrls.sort()).toEqual([
      `http://100.64.0.2:${COLLAB_PORT}/api/collab/info`,
      `http://100.64.0.3:${COLLAB_PORT}/api/collab/info`,
      `http://100.64.0.7:${COLLAB_PORT}/api/collab/info`,
    ]);
    expect(first).toEqual([
      {
        name: 'mac-mini',
        agent: 'mac-mini',
        url: `http://100.64.0.2:${COLLAB_PORT}`,
        os: 'macOS',
        version: '0.5.0',
        workspace: '/Users/alice',
        online: true,
      },
      {
        name: 'ubuntu-srv',
        agent: 'ubuntu-srv',
        url: `http://100.64.0.3:${COLLAB_PORT}`,
        os: 'linux',
        version: '0.5.1',
        workspace: '/home/ubuntu',
        online: true,
      },
    ]);
    expect(peers.list()).toEqual(first);
    expect(peers.selfName()).toBe('win-box');
    expect(overview).toHaveBeenCalledTimes(1);

    // 30s 内再次 refresh 命中缓存，不重新探测
    now += 15_000;
    await peers.refresh();
    expect(overview).toHaveBeenCalledTimes(1);
    expect(probedUrls).toHaveLength(3);

    // force=true 绕过缓存强制重新探测
    await peers.refresh(true);
    expect(overview).toHaveBeenCalledTimes(2);
    expect(probedUrls).toHaveLength(6);

    // 超过 30s 后自动失效重新探测
    now += 31_000;
    await peers.refresh();
    expect(overview).toHaveBeenCalledTimes(3);
  });

  it('与本地 agent 重名时加 remote- 前缀（大小写不敏感），resolve 支持 name 和 agent', async () => {
    const overview = vi.fn<() => Promise<TailnetOverview>>(async () => ({
      backendState: 'Running',
      version: '1.80.0',
      tailnet: 'tail.ts.net',
      self: null,
      peers: [
        makeNode({ id: '1', name: 'Explore.tail.ts.net', ip: '100.64.0.2', os: 'macOS', online: true }),
        makeNode({ id: '2', name: 'studio', ip: '100.64.0.3', os: 'macOS', online: true }),
      ],
    }));

    const fetchMock: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      const isExplore = url.includes('100.64.0.2');
      return jsonRes({
        version: '0.5.0',
        machine: isExplore ? 'explore' : 'studio',
        workspace: '/tmp',
        defaults: { model: 'sonnet', effort: 'medium' },
        os: 'macOS',
      });
    });

    const peers = new CollabPeers({
      overview,
      fetch: fetchMock,
      localAgentNames: () => ['Explore', 'Plan', 'custom-agent'],
      env: {},
    });

    const list = await peers.refresh();
    expect(list.map((p) => ({ name: p.name, agent: p.agent }))).toEqual([
      { name: 'explore', agent: 'remote-explore' },
      { name: 'studio', agent: 'studio' },
    ]);

    expect(peers.resolve('explore')?.agent).toBe('remote-explore');
    expect(peers.resolve('remote-explore')?.name).toBe('explore');
    expect(peers.resolve('REMOTE-EXPLORE')?.name).toBe('explore');
    expect(peers.resolve('studio')?.name).toBe('studio');
    expect(peers.resolve('nonexistent')).toBeUndefined();
  });

  it('COSYEE_COLLAB_PEERS 覆盖发现结果：跳过 overview，探测 info，失败时 online=false 但保留在列表里', async () => {
    const overview = vi.fn<() => Promise<TailnetOverview>>(async () => {
      throw new Error('should not be called');
    });

    const fetchMock: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url === 'http://127.0.0.1:7880/api/collab/info') {
        return jsonRes({
          version: '0.6.0',
          machine: 'dev-b',
          workspace: 'D:\\work',
          defaults: { model: 'sonnet', effort: 'medium' },
          os: 'windows',
        });
      }
      throw new Error('ECONNREFUSED');
    });

    const peers = new CollabPeers({
      overview,
      fetch: fetchMock,
      localAgentNames: () => ['plan'],
      env: { COSYEE_COLLAB_PEERS: 'Plan=http://127.0.0.1:7880/, dead=http://127.0.0.1:7881' },
      hostname: () => 'Dev-Host.local',
    });

    const list = await peers.refresh();
    expect(overview).not.toHaveBeenCalled();
    expect(peers.selfName()).toBe('dev-host');
    expect(list).toEqual([
      {
        name: 'plan',
        agent: 'remote-plan',
        url: 'http://127.0.0.1:7880',
        os: 'windows',
        version: '0.6.0',
        workspace: 'D:\\work',
        online: true,
      },
      {
        name: 'dead',
        agent: 'dead',
        url: 'http://127.0.0.1:7881',
        online: false,
      },
    ]);
    expect(peers.resolve('dead')?.online).toBe(false);
    expect(peers.resolve('remote-plan')?.url).toBe('http://127.0.0.1:7880');
  });

  it('selfName：Tailscale 不可用或 overview 失败时回落到 os.hostname() 小写短名', async () => {
    const peers = new CollabPeers({
      overview: async () => ({ backendState: '', version: '', tailnet: '', self: null, peers: [], error: 'tailscale not installed' }),
      fetch: vi.fn(),
      env: {},
      hostname: () => 'My-Workstation.corp.local',
    });

    expect(peers.selfName()).toBe('my-workstation');
    expect(await peers.refresh()).toEqual([]);
    expect(peers.selfName()).toBe('my-workstation');
  });
});

describe('/api/collab HTTP 接口', () => {
  const stores = new TestStores();
  let tmp: string | null = null;
  let server: http.Server | null = null;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((r) => server!.close(() => r()));
      server = null;
    }
    await stores.close();
    if (tmp) {
      fs.rmSync(tmp, { recursive: true, force: true });
      tmp = null;
    }
  });

  it('GET /api/collab/info、GET /api/collab/peers(?refresh=1)、GET/POST /api/collab/settings', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-collab-http-'));
    const wsDir = path.join(tmp, 'ws');
    fs.mkdirSync(wsDir);
    const store = stores.track(new StateStore(path.join(tmp, 'state.json')));
    const dots = new DotState(store);
    const sessions = testSessions(dots);
    const pins = new Pins(store);
    const trash = new Trash(store, dots, pins);
    const workspaces = new Workspaces(store);
    const manager = new Manager({ sessionStore: testSessionStore(), dual: testDual(), dots, sessions, pins });
    const overview = vi.fn<() => Promise<TailnetOverview>>(async () => ({
      backendState: 'Running',
      version: '1.80.0',
      tailnet: 'tail.ts.net',
      self: makeNode({ id: 'self', name: 'this-box', ip: '100.64.0.1', self: true }),
      peers: [makeNode({ id: '2', name: 'peer-mac', ip: '100.64.0.2', os: 'macOS', online: true })],
    }));
    const collabPeers = new CollabPeers({
      overview,
      fetch: vi.fn(async () =>
        jsonRes({
          version: '0.9.0',
          machine: 'peer-mac',
          workspace: '/Users/bob',
          defaults: { model: 'sonnet', effort: 'medium' },
          os: 'macOS',
        }),
      ),
      env: {},
    });

    let port = 0;
    const handler = createHandler({
      port: () => port,
      version: '0.8.8',
      webDist: null,
      workspaces,
      sessions,
      manager,
      store,
      previews: new Previews(),
      pins,
      trash,
      pricing: { table: () => BUILTIN_PRICES },
      collabPeers,
    });
    server = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    // 1. /api/collab/info 默认 workspace 为 ~/.cosyee/collab-workspace
    const info1 = (await (await fetch(`${base}/api/collab/info`)).json()) as CollabInfo;
    expect(info1.version).toBe('0.8.8');
    expect(info1.workspace).toBe(defaultCollabWorkspace());
    expect(info1.defaults).toEqual({ model: 'sonnet', effort: 'medium' });
    expect(['windows', 'macOS', 'linux']).toContain(info1.os);
    expect(info1.mailbox).toBe(1);

    // 2. /api/collab/peers 未刷新为空；?refresh=1 强制刷新后返回机器与 self
    const peers0 = await (await fetch(`${base}/api/collab/peers`)).json();
    expect(peers0.peers).toEqual([]);
    const peers1 = await (await fetch(`${base}/api/collab/peers?refresh=1`)).json();
    expect(peers1.self).toBe('this-box');
    expect(peers1.peers).toHaveLength(1);
    expect(peers1.peers[0].name).toBe('peer-mac');

    // 3. /api/collab/settings 校验目录存在，不存在返回 400
    const badRes = await fetch(`${base}/api/collab/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspace: path.join(tmp, 'missing-dir') }),
    });
    expect(badRes.status).toBe(400);

    const okRes = await fetch(`${base}/api/collab/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspace: wsDir }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ workspace: wsDir });
    expect(await (await fetch(`${base}/api/collab/settings`)).json()).toEqual({ workspace: wsDir });

    // /api/collab/info 立刻反映新 workspace 和 self 节点名
    const info2 = (await (await fetch(`${base}/api/collab/info`)).json()) as CollabInfo;
    expect(info2.machine).toBe('this-box');
    expect(info2.workspace).toBe(wsDir);

    // 置空 workspace 回落默认主目录
    const clearRes = await fetch(`${base}/api/collab/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspace: '' }),
    });
    expect(clearRes.status).toBe(200);
    expect(await clearRes.json()).toEqual({});
    const info3 = (await (await fetch(`${base}/api/collab/info`)).json()) as CollabInfo;
    expect(info3.workspace).toBe(defaultCollabWorkspace());

    // 4. GET /api/sessions/:id/detail?full=1 透传 full=true
    const detailSpy = vi.spyOn(sessions, 'detail').mockResolvedValue({
      createdAt: 1, lastMessageAt: 2, userMessages: 1, toolCalls: 0,
      firstPrompt: 'p', lastPrompt: null, lastReply: 'short…', lastReplyFull: 'line1\nline2',
      model: 'claude-sonnet', branch: null, contextTokens: null,
    });
    const detailRes = await fetch(`${base}/api/sessions/sid-1/detail?cwd=${encodeURIComponent(wsDir)}&full=1`);
    expect(detailRes.status).toBe(200);
    expect(await detailRes.json()).toMatchObject({ lastReply: 'short…', lastReplyFull: 'line1\nline2' });
    expect(detailSpy).toHaveBeenCalledWith('sid-1', wsDir, { full: true });
    detailSpy.mockRestore();

    pins.dispose();
  });

  it('POST /api/collab/mail 校验来源 IP、去重回 200 dup:true，无效格式回 400', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-collab-mail-http-'));
    const store = stores.track(new StateStore(path.join(tmp, 'state.json')));
    const dots = new DotState(store);
    const sessions = testSessions(dots);
    const pins = new Pins(store);
    const trash = new Trash(store, dots, pins);
    const workspaces = new Workspaces(store);
    const manager = new Manager({ sessionStore: testSessionStore(), dual: testDual(), dots, sessions, pins });
    const collabPeers = new CollabPeers({
      overview: async () => ({ backendState: 'Stopped', version: '', tailnet: '', self: null, peers: [] }),
      fetch: vi.fn(async () =>
        jsonRes({
          version: '1.0.0',
          machine: 'local-peer',
          workspace: '/tmp',
          defaults: { model: 'sonnet', effort: 'medium' },
          mailbox: 1,
        }),
      ),
      env: { COSYEE_COLLAB_PEERS: 'local-peer=http://127.0.0.1:17888,remote-peer=http://100.64.9.9:7878' },
    });
    await collabPeers.refresh(true);

    const db = new CollabDb(':memory:');
    const collabMailbox = new Mailbox({ db, peers: collabPeers });
    const received: string[] = [];
    collabMailbox.registerHandler('session.msg', () => {});
    collabMailbox.registerHandler('task.new', (mail) => {
      received.push(mail.id);
    });
    collabMailbox.start();

    let port = 0;
    const handler = createHandler({
      port: () => port,
      version: '1.0.0',
      webDist: null,
      workspaces,
      sessions,
      manager,
      store,
      previews: new Previews(),
      pins,
      trash,
      pricing: { table: () => BUILTIN_PRICES },
      collabPeers,
      collabMailbox,
    });
    server = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    // 400: 缺少字段
    const bad = await fetch(`${base}/api/collab/mail`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: '', from: 'local-peer' }),
    });
    expect(bad.status).toBe(400);

    // 403: 来源 IP（127.0.0.1）与 remote-peer（100.64.9.9）不匹配
    const denied = await fetch(`${base}/api/collab/mail`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'mail-denied',
        from: 'remote-peer',
        type: 'task.new',
        taskId: 't1',
        turn: 1,
        payload: { prompt: 'hi' },
        createdAt: 1000,
      }),
    });
    expect(denied.status).toBe(403);

    // 200: 匹配 local-peer (127.0.0.1)
    const mailBody = JSON.stringify({
      id: 'mail-http-1',
      from: 'local-peer',
      type: 'task.new',
      taskId: 't1',
      turn: 1,
      payload: { prompt: 'hi' },
      createdAt: 1000,
    });
    const resolve = vi.spyOn(collabPeers, 'resolve');
    const ok1 = await fetch(`${base}/api/collab/mail`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: mailBody,
    });
    expect(ok1.status).toBe(200);
    expect(await ok1.json()).toEqual({ ok: true });

    // 重复投递也回 200 且带 dup: true
    const ok2 = await fetch(`${base}/api/collab/mail`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: mailBody,
    });
    expect(ok2.status).toBe(200);
    expect(await ok2.json()).toEqual({ ok: true, dup: true });
    expect(resolve).toHaveBeenCalledTimes(2);

    const canonical = collabPeers.resolve('local-peer')!;
    resolve.mockClear().mockReturnValueOnce(canonical);
    const session = await fetch(`${base}/api/collab/mail`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...JSON.parse(mailBody), id: 'mail-session', from: collabPeers.selfName(),
        type: 'session.msg', payload: { fromMachine: 'forged' } }),
    });
    expect(session.status).toBe(200);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(db.getMailIn('mail-session')?.peer).toBe(canonical.name);
    resolve.mockRestore();

    await collabMailbox.drainDispatch();
    expect(received).toEqual(['mail-http-1']);

    collabMailbox.stop();
    db.close();
    pins.dispose();
  });

  it('selfPeer：本机可 resolve 但不进 list()，撞本地代理名时 agent 加 remote- 前缀，url 为回环地址', async () => {
    const peers = new CollabPeers({
      overview: async () => ({ backendState: '', version: '', tailnet: '', self: null, peers: [], error: 'x' }),
      fetch: vi.fn(),
      env: {},
      hostname: () => 'Dev-Box',
      selfUrl: () => 'http://127.0.0.1:9999/',
      localAgentNames: () => ['dev-box'],
    });
    const self = peers.selfPeer();
    expect(self).toMatchObject({ name: 'dev-box', agent: 'remote-dev-box', url: 'http://127.0.0.1:9999', online: true });
    expect(peers.resolve('DEV-BOX')?.url).toBe('http://127.0.0.1:9999');
    expect(peers.resolve('remote-dev-box')?.name).toBe('dev-box');
    expect(peers.list()).toEqual([]);
  });
});
