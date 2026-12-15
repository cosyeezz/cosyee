// 登录态账号绑定数据层、同步冲突、规则分片并集、迁移事务与快照恢复生命周期隔离单测
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { encryptRemoteEnvelope, generateDataKey } from './crypto.js';
import { VaultConflictError } from './db.js';
import { MemoryVaultKeystore } from './keystore.js';
import { normalizeSiteId } from './loginSites.js';
import { createLoginStore, LOGIN_GROUPS_ITEM_ID } from './loginStore.js';
import { VaultLockedError } from './routes.js';
import { VaultService } from './service.js';
import { shardFileName } from './types.js';

const tempDirs: string[] = [];

function mkTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-login-store-'));
  tempDirs.push(dir);
  return dir;
}

async function createEnabledVault(opts: {
  dir?: string;
  key?: Buffer;
  deviceId?: string;
} = {}): Promise<{ vault: VaultService; dir: string; key: Buffer }> {
  const dir = opts.dir ?? mkTempDir();
  const key = opts.key ?? generateDataKey();
  const keystore = new MemoryVaultKeystore(key);
  const vault = new VaultService({
    dir: () => dir,
    keystore,
    deviceId: opts.deviceId ?? 'devA',
    autoDiscover: false,
    intervalMs: 0,
    snapshotIntervalMs: 0,
    debounceMs: 60_000,
  });
  await vault.start();
  return { vault, dir, key };
}

/** 模拟两台设备间分片同步（仅交换可共享的 VaultWireItem，不带 local / meta） */
function syncShardsBetween(a: VaultService, b: VaultService): void {
  const dbA = a.databaseForSnapshot!;
  const dbB = b.databaseForSnapshot!;
  const shards = dbA.getShards();
  for (let s = 0; s < shards; s++) {
    const itemsA = dbA.exportShardItems(s);
    const itemsB = dbB.exportShardItems(s);
    if (itemsA.length > 0) dbB.applyRemoteItems(itemsA, { markDirtyIfLocalDiffers: false });
    if (itemsB.length > 0) dbA.applyRemoteItems(itemsB, { markDirtyIfLocalDiffers: false });
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
  }
});

