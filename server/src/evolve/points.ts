// 上报点注册表：出厂层 server/src/evolve/growth/<对象目录>/points.json + 用户层 <dataHome>/evolve/growth/<对象目录>/points.json，
// 加内置点（exec_issue 与全部 sys.*，代码里定义）。声明只能引用 4 种内置校验器；纳入名单在 growth/config.json。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSourceRepo } from '../skillAssets.js';

export const VALIDATORS = ['path_exists', 'non_empty', 'enum', 'length'] as const;
export type ValidatorName = (typeof VALIDATORS)[number];

export interface PointField {
  name: string;
  required: boolean;
  validator: ValidatorName;
  /** enum：可选值数组；length：最大字符数（number） */
  arg?: string | number | string[];
  /** 仅内置点：该字段是对象 id，必须是已登记对象（枚举项运行时取自 ctx.targets） */
  targetRef?: boolean;
}

export interface PointDecl {
  id: string;
  /** 触发条件说明（给人和页脚渲染看） */
  trigger: string;
  fields: PointField[];
  /** 去重键取这些字段的值；`title` 表示用问题标题（sys.* 用） */
  dedupe: string[];
  footer: string;
  /** 声明所在的对象 id（内置点为空） */
  owner?: string;
  /** 代码内置（exec_issue / sys.*） */
  builtin?: boolean;
  /** 系统信号：只能服务端内部记录 */
  sys?: boolean;
}

export const LEGACY_POINT = 'legacy';
export const EXEC_ISSUE_POINT = 'exec_issue';
const TEXT_MAX = 2000;

/** 全部 sys.* 点：id → 触发说明；dedupe 一律是规范化标题 */
export const SYS_POINTS: Readonly<Record<string, string>> = {
  'sys.slow_call': '工具调用耗时超过 monitor.slowCallMs',
  'sys.stuck': '工具调用耗时超过 severeCallMs 或长时间无输出',
  'sys.timeout': '工具调用以超时错误结束',
  'sys.repeat_cmd': '同一命令短时间内重复执行',
  'sys.retry_loop': '同一目标反复失败重试',
  'sys.long_context': '委派子代理上下文占用超过阈值',
  'sys.long_job': '单次委派任务运行时间超过阈值',
  'sys.orphan': '委派结束后残留孤儿进程',
  'sys.redelegated': '同一任务被重复委派',
  'sys.out_of_scope': '只读子代理改了文件',
  'sys.job_error': '委派任务以错误结束',
  'sys.memory_backlog': '记忆收件箱未整理条数或时间超过阈值',
  'sys.invalid_override': '覆盖文件校验失败',
  'sys.empty_job': '委派 0 次工具调用即结束',
  'sys.tab_conflict': '浏览器标签页被别的会话占用',
  // CLI 执行事件（toolkit / offices / video / browser 的 CLI 发来事件，由服务端判定）
  'sys.rate_limited': 'CLI 命令遇到 429 限流',
  'sys.forbidden': 'CLI 命令遇到 403 拒绝访问',
  'sys.risk_control': 'CLI 命令触发站点风控或验证码',
  // hello CLI 的 check 命令程序判定（由服务端收到 hello-event 后内部记录，不接受 CLI / HTTP 直接上报）
  'sys.index_overflow': '项目知识索引字数超限',
  // 官方 skill-creator 上游更新契约校验未通过（保留旧版并上报问题）
  'sys.upstream_invalid': '上游 skill-creator 更新契约校验未通过',
};

/** kind（显示字段）→ sys 点 */
const SYS_KINDS = [
  'slow_call',
  'stuck',
  'timeout',
  'repeat_cmd',
  'retry_loop',
  'long_context',
  'long_job',
  'orphan',
  'redelegated',
  'out_of_scope',
  'job_error',
  'invalid_override',
] as const;

/** 旧 kind 与上报点的对应（迁移与内部调用补 point 用）；other / doc_mismatch 等没有固定点，返回 null */
export function pointOfKind(kind: string): string | null {
  if ((SYS_KINDS as readonly string[]).includes(kind)) return `sys.${kind}`;
  if (kind === 'kb_miss') return 'hello.miss';
  return null;
}

/** 由上报点派生的显示 kind（减少 web 改动） */
export function kindOfPoint(point: string): string {
  if (point.startsWith('sys.')) {
    const k = point.slice(4);
    if ((SYS_KINDS as readonly string[]).includes(k)) return k;
    return 'other';
  }
  if (point === 'hello.miss') return 'kb_miss';
  return 'other';
}

