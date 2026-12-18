// 浏览器标签页归属模型（纯逻辑，不碰 CDP）：
// - 每条记录为 targetId → { owner, origin?, url }；没有记录的页签归用户（'main'）
// - 每个调用方记录一个当前页，由它最近操作的页签更新
// - 弹窗沿 openerId 继承打开者的归属（支持多级弹窗）
// - 移交支持记录 origin（借出方，供委派结束时归还用）
// - 落盘到 <dataDir>/owners/<profileId>.json（0600、防抖写、原子替换、坏文件容错）：
//   记录 Chrome 实例标识；服务重启且 Chrome 仍是同一个时按 targetId 恢复，换了新 Chrome 时保留主会话的来源、暂停和网址清单（最多 5 条，暂停页可用空白占位）
import fs from 'node:fs';
import path from 'node:path';
import { isSessionCaller, USER_BROWSER_CALLER } from './caller.js';

export const MAX_RESTORE_URLS = 5;
const DEFAULT_DEBOUNCE_MS = 150;
let tmpSeq = 0;

export interface TabRecord {
  owner: string;
  /** 借出方（仅移交给委派时记录，委派结束时据此归还） */
  origin?: string;
  url: string;
}

export interface TabOwnershipOptions {
  /** 落盘文件路径（<dataDir>/owners/<profileId>.json）；不传则仅内存运行 */
  filePath?: string;
  /** 防抖落盘间隔（毫秒），默认 150 */
  debounceMs?: number;
}

interface RestoreTab {
  url: string;
  source?: string;
  paused?: boolean;
}

interface PersistedOwners {
  paused?: string[];
  chromeInstance: string | null;
  tabs: Record<string, TabRecord>;
  current: Record<string, string>;
  sessionUrls: Record<string, (string | RestoreTab)[]>;
  seen?: string[];
}

/** 只有 http/https 网址允许在 Chrome 重启后为主会话重建 */
export function isRestorableSessionUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/** 只有暂停页允许用空白页替代无法恢复的地址。 */
function restoreUrl(url: unknown, paused: boolean): string | undefined {
  if (typeof url === 'string' && isRestorableSessionUrl(url)) return url;
  return paused ? 'about:blank' : undefined;
}

/** 优先给暂停页留位置，保留入选页之间的当前页顺序。 */
function limitRestoreTabs(tabs: RestoreTab[]): RestoreTab[] {
  if (tabs.length <= MAX_RESTORE_URLS) return tabs;
  const paused = tabs.filter(t => t.paused);
  let free = MAX_RESTORE_URLS - paused.length;
  if (free < 0) {
    // 超限的接管不借用其他网页，末位用无来源占位，按未知接管流程确认。
    return [...paused.slice(0, MAX_RESTORE_URLS - 1), { url: 'about:blank', paused: true }];
  }
  return tabs.filter(t => t.paused || free-- > 0);
}

export class TabOwnership {
  private readonly filePath: string | null;
  private readonly debounceMs: number;
  private chromeInstanceId: string | null = null;
  private tabs = new Map<string, TabRecord>();
  private current = new Map<string, string>();
  private sessionUrls = new Map<string, RestoreTab[]>();
  readonly paused = new Map<string, symbol>();
  private readonly unsavedPauses = new Map<string, symbol>();
  /** 已经见过的 targetId 集合：弹窗继承只作用于从未见过的 targetId，避免移交后被轮询误判回原主人 */
  private seen = new Map<string, number>();
  private revision = 0;
  private saveTimer: NodeJS.Timeout | null = null;
  /** 每次落盘快照（同步或异步）递增，旧异步快照据此放弃，避免覆盖更新的同步写入 */
  private saveVersion = 0;
  private asyncSaving = false;
  private asyncQueued = false;
  private asyncWaiters: Array<() => void> = [];

  constructor(opts: TabOwnershipOptions = {}) {
    this.filePath = opts.filePath ?? null;
    this.debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  }

  /** 查询页签归属；未登记即归用户（'main'） */
  ownerOf(targetId: string): string {
    return this.tabs.get(targetId)?.owner ?? USER_BROWSER_CALLER;
  }

  /** 读取页签的完整归属记录；归用户（未登记）返回 null */
  recordOf(targetId: string): TabRecord | null {
    const rec = this.tabs.get(targetId);
    return rec ? { ...rec } : null;
  }

  /** 是否归非用户调用方（主会话或委派子代理） */
  isNonUser(targetId: string): boolean {
    return this.tabs.has(targetId);
  }

