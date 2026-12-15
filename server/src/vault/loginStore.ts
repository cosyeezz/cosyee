// 登录态账号绑定数据层：统一管理账号行、逻辑身份与本机身份映射、并发冲突检测、受保护规则版本与旧数据迁移
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { KeepLoginGroup } from '@cosyee/shared';
import { HttpError } from '../workspaces.js';
import {
  ACCOUNT_UI_PREFIX,
  isValidAccountRowId,
  sanitizeAccountUiValue,
  type AccountRowUiView,
} from './accountGroup.js';
import { VaultConflictError, type VaultItemView } from './db.js';
import {
  INTERNAL_TYPE_KEY,
  LOGIN_BIND_UI_PREFIX,
  LOGIN_LOCAL_KEY,
  isInternalVaultItem,
  normalizeSiteId,
  pickFirstHttpUrl,
} from './loginSites.js';
import { canonicalJson } from './merge.js';
import { VaultLockedError } from './routes.js';
import type { VaultService } from './service.js';

export const LOGIN_GROUPS_ITEM_ID = '__internal:login-groups';
export const LOGIN_RULE_ITEM_PREFIX = '__internal:login-rule:';
export const LOGIN_PROFILE_MAP_META_KEY = 'login_profile_map';
export const LOGIN_MIGRATION_META_KEY = 'login_migration_state';
const LOGIN_META_PRIMARY_KEY = 'loginMeta.primary';
const LOGIN_MIGRATION_VERSION = 1;

export interface LoginConflictDetail {
  account: string;
  profile: string;
  device: string;
}

export interface LoginRow {
  id: string;
  vaultItemId: string;
  rowId: string;
  siteId: string;
  url: string;
  account: string;
  profile: string;
  logicalId: string;
  revision: string;
  conflict: boolean;
  conflictDetails?: LoginConflictDetail[];
  paused: boolean;
  verifiedId?: string;
  local?: Record<string, unknown>;
  name?: string;
}

export interface LoginSaveInput {
  id?: string;
  url?: string;
  account?: string;
  profile?: string;
  localOnly?: boolean;
  paused?: boolean;
  verifiedId?: string;
  name?: string;
}

export interface LoginMigrateOptions {
  dryRun?: boolean;
  backupDir?: string;
}

export type LoginMigrationPendingItem = {
  sourceId: string;
  source: string;
  siteId: string;
  url: string;
  account: string;
  profile: string;
  reason: string;
};

export type LoginMigrationReport = {
  version: number;
  dryRun: boolean;
  total: number;
  merged: number;
  imported: number;
  skipped: number;
  pending: LoginMigrationPendingItem[];
  groups: number;
  backup?: {
    vaultBackupPath?: string;
    legacyBackupPath?: string;
  };
  verified: {
    ok: boolean;
    accountCount: number;
    groupCount: number;
    pendingCount: number;
    conflictCount: number;
  };
}

export interface LoginStore {
  list(): LoginRow[];
  save(input: LoginSaveInput): LoginRow;
  writeLocal(id: string, revision: string, local: Record<string, unknown>): void;
  removeProfile(profile: string): void;
  groups(): KeepLoginGroup[];
  saveGroups(groups: KeepLoginGroup[]): KeepLoginGroup[];
  migrate(file: string, profiles: string[], mail?: unknown[], opts?: LoginMigrateOptions): Promise<LoginMigrationReport>;
  migrationReport(): LoginMigrationReport | null;
  rules(siteId: string): Record<string, unknown>[];
  appendRule(siteId: string, version: Record<string, unknown>): void;
}

interface BindingClaim {
  logicalId: string;
  revision: string;
  deviceId: string;
  at: number;
}

interface PrimaryLoginMeta {
  logicalId?: string;
  revision?: string;
  paused?: boolean;
  verifiedId?: string;
}

interface RawAccountEntry {
  vaultItem: VaultItemView;
  rowId: string;
  isLegacyPrimary: boolean;
  siteId: string;
  url: string;
  account: string;
  paused: boolean;
  verifiedId: string;
  name: string;
  baseLogicalId: string;
  baseRevision: string;
  legacyProfile: string;
  claims: BindingClaim[];
  local?: Record<string, unknown>;
}

interface LegacyKeepLoginEntry {
  id: string;
  url: string;
  account: string;
  profile: string;
  source: string;
  name: string;
  alias: string;
  vaultItemId: string;
  enabled: boolean;
  lastCheckAt?: number;
  lastResult?: string;
  hasProfileNote: boolean;
}

interface LegacyMailEntry {
  id: string;
  email: string;
  webLoginUrl: string;
  keepLogin: boolean;
  profile: string;
}

interface MigrationStateMeta {
  version: number;
  migratedAt: string;
  sourceMap: Record<string, string>;
  report?: LoginMigrationReport;
}

function sanitizeMigrationReport(report: LoginMigrationReport): LoginMigrationReport {
  return {
    version: report.version,
    dryRun: Boolean(report.dryRun),
    total: report.total,
    merged: report.merged,
    imported: report.imported,
    skipped: report.skipped,
    pending: report.pending.map((p) => ({
      sourceId: p.sourceId,
      source: p.source,
      siteId: p.siteId,
      url: p.url,
      account: p.account,
      profile: p.profile,
      reason: p.reason,
    })),
    groups: report.groups,
    verified: {
      ok: Boolean(report.verified.ok),
      accountCount: report.verified.accountCount,
      groupCount: report.verified.groupCount,
      pendingCount: report.verified.pendingCount,
      conflictCount: report.verified.conflictCount,
    },
  };
}

function protectSensitivePath(targetPath: string, mode: number): void {
  try {
    fs.chmodSync(targetPath, mode);
  } catch {
    // 部分文件系统（如 Windows 非 POSIX 权限模型）忽略 chmod 失败
  }
}

function makeLoginRowId(vaultItemId: string, rowId: string): string {
  return `${vaultItemId}:${rowId}`;
}

function splitLoginRowId(id: string): { vaultItemId: string; rowId: string } | null {
  const idx = id.lastIndexOf(':');
  if (idx <= 0 || idx === id.length - 1) return null;
  const vaultItemId = id.slice(0, idx);
  const rowId = id.slice(idx + 1);
  if (!vaultItemId || !isValidAccountRowId(rowId)) return null;
  return { vaultItemId, rowId };
}

