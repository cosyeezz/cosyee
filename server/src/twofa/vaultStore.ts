// 基于通用加密存储 VaultService（第二版类型模型）的 2FA 存储实现：
// 每个 2FA 条目映射为带 login + otp 类型的 vault 条目（otp.seed 为 🔒 敏感参数），
// 分组映射为 vault_tags(kind='group')（name 为转义后的路径），标签映射为 vault_tags(kind='tag')。
// 与 TwoFaDb 保持完全一致的接口语义、错误类型与 version 乐观锁行为。
import crypto from 'node:crypto';
import {
  VaultConflictError,
  hlcMs,
  joinTagPath,
  splitTagPath,
  type VaultItemView,
  type VaultService,
  type VaultTagView,
} from '../vault/index.js';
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

export const VAULT_TYPE_LOGIN = 'login';
export const VAULT_TYPE_OTP = 'otp';

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isoFromHlc(hlc: string | null | undefined, fallback: string): string {
  const ms = hlcMs(hlc);
  return ms > 0 ? new Date(ms).toISOString() : fallback;
}

/** 计算条目的 updatedAt：优先保留 u.updatedAt 精确串，若通用接口以更新的 HLC 改过则取 HLC 时间 */
function resolveEntryUpdatedAt(v: VaultItemView): string {
  const fallbackIso = isoFromHlc(v.updatedHlc, new Date(0).toISOString());
  const raw = v.ui.updatedAt;
  if (typeof raw === 'string' && raw) {
    const rawMs = Date.parse(raw);
    const hlcTime = hlcMs(v.updatedHlc);
    if (Number.isFinite(rawMs) && hlcTime > rawMs) {
      return fallbackIso;
    }
    return raw;
  }
  return fallbackIso;
}

/** 判断 childPath 是否为 parentPath 的后代路径（按转义后的段边界严格匹配） */
function isDescendantPath(childPath: string, parentPath: string): boolean {
  const parentSegs = splitTagPath(parentPath);
  const childSegs = splitTagPath(childPath);
  if (childSegs.length <= parentSegs.length) return false;
  for (let i = 0; i < parentSegs.length; i++) {
    if (childSegs[i] !== parentSegs[i]) return false;
  }
  return true;
}

interface TagIndex {
  groupsByName: Map<string, VaultTagView>;
  groupsById: Map<string, VaultTagView>;
  tagsByName: Map<string, VaultTagView>;
  tagsById: Map<string, VaultTagView>;
  allByName: Map<string, VaultTagView>;
}

