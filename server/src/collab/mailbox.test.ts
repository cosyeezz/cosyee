import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CollabPeer } from '@cosyee/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scheduler } from '../scheduler/index.js';
import { CollabDb } from './db.js';
import {
  MAIL_OLD_VERSION_ERROR,
  MAIL_REJECTED_ERROR,
  Mailbox,
  parseMailEnvelope,
  verifyMailSource,
  type MailEnvelope,
  type MailboxPeers,
} from './mailbox.js';
import { CollabPeers } from './peers.js';

const tmpDirs: string[] = [];

function makeTmpDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-collab-mailbox-'));
  tmpDirs.push(dir);
  return path.join(dir, 'collab.db');
}

function makePeersStub(
  selfName: string,
  map: Map<string, CollabPeer>,
  opts?: { onRefresh?: () => Promise<CollabPeer[]> | CollabPeer[] },
): MailboxPeers & { emitOnline(peer: CollabPeer): void } {
  const listeners = new Set<(peer: CollabPeer) => void>();
  return {
    selfName: () => selfName,
    resolve: (name) => map.get(name.toLowerCase()),
    refresh: async () => {
      if (opts?.onRefresh) return await opts.onRefresh();
      return [...map.values()];
    },
    onPeerOnline: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emitOnline: (peer) => {
      map.set(peer.name.toLowerCase(), peer);
      for (const fn of listeners) fn(peer);
    },
  };
}

