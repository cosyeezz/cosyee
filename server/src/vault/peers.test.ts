import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CollabPeer } from '@cosyee/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { CollabDb } from '../collab/db.js';
import { MAIL_VAULT_EXPIRED_ERROR, Mailbox, VAULT_MAIL_TTL_MS, type MailboxPeers } from '../collab/mailbox.js';
import { computeKid, generateDataKey, type VaultItemsPlaintext } from './crypto.js';
import {
  TailscaleWhoisVerifier,
  VaultPeerBridge,
  type TailscaleRunner,
  type VaultWhoisVerifier,
} from './peers.js';

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-vault-peers-'));
  tmpDirs.push(d);
  return d;
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      // ignore
    }
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('vault/peers (whois 核对、vault:2 过滤、7 天过期、按文件加密)', () => {
  it('TailscaleWhoisVerifier：同用户非标签非共享放行、Warning 前缀兼容、回环与异用户/标签/共享拒绝、60s 缓存', async () => {
    let calls = 0;
    let nowMs = 1_000_000;
    const runner: TailscaleRunner = async (args) => {
      calls++;
      if (args[0] === 'status') {
        return {
          code: 0,
          stdout: 'Warning: some notice\n' + JSON.stringify({ Self: { UserID: 1 }, User: { '1': { LoginName: 'alice@example.com' } } }),
          stderr: '',
        };
      }
      const ip = args[2];
      if (ip === '100.64.0.2') {
        return {
          code: 0,
          stdout: JSON.stringify({
            UserProfile: { LoginName: 'ALICE@example.com' },
            Node: { Tags: [], IsShared: false },
          }),
          stderr: '',
        };
      }
      if (ip === '100.64.0.3') {
        return {
          code: 0,
          stdout: JSON.stringify({
            UserProfile: { LoginName: 'bob@example.com' },
            Node: { Tags: [], IsShared: false },
          }),
          stderr: '',
        };
      }
      if (ip === '100.64.0.4') {
        return {
          code: 0,
          stdout: JSON.stringify({
            UserProfile: { LoginName: 'alice@example.com' },
            Node: { Tags: ['tag:server'], IsShared: false },
          }),
          stderr: '',
        };
      }
      if (ip === '100.64.0.5') {
        return {
          code: 0,
          stdout: JSON.stringify({
            UserProfile: { LoginName: 'alice@example.com' },
            Node: { Tags: [], Sharer: 999 },
          }),
          stderr: '',
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          UserProfile: { LoginName: 'alice@example.com' },
          Node: { Tags: [], Sharer: 999 },
        }),
        stderr: '',
      };
    };

    const verifier = new TailscaleWhoisVerifier({ run: runner, now: () => nowMs });
    // 回环一律拒绝
    expect(await verifier.verify('127.0.0.1')).toBe(false);
    expect(await verifier.verify('::1')).toBe(false);
    expect(await verifier.verify('192.168.1.5')).toBe(false);
    expect(calls).toBe(0);

    // 同用户非标签非共享放行
    expect(await verifier.verify('100.64.0.2')).toBe(true);
    const afterFirst = calls;
    // 60s 内命中缓存不重复调用 tailscale
    nowMs += 30_000;
    expect(await verifier.verify('100.64.0.2')).toBe(true);
    expect(calls).toBe(afterFirst);

    // 超过 60s 后缓存过期重新调用
    nowMs += 40_000;
    expect(await verifier.verify('100.64.0.2')).toBe(true);
    expect(calls).toBeGreaterThan(afterFirst);

    // 异用户 / 带标签 / 共享节点全部拒绝
    expect(await verifier.verify('100.64.0.3')).toBe(false);
    expect(await verifier.verify('100.64.0.4')).toBe(false);
    expect(await verifier.verify('100.64.0.5')).toBe(false);
  });

  it('Mailbox 中 vault.* 邮件按 7 天过期自动标记失败停止重试', async () => {
    const dir = makeTmpDir();
    const db = new CollabDb(path.join(dir, 'collab.db'));
    cleanups.push(() => db.close());

    const peers: MailboxPeers = {
      selfName: () => 'devA',
      resolve: () => ({ name: 'devB', agent: 'devB', url: 'http://100.64.0.2:7878', online: false, vault: 2 }),
      refresh: async () => [],
    };
    let nowMs = 1_700_000_000_000;
    const failedEvents: string[] = [];
    const mailbox = new Mailbox({
      db,
      peers,
      now: () => nowMs,
      fetch: async () => {
        throw new Error('offline');
      },
    });
    mailbox.onDeliveryFailed((_mail, err) => failedEvents.push(err));
    cleanups.push(() => mailbox.stop());

    // 直接写入一条 7 天前入队的 vault.change，再启动 mailbox 投递循环
    const row = db.insertMailOut({
      id: 'expired-vault-mail-1',
      peer: 'devB',
      type: 'vault.change',
      task_id: 'vault:items-00',
      turn: 0,
      payload: JSON.stringify({ file: 'items-00', kid: '0123456789abcdef', iv: 'a', ct: 'b' }),
      created_at: nowMs,
    });
    expect(db.getMailOut(row.id)?.failed_at).toBeNull();

    // 推进超过 7 天后启动投递循环，应直接按 7 天 TTL 过期并标记 failed_at
    nowMs += VAULT_MAIL_TTL_MS + 1000;
    mailbox.start();
    await new Promise((r) => setTimeout(r, 80));

    const updated = db.getMailOut(row.id);
    expect(updated?.failed_at).not.toBeNull();
    expect(updated?.last_error).toBe(MAIL_VAULT_EXPIRED_ERROR);
    expect(failedEvents).toContain(MAIL_VAULT_EXPIRED_ERROR);
  });

  it('VaultPeerBridge 只向 vault===2 的对端广播 vault.change 与下发密钥，忽略 vault===1 对端', async () => {
    const dir = makeTmpDir();
    const db = new CollabDb(path.join(dir, 'collab.db'));
    cleanups.push(() => db.close());

    const peerList: CollabPeer[] = [
      { name: 'peer-v1', agent: 'peer-v1', url: 'http://100.64.0.10:7878', online: true, vault: 1 },
      { name: 'peer-v2', agent: 'peer-v2', url: 'http://100.64.0.20:7878', online: true, vault: 2 },
    ];
    const peersAdapter: MailboxPeers & { list(): CollabPeer[] } = {
      selfName: () => 'devA',
      list: () => peerList,
      resolve: (name) => peerList.find((p) => p.name === name),
      refresh: async () => peerList,
    };

    const sentTo: Array<{ to: string; type: string }> = [];
    const mailbox = new Mailbox({
      db,
      peers: peersAdapter,
      fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    });
    cleanups.push(() => mailbox.stop());
    const origEnqueue = mailbox.enqueue.bind(mailbox);
    mailbox.enqueue = ((...args: Parameters<typeof origEnqueue>) => {
      sentTo.push({ to: args[0], type: args[1] });
      return origEnqueue(...args);
    }) as typeof mailbox.enqueue;

    const fakeWhois: VaultWhoisVerifier = {
      verify: async () => true,
      clearCache: () => {},
    };
    const key = generateDataKey();
    const kid = computeKid(key);
    const received: Array<{ file: string; payload: VaultItemsPlaintext }> = [];

    const bridge = new VaultPeerBridge({
      mailbox,
      peers: peersAdapter,
      whois: fakeWhois,
      hooks: {
        getKey: () => key,
        exportChanged: (file) => (file === 'items-00' ? { schema: 2, items: [] } : null),
        onIncomingChange: (file, payload) => {
          if ('items' in payload) received.push({ file, payload });
        },
        onKeyGranted: async () => {},
        onKidMismatch: () => {},
      },
      changeDebounceMs: 10,
    });
    cleanups.push(() => bridge.dispose());

    // 1. 广播文件变更：只发给 peer-v2，不发给 peer-v1
    bridge.scheduleChangeBroadcast('items-00', 'item', ['item-1']);
    await new Promise((r) => setTimeout(r, 40));
    expect(sentTo.filter((x) => x.type === 'vault.change').map((x) => x.to)).toEqual(['peer-v2']);

    // 2. 收到来自 peer-v1 的 vault.key.request：被拒绝，不回 vault.key.grant
    sentTo.length = 0;
    mailbox.receive({
      id: 'req-v1',
      from: 'peer-v1',
      type: 'vault.key.request',
      taskId: 'vault:key',
      turn: 0,
      payload: { epub: 'dummy', expectedKid: kid },
      createdAt: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(sentTo.filter((x) => x.type === 'vault.key.grant')).toEqual([]);

    // 3. 收到来自 peer-v2 的加密 vault.change：正确解密并回调 onRemoteFileChange
    const env = (await import('./crypto.js')).encryptMailChange(key, 'items-00', { schema: 2, items: [] });
    mailbox.receive({
      id: 'chg-v2',
      from: 'peer-v2',
      type: 'vault.change',
      taskId: 'vault:items-00',
      turn: 0,
      payload: env as unknown as Record<string, unknown>,
      createdAt: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(received.length).toBe(1);
    expect(received[0]?.file).toBe('items-00');
  });
});
