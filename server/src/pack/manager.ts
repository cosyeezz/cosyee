// 管理包（办公 / 工具包）的核心：上游子 skill 快照、托管依赖、工具开关、安装任务，以及运行命令用的环境变量。
// 子 skill 快照在 <插件目录>/packs/<包>/<子 skill>/，依赖与 state.json 在 <数据目录>/<包>/。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { agentCommand } from '../agentCommand.js';
import { shq } from '../browser/skill.js';
import type { ComponentPart, ComponentStatus } from '@cosyee/shared';
import { errText, LogBuffer } from '../components/common.js';
import { downloadSnapshot, latestCommitForPath, readSnapshotVersion } from '../components/githubSnapshot.js';
import { sanitizeLogLine } from '../delegate/agyCli.js';
import { writeFileAtomic } from '../kiro/sanitize.js';
import { HttpError } from '../workspaces.js';
import { nodeDep, npmInstall, npmInstalled, pipInstall, pipInstalled, pythonDep, runtimeEnv, uvDep } from './deps/runtime.js';
import { replaceDir } from './fetchFile.js';
import type { DepContext, DepInstaller, DepState } from './types.js';

/** 运行某个子 skill / 工具 / 命令需要的东西 */
export interface PackNeeds {
  /** 依赖 id，按给出的顺序安装（uv / python / node 的先后关系会自动补上） */
  deps?: string[];
  pip?: string[];
  npm?: string[];
}

export interface PackSkillDef extends PackNeeds {
  id: string;
  name: string;
  /** GitHub 仓库 owner/name */
  repo: string;
  /** 仓库里的子目录 */
  dir: string;
  /** 默认 main */
  ref?: string;
  /** 快照里必须有的文件（相对 dir），默认 ['SKILL.md'] */
  required?: string[];
  /**
   * 改写快照里的 .md 文件（下载完成后、换到正式目录之前逐个调用），返回新内容；抛错则这次下载作废，旧快照保留。
   * relPath 是相对 dir 的正斜杠路径；ctx.cli 是已处理引号的本包入口命令。
   * 只在下载新快照时应用。
   */
  transform?: (relPath: string, text: string, ctx: { cli: string }) => string;
  /** 改写规则的版本号；与 state.json 里记录的不同时视为需要重新下载并应用改写 */
  rev?: number;
}

export interface PackToolLevelDef {
  id: string;
  name: string;
}

export interface PackToolDef extends PackNeeds {
  id: string;
  name: string;
  defaultEnabled: boolean;
  /** 该工具对应的命令名（小写）；工具关闭时 run 这些命令会被拒绝 */
  commands?: string[];
  /** 可选档位定义；未设置表示该工具没有档位 */
  levels?: {
    options: PackToolLevelDef[];
    default: string;
  };
}

export interface PackDef {
  id: 'offices' | 'toolkit';
  name: string;
  skills: PackSkillDef[];
  deps: DepInstaller[];
  tools?: PackToolDef[];
  /** 组件「安装」时一并装好的依赖 id（轻量的，如 toolkit 的 rtk） */
  baseDeps?: string[];
  /** run 时按命令名（去扩展名、小写）自动补装 */
  commands?: Record<string, PackNeeds>;
  /** 包级环境变量：合并进安装环境与 runEnv() */
  env?: (root: string, platform: NodeJS.Platform) => Record<string, string>;
}

export interface PackJob {
  id: string;
  target: string;
  state: 'running' | 'done' | 'error';
  error: string | null;
  startedAt: number;
}

export interface PackStatus {
  /** 全部子 skill 快照都在，且 baseDeps 都装了 */
  installed: boolean;
  /** 已装快照里最新提交的日期 YYYY.MM.DD */
  version: string | null;
  latest: string | null;
  updateAvailable: boolean;
  checkedAt: number | null;
  /** 组件级安装 / 更新任务 */
  job: ComponentStatus['job'];
  parts: ComponentPart[];
}

export interface PackDoctor {
  pack: string;
  name: string;
  platform: string;
  arch: string;
  installed: boolean;
  /** 子 skill 所在目录（正斜杠） */
  packsDir: string;
  skills: Array<{ id: string; name: string; path: string; installed: boolean; version: string | null; updateAvailable: boolean; depsReady: boolean }>;
  tools: Array<{ id: string; name: string; enabled: boolean; installed: boolean; level?: string }>;
  deps: Array<{ id: string; name: string; installed: boolean; version: string | null; system: boolean; managed: boolean }>;
  hints: string[];
}