export class VaultTwoFaStore implements TwoFaStore {
  constructor(
    private readonly vault: VaultService,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private nowIso(): string {
    return this.now().toISOString();
  }

  private buildTagIndex(includeDeleted = false): TagIndex {
    const all = this.vault.listTags({ includeDeleted });
    const groupsByName = new Map<string, VaultTagView>();
    const groupsById = new Map<string, VaultTagView>();
    const tagsByName = new Map<string, VaultTagView>();
    const tagsById = new Map<string, VaultTagView>();
    const allByName = new Map<string, VaultTagView>();
    for (const t of all) {
      allByName.set(t.name, t);
      if (t.kind === 'group') {
        groupsByName.set(t.name, t);
        // 若存在同 id 的已删旧名与活跃新名，活跃记录优先
        const prev = groupsById.get(t.id);
        if (!prev || (prev.del !== null && t.del === null) || t.rev > prev.rev) {
          groupsById.set(t.id, t);
        }
      } else {
        tagsByName.set(t.name, t);
        const prev = tagsById.get(t.id);
        if (!prev || (prev.del !== null && t.del === null) || t.rev > prev.rev) {
          tagsById.set(t.id, t);
        }
      }
    }
    return { groupsByName, groupsById, tagsByName, tagsById, allByName };
  }

  private tagToGroup(t: VaultTagView, groupsByName: Map<string, VaultTagView>): TwoFaGroup {
    const parentId = t.parent ? (groupsByName.get(t.parent)?.id ?? null) : null;
    const segs = splitTagPath(t.name);
    const name = t.label || segs[segs.length - 1] || t.name;
    return {
      id: t.id,
      parentId,
      name,
      sort: typeof t.sort === 'number' && Number.isFinite(t.sort) ? t.sort : 0,
      updatedAt: isoFromHlc(t.updated, new Date(0).toISOString()),
      version: t.rev,
    };
  }

  private tagToTwoFaTag(t: VaultTagView): TwoFaTag {
    const colorRaw = t.color;
    const color: TwoFaTagColor =
      typeof colorRaw === 'string' && (TWOFA_TAG_COLORS as readonly string[]).includes(colorRaw)
        ? (colorRaw as TwoFaTagColor)
        : 'slate';
    return {
      id: t.id,
      name: t.label || t.name,
      color,
      updatedAt: isoFromHlc(t.updated, new Date(0).toISOString()),
      version: t.rev,
    };
  }

  private itemToEntry(v: VaultItemView, idx: TagIndex): TwoFaEntry {
    const updatedAt = resolveEntryUpdatedAt(v);
    const createdAt = typeof v.ui.createdAt === 'string' && v.ui.createdAt ? v.ui.createdAt : updatedAt;
    const algRaw = v.params['otp.algorithm'];
    const algorithm: TwoFaAlgorithm = algRaw === 'SHA256' || algRaw === 'SHA512' ? algRaw : 'SHA1';
    const digits: 6 | 8 = v.params['otp.digits'] === 8 ? 8 : 6;
    const periodRaw = v.params['otp.period'];
    const period = typeof periodRaw === 'number' && Number.isFinite(periodRaw) && periodRaw > 0 ? periodRaw : 30;
    const sortRaw = v.ui.sort;
    const sort = typeof sortRaw === 'number' && Number.isFinite(sortRaw) ? sortRaw : 0;
    const account = typeof v.params['login.username'] === 'string' ? v.params['login.username'] : '';
    const secret = this.vault.revealParam(v.id, 'otp.seed') ?? '';
    const note = v.note ? v.note : undefined;

    // 从条目携带的标签中解析分组与普通标签：
    // - 命中活跃 group 定义 → groupId（孤立路径标签不匹配则留在根目录 groupId=null，条目标签原样保留）
    // - 命中活跃 tag 定义 → tags（保存稳定 tag.id）
    let groupId: string | null = null;
    const tags: string[] = [];
    const seenTagIds = new Set<string>();
    for (const tagName of v.tags) {
      const grp = idx.groupsByName.get(tagName);
      if (grp && !grp.del) {
        if (groupId === null) groupId = grp.id;
        continue;
      }
      const tag = idx.tagsByName.get(tagName);
      if (tag && !tag.del && !seenTagIds.has(tag.id)) {
        seenTagIds.add(tag.id);
        tags.push(tag.id);
      }
    }

    return {
      id: v.id,
      issuer: v.title,
      account,
      secret,
      algorithm,
      digits,
      period,
      groupId,
      pinned: v.ui.pinned === true,
      tags,
      ...(note ? { note } : {}),
      sort,
      createdAt,
      updatedAt,
      version: v.rev,
    };
  }

  /** 所有条目（含已删除墓碑）中最大的 sort 再加一个步长；空库返回 0 */
  private nextEntrySort(): number {
    const all = this.vault.listItems({ type: VAULT_TYPE_OTP, includeDeleted: true });
    let maxSort: number | null = null;
    for (const r of all) {
      const s = r.ui.sort;
      if (typeof s === 'number' && Number.isFinite(s)) {
        if (maxSort === null || s > maxSort) maxSort = s;
      }
    }
    return maxSort === null ? 0 : maxSort + ENTRY_SORT_STEP;
  }

  private resolveGroupTagOrThrow(groupId: string, idx: TagIndex): VaultTagView {
    const g = idx.groupsById.get(groupId);
    if (!g || g.del) throw new HttpError(400, '指定的分组不存在');
    return g;
  }

  private validateTagsInput(raw: unknown, idx: TagIndex): VaultTagView[] {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) throw new HttpError(400, 'tags 必须是数组');
    const unique: VaultTagView[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (typeof item !== 'string' || !item.trim()) throw new HttpError(400, '标签 id 不合法');
      if (seen.has(item)) continue;
      seen.add(item);
      const tag = idx.tagsById.get(item);
      if (!tag || tag.del) {
        throw new HttpError(400, `标签不存在：${item}`);
      }
      unique.push(tag);
    }
    return unique;
  }