function nextRevisionToken(): string {
  return `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

function maskConflictAccount(raw: string): string {
  const s = raw.trim();
  if (!s) return '';
  const at = s.indexOf('@');
  if (at > 0 && at < s.length - 1) {
    const local = s.slice(0, at);
    const domain = s.slice(at + 1);
    const maskedLocal = local.length <= 1 ? '*' : local.length === 2 ? `${local[0]}*` : `${local.slice(0, 2)}***`;
    return `${maskedLocal}@${domain}`;
  }
  if (s.length <= 2) return `${s[0]}*`;
  if (s.length <= 4) return `${s[0]}***${s.slice(-1)}`;
  return `${s.slice(0, 2)}***${s.slice(-2)}`;
}

function maskConflictDevice(raw: string): string {
  const s = raw.trim();
  if (!s) return 'unknown';
  if (s.length <= 10) return s;
  return `${s.slice(0, 4)}***${s.slice(-3)}`;
}

function formatConflictProfile(logicalId: string, profileMap: Record<string, string>, fallbackProfile = ''): string {
  const localProf = fallbackProfile.trim() || (logicalId ? (profileMap[logicalId] ?? '').trim() : '');
  if (localProf) return localProf;
  if (logicalId) return `未映射(${logicalId.slice(0, 6)})`;
  return '';
}

function extractHlcDevice(hlc: string | undefined): string {
  if (!hlc) return '';
  const parts = hlc.split('-');
  return parts.length >= 3 ? parts.slice(2).join('-') : '';
}

function parseBindingClaim(raw: unknown): BindingClaim | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.logicalId !== 'string' || !obj.logicalId.trim()) return null;
  return {
    logicalId: obj.logicalId.trim(),
    revision: typeof obj.revision === 'string' ? obj.revision : '',
    deviceId: typeof obj.deviceId === 'string' ? obj.deviceId : '',
    at: typeof obj.at === 'number' && Number.isFinite(obj.at) ? obj.at : 0,
  };
}

function parsePrimaryMeta(raw: unknown): PrimaryLoginMeta {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  return {
    ...(typeof obj.logicalId === 'string' && obj.logicalId ? { logicalId: obj.logicalId } : {}),
    ...(typeof obj.revision === 'string' && obj.revision ? { revision: obj.revision } : {}),
    ...(typeof obj.paused === 'boolean' && obj.paused ? { paused: true } : {}),
    ...(typeof obj.verifiedId === 'string' && obj.verifiedId ? { verifiedId: obj.verifiedId } : {}),
  };
}

function readRowLocal(item: VaultItemView, rowId: string): Record<string, unknown> | undefined {
  const container = item.local?.[LOGIN_LOCAL_KEY];
  if (!container || typeof container !== 'object' || Array.isArray(container)) return undefined;
  const entry = (container as Record<string, unknown>)[rowId];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
  return structuredClone(entry as Record<string, unknown>);
}

function normalizeGroupsInput(raw: unknown): KeepLoginGroup[] {
  if (!Array.isArray(raw)) throw new HttpError(400, '分组列表格式无效');
  const seen = new Set<string>();
  const out: KeepLoginGroup[] = [];
  for (const g of raw) {
    if (!g || typeof g !== 'object' || Array.isArray(g)) continue;
    const obj = g as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    const sites = Array.isArray(obj.sites)
      ? [...new Set(obj.sites.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim()))]
      : [];
    out.push({ id, name, sites });
  }
  return out;
}

function ruleItemId(siteId: string, versionId: string): string {
  return `${LOGIN_RULE_ITEM_PREFIX}${siteId}:${versionId}`;
}

export function createLoginStore(vault: VaultService): LoginStore {
  const isAvailable = (): boolean => vault.isEnabled() && !vault.isLocked();

  const assertUnlocked = (): void => {
    if (!vault.isEnabled()) {
      throw new HttpError(409, '隐私尚未启用');
    }
    if (vault.isLocked()) {
      throw new VaultLockedError();
    }
    if (vault.isRestorePaused()) {
      throw new HttpError(409, '隐私库处于恢复暂停状态，暂不允许写入');
    }
  };

  const readProfileMap = (): Record<string, string> => {
    const db = vault.databaseForSnapshot;
    if (!db) return {};
    const raw = db.getMeta(LOGIN_PROFILE_MAP_META_KEY);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out: Record<string, string> = {};
      for (const [lid, prof] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof lid === 'string' && lid.trim() && typeof prof === 'string' && prof.trim()) {
          out[lid.trim()] = prof.trim();
        }
      }
      return out;
    } catch {
      return {};
    }
  };

  const writeProfileMap = (map: Record<string, string>): void => {
    const db = vault.databaseForSnapshot;
    if (!db) throw new HttpError(409, '隐私尚未启用');
    const cleaned: Record<string, string> = {};
    const seenProfiles = new Set<string>();
    for (const [lid, prof] of Object.entries(map)) {
      const l = lid.trim();
      const p = prof.trim();
      if (!l || !p) continue;
      if (seenProfiles.has(p)) {
        throw new VaultConflictError(null, '本机映射不能让两个逻辑身份指向同一个本机实例');
      }
      seenProfiles.add(p);
      cleaned[l] = p;
    }
    db.setMeta(LOGIN_PROFILE_MAP_META_KEY, JSON.stringify(cleaned));
  };

  const findLogicalIdForProfile = (map: Record<string, string>, profile: string): string | null => {
    for (const [lid, prof] of Object.entries(map)) {
      if (prof === profile) return lid;
    }
    return null;
  };

  const collectRawAccountEntries = (): RawAccountEntry[] => {
    const items = vault.listItems();
    const entries: RawAccountEntry[] = [];

    for (const item of items) {
      if (item.del || item.mergedInto || isInternalVaultItem(item)) continue;
      const groupUrl = pickFirstHttpUrl(item.params['login.url']);
      const accountKeys = Object.keys(item.ui)
        .filter((k) => k.startsWith(ACCOUNT_UI_PREFIX) && item.ui[k] && typeof item.ui[k] === 'object' && !Array.isArray(item.ui[k]))
        .sort();

      if (accountKeys.length > 0) {
        for (const uiKey of accountKeys) {
          const rowId = uiKey.slice(ACCOUNT_UI_PREFIX.length);
          if (!isValidAccountRowId(rowId)) continue;
          const row = sanitizeAccountUiValue(item.ui[uiKey]) as AccountRowUiView;
          const account = (row.account || '').trim();
          const url = (row.url || '').trim() || groupUrl;
          const siteId = normalizeSiteId(url);
          if (!account || !siteId) continue;

          const claimPrefix = `${LOGIN_BIND_UI_PREFIX}${rowId}.`;
          const claims: BindingClaim[] = [];
          for (const [uk, uv] of Object.entries(item.ui)) {
            if (!uk.startsWith(claimPrefix)) continue;
            const parsed = parseBindingClaim(uv);
            if (parsed) {
              if (!parsed.deviceId) parsed.deviceId = uk.slice(claimPrefix.length);
              claims.push(parsed);
            }
          }

          entries.push({
            vaultItem: item,
            rowId,
            isLegacyPrimary: false,
            siteId,
            url,
            account,
            paused: Boolean(row.paused),
            verifiedId: typeof row.verifiedId === 'string' ? row.verifiedId : '',
            name: (row.alias || '').trim() || item.title.trim() || siteId,
            baseLogicalId: typeof row.logicalId === 'string' ? row.logicalId.trim() : '',
            baseRevision: typeof row.revision === 'string' && row.revision ? row.revision : item.updatedHlc || String(item.rev),
            legacyProfile: typeof row.profile === 'string' ? row.profile.trim() : '',
            claims,
            local: readRowLocal(item, rowId),
          });
        }
      } else if (item.types.includes('login')) {
        const account = typeof item.params['login.username'] === 'string' ? item.params['login.username'].trim() : '';
        const siteId = normalizeSiteId(groupUrl);
        if (!account || !siteId) continue;

        const meta = parsePrimaryMeta(item.ui[LOGIN_META_PRIMARY_KEY]);
        const claimPrefix = `${LOGIN_BIND_UI_PREFIX}primary.`;
        const claims: BindingClaim[] = [];
        for (const [uk, uv] of Object.entries(item.ui)) {
          if (!uk.startsWith(claimPrefix)) continue;
          const parsed = parseBindingClaim(uv);
          if (parsed) {
            if (!parsed.deviceId) parsed.deviceId = uk.slice(claimPrefix.length);
            claims.push(parsed);
          }
        }
        const primaryRev =
          meta.revision ||
          (typeof item.ui['loginRev.primary'] === 'string' ? item.ui['loginRev.primary'] : '') ||
          item.updatedHlc ||
          String(item.rev);

        entries.push({
          vaultItem: item,
          rowId: 'primary',
          isLegacyPrimary: true,
          siteId,
          url: groupUrl,
          account,
          paused: Boolean(meta.paused),
          verifiedId: meta.verifiedId ?? '',
          name: item.title.trim() || siteId,
          baseLogicalId: meta.logicalId ?? '',
          baseRevision: primaryRev,
          legacyProfile: typeof item.params['login.profile'] === 'string' ? item.params['login.profile'].trim() : '',
          claims,
          local: readRowLocal(item, 'primary'),
        });
      }
    }
    return entries;
  };

  const buildRows = (): LoginRow[] => {
    const profileMap = readProfileMap();
    const rawEntries = collectRawAccountEntries();
    const entryById = new Map<string, RawAccountEntry>();
    const detailsById = new Map<string, LoginConflictDetail[]>();

    const appendConflictDetails = (rowId: string, items: LoginConflictDetail[]): void => {
      const list = detailsById.get(rowId) ?? [];
      const seen = new Set(list.map((d) => `${d.account}\0${d.profile}\0${d.device}`));
      for (const item of items) {
        const key = `${item.account}\0${item.profile}\0${item.device}`;
        if (seen.has(key)) continue;
        seen.add(key);
        list.push(item);
      }
      detailsById.set(rowId, list);
    };

    const resolveOwnerDevice = (entry: RawAccountEntry | undefined, logicalId: string): string => {
      if (!entry) return '';
      const matchedClaim = entry.claims.find((c) => c.logicalId === logicalId && c.deviceId);
      if (matchedClaim) return matchedClaim.deviceId;
      if (entry.claims[0]?.deviceId) return entry.claims[0].deviceId;
      return extractHlcDevice(entry.vaultItem.updatedHlc) || (vault.getDeviceId() ?? '');
    };

    // 第一阶段：识别「同一账号行并发绑定两个不同逻辑身份」
    const rows: LoginRow[] = rawEntries.map((entry) => {
      const id = makeLoginRowId(entry.vaultItem.id, entry.rowId);
      entryById.set(id, entry);
      const distinctClaimIds = [...new Set(entry.claims.map((c) => c.logicalId))];
      let conflict = false;
      let logicalId = '';
      let revision = entry.baseRevision;

      if (distinctClaimIds.length > 1) {
        conflict = true;
        logicalId = '';
        revision = [entry.baseRevision, ...entry.claims.map((c) => c.revision).sort()].filter(Boolean).join('|');
        const sortedClaims = [...entry.claims].sort(
          (a, b) => a.deviceId.localeCompare(b.deviceId) || a.logicalId.localeCompare(b.logicalId),
        );
        appendConflictDetails(
          id,
          sortedClaims.map((c) => ({
            account: maskConflictAccount(entry.account),
            profile: formatConflictProfile(c.logicalId, profileMap),
            device: maskConflictDevice(c.deviceId),
          })),
        );
      } else if (distinctClaimIds.length === 1) {
        logicalId = distinctClaimIds[0]!;
        const claimRev = entry.claims[0]?.revision ?? '';
        revision = claimRev && claimRev !== entry.baseRevision ? `${entry.baseRevision}|${claimRev}` : entry.baseRevision;
      } else {
        logicalId = entry.baseLogicalId;
      }

      // 严格按本机逻辑身份映射解析 profile，不按同名或默认身份自动认领
      const profile = !conflict && logicalId ? (profileMap[logicalId] ?? '') : '';

      return {
        id,
        vaultItemId: entry.vaultItem.id,
        rowId: entry.rowId,
        siteId: entry.siteId,
        url: entry.url,
        account: entry.account,
        profile,
        logicalId,
        revision,
        conflict,
        paused: entry.paused,
        ...(entry.verifiedId ? { verifiedId: entry.verifiedId } : {}),
        ...(entry.local ? { local: entry.local } : {}),
        ...(entry.name ? { name: entry.name } : {}),
      };
    });

    // 第二阶段：按站点重建有效绑定索引，识别「两个账号争用同站同一逻辑身份」
    const siteLogicalOwners = new Map<string, LoginRow[]>();
    const siteProfileOwners = new Map<string, LoginRow[]>();
    for (const row of rows) {
      if (row.conflict) continue;
      if (row.siteId && row.logicalId) {
        const key = `${row.siteId}\0${row.logicalId}`;
        const list = siteLogicalOwners.get(key) ?? [];
        list.push(row);
        siteLogicalOwners.set(key, list);
      }
      if (row.siteId && row.profile) {
        const key = `${row.siteId}\0${row.profile}`;
        const list = siteProfileOwners.get(key) ?? [];
        list.push(row);
        siteProfileOwners.set(key, list);
      }
    }

    for (const owners of siteLogicalOwners.values()) {
      if (owners.length > 1) {
        const sortedOwners = [...owners].sort((a, b) => a.id.localeCompare(b.id));
        const details: LoginConflictDetail[] = sortedOwners.map((o) => ({
          account: maskConflictAccount(o.account),
          profile: formatConflictProfile(o.logicalId, profileMap, o.profile),
          device: maskConflictDevice(resolveOwnerDevice(entryById.get(o.id), o.logicalId)),
        }));
        for (const r of owners) {
          r.conflict = true;
          appendConflictDetails(r.id, details);
        }
      }
    }
    for (const owners of siteProfileOwners.values()) {
      if (owners.length > 1) {
        const sortedOwners = [...owners].sort((a, b) => a.id.localeCompare(b.id));
        const details: LoginConflictDetail[] = sortedOwners.map((o) => ({
          account: maskConflictAccount(o.account),
          profile: formatConflictProfile(o.logicalId, profileMap, o.profile),
          device: maskConflictDevice(resolveOwnerDevice(entryById.get(o.id), o.logicalId)),
        }));
        for (const r of owners) {
          r.conflict = true;
          appendConflictDetails(r.id, details);
        }
      }
    }

    for (const row of rows) {
      if (row.conflict) {
        const details = detailsById.get(row.id);
        if (details && details.length > 0) {
          row.conflictDetails = details;
        }
      }
    }

    rows.sort((a, b) => a.siteId.localeCompare(b.siteId) || a.id.localeCompare(b.id));
    return rows;
  };

  const list = (): LoginRow[] => {
    if (!isAvailable()) return [];
    return buildRows();
  };

  const clearRowLocalPatch = (item: VaultItemView, rowId: string): Record<string, unknown> => {
    const existing = item.local?.[LOGIN_LOCAL_KEY];
    const nextMap: Record<string, unknown> =
      existing && typeof existing === 'object' && !Array.isArray(existing)
        ? structuredClone(existing as Record<string, unknown>)
        : {};
    delete nextMap[rowId];
    return { [LOGIN_LOCAL_KEY]: Object.keys(nextMap).length > 0 ? nextMap : undefined };
  };

  const save = (input: LoginSaveInput): LoginRow => {
    assertUnlocked();

    // ── 新建账号行 ──
    if (!input.id) {
      if (input.localOnly) {
        throw new HttpError(400, '新建账号不支持仅本机映射');
      }
      const url = (input.url ?? '').trim();
      const account = (input.account ?? '').trim();
      const siteId = normalizeSiteId(url);
      if (!url || !siteId || !account) {
        throw new HttpError(400, '网站与账号为必填项');
      }
      const targetProfile = (input.profile ?? '').trim();
      const name = (input.name ?? '').trim();
      const paused = Boolean(input.paused);
      const verifiedId = (input.verifiedId ?? '').trim();

      const itemId = crypto.randomUUID();
      const rowId = 'primary';
      const deviceId = vault.getDeviceId() || 'local';
      const revision = nextRevisionToken();

      vault.runInTransaction(() => {
        const profileMap = readProfileMap();
        let logicalId = '';
        if (targetProfile) {
          logicalId = findLogicalIdForProfile(profileMap, targetProfile) ?? crypto.randomUUID();
          // 校验同站唯一性
          const existingRows = buildRows();
          for (const other of existingRows) {
            if (other.siteId === siteId && (other.logicalId === logicalId || other.profile === targetProfile)) {
              throw new VaultConflictError(null, `同一网站（${siteId}）的同一浏览器身份已绑定到其他账号`);
            }
          }
          profileMap[logicalId] = targetProfile;
          writeProfileMap(profileMap);
        }

        const uiPatch: Record<string, unknown> = {
          [`${ACCOUNT_UI_PREFIX}${rowId}`]: {
            alias: name,
            account,
            url,
            profile: '',
            fields: [],
            order: 0,
            logicalId,
            revision,
            paused,
            ...(verifiedId ? { verifiedId } : {}),
          },
        };
        if (logicalId) {
          uiPatch[`${LOGIN_BIND_UI_PREFIX}${rowId}.${deviceId}`] = {
            logicalId,
            revision,
            deviceId,
            at: Date.now(),
          };
        }

        vault.putItemInternal(itemId, {
          f: { title: name || siteId },
          t: { login: 1 },
          p: {
            'login.url': [url],
            'login.username': account,
          },
          u: uiPatch,
        });
      });

      const created = buildRows().find((r) => r.id === makeLoginRowId(itemId, rowId));
      if (!created) throw new HttpError(500, '创建账号行失败');
      return created;
    }

    // ── 更新已有账号行 ──
    const parsedId = splitLoginRowId(input.id);
    if (!parsedId) throw new HttpError(400, '账号行 ID 无效');
    const { vaultItemId, rowId } = parsedId;

    const currentRows = buildRows();
    const currentRow = currentRows.find((r) => r.id === input.id);
    if (!currentRow) throw new HttpError(404, '未找到指定账号行');

    const item = vault.getItem(vaultItemId);
    if (!item || item.del || item.mergedInto) throw new HttpError(404, '未找到对应隐私条目');

    // ── 仅修改本机身份映射（不修改共享绑定） ──
    if (input.localOnly) {
      if (currentRow.conflict) {
        throw new VaultConflictError(null, '存在绑定冲突，请先解决冲突后再映射本机身份');
      }
      if (!currentRow.logicalId) {
        throw new HttpError(400, '该账号尚未绑定逻辑身份，无法仅做本机映射');
      }
      const targetProfile = (input.profile ?? '').trim();

      vault.runInTransaction(() => {
        const profileMap = readProfileMap();
        if (!targetProfile) {
          delete profileMap[currentRow.logicalId];
        } else {
          const existingOwner = findLogicalIdForProfile(profileMap, targetProfile);
          if (existingOwner && existingOwner !== currentRow.logicalId) {
            throw new VaultConflictError(null, '本机映射不能让两个逻辑身份指向同一个本机实例');
          }
          for (const other of currentRows) {
            if (other.id === currentRow.id) continue;
            if (other.siteId === currentRow.siteId && other.profile === targetProfile) {
              throw new VaultConflictError(null, `同一网站（${currentRow.siteId}）的该本机身份已绑定到其他账号`);
            }
          }
          profileMap[currentRow.logicalId] = targetProfile;
        }
        writeProfileMap(profileMap);
        // 映射变更后作废旧本机结论
        vault.putItemInternal(
          vaultItemId,
          {},
          { local: clearRowLocalPatch(item, rowId), keepRev: true },
        );
      });

      const updated = buildRows().find((r) => r.id === input.id);
      if (!updated) throw new HttpError(500, '更新本机映射失败');
      return updated;
    }

    // ── 共享字段与绑定更新 ──
    const nextUrl = input.url !== undefined ? input.url.trim() : currentRow.url;
    const nextSiteId = normalizeSiteId(nextUrl);
    const nextAccount = input.account !== undefined ? input.account.trim() : currentRow.account;
    if (!nextUrl || !nextSiteId || !nextAccount) {
      throw new HttpError(400, '网站与账号为必填项');
    }
    const nextPaused = input.paused !== undefined ? Boolean(input.paused) : currentRow.paused;
    const nextVerifiedId =
      input.verifiedId !== undefined ? input.verifiedId.trim() : (currentRow.verifiedId ?? '');
    const nextName = input.name !== undefined ? input.name.trim() : (currentRow.name ?? '');

    const deviceId = vault.getDeviceId() || 'local';
    const claimPrefix = `${LOGIN_BIND_UI_PREFIX}${rowId}.`;

    vault.runInTransaction(() => {
      const profileMap = readProfileMap();
      let nextLogicalId = currentRow.logicalId;
      let bindingChanged = false;

      if (input.profile !== undefined) {
        const targetProfile = input.profile.trim();
        bindingChanged = true;
        if (!targetProfile) {
          nextLogicalId = '';
        } else {
          nextLogicalId = findLogicalIdForProfile(profileMap, targetProfile) ?? crypto.randomUUID();
          profileMap[nextLogicalId] = targetProfile;
        }
      }

      // 校验同站唯一性（换绑或换站点时均需校验）
      if (nextLogicalId) {
        const targetProfile = profileMap[nextLogicalId] ?? '';
        for (const other of currentRows) {
          if (other.id === currentRow.id) continue;
          if (other.siteId !== nextSiteId) continue;
          if (other.logicalId === nextLogicalId || (targetProfile && other.profile === targetProfile)) {
            throw new VaultConflictError(null, `同一网站（${nextSiteId}）的同一浏览器身份已绑定到其他账号`);
          }
        }
      }

      if (input.profile !== undefined && input.profile.trim()) {
        writeProfileMap(profileMap);
      }

      const identityChanged =
        bindingChanged ||
        currentRow.conflict ||
        nextAccount !== currentRow.account ||
        nextUrl !== currentRow.url ||
        nextVerifiedId !== (currentRow.verifiedId ?? '');

      const nextRev = identityChanged ? nextRevisionToken() : currentRow.revision;
      const uiPatch: Record<string, unknown> = {};

      // 若绑定变化或解决冲突：覆盖本机声明并墓碑化其他设备的旧声明
      if (bindingChanged || currentRow.conflict) {
        for (const uk of Object.keys(item.ui)) {
          if (uk.startsWith(claimPrefix)) {
            uiPatch[uk] = null;
          }
        }
        if (nextLogicalId) {
          uiPatch[`${claimPrefix}${deviceId}`] = {
            logicalId: nextLogicalId,
            revision: nextRev,
            deviceId,
            at: Date.now(),
          };
        }
      }

      const uiAccountKey = `${ACCOUNT_UI_PREFIX}${rowId}`;
      const existingAccountRow = item.ui[uiAccountKey];
      const hasAccountRow = Boolean(
        existingAccountRow && typeof existingAccountRow === 'object' && !Array.isArray(existingAccountRow),
      );

      if (hasAccountRow) {
        const prevRow = sanitizeAccountUiValue(existingAccountRow) as AccountRowUiView;
        uiPatch[uiAccountKey] = {
          ...prevRow,
          alias: input.name !== undefined ? nextName : prevRow.alias,
          account: nextAccount,
          url: input.url !== undefined ? nextUrl : prevRow.url,
          profile: '',
          logicalId: nextLogicalId,
          revision: nextRev,
          paused: nextPaused,
          verifiedId: nextVerifiedId,
        };
        vault.putItemInternal(
          vaultItemId,
          { u: uiPatch },
          identityChanged ? { local: clearRowLocalPatch(item, rowId) } : {},
        );
      } else {
        // 旧单账号条目（无 accounts.*）：通过 loginMeta.primary 保存扩展元数据
        uiPatch[LOGIN_META_PRIMARY_KEY] = {
          ...(nextLogicalId ? { logicalId: nextLogicalId } : {}),
          revision: nextRev,
          ...(nextPaused ? { paused: true } : {}),
          ...(nextVerifiedId ? { verifiedId: nextVerifiedId } : {}),
        };
        const pPatch: Record<string, unknown> = {};
        if (input.account !== undefined) pPatch['login.username'] = nextAccount;
        if (input.url !== undefined) pPatch['login.url'] = [nextUrl];
        if ((bindingChanged || currentRow.conflict) && typeof item.params['login.profile'] === 'string' && item.params['login.profile']) {
          pPatch['login.profile'] = '';
        }
        vault.putItemInternal(
          vaultItemId,
          {
            ...(input.name !== undefined ? { f: { title: nextName || nextSiteId } } : {}),
            ...(Object.keys(pPatch).length > 0 ? { p: pPatch } : {}),
            u: uiPatch,
          },
          identityChanged ? { local: clearRowLocalPatch(item, rowId) } : {},
        );
      }
    });

    const updated = buildRows().find((r) => r.id === input.id);
    if (!updated) throw new HttpError(500, '更新账号行失败');
    return updated;
  };

  const writeLocal = (id: string, revision: string, local: Record<string, unknown>): void => {
    assertUnlocked();
    const parsedId = splitLoginRowId(id);
    if (!parsedId) return;
    const currentRow = buildRows().find((r) => r.id === id);
    if (!currentRow || currentRow.conflict || currentRow.revision !== revision) {
      // 修订不匹配、已删除或处于冲突态：静默拒绝迟到写入
      return;
    }
    const item = vault.getItem(parsedId.vaultItemId);
    if (!item || item.del || item.mergedInto) return;

    const existing = item.local?.[LOGIN_LOCAL_KEY];
    const nextMap: Record<string, unknown> =
      existing && typeof existing === 'object' && !Array.isArray(existing)
        ? structuredClone(existing as Record<string, unknown>)
        : {};
    nextMap[parsedId.rowId] = structuredClone(local);

    vault.putItemInternal(
      parsedId.vaultItemId,
      {},
      { local: { [LOGIN_LOCAL_KEY]: nextMap }, keepRev: true },
    );
  };

  const removeProfile = (profile: string): void => {
    const target = profile.trim();
    if (!target) return;
    if (vault.isRestorePaused()) return;
    const db = vault.databaseForSnapshot;
    if (!db) return;

    // 仅清除本机映射与受影响行的本机结论，绝不修改共享账号绑定字段
    const profileMap = readProfileMap();
    const removedLogicalIds = new Set<string>();
    for (const [lid, prof] of Object.entries(profileMap)) {
      if (prof === target) {
        removedLogicalIds.add(lid);
        delete profileMap[lid];
      }
    }
    if (removedLogicalIds.size === 0) return;

    db.runInTransaction(() => {
      writeProfileMap(profileMap);
      if (isAvailable()) {
        const rows = buildRows();
        for (const row of rows) {
          if (!removedLogicalIds.has(row.logicalId)) continue;
          const item = vault.getItem(row.vaultItemId);
          if (!item) continue;
          vault.putItemInternal(
            row.vaultItemId,
            {},
            { local: clearRowLocalPatch(item, row.rowId), keepRev: true },
          );
        }
      }
    });
  };

  const groups = (): KeepLoginGroup[] => {
    if (!isAvailable()) return [];
    const item = vault.getItemInternal(LOGIN_GROUPS_ITEM_ID);
    if (!item || item.del || item.mergedInto) return [];
    const raw = item.ui.groups;
    if (!Array.isArray(raw)) return [];
    try {
      return normalizeGroupsInput(raw);
    } catch {
      return [];
    }
  };

  const saveGroups = (nextGroups: KeepLoginGroup[]): KeepLoginGroup[] => {
    assertUnlocked();
    const normalized = normalizeGroupsInput(nextGroups);
    vault.putItemInternal(LOGIN_GROUPS_ITEM_ID, {
      t: { [INTERNAL_TYPE_KEY]: 1 },
      u: {
        kind: 'login-groups',
        groups: normalized,
      },
    });
    return normalized;
  };

  const rules = (siteId: string): Record<string, unknown>[] => {
    if (!isAvailable()) return [];
    const normalizedSite = siteId.trim();
    if (!normalizedSite) return [];
    const prefix = `${LOGIN_RULE_ITEM_PREFIX}${normalizedSite}:`;
    const items = vault.listItemsInternal({ type: INTERNAL_TYPE_KEY });
    const out: Record<string, unknown>[] = [];
    for (const item of items) {
      if (item.del || item.mergedInto) continue;
      if (!item.id.startsWith(prefix)) continue;
      const ver = item.ui.version;
      if (ver && typeof ver === 'object' && !Array.isArray(ver)) {
        out.push(structuredClone(ver as Record<string, unknown>));
      }
    }
    out.sort((a, b) => {
      const ta = typeof a.createdAt === 'number' ? a.createdAt : typeof a.at === 'number' ? a.at : 0;
      const tb = typeof b.createdAt === 'number' ? b.createdAt : typeof b.at === 'number' ? b.at : 0;
      if (ta !== tb) return ta - tb;
      return String(a.id ?? '').localeCompare(String(b.id ?? ''));
    });
    return out;
  };

  const appendRule = (siteId: string, version: Record<string, unknown>): void => {
    assertUnlocked();
    const normalizedSite = siteId.trim();
    if (!normalizedSite) throw new HttpError(400, 'siteId 不能为空');
    if (!version || typeof version !== 'object' || Array.isArray(version)) {
      throw new HttpError(400, '规则版本格式无效');
    }
    const versionId = typeof version.id === 'string' ? version.id.trim() : '';
    if (!versionId) throw new HttpError(400, '规则版本缺少 id');
    const parent =
      version.parent === null || version.parent === undefined
        ? null
        : typeof version.parent === 'string'
          ? version.parent.trim()
          : null;

    const itemId = ruleItemId(normalizedSite, versionId);
    const existing = vault.getItemInternal(itemId);
    if (existing && !existing.del && !existing.mergedInto) {
      const prevVer = existing.ui.version;
      if (canonicalJson(prevVer) === canonicalJson(version)) {
        return;
      }
      throw new VaultConflictError(prevVer, `规则版本 ${versionId} 已存在且不可修改`);
    }

    vault.putItemInternal(itemId, {
      t: { [INTERNAL_TYPE_KEY]: 1 },
      u: {
        kind: 'login-rule',
        siteId: normalizedSite,
        versionId,
        parent,
        version: structuredClone(version),
      },
    });
  };

  const readMigrationState = (): MigrationStateMeta | null => {
    const db = vault.databaseForSnapshot;
    if (!db) return null;
    const raw = db.getMeta(LOGIN_MIGRATION_META_KEY);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as MigrationStateMeta;
      if (parsed && typeof parsed === 'object' && parsed.sourceMap && typeof parsed.sourceMap === 'object') {
        return parsed;
      }
    } catch {
      // 忽略损坏状态
    }
    return null;
  };

  const parseLegacyFile = (file: string): { items: LegacyKeepLoginEntry[]; groups: KeepLoginGroup[] } => {
    if (!file || !fs.existsSync(file)) {
      return { items: [], groups: [] };
    }
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw) as {
      items?: unknown;
      groups?: unknown;
      profileNotes?: Record<string, Record<string, string>>;
    };
    const profileNotes = parsed?.profileNotes && typeof parsed.profileNotes === 'object' ? parsed.profileNotes : {};
    const legacyGroups = Array.isArray(parsed?.groups) ? normalizeGroupsInput(parsed.groups) : [];
    const legacyItems: LegacyKeepLoginEntry[] = [];
    if (Array.isArray(parsed?.items)) {
      for (const entry of parsed.items) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const e = entry as Record<string, unknown>;
        const id = typeof e.id === 'string' ? e.id.trim() : '';
        if (!id) continue;
        const url = typeof e.url === 'string' ? e.url.trim() : '';
        const account = typeof e.account === 'string' ? e.account.trim() : '';
        const profile = typeof e.profile === 'string' ? e.profile.trim() : '';
        const source = typeof e.source === 'string' ? e.source.trim() : 'manual';
        const name = typeof e.name === 'string' ? e.name.trim() : '';
        const alias = typeof e.alias === 'string' ? e.alias.trim() : '';
        const vaultItemId = typeof e.vaultItemId === 'string' ? e.vaultItemId.trim() : '';
        const enabled = typeof e.enabled === 'boolean' ? e.enabled : true;
        const lastCheckAt = typeof e.lastCheckAt === 'number' && Number.isFinite(e.lastCheckAt) ? e.lastCheckAt : undefined;
        const lastResult = typeof e.lastResult === 'string' ? e.lastResult : undefined;
        const siteKey = normalizeSiteId(url);
        const hasProfileNote = Boolean(siteKey && profile && profileNotes[siteKey]?.[profile]);
        legacyItems.push({
          id,
          url,
          account,
          profile,
          source,
          name,
          alias,
          vaultItemId,
          enabled,
          ...(lastCheckAt !== undefined ? { lastCheckAt } : {}),
          ...(lastResult !== undefined ? { lastResult } : {}),
          hasProfileNote,
        });
      }
    }
    return { items: legacyItems, groups: legacyGroups };
  };

  const parseMailEntries = (mail?: unknown[]): LegacyMailEntry[] => {
    if (!Array.isArray(mail)) return [];
    const out: LegacyMailEntry[] = [];
    for (const m of mail) {
      if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
      const obj = m as Record<string, unknown>;
      const id = typeof obj.id === 'string' ? obj.id.trim() : '';
      const email = typeof obj.email === 'string' ? obj.email.trim() : '';
      const webLoginUrl = typeof obj.webLoginUrl === 'string' ? obj.webLoginUrl.trim() : '';
      const profile = typeof obj.profile === 'string' ? obj.profile.trim() : '';
      const keepLogin = Boolean(obj.keepLogin);
      if (!id && !email) continue;
      out.push({ id: id || email, email, webLoginUrl, keepLogin, profile });
    }
    return out;
  };

  const migrationReport = (): LoginMigrationReport | null => {
    if (!isAvailable()) return null;
    const state = readMigrationState();
    if (!state || state.version < LOGIN_MIGRATION_VERSION || !state.report) return null;
    return sanitizeMigrationReport(state.report);
  };

  const migrate = async (
    file: string,
    profiles: string[],
    mail?: unknown[],
    opts: LoginMigrateOptions = {},
  ): Promise<LoginMigrationReport> => {
    assertUnlocked();
    const dryRun = Boolean(opts.dryRun);
    const prevMigration = readMigrationState();

    // 迁移版本已通过后，启动/重复调用不再读取旧文件，也不再重复创建备份
    if (!dryRun && prevMigration && prevMigration.version >= LOGIN_MIGRATION_VERSION) {
      if (prevMigration.report) {
        return sanitizeMigrationReport(prevMigration.report);
      }
      const currentRows = buildRows();
      const currentGroups = groups();
      return {
        version: prevMigration.version,
        dryRun: false,
        total: 0,
        merged: 0,
        imported: 0,
        skipped: 0,
        pending: [],
        groups: currentGroups.length,
        verified: {
          ok: true,
          accountCount: currentRows.length,
          groupCount: currentGroups.length,
          pendingCount: 0,
          conflictCount: currentRows.filter((r) => r.conflict).length,
        },
      };
    }

    // 第一阶段：先完整试算（不写库、不创建备份）
    const validProfiles = new Set(profiles.map((p) => p.trim()).filter(Boolean));
    const { items: legacyItems, groups: legacyGroups } = parseLegacyFile(file);
    const mailEntries = parseMailEntries(mail);
    const prevSourceMap = prevMigration?.sourceMap ?? {};

    let total = legacyItems.length + mailEntries.length;
    let merged = 0;
    let imported = 0;
    let skipped = 0;
    const pending: LoginMigrationPendingItem[] = [];
    const nextSourceMap: Record<string, string> = { ...prevSourceMap };

    const plannedOps: Array<
      | { kind: 'bind_existing'; sourceKey: string; rowId: string; profile: string; paused: boolean; name?: string }
      | { kind: 'import_new'; sourceKey: string; url: string; account: string; profile: string; paused: boolean; name?: string }
    > = [];

    const rawEntries = collectRawAccountEntries();
    const existingRows = buildRows();
    const plannedRowIds = new Set<string>();
    const usedSiteProfiles = new Set<string>();
    for (const r of existingRows) {
      if (r.siteId && r.profile) usedSiteProfiles.add(`${r.siteId}\0${r.profile}`);
    }
    const plannedAccounts = new Set<string>(
      existingRows.map((r) => `${r.siteId}\0${r.account.toLowerCase()}`),
    );

    const findMatchingRow = (vaultItemId: string, siteId: string, account: string): LoginRow | 'ambiguous' | null => {
      if (vaultItemId) {
        const byItem = existingRows.filter((r) => r.vaultItemId === vaultItemId);
        if (byItem.length === 1) return byItem[0]!;
        if (byItem.length > 1 && account) {
          const narrowed = byItem.filter((r) => r.account.toLowerCase() === account.toLowerCase());
          if (narrowed.length === 1) return narrowed[0]!;
        }
      }
      if (siteId && account) {
        const matches = existingRows.filter(
          (r) => r.siteId === siteId && r.account.toLowerCase() === account.toLowerCase(),
        );
        if (matches.length === 1) return matches[0]!;
        if (matches.length > 1) return 'ambiguous';
      }
      return null;
    };

    // 1. 盘点旧 keep-login.json 条目
    for (const entry of legacyItems) {
      const sourceKey = `legacy:${entry.id}`;
      const siteId = normalizeSiteId(entry.url);

      // 幂等：已迁移过的来源直接视为已合并，不增行
      if (prevSourceMap[sourceKey]) {
        merged++;
        continue;
      }

      // 社交占位项处理
      if (entry.source === 'social' && !entry.account) {
        const hasUserTrace = Boolean(
          entry.alias || entry.hasProfileNote || !entry.enabled || entry.lastCheckAt !== undefined || entry.lastResult,
        );
        if (!hasUserTrace) {
          skipped++;
        } else {
          pending.push({
            sourceId: entry.id,
            source: entry.source,
            siteId,
            url: entry.url,
            account: '',
            profile: entry.profile,
            reason: '社交站点存在用户设置或使用痕迹但缺少账号，需手动确认',
          });
        }
        continue;
      }

      if (!siteId || !entry.account) {
        pending.push({
          sourceId: entry.id,
          source: entry.source,
          siteId,
          url: entry.url,
          account: entry.account,
          profile: entry.profile,
          reason: !siteId ? '缺少合法网站地址' : '缺少账号标识',
        });
        continue;
      }

      const match = findMatchingRow(entry.vaultItemId, siteId, entry.account);
      if (match === 'ambiguous') {
        pending.push({
          sourceId: entry.id,
          source: entry.source,
          siteId,
          url: entry.url,
          account: entry.account,
          profile: entry.profile,
          reason: '存在多条同站同账号记录，无法唯一归属',
        });
        continue;
      }

      const usableProfile = entry.profile && validProfiles.has(entry.profile) ? entry.profile : '';
      const siteProfileKey = usableProfile ? `${siteId}\0${usableProfile}` : '';

      if (match) {
        // 若已有跨机共享绑定且与本机旧记录不同，不强行按名称覆盖
        if (match.logicalId && usableProfile && match.profile && match.profile !== usableProfile) {
          pending.push({
            sourceId: entry.id,
            source: entry.source,
            siteId,
            url: entry.url,
            account: entry.account,
            profile: entry.profile,
            reason: '与已有共享绑定冲突，不按名称覆盖',
          });
          continue;
        }
        const bindProfile =
          !match.logicalId && usableProfile && !usedSiteProfiles.has(siteProfileKey) ? usableProfile : '';
        if (bindProfile) usedSiteProfiles.add(siteProfileKey);
        plannedRowIds.add(match.id);
        plannedOps.push({
          kind: 'bind_existing',
          sourceKey,
          rowId: match.id,
          profile: bindProfile,
          paused: !entry.enabled,
          ...(entry.alias ? { name: entry.alias } : {}),
        });
        merged++;
        continue;
      }

      const accountKey = `${siteId}\0${entry.account.toLowerCase()}`;
      if (plannedAccounts.has(accountKey)) {
        merged++;
        continue;
      }
      plannedAccounts.add(accountKey);

      const bindProfile = usableProfile && !usedSiteProfiles.has(siteProfileKey) ? usableProfile : '';
      if (bindProfile) usedSiteProfiles.add(siteProfileKey);
      plannedOps.push({
        kind: 'import_new',
        sourceKey,
        url: entry.url,
        account: entry.account,
        profile: bindProfile,
        paused: !entry.enabled,
        ...(entry.alias || entry.name ? { name: entry.alias || entry.name } : {}),
      });
      imported++;
    }

    // 2. 盘点关联邮箱（仅在站点、身份和账号明确且唯一时关联，不额外复制账号）
    for (const m of mailEntries) {
      const sourceKey = `mail:${m.id}`;
      if (prevSourceMap[sourceKey]) {
        merged++;
        continue;
      }
      const siteId = normalizeSiteId(m.webLoginUrl);
      if (!m.keepLogin) {
        skipped++;
        continue;
      }
      if (!siteId || !m.email || !m.profile || !validProfiles.has(m.profile)) {
        pending.push({
          sourceId: m.id,
          source: 'mail',
          siteId,
          url: m.webLoginUrl,
          account: m.email,
          profile: m.profile,
          reason: '邮箱关联缺少明确的站点、账号或本机身份',
        });
        continue;
      }
      const match = findMatchingRow('', siteId, m.email);
      if (match === 'ambiguous') {
        pending.push({
          sourceId: m.id,
          source: 'mail',
          siteId,
          url: m.webLoginUrl,
          account: m.email,
          profile: m.profile,
          reason: '存在多条同站同邮箱记录，无法唯一关联',
        });
        continue;
      }
      if (match) {
        const siteProfileKey = `${siteId}\0${m.profile}`;
        const bindProfile =
          !match.logicalId && !usedSiteProfiles.has(siteProfileKey) ? m.profile : '';
        if (bindProfile) usedSiteProfiles.add(siteProfileKey);
        plannedRowIds.add(match.id);
        plannedOps.push({
          kind: 'bind_existing',
          sourceKey,
          rowId: match.id,
          profile: bindProfile,
          paused: false,
        });
        merged++;
      } else {
        // 邮箱不额外复制为新账号，若无匹配则进入待确认
        pending.push({
          sourceId: m.id,
          source: 'mail',
          siteId,
          url: m.webLoginUrl,
          account: m.email,
          profile: m.profile,
          reason: '未找到匹配的隐私账号行，不自动复制邮箱账号',
        });
      }
    }

    // 3. 即使没有旧 keep-login.json，也对已有隐私账号的所有行做显式 profile 初始化（禁止同名重认已有 logicalId）
    for (const entry of rawEntries) {
      const rowId = makeLoginRowId(entry.vaultItem.id, entry.rowId);
      if (plannedRowIds.has(rowId)) continue;
      if (!entry.legacyProfile) continue;
      // 已有共享 logicalId 的行绝不按旧名称自动认领本机身份
      if (entry.baseLogicalId || entry.claims.length > 0) continue;

      total++;
      if (!validProfiles.has(entry.legacyProfile)) {
        pending.push({
          sourceId: rowId,
          source: 'vault',
          siteId: entry.siteId,
          url: entry.url,
          account: entry.account,
          profile: entry.legacyProfile,
          reason: '已有账号记录中的本机浏览器身份不存在，需手动确认',
        });
        continue;
      }
      const siteProfileKey = `${entry.siteId}\0${entry.legacyProfile}`;
      if (usedSiteProfiles.has(siteProfileKey)) {
        pending.push({
          sourceId: rowId,
          source: 'vault',
          siteId: entry.siteId,
          url: entry.url,
          account: entry.account,
          profile: entry.legacyProfile,
          reason: '同一网站存在多条指向同一浏览器身份的已有记录，需手动确认',
        });
        continue;
      }
      usedSiteProfiles.add(siteProfileKey);
      plannedRowIds.add(rowId);
      plannedOps.push({
        kind: 'bind_existing',
        sourceKey: `vault:${rowId}`,
        rowId,
        profile: entry.legacyProfile,
        paused: entry.paused,
      });
      merged++;
    }

    // 4. 合并分组
    const existingGroups = groups();
    const groupMap = new Map<string, KeepLoginGroup>();
    for (const g of existingGroups) groupMap.set(g.id, g);
    for (const g of legacyGroups) {
      if (!groupMap.has(g.id)) groupMap.set(g.id, g);
    }
    const mergedGroups = [...groupMap.values()];

    if (dryRun) {
      return {
        version: LOGIN_MIGRATION_VERSION,
        dryRun: true,
        total,
        merged,
        imported,
        skipped,
        pending,
        groups: mergedGroups.length,
        verified: {
          ok: true,
          accountCount: existingRows.length + imported,
          groupCount: mergedGroups.length,
          pendingCount: pending.length,
          conflictCount: existingRows.filter((r) => r.conflict).length,
        },
      };
    }

    // 第二阶段：试算通过后、事务切换前创建受保护的敏感备份
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const vaultCtx = vault.getSnapshotContext();
    const defaultBackupBase = file ? path.dirname(file) : (vaultCtx?.vaultDir ?? '.');
    const backupDir = opts.backupDir || path.join(defaultBackupBase, 'migration-backups');
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    protectSensitivePath(backupDir, 0o700);
    const vaultBackupPath = path.join(backupDir, `vault-pre-migrate-${ts}.db`);
    vault.backupDbTo(vaultBackupPath);
    protectSensitivePath(vaultBackupPath, 0o600);
    let legacyBackupPath: string | undefined;
    if (file && fs.existsSync(file)) {
      legacyBackupPath = path.join(backupDir, `keep-login-pre-migrate-${ts}.json`);
      fs.copyFileSync(file, legacyBackupPath);
      protectSensitivePath(legacyBackupPath, 0o600);
    }
    const backup = { vaultBackupPath, ...(legacyBackupPath ? { legacyBackupPath } : {}) };

    // 第三阶段：在单个数据库事务内执行导入、分组保存、脱敏报告与迁移版本记录、完整性核验（失败自动整事务回退）
    const savedReport = vault.runInTransaction(() => {
      for (const op of plannedOps) {
        if (op.kind === 'bind_existing') {
          const patch: LoginSaveInput = {
            id: op.rowId,
            ...(op.profile ? { profile: op.profile } : {}),
            ...(op.paused ? { paused: true } : {}),
            ...(op.name ? { name: op.name } : {}),
          };
          const row = save(patch);
          nextSourceMap[op.sourceKey] = row.id;
        } else {
          const row = save({
            url: op.url,
            account: op.account,
            ...(op.profile ? { profile: op.profile } : {}),
            paused: op.paused,
            ...(op.name ? { name: op.name } : {}),
          });
          nextSourceMap[op.sourceKey] = row.id;
        }
      }

      if (legacyGroups.length > 0) {
        saveGroups(mergedGroups);
      }

      const db = vault.databaseForSnapshot;
      if (!db) throw new HttpError(409, '隐私尚未启用');

      // 核验迁移结果
      const finalRows = buildRows();
      const conflictCount = finalRows.filter((r) => r.conflict).length;
      const finalGroups = groups();
      const verified = {
        ok: true,
        accountCount: finalRows.length,
        groupCount: finalGroups.length,
        pendingCount: pending.length,
        conflictCount,
      };
      const sanitized = sanitizeMigrationReport({
        version: LOGIN_MIGRATION_VERSION,
        dryRun: false,
        total,
        merged,
        imported,
        skipped,
        pending,
        groups: mergedGroups.length,
        verified,
      });

      const state: MigrationStateMeta = {
        version: LOGIN_MIGRATION_VERSION,
        migratedAt: new Date().toISOString(),
        sourceMap: nextSourceMap,
        report: sanitized,
      };
      db.setMeta(LOGIN_MIGRATION_META_KEY, JSON.stringify(state));

      return sanitized;
    });

    return {
      ...savedReport,
      backup,
    };
  };

  return {
    list,
    save,
    writeLocal,
    removeProfile,
    groups,
    saveGroups,
    migrate,
    migrationReport,
    rules,
    appendRule,
  };
}
