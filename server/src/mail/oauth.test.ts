import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ImapFlowOptions } from 'imapflow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MS_CLIENT_ID,
  DEFAULT_MS_TENANT,
  ImapPool,
  MAIL_PRESETS,
  MS_REAUTH_MESSAGE,
  MailService,
  MailStore,
  MsOAuthManager,
  REMOTE_OAUTH_CONFIG_URL,
  VaultMailStore,
  encodeMessageId,
  formatImapError,
  inlineCidImages,
  mailAttachmentDisposition,
  type ImapClientLike,
} from './index.js';
import { MemoryVaultKeystore } from '../vault/keystore.js';
import { VaultService } from '../vault/service.js';
import { FakeVaultGitHub } from '../vault/testHelpers.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function waitFor<T>(fn: () => T | null | undefined, timeoutMs = 2000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('waitFor timed out');
}

class SimpleFakeImapClient implements ImapClientLike {
  usable = true;
  mailbox: { exists: number; uidValidity: bigint } | false = false;
  connectError: Error | null = null;
  source?: Buffer;
  connectCount = 0;
  logoutCount = 0;

  constructor(opts: { connectError?: Error | null; source?: Buffer } = {}) {
    this.connectError = opts.connectError ?? null;
    this.source = opts.source;
  }

  async connect(): Promise<void> {
    this.connectCount++;
    if (this.connectError) throw this.connectError;
    this.usable = true;
  }

  async logout(): Promise<void> {
    this.logoutCount++;
    this.usable = false;
  }

  close(): void {
    this.usable = false;
  }

  async getMailboxLock(): Promise<{ release(): void }> {
    this.mailbox = { exists: 1, uidValidity: 1001n };
    return { release: () => {} };
  }

  async status(): Promise<{ messages: number; unseen: number; uidValidity: bigint }> {
    return { messages: 1, unseen: 0, uidValidity: 1001n };
  }

  async *fetch(): AsyncIterable<any> {
    // noop
  }

  async fetchOne(): Promise<any> {
    if (!this.source) return null;
    return { uid: 1, flags: new Set<string>(), source: this.source, internalDate: new Date() };
  }

  async search(): Promise<number[]> {
    return [];
  }

  async messageFlagsAdd(): Promise<boolean> {
    return true;
  }

  async messageFlagsRemove(): Promise<boolean> {
    return true;
  }
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-mail-oauth-test-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('MsOAuthManager 设备码、刷新与 client_id 优先级', () => {
  it('设备码流程：pending -> slow_down(+5s) -> 成功', async () => {
    const intervals: number[] = [];
    let tokenCalls = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      if (url === REMOTE_OAUTH_CONFIG_URL) {
        return new Response('not found', { status: 404 });
      }
      if (url.endsWith('/oauth2/v2.0/devicecode')) {
        return jsonResponse({
          device_code: 'dev-code-1',
          user_code: 'ABCD-1234',
          verification_uri: 'https://www.microsoft.com/link',
          expires_in: 900,
          interval: 5,
        });
      }
      if (url.endsWith('/oauth2/v2.0/token')) {
        tokenCalls++;
        if (tokenCalls === 1) return jsonResponse({ error: 'authorization_pending' }, 400);
        if (tokenCalls === 2) return jsonResponse({ error: 'slow_down' }, 400);
        return jsonResponse({
          access_token: 'access-tok-1',
          refresh_token: 'refresh-tok-1',
          expires_in: 3600,
        });
      }
      throw new Error(`unexpected url: ${url}`);
    });

    const verifyImap = vi.fn(async () => {});
    const mgr = new MsOAuthManager({
      fetchFn: fetchMock,
      resolveProxy: async () => undefined,
      pollDelayMs: (sec) => {
        intervals.push(sec);
        return 1;
      },
    });

    try {
      const start = await mgr.startDeviceLogin({
        email: 'user@outlook.com',
        verifyImap,
      });
      expect(start.userCode).toBe('ABCD-1234');
      expect(start.verificationUri).toBe('https://www.microsoft.com/link');
      expect(start.expiresIn).toBe(900);

      const done = await waitFor(() => {
        const j = mgr.getJob(start.jobId);
        return j && j.status !== 'pending' ? j : null;
      });
      expect(done.status).toBe('done');
      expect(intervals).toEqual([5, 5, 10]);
      expect(verifyImap).toHaveBeenCalledWith('access-tok-1');

      const tokens = mgr.consumeJobTokens(start.jobId);
      expect(tokens.accessToken).toBe('access-tok-1');
      expect(tokens.refreshToken).toBe('refresh-tok-1');
      // 一次性消费，重复消费报错
      expect(() => mgr.consumeJobTokens(start.jobId)).toThrow();
    } finally {
      mgr.dispose();
    }
  });

