import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AccountRef } from '@cosyee/shared';
import { EngineFault, fault, type DriverProcess, type NamespaceNetwork } from '../engine/contract.js';
import { acquireLock, type LockHandle, LockUnavailable } from './lock.js';

export interface KiroMove {
  id: string;
  from: string | null;
  to: string | null;
}

export interface KiroEndpoint {
  namespaceId: string | null;
  baseUrl: string;
  group: string;
  credentialId: number;
}

/** 仅在账号的 AccountGate 占用期内使用，回环地址属于该账号的运行位置。 */
export interface KiroEndpoints {
  resolve(account: AccountRef): Promise<KiroEndpoint>;
}

type Space = string | null;
type Credential = Record<string, unknown> & { id: number; groups: [string] };

export interface KiroLaunch {
  account: AccountRef;
  namespaceId: Space;
  netns?: string;
  directory: string;
}

/** 同步交出进程句柄，再异步探活。启动半途失败也必须能收回写权。 */
export interface KiroDriver {
  start(spec: KiroLaunch): {
    process: Pick<DriverProcess, 'stop' | 'exited'>;
    ready(): Promise<{ port: number; credentials: unknown }>;
  };
}

interface Instance {
  process: ReturnType<KiroDriver['start']>['process'];
  netns?: string;
  groups?: Map<string, number>;
  baseUrl?: string;
}

const unavailable = () => fault('ACCOUNT_UNAVAILABLE', 'Kiro 凭据或分组异常，已暂停使用');
const failed = () => fault('ENGINE_UNAVAILABLE', 'Kiro 服务无法安全启停或移交，请检查实例和凭据目录');
const conflict = () => fault('CONFLICT', 'Kiro 实例正在交接，请重新获取地址', { retryable: true });

// 不接受无组、跨组或组内多凭据。Admin 返回的列表也按相同规则校验。
function credentialMap(rows: unknown) {
  if (!Array.isArray(rows)) throw unavailable();
  const groups = new Map<string, number>();
  const ids = new Set<number>();
  for (const row of rows) {
    const id = row?.id;
    const group = row?.groups?.[0];
    if (!Number.isSafeInteger(id) || id < 0 || ids.has(id) || !Array.isArray(row.groups) ||
        row.groups.length !== 1 || typeof group !== 'string' || !group.trim() || groups.has(group)) throw unavailable();
    ids.add(id);
    groups.set(group, id);
  }
  return groups;
}

async function readCredentials(file: string): Promise<Credential[]> {
  try {
    if ((await stat(file)).size > 16 * 1024 * 1024) throw unavailable();
    const rows = JSON.parse(await readFile(file, 'utf8'));
    credentialMap(rows);
    return rows;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw unavailable();
  }
}

