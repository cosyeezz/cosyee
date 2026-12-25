// 子进程 journal + 启动清理：服务被强杀（taskkill /F、任务管理器）后，下次启动据此清理孤儿后端进程。
import fs from 'node:fs';
import path from 'node:path';
import { killTreeSync, listProcesses as defaultListProcesses, type ProcessInfo } from './cli/process.js';

export type ChildKind = 'claude-main' | 'cli-version' | 'cli-models' | 'acp' | 'codex' | 'claude-delegate' | 'pi';

export interface ChildRecord {
  ownerPid: number;
  ownerStartMs: number;
  pid: number;
  recordedAt: number;
  kind: ChildKind;
  cmd: string;
  backend?: string;
  direct?: boolean;
}

export interface InitChildRegistryOptions {
  ownerPid?: number;
  ownerStartMs?: number;
}

export interface CleanupDeps {
  listProcesses?: () => Promise<ProcessInfo[]>;
  kill?: (pid: number) => void;
  isPidAlive?: (pid: number) => boolean;
  now?: () => number;
  ownPid?: number;
  ownStartMs?: number;
  stateDir?: string;
}

export interface CleanupResult {
  killed: number;
  skipped: number;
}

const MAX_CMD_LEN = 500;
const START_TIME_TOLERANCE_MS = 5000;
const MAX_JOURNAL_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const JOURNAL_NAME_RE = /^(\d+)-(\d+)\.jsonl$/;
const GENERIC_SHELLS = new Set(['cmd', 'sh', 'bash', 'zsh', 'pwsh', 'powershell']);
const IGNORED_ARG_TOKENS = new Set(['/d', '/s', '/c', '-c', '-e', '--']);

interface RegistryState {
  stateDir: string;
  childrenDir: string;
  ownerPid: number;
  ownerStartMs: number;
  journalPath: string;
  journalName: string;
}

let state: RegistryState | null = null;

/** 估算当前 Node 进程启动时间（epoch ms） */
function estimateOwnStartMs(): number {
  return Math.max(1, Date.now() - Math.round(process.uptime() * 1000));
}

/** 初始化子进程登记表；未初始化时 recordChild / removeOwnJournal 为静默 no-op */
export function initChildRegistry(stateDir: string, opts: InitChildRegistryOptions = {}): void {
  const ownerPid = opts.ownerPid ?? process.pid;
  const ownerStartMs = opts.ownerStartMs ?? estimateOwnStartMs();
  const childrenDir = path.join(stateDir, 'children');
  const journalName = `${ownerPid}-${ownerStartMs}.jsonl`;
  state = {
    stateDir,
    childrenDir,
    ownerPid,
    ownerStartMs,
    journalName,
    journalPath: path.join(childrenDir, journalName),
  };
}

/** 重置登记表状态（测试用） */
export function resetChildRegistry(): void {
  state = null;
}

/** 把 spawn 的 command 与 args 拼成截断后的命令行字符串（不含环境变量） */
export function formatSpawnCmd(command: string, args: readonly string[]): string {
  const full = args.length > 0 ? `${command} ${args.join(' ')}` : command;
  return full.trim().slice(0, MAX_CMD_LEN);
}

/** 同步追加一条子进程记录；未初始化时静默 no-op，写失败只 warn 不抛 */
export function recordChild(pid: number, kind: ChildKind, cmd: string, meta?: Pick<ChildRecord, 'backend' | 'direct'>): void {
  if (!state) return;
  if (!Number.isInteger(pid) || pid <= 0) return;
  const rec: ChildRecord = {
    ownerPid: state.ownerPid,
    ownerStartMs: state.ownerStartMs,
    pid,
    recordedAt: Date.now(),
    kind,
    ...meta,
    cmd: cmd.trim().slice(0, MAX_CMD_LEN),
  };
  try {
    fs.mkdirSync(state.childrenDir, { recursive: true });
    fs.appendFileSync(state.journalPath, JSON.stringify(rec) + '\n', 'utf8');
  } catch (e) {
    console.warn('[childRegistry] 写入子进程记录失败:', e);
  }
}