async function waitUntil(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitUntil timeout');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

afterEach(async () => {
  await scheduler.shutdown();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Mailbox', () => {
  it('deduplicates inbound mail by id (INSERT OR IGNORE) and runs handler only once', async () => {
    const db = new CollabDb(':memory:');
    const peers = makePeersStub('mac-b', new Map());
    const mb = new Mailbox({ db, peers });
    const received: string[] = [];
    mb.registerHandler('task.new', (mail, payload) => {
      received.push(`${mail.id}:${String(payload.prompt)}`);
    });
    mb.start();

    const env: MailEnvelope = {
      id: 'mail-dup-1',
      from: 'win-a',
      type: 'task.new',
      taskId: 'task-1',
      turn: 1,
      payload: { prompt: 'hello' },
      createdAt: 1000,
    };

    const r1 = mb.receive(env);
    const r2 = mb.receive(env);
    expect(r1).toEqual({ ok: true, dup: false });
    expect(r2).toEqual({ ok: true, dup: true });

    await mb.drainDispatch();
    expect(received).toEqual(['mail-dup-1:hello']);
    expect(db.getMailIn('mail-dup-1')?.processed_at).not.toBeNull();

    mb.stop();
    db.close();
  });

  it('delivers mail addressed to the local machine via receiveLocal (no HTTP) and marks it acked', async () => {
    const db = new CollabDb(':memory:');
    const fetchFn = vi.fn();
    const peers = makePeersStub('Mac-B', new Map());
    const mb = new Mailbox({ db, peers, fetch: fetchFn as unknown as typeof fetch });
    const got: Array<{ peer: string; taskId: string; turn: number; prompt: unknown }> = [];
    mb.registerHandler('task.new', (mail, payload) => {
      got.push({ peer: mail.peer, taskId: mail.task_id, turn: mail.turn, prompt: payload.prompt });
    });
    mb.start();

    const row = mb.enqueue('mac-b', 'task.new', 'task-self', 1, { prompt: 'hi' });
    await waitUntil(() => db.getMailOut(row.id)?.acked_at != null);
    await mb.drainDispatch();

    expect(fetchFn).not.toHaveBeenCalled();
    expect(db.getMailIn(row.id)?.peer).toBe('Mac-B');
    expect(got).toEqual([{ peer: 'Mac-B', taskId: 'task-self', turn: 1, prompt: 'hi' }]);

    mb.stop();
    db.close();
  });

  it('同前缀不同点号后缀的完整机器名不属于同一任务，也不是本机', async () => {
    const db = new CollabDb(':memory:');
    const mb = new Mailbox({ db, peers: makePeersStub('node.one', new Map()) });
    try {
      mb.receive({ id: 'in', type: 'task.cancel', from: 'NODE.two', taskId: 'task', turn: 1, payload: {}, createdAt: 1 });
      const mail = db.getMailIn('in')!;
      expect(mb.matchesTaskPeer(mail, ' node.TWO ')).toBe(true);
      expect(mb.matchesTaskPeer(mail, 'node.one')).toBe(false);
      expect(mb.isSelfPeer(mail.peer)).toBe(false);
    } finally { mb.stop(); db.close(); }
  });

  it('退避封顶，跨页积压和时钟回拨不越序，停机注销重试', async () => {
    const db = new CollabDb(':memory:');
    const mb = new Mailbox({ db, peers: makePeersStub('local', new Map()), backoffMs: [100, 300] });
    const register = vi.spyOn(scheduler, 'register');
    const unregister = vi.spyOn(scheduler, 'unregister');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const seen: string[] = [];
    mb.registerHandler('task.new', row => {
      seen.push(row.id);
      if (row.id === 'head') return 'retry';
    });
    try {
      mb.receiveLocal('head', 'task.new', 't', 1, {});
      clock.mockReturnValue(9_000);
      for (let i = 0; i < 130; i++) mb.receiveLocal(`later-${i}`, 'task.new', 't', 1, {});
      mb.receiveLocal('other', 'task.new', 'other', 1, {});
      await mb.drainDispatch();
      expect(seen).toEqual(['head', 'other']);
      for (const at of [9_100, 9_400, 9_700]) {
        const job = register.mock.calls.at(-1)![0];
        expect(job.schedule).toEqual({ kind: 'once', at });
        clock.mockReturnValue(at);
        job.run({} as Parameters<typeof job.run>[0]);
        await mb.drainDispatch();
      }
      expect(seen).toEqual(['head', 'other', 'head', 'head', 'head']);
      mb.stop();
      expect(unregister).toHaveBeenCalledWith('collab.mailbox.redispatch');
    } finally {
      clock.mockRestore(); register.mockRestore(); unregister.mockRestore(); mb.stop(); db.close();
    }
  });

  it('同一趟扫描里队头刚到重试时间，后面的同任务来信也不能先处理', async () => {
    const db = new CollabDb(':memory:');
    const mb = new Mailbox({ db, peers: makePeersStub('local', new Map()), backoffMs: [100] });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const seen: string[] = [];
    mb.registerHandler('task.new', row => {
      seen.push(row.id);
      if (row.id === 'head') return 'retry';
      if (row.id === 'slow') clock.mockReturnValue(20_000);
    });
    try {
      mb.receiveLocal('head', 'task.new', 't', 1, {});
      mb.receiveLocal('slow', 'task.new', 'other', 1, {});
      mb.receiveLocal('later', 'task.new', 't', 2, {});
      await mb.drainDispatch();
      expect(seen).toEqual(['head', 'slow']);
      expect(db.getMailIn('later')?.processed_at).toBeNull();
    } finally { clock.mockRestore(); mb.stop(); db.close(); }
  });

  it('更早的重试会提前已排的重扫，不被更晚的一次压住', async () => {
    const db = new CollabDb(':memory:');
    const mb = new Mailbox({ db, peers: makePeersStub('local', new Map()), backoffMs: [100], redispatchMs: 60_000 });
    const register = vi.spyOn(scheduler, 'register');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    mb.registerHandler('session.msg', () => 'retry');
    mb.registerHandler('task.new', () => 'retry');
    try {
      mb.receiveLocal('msg', 'session.msg', 'msg', 1, {});
      mb.receiveLocal('task', 'task.new', 'task', 1, {});
      await mb.drainDispatch();
      expect(register.mock.calls.map(([job]) => job.schedule))
        .toEqual([{ kind: 'once', at: 70_000 }, { kind: 'once', at: 10_100 }]);
    } finally { clock.mockRestore(); register.mockRestore(); mb.stop(); db.close(); }
  });

  it('处理器自己确认过的来信不改写确认时间，也不再分发', async () => {
    const db = new CollabDb(':memory:');
    const mb = new Mailbox({ db, peers: makePeersStub('local', new Map()), now: () => 500 });
    const seen: string[] = [];
    mb.registerHandler('task.new', row => {
      seen.push(row.id);
      for (const id of ['first', 'second']) db.markMailInProcessed(id, 123);
      row.processed_at = 123;
      return { error: '不应覆盖' };
    });
    try {
      mb.receiveLocal('first', 'task.new', 'first', 1, {});
      mb.receiveLocal('second', 'task.new', 'second', 1, {});
      await mb.drainDispatch();
      expect(seen).toEqual(['first']);
      expect(db.getMailIn('first')).toMatchObject({ processed_at: 123, error: null });
    } finally { mb.stop(); db.close(); }
  });

  it('扫描收件本身失败时稍后重扫，来信不丢', async () => {
    const db = new CollabDb(':memory:');
    const mb = new Mailbox({ db, peers: makePeersStub('local', new Map()), redispatchMs: 60_000 });
    const register = vi.spyOn(scheduler, 'register');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const seen: string[] = [];
    mb.registerHandler('task.new', row => { seen.push(row.id); });
    try {
      vi.spyOn(db, 'pendingMailIn').mockImplementationOnce(() => { throw new Error('disk I/O error'); });
      const drained = mb.drainDispatch();
      await drained;
      const job = register.mock.calls.at(-1)![0];
      expect(job.schedule).toEqual({ kind: 'once', at: 70_000 });
      db.insertMailIn({ id: 'in', peer: 'local', type: 'task.new', task_id: 't', turn: 1, payload: '{}', received_at: 1 });
      job.run({} as Parameters<typeof job.run>[0]);
      await Promise.resolve();
      await mb.drainDispatch();
      expect(seen).toEqual(['in']);
    } finally { clock.mockRestore(); register.mockRestore(); warn.mockRestore(); mb.stop(); db.close(); }
  });

  it('delivers per-peer FIFO strictly in order with retry backoff', async () => {
    const db = new CollabDb(':memory:');
    const peerMap = new Map<string, CollabPeer>([
      ['mac-b', { name: 'mac-b', agent: 'mac-b', url: 'http://100.64.0.2:7878', online: true }],
    ]);
    const peers = makePeersStub('win-a', peerMap);

    let firstAttempts = 0;
    const deliveredTypes: string[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as MailEnvelope;
      if (body.type === 'task.new' && firstAttempts < 2) {
        firstAttempts += 1;
        return new Response('unavailable', { status: 503 });
      }
      deliveredTypes.push(`${body.type}:${body.turn}`);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const mb = new Mailbox({
      db,
      peers,
      fetch: fetchMock as unknown as typeof fetch,
      backoffMs: [15, 25],
    });
    mb.start();
    scheduler.startForTest();

    mb.enqueue('mac-b', 'task.new', 't1', 1, { prompt: 'p1' });
    mb.enqueue('mac-b', 'task.append', 't1', 2, { text: 'p2' });
    mb.enqueue('mac-b', 'task.cancel', 't1', 2, {});

    await waitUntil(() => deliveredTypes.length === 3);
    expect(firstAttempts).toBe(2);
    expect(deliveredTypes).toEqual(['task.new:1', 'task.append:2', 'task.cancel:2']);

    mb.stop();
    db.close();
  });

  it('marks mail permanently failed on HTTP 400 (peer rejects unknown mail type)', async () => {
    const db = new CollabDb(':memory:');
    const peerMap = new Map<string, CollabPeer>([
      ['old-mac', { name: 'old-mac', agent: 'old-mac', url: 'http://100.64.0.9:7878', online: true }],
    ]);
    const peers = makePeersStub('win-a', peerMap);
    const fetchMock = vi.fn(async () => new Response('bad', { status: 400 }));
    const mb = new Mailbox({ db, peers, fetch: fetchMock as unknown as typeof fetch });
    const failures: string[] = [];
    mb.onDeliveryFailed((_mail, error) => {
      failures.push(error);
    });
    mb.start();

    const row = mb.enqueue('old-mac', 'session.msg', 'msg-400', 1, { text: 'hi' });
    await waitUntil(() => failures.length === 1);

    expect(failures).toEqual([MAIL_REJECTED_ERROR]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(db.getMailOut(row.id)?.failed_at).not.toBeNull();
    mb.stop();
  });

  it('marks mail permanently failed on HTTP 404 and notifies onDeliveryFailed', async () => {
    const db = new CollabDb(':memory:');
    const peerMap = new Map<string, CollabPeer>([
      ['old-mac', { name: 'old-mac', agent: 'old-mac', url: 'http://100.64.0.9:7878', online: true }],
    ]);
    const peers = makePeersStub('win-a', peerMap);

    const fetchMock = vi.fn(async () => new Response('Not Found', { status: 404 }));
    const mb = new Mailbox({ db, peers, fetch: fetchMock as unknown as typeof fetch });
    const failures: { taskId: string; error: string }[] = [];
    mb.onDeliveryFailed((mail, error) => {
      failures.push({ taskId: mail.task_id, error });
    });
    mb.start();

    const row = mb.enqueue('old-mac', 'task.new', 'task-404', 1, { prompt: 'hi' });
    await waitUntil(() => failures.length === 1);

    expect(failures).toEqual([{ taskId: 'task-404', error: MAIL_OLD_VERSION_ERROR }]);
    const saved = db.getMailOut(row.id);
    expect(saved?.failed_at).not.toBeNull();
    expect(saved?.last_error).toBe(MAIL_OLD_VERSION_ERROR);
    expect(db.nextPendingMailOutForPeer('old-mac')).toBeNull();

    mb.stop();
    db.close();
  });

  it('resumes pending outbound mail and unprocessed inbound mail after reopening DB', async () => {
    const dbFile = makeTmpDbPath();

    // First instance: peer offline -> outbound stays pending; inbound stored without handler -> unprocessed
    const db1 = new CollabDb(dbFile);
    const peers1 = makePeersStub('win-a', new Map());
    const mb1 = new Mailbox({ db: db1, peers: peers1, backoffMs: [60_000] });
    mb1.start();
    const outRow = mb1.enqueue('mac-b', 'task.new', 'task-reopen', 1, { prompt: 'persist me' });
    mb1.receive({
      id: 'in-unprocessed-1',
      from: 'mac-b',
      type: 'task.status',
      taskId: 'task-reopen',
      turn: 1,
      payload: { state: 'running', sessionId: 's-b', msgId: 'm-1' },
      createdAt: 2000,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(db1.getMailOut(outRow.id)?.acked_at).toBeNull();
    expect(db1.getMailIn('in-unprocessed-1')?.processed_at).toBeNull();
    mb1.stop();
    db1.close();

    // Second instance: reopen DB with peer online & handler registered
    const db2 = new CollabDb(dbFile);
    const peerMap2 = new Map<string, CollabPeer>([
      ['mac-b', { name: 'mac-b', agent: 'mac-b', url: 'http://100.64.0.2:7878', online: true }],
    ]);
    const peers2 = makePeersStub('win-a', peerMap2);
    const sentOut: string[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as MailEnvelope;
      sentOut.push(body.id);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const mb2 = new Mailbox({ db: db2, peers: peers2, fetch: fetchMock as unknown as typeof fetch });
    const handledIn: string[] = [];
    mb2.registerHandler('task.status', (mail) => {
      handledIn.push(mail.id);
    });
    mb2.start();

    await waitUntil(() => sentOut.length === 1 && handledIn.length === 1);
    expect(sentOut).toEqual([outRow.id]);
    expect(handledIn).toEqual(['in-unprocessed-1']);
    expect(db2.getMailOut(outRow.id)?.acked_at).not.toBeNull();
    expect(db2.getMailIn('in-unprocessed-1')?.processed_at).not.toBeNull();

    mb2.stop();
    db2.close();
  });

  it('flushes peer outbox immediately when peer comes online via CollabPeers.onPeerOnline', async () => {
    const db = new CollabDb(':memory:');
    let online = false;
    const peers = new CollabPeers({
      env: { COSYEE_COLLAB_PEERS: 'mac-b=http://127.0.0.1:17878' },
      overview: async () => ({
        running: false,
        backendState: 'Stopped',
        version: '',
        tailnet: '',
        self: null,
        peers: [],
      }),
      fetch: (async () => {
        if (!online) throw new Error('offline');
        return new Response(
          JSON.stringify({ version: '1.0.0', machine: 'mac-b', workspace: '/tmp', defaults: { model: 'sonnet', effort: 'medium' }, mailbox: 1 }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
      hostname: () => 'win-a',
    });

    await peers.refresh(true);
    const delivered: string[] = [];
    const mb = new Mailbox({
      db,
      peers,
      backoffMs: [60_000],
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        if (!online) throw new Error('ECONNREFUSED');
        const body = JSON.parse(String(init?.body ?? '{}')) as MailEnvelope;
        delivered.push(body.id);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    mb.start();

    const row = mb.enqueue('mac-b', 'task.new', 't-online', 1, { prompt: 'wait for peer' });
    await new Promise((r) => setTimeout(r, 30));
    expect(delivered).toEqual([]);

    online = true;
    await peers.refresh(true);
    await waitUntil(() => delivered.length === 1);
    expect(delivered).toEqual([row.id]);

    mb.stop();
    db.close();
  });
});

describe('verifyMailSource & parseMailEnvelope', () => {
  it('allows matching tailscale IP, rejects non-tailscale/non-loopback IP, and refreshes once on cache miss', async () => {
    const peerMap = new Map<string, CollabPeer>([
      ['mac-b', { name: 'mac-b', agent: 'mac-b', url: 'http://100.64.10.2:7878', online: true }],
    ]);
    let refreshCount = 0;
    const peers = makePeersStub('win-a', peerMap, {
      onRefresh: () => {
        refreshCount += 1;
        if (refreshCount === 1) {
          peerMap.set('mac-c', { name: 'mac-c', agent: 'mac-c', url: 'http://100.80.1.5:7878', online: true });
        } else if (refreshCount === 2) {
          peerMap.set('mac-d', { name: 'mac-d', agent: 'mac-d', url: 'http://100.80.1.6:7878', online: true });
        }
        return [...peerMap.values()];
      },
    });

    // Cached tailscale match (also with ::ffff: IPv4-mapped prefix)
    expect(await verifyMailSource('100.64.10.2', 'mac-b', peers)).toBe('mac-b');
    expect(await verifyMailSource('::ffff:100.64.10.2', 'mac-b', peers)).toBe('mac-b');
    expect(refreshCount).toBe(0);

    // Non-tailscale LAN IP rejected without hitting refresh
    expect(await verifyMailSource('192.168.1.20', 'mac-b', peers)).toBe(false);
    expect(refreshCount).toBe(0);

    // Mismatched tailscale IP refreshes once and still rejects
    expect(await verifyMailSource('100.64.10.99', 'mac-b', peers)).toBe(false);
    expect(refreshCount).toBe(1);

    // The first refresh already cached mac-c.
    expect(await verifyMailSource('100.80.1.5', 'mac-c', peers)).toBe('mac-c');
    expect(refreshCount).toBe(1);

    // A genuine miss resolves mac-d on the second refresh.
    expect(peerMap.has('mac-d')).toBe(false);
    expect(await verifyMailSource('100.80.1.6', 'mac-d', peers)).toBe('mac-d');
    expect(refreshCount).toBe(2);
  });

  it('allows loopback addresses for local testing / COSYEE_COLLAB_PEERS override', async () => {
    const peerMap = new Map<string, CollabPeer>([
      ['local-b', { name: 'local-b', agent: 'local-b', url: 'http://127.0.0.1:17878', online: true }],
      ['local-c', { name: 'local-c', agent: 'local-c', url: 'http://localhost:17879', online: true }],
    ]);
    const peers = makePeersStub('local-a', peerMap);

    expect(await verifyMailSource('127.0.0.1', 'local-b', peers)).toBe('local-b');
    expect(await verifyMailSource('::1', 'local-b', peers)).toBe('local-b');
    expect(await verifyMailSource('::ffff:127.0.0.1', 'local-c', peers)).toBe('local-c');
    expect(await verifyMailSource('127.0.0.1', 'unknown-peer', peers)).toBe(false);
  });

  it('validates mail envelope structure', () => {
    expect(
      parseMailEnvelope({
        id: 'm1',
        from: 'win-a',
        type: 'task.new',
        taskId: 't1',
        turn: 1,
        payload: { prompt: 'hi' },
      }),
    ).toMatchObject({ id: 'm1', from: 'win-a', type: 'task.new', taskId: 't1', turn: 1 });
    expect(parseMailEnvelope({ id: '', from: 'a', type: 'task.new', taskId: 't1', turn: 1, payload: {} })).toBeNull();
    expect(parseMailEnvelope({ id: 'm1', from: 'a', type: 'bad.type', taskId: 't1', turn: 1, payload: {} })).toBeNull();
    expect(parseMailEnvelope({ id: 'm1', from: 'a', type: 'task.new', taskId: 't1', turn: 0, payload: {} })).toBeNull();
  });
});

it('E01 rejects oversized UTF-8 envelope before sending', () => {
  const db = new CollabDb(':memory:');
  const mb = new Mailbox({ db, peers: makePeersStub('a', new Map()) });
  const failed = vi.fn();
  mb.onDeliveryFailed(failed);
  try {
    const row = mb.enqueue('b', 'task.new', 'big', 1, { prompt: '字'.repeat(2796190) });
    expect(row.failed_at).not.toBeNull();
    expect(failed).toHaveBeenCalledOnce();
    expect(db.nextPendingMailOutForPeer('b')).toBeNull();
  } finally {
    mb.stop();
    db.close();
  }
});

it('E01 advances FIFO after 413', async () => {
  const db = new CollabDb(':memory:');
  const peers = makePeersStub('a', new Map([['b', { name: 'b', agent: 'b', url: 'http://b', online: true }]]));
  const fetch = vi.fn(async () => new Response()).mockResolvedValueOnce(new Response(null, { status: 413 }));
  const mb = new Mailbox({ db, peers, fetch });
  mb.start();
  try {
    const first = mb.enqueue('b', 'task.new', 'one', 1, {});
    const second = mb.enqueue('b', 'task.new', 'two', 1, {});
    await waitUntil(() => db.getMailOut(second.id)?.acked_at != null);
    expect(db.getMailOut(first.id)?.last_error).toContain('413');
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    mb.stop();
    db.close();
  }
});
