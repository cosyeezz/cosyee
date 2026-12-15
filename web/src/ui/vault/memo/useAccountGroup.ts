import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { copyText } from '../../../core/browser';
import { defaultVaultMemoClient, type VaultMemoClient } from '../../../core/vault/memoClient';
import { copySecretWithClear } from '../../../core/vault/memoStore';
import type { VaultItemPatch, VaultItemView } from '../../../core/vault/memoTypes';
import { isUrlLike } from './memoFormat';

export const ACCOUNT_UI_PREFIX = 'accounts.';
export const LEGACY_PRIMARY_ACCOUNT_ID = 'primary';

const ACCOUNT_ROW_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PLACEHOLDER_MASK_RE = /^[•*·●]+$/;

export type AccountRow = {
  id: string;
  alias: string;
  account: string;
  password: string;
  otp: string;
  url: string;
  profile: string;
  fields: { key: string; value: string }[];
  hasPassword?: boolean;
  hasOtp?: boolean;
};

export interface UseAccountGroupOptions {
  client?: VaultMemoClient;
  withUnlock?: <T>(fn: () => Promise<T>) => Promise<T>;
  onSaved?: (item: VaultItemView) => void;
  onUsed?: () => void;
}

export interface ParsedAccountGroup {
  rows: AccountRow[];
  url: string;
  hasStoredAccounts: boolean;
}

function newAccountRowId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().slice(0, 8);
  }
  return `a${Math.random().toString(36).slice(2, 10)}`;
}

function extractPrimaryUrl(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (Array.isArray(raw)) {
    const strings = raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim());
    return strings.find((v) => isUrlLike(v)) ?? strings[0] ?? '';
  }
  return '';
}

function hasLegacyPassword(item: VaultItemView): boolean {
  const raw = item.params['login.password'];
  return !!(raw && typeof raw === 'object' && (raw as { has?: boolean }).has);
}

function parseStoredFields(raw: unknown): { key: string; value: string }[] {
  if (!Array.isArray(raw)) return [];
  const out: { key: string; value: string }[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const { key, value } = entry as { key?: unknown; value?: unknown };
    if (typeof key === 'string' && typeof value === 'string') {
      out.push({ key, value });
    }
  }
  return out;
}

/**
 * 从 VaultItemView 解析账号分组列表与共享网址。
 * 密码和动态码种子绝不回显明文（始终返回空串），旧单账号条目自动映射为默认主行。
 */
