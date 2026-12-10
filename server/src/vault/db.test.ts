import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultCategories } from './categories.js';
import { generateDataKey } from './crypto.js';
import { TRASH_RETENTION_MS, VaultConflictError, VaultDb } from './db.js';

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-vault-db-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('vault/db', () => {
  it('加密落盘：vault.db 原始字节中找不到任何测试明文，重启后能完整恢复', () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'vault.db');
    const key = generateDataKey();
    const secretVal = 'SUPER_SECRET_TOTP_SEED_99887766';
    const passwordVal = 'MY_ULTRA_PRIVATE_IMAP_PASS_42';

    const db1 = new VaultDb({ dbPath, key, categories: defaultCategories });
    db1.put('2fa.entry', 'e1', { issuer: 'GitHub', account: 'alice', secret: secretVal });
    db1.put('mail.account', 'm1', {
      email: 'alice@example.com',
      password: passwordVal,
      proxy: 'http://127.0.0.1:7890',
    });
    db1.close();

    // 检查 vault.db 及 wal 文件字节中均不包含明文
    for (const file of fs.readdirSync(dir)) {
      const raw = fs.readFileSync(path.join(dir, file));
      expect(raw.includes(Buffer.from(secretVal, 'utf8'))).toBe(false);
      expect(raw.includes(Buffer.from(passwordVal, 'utf8'))).toBe(false);
      expect(raw.includes(Buffer.from('alice@example.com', 'utf8'))).toBe(false);
    }

    // 重新打开能完整读出（含本机字段 proxy，且 exportFile 不包含本机字段）
    const db2 = new VaultDb({ dbPath, key, categories: defaultCategories });
    const e1 = db2.get('2fa.entry', 'e1');
    expect(e1?.fields.secret).toBe(secretVal);
    const m1 = db2.get('mail.account', 'm1');
    expect(m1?.fields.password).toBe(passwordVal);
    expect(m1?.localFields.proxy).toBe('http://127.0.0.1:7890');
    expect(m1?.fields.proxy).toBeUndefined();

    const exportedMail = db2.exportFile('mail');
    expect(exportedMail['mail.account']?.length).toBe(1);
    expect(exportedMail['mail.account']![0]!.f.proxy).toBeUndefined();
    db2.close();
  });

  it('历史版本每条最多保留 10 个，且只返回变化字段名与时间、不含秘密值', () => {
    const dir = makeTmpDir();
    let nowMs = 1700000000000;
    const db = new VaultDb({
      dbPath: path.join(dir, 'vault.db'),
      key: generateDataKey(),
      categories: defaultCategories,
      now: () => new Date(nowMs),
    });

    db.put('2fa.entry', 'e1', { issuer: 'Site0', secret: 'SECRET_INIT' });
    for (let i = 1; i <= 14; i++) {
      nowMs += 1000;
      db.put('2fa.entry', 'e1', { issuer: `Site${i}`, secret: `SECRET_${i}` });
    }

    const hist = db.getHistory('2fa.entry', 'e1');
    expect(hist.length).toBe(10);
    // 确认返回对象里没有任何秘密值
    const serialized = JSON.stringify(hist);
    expect(serialized).not.toContain('SECRET_');
    expect(serialized).not.toContain('Site');
    expect(hist[0]!.fields).toContain('issuer');
    expect(hist[0]!.fields).toContain('secret');
    db.close();
  });

  it('回收站支持恢复，超过 30 天清空字段但保留墓碑', () => {
    const dir = makeTmpDir();
    let nowMs = Date.UTC(2026, 0, 1);
    const db = new VaultDb({
      dbPath: path.join(dir, 'vault.db'),
      key: generateDataKey(),
      categories: defaultCategories,
      now: () => new Date(nowMs),
    });

    db.put('2fa.entry', 'e1', { issuer: 'GitHub', account: 'a', secret: 'JBSWY3DPEHPK3PXP' });
    db.put('2fa.entry', 'e2', { issuer: 'Google', account: 'b', secret: 'NB2HI4DTHIXS633P' });

    nowMs += 1000;
    db.delete('2fa.entry', 'e1');
    db.delete('2fa.entry', 'e2');
    expect(db.list('2fa.entry').length).toBe(0);
    expect(db.listTrash().length).toBe(2);

    // 恢复 e1
    nowMs += 1000;
    const restored = db.restore('2fa.entry', 'e1');
    expect(restored.deleted).toBeNull();
    expect(db.get('2fa.entry', 'e1')?.fields.issuer).toBe('GitHub');
    expect(db.listTrash().length).toBe(1);

    // 31 天后清理回收站：e2 字段清空，但墓碑仍在 exportFile 中保留
    nowMs += TRASH_RETENTION_MS + 24 * 60 * 60 * 1000;
    const purged = db.purgeExpiredTrash(nowMs);
    expect(purged).toBe(1);
    expect(db.listTrash().length).toBe(0);

    const exported = db.exportFile('2fa')['2fa.entry']!;
    const e2Wire = exported.find((r) => r.id === 'e2')!;
    expect(e2Wire).toBeDefined();
    expect(e2Wire.del).toBeTruthy();
    expect(Object.keys(e2Wire.f).length).toBe(0);
    db.close();
  });

  it('每日 VACUUM INTO 快照与 30 天过期清理', () => {
    const dir = makeTmpDir();
    const key = generateDataKey();
    const today = new Date(Date.UTC(2026, 5, 15));
    const db = new VaultDb({
      dbPath: path.join(dir, 'vault.db'),
      key,
      categories: defaultCategories,
      now: () => today,
    });
    db.put('2fa.entry', 'e1', { issuer: 'GitHub', secret: 'SNAP_SECRET_XYZ' });

    // 预先放一个 35 天前的旧快照和一个 10 天前的快照
    const snapDir = path.join(dir, 'snapshots');
    fs.mkdirSync(snapDir, { recursive: true });
    const oldSnap = path.join(snapDir, 'vault-2026-05-01.db');
    const recentSnap = path.join(snapDir, 'vault-2026-06-05.db');
    fs.writeFileSync(oldSnap, 'old');
    fs.writeFileSync(recentSnap, 'recent');

    const res1 = db.ensureDailySnapshot(today);
    expect(res1.created).toBe(true);
    expect(res1.pruned).toBe(1);
    expect(fs.existsSync(res1.path)).toBe(true);
    expect(fs.existsSync(oldSnap)).toBe(false);
    expect(fs.existsSync(recentSnap)).toBe(true);
    // 快照中也不含明文
    expect(fs.readFileSync(res1.path).includes(Buffer.from('SNAP_SECRET_XYZ', 'utf8'))).toBe(false);

    // 同一天再次检查不重复生成
    const res2 = db.ensureDailySnapshot(today);
    expect(res2.created).toBe(false);
    db.close();
  });

  it('乐观锁 rev 冲突抛出 VaultConflictError', () => {
    const dir = makeTmpDir();
    const db = new VaultDb({
      dbPath: path.join(dir, 'vault.db'),
      key: generateDataKey(),
      categories: defaultCategories,
    });
    const r1 = db.put('2fa.group', 'g1', { name: 'Work' }).record;
    expect(r1.rev).toBe(1);
    const r2 = db.put('2fa.group', 'g1', { name: 'Work 2' }, { expectedRev: 1 }).record;
    expect(r2.rev).toBe(2);
    expect(() => db.put('2fa.group', 'g1', { name: 'Stale' }, { expectedRev: 1 })).toThrow(VaultConflictError);
    db.close();
  });
});
