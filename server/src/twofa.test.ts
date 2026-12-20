// 2FA 服务端测试：合并逻辑、SQLite 事务与乐观锁、分组/标签级联、导入解析、AES-256-GCM 加解密、GitHub 同步与冲突重试、密钥自动恢复、Agent 鉴权与取码、独立解密脚本。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type RunningServer, startServer } from './server.js';
import {
  decryptSnapshot,
  encodeKey,
  encryptSnapshot,
  generateKey,
  generateTotp,
  mergeSnapshots,
  parseImportText,
  TwoFaConflictError,
  TwoFaDb,
  TwoFaService,
  VaultTwoFaStore,
  type TwoFaEntry,
  type TwoFaGroup,
  type TwoFaSnapshot,
  type TwoFaStore,
  type TwoFaTag,
  type VaultEnvelopeV2,
} from './twofa/index.js';
import { HttpError } from './workspaces.js';
import { VaultService } from './vault/service.js';
import { MemoryVaultKeystore } from './vault/keystore.js';
import { FakeVaultGitHub } from './vault/testHelpers.js';
import { ensureTwoFaPlugin, twoFaSkillMarkdown } from './twofa/skill.js';

// Vitest 2 不识别 node:sqlite，用 createRequire 加载（同 twofa/db.ts）
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
// @ts-expect-error 纯 JS 独立脚本，无 .d.ts
import { decryptVault, formatOtpAuthUri, generateTotp as decryptGenerateTotp, resolveGroupPath } from '../../scripts/cosyee-2fa-decrypt.mjs';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** 模拟一个内存 GitHub 仓库文件系统，供同步与 setup 测试使用 */
class FakeGitHub {
  login = 'alice';
  repos = new Map<string, { private: boolean; files: Map<string, { sha: string; content: Buffer }> }>();
  private shaSeq = 0;
  /** 下一次对指定 path 的 PUT 返回一次 409 SHA 冲突（模拟并发写入） */
  failNextPutWithConflict: { repo: string; path: string; injectRemote?: Buffer } | null = null;
  putCount = 0;

  nextSha(): string {
    return `sha-${++this.shaSeq}`;
  }

  addRepo(fullName: string, isPrivate = true): void {
    this.repos.set(fullName, { private: isPrivate, files: new Map() });
  }

  setFile(fullName: string, filePath: string, content: Buffer | string): string {
    const repo = this.repos.get(fullName);
    if (!repo) throw new Error(`repo not found: ${fullName}`);
    const sha = this.nextSha();
    repo.files.set(filePath, { sha, content: Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8') });
    return sha;
  }

  getFile(fullName: string, filePath: string): { sha: string; content: Buffer } | undefined {
    return this.repos.get(fullName)?.files.get(filePath);
  }

  fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();

    if (method === 'GET' && url.pathname === '/user') {
      return jsonResponse({ login: this.login });
    }

    if (method === 'POST' && url.pathname === '/user/repos') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { name: string; private?: boolean; auto_init?: boolean };
      const fullName = `${this.login}/${body.name}`;
      this.addRepo(fullName, body.private === true);
      // 模拟 GitHub auto_init: true 自动创建默认 README.md
      if (body.auto_init) {
        this.setFile(fullName, 'README.md', `# ${body.name}\n`);
      }
      return jsonResponse({ full_name: fullName, private: body.private === true, default_branch: 'main' }, 201);
    }

    const repoMatch = /^\/repos\/([^/]+\/[^/]+)$/.exec(url.pathname);
    if (method === 'GET' && repoMatch) {
      const fullName = repoMatch[1]!;
      const repo = this.repos.get(fullName);
      if (!repo) return jsonResponse({ message: 'Not Found' }, 404);
      return jsonResponse({ full_name: fullName, private: repo.private, default_branch: 'main' });
    }

    const contentMatch = /^\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/.exec(url.pathname);
    if (contentMatch) {
      const fullName = contentMatch[1]!;
      const filePath = contentMatch[2]!.split('/').map(decodeURIComponent).join('/');
      const repo = this.repos.get(fullName);
      if (!repo) return jsonResponse({ message: 'Not Found' }, 404);

      if (method === 'GET') {
        const f = repo.files.get(filePath);
        if (!f) return jsonResponse({ message: 'Not Found' }, 404);
        return jsonResponse({
          type: 'file',
          sha: f.sha,
          encoding: 'base64',
          content: f.content.toString('base64'),
        });
      }

      if (method === 'PUT') {
        this.putCount++;
        const body = JSON.parse(String(init?.body ?? '{}')) as { content: string; sha?: string };
        if (this.failNextPutWithConflict && this.failNextPutWithConflict.repo === fullName && this.failNextPutWithConflict.path === filePath) {
          const inject = this.failNextPutWithConflict.injectRemote;
          this.failNextPutWithConflict = null;
          if (inject) this.setFile(fullName, filePath, inject);
          return jsonResponse({ message: 'sha does not match' }, 409);
        }
        const cur = repo.files.get(filePath);
        if (cur && body.sha !== cur.sha) {
          return jsonResponse({ message: 'sha does not match' }, 409);
        }
        const newSha = this.setFile(fullName, filePath, Buffer.from(body.content, 'base64'));
        return jsonResponse({ content: { sha: newSha } }, cur ? 200 : 201);
      }
    }

    return jsonResponse({ message: `Unexpected ${method} ${url.pathname}` }, 404);
  };
}

// ───────────── 1. 纯函数合并 ─────────────

describe('mergeSnapshots', () => {
  const baseEntry = (overrides: Partial<TwoFaSnapshot['entries'][number]> = {}) => ({
    id: 'e1',
    issuer: 'GitHub',
    account: 'alice',
    secret: 'JBSWY3DPEHPK3PXP',
    algorithm: 'SHA1' as const,
    digits: 6 as const,
    period: 30,
    groupId: null,
    pinned: false,
    tags: [],
    sort: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
    version: 1,
    ...overrides,
  });

  it('merges local add, remote add, both edited, tombstones both ways, and tie-breakers', () => {
    const local: TwoFaSnapshot = {
      schema: 2,
      entries: [
        baseEntry({ id: 'local-only', issuer: 'LocalOnly' }),
        baseEntry({ id: 'both-local-newer', issuer: 'LocalWins', updatedAt: '2026-02-02T00:00:00.000Z', version: 2 }),
        baseEntry({ id: 'both-remote-newer', issuer: 'OldLocal', updatedAt: '2026-02-01T00:00:00.000Z', version: 2 }),
        baseEntry({ id: 'local-deleted', updatedAt: '2026-03-01T00:00:00.000Z', deletedAt: '2026-03-01T00:00:00.000Z', version: 3 }),
        baseEntry({ id: 'remote-deleted', updatedAt: '2026-02-01T00:00:00.000Z', deletedAt: null, version: 2 }),
        baseEntry({ id: 'tie-ver', issuer: 'HigherVerLocal', updatedAt: '2026-04-01T00:00:00.000Z', version: 5 }),
        baseEntry({ id: 'tie-all', issuer: 'LocalTie', updatedAt: '2026-04-01T00:00:00.000Z', version: 2 }),
      ],
      groups: [],
      tags: [],
    };
    const remote: TwoFaSnapshot = {
      schema: 2,
      entries: [
        baseEntry({ id: 'remote-only', issuer: 'RemoteOnly' }),
        baseEntry({ id: 'both-local-newer', issuer: 'OldRemote', updatedAt: '2026-02-01T00:00:00.000Z', version: 2 }),
        baseEntry({ id: 'both-remote-newer', issuer: 'RemoteWins', updatedAt: '2026-02-03T00:00:00.000Z', version: 2 }),
        baseEntry({ id: 'local-deleted', updatedAt: '2026-02-01T00:00:00.000Z', deletedAt: null, version: 2 }),
        baseEntry({ id: 'remote-deleted', updatedAt: '2026-03-01T00:00:00.000Z', deletedAt: '2026-03-01T00:00:00.000Z', version: 3 }),
        baseEntry({ id: 'tie-ver', issuer: 'LowerVerRemote', updatedAt: '2026-04-01T00:00:00.000Z', version: 4 }),
        baseEntry({ id: 'tie-all', issuer: 'RemoteTieWins', updatedAt: '2026-04-01T00:00:00.000Z', version: 2 }),
      ],
      groups: [],
      tags: [],
    };

    const { merged, changedLocal, differsFromRemote } = mergeSnapshots(local, remote);
    expect(changedLocal).toBe(true);
    expect(differsFromRemote).toBe(true);

    const byId = new Map(merged.entries.map((e) => [e.id, e]));
    expect(byId.get('local-only')?.issuer).toBe('LocalOnly');
    expect(byId.get('remote-only')?.issuer).toBe('RemoteOnly');
    expect(byId.get('both-local-newer')?.issuer).toBe('LocalWins');
    expect(byId.get('both-remote-newer')?.issuer).toBe('RemoteWins');
    expect(byId.get('local-deleted')?.deletedAt).toBe('2026-03-01T00:00:00.000Z');
    expect(byId.get('remote-deleted')?.deletedAt).toBe('2026-03-01T00:00:00.000Z');
    expect(byId.get('tie-ver')?.issuer).toBe('HigherVerLocal');
    expect(byId.get('tie-all')?.issuer).toBe('RemoteTieWins');
  });
});

// ───────────── 2. RFC 6238 TOTP & 导入解析 & 加解密 ─────────────

