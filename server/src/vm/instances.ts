import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { VmInstance } from '@cosyee/shared';
import { renameRetry } from '../accounts/fs.js';
import { acquireLock } from '../egress/lock.js';
import { fault, type VmHost } from '../engine/contract.js';
import { createVmHost, unregisterVm } from './vm.js';

function legacyDistro() {
  return process.env.COSYEE_ENGINE_VM_NAME || 'cosyee-engine-v2';
}

// 测试授权只发给本进程新建的空目录，不能靠环境变量、目录名称或篡改登记获得。
const testHomes = new Set<string>();
function distroFor(home: string, id: string) {
  return `cosyee-engine-${testHomes.has(home) ? 'test' : 'vm'}-${id}`;
}
function checkIdentity({ id, distro }: VmInstance, home: string) {
  const valid = id === 'legacy' && !testHomes.has(home)
    ? distro === legacyDistro() && /^cosyee-engine-(?:v2|test-[a-z0-9-]{1,48})$/.test(distro)
    : typeof id === 'string' && /^[a-f0-9]{32}$/.test(id) && distro === distroFor(home, id);
  if (!valid) throw fault('CONFLICT', '虚拟机标识与发行版不匹配，请检查登记和环境设置');
}

function instanceHome(home: string, id: string) {
  return id === 'legacy' ? home : join(home, 'vm-instances', id);
}

function options(instance: VmInstance, home: string) {
  checkIdentity(instance, home);
  const name = instance.distro;
  return { name, ...(testHomes.has(home) && { forbidComponentInstall: true }), disk: join(instanceHome(home, instance.id), process.platform === 'darwin' ? `${name}.arm64` : name) };
}

/** home 始终是服务根目录，不是调用方已经分机后的配置目录。 */
export function createInstanceHost(instance: VmInstance, home: string): VmHost {
  return createVmHost(options(instance, home));
}

export async function unregisterInstance(instance: VmInstance, home: string): Promise<void> {
  const target = options(instance, home);
  await locked(home, async file => {
    const row = (await load(file)).find(r => r.id === instance.id);
    if (!row || row.distro !== target.name) throw fault('CONFLICT', '虚拟机登记已变化，已拒绝注销');
    await unregisterVm(target);
  });
}

function displayName(name: string) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 64 || /[\x00-\x1f\x7f]/.test(name)) {
    throw fault('INVALID_ARGUMENT', '虚拟机名称应为 1 至 64 个字符，不能包含控制字符');
  }
  return name.trim();
}

function validate(rows: VmInstance[], home: string) {
  if (!Array.isArray(rows)) throw new Error('虚拟机登记损坏');
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const row of rows) {
    checkIdentity(row, home);
    const name = displayName(row.name).toLowerCase();
    if (ids.has(row.id) || names.has(name)) throw fault('CONFLICT', '虚拟机标识或名称重复');
    ids.add(row.id);
    names.add(name);
    if (!Array.isArray(row.directories) || row.directories.some(d => !d || typeof d.host !== 'string' ||
      typeof d.guest !== 'string' || typeof d.readOnly !== 'boolean')) throw fault('INVALID_ARGUMENT', '虚拟机目录列表无效');
  }
}

async function locked<T>(home: string, fn: (file: string) => Promise<T>) {
  const file = join(home, 'vm-instances.json');
  const lock = await acquireLock(`${file}.lock`, 'vm-instances');
  try { return await fn(file); } finally { await lock.release(); }
}

async function load(file: string): Promise<VmInstance[]> {
  const rows: VmInstance[] = JSON.parse(await readFile(file, 'utf8'));
  validate(rows, dirname(file));
  return rows;
}

async function persist(file: string, rows: VmInstance[]) {
  validate(rows, dirname(file));
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(rows), { flag: 'wx', mode: 0o600 });
    await renameRetry(temp, file);
  } finally { await rm(temp, { force: true }); }
}

export class VmRegistry {
  private pending = Promise.resolve();
  private constructor(private readonly home: string, private rows: VmInstance[]) {}

  static async createTestHome() {
    const home = await mkdtemp(join(tmpdir(), 'cosyee-engine-test-fleet-'));
    testHomes.add(home);
    return { home, release: () => { testHomes.delete(home); } };
  }

  static async open(home: string): Promise<VmRegistry> {
    await mkdir(home, { recursive: true, mode: 0o700 });
    return locked(home, async file => {
      let rows: VmInstance[];
      try { rows = await load(file); } catch (e) {
        // 空表是已删除最后一台；只有首次建表才登记旧实例。损坏时绝不重建。
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        rows = testHomes.has(home) ? [] : [{ id: 'legacy', name: '原虚拟机', distro: legacyDistro(), directories: [] }];
        await persist(file, rows);
      }
      return new VmRegistry(home, rows);
    });
  }

  list(): VmInstance[] { return structuredClone(this.rows); }
  get(id: string): VmInstance { return structuredClone(this.find(this.rows, id)); }
  homeFor(id: string): string { return instanceHome(this.home, this.find(this.rows, id).id); }

  private find(rows: VmInstance[], id: string) {
    const row = rows.find(r => r.id === id);
    if (!row) throw fault('INVALID_ARGUMENT', '指定虚拟机不存在');
    return row;
  }

  private update<T>(change: (rows: VmInstance[]) => T): Promise<T> {
    const work = this.pending.then(() => locked(this.home, async file => {
      const rows = await load(file);
      const result = change(rows);
      await persist(file, rows);
      this.rows = rows;
      return structuredClone(result);
    }));
    this.pending = work.then(() => {}, () => {});
    return work;
  }

  async create(name: string) {
    return this.update(rows => {
      const id = randomUUID().replaceAll('-', '');
      const row: VmInstance = { id, name: displayName(name), distro: distroFor(this.home, id), directories: [] };
      rows.push(row);
      return row;
    });
  }

  async rename(id: string, name: string) {
    return this.update(rows => {
      const row = this.find(rows, id);
      row.name = displayName(name);
      return row;
    });
  }

  async setDirectories(id: string, directories: VmInstance['directories']) {
    const snapshot = structuredClone(directories);
    return this.update(rows => {
      const row = this.find(rows, id);
      row.directories = snapshot;
      return row;
    });
  }

  async remove(id: string) {
    await this.update(rows => { rows.splice(rows.indexOf(this.find(rows, id)), 1); });
  }
}
