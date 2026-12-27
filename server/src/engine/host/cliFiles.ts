// 本机 CLI 文件是否变过：只定位文件并读大小和修改时间，不启动 CLI。
import fs from 'node:fs';
import path from 'node:path';
import type { DelegateBackendId } from '@cosyee/shared';
import { findClaude } from '../../claude/bin.js';
import { fault } from '../contract.js';
import { isFile } from '../../cli/process.js';
import { resolveAgy } from '../../delegate/agy.js';
import { codebuddySpawnSpec, isNodeScript, resolveCodeBuddyInfo } from '../../delegate/codebuddy.js';
import { resolveCodexInfo } from '../../delegate/codex.js';
import { readDshVersion, resolveDshInfo, resolveDshNodeDetailed } from '../../delegate/dsh.js';
import { resolveKiroCli } from '../../delegate/kirocli.js';
import { resolvePiInfo } from '../../delegate/pi.js';

/** 只查文件，不起进程。COSYEE_AGY 指向的文件不存在时返回空 */
export function locateAgy(env: NodeJS.ProcessEnv = process.env) {
  const bin = resolveAgy(env);
  return bin && isFile(bin) ? { command: bin } : undefined;
}

/** 只查文件，不起进程。.cmd 交给宿主启动时包装，脚本用 Node 直接跑 */
export function locateCodeBuddy(env: NodeJS.ProcessEnv = process.env) {
  const bin = resolveCodeBuddyInfo(env)?.execPath;
  if (!bin) return;
  if (!isNodeScript(bin)) return { command: bin };
  const { command, args } = codebuddySpawnSpec(bin, []);
  return { command, args };
}

/** 首次会同步探测候选 Node 的版本，之后有缓存。没有兼容的 Node 时报出版本要求 */
export function locateDsh(env: NodeJS.ProcessEnv = process.env) {
  const bin = resolveDshInfo(env)?.binJs;
  if (!bin) return;
  const node = resolveDshNodeDetailed(bin, env);
  if (!node.ok) throw fault('ENGINE_UNAVAILABLE', node.error ?? 'DeepSeek Harness 需要兼容的 Node.js');
  const version = readDshVersion(bin);
  return { command: node.node, args: [bin], ...(version && { version }) };
}

const manifest = (entry: string, up: number) => path.join(entry, ...Array<string>(up).fill('..'), 'package.json');

/** 决定版本的文件；没装返回空数组 */
export function cliFiles(id: DelegateBackendId, env: NodeJS.ProcessEnv = process.env): string[] {
  const one = (file: string | null | undefined) => file ? [file] : [];
  switch (id) {
    case 'claude': return one(findClaude(env));
    case 'agy': return one(resolveAgy(env));
    case 'kirocli': return one(resolveKiroCli(env));
    case 'codex': {
      const info = resolveCodexInfo(env);
      return info ? [info.execPath, info.rawPath] : [];
    }
    case 'codebuddy': {
      const info = resolveCodeBuddyInfo(env);
      return info ? [info.execPath, info.rawPath, manifest(info.execPath, 2)] : [];
    }
    case 'dsh': {
      const info = resolveDshInfo(env);
      return info ? [info.binJs, manifest(info.binJs, 2)] : [];
    }
    case 'pi': {
      const info = resolvePiInfo(env);
      return info ? [info.cliJs ?? info.rawPath, ...info.pkgRoot ? [path.join(info.pkgRoot, 'package.json')] : []] : [];
    }
  }
}

function markOf(files: readonly string[]): string {
  return files.map(file => {
    try {
      const { size, mtimeMs } = fs.statSync(file);
      return `${file}|${size}|${mtimeMs}`;
    } catch { return `${file}|-`; }
  }).join('\n');
}

/** 记住每个 CLI 上次的文件状态；check 发现变化时回调一次 */
export class CliFileWatch {
  private readonly marks = new Map<DelegateBackendId, string>();
  constructor(
    private readonly changed: (id: DelegateBackendId) => void,
    private readonly locate: (id: DelegateBackendId) => readonly string[] = cliFiles,
  ) {}

  /** 以当前文件为准（刚确认过安装状态或版本） */
  accept(id: DelegateBackendId): void { this.marks.set(id, markOf(this.locate(id))); }

  check(id: DelegateBackendId): void {
    const mark = markOf(this.locate(id));
    const last = this.marks.get(id);
    if (last === mark) return;
    // 先记下再回调：回调里可能再次查询
    this.marks.set(id, mark);
    if (last !== undefined) this.changed(id);
  }
}
