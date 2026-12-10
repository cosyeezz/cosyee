// 基于通用加密存储 VaultService 的 2FA 存储实现（与 TwoFaDb 保持完全一致的行为、错误类型与 version 语义）
import crypto from 'node:crypto';
import { VaultConflictError, hlcMs, type VaultRecordView, type VaultService } from '../vault/index.js';
import { HttpError } from '../workspaces.js';
import {
  ENTRY_SORT_STEP,
  parseTwoFaOptionalString,
  parseTwoFaRequiredString,
  parseTwoFaTagColor,
  parseTwoFaVersion,
  twoFaDedupKey,
  type TwoFaStore,
} from './store.js';
import {
  normalizeAlgorithm,
  normalizeBase32Secret,
  normalizeDigits,
  normalizePeriod,
  type ParsedImportEntry,
} from './totp.js';
import {
  TWOFA_TAG_COLORS,
  TwoFaConflictError,
  type SnapshotEntry,
  type SnapshotGroup,
  type SnapshotTag,
  type TwoFaAlgorithm,
  type TwoFaEntry,
  type TwoFaGroup,
  type TwoFaSnapshot,
  type TwoFaTag,
  type TwoFaTagColor,
  type TwoFaUsage,
} from './types.js';

export const VAULT_CAT_2FA_ENTRY = '2fa.entry';
export const VAULT_CAT_2FA_GROUP = '2fa.group';
export const VAULT_CAT_2FA_TAG = '2fa.tag';

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isoFromHlc(hlc: string | null | undefined, fallback: string): string {
  const ms = hlcMs(hlc);
  return ms > 0 ? new Date(ms).toISOString() : fallback;
}

function parseTagsField(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is string => typeof x === 'string');
}

function viewToEntry(v: VaultRecordView): TwoFaEntry {
  const f = v.fields;
  const fallbackIso = isoFromHlc(v.updated, new Date(0).toISOString());
  const updatedAt = typeof f.updatedAt === 'string' && f.updatedAt ? f.updatedAt : fallbackIso;
  const createdAt = typeof f.createdAt === 'string' && f.createdAt ? f.createdAt : updatedAt;
  const algRaw = f.algorithm;
  const algorithm: TwoFaAlgorithm = algRaw === 'SHA256' || algRaw === 'SHA512' ? algRaw : 'SHA1';
  const digits: 6 | 8 = f.digits === 8 ? 8 : 6;
  const period = typeof f.period === 'number' && Number.isFinite(f.period) && f.period > 0 ? f.period : 30;
  const groupId = typeof f.groupId === 'string' && f.groupId ? f.groupId : null;
  const note = typeof f.note === 'string' && f.note ? f.note : undefined;
  const sort = typeof f.sort === 'number' && Number.isFinite(f.sort) ? f.sort : 0;

  return {
    id: v.id,
    issuer: typeof f.issuer === 'string' ? f.issuer : '',
    account: typeof f.account === 'string' ? f.account : '',
    secret: typeof f.secret === 'string' ? f.secret : '',
    algorithm,
    digits,
    period,
    groupId,
    pinned: f.pinned === true,
    tags: parseTagsField(f.tags),
    ...(note ? { note } : {}),
    sort,
    createdAt,
    updatedAt,
    version: v.rev,
  };
}

function viewToSnapshotEntry(v: VaultRecordView): SnapshotEntry {
  return {
    ...viewToEntry(v),
    deletedAt: v.deleted ? isoFromHlc(v.deleted, new Date(0).toISOString()) : null,
  };
}

function viewToGroup(v: VaultRecordView): TwoFaGroup {
  const f = v.fields;
  const fallbackIso = isoFromHlc(v.updated, new Date(0).toISOString());
  const updatedAt = typeof f.updatedAt === 'string' && f.updatedAt ? f.updatedAt : fallbackIso;
  return {
    id: v.id,
    parentId: typeof f.parentId === 'string' && f.parentId ? f.parentId : null,
    name: typeof f.name === 'string' ? f.name : '',
    sort: typeof f.sort === 'number' && Number.isFinite(f.sort) ? f.sort : 0,
    updatedAt,
    version: v.rev,
  };
}

function viewToSnapshotGroup(v: VaultRecordView): SnapshotGroup {
  return {
    ...viewToGroup(v),
    deletedAt: v.deleted ? isoFromHlc(v.deleted, new Date(0).toISOString()) : null,
  };
}

