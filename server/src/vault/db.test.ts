import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generateTotp } from '../twofa/totp.js';
import { decryptDbBody, encryptDbBody, generateDataKey } from './crypto.js';
import {
  TRASH_RETENTION_MS,
  VaultConflictError,
  VaultDb,
  VaultSchemaError,
} from './db.js';
import { isSealedValue, unsealFieldValue } from './fieldcrypt.js';
import { mergeItem } from './merge.js';
import { PIN_OTP_CUSTOM_PREFIX } from './pinOtp.js';
import { ACCOUNT_OTP_CUSTOM_PREFIX, ACCOUNT_PW_CUSTOM_PREFIX } from './accountGroup.js';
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

  it('备忘固定项 OTP：校验、字段级加密隔离、沿用配置、切换/取消清理、合并与无泄漏', () => {
    const dir = makeTmpDir();
    const key = generateDataKey();
    const db = openDb(dir, key);

    const base32Secret = 'JBSWY3DPEHPK3PXP';
    const otpUriSecret = 'GEZDGNBVGY3TQOJQ';
    const otpUri = `otpauth://totp/Test:ops@example.com?secret=${otpUriSecret}&algorithm=SHA256&digits=8&period=60`;
    const nowMs = 1_700_000_000_000;

    db.putItem('memo-1', {
      f: { title: '生产服务器', note: '运维说明' },
      t: { note: true },
      x: { cf1: { name: '区域', value: 'tokyo' } },
      u: { 'pins.txt': { label: 'SSH', text: 'ssh prod', at: 10 } },
    });

    // 1. 校验非法输入，且错误不回显密钥
    const badSecret = 'BAD!SECRET_XYZ_999';
    let errMsg = '';
    try {
      db.putItem('memo-1', {
        u: { 'pins.p1': { label: 'MFA', text: '', at: 20, otp: { sync: true, input: badSecret } } },
      });
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    }
    expect(errMsg).toBeTruthy();
    expect(errMsg).not.toContain(badSecret);

    for (const bad of [
      { label: 'MFA', text: 'not-empty', at: 20, otp: { sync: true, input: base32Secret } },
      { label: 'MFA', text: '', at: 20, otp: { sync: 'yes', input: base32Secret } },
      { label: 'MFA', text: '', at: 20, otp: null },
      { label: 'MFA', text: '', at: 20, otp: { sync: true, input: '' } },
      { label: 'MFA', text: '', at: 20, otp: { sync: true, input: 'otpauth://hotp/Test?secret=JBSWY3DPEHPK3PXP&counter=1' } },
      { label: 'MFA', text: '', at: 20, otp: { sync: true, input: `${otpUri}\n${otpUri}` } },
      { label: 'MFA', text: '', at: 20, otp: { sync: true, input: 'otpauth-migration://offline?data=abc' } },
      { label: 'MFA', text: '', at: 20, otp: { sync: true, input: '{"k":{"secret":"JBSWY3DPEHPK3PXP"}}' } },
      // 无已存配置时省略 input 报错
      { label: 'MFA', text: '', at: 20, otp: { sync: true } },
    ]) {
      expect(() => db.putItem('memo-1', { u: { 'pins.p1': bad } })).toThrow();
    }

    // 2. 写入 Base32 OTP 固定项
    const { item: afterCreate } = db.putItem('memo-1', {
      u: { 'pins.p1': { label: '堡垒机', text: '', at: 20, otp: { sync: true, input: 'jbsw-y3dp ehpk 3pxp' } } },
    });
    expect(afterCreate.ui['pins.p1']).toEqual({
      label: '堡垒机',
      text: '',
      at: 20,
      otp: { sync: true, period: 30 },
    });
    expect(afterCreate.ui['pins.txt']).toEqual({ label: 'SSH', text: 'ssh prod', at: 10 });
    expect(afterCreate.custom).toEqual({ cf1: { name: '区域', value: 'tokyo', sensitive: false } });
    expect(JSON.stringify(afterCreate)).not.toContain(base32Secret);
    expect(JSON.stringify(afterCreate)).not.toContain(PIN_OTP_CUSTOM_PREFIX);

    // 保留敏感字段被 vf1: 密封、不经 revealParam 暴露、禁止外部直接修改
    const wire1 = db.exportItemsByIds(['memo-1'])[0]!;
    const sealed = wire1.x?.[`${PIN_OTP_CUSTOM_PREFIX}p1`]?.[0];
    expect(sealed?.sensitive).toBe(true);
    expect(isSealedValue(sealed?.value)).toBe(true);
    expect(JSON.stringify(wire1.u)).not.toContain('input');
    expect(JSON.stringify(wire1.u)).not.toContain(base32Secret);
    expect(db.revealParam('memo-1', `${PIN_OTP_CUSTOM_PREFIX}p1`)).toBeNull();
    expect(() => db.putItem('memo-1', { x: { [`${PIN_OTP_CUSTOM_PREFIX}p1`]: null } })).toThrow();
    expect(() => db.putItem('memo-1', {}, { secrets: { [`${PIN_OTP_CUSTOM_PREFIX}p1`]: 'x' } })).toThrow();
    expect(db.listItems({ q: base32Secret })).toEqual([]);

    // 普通编辑不误删固定项 OTP
    db.putItem('memo-1', {
      f: { title: '生产服务器-新' },
      x: { cf1: { name: '区域', value: 'osaka' } },
    });
    expect(db.getPinOtpCode('memo-1', 'p1', nowMs)).toEqual({
      code: generateTotp({ secret: base32Secret, algorithm: 'SHA1', digits: 6, period: 30 }, nowMs).code,
      period: 30,
    });
    expect(db.listSyncedPinOtps()).toEqual([
      { itemId: 'memo-1', id: 'p1', label: '堡垒机', period: 30, title: '生产服务器-新' },
    ]);

    // 3. 省略 input 沿用已存配置，切换 sync=false 从 listSyncedPinOtps 移除但仍可算码
    const { item: afterToggle } = db.putItem('memo-1', {
      u: { 'pins.p1': { label: '堡垒机-改名', text: '', at: 20, otp: { sync: false } } },
    });
    expect(afterToggle.ui['pins.p1']).toEqual({
      label: '堡垒机-改名',
      text: '',
      at: 20,
      otp: { sync: false, period: 30 },
    });
    expect(db.listSyncedPinOtps()).toEqual([]);
    expect(db.getPinOtpCode('memo-1', 'p1', nowMs)?.code).toBe(
      generateTotp({ secret: base32Secret }, nowMs).code,
    );

    // 4. 更新为单个 otpauth TOTP（period=60, digits=8, SHA256）
    const { item: afterUri } = db.putItem('memo-1', {
      u: { 'pins.p1': { label: '堡垒机-改名', text: '', at: 20, otp: { sync: true, input: otpUri } } },
    });
    expect(afterUri.ui['pins.p1']).toEqual({
      label: '堡垒机-改名',
      text: '',
      at: 20,
      otp: { sync: true, period: 60 },
    });
    const expectedUriTotp = generateTotp(
      { secret: otpUriSecret, algorithm: 'SHA256', digits: 8, period: 60 },
      nowMs,
    );
    expect(db.getPinOtpCode('memo-1', 'p1', nowMs)).toEqual({
      code: expectedUriTotp.code,
      period: 60,
    });
    expect(db.listSyncedPinOtps()).toEqual([
      { itemId: 'memo-1', id: 'p1', label: '堡垒机-改名', period: 60, title: '生产服务器-新' },
    ]);

    // 历史记录不暴露内部字段名，也不含明文
    const history = db.getHistory('memo-1');
    expect(history.length).toBeGreaterThan(0);
    for (const h of history) {
      expect(h.fields.some((f) => f.includes(PIN_OTP_CUSTOM_PREFIX))).toBe(false);
    }

    // 软删除后不列出、不生码；恢复后恢复可用
    db.deleteItem('memo-1');
    expect(db.listSyncedPinOtps()).toEqual([]);
    expect(db.getPinOtpCode('memo-1', 'p1', nowMs)).toBeNull();
    db.restoreItem('memo-1');
    expect(db.listSyncedPinOtps()).toHaveLength(1);
    expect(db.getPinOtpCode('memo-1', 'p1', nowMs)?.code).toBe(expectedUriTotp.code);

    // 5. 切回文本清理保留 OTP 配置（原子同 HLC），之后省略 input 报错
    db.putItem('memo-1', {
      u: { 'pins.p1': { label: '普通文本', text: 'hello', at: 20 } },
    });
    expect(db.getPinOtpCode('memo-1', 'p1', nowMs)).toBeNull();
    expect(db.listSyncedPinOtps()).toEqual([]);
    const wireText = db.exportItemsByIds(['memo-1'])[0]!;
    expect(wireText.x?.[`${PIN_OTP_CUSTOM_PREFIX}p1`]?.[0]).toBeNull();
    expect(wireText.x?.[`${PIN_OTP_CUSTOM_PREFIX}p1`]?.[1]).toBe(wireText.u?.['pins.p1']?.[1]);
    expect(() =>
      db.putItem('memo-1', { u: { 'pins.p1': { label: '再开', text: '', at: 20, otp: { sync: true } } } }),
    ).toThrow('缺少动态码密钥');

    // 6. 取消固定（null）清理保留 OTP 配置，且双端合并对称传播墓碑
    db.putItem('memo-1', {
      u: { 'pins.p2': { label: '临时码', text: '', at: 30, otp: { sync: true, input: base32Secret } } },
    });
    const wireBeforeDel = db.exportItemsByIds(['memo-1'])[0]!;
    db.putItem('memo-1', { u: { 'pins.p2': null } });
    const wireAfterDel = db.exportItemsByIds(['memo-1'])[0]!;
    expect(wireAfterDel.x?.[`${PIN_OTP_CUSTOM_PREFIX}p2`]?.[0]).toBeNull();
    expect(wireAfterDel.x?.[`${PIN_OTP_CUSTOM_PREFIX}p2`]?.[1]).toBe(wireAfterDel.u?.['pins.p2']?.[1]);
    for (const merged of [mergeItem(wireBeforeDel, wireAfterDel), mergeItem(wireAfterDel, wireBeforeDel)]) {
      expect(merged.u?.['pins.p2']?.[0]).toBeNull();
      expect(merged.x?.[`${PIN_OTP_CUSTOM_PREFIX}p2`]?.[0]).toBeNull();
    }
  });

  it('账号分组多条目安全持久化、旧字段与旧 pins 保留、双向同步与动态码生成', () => {
    const dir = makeTmpDir();
    const key = generateDataKey();
    const db = openDb(dir, key);
    const nowMs = 1_700_000_000_000;
    const base32Secret = 'JBSWY3DPEHPK3PXP';
    const uriSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    const otpUri = `otpauth://totp/GitHub:bob?secret=${uriSecret}&algorithm=SHA256&digits=8&period=60`;

    // 1. 创建旧单账号 login 条目，含原密码与旧 pins 原文
    db.putItem(
      'acct-1',
      {
        f: { title: 'GitHub', note: '团队账号说明' },
        t: { login: 1 },
        p: {
          'login.url': 'https://github.com',
          'login.username': 'alice',
          'login.profile': 'work',
        },
        u: {
          'pins.legacy': { label: '恢复说明', text: '旧固定项原文保留', at: 10 },
        },
      },
      { secrets: { 'login.password': 'alice-old-pw' } },
    );

    // 2. 写入多个独立账号行：首行继承旧密码，次行写入新密码和 OTP
    const { item: afterSave } = db.putItem('acct-1', {
      p: {
        'login.url': 'https://github.com',
        'login.username': 'alice',
        'login.profile': 'work',
      },
      u: {
        'accounts.primary': {
          alias: '主号',
          account: 'alice',
          url: '',
          profile: 'work',
          fields: [{ key: '角色', value: 'Owner' }],
          order: 0,
          inheritLegacyPassword: true,
        },
        'accounts.alt': {
          alias: '小号',
          account: 'bob',
          url: 'https://github.com/login',
          profile: 'personal',
          fields: [{ key: '邮箱', value: 'bob@example.com' }],
          order: 1,
          password: 'bob-secret-pw',
          otp: otpUri,
        },
      },
    });

    // 视图绝不泄露明文密码、OTP 种子或保留字段键，且旧 pins 原文完整保留
    const viewJson = JSON.stringify(afterSave);
    expect(viewJson).not.toContain('alice-old-pw');
    expect(viewJson).not.toContain('bob-secret-pw');
    expect(viewJson).not.toContain(uriSecret);
    expect(viewJson).not.toContain(ACCOUNT_PW_CUSTOM_PREFIX);
    expect(viewJson).not.toContain(ACCOUNT_OTP_CUSTOM_PREFIX);
    expect(afterSave.ui['pins.legacy']).toEqual({ label: '恢复说明', text: '旧固定项原文保留', at: 10 });
    expect(afterSave.ui['accounts.primary']).toEqual({
      alias: '主号',
      account: 'alice',
      url: '',
      profile: 'work',
      fields: [{ key: '角色', value: 'Owner' }],
      order: 0,
      hasPassword: true,
      hasOtp: false,
      logicalId: expect.any(String),
      revision: expect.any(String),
    });
    expect(afterSave.ui['accounts.alt']).toEqual({
      alias: '小号',
      account: 'bob',
      url: 'https://github.com/login',
      profile: 'personal',
      fields: [{ key: '邮箱', value: 'bob@example.com' }],
      order: 1,
      hasPassword: true,
      hasOtp: true,
      otpPeriod: 60,
      logicalId: expect.any(String),
      revision: expect.any(String),
    });

    // 底层 wire 均已 vf1 密封，revealParam 与直接修改保留键均被拒绝
    const wire = db.exportItemsByIds(['acct-1'])[0]!;
    expect(isSealedValue(wire.x?.[`${ACCOUNT_PW_CUSTOM_PREFIX}primary`]?.[0]?.value)).toBe(true);
    expect(isSealedValue(wire.x?.[`${ACCOUNT_PW_CUSTOM_PREFIX}alt`]?.[0]?.value)).toBe(true);
    expect(isSealedValue(wire.x?.[`${ACCOUNT_OTP_CUSTOM_PREFIX}alt`]?.[0]?.value)).toBe(true);
    expect(db.revealParam('acct-1', `${ACCOUNT_PW_CUSTOM_PREFIX}primary`)).toBeNull();
    expect(db.revealParam('acct-1', `${ACCOUNT_OTP_CUSTOM_PREFIX}alt`)).toBeNull();
    expect(() => db.putItem('acct-1', { x: { [`${ACCOUNT_PW_CUSTOM_PREFIX}alt`]: null } })).toThrow();
    expect(() => db.putItem('acct-1', {}, { secrets: { [`${ACCOUNT_OTP_CUSTOM_PREFIX}alt`]: 'x' } })).toThrow();

    // 旧 login.password 仍可解封为原密码，且 revealAccountPassword 可按行解封
    expect(db.revealParam('acct-1', 'login.password')).toBe('alice-old-pw');
    expect(db.revealAccountPassword('acct-1', 'primary')).toBe('alice-old-pw');
    expect(db.revealAccountPassword('acct-1', 'alt')).toBe('bob-secret-pw');
    expect(db.revealAccountPassword('acct-1', 'missing')).toBeNull();

    // 复用 generateTotp 生成动态码
    const expectedAltTotp = generateTotp(
      { secret: uriSecret, algorithm: 'SHA256', digits: 8, period: 60 },
      nowMs,
    );
    expect(db.getAccountOtpCode('acct-1', 'alt', nowMs)).toEqual({
      code: expectedAltTotp.code,
      period: 60,
    });
    expect(db.getAccountOtpCode('acct-1', 'primary', nowMs)).toBeNull();

    // 3. 调整顺序让 alt 成为首行，省略 password/otp 保留已有密文，并同步 login.password 到 alt 密码
    const { item: reordered } = db.putItem('acct-1', {
      p: { 'login.username': 'bob', 'login.profile': 'personal' },
      u: {
        'accounts.alt': {
          alias: '主用小号',
          account: 'bob',
          url: 'https://github.com/login',
          profile: 'personal',
          fields: [{ key: '邮箱', value: 'bob@example.com' }],
          order: 0,
        },
        'accounts.primary': {
          alias: '备用主号',
          account: 'alice',
          url: '',
          profile: 'work',
          fields: [{ key: '角色', value: 'Owner' }],
          order: 1,
          otp: base32Secret,
        },
      },
    });
    expect(reordered.ui['accounts.alt']).toMatchObject({ order: 0, hasPassword: true, hasOtp: true, otpPeriod: 60 });
    expect(reordered.ui['accounts.primary']).toMatchObject({ order: 1, hasPassword: true, hasOtp: true, otpPeriod: 30 });
    expect(db.revealParam('acct-1', 'login.password')).toBe('bob-secret-pw');
    expect(db.getAccountOtpCode('acct-1', 'primary', nowMs)).toEqual({
      code: generateTotp({ secret: base32Secret, algorithm: 'SHA1', digits: 6, period: 30 }, nowMs).code,
      period: 30,
    });

    // 4. 反向编辑同步：通过旧表单路径更新 login.username / login.profile / secrets['login.password']，自动同步到当前主行（alt）
    const { item: afterLegacyEdit } = db.putItem(
      'acct-1',
      {
        p: { 'login.username': 'bob-renamed', 'login.profile': 'work-2' },
      },
      { secrets: { 'login.password': 'bob-new-pw' } },
    );
    expect(afterLegacyEdit.ui['accounts.alt']).toMatchObject({
      account: 'bob-renamed',
      profile: 'work-2',
      hasPassword: true,
    });
    expect(afterLegacyEdit.ui['accounts.primary']).toMatchObject({
      account: 'alice',
      profile: 'work',
      hasPassword: true,
    });
    expect(afterLegacyEdit.ui['pins.legacy']).toEqual({ label: '恢复说明', text: '旧固定项原文保留', at: 10 });
    expect(db.revealParam('acct-1', 'login.password')).toBe('bob-new-pw');

    // 历史记录不暴露保留字段前缀
    const history = db.getHistory('acct-1');
    expect(history.length).toBeGreaterThan(0);
    for (const h of history) {
      expect(h.fields.some((f) => f.includes(ACCOUNT_PW_CUSTOM_PREFIX) || f.includes(ACCOUNT_OTP_CUSTOM_PREFIX))).toBe(false);
    }

    // 软删除后不生码，恢复后恢复可用
    db.deleteItem('acct-1');
    expect(db.getAccountOtpCode('acct-1', 'alt', nowMs)).toBeNull();
    db.restoreItem('acct-1');
    expect(db.getAccountOtpCode('acct-1', 'alt', nowMs)?.code).toBe(expectedAltTotp.code);

    // 5. 删除账号行（null）原子清理密码与 OTP 密文并可在双端合并中对称传播墓碑
    const wireBeforeDel = db.exportItemsByIds(['acct-1'])[0]!;
    db.putItem('acct-1', { u: { 'accounts.alt': null } });
    expect(db.getAccountOtpCode('acct-1', 'alt', nowMs)).toBeNull();
    const wireAfterDel = db.exportItemsByIds(['acct-1'])[0]!;
    expect(wireAfterDel.x?.[`${ACCOUNT_PW_CUSTOM_PREFIX}alt`]?.[0]).toBeNull();
    expect(wireAfterDel.x?.[`${ACCOUNT_OTP_CUSTOM_PREFIX}alt`]?.[0]).toBeNull();
    expect(wireAfterDel.x?.[`${ACCOUNT_PW_CUSTOM_PREFIX}alt`]?.[1]).toBe(wireAfterDel.u?.['accounts.alt']?.[1]);
    expect(wireAfterDel.x?.[`${ACCOUNT_OTP_CUSTOM_PREFIX}alt`]?.[1]).toBe(wireAfterDel.u?.['accounts.alt']?.[1]);
    // 删掉 alt 后 primary 成为主行，login.password 自动回落到 primary 的原密码
    expect(db.revealParam('acct-1', 'login.password')).toBe('alice-old-pw');

    for (const merged of [mergeItem(wireBeforeDel, wireAfterDel), mergeItem(wireAfterDel, wireBeforeDel)]) {
      expect(merged.u?.['accounts.alt']?.[0]).toBeNull();
      expect(merged.x?.[`${ACCOUNT_PW_CUSTOM_PREFIX}alt`]?.[0]).toBeNull();
      expect(merged.x?.[`${ACCOUNT_OTP_CUSTOM_PREFIX}alt`]?.[0]).toBeNull();
    }
  });
});