  snapshotRevision(): number {
    return this.revision;
  }

  pause(targetId: string): void {
    this.seen.set(targetId, ++this.revision);
    this.paused.set(targetId, Symbol());
  }

  /** 重试只补写失败的暂停代次，保留继续操作正在核对的代次。 */
  savePauseSync(targetId: string): boolean {
    const version = this.paused.get(targetId);
    if (version && this.unsavedPauses.get(targetId) !== version) return true;
    if (!version) this.pause(targetId);
    if (this.saveSync()) return true;
    for (const [id, pending] of this.unsavedPauses) {
      if (this.paused.get(id) !== pending) this.unsavedPauses.delete(id);
    }
    this.unsavedPauses.set(targetId, this.paused.get(targetId)!);
    return false;
  }

  /** 标记页签已见过（不改变归属）；已见过的页签后续不再触发按 openerId 继承 */
  markSeen(targetId: string): void {
    if (!targetId || this.seen.has(targetId)) return;
    this.seen.set(targetId, ++this.revision);
    this.scheduleSave();
  }

  /** 是否已见过该页签 */
  hasSeen(targetId: string): boolean {
    return this.seen.has(targetId);
  }

  /** 登记新页签归属 */
  claim(targetId: string, owner: string, url = ''): void {
    if (!targetId || !owner) return;
    this.seen.set(targetId, ++this.revision);
    if (owner === USER_BROWSER_CALLER) {
      this.tabs.delete(targetId);
      this.current.set(USER_BROWSER_CALLER, targetId);
      this.scheduleSave();
      return;
    }
    this.tabs.set(targetId, { owner, url });
    this.current.set(owner, targetId);
    this.scheduleSave();
  }

  /** 弹窗按 openerId 继承归属；只对从未见过的 targetId 继承；已有归属或已见过时不变动；返回继承后的 owner（归用户或未继承时返回 null） */
  inherit(targetId: string, openerId: string | undefined, url = ''): string | null {
    if (!targetId) return null;
    const existing = this.tabs.get(targetId);
    if (existing) {
      if (!this.seen.has(targetId)) {
        this.seen.set(targetId, ++this.revision);
        this.scheduleSave();
      }
      return existing.owner;
    }
    if (this.seen.has(targetId)) return null;
    this.seen.set(targetId, ++this.revision);
    if (!openerId) {
      this.scheduleSave();
      return null;
    }
    const parent = this.tabs.get(openerId);
    if (!parent) {
      this.scheduleSave();
      return null;
    }
    this.tabs.set(targetId, { owner: parent.owner, url });
    if (!this.current.has(parent.owner)) {
      this.current.set(parent.owner, targetId);
    }
    this.scheduleSave();
    return parent.owner;
  }

  /** 按目标列表迭代补齐多级弹窗归属（弹窗里再弹窗）；只对本次调用前从未见过的 targetId 继承；返回是否有新增继承 */
  inheritFromTargets(targets: ReadonlyArray<{ targetId: string; openerId?: string; url?: string }>): boolean {
    const unseen = new Set<string>();
    let seenChanged = false;
    for (const t of targets) {
      if (!t.targetId) continue;
      if (!this.seen.has(t.targetId)) {
        this.seen.set(t.targetId, ++this.revision);
        seenChanged = true;
        if (!this.tabs.has(t.targetId)) unseen.add(t.targetId);
      }
    }
    let changed = false;
    if (unseen.size > 0) {
      for (let grew = true; grew; ) {
        grew = false;
        for (const t of targets) {
          if (!unseen.has(t.targetId) || this.tabs.has(t.targetId) || !t.openerId) continue;
          const parent = this.tabs.get(t.openerId);
          if (parent) {
            this.tabs.set(t.targetId, { owner: parent.owner, url: t.url ?? '' });
            if (!this.current.has(parent.owner)) {
              this.current.set(parent.owner, t.targetId);
            }
            grew = true;
            changed = true;
          }
        }
      }
    }
    if (changed || seenChanged) this.scheduleSave();
    return changed;
  }