function viewToTag(v: VaultRecordView): TwoFaTag {
  const f = v.fields;
  const fallbackIso = isoFromHlc(v.updated, new Date(0).toISOString());
  const updatedAt = typeof f.updatedAt === 'string' && f.updatedAt ? f.updatedAt : fallbackIso;
  const colorRaw = f.color;
  const color: TwoFaTagColor =
    typeof colorRaw === 'string' && (TWOFA_TAG_COLORS as readonly string[]).includes(colorRaw)
      ? (colorRaw as TwoFaTagColor)
      : 'slate';
  return {
    id: v.id,
    name: typeof f.name === 'string' ? f.name : '',
    color,
    updatedAt,
    version: v.rev,
  };
}

function viewToSnapshotTag(v: VaultRecordView): SnapshotTag {
  return {
    ...viewToTag(v),
    deletedAt: v.deleted ? isoFromHlc(v.deleted, new Date(0).toISOString()) : null,
  };
}

export class VaultTwoFaStore implements TwoFaStore {
  constructor(
    private readonly vault: VaultService,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private nowIso(): string {
    return this.now().toISOString();
  }

  /** 所有条目（含已删除 tombstone）中最大的 sort 再加一个步长；空库返回 0 */
  private nextEntrySort(): number {
    const all = this.vault.list(VAULT_CAT_2FA_ENTRY, { includeDeleted: true });
    let maxSort: number | null = null;
    for (const r of all) {
      const s = r.fields.sort;
      if (typeof s === 'number' && Number.isFinite(s)) {
        if (maxSort === null || s > maxSort) maxSort = s;
      }
    }
    return maxSort === null ? 0 : maxSort + ENTRY_SORT_STEP;
  }

  private assertGroupExists(groupId: string): void {
    const g = this.vault.get(VAULT_CAT_2FA_GROUP, groupId);
    if (!g) throw new HttpError(400, '指定的分组不存在');
  }

  private validateTagsInput(raw: unknown): string[] {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) throw new HttpError(400, 'tags 必须是数组');
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (typeof item !== 'string' || !item.trim()) throw new HttpError(400, '标签 id 不合法');
      if (seen.has(item)) continue;
      seen.add(item);
      if (!this.vault.get(VAULT_CAT_2FA_TAG, item)) {
        throw new HttpError(400, `标签不存在：${item}`);
      }
      unique.push(item);
    }
    return unique;
  }

  // ───────────── 读取 ─────────────

  listEntries(): TwoFaEntry[] {
    return this.vault
      .list(VAULT_CAT_2FA_ENTRY)
      .map(viewToEntry)
      .sort((a, b) => a.sort - b.sort || cmpStr(a.createdAt, b.createdAt) || cmpStr(a.id, b.id));
  }

  getEntry(id: string): TwoFaEntry | null {
    const v = this.vault.get(VAULT_CAT_2FA_ENTRY, id);
    return v ? viewToEntry(v) : null;
  }

  listGroups(): TwoFaGroup[] {
    return this.vault
      .list(VAULT_CAT_2FA_GROUP)
      .map(viewToGroup)
      .sort((a, b) => a.sort - b.sort || cmpStr(a.name, b.name));
  }

  listTags(): TwoFaTag[] {
    return this.vault
      .list(VAULT_CAT_2FA_TAG)
      .map(viewToTag)
      .sort((a, b) => cmpStr(a.name, b.name));
  }

  getUsageMap(): Record<string, TwoFaUsage> {
    const out: Record<string, TwoFaUsage> = {};
    for (const v of this.vault.list(VAULT_CAT_2FA_ENTRY)) {
      const count = v.counters.uses ?? 0;
      const lastUsedAt = typeof v.fields.lastUsedAt === 'string' && v.fields.lastUsedAt ? v.fields.lastUsedAt : null;
      if (count > 0 || lastUsedAt !== null) {
        out[v.id] = { count, lastUsedAt };
      }
    }
    return out;
  }

  hasAnyData(): boolean {
    if (this.vault.list(VAULT_CAT_2FA_ENTRY, { includeDeleted: true }).length > 0) return true;
    if (this.vault.list(VAULT_CAT_2FA_GROUP, { includeDeleted: true }).length > 0) return true;
    if (this.vault.list(VAULT_CAT_2FA_TAG, { includeDeleted: true }).length > 0) return true;
    return false;
  }

  // ───────────── 条目 CRUD ─────────────

  createEntry(input: Record<string, unknown>): TwoFaEntry {
    const issuer = parseTwoFaRequiredString(input.issuer, 'issuer', 200);
    const account = parseTwoFaOptionalString(input.account, 'account', 200);
    const secret = normalizeBase32Secret(input.secret);
    const algorithm = normalizeAlgorithm(input.algorithm);
    const digits = normalizeDigits(input.digits);
    const period = normalizePeriod(input.period);
    const pinned = input.pinned === true;
    const noteStr = parseTwoFaOptionalString(input.note, 'note', 1000);
    const note = noteStr ? noteStr : null;

    let groupId: string | null = null;
    if (input.groupId !== undefined && input.groupId !== null && input.groupId !== '') {
      if (typeof input.groupId !== 'string') throw new HttpError(400, 'groupId 不合法');
      groupId = input.groupId;
    }

    if (groupId !== null) this.assertGroupExists(groupId);
    const tags = this.validateTagsInput(input.tags);
    const id = crypto.randomUUID();
    const now = this.nowIso();
    const sort = this.nextEntrySort();

    const view = this.vault.put(VAULT_CAT_2FA_ENTRY, id, {
      issuer,
      account,
      secret,
      algorithm,
      digits,
      period,
      groupId,
      pinned,
      tags,
      note,
      sort,
      createdAt: now,
      updatedAt: now,
    });
    return viewToEntry(view);
  }

  updateEntry(id: string, input: Record<string, unknown>): TwoFaEntry {
    const version = parseTwoFaVersion(input.version);
    const existingView = this.vault.get(VAULT_CAT_2FA_ENTRY, id);
    if (!existingView) throw new HttpError(404, '条目不存在');
    const existing = viewToEntry(existingView);
    if (existing.version !== version) throw new TwoFaConflictError(existing);

    const issuer = input.issuer !== undefined ? parseTwoFaRequiredString(input.issuer, 'issuer', 200) : existing.issuer;
    const account = input.account !== undefined ? parseTwoFaOptionalString(input.account, 'account', 200) : existing.account;
    const secret = input.secret !== undefined ? normalizeBase32Secret(input.secret) : existing.secret;
    const algorithm = input.algorithm !== undefined ? normalizeAlgorithm(input.algorithm) : existing.algorithm;
    const digits = input.digits !== undefined ? normalizeDigits(input.digits) : existing.digits;
    const period = input.period !== undefined ? normalizePeriod(input.period) : existing.period;
    const pinned = input.pinned !== undefined ? input.pinned === true : existing.pinned;

    let groupId = existing.groupId;
    if (input.groupId !== undefined) {
      if (input.groupId === null || input.groupId === '') {
        groupId = null;
      } else if (typeof input.groupId === 'string') {
        this.assertGroupExists(input.groupId);
        groupId = input.groupId;
      } else {
        throw new HttpError(400, 'groupId 不合法');
      }
    }

    const tags = input.tags !== undefined ? this.validateTagsInput(input.tags) : existing.tags;

    let note: string | null = existing.note ?? null;
    if (input.note !== undefined) {
      const s = parseTwoFaOptionalString(input.note, 'note', 1000);
      note = s ? s : null;
    }

    let sort = existing.sort;
    if (input.sort !== undefined) {
      if (typeof input.sort !== 'number' || !Number.isFinite(input.sort)) throw new HttpError(400, 'sort 必须是有限数字');
      sort = input.sort;
    }

    const now = this.nowIso();
    try {
      const view = this.vault.put(
        VAULT_CAT_2FA_ENTRY,
        id,
        {
          issuer,
          account,
          secret,
          algorithm,
          digits,
          period,
          groupId,
          pinned,
          tags,
          note,
          sort,
          updatedAt: now,
        },
        { expectedRev: version },
      );
      return viewToEntry(view);
    } catch (e) {
      if (e instanceof VaultConflictError) {
        if (e.current && !e.current.deleted) throw new TwoFaConflictError(viewToEntry(e.current));
        throw new HttpError(404, '条目不存在');
      }
      throw e;
    }
  }

  deleteEntry(id: string, rawVersion: unknown): void {
    const version = parseTwoFaVersion(rawVersion);
    const existingView = this.vault.get(VAULT_CAT_2FA_ENTRY, id);
    if (!existingView) throw new HttpError(404, '条目不存在');
    const existing = viewToEntry(existingView);
    if (existing.version !== version) throw new TwoFaConflictError(existing);

    try {
      this.vault.delete(VAULT_CAT_2FA_ENTRY, id, { expectedRev: version });
    } catch (e) {
      if (e instanceof VaultConflictError) {
        if (e.current && !e.current.deleted) throw new TwoFaConflictError(viewToEntry(e.current));
        throw new HttpError(404, '条目不存在');
      }
      throw e;
    }
  }

  // ───────────── 分组 CRUD ─────────────

  createGroup(input: Record<string, unknown>): TwoFaGroup {
    const name = parseTwoFaRequiredString(input.name, 'name', 100);
    let parentId: string | null = null;
    if (input.parentId !== undefined && input.parentId !== null && input.parentId !== '') {
      if (typeof input.parentId !== 'string') throw new HttpError(400, 'parentId 不合法');
      parentId = input.parentId;
    }

    if (parentId !== null) this.assertGroupExists(parentId);
    let sort: number;
    if (input.sort !== undefined && input.sort !== null) {
      if (typeof input.sort !== 'number' || !Number.isSafeInteger(input.sort)) throw new HttpError(400, 'sort 必须是整数');
      sort = input.sort;
    } else {
      let maxSort = -1;
      for (const g of this.listGroups()) {
        if (g.parentId === parentId && g.sort > maxSort) maxSort = g.sort;
      }
      sort = maxSort + 1;
    }

    const id = crypto.randomUUID();
    const now = this.nowIso();
    const view = this.vault.put(VAULT_CAT_2FA_GROUP, id, {
      parentId,
      name,
      sort,
      updatedAt: now,
    });
    return viewToGroup(view);
  }

  updateGroup(id: string, input: Record<string, unknown>): TwoFaGroup {
    const version = parseTwoFaVersion(input.version);
    const existingView = this.vault.get(VAULT_CAT_2FA_GROUP, id);
    if (!existingView) throw new HttpError(404, '分组不存在');
    const existing = viewToGroup(existingView);
    if (existing.version !== version) throw new TwoFaConflictError(existing);

    const name = input.name !== undefined ? parseTwoFaRequiredString(input.name, 'name', 100) : existing.name;
    let sort = existing.sort;
    if (input.sort !== undefined) {
      if (typeof input.sort !== 'number' || !Number.isSafeInteger(input.sort)) throw new HttpError(400, 'sort 必须是整数');
      sort = input.sort;
    }

    let parentId = existing.parentId;
    if (input.parentId !== undefined) {
      if (input.parentId === null || input.parentId === '') {
        parentId = null;
      } else if (typeof input.parentId === 'string') {
        if (input.parentId === id) throw new HttpError(400, '不能将分组移动到自身下面');
        this.assertGroupExists(input.parentId);
        // 向上追溯祖先链，防止形成循环引用
        const liveById = new Map(this.listGroups().map((g) => [g.id, g]));
        let cursor: string | null = input.parentId;
        const visited = new Set<string>();
        while (cursor) {
          if (cursor === id) throw new HttpError(400, '不能将分组移动到其子分组下面');
          if (visited.has(cursor)) break;
          visited.add(cursor);
          cursor = liveById.get(cursor)?.parentId ?? null;
        }
        parentId = input.parentId;
      } else {
        throw new HttpError(400, 'parentId 不合法');
      }
    }

    const now = this.nowIso();
    try {
      const view = this.vault.put(
        VAULT_CAT_2FA_GROUP,
        id,
        { parentId, name, sort, updatedAt: now },
        { expectedRev: version },
      );
      return viewToGroup(view);
    } catch (e) {
      if (e instanceof VaultConflictError) {
        if (e.current && !e.current.deleted) throw new TwoFaConflictError(viewToGroup(e.current));
        throw new HttpError(404, '分组不存在');
      }
      throw e;
    }
  }

  deleteGroup(id: string, mode: unknown, rawVersion: unknown): void {
    if (mode !== 'all' && mode !== 'lift') throw new HttpError(400, 'mode 必须是 all 或 lift');
    const version = parseTwoFaVersion(rawVersion);

    const existingView = this.vault.get(VAULT_CAT_2FA_GROUP, id);
    if (!existingView) throw new HttpError(404, '分组不存在');
    const existing = viewToGroup(existingView);
    if (existing.version !== version) throw new TwoFaConflictError(existing);

    const now = this.nowIso();

    if (mode === 'lift') {
      // 只软删除当前分组，把直接子分组与直接条目提升到上级分组
      this.vault.delete(VAULT_CAT_2FA_GROUP, id, { expectedRev: version });
      for (const g of this.listGroups()) {
        if (g.parentId === id) {
          this.vault.put(VAULT_CAT_2FA_GROUP, g.id, { parentId: existing.parentId, updatedAt: now });
        }
      }
      for (const e of this.listEntries()) {
        if (e.groupId === id) {
          this.vault.put(VAULT_CAT_2FA_ENTRY, e.id, { groupId: existing.parentId, updatedAt: now });
        }
      }
      return;
    }

    // mode === 'all'：收集当前分组与所有后代分组，连同里面的条目一并软删除
    const allLiveGroups = this.listGroups();
    const childrenByParent = new Map<string, string[]>();
    for (const g of allLiveGroups) {
      if (g.parentId) {
        const arr = childrenByParent.get(g.parentId);
        if (arr) arr.push(g.id);
        else childrenByParent.set(g.parentId, [g.id]);
      }
    }
    const targetIds = new Set<string>([id]);
    const queue = [id];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const childId of childrenByParent.get(cur) ?? []) {
        if (!targetIds.has(childId)) {
          targetIds.add(childId);
          queue.push(childId);
        }
      }
    }

    this.vault.delete(VAULT_CAT_2FA_GROUP, id, { expectedRev: version });
    for (const gid of targetIds) {
      if (gid !== id && this.vault.get(VAULT_CAT_2FA_GROUP, gid)) {
        this.vault.delete(VAULT_CAT_2FA_GROUP, gid);
      }
    }
    for (const e of this.listEntries()) {
      if (e.groupId && targetIds.has(e.groupId)) {
        this.vault.delete(VAULT_CAT_2FA_ENTRY, e.id);
      }
    }
  }

  // ───────────── 标签 CRUD ─────────────

  createTag(input: Record<string, unknown>): TwoFaTag {
    const name = parseTwoFaRequiredString(input.name, 'name', 50);
    const color = parseTwoFaTagColor(input.color);

    const lower = name.toLowerCase();
    if (this.listTags().some((t) => t.name.toLowerCase() === lower)) {
      throw new HttpError(409, '同名标签已存在');
    }

    const id = crypto.randomUUID();
    const now = this.nowIso();
    const view = this.vault.put(VAULT_CAT_2FA_TAG, id, { name, color, updatedAt: now });
    return viewToTag(view);
  }

  updateTag(id: string, input: Record<string, unknown>): TwoFaTag {
    const version = parseTwoFaVersion(input.version);
    const existingView = this.vault.get(VAULT_CAT_2FA_TAG, id);
    if (!existingView) throw new HttpError(404, '标签不存在');
    const existing = viewToTag(existingView);
    if (existing.version !== version) throw new TwoFaConflictError(existing);

    const name = input.name !== undefined ? parseTwoFaRequiredString(input.name, 'name', 50) : existing.name;
    const color = input.color !== undefined ? parseTwoFaTagColor(input.color) : existing.color;

    if (name.toLowerCase() !== existing.name.toLowerCase()) {
      const lower = name.toLowerCase();
      if (this.listTags().some((t) => t.id !== id && t.name.toLowerCase() === lower)) {
        throw new HttpError(409, '同名标签已存在');
      }
    }

    const now = this.nowIso();
    try {
      const view = this.vault.put(
        VAULT_CAT_2FA_TAG,
        id,
        { name, color, updatedAt: now },
        { expectedRev: version },
      );
      return viewToTag(view);
    } catch (e) {
      if (e instanceof VaultConflictError) {
        if (e.current && !e.current.deleted) throw new TwoFaConflictError(viewToTag(e.current));
        throw new HttpError(404, '标签不存在');
      }
      throw e;
    }
  }

  deleteTag(id: string, rawVersion: unknown): void {
    const version = parseTwoFaVersion(rawVersion);
    const existingView = this.vault.get(VAULT_CAT_2FA_TAG, id);
    if (!existingView) throw new HttpError(404, '标签不存在');
    const existing = viewToTag(existingView);
    if (existing.version !== version) throw new TwoFaConflictError(existing);

    const now = this.nowIso();
    this.vault.delete(VAULT_CAT_2FA_TAG, id, { expectedRev: version });

    // 级联从所有未删除条目的 tags 数组中移除该标签 id，并递增条目 rev / updatedAt
    for (const e of this.listEntries()) {
      if (!e.tags.includes(id)) continue;
      const filtered = e.tags.filter((t) => t !== id);
      this.vault.put(VAULT_CAT_2FA_ENTRY, e.id, { tags: filtered, updatedAt: now });
    }
  }

  // ───────────── 使用统计 ─────────────

  bumpUsage(entryId: string): TwoFaUsage {
    const existing = this.vault.get(VAULT_CAT_2FA_ENTRY, entryId);
    if (!existing) throw new HttpError(404, '条目不存在');
    const now = this.nowIso();
    this.vault.incrementCounter(VAULT_CAT_2FA_ENTRY, entryId, 'uses', 1);
    const updated = this.vault.put(VAULT_CAT_2FA_ENTRY, entryId, { lastUsedAt: now });
    return {
      count: updated.counters.uses ?? 0,
      lastUsedAt: now,
    };
  }

  // ───────────── 批量导入 ─────────────

  previewImport(parsedEntries: readonly ParsedImportEntry[]): Array<{ duplicate: boolean; duplicateOf?: string }> {
    const existing = this.listEntries();
    const seen = new Map<string, string | null>();
    for (const r of existing) {
      const k = twoFaDedupKey(r);
      if (!seen.has(k)) seen.set(k, r.id);
    }
    return parsedEntries.map((item) => {
      const k = twoFaDedupKey(item);
      if (seen.has(k)) {
        const of = seen.get(k);
        return of ? { duplicate: true, duplicateOf: of } : { duplicate: true };
      }
      seen.set(k, null);
      return { duplicate: false };
    });
  }

  importEntries(
    parsedEntries: readonly ParsedImportEntry[],
    opts: { groupId?: string | null; tags?: unknown; exclude?: ReadonlySet<number> } = {},
  ): { added: number; skipped: number } {
    let groupId: string | null = null;
    if (opts.groupId !== undefined && opts.groupId !== null && opts.groupId !== '') {
      if (typeof opts.groupId !== 'string') throw new HttpError(400, 'groupId 不合法');
      this.assertGroupExists(opts.groupId);
      groupId = opts.groupId;
    }
    const tags = this.validateTagsInput(opts.tags);

    const seen = new Set<string>(this.listEntries().map(twoFaDedupKey));
    let added = 0;
    let skipped = 0;
    const now = this.nowIso();
    let sort = this.nextEntrySort();

    parsedEntries.forEach((item, index) => {
      if (opts.exclude?.has(index)) return;
      const key = twoFaDedupKey(item);
      if (seen.has(key)) {
        skipped++;
        return;
      }
      seen.add(key);
      this.vault.put(VAULT_CAT_2FA_ENTRY, crypto.randomUUID(), {
        issuer: item.issuer,
        account: item.account,
        secret: item.secret,
        algorithm: item.algorithm,
        digits: item.digits,
        period: item.period,
        groupId,
        pinned: false,
        tags,
        note: null,
        sort,
        createdAt: now,
        updatedAt: now,
      });
      sort += ENTRY_SORT_STEP;
      added++;
    });

    return { added, skipped };
  }

  // ───────────── 快照导出 ─────────────

  exportSnapshot(): TwoFaSnapshot {
    const entries = this.vault
      .list(VAULT_CAT_2FA_ENTRY, { includeDeleted: true })
      .map(viewToSnapshotEntry)
      .sort((a, b) => cmpStr(a.id, b.id));
    const groups = this.vault
      .list(VAULT_CAT_2FA_GROUP, { includeDeleted: true })
      .map(viewToSnapshotGroup)
      .sort((a, b) => cmpStr(a.id, b.id));
    const tags = this.vault
      .list(VAULT_CAT_2FA_TAG, { includeDeleted: true })
      .map(viewToSnapshotTag)
      .sort((a, b) => cmpStr(a.id, b.id));
    return { schema: 2, entries, groups, tags };
  }
}