  it('设备码流程：expired_token 与 authorization_declined', async () => {
    for (const [errorCode, expectedText] of [
      ['expired_token', '过期'],
      ['authorization_declined', '取消'],
    ] as const) {
      const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = String(input);
        if (url === REMOTE_OAUTH_CONFIG_URL) return new Response('err', { status: 500 });
        if (url.endsWith('/devicecode')) {
          return jsonResponse({
            device_code: 'dc',
            user_code: 'UC',
            verification_uri: 'https://www.microsoft.com/link',
            expires_in: 600,
            interval: 1,
          });
        }
        return jsonResponse({ error: errorCode }, 400);
      });

      const mgr = new MsOAuthManager({
        fetchFn: fetchMock,
        resolveProxy: async () => undefined,
        pollDelayMs: () => 1,
      });
      try {
        const start = await mgr.startDeviceLogin({
          email: 'user@outlook.com',
          verifyImap: async () => {},
        });
        const job = await waitFor(() => {
          const j = mgr.getJob(start.jobId);
          return j && j.status !== 'pending' ? j : null;
        });
        expect(job.status).toBe('error');
        expect(job.message).toContain(expectedText);
      } finally {
        mgr.dispose();
      }
    }
  });

  it('拿到 token 后 IMAP 验证失败时 job 进入 error 并带上原因', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      if (url === REMOTE_OAUTH_CONFIG_URL) return new Response('err', { status: 404 });
      if (url.endsWith('/devicecode')) {
        return jsonResponse({
          device_code: 'dc',
          user_code: 'UC',
          verification_uri: 'https://www.microsoft.com/link',
          expires_in: 600,
          interval: 1,
        });
      }
      return jsonResponse({ access_token: 'at', refresh_token: 'rt', expires_in: 3600 });
    });

    const mgr = new MsOAuthManager({
      fetchFn: fetchMock,
      resolveProxy: async () => undefined,
      pollDelayMs: () => 1,
    });
    try {
      const start = await mgr.startDeviceLogin({
        email: 'user@outlook.com',
        verifyImap: async () => {
          throw new Error('已登录但未开启 IMAP');
        },
      });
      const job = await waitFor(() => {
        const j = mgr.getJob(start.jobId);
        return j && j.status !== 'pending' ? j : null;
      });
      expect(job.status).toBe('error');
      expect(job.message).toContain('未开启 IMAP');
    } finally {
      mgr.dispose();
    }
  });

  it('刷新会轮换 refresh token；invalid_grant 会标记 needsReauth', async () => {
    let nowMs = 1_000_000;
    const rotated = vi.fn(async () => {});
    const needsReauth = vi.fn(async () => {});
    let refreshCall = 0;

    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      if (url === REMOTE_OAUTH_CONFIG_URL) return new Response('err', { status: 404 });
      refreshCall++;
      if (refreshCall === 1) {
        return jsonResponse({
          access_token: 'at-new-1',
          refresh_token: 'rt-rotated-2',
          expires_in: 600, // 10 分钟
        });
      }
      return jsonResponse({ error: 'invalid_grant', error_description: 'AADSTS70000' }, 400);
    });

    const mgr = new MsOAuthManager({
      fetchFn: fetchMock,
      resolveProxy: async () => undefined,
      now: () => nowMs,
      onRefreshTokenRotated: rotated,
      onNeedsReauth: needsReauth,
    });

    const account = {
      id: 'acc-1',
      label: 'Outlook',
      email: 'u@outlook.com',
      host: 'outlook.office365.com',
      port: 993,
      secure: true,
      user: 'u@outlook.com',
      color: '#4f86f7',
      proxy: 'none',
      mailbox: 'INBOX',
      createdAt: nowMs,
      authType: 'oauth-ms' as const,
      hasWebPassword: false,
      hasRecoveryCodes: false,
      password: '',
      refreshToken: 'rt-1',
    };

    const tok1 = await mgr.getAccessToken(account);
    expect(tok1.accessToken).toBe('at-new-1');
    expect(rotated).toHaveBeenCalledWith('acc-1', 'rt-rotated-2');

    // 未到 5 分钟缓冲期，直接走内存缓存，不再请求 token 端点
    nowMs += 4 * 60_000;
    const tokCached = await mgr.getAccessToken(account);
    expect(tokCached.accessToken).toBe('at-new-1');
    expect(refreshCall).toBe(1);

    // 进入到期前 5 分钟缓冲期，触发刷新并遇到 invalid_grant
    nowMs += 2 * 60_000;
    await expect(mgr.getAccessToken(account)).rejects.toThrow(MS_REAUTH_MESSAGE);
    expect(needsReauth).toHaveBeenCalledWith('acc-1');
    mgr.dispose();
  });

  it('client_id 取值顺序：覆盖值 > 远程配置 > 内置值；远程失败回退且 1h 内不重试', async () => {
    let nowMs = 10_000;
    let override: { clientId?: string; tenant?: string } | null = {
      clientId: 'override-cid',
      tenant: 'my-tenant',
    };
    let remoteOk = true;
    let remoteFetches = 0;

    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      if (url === REMOTE_OAUTH_CONFIG_URL) {
        remoteFetches++;
        if (!remoteOk) return new Response('boom', { status: 503 });
        return jsonResponse({ ms: { clientId: 'remote-cid', tenant: 'organizations' } });
      }
      throw new Error(`unexpected ${url}`);
    });

    const mgr = new MsOAuthManager({
      getMsOverride: () => override,
      fetchFn: fetchMock,
      now: () => nowMs,
    });

    // 1. 覆盖值优先，且不请求远程
    expect(await mgr.resolveMsConfig()).toEqual({ clientId: 'override-cid', tenant: 'my-tenant' });
    expect(remoteFetches).toBe(0);

    // 2. 清空覆盖值 -> 命中远程配置（并缓存 24h）
    override = { clientId: '', tenant: '' };
    expect(await mgr.resolveMsConfig()).toEqual({ clientId: 'remote-cid', tenant: 'organizations' });
    expect(remoteFetches).toBe(1);
    nowMs += 12 * 60 * 60_000;
    expect(await mgr.resolveMsConfig()).toEqual({ clientId: 'remote-cid', tenant: 'organizations' });
    expect(remoteFetches).toBe(1);

    // 3. 24h 后过期且远程失败 -> 回退到内置值，且 1h 内不重试
    nowMs += 13 * 60 * 60_000;
    remoteOk = false;
    expect(await mgr.resolveMsConfig()).toEqual({ clientId: DEFAULT_MS_CLIENT_ID, tenant: DEFAULT_MS_TENANT });
    expect(remoteFetches).toBe(2);

    nowMs += 30 * 60_000;
    expect(await mgr.resolveMsConfig()).toEqual({ clientId: DEFAULT_MS_CLIENT_ID, tenant: DEFAULT_MS_TENANT });
    expect(remoteFetches).toBe(2);

    // 4. 超过 1h 后重新尝试远程
    nowMs += 31 * 60_000;
    remoteOk = true;
    expect(await mgr.resolveMsConfig()).toEqual({ clientId: 'remote-cid', tenant: 'organizations' });
    expect(remoteFetches).toBe(3);
  });
});