export const isSysPoint = (id: string): boolean => id.startsWith('sys.');

const EXEC_ISSUE: PointDecl = {
  id: EXEC_ISSUE_POINT,
  trigger: '执行中遇到规则冲突、文档与实际不符、工具或环境异常，且影响了做法或结果',
  fields: [
    { name: 'target', required: true, validator: 'enum', targetRef: true },
    { name: 'what', required: true, validator: 'length', arg: 300 },
    { name: 'evidence', required: true, validator: 'length', arg: TEXT_MAX },
  ],
  dedupe: ['what'],
  footer: '',
  builtin: true,
};

function builtinDecls(): PointDecl[] {
  const sys = Object.entries(SYS_POINTS).map(
    ([id, trigger]): PointDecl => ({ id, trigger, fields: [], dedupe: ['title'], footer: '', builtin: true, sys: true }),
  );
  return [EXEC_ISSUE, ...sys];
}

// ---- 对象 id ↔ 目录名 ----

const ILLEGAL_DIR_CHARS = /[<>"/\\|?*\u0000-\u001f]/;

/** 对象 id → 合法目录名（`:` → `__`）；id 里本身含 `__` 或非法字符时抛错，保证可逆 */
export function encodeObjectDir(id: string): string {
  if (!id || ILLEGAL_DIR_CHARS.test(id) || id.includes('__') || /[. ]$/.test(id)) throw new Error(`对象 id 无法编码成目录名: ${id}`);
  return id.replace(/:/g, '__');
}

/** 目录名 → 对象 id；不含 `__` 的目录名（非对象目录）返回 null */
export function decodeObjectDir(dir: string): string | null {
  if (!dir.includes('__') || ILLEGAL_DIR_CHARS.test(dir)) return null;
  const id = dir.replace(/__/g, ':');
  if (id.includes('::') || id.startsWith(':') || id.endsWith(':')) return null;
  return id;
}

// ---- 声明解析 ----

const POINT_ID_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const FIELD_NAME_RE = /^[a-z][a-z0-9_]*$/;
const RESERVED_FIELDS = new Set(['point', 'json', 'severe', 'layer', 'job']);

/** 解析一条声明；不合法返回错误文本 */
export function parsePointDecl(raw: unknown, owner: string): PointDecl | string {
  if (!raw || typeof raw !== 'object') return '声明必须是对象';
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id : '';
  if (!POINT_ID_RE.test(id)) return `上报点 id 不合法: ${String(r.id)}（形如 hello.miss）`;
  if (isSysPoint(id)) return `${id}: sys.* 是系统保留点`;
  if (typeof r.trigger !== 'string' || !r.trigger.trim()) return `${id}: trigger 必填`;
  if (!Array.isArray(r.fields)) return `${id}: fields 必须是数组`;
  const fields: PointField[] = [];
  for (const f of r.fields as unknown[]) {
    if (!f || typeof f !== 'object') return `${id}: 字段声明必须是对象`;
    const fr = f as Record<string, unknown>;
    const name = typeof fr.name === 'string' ? fr.name : '';
    if (!FIELD_NAME_RE.test(name) || RESERVED_FIELDS.has(name)) return `${id}: 字段名不合法: ${String(fr.name)}`;
    if (fields.some((x) => x.name === name)) return `${id}: 字段重复: ${name}`;
    const validator = fr.validator;
    if (typeof validator !== 'string' || !(VALIDATORS as readonly string[]).includes(validator)) {
      return `${id}.${name}: 未知校验器 ${String(validator)}（只能用 ${VALIDATORS.join(' / ')}）`;
    }
    const field: PointField = { name, required: fr.required === true, validator: validator as ValidatorName };
    if (validator === 'enum') {
      if (!Array.isArray(fr.arg) || !fr.arg.length || !fr.arg.every((x) => typeof x === 'string' && x)) return `${id}.${name}: enum 需要非空字符串数组 arg`;
      field.arg = fr.arg as string[];
    } else if (validator === 'length') {
      if (typeof fr.arg !== 'number' || !Number.isInteger(fr.arg) || fr.arg < 1 || fr.arg > TEXT_MAX * 5) return `${id}.${name}: length 需要正整数 arg（最大字符数）`;
      field.arg = fr.arg;
    }
    fields.push(field);
  }
  if (!Array.isArray(r.dedupe) || !r.dedupe.length || !r.dedupe.every((d) => typeof d === 'string')) return `${id}: dedupe 必须是非空字段名数组`;
  const dedupe = r.dedupe as string[];
  for (const d of dedupe) if (!fields.some((f) => f.name === d)) return `${id}: dedupe 引用了未声明的字段 ${d}`;
  return {
    id,
    trigger: r.trigger.trim(),
    fields,
    dedupe,
    footer: typeof r.footer === 'string' ? r.footer : '',
    owner,
  };
}

// ---- 目录定位 ----

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 出厂 growth 目录：源码仓库 → 源码布局 → 打包布局 skill-assets/growth；找不到返回 null */
export function factoryGrowthDir(): string | null {
  const repo = getSourceRepo();
  const candidates = [
    ...(repo ? [path.join(repo, 'server', 'src', 'evolve', 'growth')] : []),
    path.join(HERE, 'growth'),
    path.join(HERE, 'skill-assets', 'growth'),
    path.resolve(HERE, '..', 'src', 'evolve', 'growth'),
  ];
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isDirectory()) return c;
    } catch {
      /* 下一个 */
    }
  }
  return null;
}