/** 正常退出时同步删除本实例的 journal 文件 */
export function removeOwnJournal(): void {
  if (!state) return;
  try {
    fs.unlinkSync(state.journalPath);
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.warn('[childRegistry] 删除本实例 journal 失败:', e);
    }
  }
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: unknown) {
    return (e as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function unlinkSafe(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch { /* ignore */ }
}

function stripQuotesAndEscapes(token: string): string {
  return token.replace(/\^/g, '').replace(/^["']+|["']+$/g, '');
}

function exeStem(token: string): string {
  const cleaned = stripQuotesAndEscapes(token);
  const base = path.win32.basename(cleaned).toLowerCase();
  return base.replace(/\.(exe|cmd|bat|com|mjs|cjs)$/i, '');
}

/**
 * 保守比对记录命令行与实际进程命令行：
 * 1. 两者非空，且记录命令行首个可执行文件 stem 出现在实际命令行中；
 * 2. 若记录命令行包含较长/可辨识参数 token（或首 token 是通用 shell），至少有一个可辨识参数片段也出现在实际命令行中。
 */
export function cmdMatches(recordedCmd: string, actualCmd: string): boolean {
  const recTrim = recordedCmd.trim();
  const actTrim = actualCmd.trim();
  if (!recTrim || !actTrim) return false;

  const actualLower = actTrim.toLowerCase();
  const actualUnescaped = actualLower.replace(/\^/g, '');

  const rawTokens = recTrim.split(/\s+/).filter(Boolean);
  if (rawTokens.length === 0) return false;

  const stem = exeStem(rawTokens[0]!);
  if (stem.length < 2) return false;
  if (!actualLower.includes(stem) && !actualUnescaped.includes(stem)) return false;

  const significantTokens: string[] = [];
  for (let i = 1; i < rawTokens.length; i++) {
    const cleaned = stripQuotesAndEscapes(rawTokens[i]!).toLowerCase();
    if (!cleaned || IGNORED_ARG_TOKENS.has(cleaned)) continue;
    // 路径类参数取 basename 与原串均可作为辨识片段
    const candidate = cleaned.includes('\\') || cleaned.includes('/') ? path.win32.basename(cleaned) : cleaned;
    if (candidate.length >= 4) {
      significantTokens.push(candidate);
    }
  }

  if (significantTokens.length === 0) {
    // 只有裸 shell 名没有可辨识参数时绝不误杀
    return !GENERIC_SHELLS.has(stem);
  }

  return significantTokens.some((tok) => actualLower.includes(tok) || actualUnescaped.includes(tok));
}

function parseJournalRecords(raw: string): ChildRecord[] {
  const out: ChildRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as Partial<ChildRecord>;
      if (
        !obj ||
        typeof obj !== 'object' ||
        !Number.isInteger(obj.ownerPid) ||
        (obj.ownerPid as number) <= 0 ||
        typeof obj.ownerStartMs !== 'number' ||
        !Number.isFinite(obj.ownerStartMs) ||
        !Number.isInteger(obj.pid) ||
        (obj.pid as number) <= 0 ||
        typeof obj.recordedAt !== 'number' ||
        !Number.isFinite(obj.recordedAt) ||
        typeof obj.kind !== 'string' ||
        typeof obj.cmd !== 'string'
      ) {
        continue;
      }
      if (typeof obj.backend !== 'string') delete obj.backend;
      if (typeof obj.direct !== 'boolean') delete obj.direct;
      out.push(obj as ChildRecord);
    } catch {
      // 单行损坏（如强杀时半截写入）：跳过该行，宁漏勿误
    }
  }
  return out;
}

/** 清理上一次（或更早）已死亡实例留下的孤儿子进程 */
export async function cleanupPreviousChildren(deps: CleanupDeps = {}): Promise<CleanupResult> {
  const stateDir = deps.stateDir ?? state?.stateDir;
  if (!stateDir) return { killed: 0, skipped: 0 };

  const childrenDir = path.join(stateDir, 'children');
  let entries: string[];
  try {
    entries = fs.readdirSync(childrenDir);
  } catch {
    return { killed: 0, skipped: 0 };
  }

  const ownPid = deps.ownPid ?? state?.ownerPid ?? process.pid;
  const ownStartMs = deps.ownStartMs ?? state?.ownerStartMs;
  const ownJournalName = ownStartMs !== undefined ? `${ownPid}-${ownStartMs}.jsonl` : null;
  const now = deps.now ?? Date.now;
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const listProcs = deps.listProcesses ?? defaultListProcesses;
  const kill = deps.kill ?? killTreeSync;

  let snapshotLoaded = false;
  let procMap: Map<number, ProcessInfo> | null = null;

  const ensureSnapshot = async (): Promise<Map<number, ProcessInfo> | null> => {
    if (snapshotLoaded) return procMap;
    snapshotLoaded = true;
    try {
      const list = await listProcs();
      if (!Array.isArray(list) || list.length === 0) {
        procMap = null;
        return null;
      }
      const map = new Map<number, ProcessInfo>();
      for (const p of list) map.set(p.pid, p);
      procMap = map;
      return procMap;
    } catch {
      procMap = null;
      return null;
    }
  };

  let killed = 0;
  let skipped = 0;
  const nowMs = now();

  for (const name of entries) {
    if (!name.endsWith('.jsonl')) continue;
    if (ownJournalName && name === ownJournalName) continue;

    const filePath = path.join(childrenDir, name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;

    // 超过 7 天的 journal 直接删
    if (nowMs - stat.mtimeMs > MAX_JOURNAL_AGE_MS) {
      unlinkSafe(filePath);
      continue;
    }

    const match = JOURNAL_NAME_RE.exec(name);
    if (!match) {
      unlinkSafe(filePath);
      continue;
    }
    const ownerPid = Number(match[1]);
    const ownerStartMs = Number(match[2]);
    if (ownerPid === ownPid && ownStartMs !== undefined && ownerStartMs === ownStartMs) continue;

    let raw: string;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch {
      unlinkSafe(filePath);
      continue;
    }

    const records = parseJournalRecords(raw);
    if (records.length === 0) {
      unlinkSafe(filePath);
      continue;
    }

    // 去重：同一 pid 取最新一条记录
    const byPid = new Map<number, ChildRecord>();
    for (const r of records) {
      const prev = byPid.get(r.pid);
      if (!prev || r.recordedAt >= prev.recordedAt) byPid.set(r.pid, r);
    }
    const uniqueRecords = [...byPid.values()];

    // 1. 检查 owner 是否仍存活（含 PID 复用校验）
    if (isPidAlive(ownerPid)) {
      const snap = await ensureSnapshot();
      if (!snap) {
        // 快照失败且 ownerPid 看似存活：保守跳过不删，避免误删活实例的 journal
        skipped += uniqueRecords.length;
        continue;
      }
      const ownerProc = snap.get(ownerPid);
      if (ownerProc && (ownerProc.startedAt === undefined || Math.abs(ownerProc.startedAt - ownerStartMs) <= START_TIME_TOLERANCE_MS)) {
        skipped += uniqueRecords.length;
        continue;
      }
      // 走到这里说明 ownerProc 已消失，或 startedAt 与 ownerStartMs 差 > 5s（PID 被复用）→ 按已死处理
    }

    // 2. owner 已死：获取一次进程快照并逐条保守校验
    const snap = await ensureSnapshot();
    if (!snap) {
      // 快照失败 → 不杀（宁漏勿误），删掉 journal
      skipped += uniqueRecords.length;
      unlinkSafe(filePath);
      continue;
    }

    for (const rec of uniqueRecords) {
      if (rec.pid === ownPid) {
        skipped++;
        continue;
      }
      const proc = snap.get(rec.pid);
      if (!proc) {
        skipped++;
        continue;
      }
      if (proc.startedAt === undefined || Math.abs(proc.startedAt - rec.recordedAt) > START_TIME_TOLERANCE_MS) {
        skipped++;
        continue;
      }
      if (!cmdMatches(rec.cmd, proc.cmd)) {
        skipped++;
        continue;
      }
      try {
        kill(rec.pid);
        killed++;
      } catch {
        skipped++;
      }
    }

    unlinkSafe(filePath);
  }

  return { killed, skipped };
}
