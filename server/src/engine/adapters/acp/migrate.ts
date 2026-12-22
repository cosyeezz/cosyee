import { createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, copyFile, cp, link, lstat, mkdir, open, opendir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { EngineFault, fault, type NativeSessionRef } from '../../contract.js';
import type { Family } from './rpc.js';

export function safeName(id: string) {
  if (!/^[\w-][\w.-]{0,239}$/.test(id) || id.includes('..')) throw fault('INVALID_ARGUMENT', '原生会话定位无效');
  return id;
}

async function check(file: string) {
  const stat = await lstat(file).catch(e => {
    if (e.code !== 'ENOENT') throw e;
    return null;
  });
  if (stat?.isSymbolicLink()) throw fault('INVALID_ARGUMENT', '会话路径不能是链接');
  return stat;
}

/** 只允许可信根下逐段定位原生历史，禁止通过中间目录跳转到登录文件。 */
async function child(root: string, rel: string) {
  let file = root;
  for (const name of rel.split(/[\\/]/)) {
    if (!name || name === '.' || name === '..') throw fault('INVALID_ARGUMENT', '会话路径无效');
    file = path.join(file, name);
    await check(file);
  }
  return file;
}

async function copy(src: string, dest: string) {
  await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
  const tmp = dest + '.' + randomUUID();
  const old = tmp + '.old';
  try {
    await cp(src, tmp, {
      recursive: true,
      filter: async file => path.basename(file) !== '.lock' && !!await check(file),
    });
    const replace = await check(dest);
    if (replace) await rename(dest, old);
    try { await rename(tmp, dest); }
    catch (e) {
      if (replace) await rename(old, dest);
      throw e;
    }
    if (replace) await rm(old, { force: true, recursive: true });
  } finally { await rm(tmp, { force: true, recursive: true }); }
}

async function digest(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

type PiClaim = { cwd: string; accountId: string; id?: string };
async function verifyPiSource(file: string, expected: PiClaim) {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buffer);
    const line = buffer.toString('utf8', 0, bytesRead).split('\n', 1)[0];
    let header;
    try { header = JSON.parse(line); } catch { throw fault('INVALID_ARGUMENT', '旧 Pi 会话头无效'); }
    if (header?.type !== 'session' || header.cwd !== expected.cwd ||
        (expected.id && header.id !== expected.id) || (header.accountId !== undefined && header.accountId !== expected.accountId))
      throw fault('CONFLICT', '旧 Pi 会话编号、账号或工作目录不符');
  } finally { await handle.close(); }
}

export async function importPiFile(root: string, home: string, file: string, expected?: PiClaim): Promise<NativeSessionRef> {
  const name = safeName(path.basename(file));
  if (!name.endsWith('.jsonl') || path.resolve(path.dirname(file)) !== path.resolve(root))
    throw fault('INVALID_ARGUMENT', '旧 Pi 会话超出历史目录');
  const dst = await child(home, 'sessions/' + name);
  if (!expected) {
    if (!await check(dst)) await copy(await child(root, name), dst);
    return { kind: 'file', id: name };
  }
  const source = await check(file);
  if (!(await check(root))?.isDirectory() || !source?.isFile() || source.nlink !== 1 || !source.size)
    throw fault('SESSION_NOT_FOUND', '旧 Pi 会话文件不可用');
  if (!(await check(home))?.isDirectory() || path.resolve(file) === path.resolve(dst))
    throw fault('INVALID_ARGUMENT', 'Pi 账号目录不可用');
  await mkdir(path.dirname(dst), { recursive: true, mode: 0o700 });
  const tmp = dst + '.' + randomUUID();
  try {
    await copyFile(file, tmp);
    const current = await check(file);
    if (!current || current.ino !== source.ino || current.mtimeMs !== source.mtimeMs ||
        current.size !== source.size || (await lstat(tmp)).size !== source.size)
      throw fault('CONFLICT', '复制期间旧 Pi 会话已变更');
    await verifyPiSource(tmp, expected);
    // 完整副本独占发布。上次发布后若登记失败，只接受内容完全一致的副本。
    try { await link(tmp, dst); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const existing = await check(dst);
      if (!existing?.isFile() || existing.nlink !== 1 || existing.size !== source.size ||
          await digest(tmp) !== await digest(dst)) throw fault('CONFLICT', 'Pi 会话目标文件已存在且不一致');
    }
  } finally { await rm(tmp, { force: true }); }
  return { kind: 'file', id: name };
}

async function locate(root: string, type: Family, id: string) {
  let latest: { rel: string; time: number } | undefined;
  async function visit(dir: string, depth: number) {
    for await (const f of await opendir(dir)) {
      const file = path.join(dir, f.name);
      if (type === 'pi') {
        if (f.isDirectory() && depth < 2) await visit(file, depth + 1);
        if (!f.isFile() || !(f.name === id + '.jsonl' || f.name.endsWith('_' + id + '.jsonl'))) continue;
        const time = (await lstat(file)).mtimeMs;
        if (!latest || time > latest.time) latest = { rel: path.relative(root, file), time };
      } else if (f.isDirectory()) {
        const rel = path.join(f.name, type === 'codebuddy' ? id + '.jsonl' : id);
        if (await check(path.join(root, rel))) {
          latest = { rel, time: 0 };
          return;
        }
      }
    }
  }
  if (await check(root)) await visit(root, 0);
  if (!latest) throw fault('SESSION_NOT_FOUND', '找不到源账号的原生历史');
  return latest.rel;
}

/** 续接前确认历史存在：Pi 遇到不存在的编号会静默新建空会话。 */
export async function hasPiHistory(home: string, id: string) {
  try { return !!await locate(await child(home, 'sessions'), 'pi', safeName(id)); }
  catch (e) {
    if (e instanceof EngineFault && e.error.code === 'SESSION_NOT_FOUND') return false;
    throw e;
  }
}

export async function migrateHistory(type: Family, from: string, to: string, native: NativeSessionRef) {
  const id = safeName(native.id);
  const base = type === 'codebuddy' ? '.codebuddy/projects' : 'sessions';
  try {
    const root = await child(from, base);
    const rel = type === 'pi' && native.kind === 'file' ? id : await locate(root, type, id);
    const bucket = path.dirname(rel);
    const transfer = async (name: string, optional = false) => {
      const src = await child(from, name);
      if (!optional || await check(src)) await copy(src, await child(to, name));
    };
    await transfer(path.join(base, rel));
    if (type === 'codebuddy') await transfer(path.join(base, bucket, id), true);
    if (type === 'pi' && native.kind === 'uuid') await transfer('prompts/' + id + '.md', true);
    if (type === 'dsh') await transfer('storages/session_projcache/sessions/' + id + '.json', true);
    if (type === 'kirocli') {
      await transfer('cosyee-session-prompts/' + id + '.txt', true);
      const index = await child(to, 'session-index/' + bucket + '.jsonl');
      await mkdir(path.dirname(index), { recursive: true });
      await appendFile(index, JSON.stringify({ op: 'add', at: Date.now(), sessionPath: bucket + '/' + id }) + '\n', { mode: 0o600 });
    }
  } catch (e) {
    if (e instanceof Error && e.name === 'EngineFault') throw e;
    throw fault('ACCOUNT_UNAVAILABLE', '原生会话迁移失败');
  }
}