describe('vault/loginStore', () => {
  it('站点 ID 规范化、多行账号继承与无密码账号保存、拖动顺序不改变行 ID', async () => {
    expect(normalizeSiteId('https://accounts.google.com/ServiceLogin')).toBe('google');
    expect(normalizeSiteId('https://myaccount.google.com/')).toBe('google');
    expect(normalizeSiteId('https://mail.google.com/mail/u/0')).toBe('mail.google.com');
    expect(normalizeSiteId('https://www.bilibili.com/')).toBe('bilibili.com');
    expect(normalizeSiteId('https://passport.bilibili.com/login')).toBe('bilibili.com');
    expect(normalizeSiteId('https://chat.openai.com/')).toBe('chatgpt.com');
    expect(normalizeSiteId('https://www.Example.org/app')).toBe('example.org');

    const { vault } = await createEnabledVault();
    try {
      const store = createLoginStore(vault);

      // 网站和账号必填，无密码也可保存
      expect(() => store.save({ url: 'https://linux.do', account: '' })).toThrow();
      expect(() => store.save({ url: '', account: 'user@example.com' })).toThrow();
      const single = store.save({ url: 'https://linux.do', account: 'alice@example.com' });
      expect(single.siteId).toBe('linux.do');
      expect(single.account).toBe('alice@example.com');
      expect(single.profile).toBe('');
      expect(single.logicalId).toBe('');
      expect(single.conflict).toBe(false);

      // Google 六行账号：继承组 URL，改顺序与别名不改变 id / rowId / logicalId
      const googleRows: Record<string, unknown> = {};
      for (let i = 1; i <= 6; i++) {
        googleRows[`accounts.r${i}`] = {
          alias: `号${i}`,
          account: `user${i}@gmail.com`,
          url: '',
          profile: '',
          fields: [],
          order: i - 1,
        };
      }
      vault.putItem('google-group', {
        f: { title: 'Google 账号组' },
        t: { login: 1 },
        p: { 'login.url': ['https://accounts.google.com'] },
        u: googleRows,
      });

      const listed = store.list().filter((r) => r.vaultItemId === 'google-group');
      expect(listed).toHaveLength(6);
      expect(listed.every((r) => r.siteId === 'google')).toBe(true);

      const boundR3 = store.save({ id: 'google-group:r3', profile: 'default' });
      expect(boundR3.profile).toBe('default');
      expect(boundR3.logicalId).not.toBe('');
      store.writeLocal(boundR3.id, boundR3.revision, { status: 'in', confirmedAt: 1000 });

      // 调整顺序与别名（普通 UI round-trip 携带原 profile，不改 account/url/binding）
      vault.putItem('google-group', {
        u: {
          'accounts.r3': {
            alias: '主力 Google',
            account: 'user3@gmail.com',
            url: '',
            profile: 'default',
            fields: [],
            order: 0,
          },
        },
      });
      const afterReorder = store.list().find((r) => r.id === 'google-group:r3')!;
      expect(afterReorder.rowId).toBe('r3');
      expect(afterReorder.logicalId).toBe(boundR3.logicalId);
      expect(afterReorder.profile).toBe('default');
      expect(afterReorder.name).toBe('主力 Google');
      expect(afterReorder.local).toEqual({ status: 'in', confirmedAt: 1000 });
    } finally {
      vault.dispose();
    }
  });

  it('同站唯一性约束、不同站复用身份、普通隐私编辑不能绕过约束且修改账号作废本机结论', async () => {
    const { vault } = await createEnabledVault();
    try {
      const store = createLoginStore(vault);

      const g1 = store.save({ url: 'https://accounts.google.com', account: 'a@gmail.com', profile: 'work' });
      const g2 = store.save({ url: 'https://myaccount.google.com', account: 'b@gmail.com' });

      // 同站不同账号不能绑定同一身份
      expect(() => store.save({ id: g2.id, profile: 'work' })).toThrow(VaultConflictError);

      // 不同站可复用同一身份
      const gh = store.save({ url: 'https://github.com', account: 'alice', profile: 'work' });
      expect(gh.logicalId).toBe(g1.logicalId);
      expect(gh.profile).toBe('work');

      // 普通 vault.putItem 编辑不能绕过同站唯一性约束
      expect(() =>
        vault.putItem('bypass-item', {
          t: { login: 1 },
          p: { 'login.url': ['https://myaccount.google.com'], 'login.username': 'c@gmail.com' },
          u: {
            'accounts.primary': {
              alias: '',
              account: 'c@gmail.com',
              url: 'https://myaccount.google.com',
              profile: '',
              fields: [],
              order: 0,
              logicalId: g1.logicalId,
            },
          },
        }),
      ).toThrow(VaultConflictError);

      // 普通编辑修改账号后，revision 变化且本机结论作废
      store.writeLocal(g1.id, g1.revision, { status: 'in', confirmedAt: 2000 });
      expect(store.list().find((r) => r.id === g1.id)?.local).toEqual({ status: 'in', confirmedAt: 2000 });

      vault.putItem(g1.vaultItemId, {
        u: {
          'accounts.primary': {
            alias: '',
            account: 'a-renamed@gmail.com',
            url: 'https://accounts.google.com',
            profile: '',
            fields: [],
            order: 0,
          },
        },
      });
      const afterEdit = store.list().find((r) => r.id === g1.id)!;
      expect(afterEdit.account).toBe('a-renamed@gmail.com');
      expect(afterEdit.revision).not.toBe(g1.revision);
      expect(afterEdit.local).toBeUndefined();

      // 旧修订的迟到写入被拒绝
      store.writeLocal(g1.id, g1.revision, { status: 'in', stale: true });
      expect(store.list().find((r) => r.id === g1.id)?.local).toBeUndefined();
    } finally {
      vault.dispose();
    }
  });

  it('跨设备同步不按同名自动认领、仅本机映射隔离、删除本机身份不清空共享绑定且防止名称重建误认', async () => {
    const key = generateDataKey();
    const { vault: vaultA } = await createEnabledVault({ key, deviceId: 'devA' });
    const { vault: vaultB } = await createEnabledVault({ key, deviceId: 'devB' });
    try {
      const storeA = createLoginStore(vaultA);
      const storeB = createLoginStore(vaultB);

      const rowA = storeA.save({ url: 'https://bilibili.com', account: 'bili-user', profile: 'default' });
      storeA.writeLocal(rowA.id, rowA.revision, { status: 'in', confirmedAt: 5000 });

      syncShardsBetween(vaultA, vaultB);

      // 设备 B 收到逻辑身份，但不自动认领同名/默认身份，且不继承本机结论
      const rowB = storeB.list().find((r) => r.id === rowA.id)!;
      expect(rowB.logicalId).toBe(rowA.logicalId);
      expect(rowB.profile).toBe('');
      expect(rowB.local).toBeUndefined();

      // 设备 B 仅本机映射到本地实例 'b-profile'，不影响共享 logicalId
      const mappedB = storeB.save({ id: rowB.id, profile: 'b-profile', localOnly: true });
      expect(mappedB.logicalId).toBe(rowA.logicalId);
      expect(mappedB.profile).toBe('b-profile');

      // 两个不同逻辑身份不能映射到同一个本机实例
      const otherA = storeA.save({ url: 'https://github.com', account: 'octo', profile: 'other-prof' });
      syncShardsBetween(vaultA, vaultB);
      expect(() => storeB.save({ id: otherA.id, profile: 'b-profile', localOnly: true })).toThrow(VaultConflictError);

      // 删除本机身份：保留共享 logicalId，清除本机映射与本机结论，重建同名身份也不会自动认领
      storeA.removeProfile('default');
      const afterRemove = storeA.list().find((r) => r.id === rowA.id)!;
      expect(afterRemove.logicalId).toBe(rowA.logicalId);
      expect(afterRemove.profile).toBe('');
      expect(afterRemove.local).toBeUndefined();

      // 同步到 B 后，B 的共享 logicalId 仍保留
      syncShardsBetween(vaultA, vaultB);
      expect(storeB.list().find((r) => r.id === rowA.id)?.logicalId).toBe(rowA.logicalId);
      expect(storeB.list().find((r) => r.id === rowA.id)?.profile).toBe('b-profile');
    } finally {
      vaultA.dispose();
      vaultB.dispose();
    }
  });

  it('两端离线并发冲突：同账号双绑与两账号争用同站身份均被识别并停用，解决后生成新修订同步', async () => {
    const key = generateDataKey();
    const { vault: vaultA } = await createEnabledVault({ key, deviceId: 'devA' });
    const { vault: vaultB } = await createEnabledVault({ key, deviceId: 'devB' });
    try {
      const storeA = createLoginStore(vaultA);
      const storeB = createLoginStore(vaultB);

      // 1. 同一账号在两端离线分别绑定不同逻辑身份
      const base = storeA.save({ url: 'https://chatgpt.com', account: 'me@example.com' });
      syncShardsBetween(vaultA, vaultB);

      storeA.save({ id: base.id, profile: 'prof-a' });
      storeB.save({ id: base.id, profile: 'prof-b' });

      syncShardsBetween(vaultA, vaultB);

      const conflictedA = storeA.list().find((r) => r.id === base.id)!;
      expect(conflictedA.conflict).toBe(true);
      expect(conflictedA.conflictDetails).toBeDefined();
      expect(conflictedA.conflictDetails).toHaveLength(2);
      expect(conflictedA.conflictDetails!.map((d) => d.device)).toEqual(['devA', 'devB']);
      expect(conflictedA.conflictDetails![0]).toMatchObject({ account: 'm*@example.com', profile: 'prof-a', device: 'devA' });
      expect(conflictedA.conflictDetails![1]!.account).toBe('m*@example.com');
      expect(conflictedA.conflictDetails![1]!.profile).toMatch(/^未映射\(/);
      // 冲突项禁止写入检查结果
      storeA.writeLocal(conflictedA.id, conflictedA.revision, { status: 'in' });
      expect(storeA.list().find((r) => r.id === base.id)?.local).toBeUndefined();

      // 在 A 上解决冲突并同步到 B
      const resolvedA = storeA.save({ id: base.id, profile: 'prof-a' });
      expect(resolvedA.conflict).toBe(false);
      expect(resolvedA.conflictDetails).toBeUndefined();
      syncShardsBetween(vaultA, vaultB);
      const resolvedB = storeB.list().find((r) => r.id === base.id)!;
      expect(resolvedB.conflict).toBe(false);
      expect(resolvedB.logicalId).toBe(resolvedA.logicalId);

      // 2. 两账号离线争用同站同一逻辑身份
      const g1 = storeA.save({ url: 'https://linux.do', account: 'u1@example.com', profile: 'shared-p' });
      const g2 = storeA.save({ url: 'https://linux.do', account: 'u2@example.com' });
      syncShardsBetween(vaultA, vaultB);
      // B 映射同一个 logicalId 到本机并离线把 g2 也绑到该本机身份
      storeB.save({ id: g1.id, profile: 'b-shared', localOnly: true });
      // B 先把 g1 解绑再绑 g2？不，直接模拟离线 B 将 g2 绑定到同一 logicalId：
      // 先在 A 侧解绑前，B 直接写入 g2 的声明以模拟离线两账号争用同一 logicalId
      vaultB.putItemInternal(g2.vaultItemId, {
        u: {
          [`loginBind.primary.devB`]: {
            logicalId: g1.logicalId,
            revision: 'rev-contend',
            deviceId: 'devB',
            at: Date.now(),
          },
        },
      });
      syncShardsBetween(vaultA, vaultB);

      const afterContend1 = storeA.list().find((r) => r.id === g1.id)!;
      const afterContend2 = storeA.list().find((r) => r.id === g2.id)!;
      expect(afterContend1.conflict).toBe(true);
      expect(afterContend2.conflict).toBe(true);
      expect(afterContend1.conflictDetails?.slice().sort((a, b) => a.device.localeCompare(b.device))).toEqual([
        { account: 'u*@example.com', profile: 'shared-p', device: 'devA' },
        { account: 'u*@example.com', profile: 'shared-p', device: 'devB' },
      ]);
      expect(afterContend2.conflictDetails).toEqual(afterContend1.conflictDetails);

      // 解绑 g2 解决争用
      storeA.save({ id: g2.id, profile: '' });
      expect(storeA.list().find((r) => r.id === g1.id)?.conflict).toBe(false);
      expect(storeA.list().find((r) => r.id === g1.id)?.conflictDetails).toBeUndefined();
      expect(storeA.list().find((r) => r.id === g2.id)?.conflict).toBe(false);
    } finally {
      vaultA.dispose();
      vaultB.dispose();
    }
  });

  it('受保护内部条目隐藏、不可变规则分片并集与主密码锁定阻止迟到写入', async () => {
    const key = generateDataKey();
    const { vault: vaultA } = await createEnabledVault({ key, deviceId: 'devA' });
    const { vault: vaultB } = await createEnabledVault({ key, deviceId: 'devB' });
    try {
      const storeA = createLoginStore(vaultA);
      const storeB = createLoginStore(vaultB);

      // 分组与规则存储在受保护内部条目，不出现在普通列表/回收站，普通编辑被拒绝
      storeA.saveGroups([{ id: 'g1', name: '常用', sites: ['google', 'github.com'] }]);
      expect(storeA.groups()).toEqual([{ id: 'g1', name: '常用', sites: ['google', 'github.com'] }]);
      expect(vaultA.listItems()).toEqual([]);
      expect(vaultA.getItem(LOGIN_GROUPS_ITEM_ID)).toBeNull();
      expect(() => vaultA.putItem(LOGIN_GROUPS_ITEM_ID, { f: { title: 'hack' } })).toThrow();

      // 规则不可变版本 + 分片并集（双端离线各自基于 v1 追加 v2a / v2b）
      storeA.appendRule('google', { id: 'v1', parent: null, createdAt: 1, checks: ['a'] });
      expect(() => storeA.appendRule('google', { id: 'v1', parent: null, createdAt: 1, checks: ['mutated'] })).toThrow(
        VaultConflictError,
      );
      syncShardsBetween(vaultA, vaultB);

      storeA.appendRule('google', { id: 'v2a', parent: 'v1', createdAt: 2, checks: ['a2'] });
      storeB.appendRule('google', { id: 'v2b', parent: 'v1', createdAt: 3, checks: ['b2'] });
      syncShardsBetween(vaultA, vaultB);

      expect(storeA.rules('google').map((v) => v.id)).toEqual(['v1', 'v2a', 'v2b']);
      expect(storeB.rules('google').map((v) => v.id)).toEqual(['v1', 'v2a', 'v2b']);

      // 锁定后隐藏所有详情并拒绝迟到写入
      const row = storeA.save({ url: 'https://github.com', account: 'alice', profile: 'default' });
      await vaultA.setMaster('secret-master-123', { current: undefined });
      expect(vaultA.isLocked()).toBe(true);
      expect(storeA.list()).toEqual([]);
      expect(storeA.groups()).toEqual([]);
      expect(storeA.rules('google')).toEqual([]);
      expect(() => storeA.writeLocal(row.id, row.revision, { status: 'in' })).toThrow(VaultLockedError);
      expect(() => storeA.save({ url: 'https://x.com', account: 'bob' })).toThrow(VaultLockedError);
      expect(() => storeA.appendRule('google', { id: 'v3', parent: 'v2a' })).toThrow(VaultLockedError);

      // 解锁后恢复可见，且锁定期间被拒绝的写入未污染数据
      await vaultA.unlock('secret-master-123');
      const unlockedRow = storeA.list().find((r) => r.id === row.id)!;
      expect(unlockedRow.local).toBeUndefined();
    } finally {
      vaultA.dispose();
      vaultB.dispose();
    }
  });

  it('旧记录迁移：试算、备份、事务导入、占位跳过、待确认追踪与幂等重跑', async () => {
    const dir = mkTempDir();
    const { vault } = await createEnabledVault({ dir: path.join(dir, 'vault') });
    try {
      const store = createLoginStore(vault);
      // 预先存在一条未绑定的 vault 账号行
      const existing = store.save({ url: 'https://github.com', account: 'alice@example.com' });

      const legacyFile = path.join(dir, 'keep-login.json');
      fs.writeFileSync(
        legacyFile,
        JSON.stringify({
          groups: [{ id: 'grp-1', name: '工作', sites: ['github.com', 'linux.do'] }],
          items: [
            // 1. 匹配已有行 -> 合并并保留映射，不迁移 cookie/lastResult
            {
              id: 'leg-1',
              url: 'https://github.com',
              account: 'alice@example.com',
              profile: 'work',
              source: 'manual',
              enabled: true,
              lastResult: 'ok',
              cookieExpiresAt: Date.now() + 999999,
            },
            // 2. 新手动账号 -> 导入
            {
              id: 'leg-2',
              url: 'https://linux.do',
              account: 'bob@example.com',
              profile: 'default',
              source: 'manual',
              enabled: false,
              alias: 'LinuxDo 小号',
            },
            // 3. 纯社交占位项 -> 跳过
            {
              id: 'social:bilibili:default',
              url: 'https://www.bilibili.com',
              profile: 'default',
              source: 'social',
              enabled: true,
            },
            // 4. 有用户痕迹但缺账号的社交项 -> 待确认，不生成主账号
            {
              id: 'social:zhihu:default',
              url: 'https://www.zhihu.com',
              profile: 'default',
              source: 'social',
              enabled: false,
              alias: '我的知乎',
            },
          ],
        }),
      );

      // 先试算（不修改库）
      const dryReport = await store.migrate(legacyFile, ['default', 'work'], [], { dryRun: true });
      expect(dryReport.dryRun).toBe(true);
      expect(dryReport.total).toBe(4);
      expect(dryReport.merged).toBe(1);
      expect(dryReport.imported).toBe(1);
      expect(dryReport.skipped).toBe(1);
      expect(dryReport.pending).toHaveLength(1);
      expect(dryReport.pending[0]!.sourceId).toBe('social:zhihu:default');
      expect(store.list()).toHaveLength(1);

      expect(store.migrationReport()).toBeNull();

      // 正式迁移（含备份与事务）
      const backupDir = path.join(dir, 'mig-backups');
      const report = await store.migrate(legacyFile, ['default', 'work'], [], { backupDir });
      expect(report.dryRun).toBe(false);
      expect(report.backup?.vaultBackupPath && fs.existsSync(report.backup.vaultBackupPath)).toBe(true);
      expect(report.backup?.legacyBackupPath && fs.existsSync(report.backup.legacyBackupPath)).toBe(true);
      expect(report.verified.ok).toBe(true);

      // migrationReport 返回脱敏后的试算统计和待确认，不含备份路径
      const savedReport = store.migrationReport();
      expect(savedReport).not.toBeNull();
      expect(savedReport!.backup).toBeUndefined();
      expect(savedReport!.total).toBe(4);
      expect(savedReport!.merged).toBe(1);
      expect(savedReport!.imported).toBe(1);
      expect(savedReport!.skipped).toBe(1);
      expect(savedReport!.pending).toHaveLength(1);

      const rowsAfter = store.list();
      expect(rowsAfter).toHaveLength(2);
      const mergedRow = rowsAfter.find((r) => r.id === existing.id)!;
      expect(mergedRow.profile).toBe('work');
      expect(mergedRow.local).toBeUndefined(); // 不继承历史在线结论
      const importedRow = rowsAfter.find((r) => r.siteId === 'linux.do')!;
      expect(importedRow.account).toBe('bob@example.com');
      expect(importedRow.profile).toBe('default');
      expect(importedRow.paused).toBe(true);
      expect(store.groups()).toEqual([{ id: 'grp-1', name: '工作', sites: ['github.com', 'linux.do'] }]);

      // 版本通过后再调用 migrate：不再读取旧文件（即使旧文件已损坏），也不重复创建备份
      const backupFilesBefore = fs.readdirSync(backupDir);
      fs.writeFileSync(legacyFile, '{corrupted json');
      const rerun = await store.migrate(legacyFile, ['default', 'work'], [], { backupDir });
      expect(rerun.backup).toBeUndefined();
      expect(fs.readdirSync(backupDir)).toEqual(backupFilesBefore);
      expect(store.list()).toHaveLength(2);
    } finally {
      vault.dispose();
    }
  });

  it('无旧文件时初始化已有账号所有行的显式 profile、禁止同名重认已有 logicalId、故障时整事务回退', async () => {
    const dir = mkTempDir();
    const { vault } = await createEnabledVault({ dir: path.join(dir, 'vault') });
    try {
      const store = createLoginStore(vault);
      // 通过 internal 模拟升级前库中已有：多行账号带显式 profile、旧单账号带 login.profile、跨机同步行已有 logicalId 且残留旧名
      vault.putItemInternal('legacy-multi', {
        f: { title: 'Google 组' },
        t: { login: 1 },
        p: { 'login.url': ['https://accounts.google.com'] },
        u: {
          'accounts.r1': { alias: 'A', account: 'a@gmail.com', url: '', profile: 'work', fields: [], order: 0 },
          'accounts.r2': { alias: 'B', account: 'b@gmail.com', url: '', profile: 'personal', fields: [], order: 1 },
          'accounts.r3': {
            alias: '跨机已有',
            account: 'c@gmail.com',
            url: '',
            profile: 'default',
            logicalId: 'remote-lid-1',
            fields: [],
            order: 2,
          },
        },
      });
      vault.putItemInternal('legacy-single', {
        f: { title: 'GitHub' },
        t: { login: 1 },
        p: { 'login.url': ['https://github.com'], 'login.username': 'octo', 'login.profile': 'work' },
      });

      const nonExistentFile = path.join(dir, 'does-not-exist.json');
      const dry = await store.migrate(nonExistentFile, ['work', 'personal', 'default'], [], { dryRun: true });
      expect(dry.total).toBe(3); // r1, r2, legacy-single（r3 已有 logicalId 不按同名认领）
      expect(dry.merged).toBe(3);
      expect(dry.pending).toHaveLength(0);

      // 故障回退：事务中途抛错，库状态与 migrationReport 必须完全回滚
      const origPutInternal = vault.putItemInternal.bind(vault);
      let callCount = 0;
      vault.putItemInternal = ((...args: Parameters<typeof vault.putItemInternal>) => {
        callCount++;
        if (callCount === 2) throw new Error('injected-migration-failure');
        return origPutInternal(...args);
      }) as typeof vault.putItemInternal;

      await expect(
        store.migrate(nonExistentFile, ['work', 'personal', 'default'], [], { backupDir: path.join(dir, 'fail-bak') }),
      ).rejects.toThrow('injected-migration-failure');
      vault.putItemInternal = origPutInternal;

      expect(store.migrationReport()).toBeNull();
      expect(store.list().find((r) => r.id === 'legacy-multi:r1')?.profile).toBe('');

      // 恢复正常后执行无旧文件迁移
      const okReport = await store.migrate(nonExistentFile, ['work', 'personal', 'default'], [], {
        backupDir: path.join(dir, 'ok-bak'),
      });
      expect(okReport.merged).toBe(3);
      expect(store.migrationReport()?.merged).toBe(3);
      expect(store.migrationReport()?.backup).toBeUndefined();

      const rows = store.list();
      const r1 = rows.find((r) => r.id === 'legacy-multi:r1')!;
      const r2 = rows.find((r) => r.id === 'legacy-multi:r2')!;
      const r3 = rows.find((r) => r.id === 'legacy-multi:r3')!;
      const single = rows.find((r) => r.id === 'legacy-single:primary')!;
      expect(r1.profile).toBe('work');
      expect(r1.logicalId).not.toBe('');
      expect(r2.profile).toBe('personal');
      expect(r2.logicalId).not.toBe('');
      expect(single.profile).toBe('work');
      expect(single.logicalId).toBe(r1.logicalId); // 不同站复用同一逻辑身份
      // 跨机已有 logicalId 不得按同名自动配对
      expect(r3.logicalId).toBe('remote-lid-1');
      expect(r3.profile).toBe('');
    } finally {
      vault.dispose();
    }
  });

  it('普通账号组编辑/新增（仅传 profile 不传 logicalId）正确本机绑定、排序别名不重绑、跨机不按旧名配对与 UI 参数 round-trip', async () => {
    const key = generateDataKey();
    const { vault: vaultA } = await createEnabledVault({ key, deviceId: 'devA' });
    const { vault: vaultB } = await createEnabledVault({ key, deviceId: 'devB' });
    try {
      const storeA = createLoginStore(vaultA);
      const storeB = createLoginStore(vaultB);

      // 1. 普通账号组新增（只传 profile，不传 logicalId）
      const saved = vaultA.putItem('ui-group', {
        f: { title: 'Google 组' },
        t: { login: 1 },
        p: { 'login.url': ['https://accounts.google.com'] },
        u: {
          'accounts.r1': {
            alias: '主号',
            account: 'main@gmail.com',
            url: '',
            profile: 'work',
            fields: [{ key: '备注', value: '常用' }],
            order: 0,
          },
        },
      });

      const uiRow1 = saved.ui['accounts.r1'] as Record<string, unknown>;
      expect(uiRow1.profile).toBe('work');
      expect(typeof uiRow1.logicalId).toBe('string');
      expect(uiRow1.logicalId).not.toBe('');

      const loginRow1 = storeA.list().find((r) => r.id === 'ui-group:r1')!;
      expect(loginRow1.profile).toBe('work');
      expect(loginRow1.logicalId).toBe(uiRow1.logicalId);
      storeA.writeLocal(loginRow1.id, loginRow1.revision, { status: 'in', confirmedAt: 777 });

      // 底层 wire 中绝不写入本机 profile 名
      const wire = vaultA.databaseForSnapshot!.exportItemsByIds(['ui-group'])[0]!;
      expect((wire.u?.['accounts.r1']?.[0] as Record<string, unknown>)?.profile).toBe('');

      // 2. 普通 UI round-trip 仅改排序与别名（回传 profile:'work' 且不传 logicalId）：不重绑、不改 revision、不作废 local
      vaultA.putItem('ui-group', {
        u: {
          'accounts.r1': {
            alias: '主号改名',
            account: 'main@gmail.com',
            url: '',
            profile: 'work',
            fields: [{ key: '备注', value: '常用' }],
            order: 5,
          },
        },
      });
      const afterReorderA = storeA.list().find((r) => r.id === 'ui-group:r1')!;
      expect(afterReorderA.logicalId).toBe(loginRow1.logicalId);
      expect(afterReorderA.profile).toBe('work');
      expect(afterReorderA.revision).toBe(loginRow1.revision);
      expect(afterReorderA.local).toEqual({ status: 'in', confirmedAt: 777 });

      // 3. 同站另一行尝试通过普通编辑绑定同一个 profile -> 拒绝
      expect(() =>
        vaultA.putItem('ui-group', {
          u: {
            'accounts.r2': {
              alias: '冲突号',
              account: 'dup@gmail.com',
              url: '',
              profile: 'work',
              fields: [],
              order: 1,
            },
          },
        }),
      ).toThrow(VaultConflictError);

      // 4. 同步到设备 B：即使 B 本机也有 'work' 身份，绝不自动按名称配对
      storeB.save({ url: 'https://github.com', account: 'b-octo', profile: 'work' });
      syncShardsBetween(vaultA, vaultB);

      const viewB = vaultB.getItem('ui-group')!;
      const uiRowB = viewB.ui['accounts.r1'] as Record<string, unknown>;
      expect(uiRowB.logicalId).toBe(loginRow1.logicalId);
      expect(uiRowB.profile).toBe('');
      expect(storeB.list().find((r) => r.id === 'ui-group:r1')?.profile).toBe('');

      // 设备 B UI round-trip 仅改别名（回传 profile:'' 且不传 logicalId）：不解绑共享 logicalId
      vaultB.putItem('ui-group', {
        u: {
          'accounts.r1': {
            alias: 'B端别名',
            account: 'main@gmail.com',
            url: '',
            profile: '',
            fields: [{ key: '备注', value: '常用' }],
            order: 2,
          },
        },
      });
      const afterRenameB = storeB.list().find((r) => r.id === 'ui-group:r1')!;
      expect(afterRenameB.logicalId).toBe(loginRow1.logicalId);
      expect(afterRenameB.profile).toBe('');
    } finally {
      vaultA.dispose();
      vaultB.dispose();
    }
  });

  it('VaultService 快照恢复生命周期：previewRemoteDiff、暂停期间阻断写入与重启保持、二次 pauseForRestore 回退与 abortRestore 恢复旧密钥', async () => {
    const dir = mkTempDir();
    const key1 = generateDataKey();
    const key2 = generateDataKey();
    const keystore = new MemoryVaultKeystore(key1);
    let remotePutCount = 0;

    // 构造模拟远端仓库（含 1 条与本地修改不同的条目 + 1 条仅远端条目）
    const remoteItemsByShard = new Map<string, Buffer>();
    const makeService = (withRemote: boolean) =>
      new VaultService({
        dir: () => dir,
        keystore,
        deviceId: 'targetDev',
        autoDiscover: false,
        intervalMs: 0,
        snapshotIntervalMs: 0,
        debounceMs: 60_000,
        ...(withRemote
          ? {
              getToken: async () => 'fake-token',
              fetch: (async (input: string | URL | Request, init?: RequestInit) => {
                const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
                const method = (init?.method ?? 'GET').toUpperCase();
                if (method === 'PUT' || method === 'POST' || method === 'DELETE') {
                  remotePutCount++;
                }
                if (url.endsWith('/user')) {
                  return new Response(JSON.stringify({ login: 'tester' }), { status: 200 });
                }
                if (url.endsWith('/repos/tester/cosyee-vault')) {
                  return new Response(JSON.stringify({ full_name: 'tester/cosyee-vault', private: true }), { status: 200 });
                }
                if (url.endsWith('/repos/tester/cosyee-vault/contents')) {
                  const entries = [...remoteItemsByShard.keys()].map((name) => ({
                    name,
                    path: name,
                    sha: `sha-${name}`,
                    type: 'file',
                  }));
                  return new Response(JSON.stringify(entries), { status: 200 });
                }
                for (const [name, buf] of remoteItemsByShard) {
                  if (url.endsWith(`/contents/${name}`)) {
                    return new Response(
                      JSON.stringify({
                        type: 'file',
                        name,
                        path: name,
                        sha: `sha-${name}`,
                        content: buf.toString('base64'),
                        encoding: 'base64',
                      }),
                      { status: 200 },
                    );
                  }
                }
                return new Response('not found', { status: 404 });
              }) as typeof globalThis.fetch,
            }
          : {}),
      });

    // 1. 未配置远端时 previewRemoteDiff 返回空差异
    const vaultNoRemote = makeService(false);
    await vaultNoRemote.start();
    try {
      const store = createLoginStore(vaultNoRemote);
      const row = store.save({ url: 'https://github.com', account: 'alice', profile: 'default' });
      store.writeLocal(row.id, row.revision, { status: 'in', confirmedAt: 9999 });
      vaultNoRemote.databaseForSnapshot!.markFileSyncOk('types', 'old-sha-1', new Date().toISOString());

      const emptyDiff = await vaultNoRemote.previewRemoteDiff();
      expect(emptyDiff).toMatchObject({ localOnlyItems: 0, remoteOnlyItems: 0, modifiedItems: 0 });

      const ctx = vaultNoRemote.getSnapshotContext();
      expect(ctx).not.toBeNull();
      expect(ctx!.deviceId).toBe('targetDev');

      // 准备一份用 key2 加密的跨机快照库副本，模拟整库替换后再用恢复码（key2）重开
      const snapSrc = await createEnabledVault({ key: key2, deviceId: 'otherDev' });
      const snapDbCopy = path.join(dir, 'snap-key2.db');
      try {
        snapSrc.vault.putItem('snap-item', { f: { title: '来自快照' }, t: { note: 1 } });
        snapSrc.vault.backupDbTo(snapDbCopy);
      } finally {
        snapSrc.vault.dispose();
      }

      // 备份原库以便验证回退
      const rollbackCopy = path.join(dir, 'vault-orig.db');
      vaultNoRemote.backupDbTo(rollbackCopy);

      // 暂停进入恢复锁，并发非回退暂停应拒绝
      await vaultNoRemote.pauseForRestore({ reason: 'test-restore', offlineReview: true });
      expect(vaultNoRemote.databaseForSnapshot).toBeNull();
      expect(vaultNoRemote.isRestorePaused()).toBe(true);
      await expect(vaultNoRemote.pauseForRestore({ reason: 'dup' })).rejects.toThrow();

      // 切换为 key2 加密的快照库文件并重开（离线复核态）：保留目标设备 ID、清游标、失效本机映射
      fs.copyFileSync(snapDbCopy, path.join(dir, 'vault.db'));
      await vaultNoRemote.reopenAfterRestore({
        targetDeviceId: 'targetDev',
        sourceDeviceId: 'otherDev',
        crossDevice: true,
        resetSyncCursors: true,
        invalidateLocalMappings: true,
        keepSyncPaused: true,
        key: key2,
      });

      expect(vaultNoRemote.getDeviceId()).toBe('targetDev');
      expect(vaultNoRemote.isRestorePaused()).toBe(true);
      const typesSync = vaultNoRemote.databaseForSnapshot!.getSyncFile('types');
      expect(typesSync.remoteSha).toBeNull();
      expect(typesSync.dirty).toBe(false);

      // 离线复核暂停期间：写入与检查写入均被阻断
      expect(() => vaultNoRemote.putItem('blocked', { f: { title: 'x' } })).toThrow();
      expect(() => store.save({ url: 'https://x.com', account: 'u' })).toThrow();
      expect(() => store.writeLocal(row.id, row.revision, { status: 'in' })).toThrow();

      // 模拟进程重启：重启后仍保持离线复核暂停态，不自动同步或放开写入
      vaultNoRemote.dispose();
      const restarted = makeService(false);
      await restarted.start();
      try {
        expect(restarted.isRestorePaused()).toBe(true);
        expect(() => restarted.putItem('blocked-after-restart', { f: { title: 'y' } })).toThrow();

        // 离线复核期间允许二次 pauseForRestore(allowReenterForRollback: true) 做回退
        await expect(restarted.pauseForRestore({ reason: 'not-allowed' })).rejects.toThrow();
        await restarted.pauseForRestore({ reason: 'rollback', allowReenterForRollback: true });
        expect(restarted.databaseForSnapshot).toBeNull();

        // 还原原库文件并 abortRestore(restoreKey: key1) 恢复旧密钥与原库
        fs.copyFileSync(rollbackCopy, path.join(dir, 'vault.db'));
        await restarted.abortRestore({ restoreKey: key1 });
        expect(restarted.isRestorePaused()).toBe(false);
        expect((await keystore.load())?.equals(key1)).toBe(true);
        expect(restarted.getItem(row.vaultItemId)).not.toBeNull();
        // 恢复后可正常写入
        restarted.putItem('after-abort-ok', { f: { title: 'ok' }, t: { note: 1 } });
      } finally {
        restarted.dispose();
      }
    } finally {
      vaultNoRemote.dispose();
    }

    // 2. 配置远端时 previewRemoteDiff 只读返回实际分片差异
    const vaultWithRemote = makeService(true);
    await vaultWithRemote.start();
    try {
      const localOnly = vaultWithRemote.putItem('item-local-only', { f: { title: '仅本地' }, t: { note: 1 } });
      const shared = vaultWithRemote.putItem('item-modified', { f: { title: '本地版本' }, t: { note: 1 } });
      const db = vaultWithRemote.databaseForSnapshot!;
      const sharedWire = db.exportItemsByIds([shared.id])[0]!;
      const remoteModifiedWire = structuredClone(sharedWire);
      remoteModifiedWire.f.title = ['远端修改版', '9999999999999-0001-remote'];
      const remoteOnlyWire = structuredClone(sharedWire);
      remoteOnlyWire.id = 'item-remote-only';
      remoteOnlyWire.f.title = ['仅远端', '9999999999999-0002-remote'];

      const shardName = `${shardFileName(db.getItemShard(shared.id))}.json`;
      const shardBase = shardName.slice(0, -'.json'.length);
      remoteItemsByShard.set(
        shardName,
        Buffer.from(
          JSON.stringify(
            encryptRemoteEnvelope(key1, shardBase, { schema: 2, items: [remoteModifiedWire, remoteOnlyWire] }),
          ),
          'utf8',
        ),
      );

      const diff = await vaultWithRemote.previewRemoteDiff();
      expect(diff).not.toBeNull();
      // 本地还有之前测试留下的条目，均属于 localOnlyItems
      expect(diff!.localOnlyItems).toBeGreaterThanOrEqual(1);
      expect(diff!.remoteOnlyItems).toBe(1);
      expect(diff!.modifiedItems).toBe(1);
      expect(remotePutCount).toBe(0); // 严格只读，未向远端写任何内容
      expect(vaultWithRemote.getItem(localOnly.id)).not.toBeNull();
      expect(vaultWithRemote.getItem('item-remote-only')).toBeNull(); // 未污染本地库
    } finally {
      vaultWithRemote.dispose();
    }

    // 3. reopenAfterRestore 建库/元数据失败时不覆盖 keystore 且关闭临时库；远端配置存在但查询失败时不冒充零差异
    const failVaultDir = mkTempDir();
    const failKeystore = new MemoryVaultKeystore(key1);
    let failKeystoreSaveCalls = 0;
    let throwOnKeystoreSave = false;
    const origFailSave = failKeystore.save.bind(failKeystore);
    failKeystore.save = async (k: Buffer) => {
      failKeystoreSaveCalls++;
      if (throwOnKeystoreSave) {
        throw new Error('模拟 keystore 写入失败');
      }
      await origFailSave(k);
    };
    const vaultReopenFail = new VaultService({
      dir: () => failVaultDir,
      keystore: failKeystore,
      deviceId: 'targetDev',
      autoDiscover: false,
      intervalMs: 0,
      snapshotIntervalMs: 0,
      debounceMs: 60_000,
    });
    await vaultReopenFail.start();
    try {
      vaultReopenFail.putItem('orig-item', { f: { title: '原库条目' }, t: { note: 1 } });
      const origCopy = path.join(failVaultDir, 'orig-copy.db');
      vaultReopenFail.backupDbTo(origCopy);

      // 准备一份用 key2 加密的合法库副本
      const key2Src = await createEnabledVault({ key: key2, deviceId: 'otherDev' });
      const key2Copy = path.join(failVaultDir, 'key2-copy.db');
      try {
        key2Src.vault.putItem('snap-item', { f: { title: '新库条目' }, t: { note: 1 } });
        key2Src.vault.backupDbTo(key2Copy);
      } finally {
        key2Src.vault.dispose();
      }

      await vaultReopenFail.pauseForRestore({ reason: 'test-reopen-fail', offlineReview: true });

      // 3a. 写入损坏数据库文件，模拟用新密钥打开失败：keystore.save 不得提前触发，且原密钥保持不变
      fs.writeFileSync(path.join(failVaultDir, 'vault.db'), Buffer.from('not-a-valid-sqlite-db'));
      await expect(
        vaultReopenFail.reopenAfterRestore({
          targetDeviceId: 'targetDev',
          crossDevice: true,
          resetSyncCursors: true,
          invalidateLocalMappings: true,
          keepSyncPaused: true,
          key: key2,
        }),
      ).rejects.toThrow();
      expect(failKeystoreSaveCalls).toBe(0);
      expect((await failKeystore.load())?.equals(key1)).toBe(true);

      // 3b. 合法数据库但 keystore.save 抛错：必须关闭新打开的 db 句柄（Windows 下可立即替换文件），且原库可回退
      fs.copyFileSync(key2Copy, path.join(failVaultDir, 'vault.db'));
      throwOnKeystoreSave = true;
      await expect(
        vaultReopenFail.reopenAfterRestore({
          targetDeviceId: 'targetDev',
          crossDevice: true,
          resetSyncCursors: true,
          invalidateLocalMappings: true,
          keepSyncPaused: true,
          key: key2,
        }),
      ).rejects.toThrow(/keystore 写入失败/);
      throwOnKeystoreSave = false;
      expect(vaultReopenFail.databaseForSnapshot).toBeNull();

      // 恢复原库并 abortRestore 仍可正常回到 key1
      fs.copyFileSync(origCopy, path.join(failVaultDir, 'vault.db'));
      await vaultReopenFail.abortRestore({ restoreKey: key1 });
      expect(vaultReopenFail.getItem('orig-item')).not.toBeNull();
    } finally {
      vaultReopenFail.dispose();
    }

    // 远端配置存在但 GitHub 账号查询失败时，previewRemoteDiff 必须抛错，不能返回 0 差异
    const vaultRemoteFail = new VaultService({
      dir: () => dir,
      keystore,
      deviceId: 'targetDev',
      autoDiscover: false,
      intervalMs: 0,
      snapshotIntervalMs: 0,
      debounceMs: 60_000,
      getToken: async () => 'fake-token',
      fetch: (async () => new Response('unauthorized', { status: 401 })) as typeof globalThis.fetch,
    });
    await vaultRemoteFail.start();
    try {
      await expect(vaultRemoteFail.previewRemoteDiff()).rejects.toThrow();
    } finally {
      vaultRemoteFail.dispose();
    }
  });
});