  // ───────────── 读取 ─────────────

  listEntries(): TwoFaEntry[] {
    const idx = this.buildTagIndex(false);
    return this.vault
      .listItems({ type: VAULT_TYPE_OTP })
      .map((v) => this.itemToEntry(v, idx))
      .sort((a, b) => a.sort - b.sort || cmpStr(a.createdAt, b.createdAt) || cmpStr(a.id, b.id));
  }

  getEntry(id: string): TwoFaEntry | null {
    const v = this.vault.getItem(id);
    if (!v || !v.types.includes(VAULT_TYPE_OTP)) return null;
    const idx = this.buildTagIndex(false);
    return this.itemToEntry(v, idx);
  }

  listGroups(): TwoFaGroup[] {
    const idx = this.buildTagIndex(false);
    return [...idx.groupsByName.values()]
      .map((t) => this.tagToGroup(t, idx.groupsByName))
      .sort((a, b) => a.sort - b.sort || cmpStr(a.name, b.name));
  }

  listTags(): TwoFaTag[] {
    const idx = this.buildTagIndex(false);
    return [...idx.tagsByName.values()]
      .map((t) => this.tagToTwoFaTag(t))
      .sort((a, b) => cmpStr(a.name, b.name));
  }

  getUsageMap(): Record<string, TwoFaUsage> {
    const out: Record<string, TwoFaUsage> = {};
    for (const v of this.vault.listItems({ type: VAULT_TYPE_OTP })) {
      const count = v.uses ?? 0;
      const lastUsedAt = typeof v.ui.lastUsedAt === 'string' && v.ui.lastUsedAt ? v.ui.lastUsedAt : null;
      if (count > 0 || lastUsedAt !== null) {
        out[v.id] = { count, lastUsedAt };
      }
    }
    return out;
  }

  hasAnyData(): boolean {
    if (this.vault.listItems({ type: VAULT_TYPE_OTP, includeDeleted: true }).length > 0) return true;
    if (this.vault.listTags({ includeDeleted: true }).length > 0) return true;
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
    const note = parseTwoFaOptionalString(input.note, 'note', 1000);

    const idx = this.buildTagIndex(false);
    let groupTag: VaultTagView | null = null;
    if (input.groupId !== undefined && input.groupId !== null && input.groupId !== '') {
      if (typeof input.groupId !== 'string') throw new HttpError(400, 'groupId 不合法');
      groupTag = this.resolveGroupTagOrThrow(input.groupId, idx);
    }

    const tagViews = this.validateTagsInput(input.tags, idx);
    const id = crypto.randomUUID();
    const now = this.nowIso();
    const sort = this.nextEntrySort();

    const g: Record<string, 0 | 1> = {};
    if (groupTag) g[groupTag.name] = 1;
    for (const t of tagViews) g[t.name] = 1;

    const view = this.vault.putItem(
      id,
      {
        f: { title: issuer, note },
        t: { [VAULT_TYPE_LOGIN]: 1, [VAULT_TYPE_OTP]: 1 },
        g,
        p: {
          'login.username': account,
          'otp.algorithm': algorithm,
          'otp.digits': digits,
          'otp.period': period,
        },
        u: {
          pinned,
          sort,
          createdAt: now,
          updatedAt: now,
        },
      },
      {
        secrets: { 'otp.seed': secret },
      },
    );
    return this.itemToEntry(view, idx);
  }