export const userGrowthDir = (dataHome: string): string => path.join(dataHome, 'evolve', 'growth');

// ---- 纳入名单 ----

export interface GrowthConfig {
  version: number;
  included: string[];
}

function readConfigFile(file: string, log: (m: string) => void): GrowthConfig | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log(`读 ${file} 失败: ${e instanceof Error ? e.message : e}`);
    return null;
  }
  try {
    const d = JSON.parse(raw) as Partial<GrowthConfig>;
    if (!Array.isArray(d.included) || !d.included.every((x) => typeof x === 'string')) throw new Error('included 必须是字符串数组');
    return { version: typeof d.version === 'number' ? d.version : 1, included: [...new Set(d.included)] };
  } catch (e) {
    log(`${file} 不合法: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

/** 纳入成长的对象名单：用户层 config.json 整体覆盖出厂层；都没有时为空 */
export function readGrowthConfig(opts: { factoryDir?: string | null; userDir?: string | null; log?: (m: string) => void }): GrowthConfig {
  const log = opts.log ?? ((m) => console.warn('[evolve]', m));
  const user = opts.userDir ? readConfigFile(path.join(opts.userDir, 'config.json'), log) : null;
  if (user) return user;
  const factory = opts.factoryDir ? readConfigFile(path.join(opts.factoryDir, 'config.json'), log) : null;
  return factory ?? { version: 1, included: [] };
}

/** 写用户层纳入名单（整体覆盖出厂层）；原子写入 */
export function writeGrowthConfig(userDir: string, included: readonly string[]): GrowthConfig {
  const config: GrowthConfig = { version: 1, included: [...new Set(included)] };
  fs.mkdirSync(userDir, { recursive: true });
  const file = path.join(userDir, 'config.json');
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return config;
}

/** 某对象可渲染进页脚的上报点：该对象自己声明、非内置非 sys、footer 非空 */
export function footerPoints(points: readonly PointDecl[], owner: string): PointDecl[] {
  return points.filter((p) => p.owner === owner && !p.builtin && !p.sys && p.footer.trim());
}

// ---- 校验 ----

export interface ValidateCtx {
  /** 已登记对象 id 列表（exec_issue 的 target 可选项） */
  targets: () => string[];
  isTarget: (t: string) => boolean;
  /** path_exists 的相对路径基准（工作区根目录） */
  workspaceRoot?: string | null;
}

export type ValidateResult = { ok: true; point: PointDecl; fields: Record<string, string> } | { ok: false; error: string };

export class PointRegistry {
  private points = new Map<string, PointDecl>();

  constructor(
    private readonly opts: {
      factoryDir?: string | null;
      userDir?: string | null;
      log?: (m: string) => void;
    } = {},
  ) {
    this.reload();
  }

  private log(m: string): void {
    (this.opts.log ?? ((x) => console.warn('[evolve]', x)))(m);
  }

  /** 重新读取两层声明；单个点加载失败只记日志，不影响其他点 */
  reload(): void {
    const next = new Map<string, PointDecl>();
    for (const d of builtinDecls()) next.set(d.id, d);
    const sources = [this.opts.factoryDir, this.opts.userDir];
    for (const dir of sources) {
      if (!dir) continue;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const owner = decodeObjectDir(ent.name);
        if (!owner) continue;
        const file = path.join(dir, ent.name, 'points.json');
        let data: { points?: unknown };
        try {
          data = JSON.parse(fs.readFileSync(file, 'utf8')) as { points?: unknown };
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`读 ${file} 失败: ${e instanceof Error ? e.message : e}`);
          continue;
        }
        if (!data || !Array.isArray(data.points)) {
          this.log(`${file}: 缺少 points 数组`);
          continue;
        }
        for (const raw of data.points as unknown[]) {
          const d = parsePointDecl(raw, owner);
          if (typeof d === 'string') {
            this.log(`${file}: 跳过上报点 ${d}`);
            continue;
          }
          const exist = next.get(d.id);
          if (exist?.builtin) {
            this.log(`${file}: 跳过上报点 ${d.id}（与内置点重名）`);
            continue;
          }
          // 出厂层先加载、用户层后加载：同 id 用户层覆盖；同一层里不同对象重名则先到先得
          if (exist && exist.owner !== d.owner && dir === this.opts.factoryDir) {
            this.log(`${file}: 跳过上报点 ${d.id}（已被 ${exist.owner} 声明）`);
            continue;
          }
          next.set(d.id, d);
        }
      }
    }
    this.points = next;
  }

  get(id: string): PointDecl | undefined {
    return this.points.get(id);
  }

  list(): PointDecl[] {
    return [...this.points.values()];
  }

  /** 可由 CLI / HTTP 上报的点 id（非 sys.*） */
  reportable(): string[] {
    return this.list()
      .filter((p) => !p.sys)
      .map((p) => p.id)
      .sort();
  }

  /** 去重键：声明的 dedupe 字段值拼接（title 取问题标题）；未登记的点退回标题 */
  dedupeParts(point: string, fields: Record<string, string> | undefined, title: string): string[] {
    const d = this.points.get(point);
    if (!d || !fields) return [title];
    return d.dedupe.map((n) => (n === 'title' ? title : (fields[n] ?? '')));
  }

  /** 校验一次上报（CLI / HTTP 入口，sys.* 一律拒绝） */
  validate(pointId: unknown, rawFields: unknown, ctx: ValidateCtx): ValidateResult {
    const options = this.reportable().join(', ');
    if (typeof pointId !== 'string' || !pointId) return { ok: false, error: `缺少 point。可选: ${options}` };
    if (isSysPoint(pointId)) return { ok: false, error: `${pointId} 是系统信号，只能由服务端内部记录，不接受上报` };
    const point = this.points.get(pointId);
    if (!point) return { ok: false, error: `未知上报点: ${pointId}。可选: ${options}` };
    if (!rawFields || typeof rawFields !== 'object' || Array.isArray(rawFields)) return { ok: false, error: 'fields 必须是对象' };
    const given = rawFields as Record<string, unknown>;
    const known = new Set(point.fields.map((f) => f.name));
    for (const k of Object.keys(given)) {
      if (!known.has(k)) return { ok: false, error: `上报点 ${pointId} 没有字段 ${k}。可用字段: ${[...known].join(', ') || '（无）'}` };
    }
    const out: Record<string, string> = {};
    for (const f of point.fields) {
      const v = given[f.name];
      if (v !== undefined && typeof v !== 'string') return { ok: false, error: `${f.name} 必须是字符串` };
      const value = (v ?? '').replace(/\r\n/g, '\n').trim();
      if (!value) {
        if (f.required) return { ok: false, error: `${pointId} 缺少必填字段 ${f.name}` };
        continue;
      }
      const err = checkField(f, value, ctx);
      if (err) return { ok: false, error: `${pointId}.${f.name}: ${err}` };
      out[f.name] = value;
    }
    return { ok: true, point, fields: out };
  }
}

function checkField(f: PointField, value: string, ctx: ValidateCtx): string | null {
  switch (f.validator) {
    case 'non_empty':
      return value ? null : '不能为空';
    case 'length': {
      const max = typeof f.arg === 'number' ? f.arg : TEXT_MAX;
      return [...value].length <= max ? null : `超过 ${max} 字`;
    }
    case 'enum': {
      if (f.targetRef) {
        if (ctx.isTarget(value)) return null;
        const list = ctx.targets();
        return `${value} 不是已登记对象。可选: ${list.join(', ')}`;
      }
      const opts = Array.isArray(f.arg) ? f.arg : [];
      return opts.includes(value) ? null : `只能是 ${opts.join(' / ')}`;
    }
    case 'path_exists': {
      const root = ctx.workspaceRoot;
      for (const line of value.split('\n')) {
        const p = line.trim();
        if (!p) continue;
        const abs = path.isAbsolute(p) ? p : root ? path.resolve(root, p) : '';
        if (!abs) return `无法校验相对路径 ${p}（缺少工作区目录）`;
        if (!fs.existsSync(abs)) return `路径不存在: ${p}`;
      }
      return null;
    }
  }
}