describe('TOTP, import parser, and AES-256-GCM crypto', () => {
  it('matches RFC 6238 Appendix B test vectors (SHA1, SHA256, SHA512, 8 digits)', () => {
    // SHA1 secret = "12345678901234567890" (20 bytes)
    const sha1Secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    expect(generateTotp({ secret: sha1Secret, algorithm: 'SHA1', digits: 8, period: 30 }, 59 * 1000).code).toBe('94287082');
    expect(generateTotp({ secret: sha1Secret, algorithm: 'SHA1', digits: 8, period: 30 }, 1111111109 * 1000).code).toBe('07081804');

    // SHA256 secret = "12345678901234567890123456789012" (32 bytes)
    const sha256Secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA';
    expect(generateTotp({ secret: sha256Secret, algorithm: 'SHA256', digits: 8, period: 30 }, 59 * 1000).code).toBe('46119246');

    // SHA512 secret = 64 bytes of repeating "1234567890"
    const sha512Secret =
      'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA';
    expect(generateTotp({ secret: sha512Secret, algorithm: 'SHA512', digits: 8, period: 30 }, 59 * 1000).code).toBe('90693936');
  });

  it('parses otpauth URIs and authenticator.cc JSON (including encrypted & unsupported)', () => {
    const uriText = [
      'otpauth://totp/GitHub:alice@example.com?secret=jbsw%20y3dp%20ehpk3pxp&issuer=GitHub&digits=6&period=30',
      'otpauth://hotp/Legacy:bob?secret=JBSWY3DPEHPK3PXP&counter=1',
      'not-a-valid-line',
    ].join('\n');
    const r1 = parseImportText(uriText);
    expect(r1.entries).toHaveLength(1);
    expect(r1.entries[0]).toMatchObject({ issuer: 'GitHub', account: 'alice@example.com', secret: 'JBSWY3DPEHPK3PXP' });
    expect(r1.unsupported).toBe(1);
    expect(r1.errors).toHaveLength(1);

    const authJson = JSON.stringify({
      hash1: { issuer: 'Cloudflare', account: 'ops@co.io', secret: 'JBSWY3DPEHPK3PXP', type: 'totp', digits: 6, period: 30 },
      hash2: { issuer: 'Steam', account: 'gamer', secret: 'JBSWY3DPEHPK3PXP', type: 'steam' },
    });
    const r2 = parseImportText(authJson);
    expect(r2.entries).toHaveLength(1);
    expect(r2.entries[0]?.issuer).toBe('Cloudflare');
    expect(r2.unsupported).toBe(1);
    expect(r2.errors).toHaveLength(0);

    const encJson = JSON.stringify({ hash1: { encrypted: true, hash: 'abc' } });
    const r3 = parseImportText(encJson);
    expect(r3.entries).toHaveLength(0);
    expect(r3.errors[0]).toMatch(/已加密/);
  });

  it('encrypts and decrypts snapshots with AES-256-GCM and rejects wrong key', () => {
    const key = generateKey();
    const otherKey = generateKey();
    const snap: TwoFaSnapshot = { schema: 2, entries: [], groups: [], tags: [] };
    const env = encryptSnapshot(snap, key);
    expect(env.format).toBe('cosyee-2fa-vault');
    expect(env.v).toBe(2);
    expect(decryptSnapshot(env, key)).toEqual(snap);
    expect(() => decryptSnapshot(env, otherKey)).toThrow(/解密失败/);
  });
});

// ───────────── 3. HTTP REST、乐观锁、分组/标签级联、同步引擎、Agent 路由与鉴权 ─────────────