  updateEntry(id: string, input: Record<string, unknown>): TwoFaEntry {
    const version = parseTwoFaVersion(input.version);
    const existingView = this.vault.getItem(id);
    if (!existingView || !existingView.types.includes(VAULT_TYPE_OTP)) {
      throw new HttpError(404, '条目不存在');
    }
    const idx = this.buildTagIndex(false);
    const existing = this.itemToEntry(existingView, idx);
    if (existing.version !== version) throw new TwoFaConflictError(existing);

    const issuer = input.issuer !== undefined ? parseTwoFaRequiredString(input.issuer, 'issuer', 200) : existing.issuer;
    const account = input.account !== undefined ? parseTwoFaOptionalString(input.account, 'account', 200) : existing.account;
    const secretChanged = input.secret !== undefined;
    const secret = secretChanged ? normalizeBase32Secret(input.secret) : existing.secret;
    const algorithm = input.algorithm !== undefined ? normalizeAlgorithm(input.algorithm) : existing.algorithm;
    const digits = input.digits !== undefined ? normalizeDigits(input.digits) : existing.digits;
    const period = input.period !== undefined ? normalizePeriod(input.period) : existing.period;
    const pinned = input.pinned !== undefined ? input.pinned === true : existing.pinned;

    // 增量更新条目上的分组标签与普通标签，保留条目上可能存在的孤立/自定义标签
    const gPatch: Record<string, 0 | 1> = {};
    if (input.groupId !== undefined) {
      let nextGroupTag: VaultTagView | null = null;
      if (input.groupId === null || input.groupId === '') {
        nextGroupTag = null;
      } else if (typeof input.groupId === 'string') {
        nextGroupTag = this.resolveGroupTagOrThrow(input.groupId, idx);
      } else {
        throw new HttpError(400, 'groupId 不合法');
      }
      // 清除条目上所有现有活跃分组标签
      for (const tagName of existingView.tags) {
        if (idx.groupsByName.has(tagName) && tagName !== nextGroupTag?.name) {
          gPatch[tagName] = 0;
        }
      }
      if (nextGroupTag) {
        gPatch[nextGroupTag.name] = 1;
      }
    }

    if (input.tags !== undefined) {
      const nextTags = this.validateTagsInput(input.tags, idx);
      const nextTagNames = new Set(nextTags.map((t) => t.name));
      for (const tagName of existingView.tags) {
        if (idx.tagsByName.has(tagName) && !nextTagNames.has(tagName)) {
          gPatch[tagName] = 0;
        }
      }
      for (const name of nextTagNames) {
        gPatch[name] = 1;
      }
    }

    let note = existing.note ?? '';
    if (input.note !== undefined) {
      note = parseTwoFaOptionalString(input.note, 'note', 1000);
    }

    let sort = existing.sort;
    if (input.sort !== undefined) {
      if (typeof input.sort !== 'number' || !Number.isFinite(input.sort)) throw new HttpError(400, 'sort 必须是有限数字');
      sort = input.sort;
    }

    const now = this.nowIso();
    try {
      const view = this.vault.putItem(
        id,
        {
          f: { title: issuer, note },
          t: { [VAULT_TYPE_LOGIN]: 1, [VAULT_TYPE_OTP]: 1 },
          ...(Object.keys(gPatch).length > 0 ? { g: gPatch } : {}),
          p: {
            'login.username': account,
            'otp.algorithm': algorithm,
            'otp.digits': digits,
            'otp.period': period,
          },
          u: {
            pinned,
            sort,
            updatedAt: now,
          },
        },
        {
          expectedRev: version,
          ...(secretChanged ? { secrets: { 'otp.seed': secret } } : {}),
        },
      );
      return this.itemToEntry(view, idx);
    } catch (e) {
      if (e instanceof VaultConflictError) {
        const cur = this.vault.getItem(id);
        if (cur && cur.types.includes(VAULT_TYPE_OTP)) {
          throw new TwoFaConflictError(this.itemToEntry(cur, idx));
        }
        throw new HttpError(404, '条目不存在');
      }
      throw e;
    }
  }

