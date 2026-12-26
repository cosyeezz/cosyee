// 每个 Kiro 账号 = 一个凭据 + 以账号 id 命名的分组 + 一个绑定该分组的客户端 Key。
// 系统 Key（id=0）绝不下发给账号，也不参与回收。软移除不调用任何清理接口。
import fs from 'node:fs';
import path from 'node:path';
import type { ApiModelListing, ApiModelMap, KiroBalance, KiroLoginMethod } from '@cosyee/shared';
import { API_FILE, type ApiConfig, type KiroAccountMeta, cleanKiroEmail, hasKiroCredential, isLegacyKiro, isVmKiro, readApiConfig, writeApiConfig } from '../accounts/api-config.js';
import { waitForProbe } from '../accounts/shared-probe.js';
import { ACCOUNT_ID_RE, HttpError } from '../workspaces.js';
import { recordKiroBalanceSnapshot } from '../ledger/collect/kiro.js';
import { delegateQuota } from '../delegate/quota.js';
import { fetchKiroModels, buildKiroModelMap, officialModelId } from './models.js';
import { type KiroProxyManager, adminErrorMessage } from './proxy.js';
import { type KiroCredentialEntry, sanitizeKiroError, writeFileAtomic } from './sanitize.js';

const VM_KIRO = '这个账号只能在虚拟机里使用';

const LEGACY_DIR = 'kiro';
const MIGRATED_DIR = 'kiro.migrated';
const KIRO_DUP_MESSAGE = '这个 Kiro 账号已经添加过了';

export interface KiroAccountAdminOptions {
  fetch?: typeof globalThis.fetch;
  log?: (message: string) => void;
  generation?: (accountId: string) => number | undefined;
  isCurrent?: (accountId: string, dir: string) => boolean;
  /** 提交时须再次检查账号仍有效、代次匹配且未手工定制。 */
  applyAutoModelMap?: (accountId: string, models: ApiModelMap, generation?: number) => boolean | Promise<boolean>;
  onModelsChanged?: (accountId: string) => void;
  onInfoChanged?: (accountId: string, generation?: number) => void;
}

export interface AddAccountParams {
  accountId: string;
  dir: string;
  method: KiroLoginMethod;
  enterprise?: { startUrl: string; region: string };
  cred: KiroCredentialEntry;
  signal?: AbortSignal;
  emailTaken?: (email: string) => boolean;
  beforeCommit?(meta: KiroAccountMeta): Promise<void>;
  staged?(meta: KiroAccountMeta, models?: ApiModelMap): Promise<void>;
  commit: (models?: ApiModelMap) => void;
}

export interface ReloginParams extends AddAccountParams {
  recheck: () => void;
}