export interface PackManagerOptions {
  def: PackDef;
  /** <数据目录>/<包> */
  root: () => string;
  /** <插件目录>/packs/<包> */
  packsDir: () => string;
  /** 本包入口 CLI 包装脚本（给子 skill 的 transform 用）；默认按插件目录布局取 <插件目录>/bin/cosyee-<包> */
  cliPath?: () => string;
  fetch?: typeof globalThis.fetch;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** 工具开关或档位变更时触发 */
  onToolChange?: (id: string) => void;
}

/** 部件 id / 安装目标允许的写法 */
export const PACK_TARGET_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;

/** 上游子 skill 常带格式定义、字体等参考文件，体积上限比默认放宽 */
export const PACK_SNAPSHOT_LIMITS = { fileMax: 4 * 1024 * 1024, totalMax: 32 * 1024 * 1024, filesMax: 800 };

/** 依赖安装与运行命令都带上：Python 用 UTF-8 读写，命令行输出不带颜色控制符 */
const TOOL_ENV = { PYTHONUTF8: '1', NO_COLOR: '1' } as const;
const DETECT_TTL_MS = 15_000;
const MAX_JOBS = 100;
/** 语言运行时之间的先后关系 */
const PREREQUISITES: Record<string, string[]> = { python: ['uv'] };
/** def.deps 里没列出时，pip / npm 要用到的运行时从这里取 */
const RUNTIME_DEPS: Record<string, DepInstaller> = { uv: uvDep, python: pythonDep, node: nodeDep };

interface SkillRecord {
  sha: string | null;
  date: string | null;
  latestSha: string | null;
  latestDate: string | null;
  rev?: number;
}

interface PackState {
  skills: Record<string, SkillRecord>;
  deps: Record<string, { latest: string | null }>;
  tools: Record<string, boolean>;
  toolLevels: Record<string, string>;
  checkedAt: number | null;
}

interface SkillInfo {
  sha: string | null;
  date: string | null;
  latestSha: string | null;
  latestDate: string | null;
  updateAvailable: boolean;
}

interface Task {
  job: PackJob;
  kind: 'install' | 'update';
  /** 最近一行日志 */
  detail: string | null;
  done: Promise<void>;
}

type Log = (line: string) => void;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const shortSha = (sha: string | null): string | null => (sha ? sha.slice(0, 7) : null);
const forwardSlashes = (p: string, platform: NodeJS.Platform) => (platform === 'win32' ? p.replace(/\\/g, '/') : p);

/** 一组提交时间里最新的那天，格式 YYYY.MM.DD */
function newestDay(dates: Array<string | null>): string | null {
  const times = dates.map((d) => (d ? Date.parse(d) : NaN)).filter((t) => Number.isFinite(t));
  return times.length ? new Date(Math.max(...times)).toISOString().slice(0, 10).replace(/-/g, '.') : null;
}

/** 命令名：只认裸命令（带路径的是用户指定的具体文件，不补装），去掉可执行扩展名并转小写 */
export function commandName(cmd: string): string | null {
  if (!cmd || /[\\/]/.test(cmd)) return null;
  return cmd.replace(/\.(exe|cmd|bat|com|ps1)$/i, '').toLowerCase() || null;
}

/** 安装依赖用的环境：服务进程的环境加上包级 env 与 TOOL_ENV */
function installEnv(base: NodeJS.ProcessEnv, platform: NodeJS.Platform, extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...extra, ...TOOL_ENV };
  if (platform !== 'win32') return env;
  // Windows 的变量名不分大小写（process.env 也是这么读的），复制成普通对象后要保住这一点
  return new Proxy(env, {
    get(target, key) {
      if (typeof key !== 'string' || key in target) return Reflect.get(target, key) as string | undefined;
      const hit = Object.keys(target).find((k) => k.toLowerCase() === key.toLowerCase());
      return hit === undefined ? undefined : target[hit];
    },
  });
}