  deleteEntry(id: string, rawVersion: unknown): void {
    const version = parseTwoFaVersion(rawVersion);
    const existingView = this.vault.getItem(id);
    if (!existingView || !existingView.types.includes(VAULT_TYPE_OTP)) {
      throw new HttpError(404, '条目不存在');
    }
    const idx = this.buildTagIndex(false);
    const existing = this.itemToEntry(existingView, idx);
    if (existing.version !== version) throw new TwoFaConflictError(existing);

    try {
      this.vault.deleteItem(id, { expectedRev: version });
    } catch (e) {
      if (e instanceof VaultConflictError) {
        const cur = this.vault.getItem(id);
        if (cur && cur.types.includes(VAULT_TYPE_OTP)) {
          throw new TwoFaConflictError(this.itemToEntry(cur, idx));
        }
        throw new HttpError(404, '条目不存在');
      }
      throw e;
    }
  }

  // ───────────── 分组 CRUD ─────────────

  createGroup(input: Record<string, unknown>): TwoFaGroup {
    const name = parseTwoFaRequiredString(input.name, 'name', 100);
    const idx = this.buildTagIndex(false);
    let parentTag: VaultTagView | null = null;
    if (input.parentId !== undefined && input.parentId !== null && input.parentId !== '') {
      if (typeof input.parentId !== 'string') throw new HttpError(400, 'parentId 不合法');
      parentTag = this.resolveGroupTagOrThrow(input.parentId, idx);
    }

    let sort: number;
    if (input.sort !== undefined && input.sort !== null) {
      if (typeof input.sort !== 'number' || !Number.isSafeInteger(input.sort)) throw new HttpError(400, 'sort 必须是整数');
      sort = input.sort;
    } else {
      let maxSort = -1;
      for (const g of this.listGroups()) {
        if (g.parentId === (parentTag?.id ?? null) && g.sort > maxSort) maxSort = g.sort;
      }
      sort = maxSort + 1;
    }

    const newPath = parentTag ? joinTagPath([...splitTagPath(parentTag.name), name]) : joinTagPath([name]);
    const collision = idx.allByName.get(newPath);
    if (collision && !collision.del) {
      throw new HttpError(409, collision.kind === 'group' ? '同级已存在同名分组' : '已存在同名标签');
    }

    const id = crypto.randomUUID();
    const tag = this.vault.putTag(newPath, {
      id,
      kind: 'group',
      label: name,
      parent: parentTag?.name ?? null,
      color: null,
      sort,
    });
    const nextIdx = this.buildTagIndex(false);
    return this.tagToGroup(tag, nextIdx.groupsByName);
  }