/** 本次可处理的资源上限；重登时额外允许同组另一条已知凭据，但绝不删除它。 */
interface Owned {
  group: boolean;
  key?: number;
  credential?: number;
  keepCredential?: number;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function isId(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function requireOwnership(ok: unknown): asserts ok {
  if (!ok) throw new Error('无法确认 Kiro 资源归属');
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** 旧服务可以省略统计和 schema；返回时必须与本次完整列表相符。 */
function checkCredentialSummary(body: Record<string, unknown>, ids: Set<unknown>): void {
  const { available, currentId, stateCounts, metadataSchema } = body;
  if ('available' in body) requireOwnership(isId(available) && available <= ids.size);
  if ('currentId' in body) requireOwnership(isId(currentId) && (currentId === 0 || ids.has(currentId)));
  if ('stateCounts' in body) {
    requireOwnership(isPlainObject(stateCounts) && stateCounts.total === ids.size);
    const states = ['healthy', 'throttled', 'quota', 'dead', 'suspended'];
    let sum = 0;
    for (const state of states) {
      const count = stateCounts[state];
      requireOwnership(isId(count));
      sum += count;
    }
    requireOwnership(Object.keys(stateCounts).length === states.length + 1 && sum === ids.size);
  }
  if ('metadataSchema' in body) {
    requireOwnership(isPlainObject(metadataSchema) && metadataSchema.type === 'object'
      && metadataSchema.additionalProperties === true && isPlainObject(metadataSchema.properties));
    const types = ['string', 'number', 'integer', 'boolean', 'array', 'object', 'null'];
    for (const [name, field] of Object.entries(metadataSchema.properties)) {
      requireOwnership(validName(name) && isPlainObject(field) && typeof field.type === 'string' && types.includes(field.type)
        && (!('description' in field) || typeof field.description === 'string'));
    }
  }
}

function validName(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.trim() === v;
}

function sameBinding(a: ApiConfig, b: ApiConfig | null): boolean {
  return !!b && a.apiKey === b.apiKey && JSON.stringify(a.kiro) === JSON.stringify(b.kiro);
}

export class KiroAccountAdmin {
  constructor(
    private readonly proxy: KiroProxyManager,
    private readonly opts: KiroAccountAdminOptions = {},
  ) {}

  private log(msg: string): void {
    (this.opts.log ?? ((m: string) => console.warn(`[kiro] ${m}`)))(msg);
  }

  /** null 仅表示服务明确指出重复的就是原凭据；消息文本不能证明是哪一条。 */
  private async postCredential(accountId: string, cred: KiroCredentialEntry, originalId?: number): Promise<number | null> {
    const r = await this.proxy.request('POST', '/credentials', { ...cred, groups: [accountId] });
    if (!r.ok) {
      const msg = adminErrorMessage(r, `添加凭据失败（HTTP ${r.status}）`);
      if (/已存在/.test(msg)) {
        if (originalId === undefined) throw new Error(KIRO_DUP_MESSAGE);
        const body = asRecord(r.json);
        const duplicateId = body.credentialId;
        const errorId = asRecord(body.error).credentialId;
        if ((r.status === 400 || r.status === 409) && duplicateId === originalId
          && (errorId === undefined || errorId === originalId)) return null;
        throw new Error('凭据已存在，无法确认属于当前账号，原登录状态未改变');
      }
      throw new Error(msg);
    }
    const id = asRecord(r.json).credentialId;
    if (!isId(id) || asRecord(r.json).success === false) throw new Error('kiro.rs 服务返回的凭据 ID 无效');
    return id;
  }

  /** 无分页参数时须返回完整列表。404、未知格式和截断都不是空列表。 */
  private async list(field: 'credentials' | 'keys' | 'groups', recheck?: () => void): Promise<Record<string, unknown>[]> {
    recheck?.();
    const r = await this.proxy.request('GET', field === 'keys' ? '/client-keys' : `/${field}`);
    const body = asRecord(r.json);
    const items = body[field];
    // 只接受已核实的无分页信封。未知游标或另一套计数不能靠 total === items.length 排除。
    const fields = field === 'credentials'
      ? ['total', 'available', 'currentId', 'stateCounts', 'metadataSchema', 'credentials']
      : ['total', field];
    requireOwnership(r.ok && r.status === 200 && Array.isArray(items) && body.total === items.length
      && Object.keys(body).every(k => fields.includes(k)));
    const rows = items.map(asRecord);
    const ids = new Set<unknown>();
    for (const row of rows) {
      const id = field === 'groups' ? row.name : row.id;
      requireOwnership(!ids.has(id) && (field === 'groups' ? validName(id) : isId(id)));
      ids.add(id);
      if (field === 'credentials') {
        requireOwnership(Array.isArray(row.groups) && row.groups.every(validName) && new Set(row.groups).size === row.groups.length);
        requireOwnership(!('email' in row) || row.email === null || row.email === '' || cleanKiroEmail(row.email) !== null);
      } else if (field === 'keys') {
        requireOwnership((id === 0 ? row.isSystem === true : validName(row.name) && (row.isSystem === undefined || row.isSystem === false))
          && (row.group === undefined || validName(row.group)));
      } else {
        requireOwnership(isId(row.credentialCount) && isId(row.clientKeyCount)
          && (row.description === undefined || typeof row.description === 'string'));
      }
    }
    if (field === 'credentials') checkCredentialSummary(body, ids);
    return rows;
  }

  listCredentials(): Promise<Record<string, unknown>[]> {
    return this.list('credentials');
  }

  /** 只有已证实的目标行才允许无邮箱；不能用读取失败绕过登录查重。 */
  private async credentialEmail(id: number, accountId?: string): Promise<string | null> {
    try {
      const row = (await this.listCredentials()).find(c => c.id === id);
      requireOwnership(row && (!accountId || (Array.isArray(row.groups) && row.groups.length === 1 && row.groups[0] === accountId)));
      return cleanKiroEmail(row.email);
    } catch {
      throw new Error('无法核实 Kiro 凭据邮箱');
    }
  }

  /** 不能让 request 按需拉起服务；在同一个同步调用栈内检查进程和独占权。 */
  private checkReady(): void {
    requireOwnership(this.proxy.serviceState().proxy === 'ready' && this.proxy.isRunning());
  }

  /** 每轮三张表互证。按 ID 及标记反查漂移，按分组正查额外引用；不存在与无法证明严格区分。 */
  private async inspect(id: string, owned: Owned, check: () => void) {
    const marker = `cosyee ${id}`;
    const groups = await this.list('groups', check);
    const keys = await this.list('keys', check);
    const credentials = await this.list('credentials', check);
    const group = groups.find(g => g.name === id);
    const key = keys.filter(k => k.id === owned.key || k.group === id || k.name === marker);
    const creds = credentials.filter(c => c.id === owned.credential || c.id === owned.keepCredential || (c.groups as string[]).includes(id));
    requireOwnership(!groups.some(g => g.name !== id && g.description === marker));
    if (!group) {
      requireOwnership(!key.length && !creds.length);
      return { group: false, key: false, credential: false, kept: false };
    }
    requireOwnership(owned.group && group.description === marker && group.clientKeyCount === key.length
      && group.credentialCount === creds.length && key.length <= 1);
    for (const k of key) requireOwnership(k.id !== 0 && k.id === owned.key && k.group === id && k.name === marker);
    for (const c of creds) requireOwnership((c.id === owned.credential || c.id === owned.keepCredential)
      && Array.isArray(c.groups) && c.groups.length === 1 && c.groups[0] === id);
    return { group: true, key: key.length === 1, credential: creds.some(c => c.id === owned.credential), kept: creds.some(c => c.id === owned.keepCredential) };
  }

  /** 每轮最多删一项，再查完整列表确认（包括 DELETE 404）；已消失的项不得重新出现。 */
  private async reclaim(id: string, owned: Owned, recheck: () => void): Promise<'clean' | 'retry'> {
    const check = () => { recheck(); this.checkReady(); };
    try {
      let allowKey = true;
      let allowGroup = true;
      for (let round = 0; round <= 3; round++) {
        const state = await this.inspect(id, owned, check);
        check();
        if ((round > 0 && state.credential) || (!allowKey && state.key) || (!allowGroup && state.group)) return 'retry';
        if (owned.keepCredential !== undefined && (!state.kept || !state.key)) return 'retry';
        if (!state.group || (state.kept && !state.credential)) return 'clean';
        if (round === 3) return 'retry';
        const target = state.credential ? `/credentials/${owned.credential}` : state.key ? `/client-keys/${owned.key}` : `/groups/${id}`;
        allowKey = state.credential && state.key;
        allowGroup = state.credential || state.key;
        const r = await this.proxy.request('DELETE', target);
        if (r.status !== 404 && (!r.ok || asRecord(r.json).success === false)) return 'retry';
      }
    } catch { /* 不透传原始响应、私有路径或凭据 */ }
    return 'retry';
  }

  /** 只由独占墓碑清理调用。目录已删仅可确认无残留；旧格式、损坏和链接都不能证明所有权。 */
  async cleanupRemoved(accountId: string, dir: string, recheck: () => void): Promise<'clean' | 'retry'> {
    if (!ACCOUNT_ID_RE.test(accountId) || accountId === 'default' || accountId === 'tailnet') return 'retry';
    try {
      const readOwner = () => {
        recheck();
        const entry = fs.lstatSync(dir, { throwIfNoEntry: false });
        if (!entry) return null;
        requireOwnership(entry.isDirectory());
        const file = fs.lstatSync(path.join(dir, API_FILE));
        requireOwnership(file.isFile() && file.nlink === 1);
        const api = readApiConfig(dir);
        requireOwnership(api?.kiro && hasKiroCredential(api.kiro) && api.kiro.keyId !== 0);
        return { api, meta: api.kiro };
      };
      const owner = readOwner();
      return await this.reclaim(accountId, { group: !!owner, key: owner?.meta.keyId, credential: owner?.meta.credentialId }, () => {
        const now = readOwner();
        requireOwnership(owner ? sameBinding(owner.api, now?.api ?? null) : !now);
      });
    } catch {
      return 'retry';
    }
  }

  /** 同步提交窗口内才换私有文件；SQL 抛错恢复原字节，恢复失败时不能删除可能仍被引用的新凭据。 */
  private commit(p: AddAccountParams, next: ApiConfig, models: ApiModelMap | undefined, original?: ApiConfig): void {
    const file = path.join(p.dir, API_FILE);
    const before = original ? fs.readFileSync(file) : undefined;
    if (original) requireOwnership(sameBinding(original, readApiConfig(p.dir)));
    else requireOwnership(!fs.lstatSync(file, { throwIfNoEntry: false }));
    try {
      writeApiConfig(p.dir, next);
      p.commit(models);
    } catch {
      if (before) {
        try { writeFileAtomic(file, before, 0o600); } catch { throw new Error('恢复 Kiro 原配置失败，需人工核对'); }
      }
      throw new Error('Kiro 账号登记失败');
    }
  }

  /** 新建、旧格式迁移只接管本次新建的组；409 不能证明既有资源属于本次登录。 */
  async addAccount(p: AddAccountParams, legacy?: ApiConfig, recheck?: () => void): Promise<KiroAccountMeta> {
    const id = p.accountId;
    const created: Owned = { group: false };
    const check = () => { p.signal?.throwIfAborted(); recheck?.(); };
    try {
      check();
      requireOwnership(ACCOUNT_ID_RE.test(id) && id !== 'default' && id !== 'tailnet');
      const group = await this.proxy.request('POST', '/groups', { name: id, description: `cosyee ${id}` });
      if (!group.ok) throw new Error('创建分组失败');
      created.group = true;
      check();
      const credentialId = await this.postCredential(id, p.cred);
      requireOwnership(credentialId !== null);
      created.credential = credentialId;
      check();
      await this.verifyBalance(credentialId, p.method);
      check();
      const kr = await this.proxy.request('POST', '/client-keys', { name: `cosyee ${id}`, group: id });
      const kj = asRecord(kr.json);
      if (!kr.ok || !isId(kj.id) || !kj.id || typeof kj.key !== 'string' || !kj.key) throw new Error('创建客户端 Key 失败');
      created.key = kj.id;
      const email = await this.credentialEmail(credentialId, id);
      check();
      if (email && p.emailTaken?.(email)) throw new Error(KIRO_DUP_MESSAGE);
      const meta: KiroAccountMeta = { method: p.method, ...p.enterprise, credentialId, keyId: kj.id, ...(email ? { email } : {}) };
      const models = await this.fetchMap(kj.key);
      check();
      if (p.beforeCommit) { await p.beforeCommit(meta); check(); }
      const next = { baseUrl: this.proxy.baseUrl(), apiKey: kj.key, authType: 'apiKey' as const, kiro: meta };
      if (p.staged && !legacy) {
        requireOwnership(!fs.lstatSync(path.join(p.dir, API_FILE), { throwIfNoEntry: false }));
        writeApiConfig(p.dir, next);
        await p.staged(meta, models);
      } else this.commit(p, next, models, legacy);
      return meta;
    } catch (e) {
      if (created.group && await this.reclaim(id, created, () => {
        if (legacy) requireOwnership(sameBinding(legacy, readApiConfig(p.dir)));
      }) !== 'clean') this.log('未能确认新建资源回滚，需人工核对');
      throw e;
    }
  }

  private async verifyBalance(id: number, method: KiroLoginMethod): Promise<void> {
    const r = await this.proxy.request('GET', `/credentials/${id}/balance`);
    if (!r.ok && method === 'apiKey') throw new Error(`Kiro API Key 验证失败（HTTP ${r.status}）`);
    if (!r.ok) this.log(`查询新凭据额度失败（HTTP ${r.status}），已忽略`);
  }

  /** 重登先保留旧凭据。提交前只回滚已证明是本次新增的凭据；提交后只收回已证明独占的旧凭据。 */
  async relogin(p: ReloginParams): Promise<KiroAccountMeta> {
    p.recheck();
    const api = readApiConfig(p.dir);
    if (!api?.kiro) throw new HttpError(400, '不是 Kiro 账号');
    if (isVmKiro(api.kiro)) throw new HttpError(409, VM_KIRO);
    if (isLegacyKiro(api.kiro)) {
      const meta = await this.addAccount(p, api, p.recheck);
      this.archiveLegacy(p.dir);
      return meta;
    }
    const old = api.kiro;
    const id = p.accountId;
    const check = () => { p.recheck(); requireOwnership(sameBinding(api, readApiConfig(p.dir))); };
    await this.proxy.ready();
    const owned = { group: true, key: old.keyId, credential: old.credentialId };
    const before = await this.inspect(id, owned, check);
    requireOwnership(before.key && before.credential);
    check();
    const added = await this.postCredential(id, p.cred, old.credentialId);
    requireOwnership(added !== old.credentialId);
    let meta: KiroAccountMeta = old;
    try {
      if (added !== null) {
        check();
        await this.verifyBalance(added, p.method);
        check();
        const email = await this.credentialEmail(added, id) ?? (p.beforeCommit ? undefined : old.email);
        if (email && p.emailTaken?.(email)) throw new Error(`${KIRO_DUP_MESSAGE}，原登录状态未改变`);
        meta = { method: p.method, ...p.enterprise, credentialId: added, keyId: old.keyId, ...(email ? { email } : {}) };
      }
      check();
      const models = await this.fetchMap(api.apiKey);
      const state = await this.inspect(id, { ...owned, keepCredential: added ?? undefined }, check);
      requireOwnership(state.key && state.credential && (added === null || state.kept));
      check();
      if (p.beforeCommit) { await p.beforeCommit(meta); check(); }
      if (added === null) {
        // 复用原凭据时无需替换私有文件，保留原始字节和登录方式。
        try { p.commit(models); } catch { throw new Error('Kiro 账号登记失败'); }
      } else {
        const cur = readApiConfig(p.dir)!;
        this.commit(p, { ...cur, kiro: meta }, models, api);
      }
    } catch (e) {
      if (added !== null && await this.reclaim(id, { ...owned, credential: added, keepCredential: old.credentialId }, () => {
        requireOwnership(sameBinding(api, readApiConfig(p.dir)));
      }) !== 'clean') this.log('未能确认新凭据回滚，需人工核对');
      throw e;
    }
    if (added !== null && await this.reclaim(id, { ...owned, keepCredential: added }, () => {
      requireOwnership(sameBinding({ ...api, kiro: meta }, readApiConfig(p.dir)));
    }) !== 'clean') this.log('未能确认旧凭据回收，需人工核对');
    return meta;
  }

  private current(id: string, dir: string, generation?: number): boolean {
    return (!this.opts.generation || (generation !== undefined && this.opts.generation(id) === generation))
      && (!this.opts.isCurrent || this.opts.isCurrent(id, dir));
  }

  /** 查额度后再按原代次、原绑定同步邮箱。 */
  async balance(dir: string, accountId?: string): Promise<KiroBalance> {
    const api = readApiConfig(dir);
    if (!api?.kiro) throw new HttpError(400, '不是 Kiro 账号');
    if (isVmKiro(api.kiro)) throw new HttpError(409, VM_KIRO);
    if (isLegacyKiro(api.kiro)) throw new HttpError(409, '这是旧版的 Kiro 账号，请重新登录');
    const generation = accountId ? this.opts.generation?.(accountId) : undefined;
    const check = () => {
      if (accountId && !this.current(accountId, dir, generation)) throw new HttpError(409, '账号状态已变化');
    };
    check();
    const r = await this.proxy.request('GET', `/credentials/${api.kiro.credentialId}/balance`);
    if (r.status === 404) throw new HttpError(409, '服务里没有该账号对应的凭据，请重新登录');
    if (!r.ok) throw new HttpError(502, adminErrorMessage(r, `查询额度失败（HTTP ${r.status}）`));
    const j = asRecord(r.json);
    const next = typeof j.nextResetAt === 'number' && Number.isFinite(j.nextResetAt) && j.nextResetAt > 0
      ? Math.round(j.nextResetAt * 1000) : null;
    check();
    // 额度已成功取得，辅助查询失败只跳过邮箱同步，不能抹掉原值。
    const email = await this.credentialEmail(api.kiro.credentialId, accountId).catch(() => null);
    check();
    const cur = readApiConfig(dir);
    if (!cur || !sameBinding(api, cur)) throw new HttpError(409, '账号状态已变化');
    if (email && email !== api.kiro.email) {
      writeApiConfig(dir, { ...cur, kiro: { ...api.kiro, email } });
      if (accountId) this.opts.onInfoChanged?.(accountId, generation);
    }
    const result: KiroBalance = {
      subscription: str(j.subscriptionTitle),
      used: typeof j.currentUsage === 'number' && Number.isFinite(j.currentUsage) ? j.currentUsage : 0,
      limit: typeof j.usageLimit === 'number' && Number.isFinite(j.usageLimit) ? j.usageLimit : 0,
      resetsAt: next,
    };
    if (accountId) recordKiroBalanceSnapshot(accountId, result, Date.now(), 'probe');
    if (accountId) delegateQuota.noteKiroBalance(accountId, result.resetsAt);
    return result;
  }

  private async fetchMap(key: string): Promise<ApiModelMap | undefined> {
    try {
      await this.proxy.ready();
      const port = this.proxy.port();
      if (!port) return;
      return buildKiroModelMap(await fetchKiroModels(port, key, this.opts.fetch ?? this.proxy.fetchFn())) ?? undefined;
    } catch {
      this.log('刷新 Kiro 模型列表失败');
      return;
    }
  }

  /** 登录时随登记提交；其余刷新由账号库决定是否写入，私有文件只提供凭据。 */
  async refreshModels(accountId: string, dir: string): Promise<boolean> {
    const api = readApiConfig(dir);
    if (!api?.kiro || !hasKiroCredential(api.kiro) || !this.opts.applyAutoModelMap) return false;
    try {
      const generation = this.opts.generation?.(accountId);
      if (!this.current(accountId, dir, generation)) return false;
      const map = await this.fetchMap(api.apiKey);
      if (!map || !this.current(accountId, dir, generation) || !sameBinding(api, readApiConfig(dir))) return false;
      const changed = generation === undefined ? await this.opts.applyAutoModelMap(accountId, map)
        : await this.opts.applyAutoModelMap(accountId, map, generation);
      if (changed) this.opts.onModelsChanged?.(accountId);
      return changed === true;
    } catch {
      this.log('刷新 Kiro 模型列表失败');
      return false;
    }
  }

  /** 账号可用的模型 id（映射表下拉用，Claude 模型已换成官方 id）；拉不到抛 HttpError */
  async listModels(dir: string, signal?: AbortSignal): Promise<ApiModelListing> {
    signal?.throwIfAborted();
    const api = readApiConfig(dir);
    if (!api?.kiro) throw new HttpError(400, '不是 Kiro 账号');
    if (isVmKiro(api.kiro)) throw new HttpError(409, VM_KIRO);
    if (isLegacyKiro(api.kiro)) throw new HttpError(409, '这是旧版的 Kiro 账号，请重新登录');
    await waitForProbe(this.proxy.ready(), signal);
    signal?.throwIfAborted();
    const port = this.proxy.port();
    if (!port) throw new HttpError(503, 'kiro.rs 服务没有在运行');
    try {
      const ids = await fetchKiroModels(port, api.apiKey, this.opts.fetch ?? this.proxy.fetchFn(), signal);
      return { url: `http://127.0.0.1:${port}/v1/models`, models: [...new Set(ids.map(officialModelId))] };
    } catch (e) {
      throw new HttpError(502, sanitizeKiroError(e));
    }
  }

  /** 把旧版 kiro/ 目录归档为 kiro.migrated/（已存在则加时间戳） */
  private archiveLegacy(dir: string): void {
    const from = path.join(dir, LEGACY_DIR);
    if (!fs.existsSync(from)) return;
    let to = path.join(dir, MIGRATED_DIR);
    if (fs.existsSync(to)) to = `${to}-${Date.now()}`;
    try {
      fs.renameSync(from, to);
    } catch {
      this.log('归档旧版 kiro 目录失败');
    }
  }
}