  /** 移交页签归属；opts.recordOrigin=true 时记录借出方（已有 origin 则沿用原借出方），否则清除 origin */
  transfer(
    targetId: string,
    toOwner: string,
    opts?: { recordOrigin?: boolean; url?: string; keepCurrent?: boolean },
  ): { from: string; to: string; origin?: string } {
    const from = this.ownerOf(targetId);
    const prev = this.tabs.get(targetId);
    const url = opts?.url ?? prev?.url ?? '';
    this.seen.set(targetId, ++this.revision);

    if (toOwner === USER_BROWSER_CALLER) {
      this.tabs.delete(targetId);
      if (from !== USER_BROWSER_CALLER && this.current.get(from) === targetId) {
        this.repairCurrent(from);
      }
      if (!opts?.keepCurrent) this.current.set(USER_BROWSER_CALLER, targetId);
      this.scheduleSave();
      return { from, to: USER_BROWSER_CALLER };
    }

    const origin = opts?.recordOrigin ? (prev?.origin ?? from) : undefined;
    this.tabs.set(targetId, { owner: toOwner, ...(origin ? { origin } : {}), url });
    if (from !== toOwner && this.current.get(from) === targetId) {
      this.repairCurrent(from);
    }
    if (!opts?.keepCurrent) this.current.set(toOwner, targetId);
    this.scheduleSave();
    return { from, to: toOwner, ...(origin ? { origin } : {}) };
  }

  /** 恢复移交失败前的单条页签归属记录（含 origin） */
  restoreRecord(targetId: string, prev: TabRecord | null, currents?: {
    from: string; fromCurrent: string | null; to: string; toCurrent: string | null;
  }): void {
    if (!targetId) return;
    this.seen.set(targetId, ++this.revision);
    const cur = this.tabs.get(targetId);
    if (!prev) {
      this.tabs.delete(targetId);
      if (cur && this.current.get(cur.owner) === targetId) {
        this.repairCurrent(cur.owner);
      }
      this.current.set(USER_BROWSER_CALLER, targetId);
    } else {
      this.tabs.set(targetId, { ...prev });
      if (cur && cur.owner !== prev.owner && this.current.get(cur.owner) === targetId) {
        this.repairCurrent(cur.owner);
      }
      this.current.set(prev.owner, targetId);
    }
    if (currents) {
      for (const [owner, current] of [[currents.from, currents.fromCurrent], [currents.to, currents.toCurrent]] as const) {
        if (current) this.current.set(owner, current);
        else this.current.delete(owner);
      }
    }
    this.scheduleSave();
  }

  /** 更新调用方的当前页（中转每条带 targetId 的命令调用：无变化时纯内存 O(1) 返回，不触发写盘） */
  touch(caller: string, targetId: string, url?: string): void {
    if (!caller || !targetId) return;
    if (this.ownerOf(targetId) !== caller) return;
    let changed = false;
    if (!this.seen.has(targetId)) {
      this.seen.set(targetId, ++this.revision);
      changed = true;
    }
    if (this.current.get(caller) !== targetId) {
      this.current.set(caller, targetId);
      changed = true;
    }
    if (url !== undefined) {
      const rec = this.tabs.get(targetId);
      if (rec && rec.url !== url) {
        rec.url = url;
        changed = true;
      }
    }
    if (changed) this.scheduleSave();
  }

  /** 更新已登记页签的网址（供轮询与关闭前快照使用） */
  updateUrl(targetId: string, url: string): void {
    const rec = this.tabs.get(targetId);
    if (!rec || rec.url === url) return;
    rec.url = url;
    this.scheduleSave();
  }

  /** 某调用方拥有的全部页签 targetId（用户 'main' 不在登记表里，返回空数组） */
  tabsOf(caller: string): string[] {
    if (!caller || caller === USER_BROWSER_CALLER) return [];
    const out: string[] = [];
    for (const [tid, rec] of this.tabs) {
      if (rec.owner === caller) out.push(tid);
    }
    return out;
  }

  /** 某调用方拥有的全部页签完整记录（含 targetId / origin / url） */
  recordsOf(caller: string): Array<TabRecord & { targetId: string }> {
    if (!caller || caller === USER_BROWSER_CALLER) return [];
    const out: Array<TabRecord & { targetId: string }> = [];
    for (const [targetId, rec] of this.tabs) {
      if (rec.owner === caller) out.push({ targetId, ...rec });
    }
    return out;
  }

  /** 全部非用户页签的 targetId */
  ownedTargetIds(): string[] {
    return [...this.tabs.keys()];
  }

  /** 是否存在非用户页签 */
  hasNonUserTabs(): boolean {
    return this.tabs.size > 0;
  }

  /** 当前有页签的全部非用户调用方 */
  owners(): string[] {
    const set = new Set<string>();
    for (const rec of this.tabs.values()) set.add(rec.owner);
    return [...set];
  }