describe('TwoFa HTTP routes, SQLite CRUD, sync engine, and agent auth', () => {
  let tmp: string;
  let prevHome: string | undefined;
  let prevHost: string | undefined;
  let srv: RunningServer;
  let base: string;
  let gh: FakeGitHub;
  const SECRET_GH_TOKEN = 'gho_MockTokenShouldNeverLeak987654321';

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-2fa-v2-'));
    prevHome = process.env.COSYEE_HOME;
    prevHost = process.env.COSYEE_HOST;
    process.env.COSYEE_HOME = path.join(tmp, 'home');
    delete process.env.COSYEE_HOST;
    gh = new FakeGitHub();
    srv = await startServer({
      port: 0,
      webDist: null,
      stateFile: path.join(tmp, 'state.json'),
      twoFaFetch: gh.fetch,
      twoFaGetToken: async () => SECRET_GH_TOKEN,
    });
    base = `http://127.0.0.1:${srv.port}`;
  });

  afterEach(async () => {
    await srv.stop();
    if (prevHome === undefined) delete process.env.COSYEE_HOME;
    else process.env.COSYEE_HOME = prevHome;
    if (prevHost === undefined) delete process.env.COSYEE_HOST;
    else process.env.COSYEE_HOST = prevHost;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('supports entry/group/tag CRUD, optimistic locking 409, group cycle prevention, group delete all/lift, tag delete cascade, and import dedupe', async () => {
    // 1. 创建分组树：rootG -> childG -> grandG
    const rootG = ((await (await fetch(`${base}/api/2fa/groups`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '工作' }),
    })).json()) as { group: TwoFaGroup }).group;

    const childG = ((await (await fetch(`${base}/api/2fa/groups`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '云服务', parentId: rootG.id }),
    })).json()) as { group: TwoFaGroup }).group;

    const grandG = ((await (await fetch(`${base}/api/2fa/groups`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'AWS', parentId: childG.id }),
    })).json()) as { group: TwoFaGroup }).group;

    // 防止循环移动：把 rootG 移到 grandG 下面 -> 400
    const cycleRes = await fetch(`${base}/api/2fa/groups/${rootG.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: rootG.version, parentId: grandG.id }),
    });
    expect(cycleRes.status).toBe(400);

    // 2. 创建标签 + 大小写不敏感重名校验 -> 409
    const tag1 = ((await (await fetch(`${base}/api/2fa/tags`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Prod', color: 'red' }),
    })).json()) as { tag: TwoFaTag }).tag;

    const dupTag = await fetch(`${base}/api/2fa/tags`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'prod', color: 'blue' }),
    });
    expect(dupTag.status).toBe(409);

    // 3. 创建条目并测试乐观锁 409
    const e1 = ((await (await fetch(`${base}/api/2fa/entries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        issuer: 'AWS Console',
        account: 'root@corp.io',
        secret: 'jbsw y3dp ehpk 3pxp===',
        groupId: childG.id,
        tags: [tag1.id],
      }),
    })).json()) as { entry: TwoFaEntry }).entry;
    expect(e1.secret).toBe('JBSWY3DPEHPK3PXP');
    expect(e1.version).toBe(1);

    // 正常更新 -> version = 2
    const e1v2 = ((await (await fetch(`${base}/api/2fa/entries/${e1.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1, pinned: true }),
    })).json()) as { entry: TwoFaEntry }).entry;
    expect(e1v2.version).toBe(2);
    expect(e1v2.pinned).toBe(true);

    // 过期版本更新 -> 409 { error: 'conflict', current }
    const stalePatch = await fetch(`${base}/api/2fa/entries/${e1.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1, issuer: 'Stale' }),
    });
    expect(stalePatch.status).toBe(409);
    expect(await stalePatch.json()).toEqual({ error: 'conflict', current: e1v2 });

    // 4. 删除标签级联清理条目中的 tag id 并递增条目 version
    const delTagRes = await fetch(`${base}/api/2fa/tags/${tag1.id}?version=${tag1.version}`, { method: 'DELETE' });
    expect(delTagRes.status).toBe(200);
    const dataAfterTagDel = (await (await fetch(`${base}/api/2fa/data`)).json()) as {
      entries: TwoFaEntry[];
      tags: TwoFaTag[];
    };
    expect(dataAfterTagDel.tags).toHaveLength(0);
    const updatedE1 = dataAfterTagDel.entries.find((e) => e.id === e1.id)!;
    expect(updatedE1.tags).toEqual([]);
    expect(updatedE1.version).toBe(3);

    // 5. 分组删除 mode=lift：删 childG，则 grandG 和 e1 都提升到 rootG 下
    const liftRes = await fetch(`${base}/api/2fa/groups/${childG.id}?mode=lift&version=${childG.version}`, { method: 'DELETE' });
    expect(liftRes.status).toBe(200);
    const afterLift = (await (await fetch(`${base}/api/2fa/data`)).json()) as {
      entries: TwoFaEntry[];
      groups: TwoFaGroup[];
    };
    expect(afterLift.groups.find((g) => g.id === childG.id)).toBeUndefined();
    expect(afterLift.groups.find((g) => g.id === grandG.id)?.parentId).toBe(rootG.id);
    expect(afterLift.entries.find((e) => e.id === e1.id)?.groupId).toBe(rootG.id);

    // 6. 分组删除 mode=all：删 rootG，则 rootG、grandG 与 e1 全部软删除
    const allRes = await fetch(`${base}/api/2fa/groups/${rootG.id}?mode=all&version=${rootG.version}`, { method: 'DELETE' });
    expect(allRes.status).toBe(200);
    const afterAll = (await (await fetch(`${base}/api/2fa/data`)).json()) as {
      entries: TwoFaEntry[];
      groups: TwoFaGroup[];
    };
    expect(afterAll.groups).toHaveLength(0);
    expect(afterAll.entries).toHaveLength(0);

    // 7. 批量导入去重
    const importText = [
      'otpauth://totp/GitHub:alice?secret=JBSWY3DPEHPK3PXP&issuer=GitHub',
      'otpauth://totp/GitHub:alice?secret=JBSWY3DPEHPK3PXP&issuer=GitHub',
      'otpauth://totp/GitLab:alice?secret=GEZDGNBVGY3TQOJQ&issuer=GitLab',
    ].join('\n');
    const imp1 = await (await fetch(`${base}/api/2fa/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: importText }),
    })).json();
    expect(imp1).toEqual({ added: 2, skipped: 1, unsupported: 0, errors: [] });

    // 再次导入相同内容 -> 全部跳过
    const imp2 = await (await fetch(`${base}/api/2fa/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: importText }),
    })).json();
    expect(imp2).toEqual({ added: 0, skipped: 3, unsupported: 0, errors: [] });
  });

  it('agent/setup creates private repos, uploads key/README/decrypt.mjs, handles SHA conflict retry and auto key recovery', async () => {
    // 先创建一条本地记录
    await fetch(`${base}/api/2fa/entries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ issuer: 'GitHub', account: 'alice', secret: 'JBSWY3DPEHPK3PXP' }),
    });

    // 1. 首次 setup
    const setupRes = await fetch(`${base}/api/2fa/agent/setup`, {
      method: 'POST',
      headers: { 'x-cosyee-agent-token': srv.agentToken },
    });
    expect(setupRes.status).toBe(200);
    const setupText = await setupRes.text();
    expect(setupText).not.toContain(SECRET_GH_TOKEN);
    const setupBody = JSON.parse(setupText) as {
      created: { vault: boolean; key: boolean };
      sync: { configured: boolean; repo: string; keyRepo: string; ghLogin: string; lastSyncAt?: string };
      steps: string[];
    };
    expect(setupBody.created).toEqual({ vault: true, key: true });
    expect(setupBody.sync).toMatchObject({
      configured: true,
      repo: 'alice/cosyee-2fa-vault',
      keyRepo: 'alice/cosyee-2fa-key',
      ghLogin: 'alice',
    });
    expect(gh.getFile('alice/cosyee-2fa-key', 'key.txt')).toBeTruthy();
    const readmeText = gh.getFile('alice/cosyee-2fa-vault', 'README.md')?.content.toString('utf8') ?? '';
    // auto_init 生成的默认 README 应被我们的中文说明覆盖，且包含安全提示
    expect(readmeText).toContain('# Cosyee 2FA Vault');
    expect(readmeText).toContain('必须始终保持私有');
    expect(readmeText).toContain('恢复码');
    const decryptText = gh.getFile('alice/cosyee-2fa-vault', 'decrypt.mjs')?.content.toString('utf8') ?? '';
    expect(decryptText).toContain('export function decryptVault');
    const vaultFile = gh.getFile('alice/cosyee-2fa-vault', 'vault.json')!;
    expect(vaultFile).toBeTruthy();
    // 保管库仓库里只有密文，不含明文 secret
    expect(vaultFile.content.toString('utf8')).not.toContain('JBSWY3DPEHPK3PXP');

    // 1b. 若远端 decrypt.mjs 为旧版/占位内容，再次 setup 应带 sha 更新为最新完整脚本
    gh.setFile('alice/cosyee-2fa-vault', 'decrypt.mjs', '// old stub\n');
    const rerunSetup = await fetch(`${base}/api/2fa/agent/setup`, {
      method: 'POST',
      headers: { 'x-cosyee-agent-token': srv.agentToken },
    });
    expect(rerunSetup.status).toBe(200);
    const rerunBody = (await rerunSetup.json()) as { steps: string[] };
    expect(rerunBody.steps.some((s) => s.includes('已更新应急解密脚本'))).toBe(true);
    expect(gh.getFile('alice/cosyee-2fa-vault', 'decrypt.mjs')?.content.toString('utf8')).toContain('export function decryptVault');

    // 2. SHA 冲突重试：模拟另一台设备在 PUT 时抢先写入了一条远端记录
    const keyBuf = Buffer.from(gh.getFile('alice/cosyee-2fa-key', 'key.txt')!.content.toString('utf8').trim(), 'base64');
    const remoteSnap: TwoFaSnapshot = {
      schema: 2,
      entries: [
        {
          id: 'remote-e2',
          issuer: 'Cloudflare',
          account: 'bob',
          secret: 'GEZDGNBVGY3TQOJQ',
          algorithm: 'SHA1',
          digits: 6,
          period: 30,
          groupId: null,
          pinned: false,
          tags: [],
          sort: 0,
          createdAt: '2026-11-27T01:00:00.000Z',
          updatedAt: '2026-11-27T01:00:00.000Z',
          deletedAt: null,
          version: 1,
        },
      ],
      groups: [],
      tags: [],
    };
    const injectedVault = Buffer.from(JSON.stringify(encryptSnapshot(remoteSnap, keyBuf)), 'utf8');

    // 本地再加一条，触发需要推送，并让第一次 PUT 返回 409 同时注入远端新内容
    await fetch(`${base}/api/2fa/entries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ issuer: 'Linear', account: 'alice', secret: 'MFRGGZDFMZTWQ2LK' }),
    });
    gh.failNextPutWithConflict = { repo: 'alice/cosyee-2fa-vault', path: 'vault.json', injectRemote: injectedVault };

    const syncRes = await fetch(`${base}/api/2fa/sync`, { method: 'POST' });
    expect(syncRes.status).toBe(200);

    // 重试合并后，本地应该同时有 GitHub、Linear 和远端抢先写入的 Cloudflare
    const mergedData = (await (await fetch(`${base}/api/2fa/data`)).json()) as { entries: TwoFaEntry[] };
    const issuers = mergedData.entries.map((e) => e.issuer).sort();
    expect(issuers).toEqual(['Cloudflare', 'GitHub', 'Linear']);

    // 3. 本地密钥缺失时自动从 cosyee-2fa-key 恢复
    const localKeyFile = path.join(tmp, '2fa', 'key');
    expect(fs.existsSync(localKeyFile)).toBe(true);
    fs.rmSync(localKeyFile);
    expect(fs.existsSync(localKeyFile)).toBe(false);

    const recoverSync = await fetch(`${base}/api/2fa/sync`, { method: 'POST' });
    expect(recoverSync.status).toBe(200);
    expect(fs.existsSync(localKeyFile)).toBe(true);
  });

  it('rejects public repos during agent/setup', async () => {
    gh.addRepo('alice/cosyee-2fa-vault', false); // 公开仓库
    const res = await fetch(`${base}/api/2fa/agent/setup`, {
      method: 'POST',
      headers: { 'x-cosyee-agent-token': srv.agentToken },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/公开仓库/);
  });

  it('scopes agent token strictly to /api/2fa/agent/* and supports agent/code single, multiple, none & agent/list without secrets', async () => {
    const authSrv = await startServer({
      port: 0,
      webDist: null,
      stateFile: path.join(tmp, 'agent-auth', 'state.json'),
      authToken: 'desktop-main-token',
      twoFaFetch: gh.fetch,
      twoFaGetToken: async () => SECRET_GH_TOKEN,
    });
    try {
      const authBase = `http://127.0.0.1:${authSrv.port}`;
      const mainH = { 'x-cosyee-token': 'desktop-main-token', 'content-type': 'application/json' };
      const agentH = { 'x-cosyee-agent-token': authSrv.agentToken };

      // agent token 不能访问普通接口
      expect((await fetch(`${authBase}/api/2fa/data`, { headers: agentH })).status).toBe(403);
      expect((await fetch(`${authBase}/api/workspaces`, { headers: agentH })).status).toBe(403);
      // 错误的 agent token 不能访问 agent 接口
      expect((await fetch(`${authBase}/api/2fa/agent/list`, { headers: { 'x-cosyee-agent-token': 'wrong' } })).status).toBe(403);
      // 无令牌不能访问 agent 接口
      expect((await fetch(`${authBase}/api/2fa/agent/list`)).status).toBe(403);
      // 正确 agent token 与普通 authToken 均可访问 agent 接口
      expect((await fetch(`${authBase}/api/2fa/agent/list`, { headers: agentH })).status).toBe(200);
      expect((await fetch(`${authBase}/api/2fa/agent/list`, { headers: mainH })).status).toBe(200);

      // 插入 2 条 GitHub 记录与 1 条 Cloudflare 记录
      const g = ((await (await fetch(`${authBase}/api/2fa/groups`, {
        method: 'POST',
        headers: mainH,
        body: JSON.stringify({ name: '研发' }),
      })).json()) as { group: TwoFaGroup }).group;

      const e1 = ((await (await fetch(`${authBase}/api/2fa/entries`, {
        method: 'POST',
        headers: mainH,
        body: JSON.stringify({ issuer: 'GitHub', account: 'work@co.io', secret: 'JBSWY3DPEHPK3PXP', groupId: g.id }),
      })).json()) as { entry: TwoFaEntry }).entry;

      await fetch(`${authBase}/api/2fa/entries`, {
        method: 'POST',
        headers: mainH,
        body: JSON.stringify({ issuer: 'GitHub', account: 'personal@me.io', secret: 'GEZDGNBVGY3TQOJQ' }),
      });

      await fetch(`${authBase}/api/2fa/entries`, {
        method: 'POST',
        headers: mainH,
        body: JSON.stringify({ issuer: 'Cloudflare', account: 'admin', secret: 'MFRGGZDFMZTWQ2LK' }),
      });

      // agent/list 不含任何 secret
      const listRes = await fetch(`${authBase}/api/2fa/agent/list`, { headers: agentH });
      const listText = await listRes.text();
      expect(listText).not.toContain('JBSWY3DPEHPK3PXP');
      expect(listText).not.toContain('GEZDGNBVGY3TQOJQ');
      expect(JSON.parse(listText).entries).toHaveLength(3);

      // 多条匹配 -> 返回 matches，不含 code
      const multiRes = await fetch(`${authBase}/api/2fa/agent/code?q=github`, { headers: agentH });
      expect(multiRes.status).toBe(200);
      const multiBody = (await multiRes.json()) as { matches?: Array<{ id: string }>; code?: string };
      expect(multiBody.matches).toHaveLength(2);
      expect(multiBody.code).toBeUndefined();

      // 单条匹配 -> 返回 code + path，并增加本地 usage
      const singleRes = await fetch(`${authBase}/api/2fa/agent/code?q=work`, { headers: agentH });
      expect(singleRes.status).toBe(200);
      const singleBody = (await singleRes.json()) as { issuer: string; path: string; code: string; remaining: number; period: number };
      expect(singleBody.issuer).toBe('GitHub');
      expect(singleBody.path).toBe('研发');
      expect(singleBody.code).toMatch(/^\d{6}$/);
      expect(singleBody.period).toBe(30);

      // 按 id 精确取码
      const byIdRes = await fetch(`${authBase}/api/2fa/agent/code?id=${e1.id}`, { headers: agentH });
      expect(byIdRes.status).toBe(200);

      // 检查 usage 已累计 2 次
      const dataAfter = (await (await fetch(`${authBase}/api/2fa/data`, { headers: mainH })).json()) as {
        usage: Record<string, { count: number }>;
      };
      expect(dataAfter.usage[e1.id]?.count).toBe(2);

      // 无匹配 -> 404
      const noneRes = await fetch(`${authBase}/api/2fa/agent/code?q=nonexistent`, { headers: agentH });
      expect(noneRes.status).toBe(404);

      // 监听成功后应写入 <cosyeeHome()>/agent-api.json
      const agentApiFile = path.join(tmp, 'home', 'agent-api.json');
      expect(JSON.parse(fs.readFileSync(agentApiFile, 'utf8'))).toEqual({
        url: authBase,
        token: authSrv.agentToken,
        pid: process.pid,
      });
    } finally {
      await authSrv.stop();
    }
    // 服务退出时不删除 agent-api.json
    expect(fs.existsSync(path.join(tmp, 'home', 'agent-api.json'))).toBe(true);
  });
});