export async function replaceJson(file: string, data: unknown) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmp, JSON.stringify(data), { flag: 'wx', mode: 0o600, flush: true });
    await rename(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

function clean(rows: Credential[]) {
  return rows.map(({ proxyUrl, proxyUsername, proxyPassword, proxyTemporaryDirect, direct, ...row }) => row);
}

export function kiroDirectory(home: string, namespaceId: Space) {
  // Windows 目录名不区分大小写，不能直接拿 Namespace 的 id 拼路径。
  const dir = namespaceId === null ? 'direct' : createHash('sha256').update(namespaceId).digest('hex');
  return path.join(home, 'kiro-instances', dir);
}

/** 一个宿主仲裁全部写入。写权不明时保留独占标记，绝不靠跨 DrvFS 文件锁或超时抢占。 */
export class KiroPool implements KiroEndpoints {
  private instances = new Map<Space, Instance>();
  private starting = new Map<Space, Promise<Instance>>();
  private lockHandle?: Promise<LockHandle>;
  private readonly lock: string;
  private revision = 0;
  private moving = new Set<Space>();
  private closed = false;
  private damaged = false;

  constructor(
    private home: string,
    private driver: KiroDriver,
    private network: NamespaceNetwork,
    private locate: (account: AccountRef) => Promise<{ id: string; namespaceId: Space }>,
  ) {
    this.lock = path.join(home, 'kiro-instances', 'owner.lock');
  }

  private claim() {
    return this.lockHandle ??= acquireLock(this.lock, 'kiro').catch(e => {
      this.lockHandle = undefined;
      if (e instanceof LockUnavailable && e.reason === 'damaged') throw failed();
      throw conflict();
    });
  }

  private file(id: Space) {
    return path.join(kiroDirectory(this.home, id), 'credentials.json');
  }

  private async stop(id: Space) {
    const instance = this.instances.get(id);
    if (!instance) return;
    instance.groups = undefined;
    await instance.process.stop();
    await instance.process.exited;
    this.instances.delete(id);
  }

  private async start(account: AccountRef, namespaceId: Space, group: string, netns?: string) {
    await this.stop(namespaceId);
    const file = this.file(namespaceId);
    const rows = await readCredentials(file);
    const expected = credentialMap(rows);
    if (!expected.has(group)) throw unavailable();
    const sanitized = clean(rows);
    if (JSON.stringify(rows) !== JSON.stringify(sanitized)) await replaceJson(file, sanitized);
    const launch = this.driver.start({ account, namespaceId, netns, directory: path.dirname(file) });
    const instance: Instance = { process: launch.process, netns };
    this.instances.set(namespaceId, instance);
    void instance.process.exited.then(() => {
      if (this.instances.get(namespaceId) === instance) this.instances.delete(namespaceId);
    }, () => { instance.groups = undefined; });
    try {
      const { port, credentials } = await launch.ready();
      const groups = credentialMap(credentials);
      if (groups.size !== expected.size || [...groups].some(([id, n]) => expected.get(id) !== n)) throw unavailable();
      if (this.instances.get(namespaceId) !== instance || !Number.isInteger(port) || port <= 0 || port > 65535) throw failed();
      instance.baseUrl = 'http://127.0.0.1:' + port;
      instance.groups = groups;
      return instance;
    } catch (e) {
      await this.stop(namespaceId);
      throw e;
    }
  }

  async resolve(account: AccountRef): Promise<KiroEndpoint> {
    const revision = this.revision;
    try {
      if (this.closed || this.damaged) throw failed();
      const { id, namespaceId } = await this.locate(account);
      const check = () => {
        if (this.closed || this.damaged) throw failed();
        if (this.moving.has(namespaceId) || revision !== this.revision) throw conflict();
      };
      check();
      await this.claim();
      check();
      const netns = namespaceId === null ? undefined : (await this.network.ensure(namespaceId)).netns;
      check();
      let instance = this.instances.get(namespaceId);
      if (!instance?.groups || instance.netns !== netns) {
        let opening = this.starting.get(namespaceId);
        if (!opening) {
          opening = this.start(account, namespaceId, id, netns).finally(() => this.starting.delete(namespaceId));
          this.starting.set(namespaceId, opening);
        }
        instance = await opening;
      }
      check();
      if (instance.netns !== netns || (namespaceId !== null && this.network.state(namespaceId) !== 'ok')) {
        throw fault('EGRESS_BLOCKED', 'Kiro 所在出口已断开');
      }
      const credentialId = instance.groups?.get(id);
      if (credentialId === undefined || !instance.baseUrl || this.instances.get(namespaceId) !== instance) throw unavailable();
      return { namespaceId, group: id, credentialId, baseUrl: instance.baseUrl };
    } catch (e) {
      if (e instanceof EngineFault) throw e;
      throw failed();
    }
  }

  /** Gate 已排空涉及实例的全部账号。必须先等源和目标进程退出，再读最后一次刷新写回。 */
  async transfer(moves: KiroMove[], publish: () => Promise<void>) {
    if (this.closed || this.damaged) throw failed();
    if (this.moving.size || !moves.length) throw conflict();
    const spaces = new Set(moves.flatMap(m => [m.from, m.to]));
    this.moving = spaces;
    this.revision++;
    try {
      await this.claim();
      await Promise.allSettled([...spaces].map(id => this.starting.get(id)));
      for (const id of spaces) await this.stop(id);
      const previous = new Map<Space, Credential[]>();
      const next = new Map<Space, Credential[]>();
      const owners = new Map<string, Space>();
      for (const id of spaces) {
        const rows = await readCredentials(this.file(id));
        for (const row of rows) {
          const group = row.groups[0];
          if (owners.has(group)) throw unavailable();
          owners.set(group, id);
        }
        previous.set(id, rows);
        next.set(id, clean(rows));
      }
      for (const { id, from, to } of moves) {
        if (from === to || owners.get(id) !== from) throw unavailable();
        owners.delete(id);
        const src = next.get(from)!;
        const index = src.findIndex(r => r.groups[0] === id);
        const [row] = src.splice(index, 1);
        const dest = next.get(to)!;
        if (dest.some(r => r.id === row.id)) row.id = Math.max(...dest.map(r => r.id)) + 1;
        dest.push(row);
      }
      const written: Space[] = [];
      let rollbackFailed = false;
      try {
        for (const [id, rows] of next) {
          credentialMap(rows);
          const file = this.file(id);
          await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
          await replaceJson(file, rows);
          written.push(id);
        }
        await publish();
      } catch (e) {
        for (const id of written.reverse()) {
          try { await replaceJson(this.file(id), previous.get(id)); }
          catch { this.damaged = true; rollbackFailed = true; }
        }
        if (rollbackFailed && this.lockHandle) {
          try { await (await this.lockHandle).markDamaged(); } catch { /* 锁文件仍保留，拒绝自动回收 */ }
        }
        throw e;
      }
    } catch (e) {
      if (!this.damaged && e instanceof EngineFault) throw e;
      throw failed();
    } finally {
      this.moving.clear();
      this.revision++;
    }
  }

  async close() {
    if (this.moving.size) throw conflict();
    this.closed = true;
    await Promise.allSettled(this.starting.values());
    for (const id of this.instances.keys()) await this.stop(id);
    if (this.lockHandle && !this.damaged) {
      const pending = this.lockHandle;
      this.lockHandle = undefined;
      await (await pending).release();
    }
  }
}