  updateGroup(id: string, input: Record<string, unknown>): TwoFaGroup {
    const version = parseTwoFaVersion(input.version);
    const idx = this.buildTagIndex(false);
    const existingTag = idx.groupsById.get(id);
    if (!existingTag || existingTag.del) throw new HttpError(404, '分组不存在');
    const existing = this.tagToGroup(existingTag, idx.groupsByName);
    if (existing.version !== version) throw new TwoFaConflictError(existing);

    const name = input.name !== undefined ? parseTwoFaRequiredString(input.name, 'name', 100) : existing.name;
    let sort = existing.sort;
    if (input.sort !== undefined) {
      if (typeof input.sort !== 'number' || !Number.isSafeInteger(input.sort)) throw new HttpError(400, 'sort 必须是整数');
      sort = input.sort;
    }

    let parentId = existing.parentId;
    let parentTag: VaultTagView | null = existingTag.parent ? (idx.groupsByName.get(existingTag.parent) ?? null) : null;
    if (input.parentId !== undefined) {
      if (input.parentId === null || input.parentId === '') {
        parentId = null;
        parentTag = null;
      } else if (typeof input.parentId === 'string') {
        if (input.parentId === id) throw new HttpError(400, '不能将分组移动到自身下面');
        parentTag = this.resolveGroupTagOrThrow(input.parentId, idx);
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

    const newParentName = parentId ? (parentTag?.name ?? null) : null;
    const newPath = newParentName ? joinTagPath([...splitTagPath(newParentName), name]) : joinTagPath([name]);

    try {
      if (newPath !== existingTag.name) {
        const oldPath = existingTag.name;
        const oldSegs = splitTagPath(oldPath);
        const newSegs = splitTagPath(newPath);

        // 收集所有后代分组（按路径深度升序）
        const descendants = [...idx.groupsByName.values()]
          .filter((g) => isDescendantPath(g.name, oldPath))
          .sort((a, b) => splitTagPath(a.name).length - splitTagPath(b.name).length);

        const movingOldPaths = new Set<string>([oldPath, ...descendants.map((d) => d.name)]);
        const plannedMoves: Array<{ desc: VaultTagView; nextPath: string; nextParent: string }> = [];
        for (const desc of descendants) {
          const descSegs = splitTagPath(desc.name);
          const suffix = descSegs.slice(oldSegs.length);
          const nextDescPath = joinTagPath([...newSegs, ...suffix]);
          const nextDescParent = joinTagPath([...newSegs, ...suffix.slice(0, -1)]);
          plannedMoves.push({ desc, nextPath: nextDescPath, nextParent: nextDescParent });
        }

        // 检查目标路径与后代目标路径是否与子树外的活跃标签冲突
        const targetPaths = [newPath, ...plannedMoves.map((m) => m.nextPath)];
        for (const tp of targetPaths) {
          const hit = idx.allByName.get(tp);
          if (hit && !hit.del && !movingOldPaths.has(tp)) {
            throw new HttpError(409, hit.kind === 'group' ? '同级已存在同名分组' : '已存在同名标签');
          }
        }

        const { tag: renamed } = this.vault.renameTag(oldPath, newPath, {
          expectedRev: version,
          label: name,
          parent: newParentName,
          sort,
        });
        for (const move of plannedMoves) {
          this.vault.renameTag(move.desc.name, move.nextPath, {
            label: move.desc.label,
            parent: move.nextParent,
            keepRev: true,
          });
        }
        const nextIdx = this.buildTagIndex(false);
        return this.tagToGroup(renamed, nextIdx.groupsByName);
      }

      const updated = this.vault.putTag(
        existingTag.name,
        { label: name, parent: newParentName, sort },
        { expectedRev: version, forceBump: true },
      );
      const nextIdx = this.buildTagIndex(false);
      return this.tagToGroup(updated, nextIdx.groupsByName);
    } catch (e) {
      if (e instanceof VaultConflictError) {
        const latestIdx = this.buildTagIndex(false);
        const cur = latestIdx.groupsById.get(id);
        if (cur && !cur.del) throw new TwoFaConflictError(this.tagToGroup(cur, latestIdx.groupsByName));
        throw new HttpError(404, '分组不存在');
      }
      throw e;
    }
  }

  deleteGroup(id: string, mode: unknown, rawVersion: unknown): void {
    if (mode !== 'all' && mode !== 'lift') throw new HttpError(400, 'mode 必须是 all 或 lift');
    const version = parseTwoFaVersion(rawVersion);

    const idx = this.buildTagIndex(false);
    const existingTag = idx.groupsById.get(id);
    if (!existingTag || existingTag.del) throw new HttpError(404, '分组不存在');
    const existing = this.tagToGroup(existingTag, idx.groupsByName);
    if (existing.version !== version) throw new TwoFaConflictError(existing);

    const oldPath = existingTag.name;
    const oldSegs = splitTagPath(oldPath);
    const parentPath = existingTag.parent;
    const parentSegs = parentPath ? splitTagPath(parentPath) : [];

    // 收集全部后代分组（浅到深）
    const descendants = [...idx.groupsByName.values()]
      .filter((g) => isDescendantPath(g.name, oldPath))
      .sort((a, b) => splitTagPath(a.name).length - splitTagPath(b.name).length);

    if (mode === 'lift') {
      // 先软删除当前分组（带乐观锁），再把所有后代分组路径上移一层，并把当前分组下的条目移到上级分组
      this.vault.deleteTag(oldPath, { expectedRev: version });
      for (const desc of descendants) {
        const descSegs = splitTagPath(desc.name);
        const suffix = descSegs.slice(oldSegs.length);
        const liftedSegs = [...parentSegs, ...suffix];
        const liftedPath = joinTagPath(liftedSegs);
        const liftedParent = liftedSegs.length > 1 ? joinTagPath(liftedSegs.slice(0, -1)) : null;
        if (liftedPath !== desc.name) {
          this.vault.renameTag(desc.name, liftedPath, {
            label: desc.label,
            parent: liftedParent,
          });
        }
      }
      const now = this.nowIso();
      for (const item of this.vault.listItems({ type: VAULT_TYPE_OTP })) {
        if (!item.tags.includes(oldPath)) continue;
        const gPatch: Record<string, 0 | 1> = { [oldPath]: 0 };
        if (parentPath) gPatch[parentPath] = 1;
        this.vault.putItem(item.id, { g: gPatch, u: { updatedAt: now } });
      }
      return;
    }

    // mode === 'all'：软删除当前分组、所有后代分组，以及这些分组下的全部条目
    const targetPaths = new Set<string>([oldPath, ...descendants.map((d) => d.name)]);
    this.vault.deleteTag(oldPath, { expectedRev: version });
    for (const desc of descendants) {
      this.vault.deleteTag(desc.name);
    }
    for (const item of this.vault.listItems({ type: VAULT_TYPE_OTP })) {
      if (item.tags.some((t) => targetPaths.has(t))) {
        this.vault.deleteItem(item.id);
      }
    }
  }

  // ───────────── 标签 CRUD ─────────────

  createTag(input: Record<string, unknown>): TwoFaTag {
    const name = parseTwoFaRequiredString(input.name, 'name', 50);
    const color = parseTwoFaTagColor(input.color);

    const idx = this.buildTagIndex(false);
    const lower = name.toLowerCase();
    for (const t of idx.tagsByName.values()) {
      if ((t.label || t.name).toLowerCase() === lower) {
        throw new HttpError(409, '同名标签已存在');
      }
    }
    const collision = idx.allByName.get(name);
    if (collision && !collision.del) {
      throw new HttpError(409, '同名标签已存在');
    }

    const id = crypto.randomUUID();
    const view = this.vault.putTag(name, {
      id,
      kind: 'tag',
      label: name,
      parent: null,
      color,
      sort: 0,
    });
    return this.tagToTwoFaTag(view);
  }

  updateTag(id: string, input: Record<string, unknown>): TwoFaTag {
    const version = parseTwoFaVersion(input.version);
    const idx = this.buildTagIndex(false);
    const existingTag = idx.tagsById.get(id);
    if (!existingTag || existingTag.del) throw new HttpError(404, '标签不存在');
    const existing = this.tagToTwoFaTag(existingTag);
    if (existing.version !== version) throw new TwoFaConflictError(existing);

    const name = input.name !== undefined ? parseTwoFaRequiredString(input.name, 'name', 50) : existing.name;
    const color = input.color !== undefined ? parseTwoFaTagColor(input.color) : existing.color;

    if (name.toLowerCase() !== existing.name.toLowerCase()) {
      const lower = name.toLowerCase();
      for (const t of idx.tagsByName.values()) {
        if (t.id !== id && (t.label || t.name).toLowerCase() === lower) {
          throw new HttpError(409, '同名标签已存在');
        }
      }
    }
    if (name !== existingTag.name) {
      const collision = idx.allByName.get(name);
      if (collision && !collision.del && collision.id !== id) {
        throw new HttpError(409, '同名标签已存在');
      }
    }

    try {
      if (name !== existingTag.name) {
        const { tag: renamed } = this.vault.renameTag(existingTag.name, name, {
          expectedRev: version,
          label: name,
          parent: null,
          color,
        });
        return this.tagToTwoFaTag(renamed);
      }
      const updated = this.vault.putTag(
        existingTag.name,
        { label: name, color },
        { expectedRev: version, forceBump: true },
      );
      return this.tagToTwoFaTag(updated);
    } catch (e) {
      if (e instanceof VaultConflictError) {
        const latestIdx = this.buildTagIndex(false);
        const cur = latestIdx.tagsById.get(id);
        if (cur && !cur.del) throw new TwoFaConflictError(this.tagToTwoFaTag(cur));
        throw new HttpError(404, '标签不存在');
      }
      throw e;
    }
  }

  deleteTag(id: string, rawVersion: unknown): void {
    const version = parseTwoFaVersion(rawVersion);
    const idx = this.buildTagIndex(false);
    const existingTag = idx.tagsById.get(id);
    if (!existingTag || existingTag.del) throw new HttpError(404, '标签不存在');
    const existing = this.tagToTwoFaTag(existingTag);
    if (existing.version !== version) throw new TwoFaConflictError(existing);

    const now = this.nowIso();
    this.vault.deleteTag(existingTag.name, { expectedRev: version });

    // 级联从所有未删除条目的标签集中移除该标签，并递增条目 rev / updatedAt
    for (const item of this.vault.listItems({ type: VAULT_TYPE_OTP })) {
      if (!item.tags.includes(existingTag.name)) continue;
      this.vault.putItem(item.id, {
        g: { [existingTag.name]: 0 },
        u: { updatedAt: now },
      });
    }
  }

  // ───────────── 使用统计 ─────────────

  bumpUsage(entryId: string): TwoFaUsage {
    const existing = this.vault.getItem(entryId);
    if (!existing || !existing.types.includes(VAULT_TYPE_OTP)) {
      throw new HttpError(404, '条目不存在');
    }
    const now = this.nowIso();
    this.vault.incrementCounter(entryId, 1, { keepRev: true });
    const updated = this.vault.putItem(entryId, { u: { lastUsedAt: now } }, { keepRev: true });
    return {
      count: updated.uses ?? 0,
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
    const idx = this.buildTagIndex(false);
    let groupTag: VaultTagView | null = null;
    if (opts.groupId !== undefined && opts.groupId !== null && opts.groupId !== '') {
      if (typeof opts.groupId !== 'string') throw new HttpError(400, 'groupId 不合法');
      groupTag = this.resolveGroupTagOrThrow(opts.groupId, idx);
    }
    const tagViews = this.validateTagsInput(opts.tags, idx);
    const g: Record<string, 0 | 1> = {};
    if (groupTag) g[groupTag.name] = 1;
    for (const t of tagViews) g[t.name] = 1;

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
      this.vault.putItem(
        crypto.randomUUID(),
        {
          f: { title: item.issuer, note: '' },
          t: { [VAULT_TYPE_LOGIN]: 1, [VAULT_TYPE_OTP]: 1 },
          g,
          p: {
            'login.username': item.account,
            'otp.algorithm': item.algorithm,
            'otp.digits': item.digits,
            'otp.period': item.period,
          },
          u: {
            pinned: false,
            sort,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          secrets: { 'otp.seed': item.secret },
        },
      );
      sort += ENTRY_SORT_STEP;
      added++;
    });

    return { added, skipped };
  }

  // ───────────── 快照导出 ─────────────

  exportSnapshot(): TwoFaSnapshot {
    const idx = this.buildTagIndex(true);
    const entries: SnapshotEntry[] = this.vault
      .listItems({ type: VAULT_TYPE_OTP, includeDeleted: true })
      .map((v) => ({
        ...this.itemToEntry(v, idx),
        deletedAt: v.del ? isoFromHlc(v.del, new Date(0).toISOString()) : null,
      }))
      .sort((a, b) => cmpStr(a.id, b.id));

    const groups: SnapshotGroup[] = [...idx.groupsById.values()]
      .map((t) => ({
        ...this.tagToGroup(t, idx.groupsByName),
        deletedAt: t.del ? isoFromHlc(t.del, new Date(0).toISOString()) : null,
      }))
      .sort((a, b) => cmpStr(a.id, b.id));

    const tags: SnapshotTag[] = [...idx.tagsById.values()]
      .map((t) => ({
        ...this.tagToTwoFaTag(t),
        deletedAt: t.del ? isoFromHlc(t.del, new Date(0).toISOString()) : null,
      }))
      .sort((a, b) => cmpStr(a.id, b.id));

    return { schema: 2, entries, groups, tags };
  }
}