// ───────────── 4. 插件生成与独立解密脚本 v2 往返 ─────────────

describe('TwoFa plugin generation & standalone decrypt script (v2)', () => {
  it('generates cosyee-2fa wrapper, CLI, and SKILL.md', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-2fa-plugin-'));
    try {
      ensureTwoFaPlugin({ pluginDir: dir, platform: 'win32', nodePath: 'C:\\Program Files\\Cosyee\\Cosyee.exe', isElectron: true });
      const wrapper = fs.readFileSync(path.join(dir, 'bin', 'cosyee-2fa'), 'utf8');
      expect(wrapper).toContain('ELECTRON_RUN_AS_NODE=1');
      expect(wrapper).toContain('C:/Program Files/Cosyee/Cosyee.exe');
      expect(fs.existsSync(path.join(dir, 'bin', 'cosyee-2fa.mjs'))).toBe(true);
      const skill = fs.readFileSync(path.join(dir, 'skills', '2fa', 'SKILL.md'), 'utf8');
      expect(skill).toContain('name: 2fa');
      expect(skill).toContain(`node "${dir.replace(/\\/g, '/')}/bin/cosyee-2fa.mjs"`);
      expect(skill).toContain('cosyee:browser');
      expect(skill).toContain('fill <ref> <code>');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cosyee-2fa.mjs falls back to ~/.cosyee/agent-api.json when env is missing and prefers env', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-2fa-cli-'));
    const received: Array<{ url: string; token: string | undefined }> = [];
    const server = http.createServer((req, res) => {
      received.push({
        url: req.url ?? '',
        token: typeof req.headers['x-cosyee-agent-token'] === 'string' ? req.headers['x-cosyee-agent-token'] : undefined,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ entries: [] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    const runCli = (cliPath: string, args: string[], env: NodeJS.ProcessEnv) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [cliPath, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (d: string) => { stdout += d; });
        child.stderr.on('data', (d: string) => { stderr += d; });
        child.on('error', reject);
        child.on('close', (status) => resolve({ status, stdout, stderr }));
      });

    try {
      ensureTwoFaPlugin({ pluginDir: dir, platform: process.platform });
      const cli = path.join(dir, 'bin', 'cosyee-2fa.mjs');

      const emptyHome = path.join(dir, 'empty-home');
      fs.mkdirSync(emptyHome, { recursive: true });
      const cleanEnv: NodeJS.ProcessEnv = { ...process.env, HOME: emptyHome, USERPROFILE: emptyHome };
      delete cleanEnv.COSYEE_API_URL;
      delete cleanEnv.COSYEE_AGENT_TOKEN;

      const rMissing = await runCli(cli, ['list'], cleanEnv);
      expect(rMissing.status).toBe(2);
      expect(rMissing.stderr).toContain('未找到本机服务（agent-api.json）');

      const fileHome = path.join(dir, 'file-home');
      fs.mkdirSync(path.join(fileHome, '.cosyee'), { recursive: true });
      fs.writeFileSync(
        path.join(fileHome, '.cosyee', 'agent-api.json'),
        JSON.stringify({ url: `http://127.0.0.1:${port}`, token: 'twofa-file-tok', pid: process.pid }),
      );
      const fileEnv: NodeJS.ProcessEnv = { ...cleanEnv, HOME: fileHome, USERPROFILE: fileHome };

      const rFile = await runCli(cli, ['list', '--json'], fileEnv);
      expect(rFile.status, rFile.stderr).toBe(0);
      expect(JSON.parse(rFile.stdout)).toEqual({ entries: [] });
      expect(received[0]).toEqual({ url: '/api/2fa/agent/list', token: 'twofa-file-tok' });

      const rEnv = await runCli(cli, ['list', '--json'], {
        ...fileEnv,
        COSYEE_API_URL: `http://127.0.0.1:${port}/`,
        COSYEE_AGENT_TOKEN: 'twofa-env-tok',
      });
      expect(rEnv.status, rEnv.stderr).toBe(0);
      expect(received[1]).toEqual({ url: '/api/2fa/agent/list', token: 'twofa-env-tok' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });


  it('decrypts v2 vault with base64 key or key file, resolves group path, and computes RFC 6238 TOTP', () => {
    const key = generateKey();
    const keyB64 = encodeKey(key);
    const snap: TwoFaSnapshot = {
      schema: 2,
      groups: [
        { id: 'g1', parentId: null, name: '公司', sort: 0, updatedAt: '2026-11-27T00:00:00.000Z', deletedAt: null, version: 1 },
        { id: 'g2', parentId: 'g1', name: '生产', sort: 0, updatedAt: '2026-11-27T00:00:00.000Z', deletedAt: null, version: 1 },
      ],
      tags: [],
      entries: [
        {
          id: 'e1',
          issuer: 'GitHub Inc',
          account: 'alice@example.com',
          secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
          algorithm: 'SHA1',
          digits: 8,
          period: 30,
          groupId: 'g2',
          pinned: false,
          tags: [],
          sort: 0,
          createdAt: '2026-11-27T00:00:00.000Z',
          updatedAt: '2026-11-27T00:00:00.000Z',
          deletedAt: null,
          version: 1,
        },
      ],
    };

    const env: VaultEnvelopeV2 = encryptSnapshot(snap, key);
    const decrypted = decryptVault(env, keyB64);
    expect(decrypted.entries).toHaveLength(1);
    expect(resolveGroupPath(decrypted.entries[0].groupId, decrypted.groups)).toBe('公司 / 生产');

    const totp = decryptGenerateTotp(decrypted.entries[0], 59 * 1000);
    expect(totp.code).toBe('94287082');
    expect(totp.remaining).toBe(1);

    const uri = formatOtpAuthUri(decrypted.entries[0]);
    expect(uri).toBe(
      'otpauth://totp/GitHub%20Inc:alice%40example.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=GitHub%20Inc&algorithm=SHA1&digits=8&period=30',
    );

    // 通过密钥文件也能解密
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-2fa-key-'));
    try {
      const keyFile = path.join(tmpDir, 'key.txt');
      fs.writeFileSync(keyFile, keyB64 + '\n', 'utf8');
      expect(decryptVault(env, keyFile).entries[0].id).toBe('e1');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ───────────── 4. 手动排序、迁移导入、导入预览 ─────────────

/** 手工构造 Google Authenticator 迁移载荷（protobuf MigrationPayload） */
function pbVarint(n: number): Buffer {
  const out: number[] = [];
  let v = n;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return Buffer.from(out);
}
function pbField(field: number, wire: number, payload: Buffer): Buffer {
  return Buffer.concat([pbVarint((field << 3) | wire), payload]);
}
function pbBytes(field: number, data: Buffer | string): Buffer {
  const b = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  return pbField(field, 2, Buffer.concat([pbVarint(b.length), b]));
}
function pbInt(field: number, n: number): Buffer {
  return pbField(field, 0, pbVarint(n));
}
function otpParams(o: { secret: Buffer; name: string; issuer?: string; algorithm?: number; digits?: number; type?: number }): Buffer {
  return Buffer.concat([
    pbBytes(1, o.secret),
    pbBytes(2, o.name),
    ...(o.issuer ? [pbBytes(3, o.issuer)] : []),
    ...(o.algorithm !== undefined ? [pbInt(4, o.algorithm)] : []),
    ...(o.digits !== undefined ? [pbInt(5, o.digits)] : []),
    ...(o.type !== undefined ? [pbInt(6, o.type)] : []),
    pbInt(7, 0), // counter（应被跳过）
    pbField(15, 5, Buffer.alloc(4)), // 未知 32 位字段
  ]);
}
function migrationUri(params: Buffer[], encode: (b64: string) => string = (b) => encodeURIComponent(b)): string {
  const payload = Buffer.concat([
    ...params.map((p) => pbBytes(1, p)),
    pbInt(2, 1), // version
    pbInt(3, 1), // batch_size
    pbInt(4, 0), // batch_index
    pbInt(5, 12345), // batch_id
  ]);
  return `otpauth-migration://offline?data=${encode(payload.toString('base64'))}`;
}

const RFC_SECRET_BYTES = Buffer.from('12345678901234567890');
const RFC_SECRET_B32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

describe('Google Authenticator migration import parsing', () => {
  it('decodes SHA256/8 digits, issuer:account names, skips HOTP/MD5, and handles base64 variants', () => {
    const uri = migrationUri([
      otpParams({ secret: RFC_SECRET_BYTES, name: 'GitHub:alice@example.com', issuer: 'GitHub', algorithm: 2, digits: 2, type: 2 }),
      otpParams({ secret: RFC_SECRET_BYTES, name: 'bob', algorithm: 1, digits: 1, type: 0 }),
      otpParams({ secret: RFC_SECRET_BYTES, name: 'hotp-acc', issuer: 'HotpCo', type: 1 }),
      otpParams({ secret: RFC_SECRET_BYTES, name: 'md5-acc', issuer: 'Md5Co', algorithm: 4, type: 2 }),
      otpParams({ secret: RFC_SECRET_BYTES, name: 'Label Issuer:carol', algorithm: 3, digits: 0 }),
    ]);
    const r = parseImportText(uri);
    expect(r.errors).toEqual([]);
    expect(r.unsupported).toBe(2);
    expect(r.entries).toEqual([
      { issuer: 'GitHub', account: 'alice@example.com', secret: RFC_SECRET_B32, algorithm: 'SHA256', digits: 8, period: 30 },
      { issuer: 'bob', account: 'bob', secret: RFC_SECRET_B32, algorithm: 'SHA1', digits: 6, period: 30 },
      { issuer: 'Label Issuer', account: 'carol', secret: RFC_SECRET_B32, algorithm: 'SHA512', digits: 6, period: 30 },
    ]);

    // '+' 被当成空格、无填充、base64url、URL 编码几种变体都要解出同样内容
    const single = [otpParams({ secret: Buffer.from([0xfb, 0xff, 0xfe, 0x01, 0x02]), name: 'X:y', issuer: 'X' })];
    const std = migrationUri(single, (b) => b);
    expect(/data=(.*)$/.exec(std)![1]).toMatch(/[+/]/); // 保证用例确实覆盖到 + 和 /
    const variants = [
      std,
      migrationUri(single, (b) => b.replace(/=+$/, '')),
      migrationUri(single, (b) => b.replace(/\+/g, ' ')),
      migrationUri(single, (b) => b.replace(/\+/g, '-').replace(/\//g, '_')),
      migrationUri(single, (b) => encodeURIComponent(b)),
    ];
    const expected = parseImportText(variants[0]!).entries;
    expect(expected).toHaveLength(1);
    for (const v of variants) expect(parseImportText(v).entries).toEqual(expected);
  });

  it('mixes migration lines with otpauth lines and multi-QR exports, and reports malformed data', () => {
    const a = migrationUri([otpParams({ secret: RFC_SECRET_BYTES, name: 'A:one', issuer: 'A' })]);
    const b = migrationUri([otpParams({ secret: RFC_SECRET_BYTES, name: 'B:two', issuer: 'B' })]);
    const text = [a, `otpauth://totp/C:three?secret=${RFC_SECRET_B32}&issuer=C`, b, 'otpauth-migration://offline?data=!!!', 'otpauth-migration://offline'].join('\n');
    const r = parseImportText(text);
    expect(r.entries.map((e) => e.issuer)).toEqual(['A', 'C', 'B']);
    expect(r.errors).toHaveLength(2);
    // 截断的载荷：不崩溃，给出错误
    const truncated = `otpauth-migration://offline?data=${encodeURIComponent(Buffer.from([0x0a, 0x7f, 0x01]).toString('base64'))}`;
    expect(parseImportText(truncated).errors).toHaveLength(1);
  });
});

describe('TwoFaDb entry sort, migration and merge', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-2fa-sort-'));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('migrates a legacy vault by createdAt order (tie-break id) and is idempotent', () => {
    const file = path.join(tmp, 'vault.db');
    const legacy = new DatabaseSync(file);
    legacy.exec(`CREATE TABLE entries (
      id TEXT PRIMARY KEY, issuer TEXT NOT NULL, account TEXT NOT NULL DEFAULT '', secret TEXT NOT NULL,
      algorithm TEXT NOT NULL DEFAULT 'SHA1', digits INTEGER NOT NULL DEFAULT 6, period INTEGER NOT NULL DEFAULT 30,
      group_id TEXT, pinned INTEGER NOT NULL DEFAULT 0, tags TEXT NOT NULL DEFAULT '[]', note TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT, version INTEGER NOT NULL DEFAULT 1)`);
    const ins = legacy.prepare("INSERT INTO entries (id, issuer, secret, created_at, updated_at) VALUES (?, ?, 'JBSWY3DPEHPK3PXP', ?, ?)");
    ins.run('c', 'Third', '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z');
    ins.run('b', 'Tie-b', '2026-02-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z');
    ins.run('a', 'Tie-a', '2026-02-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z');
    ins.run('z', 'First', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    legacy.close();

    let db = new TwoFaDb(file);
    expect(db.listEntries().map((e) => [e.issuer, e.sort])).toEqual([['First', 0], ['Tie-a', 1024], ['Tie-b', 2048], ['Third', 3072]]);
    // 迁移后手动改顺序，再次打开不能被重算覆盖
    const first = db.listEntries()[0]!;
    db.updateEntry(first.id, { version: first.version, sort: 99999 });
    db.close();
    db = new TwoFaDb(file);
    expect(db.listEntries().map((e) => e.issuer)).toEqual(['Tie-a', 'Tie-b', 'Third', 'First']);
    expect(db.getEntry(first.id)?.sort).toBe(99999);
    db.close();
  });

  it('appends on create/import and validates PATCH sort with version locking', () => {
    const db = new TwoFaDb(path.join(tmp, 'vault.db'));
    const e1 = db.createEntry({ issuer: 'A', secret: 'JBSWY3DPEHPK3PXP' });
    const e2 = db.createEntry({ issuer: 'B', secret: 'JBSWY3DPEHPK3PXP' });
    expect([e1.sort, e2.sort]).toEqual([0, 1024]);

    const imp = db.importEntries(
      parseImportText(`otpauth://totp/X:1?secret=${RFC_SECRET_B32}&issuer=X\notpauth://totp/Y:2?secret=${RFC_SECRET_B32}&issuer=Y`).entries,
    );
    expect(imp.added).toBe(2);
    expect(db.listEntries().map((e) => [e.issuer, e.sort])).toEqual([['A', 0], ['B', 1024], ['X', 2048], ['Y', 3072]]);

    // 删除最后一条后新增不会复用它的 sort（tombstone 同样参与取最大值）
    const y = db.listEntries()[3]!;
    db.deleteEntry(y.id, y.version);
    expect(db.createEntry({ issuer: 'Z', secret: 'JBSWY3DPEHPK3PXP' }).sort).toBe(4096);

    const moved = db.updateEntry(e2.id, { version: e2.version, sort: 512.5 });
    expect(moved.sort).toBe(512.5);
    expect(moved.version).toBe(e2.version + 1);
    for (const bad of ['1', null, Number.NaN, Infinity, {}]) {
      expect(() => db.updateEntry(e1.id, { version: e1.version, sort: bad })).toThrow(/sort/);
    }
    expect(() => db.updateEntry(e2.id, { version: e2.version, sort: 1 })).toThrow('conflict');
    db.close();
  });

  it('carries sort through merges, defaulting missing sort from createdAt order', () => {
    const base = (id: string, createdAt: string, extra: Record<string, unknown> = {}) => ({
      id, issuer: id, account: '', secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1' as const, digits: 6 as const, period: 30,
      groupId: null, pinned: false, tags: [], createdAt, updatedAt: createdAt, deletedAt: null, version: 1, ...extra,
    });
    const local = { schema: 2, entries: [base('a', '2026-01-01T00:00:00.000Z', { sort: 5 })], groups: [], tags: [] } as unknown as TwoFaSnapshot;
    // 旧版远端快照：没有 sort 字段
    const remote = {
      schema: 2,
      entries: [base('a', '2026-01-01T00:00:00.000Z'), base('c', '2026-03-01T00:00:00.000Z'), base('b', '2026-02-01T00:00:00.000Z')],
      groups: [],
      tags: [],
    } as unknown as TwoFaSnapshot;
    const { merged } = mergeSnapshots(local, remote);
    const sortOf = Object.fromEntries(merged.entries.map((e) => [e.id, e.sort]));
    // a 平局取远端（远端补出的默认值 0），b/c 按 createdAt 名次补齐
    expect(sortOf).toEqual({ a: 0, b: 1024, c: 2048 });

    // 带 sort 的较新版本胜出时，sort 随条目一起走
    const newer = base('a', '2026-01-01T00:00:00.000Z', { sort: 77, version: 2, updatedAt: '2026-05-01T00:00:00.000Z' });
    const m2 = mergeSnapshots({ ...local, entries: [newer] } as unknown as TwoFaSnapshot, remote).merged;
    expect(m2.entries.find((e) => e.id === 'a')?.sort).toBe(77);
  });

  it('round-trips sort through exportSnapshot/applySnapshot', () => {
    const a = new TwoFaDb(path.join(tmp, 'a.db'));
    const e = a.createEntry({ issuer: 'A', secret: 'JBSWY3DPEHPK3PXP' });
    a.updateEntry(e.id, { version: 1, sort: 42.25 });
    const snap = a.exportSnapshot();
    expect(snap.entries[0]!.sort).toBe(42.25);
    const b = new TwoFaDb(path.join(tmp, 'b.db'));
    b.applySnapshot(snap);
    expect(b.getEntry(e.id)?.sort).toBe(42.25);
    a.close();
    b.close();
  });
});

describe('TwoFa HTTP: sort PATCH, import preview and exclude', () => {
  let tmp: string;
  let prevHome: string | undefined;
  let srv: RunningServer;
  let base: string;
  const J = { 'content-type': 'application/json' };

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-2fa-http-'));
    prevHome = process.env.COSYEE_HOME;
    process.env.COSYEE_HOME = path.join(tmp, 'home');
    srv = await startServer({
      port: 0,
      webDist: null,
      stateFile: path.join(tmp, 'state.json'),
      twoFaFetch: async () => jsonResponse({ message: 'offline' }, 500),
      twoFaGetToken: async () => 'tok',
    });
    base = `http://127.0.0.1:${srv.port}`;
  });
  afterEach(async () => {
    await srv.stop();
    if (prevHome === undefined) delete process.env.COSYEE_HOME;
    else process.env.COSYEE_HOME = prevHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const post = (p: string, body: unknown) => fetch(`${base}${p}`, { method: 'POST', headers: J, body: JSON.stringify(body) });

  it('PATCH accepts sort (with groupId) and rejects non-finite sort with 400', async () => {
    const g = ((await (await post('/api/2fa/groups', { name: 'G' })).json()) as { group: TwoFaGroup }).group;
    const e = ((await (await post('/api/2fa/entries', { issuer: 'A', secret: 'JBSWY3DPEHPK3PXP' })).json()) as { entry: TwoFaEntry }).entry;
    expect(e.sort).toBe(0);

    const ok = await fetch(`${base}/api/2fa/entries/${e.id}`, { method: 'PATCH', headers: J, body: JSON.stringify({ version: 1, groupId: g.id, sort: -512.5 }) });
    expect(ok.status).toBe(200);
    const upd = ((await ok.json()) as { entry: TwoFaEntry }).entry;
    expect(upd.groupId).toBe(g.id);
    expect(upd.sort).toBe(-512.5);

    for (const bad of ['3', null, 'abc']) {
      const r = await fetch(`${base}/api/2fa/entries/${e.id}`, { method: 'PATCH', headers: J, body: JSON.stringify({ version: 2, sort: bad }) });
      expect(r.status).toBe(400);
    }
    const data = (await (await fetch(`${base}/api/2fa/data`)).json()) as { entries: TwoFaEntry[] };
    expect(data.entries[0]!.sort).toBe(-512.5);
  });

  it('previews duplicates with the same rule as import, never leaks secrets, and honors exclude', async () => {
    await post('/api/2fa/entries', { issuer: 'GitHub', account: 'alice', secret: RFC_SECRET_B32 });
    const mig = migrationUri([
      otpParams({ secret: RFC_SECRET_BYTES, name: 'GitHub:alice', issuer: 'GitHub', algorithm: 2, digits: 2 }),
      otpParams({ secret: RFC_SECRET_BYTES, name: 'Other:bob', issuer: 'Other' }),
      otpParams({ secret: RFC_SECRET_BYTES, name: 'hotp', issuer: 'H', type: 1 }),
    ]);
    const text = [mig, `otpauth://totp/Third:carol?secret=${RFC_SECRET_B32}&issuer=Third`, 'garbage'].join('\n');

    const pr = await post('/api/2fa/import/preview', { text });
    expect(pr.status).toBe(200);
    const raw = await pr.text();
    expect(raw).not.toContain(RFC_SECRET_B32);
    const preview = JSON.parse(raw) as { items: Array<Record<string, unknown>>; unsupported: number; errors: string[] };
    expect(preview.unsupported).toBe(1);
    expect(preview.errors).toHaveLength(1);
    expect(preview.items.map((i) => [i.index, i.issuer, i.account, i.algorithm, i.digits, i.period, i.duplicate])).toEqual([
      [0, 'GitHub', 'alice', 'SHA256', 8, 30, true],
      [1, 'Other', 'bob', 'SHA1', 6, 30, false],
      [2, 'Third', 'carol', 'SHA1', 6, 30, false],
    ]);
    expect(typeof preview.items[0]!.duplicateOf).toBe('string');
    expect(preview.items[1]).not.toHaveProperty('duplicateOf');

    // 预览不写库
    expect(((await (await fetch(`${base}/api/2fa/data`)).json()) as { entries: unknown[] }).entries).toHaveLength(1);

    // exclude 校验
    for (const bad of ['1', [-1], [1.5], ['0'], {}]) {
      expect((await post('/api/2fa/import', { text, exclude: bad })).status).toBe(400);
    }

    // 排除 index 1：重复项 0 被跳过（与预览一致），1 被排除，2 导入
    const imp = (await (await post('/api/2fa/import', { text, exclude: [1] })).json()) as { added: number; skipped: number; unsupported: number };
    expect(imp).toMatchObject({ added: 1, skipped: 1, unsupported: 1 });
    const data = (await (await fetch(`${base}/api/2fa/data`)).json()) as { entries: TwoFaEntry[] };
    expect(data.entries.map((e) => [e.issuer, e.sort])).toEqual([['GitHub', 0], ['Third', 1024]]);

    // 再次预览：Third 现在也是重复
    const again = (await (await post('/api/2fa/import/preview', { text })).json()) as { items: Array<{ issuer: string; duplicate: boolean }> };
    expect(again.items.map((i) => [i.issuer, i.duplicate])).toEqual([['GitHub', true], ['Other', false], ['Third', true]]);
  });
});

// ───────────── 5. TwoFaStore 参数化契约测试（SQLite vs Vault） ─────────────

describe.each(['sqlite', 'vault'] as const)('TwoFaStore 契约测试 (%s)', (backend) => {
  let tmp: string;
  let store: TwoFaStore;
  let cleanup: () => void;

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), `cosyee-2fa-store-${backend}-`));
    if (backend === 'sqlite') {
      const db = new TwoFaDb(path.join(tmp, '2fa.db'));
      store = db;
      cleanup = () => db.close();
    } else {
      const gh = new FakeVaultGitHub();
      const vault = new VaultService({
        dir: () => path.join(tmp, 'vault'),
        deviceId: 'devA',
        keystore: new MemoryVaultKeystore(),
        fetch: gh.fetch,
        getToken: async () => 'gho_test_2fa_store',
        intervalMs: 0,
        debounceMs: 10,
        snapshotIntervalMs: 0,
      });
      await vault.start();
      await vault.setupBegin();
      await vault.setupConfirm(true);
      store = new VaultTwoFaStore(vault);
      cleanup = () => vault.dispose();
    }
  });

  afterEach(() => {
    cleanup?.();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('条目/分组/标签 CRUD、乐观锁 409、防环、deleteGroup(lift/all)、标签重名 409 与级联、sort 步长 1024、bumpUsage、import 去重', () => {
    expect(store.hasAnyData()).toBe(false);

    // 1. 分组树与防环
    const rootG = store.createGroup({ name: '工作' });
    const childG = store.createGroup({ name: '云服务', parentId: rootG.id });
    const grandG = store.createGroup({ name: 'AWS', parentId: childG.id });
    expect(store.hasAnyData()).toBe(true);

    // 不能移到自己或后代下
    expect(() => store.updateGroup(rootG.id, { version: rootG.version, parentId: rootG.id })).toThrow(HttpError);
    expect(() => store.updateGroup(rootG.id, { version: rootG.version, parentId: grandG.id })).toThrow(HttpError);

    // 分组乐观锁冲突
    const renamedRoot = store.updateGroup(rootG.id, { version: rootG.version, name: '工作区' });
    expect(renamedRoot.version).toBe(2);
    expect(() => store.updateGroup(rootG.id, { version: 1, name: '旧版本' })).toThrow(TwoFaConflictError);

    // 2. 标签重名校验（大小写不敏感 409）
    const tagProd = store.createTag({ name: 'Prod', color: 'red' });
    expect(() => store.createTag({ name: 'prod', color: 'blue' })).toThrow(HttpError);
    try {
      store.createTag({ name: 'prod', color: 'blue' });
    } catch (e) {
      expect((e as HttpError).status).toBe(409);
    }
    const tagOps = store.createTag({ name: 'Ops', color: 'blue' });
    expect(() => store.updateTag(tagOps.id, { version: tagOps.version, name: 'PROD' })).toThrow(HttpError);

    // 3. 条目 CRUD、sort 步长 1024 与乐观锁
    const e1 = store.createEntry({
      issuer: 'GitHub',
      account: 'alice',
      secret: 'jbsw y3dp ehpk 3pxp===',
      groupId: childG.id,
      tags: [tagProd.id, tagOps.id],
    });
    expect(e1.secret).toBe('JBSWY3DPEHPK3PXP');
    expect(e1.sort).toBe(0);
    expect(e1.version).toBe(1);

    const e2 = store.createEntry({
      issuer: 'AWS',
      account: 'root',
      secret: 'MFRGGZDFMZTWQ2LK',
      groupId: grandG.id,
      tags: [tagProd.id],
    });
    expect(e2.sort).toBe(1024);

    const e1v2 = store.updateEntry(e1.id, { version: 1, pinned: true });
    expect(e1v2.version).toBe(2);
    expect(e1v2.pinned).toBe(true);
    expect(() => store.updateEntry(e1.id, { version: 1, note: 'stale' })).toThrow(TwoFaConflictError);

    // 4. bumpUsage
    store.bumpUsage(e1.id);
    store.bumpUsage(e1.id);
    const usage = store.getUsageMap();
    expect(usage[e1.id]?.count).toBe(2);
    expect(usage[e1.id]?.lastUsedAt).toBeTruthy();

    // 5. 删除标签级联从条目移除
    store.deleteTag(tagProd.id, tagProd.version);
    expect(store.listTags().map((t) => t.id)).toEqual([tagOps.id]);
    expect(store.getEntry(e1.id)?.tags).toEqual([tagOps.id]);
    expect(store.getEntry(e2.id)?.tags).toEqual([]);

    // 6. deleteGroup mode='lift'：子分组和条目上移到父分组
    store.deleteGroup(childG.id, 'lift', childG.version);
    expect(store.listGroups().find((g) => g.id === grandG.id)?.parentId).toBe(rootG.id);
    expect(store.getEntry(e1.id)?.groupId).toBe(rootG.id);

    // 7. deleteGroup mode='all'：递归删子树及条目
    const latestGrandG = store.listGroups().find((g) => g.id === grandG.id)!;
    store.deleteGroup(grandG.id, 'all', latestGrandG.version);
    expect(store.listGroups().some((g) => g.id === grandG.id)).toBe(false);
    expect(store.getEntry(e2.id)).toBeNull();

    // 删除条目后新建条目，sort 仍从含墓碑在内的 MAX + 1024 递增
    const e3 = store.createEntry({ issuer: 'Cloudflare', account: 'ops', secret: 'JBSWY3DPEHPK3PXQ' });
    expect(e3.sort).toBe(2048);

    // 8. previewImport & importEntries 去重
    const candidates = [
      { issuer: 'GitHub', account: 'alice', secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1' as const, digits: 6 as const, period: 30 }, // 与 e1 重复
      { issuer: 'Stripe', account: 'billing', secret: 'JBSWY3DPEHPK3PXR', algorithm: 'SHA1' as const, digits: 6 as const, period: 30 },
    ];
    const preview = store.previewImport(candidates);
    expect(preview[0]?.duplicate).toBe(true);
    expect(preview[0]?.duplicateOf).toBe(e1.id);
    expect(preview[1]?.duplicate).toBe(false);

    const imp = store.importEntries(candidates);
    expect(imp).toEqual({ added: 1, skipped: 1 });
    expect(store.listEntries().find((x) => x.issuer === 'Stripe')?.sort).toBe(3072);

    // 9. exportSnapshot 包含墓碑
    const snap = store.exportSnapshot();
    expect(snap.schema).toBe(2);
    expect(snap.entries.some((x) => x.id === e2.id && x.deletedAt !== null)).toBe(true);
  });
});

// ───────────── 6. TwoFaService vault 模式与迁移 ─────────────

describe('TwoFaService vault 迁移与模式切换', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-2fa-vault-svc-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('启用 vault 时备份 2fa.db.pre-vault、只读拉取旧仓库、迁移写入 vault、幂等且映射状态与通知', async () => {
    const legacyGh = new FakeGitHub();
    const vaultGh = new FakeVaultGitHub();
    const twoFaDir = path.join(tmp, 'twofa');

    // 先在旧 TwoFaDb 写入本地条目、分组、标签和用量
    const legacyDb = new TwoFaDb(path.join(twoFaDir, '2fa.db'));
    const g1 = legacyDb.createGroup({ name: '工作' });
    const t1 = legacyDb.createTag({ name: 'Prod', color: 'red' });
    const localE = legacyDb.createEntry({
      issuer: 'GitHub',
      account: 'alice',
      secret: 'JBSWY3DPEHPK3PXP',
      groupId: g1.id,
      tags: [t1.id],
    });
    legacyDb.bumpUsage(localE.id);
    legacyDb.bumpUsage(localE.id);

    // 准备旧仓库远端快照（含一条远端独有条目）并配置旧 sync 状态，验证迁移时会先只读拉取且不写回旧仓库
    const legacyKey = generateKey();
    const legacyKeyPath = path.join(twoFaDir, 'key');
    fs.writeFileSync(legacyKeyPath, encodeKey(legacyKey), 'utf8');
    legacyGh.addRepo('alice/cosyee-2fa-vault', true);
    const remoteSnap: TwoFaSnapshot = {
      schema: 2,
      entries: [
        {
          id: 'remote-only-entry',
          issuer: 'Cloudflare',
          account: 'ops',
          secret: 'MFRGGZDFMZTWQ2LK',
          algorithm: 'SHA1',
          digits: 6,
          period: 30,
          groupId: null,
          tags: [],
          note: 'from legacy remote',
          pinned: false,
          sort: 1024,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
          deletedAt: null,
          version: 1,
        },
      ],
      groups: [],
      tags: [],
    };
    const remoteEnv = encryptSnapshot(remoteSnap, legacyKey);
    legacyGh.setFile('alice/cosyee-2fa-vault', 'vault.json', JSON.stringify(remoteEnv));
    legacyDb.updateSyncState({ repo: 'alice/cosyee-2fa-vault', keyRepo: 'alice/cosyee-2fa-key' });
    legacyDb.close();

    // 拦截对旧仓库的 PUT 写入，确认迁移期间不会写旧仓库
    let legacyPutCalls = 0;
    const guardedLegacyFetch: typeof fetch = async (input, init) => {
      if ((init?.method ?? 'GET').toUpperCase() === 'PUT') legacyPutCalls++;
      return legacyGh.fetch(input, init);
    };

    const keystoreA = new MemoryVaultKeystore();
    const vault = new VaultService({
      dir: () => path.join(tmp, 'vault'),
      deviceId: 'devA',
      keystore: keystoreA,
      fetch: vaultGh.fetch,
      getToken: async () => 'gho_test_vault',
      intervalMs: 0,
      debounceMs: 10,
      snapshotIntervalMs: 0,
    });
    await vault.start();

    let changeCount = 0;
    const svc = new TwoFaService({
      dir: () => twoFaDir,
      vault,
      fetch: guardedLegacyFetch,
      getToken: async () => 'gho_test_legacy',
      onChange: () => { changeCount++; },
    });

    try {
      // 启用 vault 触发迁移
      await vault.setupBegin();
      await vault.setupConfirm(true);
      for (let i = 0; i < 50 && !vault.getMeta('migrated_2fa'); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }

      // 备份文件存在，原文件未删，旧仓库未被写入
      expect(fs.existsSync(path.join(twoFaDir, '2fa.db.pre-vault'))).toBe(true);
      expect(fs.existsSync(path.join(twoFaDir, '2fa.db'))).toBe(true);
      expect(legacyPutCalls).toBe(0);
      expect(vault.getMeta('migrated_2fa')).toBeTruthy();

      // 本地条目和旧远端条目都已迁入 vault，且 usage 转为 uses 计数器
      const data = svc.getData();
      expect(data.entries.map((e) => e.issuer).sort()).toEqual(['Cloudflare', 'GitHub']);
      expect(data.groups).toHaveLength(1);
      expect(data.tags).toHaveLength(1);
      expect(data.usage[localE.id]?.count).toBe(2);

      // TwoFaSync 映射到 vault 状态
      const syncStatus = svc.getSyncStatus();
      expect(syncStatus.configured).toBe(true);
      expect(syncStatus.repo).toBe('alice/cosyee-vault');
      expect(syncStatus.keyRepo).toBeUndefined();

      // agentSetup 在 enabled 时走 vault.syncNow()
      const setupRes = await svc.agentSetup();
      expect(setupRes.sync.repo).toBe('alice/cosyee-vault');
      expect(setupRes.sync.configured).toBe(true);

      // 远端变更触发 TwoFaService onChange 通知
      const prevChanges = changeCount;
      const keyBuf = (await keystoreA.load())!;
      const keystoreB = new MemoryVaultKeystore();
      await keystoreB.save(keyBuf);
      const vaultB = new VaultService({
        dir: () => path.join(tmp, 'vault-b'),
        deviceId: 'devB',
        keystore: keystoreB,
        fetch: vaultGh.fetch,
        getToken: async () => 'gho_test_vault',
        intervalMs: 0,
        debounceMs: 10,
        snapshotIntervalMs: 0,
      });
      await vaultB.start();
      await vaultB.syncNow();
      vaultB.putItem(
        'from-b',
        {
          f: { title: 'Linear', note: '' },
          t: { login: 1, otp: 1 },
          p: {
            'login.username': 'alice',
            'otp.algorithm': 'SHA1',
            'otp.digits': 6,
            'otp.period': 30,
          },
          u: { pinned: false, sort: 2048 },
        },
        { secrets: { 'otp.seed': 'JBSWY3DPEHPK3PXS' } },
      );
      await vaultB.syncNow();
      vaultB.dispose();

      await svc.syncNow();
      expect(changeCount).toBeGreaterThan(prevChanges);
      expect(svc.getData().entries.some((e) => e.issuer === 'Linear')).toBe(true);

      // 幂等性：重新构造 TwoFaService 不重复导入
      const svc2 = new TwoFaService({
        dir: () => twoFaDir,
        vault,
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(svc2.getData().entries).toHaveLength(3);
      svc2.dispose();
    } finally {
      svc.dispose();
      vault.dispose();
    }
  });

  it('agentSetup 在 vault 未启用和 awaiting_key 时返回正确指引（无 opts.fetch）', async () => {
    const vaultGh = new FakeVaultGitHub();
    const vaultA = new VaultService({
      dir: () => path.join(tmp, 'vault-a'),
      deviceId: 'devA',
      keystore: new MemoryVaultKeystore(),
      fetch: vaultGh.fetch,
      getToken: async () => 'gho_test_vault',
      intervalMs: 0,
      debounceMs: 10,
      snapshotIntervalMs: 0,
    });
    await vaultA.start();

    const svcDisabled = new TwoFaService({
      dir: () => path.join(tmp, 'twofa-disabled'),
      vault: vaultA,
    });
    const disabledRes = await svcDisabled.agentSetup();
    expect(disabledRes.steps.join(' ')).toMatch(/隐私/);
    svcDisabled.dispose();

    // A 启用后，B（无本地密钥）处于 awaiting_key
    await vaultA.setupBegin();
    await vaultA.setupConfirm(true);
    const vaultB = new VaultService({
      dir: () => path.join(tmp, 'vault-b'),
      deviceId: 'devB',
      keystore: new MemoryVaultKeystore(),
      fetch: vaultGh.fetch,
      getToken: async () => 'gho_test_vault',
      intervalMs: 0,
      debounceMs: 10,
      snapshotIntervalMs: 0,
    });
    await vaultB.start();
    expect(vaultB.getState()).toBe('awaiting_key');

    const svcAwaiting = new TwoFaService({
      dir: () => path.join(tmp, 'twofa-awaiting'),
      vault: vaultB,
    });
    const awaitingRes = await svcAwaiting.agentSetup();
    expect(awaitingRes.steps.join(' ')).toMatch(/恢复码/);

    svcAwaiting.dispose();
    vaultB.dispose();
    vaultA.dispose();
  });

  it('迁移前后 /api/2fa/* 与 agent 接口返回逐字段一致（含多级分组、转义路径、标签颜色、置顶、排序、usage、version）且孤立路径标签放根目录', async () => {
    const vaultGh = new FakeVaultGitHub();
    const twoFaDir = path.join(tmp, 'twofa-parity');
    const fixedNow = new Date('2026-06-01T12:00:00.000Z');

    // 在旧 SQLite 中构造丰富的 2FA 数据
    let gRoot!: TwoFaGroup;
    let gSub!: TwoFaGroup;
    let gEmpty!: TwoFaGroup;
    let e1!: TwoFaEntry;
    let e2!: TwoFaEntry;
    let beforeData!: ReturnType<TwoFaService['getData']>;
    let beforeAgentList!: ReturnType<TwoFaService['agentList']>;
    let beforeAgentCode!: ReturnType<TwoFaService['agentCode']>;
    const preSvc = new TwoFaService({
      dir: () => twoFaDir,
      now: () => fixedNow,
    });
    try {
      gRoot = preSvc.createGroup({ name: '工作', sort: 1 });
      gSub = preSvc.createGroup({ name: '云/服务\\测试', parentId: gRoot.id, sort: 2 });
      gEmpty = preSvc.createGroup({ name: '空分组', sort: 3 });
      const gRootV2 = preSvc.updateGroup(gRoot.id, { sort: 10, version: gRoot.version });
      expect(gRootV2.version).toBe(2);

      const tProd = preSvc.createTag({ name: '生产', color: 'red' });
      const tPersonal = preSvc.createTag({ name: '个人', color: 'green' });
      const tProdV2 = preSvc.updateTag(tProd.id, { color: 'amber', version: tProd.version });
      expect(tProdV2.version).toBe(2);

      e1 = preSvc.createEntry({
        issuer: 'GitHub',
        account: 'alice@example.com',
        secret: 'JBSWY3DPEHPK3PXP',
        algorithm: 'SHA256',
        digits: 8,
        period: 60,
        groupId: gSub.id,
        pinned: true,
        tags: [tProd.id, tPersonal.id],
        note: '主账号备注',
      });
      const e1V2 = preSvc.updateEntry(e1.id, { sort: 512, version: e1.version });
      expect(e1V2.version).toBe(2);
      preSvc.bumpUsage(e1.id);
      preSvc.bumpUsage(e1.id);
      preSvc.bumpUsage(e1.id);

      e2 = preSvc.createEntry({
        issuer: 'Cloudflare',
        account: 'ops@example.com',
        secret: 'JBSWY3DPEHPK3PXQ',
        groupId: null,
        pinned: false,
        tags: [tPersonal.id],
      });

      // 记录迁移前的完整视图与 agent 输出（先调 agentCode 再采快照，避免 agentCode 自增 usage 计数）
      beforeAgentCode = preSvc.agentCode({ q: 'GitHub' });
      expect('code' in beforeAgentCode).toBe(true);
      beforeAgentList = preSvc.agentList();
      beforeData = preSvc.getData();
    } finally {
      preSvc.dispose();
    }

    // 启用 vault 触发迁移
    const vault = new VaultService({
      dir: () => path.join(tmp, 'vault-parity'),
      deviceId: 'devParity',
      keystore: new MemoryVaultKeystore(),
      fetch: vaultGh.fetch,
      getToken: async () => 'gho_test_parity',
      intervalMs: 0,
      debounceMs: 10,
      snapshotIntervalMs: 0,
      now: () => fixedNow,
    });
    await vault.start();

    const postSvc = new TwoFaService({
      dir: () => twoFaDir,
      vault,
      now: () => fixedNow,
    });

    try {
      await vault.setupBegin();
      await vault.setupConfirm(true);
      for (let i = 0; i < 50 && !vault.getMeta('migrated_2fa'); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(vault.getMeta('migrated_2fa')).toBeTruthy();

      const afterData = postSvc.getData();
      // 逐字段比对 entries / groups / tags / usage（均含 id / version / updatedAt / sort / color 等全部字段；
      // vault_items.g 按集合存标签，逐字段比对前仅对 entry.tags 集合排序）
      const normEntries = (list: TwoFaEntry[]) => list.map((e) => ({ ...e, tags: [...e.tags].sort() }));
      expect(normEntries(afterData.entries)).toEqual(normEntries(beforeData.entries));
      expect(afterData.groups).toEqual(beforeData.groups);
      expect(afterData.tags).toEqual(beforeData.tags);
      expect(afterData.usage).toEqual(beforeData.usage);
      expect(afterData.groups.some((g) => g.id === gEmpty.id)).toBe(true);

      // agentList / agentCode 返回与迁移前完全一致（仍返回 6/8 位码，不含种子）
      const normAgentList = (r: ReturnType<TwoFaService['agentList']>) => ({
        entries: r.entries.map((e) => ({ ...e, tags: [...e.tags].sort() })),
      });
      expect(normAgentList(postSvc.agentList())).toEqual(normAgentList(beforeAgentList));
      expect(postSvc.agentCode({ q: 'GitHub' })).toEqual(beforeAgentCode);

      // 确认 vault 内部 otp.seed 已密封（listItems 不返回明文种子）
      const rawItem = vault.getItem(e1.id)!;
      expect(rawItem.types).toEqual(['login', 'otp']);
      expect(rawItem.params['otp.seed']).toEqual({ has: true });

      // 验证分组改名会级联改写子孙分组路径与受影响条目
      const curRoot = postSvc.getData().groups.find((g) => g.id === gRoot.id)!;
      const renamedRoot = postSvc.updateGroup(gRoot.id, { name: '公司', version: curRoot.version });
      expect(renamedRoot.version).toBe(curRoot.version + 1);
      expect(postSvc.getData().entries.find((e) => e.id === e1.id)?.groupId).toBe(gSub.id);
      const updatedItem = vault.getItem(e1.id)!;
      expect(updatedItem.tags).toContain('公司/云\\/服务\\\\测试');
      expect(updatedItem.tags).not.toContain('工作/云\\/服务\\\\测试');

      // 验证孤立路径标签：直接给 e2 挂一个不存在对应分组定义的路径标签
      vault.putItem(e2.id, { g: { '不存在的分组/子级': 1 } });
      expect(postSvc.getData().entries.find((e) => e.id === e2.id)?.groupId).toBeNull();
      expect(vault.getItem(e2.id)!.tags).toContain('不存在的分组/子级');
    } finally {
      postSvc.dispose();
      vault.dispose();
    }
  });

  it('迁移时普通标签与分组路径同名：普通标签改名为「<名>（标签）」，保留原 id、颜色与条目关联', async () => {
    const vaultGh = new FakeVaultGitHub();
    const twoFaDir = path.join(tmp, 'twofa-collision');

    const preSvc = new TwoFaService({ dir: () => twoFaDir });
    const grp = preSvc.createGroup({ name: '工作', sort: 0 });
    const tag = preSvc.createTag({ name: '工作', color: 'blue' });
    const entry = preSvc.createEntry({
      issuer: 'AWS',
      account: 'root@example.com',
      secret: 'JBSWY3DPEHPK3PXR',
      groupId: grp.id,
      tags: [tag.id],
    });
    preSvc.dispose();

    const vault = new VaultService({
      dir: () => path.join(tmp, 'vault-collision'),
      deviceId: 'devCollision',
      keystore: new MemoryVaultKeystore(),
      fetch: vaultGh.fetch,
      getToken: async () => 'gho_test_collision',
      intervalMs: 0,
      debounceMs: 10,
      snapshotIntervalMs: 0,
    });
    await vault.start();

    const postSvc = new TwoFaService({ dir: () => twoFaDir, vault });
    try {
      await vault.setupBegin();
      await vault.setupConfirm(true);
      for (let i = 0; i < 50 && !vault.getMeta('migrated_2fa'); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }

      const data = postSvc.getData();
      expect(data.groups).toHaveLength(1);
      expect(data.groups[0]!.id).toBe(grp.id);
      expect(data.groups[0]!.name).toBe('工作');

      expect(data.tags).toHaveLength(1);
      expect(data.tags[0]!.id).toBe(tag.id);
      expect(data.tags[0]!.name).toBe('工作（标签）');
      expect(data.tags[0]!.color).toBe('blue');

      expect(data.entries).toHaveLength(1);
      expect(data.entries[0]!.id).toBe(entry.id);
      expect(data.entries[0]!.groupId).toBe(grp.id);
      expect(data.entries[0]!.tags).toEqual([tag.id]);
    } finally {
      postSvc.dispose();
      vault.dispose();
    }
  });
});