/** 对 root 下的每个 .md 文件应用改写 */
function transformMarkdown(root: string, transform: NonNullable<PackSkillDef['transform']>, ctx: { cli: string }, rel = ''): void {
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      transformMarkdown(root, transform, ctx, child);
    } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
      const file = path.join(root, child);
      const text = fs.readFileSync(file, 'utf8');
      let next: string;
      try {
        next = transform(child, text, ctx);
      } catch (e) {
        throw new Error(`改写 ${child} 失败：${errText(e)}`);
      }
      if (next !== text) fs.writeFileSync(file, next);
    }
  }
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export class PackManager {
  readonly def: PackDef;
  private readonly rootOf: () => string;
  private readonly packsDirOf: () => string;
  private readonly cliPathOf: () => string;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly onToolChange?: (id: string) => void;
  private readonly abort = new AbortController();
  private readonly logs = new LogBuffer();
  private readonly detected = new Map<string, { at: number; state: DepState }>();
  /** 正在进行的单项安装（dep:<id> / skill:<id>），同一项只跑一份 */
  private readonly inflight = new Map<string, Promise<void>>();
  /** 虚拟环境的写操作（装 Python、装 pip 包）排队 */
  private venvQueue: Promise<unknown> = Promise.resolve();
  private readonly tasks = new Map<string, Task>();
  /** 每个目标最近一次任务 */
  private readonly lastTask = new Map<string, Task>();
  private componentTask: Promise<void> | null = null;
  private componentJob: ComponentStatus['job'] = null;

  constructor(opts: PackManagerOptions) {
    this.def = opts.def;
    this.rootOf = opts.root;
    this.packsDirOf = opts.packsDir;
    this.cliPathOf = opts.cliPath ?? (() => path.join(opts.packsDir(), '..', '..', 'bin', `cosyee-${opts.def.id}`));
    this.fetchFn = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.platform = opts.platform ?? process.platform;
    this.arch = opts.arch ?? process.arch;
    this.env = opts.env ?? process.env;
    this.now = opts.now ?? Date.now;
    this.onToolChange = opts.onToolChange;
  }

  skillDir(id: string): string {
    return path.join(this.packsDirOf(), id);
  }

  // ---------- 状态文件 ----------

  private stateFile(): string {
    return path.join(this.rootOf(), 'state.json');
  }

  private readState(): PackState {
    const out: PackState = { skills: {}, deps: {}, tools: {}, toolLevels: {}, checkedAt: null };
    let j: unknown;
    try {
      j = JSON.parse(fs.readFileSync(this.stateFile(), 'utf8'));
    } catch {
      return out; // 没有文件或格式不对：当作空
    }
    if (!isRecord(j)) return out;
    for (const [id, v] of Object.entries(isRecord(j.skills) ? j.skills : {})) {
      if (isRecord(v)) {
        out.skills[id] = {
          sha: str(v.sha),
          date: str(v.date),
          latestSha: str(v.latestSha),
          latestDate: str(v.latestDate),
          ...(typeof v.rev === 'number' && Number.isFinite(v.rev) ? { rev: v.rev } : {}),
        };
      }
    }
    for (const [id, v] of Object.entries(isRecord(j.deps) ? j.deps : {})) {
      if (isRecord(v)) out.deps[id] = { latest: str(v.latest) };
    }
    for (const [id, v] of Object.entries(isRecord(j.tools) ? j.tools : {})) {
      if (typeof v === 'boolean') out.tools[id] = v;
    }
    for (const [id, v] of Object.entries(isRecord(j.toolLevels) ? j.toolLevels : {})) {
      if (typeof v !== 'string') continue;
      const tool = this.def.tools?.find((t) => t.id === id);
      if (tool?.levels?.options.some((o) => o.id === v)) out.toolLevels[id] = v;
    }
    if (typeof j.checkedAt === 'number' && Number.isFinite(j.checkedAt)) out.checkedAt = j.checkedAt;
    return out;
  }

  /** 读、改、写之间没有 await，进程内不会互相覆盖 */
  private mutateState(fn: (s: PackState) => void): void {
    const s = this.readState();
    fn(s);
    writeFileAtomic(this.stateFile(), JSON.stringify(s, null, 2) + '\n', 0o600);
  }

  // ---------- 读取现状 ----------

  private findDep(id: string): DepInstaller | undefined {
    return this.def.deps.find((d) => d.id === id) ?? (Object.hasOwn(RUNTIME_DEPS, id) ? RUNTIME_DEPS[id] : undefined);
  }

  private requireDep(id: string): DepInstaller {
    const dep = this.findDep(id);
    if (!dep) throw new Error(`未知依赖：${id}`);
    return dep;
  }

  /** detect 可能同步跑 --version，短时间内复用结果；安装前后要用 fresh */
  private detect(dep: DepInstaller, fresh = false): DepState {
    const hit = this.detected.get(dep.id);
    if (!fresh && hit && this.now() - hit.at < DETECT_TTL_MS) return hit.state;
    let state: DepState;
    try {
      state = dep.detect(this.rootOf(), this.env, this.platform);
    } catch {
      state = { installed: false, version: null };
    }
    this.detected.set(dep.id, { at: this.now(), state });
    return state;
  }

  private depInstalled(id: string): boolean {
    const dep = this.findDep(id);
    return !!dep && this.detect(dep).installed;
  }

  private missing(needs: PackNeeds): boolean {
    const deps = [...(needs.deps ?? []), ...(needs.pip?.length ? ['python'] : []), ...(needs.npm?.length ? ['node'] : [])];
    const root = this.rootOf();
    return (
      deps.some((id) => !this.depInstalled(id)) ||
      (needs.pip ?? []).some((p) => !pipInstalled(root, p)) ||
      (needs.npm ?? []).some((p) => !npmInstalled(root, p))
    );
  }

  /** 有新版且归我们更新的依赖 */
  private depUpdatable(dep: DepInstaller, st: DepState, latest: string | null): boolean {
    return st.installed && !st.system && dep.managed(this.platform) && !!latest && !!st.version && latest !== st.version;
  }

  private snapshotSha(id: string): string | null {
    try {
      return readSnapshotVersion(this.skillDir(id));
    } catch {
      return null;
    }
  }

  private skillInfo(id: string, state: PackState): SkillInfo {
    const skill = this.def.skills.find((s) => s.id === id);
    const sha = this.snapshotSha(id);
    const rec = state.skills[id];
    const revChanged = !!sha && (rec?.rev ?? 0) !== (skill?.rev ?? 0);
    return {
      sha,
      date: sha && rec?.sha === sha ? rec.date : null,
      latestSha: rec?.latestSha ?? null,
      latestDate: rec?.latestDate ?? null,
      updateAvailable: !!sha && ((!!rec?.latestSha && rec.latestSha !== sha) || revChanged),
    };
  }

  toolEnabled(id: string): boolean {
    const tool = this.def.tools?.find((t) => t.id === id);
    return !!tool && (this.readState().tools[id] ?? tool.defaultEnabled);
  }

  setToolEnabled(id: string, on: boolean): void {
    if (!this.def.tools?.some((t) => t.id === id)) throw new HttpError(404, '没有这个工具');
    this.mutateState((s) => {
      s.tools[id] = on;
    });
    this.onToolChange?.(id);
  }

  toolLevel(id: string): string | null {
    const tool = this.def.tools?.find((t) => t.id === id);
    if (!tool?.levels) return null;
    return this.readState().toolLevels[id] ?? tool.levels.default;
  }

  setToolLevel(id: string, level: string): void {
    const tool = this.def.tools?.find((t) => t.id === id);
    if (!tool) throw new HttpError(404, '没有这个工具');
    if (!tool.levels) throw new HttpError(400, '该工具没有档位设置');
    if (!tool.levels.options.some((o) => o.id === level)) throw new HttpError(400, '档位不合法');
    this.mutateState((s) => {
      s.toolLevels[id] = level;
    });
    this.onToolChange?.(id);
  }

  toolInstalled(id: string): boolean {
    const tool = this.def.tools?.find((t) => t.id === id);
    return !!tool && !this.missing(tool);
  }

  private partJob(target: string, inflightKey?: string): ComponentStatus['job'] {
    const t = this.lastTask.get(target);
    if (t?.job.state === 'running') return { kind: t.kind, state: 'running', error: null };
    // 被别的任务（组件级更新、命令补装、其它部件）带着安装时也算进行中
    if (inflightKey && this.inflight.has(inflightKey)) {
      return { kind: this.partPresent(inflightKey) ? 'update' : 'install', state: 'running', error: null };
    }
    return t?.job.state === 'error' ? { kind: t.kind, state: 'failed', error: t.job.error } : null;
  }

  private partPresent(inflightKey: string): boolean {
    const [type, id = ''] = inflightKey.split(':');
    return type === 'skill' ? this.snapshotSha(id) !== null : this.depInstalled(id);
  }

  private buildParts(state: PackState, skills: Map<string, SkillInfo>): ComponentPart[] {
    const parts: ComponentPart[] = [];
    for (const s of this.def.skills) {
      const info = skills.get(s.id)!;
      parts.push({
        id: s.id,
        name: s.name,
        kind: 'skill',
        installed: info.sha !== null,
        version: shortSha(info.sha),
        latest: shortSha(info.latestSha),
        updateAvailable: info.updateAvailable,
        ...(info.sha !== null && this.missing(s) ? { note: '依赖未装齐，首次使用时安装' } : {}),
        job: this.partJob(s.id, `skill:${s.id}`),
      });
    }
    for (const t of this.def.tools ?? []) {
      // 只靠单个依赖的工具，版本号就是那个依赖的版本
      const only = t.deps?.length === 1 && !t.pip?.length && !t.npm?.length ? this.findDep(t.deps[0]!) : undefined;
      parts.push({
        id: t.id,
        name: t.name,
        kind: 'tool',
        installed: !this.missing(t),
        version: only ? this.detect(only).version : null,
        latest: null,
        updateAvailable: false,
        enabled: state.tools[t.id] ?? t.defaultEnabled,
        ...(t.levels
          ? {
              levels: t.levels.options.map((o) => ({ id: o.id, name: o.name })),
              level: state.toolLevels[t.id] ?? t.levels.default,
            }
          : {}),
        job: this.partJob(t.id),
      });
    }
    for (const d of this.def.deps) {
      const st = this.detect(d);
      const latest = state.deps[d.id]?.latest ?? null;
      parts.push({
        id: d.id,
        name: d.name,
        kind: 'dep',
        installed: st.installed,
        version: st.version,
        latest,
        updateAvailable: this.depUpdatable(d, st, latest),
        ...(st.system ? { system: true } : {}),
        ...(!st.installed && !d.managed(this.platform) ? { note: this.systemHint(d) } : {}),
        job: this.partJob(d.id, `dep:${d.id}`),
      });
    }
    return parts;
  }

  private systemHint(dep: DepInstaller): string {
    return `当前系统不支持自动安装，请用系统包管理器安装 ${dep.name}`;
  }

  /** 当前状态：不联网、不抛错 */
  status(): PackStatus {
    const state = this.readState();
    const skills = new Map(this.def.skills.map((s) => [s.id, this.skillInfo(s.id, state)] as const));
    const infos = [...skills.values()];
    const parts = this.buildParts(state, skills);
    return {
      installed: infos.every((i) => i.sha !== null) && (this.def.baseDeps ?? []).every((id) => this.depInstalled(id)),
      version: newestDay(infos.map((i) => i.date)),
      latest: newestDay(infos.map((i) => i.latestDate)),
      updateAvailable: parts.some((p) => p.updateAvailable),
      checkedAt: state.checkedAt,
      job: this.componentJob ? { ...this.componentJob } : null,
      parts,
    };
  }

  // ---------- 检查与安装 ----------

  /** 查所有子 skill 与已装托管依赖的最新版；查到的先记下，最后汇总抛错 */
  async check(): Promise<void> {
    this.detected.clear();
    const errors: string[] = [];
    for (const s of this.def.skills) {
      try {
        const latest = await latestCommitForPath({ fetchFn: this.fetchFn, repo: s.repo, path: s.dir, ref: s.ref ?? 'main' });
        this.mutateState((st) => {
          const rec = st.skills[s.id] ?? { sha: null, date: null, latestSha: null, latestDate: null };
          rec.latestSha = latest.sha;
          rec.latestDate = latest.date;
          // 状态文件丢过或快照是别处放的：版本对得上就把日期补回来
          if (this.snapshotSha(s.id) === latest.sha) {
            rec.sha = latest.sha;
            rec.date = latest.date;
          }
          st.skills[s.id] = rec;
        });
      } catch (e) {
        errors.push(`${s.name}：${errText(e)}`);
      }
    }
    for (const d of this.def.deps) {
      if (!d.latest || !d.managed(this.platform)) continue;
      const st = this.detect(d);
      if (!st.installed || st.system) continue;
      try {
        const latest = await d.latest(this.fetchFn, this.platform, this.arch);
        this.mutateState((s) => {
          s.deps[d.id] = { latest };
        });
      } catch (e) {
        errors.push(`${d.name}：${errText(e)}`);
      }
    }
    this.mutateState((s) => {
      s.checkedAt = this.now();
    });
    if (errors.length) throw new Error(errors.join('；'));
  }

  private throwIfAborted(): void {
    if (this.abort.signal.aborted) throw new Error('已取消');
  }

  private context(log: Log): DepContext {
    const root = this.rootOf();
    fs.mkdirSync(root, { recursive: true });
    const env = installEnv(this.env, this.platform, this.def.env?.(root, this.platform));
    return { root, fetchFn: this.fetchFn, log, signal: this.abort.signal, platform: this.platform, arch: this.arch, env };
  }

  private once(key: string, fn: () => Promise<void>): Promise<void> {
    const cur = this.inflight.get(key);
    if (cur) return cur;
    const p = Promise.resolve()
      .then(fn)
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private inVenvQueue(fn: () => Promise<void>): Promise<void> {
    const p = this.venvQueue.then(fn, fn);
    this.venvQueue = p.catch(() => { /* 前一个失败不影响后面 */ });
    return p;
  }

  /** 没装就装（先装它依赖的运行时）；force = 已装也更新到最新 */
  private async ensureDep(id: string, log: Log, force = false): Promise<void> {
    const dep = this.requireDep(id);
    const key = `dep:${id}`;
    const running = this.inflight.get(key);
    if (running) return running;
    if (!force && this.detect(dep, true).installed) return;
    for (const pre of PREREQUISITES[id] ?? []) await this.ensureDep(pre, log);
    await this.once(key, async () => {
      this.throwIfAborted();
      log(`安装 ${dep.name}`);
      try {
        const install = () => {
          this.throwIfAborted();
          return dep.install(this.context(log));
        };
        await (id === 'python' ? this.inVenvQueue(install) : install());
      } finally {
        this.detected.delete(id);
      }
      // 装上的就是最新版：同步记录，免得拿旧的检查结果继续提示更新
      const version = dep.latest ? this.detect(dep, true).version : null;
      this.mutateState((s) => {
        if (version) s.deps[id] = { latest: version };
        else delete s.deps[id];
      });
      this.forgetFailure(id);
    });
  }

  private async ensureNeeds(needs: PackNeeds, log: Log): Promise<void> {
    for (const id of needs.deps ?? []) await this.ensureDep(id, log);
    const root = this.rootOf();
    const pip = needs.pip ?? [];
    if (pip.length) {
      await this.ensureDep('python', log);
      if (pip.some((p) => !pipInstalled(root, p))) {
        await this.ensureDep('uv', log);
        await this.inVenvQueue(async () => {
          this.throwIfAborted();
          // 排队期间别的任务可能已经装过
          const todo = pip.filter((p) => !pipInstalled(root, p));
          if (todo.length) await pipInstall(this.context(log), todo);
        });
      }
    }
    const npm = needs.npm ?? [];
    if (npm.length) {
      await this.ensureDep('node', log);
      const todo = npm.filter((p) => !npmInstalled(root, p));
      this.throwIfAborted();
      if (todo.length) await npmInstall(this.context(log), todo);
    }
  }

  /** 下载子 skill 的最新快照（按提交 sha 钉版本）；已是最新则只更新记录 */
  private downloadSkill(skill: PackSkillDef, log: Log): Promise<void> {
    return this.once(`skill:${skill.id}`, async () => {
      this.throwIfAborted();
      const latest = await latestCommitForPath({ fetchFn: this.fetchFn, repo: skill.repo, path: skill.dir, ref: skill.ref ?? 'main' });
      this.throwIfAborted();
      const revChanged = (this.readState().skills[skill.id]?.rev ?? 0) !== (skill.rev ?? 0);
      if (this.snapshotSha(skill.id) !== latest.sha || revChanged) {
        log(`下载 ${skill.name}`);
        await this.fetchSnapshot(skill, latest.sha, log);
      }
      this.mutateState((s) => {
        s.skills[skill.id] = {
          sha: latest.sha,
          date: latest.date,
          latestSha: latest.sha,
          latestDate: latest.date,
          ...(skill.rev !== undefined ? { rev: skill.rev } : {}),
        };
      });
      this.forgetFailure(skill.id);
    });
  }

  private async fetchSnapshot(skill: PackSkillDef, sha: string, log: Log): Promise<void> {
    const dest = this.skillDir(skill.id);
    const { transform } = skill;
    // 要改写时先下到同级的暂存目录，改完再整体换上去：正式目录里只会出现改写过的内容
    const target = transform ? path.join(path.dirname(dest), `.${skill.id}.staging-${crypto.randomBytes(6).toString('hex')}`) : dest;
    try {
      await downloadSnapshot({
        fetchFn: this.fetchFn,
        repo: skill.repo,
        ref: sha,
        prefix: skill.dir,
        dest: target,
        version: sha,
        required: skill.required ?? ['SKILL.md'],
        limits: PACK_SNAPSHOT_LIMITS,
        log,
        signal: this.abort.signal,
      });
      if (transform) {
        const wrapper = forwardSlashes(this.cliPathOf(), this.platform);
        transformMarkdown(target, transform, { cli: agentCommand({ mjs: wrapper + '.mjs', fallback: shq(wrapper) }) });
        this.throwIfAborted();
        replaceDir(target, dest);
      }
    } finally {
      if (target !== dest) fs.rmSync(target, { recursive: true, force: true });
    }
  }

  private skillStale(id: string): boolean {
    const info = this.skillInfo(id, this.readState());
    return info.sha === null || info.updateAvailable;
  }

  /** 某项装好了：清掉它以前的失败记录 */
  private forgetFailure(target: string): void {
    if (this.lastTask.get(target)?.job.state === 'error') this.lastTask.delete(target);
  }

  // ---------- 组件级安装 / 更新 ----------

  /** 下载缺失或过期的子 skill、安装 baseDeps、更新有新版的托管依赖；进行中时复用同一任务 */
  update(): Promise<void> {
    if (this.componentTask) return this.componentTask;
    this.logs.reset();
    this.detected.clear();
    const kind = this.status().installed ? 'update' : 'install';
    for (const [target, t] of this.lastTask) if (t.job.state === 'error') this.lastTask.delete(target);
    this.componentJob = { kind, state: 'running', error: null };
    const task = this.runUpdate()
      .then(
        () => {
          this.componentJob = null;
        },
        (e: unknown) => {
          const error = errText(e);
          this.logs.append(error);
          this.componentJob = { kind, state: 'failed', error };
          throw new Error(error);
        },
      )
      .finally(() => {
        this.componentTask = null;
      });
    this.componentTask = task;
    return task;
  }

  private async runUpdate(): Promise<void> {
    await Promise.resolve();
    const log: Log = (line) => this.logs.append(line);
    const errors: string[] = [];
    // 一项失败不影响其它项；被取消则立即停
    const step = async (name: string, fn: () => Promise<void>) => {
      this.throwIfAborted();
      try {
        await fn();
      } catch (e) {
        this.throwIfAborted();
        const message = `${name}：${errText(e)}`;
        log(message);
        errors.push(message);
      }
    };
    for (const s of this.def.skills) {
      if (this.skillStale(s.id)) await step(s.name, () => this.downloadSkill(s, log));
    }
    for (const id of this.def.baseDeps ?? []) {
      await step(this.findDep(id)?.name ?? id, () => this.ensureDep(id, log));
    }
    for (const d of this.def.deps) {
      if (this.depUpdatable(d, this.detect(d, true), this.readState().deps[d.id]?.latest ?? null)) {
        await step(d.name, () => this.ensureDep(d.id, log, true));
      }
    }
    this.throwIfAborted();
    if (errors.length) throw new Error(errors.join('；'));
    log('完成');
  }

  log(from: number): { lines: string[]; next: number } {
    return this.logs.read(from);
  }

  // ---------- 部件 / 命令的安装任务 ----------

  private startTask(target: string, present: () => boolean, run: (log: Log) => Promise<void>): PackJob {
    const prev = this.lastTask.get(target);
    if (prev?.job.state === 'running') return { ...prev.job };
    const job: PackJob = {
      id: `${this.def.id}-${crypto.randomBytes(6).toString('hex')}`,
      target,
      state: 'running',
      error: null,
      startedAt: this.now(),
    };
    const task: Task = { job, kind: present() ? 'update' : 'install', detail: null, done: Promise.resolve() };
    const log: Log = (line) => {
      this.logs.append(line);
      // detail 会进命令行输出，去掉安装器日志的来源前缀
      task.detail = sanitizeLogLine(line).replace(/^\[cosyee\]\s*/, '');
    };
    this.tasks.set(job.id, task);
    this.lastTask.set(target, task);
    this.pruneTasks();
    task.done = Promise.resolve()
      .then(() => run(log))
      .then(
        () => {
          job.state = 'done';
        },
        (e: unknown) => {
          job.error = errText(e);
          job.state = 'error';
          this.logs.append(`${target}：${job.error}`);
        },
      );
    return { ...job };
  }

  private pruneTasks(): void {
    for (const [id, t] of this.tasks) {
      if (this.tasks.size <= MAX_JOBS) return;
      if (t.job.state !== 'running') this.tasks.delete(id);
    }
  }

  /** 发起安装 / 更新一个子 skill、工具或依赖；同一目标进行中时返回同一个任务 */
  install(target: string): PackJob {
    const skill = this.def.skills.find((s) => s.id === target);
    const tool = this.def.tools?.find((t) => t.id === target);
    const dep = this.def.deps.find((d) => d.id === target);
    if (!skill && !tool && !dep) throw new HttpError(404, `未知的安装目标：${target}`);
    const present = () => {
      if (skill) return this.snapshotSha(skill.id) !== null;
      if (tool) return this.toolInstalled(tool.id);
      return this.depInstalled(target);
    };
    return this.startTask(target, present, async (log) => {
      if (skill) {
        if (this.skillStale(skill.id)) await this.downloadSkill(skill, log);
        await this.ensureNeeds(skill, log);
      }
      if (tool) await this.ensureNeeds(tool, log);
      // 工具和依赖可以同名（如 rtk）：依赖有新版时这里一并更新
      if (dep) await this.ensureDep(dep.id, log, this.depUpdatable(dep, this.detect(dep, true), this.readState().deps[dep.id]?.latest ?? null));
    });
  }

  job(id: string): PackJob | null {
    const t = this.tasks.get(id);
    return t ? { ...t.job } : null;
  }

  /** 任务最近一行日志（给命令行显示进度） */
  jobDetail(id: string): string | null {
    return this.tasks.get(id)?.detail ?? null;
  }

  /** 最多等 ms 毫秒，任务结束就提前返回；任务不存在返回 null */
  async wait(id: string, ms: number): Promise<PackJob | null> {
    const t = this.tasks.get(id);
    if (!t) return null;
    if (t.job.state === 'running' && ms > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        t.done,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    }
    return { ...t.job };
  }

  /** 等指定目标最近一次安装任务结束（离线命令行安装部件用） */
  async waitTarget(target: string): Promise<void> {
    const t = this.lastTask.get(target);
    if (t) await t.done;
  }

  /** 运行命令前按需补装：命令对应的工具已关闭时抛 403；命令名命中 def.commands 或某个依赖且有缺失时发起安装任务，否则 null */
  prepare(cmd: string): PackJob | null {
    const name = commandName(cmd);
    if (!name) return null;
    const disabledTool = this.def.tools?.find(
      (t) => (t.commands?.some((c) => c.toLowerCase() === name) || t.id.toLowerCase() === name) && !this.toolEnabled(t.id),
    );
    if (disabledTool) {
      throw new HttpError(403, `工具「${disabledTool.name}」已在组件面板关闭，请先开启后再使用`);
    }
    const entry = Object.entries(this.def.commands ?? {}).find(([k]) => k.toLowerCase() === name)?.[1];
    const dep = entry ? undefined : this.def.deps.find((d) => d.id === name);
    const needs = entry ?? (dep ? { deps: [dep.id] } : null);
    if (!needs) return null;
    const target = dep ? dep.id : `cmd:${name}`;
    // 装到一半时探测结果可能已经是「有了」：任务或依赖还在装就继续等
    const running = this.lastTask.get(target);
    if (running?.job.state === 'running') return { ...running.job };
    const busy = (needs.deps ?? []).some((id) => this.inflight.has(`dep:${id}`));
    if (!busy && !this.missing(needs)) return null;
    return dep ? this.install(dep.id) : this.startTask(target, () => false, (log) => this.ensureNeeds(needs, log));
  }

  // ---------- 运行环境与诊断 ----------

  /** 运行命令用的环境变量：相对服务进程有变化的键，外加固定带上的 TOOL_ENV；空串表示要去掉这个变量 */
  runEnv(): Record<string, string> {
    const root = this.rootOf();
    const env = runtimeEnv(root, this.platform, this.env);
    const win = this.platform === 'win32';
    const sep = win ? ';' : ':';
    const pathKey = (win ? Object.keys(env).find((k) => k.toLowerCase() === 'path') : undefined) ?? 'PATH';
    const entries = (env[pathKey] ?? '').split(sep).filter(Boolean);
    const front: string[] = [];
    const back: string[] = [];
    const packEnv = this.def.env?.(root, this.platform) ?? {};
    const vars: Record<string, string> = { ...packEnv };
    for (const d of this.def.deps) {
      const bucket = d.pathLast ? back : front;
      for (const dir of d.binDirs(root, this.platform)) {
        if (!entries.includes(dir) && !front.includes(dir) && !back.includes(dir) && isDirectory(dir)) bucket.push(dir);
      }
      Object.assign(vars, d.env?.(root, this.platform) ?? {});
    }
    Object.assign(env, vars);
    env[pathKey] = [...front, ...entries, ...back].join(sep);
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
      if (v !== undefined && v !== this.env[k]) out[k] = v;
    }
    // 命令实际在调用方的 shell 环境上跑，服务进程自己有没有这几项都要给
    Object.assign(out, packEnv, TOOL_ENV);
    for (const k of Object.keys(this.env)) {
      // Windows 的变量名不分大小写，只是换了写法的不算被去掉
      const kept = Object.keys(env).some((n) => (win ? n.toLowerCase() === k.toLowerCase() : n === k));
      if (!kept && this.env[k] !== undefined) out[k] = '';
    }
    return out;
  }

  /** 给命令行看的现状摘要 */
  doctor(): PackDoctor {
    const status = this.status();
    const state = this.readState();
    const slash = (p: string) => forwardSlashes(p, this.platform);
    return {
      pack: this.def.id,
      name: this.def.name,
      platform: this.platform,
      arch: this.arch,
      installed: status.installed,
      packsDir: slash(this.packsDirOf()),
      skills: this.def.skills.map((s) => {
        const info = this.skillInfo(s.id, state);
        return {
          id: s.id,
          name: s.name,
          path: slash(this.skillDir(s.id)),
          installed: info.sha !== null,
          version: shortSha(info.sha),
          updateAvailable: info.updateAvailable,
          depsReady: !this.missing(s),
        };
      }),
      tools: (this.def.tools ?? []).map((t) => ({
        id: t.id,
        name: t.name,
        enabled: state.tools[t.id] ?? t.defaultEnabled,
        installed: !this.missing(t),
        ...(t.levels ? { level: state.toolLevels[t.id] ?? t.levels.default } : {}),
      })),
      deps: this.def.deps.map((d) => {
        const st = this.detect(d);
        return { id: d.id, name: d.name, installed: st.installed, version: st.version, system: !!st.system, managed: d.managed(this.platform) };
      }),
      hints: this.def.deps.filter((d) => !d.managed(this.platform) && !this.detect(d).installed).map((d) => this.systemHint(d)),
    };
  }

  /** 中止进行中的任务 */
  dispose(): void {
    this.abort.abort();
  }
}
