import { randomUUID } from 'node:crypto';
import { appendFile, cp, lstat, mkdir, opendir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fault, type NativeSessionRef } from '../../contract.js';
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

export async function importPiFile(root: string, home: string, file: string): Promise<NativeSessionRef> {
  const name = safeName(path.basename(file));
  if (!name.endsWith('.jsonl') || path.resolve(path.dirname(file)) !== path.resolve(root))
    throw fault('INVALID_ARGUMENT', '旧 Pi 会话超出历史目录');
  const dst = await child(home, 'sessions/' + name);
  if (!await check(dst)) await copy(await child(root, name), dst);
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
