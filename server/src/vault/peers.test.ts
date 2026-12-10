import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CollabDb } from '../collab/db.js';
import { MAIL_VAULT_EXPIRED_ERROR, Mailbox, VAULT_MAIL_TTL_MS, type MailboxPeers } from '../collab/mailbox.js';
import { TailscaleWhoisVerifier, parseTailscaleJson } from './peers.js';

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-vault-peers-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('vault/peers whois 核对', () => {
  it('解析带 Warning 前缀行的 tailscale 输出，并按规则校验 LoginName / Tags / Sharer / 回环 / 60s 缓存', async () => {
    let nowMs = 1700000000000;
    let whoisCalls = 0;

    const whoisResponses: Record<string, unknown> = {
      '100.64.0.2': {
        Node: { Tags: null, Sharer: 0 },
        UserProfile: { LoginName: 'alice@example.com' },
      },
      '100.64.0.3': {
        Node: { Tags: null, Sharer: 0 },
        UserProfile: { LoginName: 'bob@example.com' },
      },
      '100.64.0.4': {
        Node: { Tags: ['tag:server'], Sharer: 0 },
        UserProfile: { LoginName: 'alice@example.com' },
      },
      '100.64.0.5': {
        Node: { Tags: [], Sharer: 99999 },
        UserProfile: { LoginName: 'alice@example.com' },
      },
    };

    const verifier = new TailscaleWhoisVerifier({
      now: () => nowMs,
      run: async (args) => {
        if (args[0] === 'status') {
          const json = JSON.stringify({
            Self: { UserID: 42 },
            User: { '42': { LoginName: 'alice@example.com' } },
          });
          return {
            code: 0,
            stdout: `Warning: client version "1.80.0" != tailscaled server version "1.78.0"\n${json}`,
            stderr: '',
          };
        }
        if (args[0] === 'whois') {
          whoisCalls++;
          const ip = args[2]!;
          const body = whoisResponses[ip];
          if (!body) return { code: 1, stdout: '', stderr: 'not found' };
          return {
            code: 0,
            stdout: `Warning: version mismatch\n${JSON.stringify(body)}`,
            stderr: '',
          };
        }
        return { code: 1, stdout: '', stderr: 'unknown' };
      },
    });

    // 同用户、无标签、非共享 -> 通过
    expect(await verifier.verify('100.64.0.2')).toBe(true);
    expect(whoisCalls).toBe(1);
    // 60s 内命中缓存不重复调 CLI
    nowMs += 30_000;
    expect(await verifier.verify('100.64.0.2')).toBe(true);
    expect(whoisCalls).toBe(1);
    // 超过 60s 后重新查询
    nowMs += 35_000;
    expect(await verifier.verify('100.64.0.2')).toBe(true);
    expect(whoisCalls).toBe(2);

    // 不同登录名 -> 拒绝
    expect(await verifier.verify('100.64.0.3')).toBe(false);
    // 带标签 -> 拒绝
    expect(await verifier.verify('100.64.0.4')).toBe(false);
    // 共享节点 -> 拒绝
    expect(await verifier.verify('100.64.0.5')).toBe(false);
    // 回环地址一律拒绝（不调 CLI）
    const beforeLoop = whoisCalls;
    expect(await verifier.verify('127.0.0.1')).toBe(false);
    expect(await verifier.verify('::1')).toBe(false);
    expect(await verifier.verify('::ffff:127.0.0.1')).toBe(false);
    // 非 tailnet 公网/局域网地址拒绝
    expect(await verifier.verify('192.168.1.10')).toBe(false);
    expect(whoisCalls).toBe(beforeLoop);

    expect(parseTailscaleJson('Warning: x\n{"ok":true}')).toEqual({ ok: true });
  });
});

describe('collab Mailbox vault.* 邮件 7 天过期与禁止自投', () => {
  it('超过 7 天的 vault.* 邮件自动标记为失败且不再投递，selfPeer 不自投', async () => {
    const dir = makeTmpDir();
    let nowMs = Date.UTC(2026, 6, 1, 0, 0, 0);
    const db = new CollabDb(path.join(dir, 'collab.db'));
    let fetchCalls = 0;

    const peers: MailboxPeers = {
      selfName: () => 'mac-a',
      resolve: (name) => {
        if (name === 'mac-a') {
          return { name: 'mac-a', agent: 'mac-a', url: 'http://127.0.0.1:7878', online: true, vault: 1 };
        }
        if (name === 'win-b') {
          return { name: 'win-b', agent: 'win-b', url: 'http://100.64.0.2:7878', online: true, vault: 1 };
        }
        return undefined;
      },
      refresh: async () => [],
    };

    const mailbox = new Mailbox({
      db,
      peers,
      now: () => nowMs,
      backoffMs: [10_000],
      fetch: async () => {
        fetchCalls++;
        throw new Error('offline');
      },
    });

    try {
      // 1. 入队一封 vault.change 发往 win-b（此时离线）
      const row = mailbox.enqueue('win-b', 'vault.change', 'vault:2fa', 1, { file: '2fa' });
      await new Promise((r) => setTimeout(r, 30));
      expect(fetchCalls).toBe(1);

      // 2. 时间推进超过 7 天，再次 flush -> 直接标记失败，不再调用 fetch
      nowMs += VAULT_MAIL_TTL_MS + 1000;
      mailbox.flushPeer('win-b', true);
      await new Promise((r) => setTimeout(r, 30));
      expect(fetchCalls).toBe(1);

      const outRow = db.getMailOut(row.id)!;
      expect(outRow.failed_at).not.toBeNull();
      expect(outRow.last_error).toBe(MAIL_VAULT_EXPIRED_ERROR);

      // 3. 向本机自投 vault.* 邮件应被拒绝，不入收件箱
      const selfRow = mailbox.enqueue('mac-a', 'vault.change', 'vault:2fa', 1, { file: '2fa' });
      await new Promise((r) => setTimeout(r, 30));
      const selfOut = db.getMailOut(selfRow.id)!;
      expect(selfOut.failed_at).not.toBeNull();
      expect(db.getMailIn(selfRow.id)).toBeNull();
    } finally {
      mailbox.stop();
      db.close();
    }
  });
});