  /** 查询调用方的当前页 targetId；若已失效则回退到该调用方的第一张页签 */
  currentOf(caller: string): string | null {
    const cur = this.current.get(caller);
    if (cur) {
      if (caller === USER_BROWSER_CALLER) return cur;
      if (this.tabs.get(cur)?.owner === caller) return cur;
    }
    if (caller === USER_BROWSER_CALLER) return null;
    for (const [tid, rec] of this.tabs) {
      if (rec.owner === caller) return tid;
    }
    return null;
  }

  /** 移除单张已关闭的页签 */
  forget(targetId: string): boolean {
    const rec = this.tabs.get(targetId);
    let changed = this.paused.delete(targetId);
    if (rec) {
      this.tabs.delete(targetId);
      changed = true;
      if (this.current.get(rec.owner) === targetId) {
        this.repairCurrent(rec.owner);
      }
    }
    if (this.seen.delete(targetId)) {
      changed = true;
    }
    if (this.current.get(USER_BROWSER_CALLER) === targetId) {
      this.current.delete(USER_BROWSER_CALLER);
      changed = true;
    }
    if (changed) this.scheduleSave();
    return Boolean(rec);
  }

  /** 按当前存活的 targetId 集合清理已消失的页签，返回被移除的 targetId 列表 */
  prune(liveTargetIds: ReadonlySet<string>, revision = this.revision): string[] {
    const missing = (tid: string): boolean => !liveTargetIds.has(tid) && (this.seen.get(tid) ?? 0) <= revision;
    const removed: string[] = [];
    const affectedOwners = new Set<string>();
    for (const [tid, rec] of [...this.tabs.entries()]) {
      if (missing(tid)) {
        this.tabs.delete(tid);
        this.paused.delete(tid);
        removed.push(tid);
        affectedOwners.add(rec.owner);
      }
    }
    for (const tid of this.paused.keys()) {
      if (missing(tid)) {
        this.paused.delete(tid);
        removed.push(tid);
      }
    }
    let seenRemoved = false;
    const mainCur = this.current.get(USER_BROWSER_CALLER);
    if (mainCur && missing(mainCur)) this.current.delete(USER_BROWSER_CALLER);
    for (const tid of this.seen.keys()) {
      if (missing(tid)) {
        this.seen.delete(tid);
        seenRemoved = true;
      }
    }
    for (const owner of affectedOwners) {
      const cur = this.current.get(owner);
      if (cur && !this.tabs.has(cur)) this.repairCurrent(owner);
    }
    if (removed.length > 0 || seenRemoved) this.scheduleSave();
    return removed;
  }

  /** 释放某调用方的全部页签记录（删除归属与当前页），返回被释放的记录列表 */
  release(caller: string): Array<TabRecord & { targetId: string }> {
    if (!caller || caller === USER_BROWSER_CALLER) return [];
    const released: Array<TabRecord & { targetId: string }> = [];
    for (const [targetId, rec] of [...this.tabs.entries()]) {
      if (rec.owner === caller) {
        this.paused.delete(targetId);
        released.push({ targetId, ...rec });
        this.tabs.delete(targetId);
      }
    }
    const hadCurrent = this.current.delete(caller);
    const hadUrls = this.sessionUrls.delete(caller);
    if (released.length > 0 || hadCurrent || hadUrls) this.scheduleSave();
    return released;
  }

  /** 当前绑定的 Chrome 实例标识 */
  chromeInstance(): string | null {
    return this.chromeInstanceId;
  }

  /**
   * 汇总当前存活的主会话页签网址到 sessionUrls（Chrome 关闭前或换新实例前调用）：
   * - 仅保存主会话（caller 为 s + 14 位 hex），委派子代理不重建
   * - 仅导航到 http/https，暂停页可用空白占位，最多 5 条
   */
  snapshotSessionUrls(): void {
    const grouped = new Map<string, RestoreTab[]>();
    for (const [tid, rec] of this.tabs) {
      if (!isSessionCaller(rec.owner)) continue;
      const paused = this.paused.has(tid);
      const url = restoreUrl(rec.url, paused);
      if (!url) continue;
      let list = grouped.get(rec.owner);
      if (!list) {
        list = [];
        grouped.set(rec.owner, list);
      }
      const entry = { source: tid, url, paused };
      // 当前页放到首位，重建后作为默认绑定页
      if (this.current.get(rec.owner) === tid) {
        list.unshift(entry);
      } else {
        list.push(entry);
      }
    }
    for (const [owner, urls] of grouped) {
      // 重建中断后还可能有尚未消费的条目；只按来源去重，允许多个同网址页签。
      const remaining = this.pendingTabs(owner).filter(t => !t.source || !this.tabs.has(t.source));
      const sliced = limitRestoreTabs([...urls, ...remaining]);
      if (sliced.length > 0) {
        this.sessionUrls.set(owner, sliced);
      }
    }
  }

