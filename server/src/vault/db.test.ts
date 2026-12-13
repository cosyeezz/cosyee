import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decryptDbBody, encryptDbBody, generateDataKey } from './crypto.js';
import {
  TRASH_RETENTION_MS,
  VaultConflictError,
  VaultDb,
  VaultSchemaError,
} from './db.js';
import { unsealFieldValue } from './fieldcrypt.js';
import { joinTagPath, normalizeParamKind, splitTagPath } from './types.js';

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-vault-db-'));
  tmpDirs.push(d);
  return d;
}

const openDbs: VaultDb[] = [];
function openDb(dir: string, key: Buffer, deviceId = 'devA'): VaultDb {
  const db = new VaultDb({ dbPath: path.join(dir, 'vault.db'), key, deviceId });
  openDbs.push(db);
  return db;
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('vault/db (第二版类型模型本地存储)', () => {
  it('启动自动初始化 6 个内置类型并按参数并集升级（旧库少参数启动后补齐，旧参数永不删除）', () => {
    const dir = makeTmpDir();
    const key = generateDataKey();
    const db1 = openDb(dir, key);
    const types = db1.listTypes();
    expect(types.map((t) => t.key).sort()).toEqual(['login', 'mail', 'note', 'otp', 'tab', 'tabprofile']);
    const otp = types.find((t) => t.key === 'otp')!;
    expect(otp.builtin).toBe(true);
    expect(otp.aliases).toEqual(['2FA', 'TOTP', '两步验证']);
    db1.close();

    // 人为把 vault_types 里的 login 删掉几个参数，模拟旧版本库
    const sqlite = createRequire(import.meta.url)('node:sqlite') as {
      DatabaseSync: new (file: string) => {
        prepare(sql: string): {
          get(...p: unknown[]): Record<string, unknown> | undefined;
          run(...p: unknown[]): void;
        };
        close(): void;
      };
    };
    const rawDb = new sqlite.DatabaseSync(path.join(dir, 'vault.db'));
    const row = rawDb.prepare('SELECT body FROM vault_types WHERE key = ?').get('login')!;
    const body = JSON.parse(decryptDbBody(key, 'type', 'login', Buffer.from(row.body as Uint8Array))) as {
      label: [string, string];
      params: Record<string, [{ key: string; label: string; kind: string }, string]>;
      order: [string[], string];
    };
    delete body.params.password;
    delete body.params.url;
    // 顺便塞入一个额外旧参数，验证并集升级不会删掉它
    body.params.legacyExtra = [{ key: 'legacyExtra', label: '旧字段', kind: 'text' }, '0000000000001-0000-old'];
    body.order = [['username', 'legacyExtra'], '0000000000001-0000-old'];
    const enc = encryptDbBody(key, 'type', 'login', JSON.stringify(body));
    rawDb.prepare('UPDATE vault_types SET body = ? WHERE key = ?').run(enc, 'login');
    rawDb.close();

    // 重新打开：缺失的 password/url 自动补齐，旧参数 legacyExtra 保留
    const db2 = openDb(dir, key);
    const login2 = db2.listTypes().find((t) => t.key === 'login')!;
    const paramKeys = login2.params.map((p) => p.key);
    expect(paramKeys).toContain('password');
    expect(paramKeys).toContain('url');
    expect(paramKeys).toContain('legacyExtra');
  });

  it('自定义类型：新增、不能删参数或改 key、未知 kind 按 text 处理', () => {
    const dir = makeTmpDir();
    const key = generateDataKey();
    const db = openDb(dir, key);

    expect(normalizeParamKind('future-quantum-kind')).toBe('text');

    const created = db.putType({
      key: 'bank',
      label: '银行卡',
      params: [
        { key: 'card_no', label: '卡号', kind: 'text' },
        { key: 'pin', label: '密码', kind: 'secret' },
        { key: 'extra', label: '未来类型', kind: 'unknown-future' as unknown as 'text' },
      ],
    });
    expect(created.params.find((p) => p.key === 'extra')?.kind).toBe('text');

    // patchType 只能新增参数或改 label / order，不能删参数
    const patched = db.patchType('bank', {
      label: '银行账户',
      addParams: [{ key: 'cvv', label: '安全码', kind: 'secret' }],
      renameParams: { card_no: '银行卡号' },
      order: ['cvv', 'card_no', 'pin', 'extra'],
    });
    expect(patched.label).toBe('银行账户');
    expect(patched.params.map((p) => p.key)).toEqual(['cvv', 'card_no', 'pin', 'extra']);
    expect(patched.params.find((p) => p.key === 'card_no')?.label).toBe('银行卡号');

    // 不能通过 putType 覆盖已有类型删参数
    expect(() =>
      db.putType({
        key: 'bank',
        label: '银行账户',
        params: [{ key: 'card_no', label: '卡号', kind: 'text' }],
      }),
    ).toThrow(/已存在/);

    // 不能通过 patchType 把已存在参数重复 addParams 改定义
    expect(() =>
      db.patchType('bank', {
        addParams: [{ key: 'card_no', label: '重复', kind: 'text' }],
      }),
    ).toThrow(/已存在/);
  });

  it('敏感参数两层加密：直接读 vault.db 原始字节与解密后 body 均无明文，列表/详情仅返回 {has:true}，revealParam 可解开', () => {
    const dir = makeTmpDir();
    const key = generateDataKey();
    const db = openDb(dir, key);

    const secretSeed = 'JBSWY3DPEHPK3PXP-UNIQUE-SEED';
    const secretPass = 'SuperSecretPass!98765';
    const customSecret = 'CustomRecoveryKey-XYZ';

    const { item: view } = db.putItem(
      'item-sec',
      {
        f: { title: 'GitHub', note: '主账号' },
        t: { login: true, otp: true },
        p: { 'login.username': 'alice', 'otp.issuer': 'GitHub' },
        x: { cf1: { name: '恢复码', sensitive: true } },
      },
      {
        secrets: {
          'login.password': secretPass,
          'otp.secret': secretSeed,
          cf1: customSecret,
        },
        initialRev: 5,
      },
    );

    expect(view.rev).toBe(5);
    // 列表与详情绝不返回敏感明文或密封串
    expect(view.params['login.password']).toEqual({ has: true });
    expect(view.params['otp.secret']).toEqual({ has: true });
    expect(view.custom.cf1).toEqual({ name: '恢复码', sensitive: true, has: true });
    expect(JSON.stringify(db.listItems())).not.toContain(secretSeed);
    expect(JSON.stringify(db.listItems())).not.toContain(secretPass);
    expect(JSON.stringify(db.listItems())).not.toContain(customSecret);
    expect(JSON.stringify(db.listItems())).not.toContain('vf1:');

    // revealParam 能正确解开
    expect(db.revealParam('item-sec', 'otp.secret')).toBe(secretSeed);
    expect(db.revealParam('item-sec', 'login.password')).toBe(secretPass);
    expect(db.revealParam('item-sec', 'cf1')).toBe(customSecret);

    // 直接读 vault.db 原始磁盘字节，找不到任何明文
    db.close();
    const rawBytes = fs.readFileSync(path.join(dir, 'vault.db')).toString('latin1');
    expect(rawBytes).not.toContain(secretSeed);
    expect(rawBytes).not.toContain(secretPass);
    expect(rawBytes).not.toContain(customSecret);

    // 直接解密数据库行的第一层 body，敏感字段仍是 vf1: 密封串、不含明文
    const sqlite = createRequire(import.meta.url)('node:sqlite') as {
      DatabaseSync: new (file: string) => {
        prepare(sql: string): { get(...p: unknown[]): Record<string, unknown> | undefined };
        close(): void;
      };
    };
    const rawDb = new sqlite.DatabaseSync(path.join(dir, 'vault.db'));
    const row = rawDb.prepare('SELECT body FROM vault_items WHERE id = ?').get('item-sec')!;
    const layer1Plain = decryptDbBody(key, 'item', 'item-sec', Buffer.from(row.body as Uint8Array));
    rawDb.close();
    expect(layer1Plain).not.toContain(secretSeed);
    expect(layer1Plain).not.toContain(secretPass);
    expect(layer1Plain).not.toContain(customSecret);
    const parsed = JSON.parse(layer1Plain) as { p: Record<string, [string, string]> };
    expect(parsed.p['otp.secret']?.[0].startsWith('vf1:')).toBe(true);
    // 密封串挪到别的条目或参数下解不开
    expect(() => unsealFieldValue(key, 'other-item', 'otp.secret', parsed.p['otp.secret']![0])).toThrow();
    expect(() => unsealFieldValue(key, 'item-sec', 'login.password', parsed.p['otp.secret']![0])).toThrow();
  });

  it('两台设备独立合并来源和待填键，填写后仅移除对应键', () => {
    const key = generateDataKey();
    const a = openDb(makeTmpDir(), key);
    const b = openDb(makeTmpDir(), key, 'devB');
    a.putItem('n', { t: { login: true } });
    b.applyRemoteItems(a.exportItemsByIds(['n']));
    a.putItem('n', { u: { source: 'photo' } });
    b.putItem('n', { u: { pendingSecrets: ['login.password', 'otp.seed'] } });
    a.applyRemoteItems(b.exportItemsByIds(['n']));
    expect(a.listItems({ source: 'photo', pending: true })[0]?.ui.pendingSecrets)
      .toEqual(['login.password', 'otp.seed']);
    a.putItem('n', {}, { secrets: { 'login.password': '填好了' } });
    expect(a.getItem('n')?.ui.pendingSecrets).toEqual(['otp.seed']);
    expect(a.listItems({ pending: false })).toHaveLength(0);
  });

  it('拼音与首字母覆盖公开字段，修改后失效且不索引密文或敏感明文', () => {
    const db = openDb(makeTmpDir(), generateDataKey());
    db.putItem('n', {
      f: { title: '路由器', note: '书房' }, g: { 家庭: true },
      t: { login: true }, p: { 'login.username': '小明' },
    }, { secrets: { 'login.password': '绝密' } });
    for (const q of ['lyq', 'luyouqi', 'shufang', 'jiating', 'xiaoming']) {
      expect(db.listItems({ q }), q).toHaveLength(1);
    }
    for (const q of ['绝密', 'juemi', 'jm']) expect(db.listItems({ q })).toHaveLength(0);
    db.putItem('n', { f: { title: '电视' } });
    expect(db.listItems({ q: 'lyq' })).toHaveLength(0);
    expect(db.listItems({ q: 'dianshi' })).toHaveLength(1);
  });

  it('q 搜索覆盖标题、备注、标签、非敏感参数、类型名称与别名（搜 2FA 命中 otp 条目）', () => {
    const dir = makeTmpDir();
    const key = generateDataKey();
    const db = openDb(dir, key);

    db.putItem(
      'otp-1',
      {
        f: { title: '阿里云', note: '生产环境' },
        t: { otp: true },
        g: { 运维: true },
        p: { 'otp.issuer': 'Aliyun', 'otp.account': 'ops@example.com' },
      },
      { secrets: { 'otp.secret': 'JBSWY3DPEHPK3PXP' } },
    );
    db.putItem('note-1', {
      f: { title: '备忘', note: '普通笔记' },
      t: { note: true },
    });

    expect(db.listItems({ q: '2FA' }).map((i) => i.id)).toEqual(['otp-1']);
    expect(db.listItems({ q: '两步验证' }).map((i) => i.id)).toEqual(['otp-1']);
    expect(db.listItems({ q: 'ops@example' }).map((i) => i.id)).toEqual(['otp-1']);
    expect(db.listItems({ q: '运维' }).map((i) => i.id)).toEqual(['otp-1']);
    expect(db.listItems({ q: '普通笔记' }).map((i) => i.id)).toEqual(['note-1']);
    // 搜敏感种子本身不应命中
    expect(db.listItems({ q: 'JBSWY3DPEHPK3PXP' })).toEqual([]);
  });

  it('乐观锁冲突、计数器递增、历史记录（上限 10 条且只记字段名）、回收站 30 天清理与每日快照', () => {
    const dir = makeTmpDir();
    const key = generateDataKey();
    const db = openDb(dir, key);

    const { item: v1 } = db.putItem('e1', { f: { title: 'v1' }, t: { note: true } });
    expect(v1.rev).toBe(1);
    expect(() => db.putItem('e1', { f: { title: 'bad' } }, { expectedRev: 99 })).toThrow(VaultConflictError);

    for (let i = 2; i <= 13; i++) {
      db.putItem('e1', { f: { title: `v${i}` } });
    }
    const hist = db.getHistory('e1');
    expect(hist.length).toBeLessThanOrEqual(10);
    expect(hist[0]?.fields).toContain('title');

    expect(db.incrementCounter('e1', 1).item.uses).toBe(1);
    expect(db.incrementCounter('e1', 4).item.uses).toBe(5);
    expect(db.getItem('e1')?.uses).toBe(5);

    // 软删进回收站并恢复
    db.deleteItem('e1');
    expect(db.getItem('e1')).toBeNull();
    expect(db.listTrash().map((t) => t.id)).toEqual(['e1']);
    const { item: restored } = db.restoreItem('e1');
    expect(restored?.title).toBe('v13');
    expect(db.listTrash()).toEqual([]);

    // 软删后超过 30 天被彻底清理
    db.deleteItem('e1');
    const purged = db.purgeExpiredTrash(Date.now() + TRASH_RETENTION_MS + 10_000);
    expect(purged).toBe(1);
    expect(db.listTrash()).toEqual([]);

    // 每日快照
    const snap = db.ensureDailySnapshot(new Date('2026-12-10T08:00:00Z'));
    expect(snap.created).toBe(true);
    expect(fs.existsSync(snap.path)).toBe(true);
  });

  it('vault_tags：rev 乐观锁、路径段转义、renameTag 同步更新受影响条目', () => {
    const dir = makeTmpDir();
    const key = generateDataKey();
    const db = openDb(dir, key);

    const escapedPath = joinTagPath(['工作', 'A/B\\C']);
    expect(escapedPath).toBe('工作/A\\/B\\\\C');
    expect(splitTagPath(escapedPath)).toEqual(['工作', 'A/B\\C']);

    const { tag: t1 } = db.putTag('工作/后端', { kind: 'group', label: '后端', parent: '工作', sort: 1 }, { initialRev: 3 });
    expect(t1.rev).toBe(3);
    expect(() => db.putTag('工作/后端', { label: '冲突' }, { expectedRev: 1 })).toThrow(VaultConflictError);

    db.putItem('item-tag', { f: { title: '服务' }, t: { note: true }, g: { '工作/后端': true } });

    const renamed = db.renameTag('工作/后端', '工作/服务端', { expectedRev: 3 });
    expect(renamed.tag.name).toBe('工作/服务端');
    expect(renamed.updatedItemIds).toEqual(['item-tag']);
    expect(db.getItem('item-tag')?.tags).toEqual(['工作/服务端']);
    expect(db.listTags().map((t) => t.name)).toEqual(['工作/服务端']);
  });

  it('打开第一版 vault.db（含 records 表或 meta.schema != 2）时抛 VaultSchemaError', () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'vault.db');
    const sqlite = createRequire(import.meta.url)('node:sqlite') as {
      DatabaseSync: new (file: string) => { exec(sql: string): void; close(): void };
    };
    const raw = new sqlite.DatabaseSync(dbPath);
    raw.exec("CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL); INSERT INTO meta VALUES ('schema', '1');");
    raw.exec('CREATE TABLE records (cat TEXT, id TEXT, body BLOB, del TEXT, rev INTEGER, updated TEXT, PRIMARY KEY (cat, id));');
    raw.close();

    const key = generateDataKey();
    expect(() => new VaultDb({ dbPath, key, deviceId: 'devA' })).toThrow(VaultSchemaError);
  });
});