describe('cid 内嵌图替换、formatImapError、预设指引与附件 Content-Disposition', () => {
  it('inlineCidImages 支持多种写法、大小写不敏感与尖括号', () => {
    const png = Buffer.from([137, 80, 78, 71]);
    const expected = `data:image/png;base64,${png.toString('base64')}`;
    const attachments = [
      {
        cid: '<Logo_1@Example.COM>',
        contentType: 'image/png',
        content: png,
      },
    ] as any;

    const html = [
      `<img src="cid:logo_1@example.com">`,
      `<img src='CID:LOGO_1@example.com'>`,
      `<img src=cid:logo_1@example.com alt="x">`,
      `<img src="cid:<Logo_1@Example.COM>">`,
      `<img src="cid:%3Clogo_1@example.com%3E">`,
      `<td background="cid:logo_1@example.com"></td>`,
      `<div style="background: url(cid:logo_1@example.com)"></div>`,
      `<div style="background: url('cid:logo_1@example.com')"></div>`,
      `<div style='background: url("cid:logo_1@example.com")'></div>`,
    ].join('\n');

    const out = inlineCidImages(html, attachments);
    expect(out).not.toContain('cid:');
    expect(out).not.toContain('CID:');
    expect(out).toContain(`src="${expected}"`);
    expect(out).toContain(`src='${expected}'`);
    expect(out).toContain(`src=${expected} alt="x"`);
    expect(out).toContain(`background="${expected}"`);
    expect(out).toContain(`url(${expected})`);
    expect(out).toContain(`url('${expected}')`);
    expect(out).toContain(`url("${expected}")`);
  });

  it('formatImapError 读取 response/responseText 并给出友好提示', () => {
    expect(
      formatImapError({
        message: 'Command failed',
        response: 'NO User is authenticated but not connected.',
      }),
    ).toContain('允许设备和应用使用 IMAP');

    expect(
      formatImapError(
        {
          message: 'Login failed',
          responseText: 'AUTHENTICATE failed.',
        },
        { isOAuth: true },
      ),
    ).toBe(MS_REAUTH_MESSAGE);

    expect(
      formatImapError({
        message: 'Command failed',
        responseText: 'BAD syntax',
        response: 'A001 BAD syntax error',
      }),
    ).toBe('Command failed — BAD syntax — A001 BAD syntax error');
  });

  it('MAIL_PRESETS 包含 Outlook oauth-ms 与各预设接入指引', () => {
    const outlook = MAIL_PRESETS.find((p) => p.id === 'outlook');
    expect(outlook).toBeDefined();
    expect(outlook!.authType).toBe('oauth-ms');
    expect(outlook!.host).toBe('outlook.office365.com');
    expect(outlook!.domains).toEqual(expect.arrayContaining(['outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'outlook.cn']));
    expect(outlook!.note).not.toContain('可能不支持');
    expect(outlook!.helpUrl).toBe('https://outlook.live.com/mail/0/options/mail/forwarding');
    expect(outlook!.helpUrl).not.toContain('devicelogin');
    expect(outlook!.helpUrl).not.toContain('popImap');
    expect(outlook!.guide).toHaveLength(2);
    expect(outlook!.guide![0].url).toBe('https://outlook.live.com/mail/0/options/mail/forwarding');
    expect(outlook!.guide![0].text).toContain('允许设备和应用使用 IMAP');
    expect(outlook!.guide![1].url).toBeUndefined();
    for (const step of outlook!.guide!) {
      expect(step.url ?? '').not.toContain('devicelogin');
      expect(step.url ?? '').not.toContain('popImap');
      expect(step.text).not.toContain('devicelogin');
      expect(step.text).not.toContain('popImap');
    }

    for (const preset of MAIL_PRESETS) {
      expect(preset.guide && preset.guide.length).toBeGreaterThan(0);
    }
  });

  it('mailAttachmentDisposition 编码文件名并对 HTML/SVG 强制 attachment', () => {
    const png = mailAttachmentDisposition('照片 1.png', 'image/png');
    expect(png.startsWith('inline;')).toBe(true);
    expect(png).toContain("filename*=UTF-8''%E7%85%A7%E7%89%87%201.png");

    const pngDl = mailAttachmentDisposition('照片 1.png', 'image/png', { forceDownload: true });
    expect(pngDl.startsWith('attachment;')).toBe(true);
    expect(pngDl).toContain("filename*=UTF-8''%E7%85%A7%E7%89%87%201.png");

    const pdf = mailAttachmentDisposition("report (2026)'s.pdf", 'application/pdf');
    expect(pdf.startsWith('attachment;')).toBe(true);
    expect(pdf).toContain('%28');
    expect(pdf).toContain('%29');
    expect(pdf).toContain('%27');

    const html = mailAttachmentDisposition('page.html', 'text/html; charset=utf-8');
    expect(html.startsWith('attachment;')).toBe(true);

    const svg = mailAttachmentDisposition('icon.svg', 'image/svg+xml');
    expect(svg.startsWith('attachment;')).toBe(true);
  });
});

describe('OAuth 存储、账号创建/重授权、连接池 token 过期重连与附件下载', () => {
  it('MailStore 与 VaultMailStore 对 oauth-ms 账号不要求密码，并持久化 refreshToken/authType/needsReauth', async () => {
    const legacy = new MailStore(path.join(tmpDir, 'legacy'));
    const a1 = await legacy.create(
      {
        email: 'ms@outlook.com',
        host: 'outlook.office365.com',
        port: 993,
        secure: true,
        authType: 'oauth-ms',
      },
      { refreshToken: 'rt-legacy-1' },
    );
    expect(a1.authType).toBe('oauth-ms');
    expect(a1.needsReauth).toBe(false);
    expect(legacy.getResolved(a1.id)?.refreshToken).toBe('rt-legacy-1');

    await legacy.setNeedsReauth(a1.id, true);
    expect(legacy.list()[0]!.needsReauth).toBe(true);
    await legacy.setRefreshToken(a1.id, 'rt-legacy-2');
    expect(legacy.list()[0]!.needsReauth).toBe(false);
    expect(legacy.getResolved(a1.id)?.refreshToken).toBe('rt-legacy-2');

    // VaultMailStore
    const gh = new FakeVaultGitHub();
    const vault = new VaultService({
      dir: () => path.join(tmpDir, 'vault'),
      deviceId: 'devA',
      keystore: new MemoryVaultKeystore(),
      fetch: gh.fetch,
      getToken: async () => 'gho_test_mail_oauth_vault',
      intervalMs: 0,
      debounceMs: 10,
      snapshotIntervalMs: 0,
    });
    await vault.start();
    await vault.setupBegin();
    await vault.setupConfirm(true);
    try {
      const vStore = new VaultMailStore(vault);
      const a2 = await vStore.create(
        {
          email: 'ms2@outlook.com',
          host: 'outlook.office365.com',
          port: 993,
          secure: true,
          authType: 'oauth-ms',
        },
        { refreshToken: 'rt-vault-1' },
      );
      expect(a2.authType).toBe('oauth-ms');
      expect(a2.needsReauth).toBe(false);
      expect(vault.revealParam(a2.id, 'mail.refreshToken')).toBe('rt-vault-1');
      expect(vStore.getResolved(a2.id)?.refreshToken).toBe('rt-vault-1');

      await vStore.setNeedsReauth(a2.id, true);
      expect(vStore.list()[0]!.needsReauth).toBe(true);
      await vStore.setRefreshToken(a2.id, 'rt-vault-2');
      expect(vStore.list()[0]!.needsReauth).toBe(false);
      expect(vault.revealParam(a2.id, 'mail.refreshToken')).toBe('rt-vault-2');
    } finally {
      vault.dispose();
    }
  });

  it('MailService：testAccount 提示微软登录、设备码创建与重新授权、附件 index 与下载', async () => {
    const rawMime = Buffer.from(
      [
        'From: Alice <alice@example.com>',
        'To: ms@outlook.com',
        'Subject: With Attachment',
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="b1"',
        '',
        '--b1',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'Hello body',
        '--b1',
        'Content-Type: text/html; name="report.html"',
        'Content-Disposition: attachment; filename="report.html"',
        '',
        '<h1>Hi</h1>',
        '--b1--',
      ].join('\r\n'),
    );

    const seenAuths: Array<ImapFlowOptions['auth']> = [];
    let oauthRound = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      if (url === REMOTE_OAUTH_CONFIG_URL) return new Response('err', { status: 404 });
      if (url.endsWith('/devicecode')) {
        oauthRound++;
        return jsonResponse({
          device_code: `dc-${oauthRound}`,
          user_code: `UC-${oauthRound}`,
          verification_uri: 'https://www.microsoft.com/link',
          expires_in: 600,
          interval: 1,
        });
      }
      if (url.endsWith('/token')) {
        return jsonResponse({
          access_token: `at-${oauthRound}`,
          refresh_token: `rt-${oauthRound}`,
          expires_in: 3600,
        });
      }
      throw new Error(`unexpected ${url}`);
    });

    const svc = new MailService({
      dataDir: path.join(tmpDir, 'svc'),
      fetchFn: fetchMock,
      oauthPollDelayMs: () => 1,
      resolveProxy: async () => undefined,
      factory: (opts) => {
        seenAuths.push(opts.auth);
        return new SimpleFakeImapClient({ source: rawMime });
      },
    });

    try {
      // testAccount 对 oauth-ms 提示用微软登录
      const testRes = await svc.testAccount({
        email: 'ms@outlook.com',
        host: 'outlook.office365.com',
        port: 993,
        secure: true,
        authType: 'oauth-ms',
      });
      expect(testRes).toEqual({ ok: false, message: '请用微软登录' });

      // 设备码登录并创建账号
      const start1 = await svc.startMsOAuth({ email: 'ms@outlook.com' });
      const job1 = await waitFor(() => {
        const j = svc.getMsOAuthJob(start1.jobId);
        return j.status !== 'pending' ? j : null;
      });
      expect(job1.status).toBe('done');

      // testAccount 带 oauth-ms + oauthJobId 可测试连接且不消费 job
      const testWithJob = await svc.testAccount({
        email: 'ms@outlook.com',
        host: 'outlook.office365.com',
        port: 993,
        secure: true,
        authType: 'oauth-ms',
        oauthJobId: start1.jobId,
      });
      expect(testWithJob).toEqual({ ok: true });

      const acc = await svc.createAccount({
        email: 'ms@outlook.com',
        host: 'outlook.office365.com',
        port: 993,
        secure: true,
        authType: 'oauth-ms',
        oauthJobId: start1.jobId,
      });
      expect(acc.authType).toBe('oauth-ms');
      expect(acc.needsReauth).toBe(false);
      expect(seenAuths[0]).toEqual({ user: 'ms@outlook.com', accessToken: 'at-1' });

      // readMessage 返回带 index 的 attachments，getAttachment 取出对应内容
      const msgId = encodeMessageId(acc.id, 1001n, 1);
      const msg = await svc.readMessage(msgId);
      expect(msg.attachments).toHaveLength(1);
      expect(msg.attachments[0]!.index).toBe(0);
      expect(msg.attachments[0]!.filename).toBe('report.html');

      const att = await svc.getAttachment(msgId, 0);
      expect(att.filename).toBe('report.html');
      expect(att.contentType).toContain('text/html');
      expect(att.content.toString('utf8')).toContain('<h1>Hi</h1>');

      // 重新授权已有账号
      await svc.store.setNeedsReauth(acc.id, true);
      expect(svc.listAccounts()[0]!.needsReauth).toBe(true);

      const start2 = await svc.startMsOAuth({ email: 'ms@outlook.com', accountId: acc.id });
      const job2 = await waitFor(() => {
        const j = svc.getMsOAuthJob(start2.jobId);
        return j.status !== 'pending' ? j : null;
      });
      expect(job2.status).toBe('done');
      expect(job2.account?.id).toBe(acc.id);
      expect(job2.account?.needsReauth).toBe(false);
      expect(svc.store.getResolved(acc.id)?.refreshToken).toBe('rt-2');
    } finally {
      await svc.stop();
    }
  });

  it('ImapPool 连接复用时 access token 快过期会自动重连', async () => {
    let nowMs = 1_000_000;
    let tokenSeq = 0;
    const usedTokens: string[] = [];

    const pool = new ImapPool({
      now: () => nowMs,
      resolveProxy: async () => undefined,
      resolveAccessToken: async () => {
        tokenSeq++;
        return {
          accessToken: `tok-${tokenSeq}`,
          expiresAt: nowMs + 10 * 60_000,
        };
      },
      factory: (opts) => {
        usedTokens.push((opts.auth as { accessToken?: string }).accessToken ?? '');
        return new SimpleFakeImapClient();
      },
    });

    const acc = {
      id: 'acc-pool',
      label: 'Outlook',
      email: 'u@outlook.com',
      host: 'outlook.office365.com',
      port: 993,
      secure: true,
      user: 'u@outlook.com',
      color: '#4f86f7',
      proxy: 'none',
      mailbox: 'INBOX',
      createdAt: nowMs,
      authType: 'oauth-ms' as const,
      hasWebPassword: false,
      hasRecoveryCodes: false,
      password: '',
      refreshToken: 'rt',
    };

    try {
      await pool.withMailboxLock(acc, async () => {});
      expect(usedTokens).toEqual(['tok-1']);

      // 2 分钟后仍复用旧连接
      nowMs += 2 * 60_000;
      await pool.withMailboxLock(acc, async () => {});
      expect(usedTokens).toEqual(['tok-1']);

      // 进入到期前 5 分钟窗口，自动关闭旧连接并用新 token 重连
      nowMs += 4 * 60_000;
      await pool.withMailboxLock(acc, async () => {});
      expect(usedTokens).toEqual(['tok-1', 'tok-2']);
    } finally {
      await pool.closeAll();
    }
  });
});