  /**
   * 绑定当前运行的 Chrome 实例标识：
   * - 仍是同一个 Chrome（服务重启后重连）→ 保留全部 targetId 归属与当前页，返回 'same'
   * - 换了新 Chrome → 先把主会话网址收入 sessionUrls，清空旧 targetId 归属与当前页，返回 'new'
   */
  bindChromeInstance(instanceId: string): 'same' | 'new' {
    if (!instanceId) return 'same';
    if (this.chromeInstanceId === instanceId) return 'same';
    const hadPrev = this.chromeInstanceId !== null || this.tabs.size > 0;
    if (this.tabs.size > 0 || this.seen.size > 0) {
      this.snapshotSessionUrls();
      this.tabs.clear();
      this.current.clear();
      this.seen.clear();
    }
    this.paused.clear();
    this.chromeInstanceId = instanceId;
    this.saveSync();
    return hadPrev ? 'new' : 'same';
  }

  /** 查询某主会话待重建的网址清单（最多 5 条，含暂停占位；非主会话始终返回空数组） */
  pendingRestoreUrls(caller: string): string[] {
    if (!isSessionCaller(caller)) return [];
    return this.pendingTabs(caller).map(t => t.url);
  }

  pendingTabs(caller: string): readonly RestoreTab[] {
    return this.sessionUrls.get(caller) ?? [];
  }

  pendingCaller(targetId: string, hasCard: (caller: string) => boolean): string | undefined {
    for (const [caller, tabs] of this.sessionUrls) {
      if (tabs.some(t => t.source === targetId && t.paused) || hasCard(caller)) return caller;
    }
    return undefined;
  }

  finishRestore(caller: string, tab: RestoreTab): void {
    const remaining = this.pendingTabs(caller).filter(t => t !== tab);
    if (remaining.length) this.sessionUrls.set(caller, remaining);
    else this.sessionUrls.delete(caller);
    this.saveSync();
  }

  /** 取出并消费某主会话的待重建网址清单（确保只重建一次） */
  consumeRestoreUrls(caller: string): string[] {
    const urls = this.pendingRestoreUrls(caller);
    if (this.sessionUrls.delete(caller)) {
      this.scheduleSave();
    }
    return urls;
  }

  /** 从磁盘加载归属表；文件不存在或损坏时静默回退为空状态 */
  load(): void {
    this.tabs.clear();
    this.current.clear();
    this.sessionUrls.clear();
    this.paused.clear();
    this.seen.clear();
    this.chromeInstanceId = null;
    if (!this.filePath) return;
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch {
      return;
    }
    if (!raw || typeof raw !== 'object') return;
    const obj = raw as Partial<PersistedOwners>;
    if (typeof obj.chromeInstance === 'string' && obj.chromeInstance) {
      this.chromeInstanceId = obj.chromeInstance;
    }
    if (Array.isArray(obj.seen)) {
      for (const tid of obj.seen) {
        if (typeof tid === 'string' && tid) this.seen.set(tid, ++this.revision);
      }
    }
    if (obj.tabs && typeof obj.tabs === 'object' && !Array.isArray(obj.tabs)) {
      for (const [tid, rec] of Object.entries(obj.tabs)) {
        if (!tid || !rec || typeof rec !== 'object') continue;
        const r = rec as Partial<TabRecord>;
        if (typeof r.owner !== 'string' || !r.owner || r.owner === USER_BROWSER_CALLER) continue;
        this.tabs.set(tid, {
          owner: r.owner,
          ...(typeof r.origin === 'string' && r.origin ? { origin: r.origin } : {}),
          url: typeof r.url === 'string' ? r.url : '',
        });
        this.seen.set(tid, ++this.revision);
      }
    }
    if (Array.isArray(obj.paused)) {
      for (const tid of obj.paused) {
        if (typeof tid === 'string' && tid) this.paused.set(tid, Symbol());
      }
    } else if (obj.paused !== undefined) {
      for (const tid of this.tabs.keys()) this.paused.set(tid, Symbol());
    }
    if (obj.current && typeof obj.current === 'object' && !Array.isArray(obj.current)) {
      for (const [caller, tid] of Object.entries(obj.current)) {
        if (typeof caller === 'string' && caller && typeof tid === 'string' && tid) {
          this.current.set(caller, tid);
        }
      }
    }
    if (obj.sessionUrls && typeof obj.sessionUrls === 'object' && !Array.isArray(obj.sessionUrls)) {
      for (const [caller, urls] of Object.entries(obj.sessionUrls)) {
        if (!isSessionCaller(caller) || !Array.isArray(urls)) continue;
        const valid: RestoreTab[] = [];
        for (const item of urls) {
          if (typeof item === 'string') {
            // 仅最早版本同时保存存活页和整份网址副本。已有暂停集合时，字符串也可能是中断后剩余的任务。
            if (obj.paused === undefined && this.currentOf(caller)) continue;
            if (isRestorableSessionUrl(item)) valid.push({ url: item });
          } else if (item && typeof item === 'object') {
            const source = typeof item.source === 'string' && item.source ? item.source : undefined;
            if (source && this.tabs.has(source)) continue;
            const paused = item.paused !== false;
            const url = restoreUrl(item.url, paused);
            if (url) valid.push({ url, source, paused });
          }
        }
        const pending = limitRestoreTabs(valid);
        if (pending.length > 0) this.sessionUrls.set(caller, pending);
      }
    }
  }