export function parseAccountGroup(item: VaultItemView): ParsedAccountGroup {
  const url = extractPrimaryUrl(item.params['login.url']);
  const stored: Array<{ row: AccountRow; order: number }> = [];

  for (const [key, value] of Object.entries(item.ui ?? {})) {
    if (!key.startsWith(ACCOUNT_UI_PREFIX)) continue;
    const id = key.slice(ACCOUNT_UI_PREFIX.length);
    if (!id || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const obj = value as Record<string, unknown>;
    const order = typeof obj.order === 'number' && Number.isFinite(obj.order) && obj.order >= 0 ? obj.order : 0;
    stored.push({
      order,
      row: {
        id,
        alias: typeof obj.alias === 'string' ? obj.alias : '',
        account: typeof obj.account === 'string' ? obj.account : '',
        password: '',
        otp: '',
        url: typeof obj.url === 'string' ? obj.url : '',
        profile: typeof obj.profile === 'string' ? obj.profile : '',
        fields: parseStoredFields(obj.fields),
        hasPassword: Boolean(obj.hasPassword),
        hasOtp: Boolean(obj.hasOtp),
      },
    });
  }

  if (stored.length > 0) {
    stored.sort((a, b) => a.order - b.order || a.row.id.localeCompare(b.row.id));
    return {
      rows: stored.map((s) => s.row),
      url,
      hasStoredAccounts: true,
    };
  }

  const username = typeof item.params['login.username'] === 'string' ? item.params['login.username'].trim() : '';
  const profile = typeof item.params['login.profile'] === 'string' ? item.params['login.profile'].trim() : '';
  const legacyHasPw = hasLegacyPassword(item);
  if (username || profile || legacyHasPw) {
    return {
      rows: [
        {
          id: LEGACY_PRIMARY_ACCOUNT_ID,
          alias: '',
          account: username,
          password: '',
          otp: '',
          url: '',
          profile,
          fields: [],
          hasPassword: legacyHasPw,
          hasOtp: false,
        },
      ],
      url,
      hasStoredAccounts: false,
    };
  }

  return { rows: [], url, hasStoredAccounts: false };
}

/**
 * 构造保存账号分组的 PATCH 载荷：
 * - 仅写 accounts.* 键，不改动 pins.* 或其他 ui 键；
 * - 留空的 password / otp 不覆盖已有密文，首次迁移旧条目时由服务端原地重密封 login.password；
 * - 同步首行到 login.url / login.username / login.profile（login.password 由服务端同步）。
 */
export function buildAccountGroupPatch(
  item: VaultItemView,
  nextRows: AccountRow[],
  nextUrl: string,
): VaultItemPatch {
  const normalizedUrl = nextUrl.trim();
  const existingIds = new Set<string>();
  for (const [key, value] of Object.entries(item.ui ?? {})) {
    if (!key.startsWith(ACCOUNT_UI_PREFIX)) continue;
    const id = key.slice(ACCOUNT_UI_PREFIX.length);
    if (id && value && typeof value === 'object' && !Array.isArray(value)) {
      existingIds.add(id);
    }
  }

  const hasStoredAccounts = existingIds.size > 0;
  const legacyHasPw = hasLegacyPassword(item);
  const usedIds = new Set<string>();
  const u: Record<string, unknown> = {};

  const normalizedRows = nextRows.map((row) => {
    const rawId = typeof row.id === 'string' ? row.id.trim() : '';
    let id = rawId && ACCOUNT_ROW_ID_RE.test(rawId) && !usedIds.has(rawId) ? rawId : newAccountRowId();
    while (usedIds.has(id)) id = newAccountRowId();
    usedIds.add(id);
    return { ...row, id };
  });

  for (const oldId of existingIds) {
    if (!usedIds.has(oldId)) {
      u[`${ACCOUNT_UI_PREFIX}${oldId}`] = null;
    }
  }

  normalizedRows.forEach((row, idx) => {
    const entry: Record<string, unknown> = {
      alias: row.alias.trim(),
      account: row.account.trim(),
      url: row.url.trim(),
      profile: row.profile.trim(),
      fields: (row.fields ?? [])
        .map((f) => ({ key: f.key.trim(), value: f.value }))
        .filter((f) => f.key.length > 0 || f.value.length > 0),
      order: idx,
    };
    if (row.password.length > 0) {
      entry.password = row.password;
    } else if (!hasStoredAccounts && idx === 0 && row.id === LEGACY_PRIMARY_ACCOUNT_ID && legacyHasPw) {
      entry.inheritLegacyPassword = true;
    }
    const otpTrimmed = row.otp.trim();
    if (otpTrimmed.length > 0) {
      entry.otp = otpTrimmed;
    }
    u[`${ACCOUNT_UI_PREFIX}${row.id}`] = entry;
  });

  const primary = normalizedRows[0];
  const params: Record<string, unknown> = {
    'login.username': primary ? primary.account.trim() : '',
    'login.profile': primary ? primary.profile.trim() : '',
  };

  const rawUrl = item.params['login.url'];
  if (Array.isArray(rawUrl) && rawUrl.length > 1) {
    const first = extractPrimaryUrl(rawUrl);
    if (normalizedUrl !== first) {
      const rest = rawUrl.filter((v): v is string => typeof v === 'string' && v.trim() !== first);
      params['login.url'] = normalizedUrl ? [normalizedUrl, ...rest] : rest;
    }
  } else {
    params['login.url'] = normalizedUrl;
  }

  return {
    expectedRev: item.rev,
    params,
    u,
  };
}

export function useAccountGroup(
  item: VaultItemView,
  options?: UseAccountGroupOptions,
): {
  rows: AccountRow[];
  url: string;
  save: (rows: AccountRow[], url: string) => Promise<void>;
  busy: boolean;
  error: string;
  copyOtp: (row: AccountRow) => Promise<boolean>;
  copyPassword: (row: AccountRow) => Promise<boolean>;
} {
  const client = options?.client ?? defaultVaultMemoClient;
  const withUnlock = options?.withUnlock;
  const onSaved = options?.onSaved;
  const onUsed = options?.onUsed;

  const [currentItem, setCurrentItem] = useState<VaultItemView>(item);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const itemRef = useRef<VaultItemView>(item);
  const mountedRef = useRef(true);
  const runWithUnlock = useCallback(
    <T,>(fn: () => Promise<T>) => (withUnlock ? withUnlock(fn) : fn()),
    [withUnlock],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    itemRef.current = item;
    setCurrentItem(item);
    setError('');
  }, [item]);

  const parsed = useMemo(() => parseAccountGroup(currentItem), [currentItem]);

  const save = useCallback(
    async (nextRows: AccountRow[], nextUrl: string): Promise<void> => {
      setBusy(true);
      setError('');
      try {
        const latest = itemRef.current;
        const patch = buildAccountGroupPatch(latest, nextRows, nextUrl);
        const updated = await runWithUnlock(() => client.updateItem(latest.id, patch));
        itemRef.current = updated;
        if (mountedRef.current) {
          setCurrentItem(updated);
        }
        onSaved?.(updated);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (mountedRef.current) setError(msg);
        throw e;
      } finally {
        if (mountedRef.current) setBusy(false);
      }
    },
    [client, runWithUnlock, onSaved],
  );

  const copyOtp = useCallback(
    async (row: AccountRow): Promise<boolean> => {
      if (mountedRef.current) setError('');
      const rowId = row?.id?.trim();
      if (!rowId) {
        if (mountedRef.current) setError('账号条目 id 无效');
        return false;
      }
      if (!client.accountOtpCode) {
        if (mountedRef.current) setError('当前环境不支持获取动态验证码');
        return false;
      }
      try {
        const latest = itemRef.current;
        const { code } = await runWithUnlock(() => client.accountOtpCode!(latest.id, rowId));
        if (!code) {
          if (mountedRef.current) setError('获取动态验证码失败');
          return false;
        }
        const ok = await copyText(code);
        if (!ok) {
          if (mountedRef.current) setError('复制失败，请手动复制');
          return false;
        }
        onUsed?.();
        return true;
      } catch (e) {
        if (mountedRef.current) setError(e instanceof Error ? e.message : String(e));
        return false;
      }
    },
    [client, runWithUnlock, onUsed],
  );

  const copyPassword = useCallback(
    async (row: AccountRow): Promise<boolean> => {
      if (mountedRef.current) setError('');
      const rowId = row?.id?.trim();
      if (!rowId) {
        if (mountedRef.current) setError('账号条目 id 无效');
        return false;
      }
      try {
        let secret: string | null = null;
        if (row.password.length > 0 && !PLACEHOLDER_MASK_RE.test(row.password.trim())) {
          secret = row.password;
        } else {
          const latest = itemRef.current;
          if (client.revealAccountPassword) {
            secret = await runWithUnlock(() => client.revealAccountPassword!(latest.id, rowId));
          } else if (!parseAccountGroup(latest).hasStoredAccounts && rowId === LEGACY_PRIMARY_ACCOUNT_ID) {
            secret = await runWithUnlock(() => client.reveal(latest.id, 'login.password'));
          } else {
            if (mountedRef.current) setError('当前环境不支持读取密码');
            return false;
          }
        }
        if (!secret) {
          if (mountedRef.current) setError('未保存密码');
          return false;
        }
        const ok = await copySecretWithClear(secret);
        if (!ok) {
          if (mountedRef.current) setError('复制失败，请手动复制');
          return false;
        }
        onUsed?.();
        return true;
      } catch (e) {
        if (mountedRef.current) setError(e instanceof Error ? e.message : String(e));
        return false;
      }
    },
    [client, runWithUnlock, onUsed],
  );

  return {
    rows: parsed.rows,
    url: parsed.url,
    save,
    busy,
    error,
    copyOtp,
    copyPassword,
  };
}