  /** 防抖调度写盘 */
  scheduleSave(): void {
    if (!this.filePath) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.saveAsync();
    }, this.debounceMs);
    this.saveTimer.unref?.();
  }

  /** 防抖后的异步原子落盘：串行执行并合并为最新快照，失败只告警 */
  async saveAsync(): Promise<void> {
    if (!this.filePath) return;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.asyncSaving) {
      this.asyncQueued = true;
      await new Promise<void>(resolve => this.asyncWaiters.push(resolve));
      return;
    }
    this.asyncSaving = true;
    try {
      do {
        this.asyncQueued = false;
        const filePath = this.filePath;
        if (!filePath) break;
        const version = ++this.saveVersion;
        const tmp = `${filePath}.${process.pid}.${++tmpSeq}.tmp`;
        let tmpCreated = false;
        try {
          const payload = JSON.stringify(this.persisted(), null, 2) + '\n';
          await fs.promises.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
          if (version !== this.saveVersion) continue;
          tmpCreated = true;
          await fs.promises.writeFile(tmp, payload, { mode: 0o600 });
          if (version !== this.saveVersion) {
            await fs.promises.unlink(tmp).catch(() => {});
            tmpCreated = false;
            continue;
          }
          await fs.promises.rename(tmp, filePath);
          tmpCreated = false;
          if (version !== this.saveVersion) {
            // rename 期间发生同步写：异步 rename 可能迟到覆盖，按最新内存状态补写
            this.saveSync();
          } else {
            this.unsavedPauses.clear();
          }
        } catch (err) {
          if (tmpCreated) await fs.promises.unlink(tmp).catch(() => {});
          console.warn('保存浏览器归属失败', err);
        }
      } while (this.asyncQueued && this.filePath);
    } finally {
      this.asyncSaving = false;
      for (const resolve of this.asyncWaiters.splice(0)) resolve();
    }
  }

  /** 立即原子落盘（0600 权限，先写临时文件再 rename） */
  saveSync(): boolean {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.saveVersion++;
    this.asyncQueued = false;
    if (!this.filePath) return true;
    const data = this.persisted();
    const tmp = `${this.filePath}.${process.pid}.${++tmpSeq}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
      this.unsavedPauses.clear();
      return true;
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* 尽力清理临时文件 */ }
      return false;
    }
  }

  /** 若有待写盘的防抖或异步任务，立即同步刷盘 */
  flush(): void {
    if (this.saveTimer || this.asyncSaving || this.asyncQueued) {
      this.saveSync();
    }
  }

  dispose(): void {
    this.flush();
  }

  private persisted(): PersistedOwners {
    return {
      chromeInstance: this.chromeInstanceId,
      paused: [...this.paused.keys()],
      tabs: Object.fromEntries(this.tabs.entries()),
      current: Object.fromEntries(this.current.entries()),
      sessionUrls: Object.fromEntries([...this.sessionUrls].map(([caller, tabs]) =>
        [caller, tabs.map(t => t.paused === undefined ? t.url : t)])),
      seen: [...this.seen.keys()],
    };
  }

  private repairCurrent(owner: string): void {
    for (const [tid, rec] of this.tabs) {
      if (rec.owner === owner) {
        this.current.set(owner, tid);
        return;
      }
    }
    this.current.delete(owner);
  }
}
