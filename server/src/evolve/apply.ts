// 优化改动的服务端校验、原子写入、变更历史记录、回退、出厂合并与源码回写。
// 校验全部通过才落盘：白名单、before 一致性、字数/规则预算、tools.json Schema 覆盖、config.json 上下限、脚本语法检查。
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  RATE_WINDOW_DAYS,
  VERDICT_MIN_ACTIVITY,
  type ChangeRate,
  type ChangeReplay,
  type ChangeVerdict,
  type EvolveApplyInput,
  type EvolveChange,
  type EvolveConfig,
  type EvolveFileInfo,
  type EvolveIssue,
  type EvolveListResult,
  type EvolveOverLimit,
  type EvolveSkillStructure,
  type EvolveSkillSpec,
  type EvolveTarget,
  type ReplayArm,
} from '@cosyee/shared';
import type { DelegateAgent } from '../delegate/agents.js';
import {
  AGENT_LIST_PLACEHOLDER,
  DELEGATE_AGENTS_TOOL,
  DELEGATE_RESULT_TOOL,
  DELEGATE_SEND_TOOL,
  DELEGATE_STOP_TOOL,
  REQUEST_COMPACTION_TOOL,
  delegateTool,
} from '../delegate/mcp.js';
import { applySchemaOverride, type ToolDef } from '../delegate/schemaOverride.js';
import { CONFIG_BOUNDS, FACTORY_CONFIG } from '../delegate/texts.js';
import { isSafeId } from '../paths.js';
import { budgetLimits, checkBudget, countChars, countRules } from './budget.js';
import type { IssueStore } from './issues.js';
import { markCurated } from './memoryScan.js';
import { factoryGrowthDir, parsePointDecl } from './points.js';
import { collectFiles } from '../skillAssets.js';
import { listWorkspaceSummaries, resolveEvolveFile, type ResolvedFile } from './roots.js';
import { parseSpec, readSpec } from './spec.js';
import { analyzeSkill, splitFrontmatter } from './structure.js';
import {
  EVOLVE_TARGET,
  OWN_TOOL_NAMES,
  SKILL_DIR_BY_NAME,
  SKILL_NAME_BY_DIR,
  evaluableTargetFiles,
  isBuiltinTarget,
  isEvaluableTarget,
  targetFiles,
  targetOfFile,
  userSkillDir,
  userSkillName,
} from './targets.js';
import {
  ASSET_DIRS,
  factoryText,
  markMerged,
  pendingUpstream,
  promoteToFactory,
  syncUserAssets,
  userAssetFiles,
  userAssetsRoot,
} from './userAssets.js';

export class EvolveValidationError extends Error {
  constructor(
    message: string,
    readonly details?: string[],
    readonly status: number = 400,
  ) {
    super(message);
    this.name = 'EvolveValidationError';
  }
}

export interface ApplyOptions {
  /** <dataHome>/evolve/changes */
  changesDir: string;
  now?: () => number;
  /** 判断待审批卡片是否已批准（覆盖默认钩子；测试用） */
  isApprovedProposal?: ApprovalHook;
}

/** 改自装 skill 原件的审批钩子：卡片 id 与目标对象（skill:user:<name>）；第 8 部分接上待审批卡片 */
export type ApprovalHook = (proposalId: string, target: string) => boolean;

let approvalHook: ApprovalHook = () => false;

/** 注入审批钩子（第 8 部分的待审批卡片实现）；传 null 恢复默认（一律未批准） */
export function setApprovalHook(fn: ApprovalHook | null): void {
  approvalHook = fn ?? (() => false);
}

/** 用户层成长目录：与 changes 同级的 <dataHome>/evolve/growth */
const growthDirOf = (changesDir: string): string => path.join(path.dirname(changesDir), 'growth');

const OWN_TOOL_SET: ReadonlySet<string> = new Set(OWN_TOOL_NAMES);
const JS_EXTS = new Set(['.js', '.mjs', '.cjs']);
const SCRIPT_CHECK_TIMEOUT_MS = 10_000;
const AGENT_LIST_SENTINEL = '__COSYEE_EVOLVE_AGENT_LIST_SENTINEL__';

const normalizeLf = (text: string): string => text.replace(/\r\n/g, '\n');
const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const modeOf = (resolved: ResolvedFile, file: string): number => {
  if (resolved.kind !== 'assets') return 0o644;
  const slash = file.indexOf('/');
  const rel = slash >= 0 ? file.slice(slash + 1) : file;
  return rel.startsWith('scripts/') ? 0o755 : 0o644;
};

function requireAssetsRoot(): string {
  const root = userAssetsRoot();
  if (!root) throw new EvolveValidationError('未设置用户资源目录');
  return root;
}

function dirOf(file: string): string {
  const slash = file.indexOf('/');
  return slash > 0 ? file.slice(0, slash) : '';
}

function readAbsFile(absPath: string): { exists: false } | { exists: true; text: string | null } {
  try {
    const buf = fs.readFileSync(absPath);
    const len = Math.min(buf.length, 8000);
    for (let i = 0; i < len; i++) {
      if (buf[i] === 0) return { exists: true, text: null };
    }
    return { exists: true, text: normalizeLf(buf.toString('utf8')) };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false };
    throw e;
  }
}

function writeAtomic(file: string, content: string, mode: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
    if (process.platform !== 'win32') fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** 删掉文件后逐级向上清理变空的父目录，止于 stopDir（不删 stopDir 本身及其上级，不删非空目录） */
function pruneEmptyParentDirs(fileAbs: string, stopDir: string): void {
  const stop = path.resolve(stopDir);
  let cur = path.dirname(path.resolve(fileAbs));
  while (true) {
    const rel = path.relative(stop, cur);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) break;
    try {
      fs.rmdirSync(cur);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

/** 还原 delegate 工具带 {{AGENT_LIST}} 占位符的出厂定义，与 mcp.ts 保持同步 */
function delegateBaseTool(): ToolDef {
  const expanded = delegateTool([{ name: 'research', description: AGENT_LIST_SENTINEL } as DelegateAgent]);
  const clone = structuredClone(expanded) as unknown as ToolDef;
  const agentProp = clone.inputSchema.properties?.agent;
  if (agentProp?.description) {
    agentProp.description = agentProp.description.replace(`- research: ${AGENT_LIST_SENTINEL}`, AGENT_LIST_PLACEHOLDER);
  }
  return clone;
}

function ownToolBaseDefs(): Record<string, { def: ToolDef; placeholders?: string[] }> {
  return {
    delegate: { def: delegateBaseTool(), placeholders: [AGENT_LIST_PLACEHOLDER] },
    delegate_send: { def: DELEGATE_SEND_TOOL as unknown as ToolDef },
    delegate_stop: { def: DELEGATE_STOP_TOOL as unknown as ToolDef },
    delegate_result: { def: DELEGATE_RESULT_TOOL as unknown as ToolDef },
    delegate_agents: { def: DELEGATE_AGENTS_TOOL as unknown as ToolDef },
    request_compaction: { def: REQUEST_COMPACTION_TOOL as unknown as ToolDef },
  };
}

function validateToolsJson(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return [`delegate/tools.json: JSON 解析失败: ${e instanceof Error ? e.message : String(e)}`];
  }
  if (!isPlainObject(parsed)) return ['delegate/tools.json: 顶层必须是对象'];

  const bases = ownToolBaseDefs();
  const errors: string[] = [];
  for (const [name, entry] of Object.entries(parsed)) {
    if (!OWN_TOOL_SET.has(name)) {
      errors.push(`delegate/tools.json: 未知或不允许覆盖的工具: ${name}`);
      continue;
    }
    const base = bases[name]!;
    const res = applySchemaOverride(base.def, entry, base.placeholders ? { placeholders: base.placeholders } : {});
    if (!res.ok) {
      for (const err of res.errors) errors.push(`delegate/tools.json (${name}): ${err}`);
    }
  }
  return errors;
}

function validateConfigJson(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return [`delegate/config.json: JSON 解析失败: ${e instanceof Error ? e.message : String(e)}`];
  }
  if (!isPlainObject(parsed)) return ['delegate/config.json: 顶层必须是对象'];

  const errors: string[] = [];
  const effective = structuredClone(FACTORY_CONFIG) as unknown as Record<string, Record<string, number>>;
  for (const [section, entries] of Object.entries(parsed)) {
    if (!Object.hasOwn(CONFIG_BOUNDS, section) || !isPlainObject(entries)) {
      errors.push(`delegate/config.json: 未知或格式错误的分组: ${section}`);
      continue;
    }
    const bounds = CONFIG_BOUNDS[section as keyof EvolveConfig] as Record<string, readonly [number, number]>;
    for (const [key, v] of Object.entries(entries)) {
      if (!Object.hasOwn(bounds, key)) {
        errors.push(`delegate/config.json: 未知配置项: ${section}.${key}`);
        continue;
      }
      const [min, max] = bounds[key]!;
      if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
        errors.push(`delegate/config.json: ${section}.${key} 应为 ${min}..${max} 的整数`);
      } else {
        effective[section]![key] = v;
      }
    }
  }
  const mon = effective.monitor as EvolveConfig['monitor'];
  if (mon.severeCallMs < mon.slowCallMs) {
    errors.push('delegate/config.json: monitor.severeCallMs 不能小于 monitor.slowCallMs');
  }
  return errors;
}

function isScriptFile(file: string): boolean {
  const slash = file.indexOf('/');
  const rel = slash >= 0 ? file.slice(slash + 1) : '';
  return rel.startsWith('scripts/') || rel.includes('/scripts/');
}

function validateScriptSyntax(file: string, content: string): string[] {
  if (!isScriptFile(file)) return [];
  const ext = path.extname(file).toLowerCase();
  if (!JS_EXTS.has(ext) && ext !== '.py') return [];

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evolve-check-'));
  const tmpFile = path.join(tmpDir, `check${ext}`);
  try {
    fs.writeFileSync(tmpFile, content, 'utf8');
    if (JS_EXTS.has(ext)) {
      const r = spawnSync(process.execPath, ['--check', tmpFile], {
        encoding: 'utf8',
        timeout: SCRIPT_CHECK_TIMEOUT_MS,
        windowsHide: true,
      });
      if (r.error) return [`${file}: JS 语法校验执行失败: ${r.error.message}`];
      if (r.status !== 0) {
        const msg = (r.stderr || r.stdout || `exit ${r.status}`).trim().slice(0, 300);
        return [`${file}: JS 语法校验失败: ${msg}`];
      }
      return [];
    }

    // Python 脚本：先试 python，再回退 python3
    let r = spawnSync('python', ['-I', '-m', 'py_compile', tmpFile], {
      encoding: 'utf8',
      timeout: SCRIPT_CHECK_TIMEOUT_MS,
      windowsHide: true,
    });
    if (r.error && (r.error as NodeJS.ErrnoException).code === 'ENOENT') {
      r = spawnSync('python3', ['-I', '-m', 'py_compile', tmpFile], {
        encoding: 'utf8',
        timeout: SCRIPT_CHECK_TIMEOUT_MS,
        windowsHide: true,
      });
    }
    if (r.error) return [`${file}: Python 语法校验执行失败: ${r.error.message}`];
    if (r.status !== 0) {
      const msg = (r.stderr || r.stdout || `exit ${r.status}`).trim().slice(0, 300);
      return [`${file}: Python 语法校验失败: ${msg}`];
    }
    return [];
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** @growth/<对象 id>/points.json | spec.json 的结构校验：points 只允许 4 种校验器（复用 points.ts），spec 字段类型见 spec.ts */
function validateGrowthJson(file: string, content: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (e) {
    return [`${file}: JSON 解析失败: ${e instanceof Error ? e.message : String(e)}`];
  }
  if (file.endsWith('/spec.json')) {
    const r = parseSpec(parsed);
    return typeof r === 'string' ? [`${file}: ${r}`] : [];
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.points)) return [`${file}: 顶层必须是 { "points": [...] }`];
  const owner = file.slice('@growth/'.length, file.lastIndexOf('/'));
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const raw of parsed.points as unknown[]) {
    const d = parsePointDecl(raw, owner);
    if (typeof d === 'string') {
      errors.push(`${file}: ${d}`);
      continue;
    }
    if (seen.has(d.id)) errors.push(`${file}: 上报点重复: ${d.id}`);
    seen.add(d.id);
  }
  return errors;
}

function validateContent(
  file: string,
  content: string,
  resolved: ResolvedFile,
  opts: { checkTextBudget: boolean; before?: string; isCreate?: boolean },
): string[] {
  if (content.includes('\0')) return [`${file}: 内容含有空字符`];

  if (resolved.kind === 'assets') {
    if (file === 'delegate/tools.json') return validateToolsJson(content);
    if (file === 'delegate/config.json') return validateConfigJson(content);
    if (file.endsWith('.json')) {
      try {
        JSON.parse(content);
        return [];
      } catch (e) {
        return [`${file}: JSON 解析失败: ${e instanceof Error ? e.message : String(e)}`];
      }
    }
    const errors: string[] = [];
    // skill 的结构警示与增长拒绝线在整批内容准备好后检查；其他对象（delegate 提示词等）仍是硬上限
    const softSkill = resolved.budget.factory && Object.hasOwn(SKILL_NAME_BY_DIR, dirOf(file));
    if (opts.checkTextBudget && !softSkill) {
      if (resolved.budget.factory) {
        const factory = factoryText(file) ?? opts.before ?? content;
        const budget = checkBudget({ factory, before: opts.before, after: content });
        if (!budget.ok) {
          for (const err of budget.errors) errors.push(`${file}: ${err}`);
        }
      } else if (resolved.budget.maxChars !== undefined) {
        const chars = countChars(content);
        if (chars > resolved.budget.maxChars) {
          errors.push(`${file}: 字数超出上限：${chars} > ${resolved.budget.maxChars}`);
        }
      }
    }
    errors.push(...validateScriptSyntax(file, content));
    return errors;
  }

  if (resolved.kind === 'growth') return validateGrowthJson(file, content);

  const errors: string[] = [];
  if (opts.checkTextBudget) {
    if (resolved.kind === 'memory') {
      if (!opts.isCreate && opts.before !== undefined) {
        const afterChars = countChars(content);
        const beforeChars = countChars(opts.before);
        if (afterChars > beforeChars) {
          errors.push(`${file}: memory 只减不增，字数不能增加（${afterChars} > ${beforeChars}）`);
        }
      }
    } else if (resolved.budget.maxChars !== undefined) {
      const chars = countChars(content);
      if (chars > resolved.budget.maxChars) {
        errors.push(`${file}: 字数超出上限：${chars} > ${resolved.budget.maxChars}`);
      }
    }
  }
  return errors;
}

/** 读取单个白名单文件的展示与预算信息 */
export function readFileInfo(
  file: string,
  targetOverride?: EvolveTarget,
  upstreamMap?: ReadonlyMap<string, { base: string; next: string }>,
  readOpts: { includeEvolve?: boolean; growthDir?: string | null } = {},
): EvolveFileInfo | null {
  const resolved = resolveEvolveFile(file, readOpts);
  if (!resolved) return null;
  const target = targetOverride ?? resolved.target;
  const rd = readAbsFile(resolved.abs);
  if (!rd.exists || rd.text === null) return null;
  const content = rd.text;
  const rel = resolved.kind === 'userskill' ? file.split('/').slice(2).join('/') : file.split('/').slice(1).join('/');
  const measured = target.startsWith('skill:') && (rel === 'SKILL.md' || rel.startsWith('references/'))
    ? skillStructureOf(target, { [rel]: content }, readOpts.growthDir ?? null) : null;
  const metric = rel === 'SKILL.md' ? measured?.skillMd : measured?.references[0];

  if (resolved.kind === 'assets' && resolved.budget.factory) {
    const factory = factoryText(file) ?? content;
    const limits = budgetLimits(factory);
    const upstream = upstreamMap
      ? upstreamMap.get(file)
      : pendingUpstream().find((u) => u.file === file);
    return {
      target,
      file,
      path: resolved.abs,
      content,
      chars: metric?.actual ?? countChars(content),
      factoryChars: countChars(measured && rel === 'SKILL.md' ? splitFrontmatter(factory).body : factory),
      charLimit: metric?.limit ?? limits.chars,
      rules: countRules(content),
      factoryRules: countRules(factory),
      ruleLimit: limits.rules,
      ...(upstream ? { upstream: { base: upstream.base, next: upstream.next } } : {}),
    };
  }

  const chars = metric?.actual ?? countChars(content);
  const charLimit = metric?.limit ?? resolved.budget.maxChars ?? (resolved.kind === 'memory' ? chars : 0);
  return {
    target,
    file,
    path: resolved.abs,
    content,
    chars,
    factoryChars: 0,
    charLimit,
    rules: countRules(content),
    factoryRules: 0,
    ruleLimit: 0,
  };
}

/** 用户副本里某个内置 skill 的 markdown 文件（SKILL.md 与 references/ 下的文本，相对 skill 根目录 → 内容） */
function skillMdFiles(dir: string): Record<string, string> {
  const root = userAssetsRoot();
  const out: Record<string, string> = {};
  if (!root) return out;
  for (const f of userAssetFiles(dir)) {
    const rel = f.slice(dir.length + 1);
    if (rel !== 'SKILL.md' && !rel.startsWith('references/')) continue;
    try {
      const rd = readAbsFile(path.join(root, ...f.split('/')));
      if (rd.exists && rd.text !== null) out[rel] = rd.text;
    } catch {
      /* 读不到就不计 */
    }
  }
  return out;
}

/** skill 对象当前的文本文件（相对 skill 根目录 → 内容）：内置 / evolve 取用户副本里的 SKILL.md 与 references/*.md，自装 skill 取原件目录下的正文与引用 */
export function skillFilesOf(target: string): Record<string, string> {
  const name = userSkillName(target);
  if (name !== null) {
    const dir = userSkillDir(name);
    const out: Record<string, string> = {};
    if (!dir) return out;
    for (const rel of collectFiles(dir)) {
      if (rel !== 'SKILL.md' && !rel.startsWith('references/')) continue;
      try {
        const rd = readAbsFile(path.join(dir, ...rel.split('/')));
        if (rd.exists && rd.text !== null) out[rel] = rd.text;
      } catch {
        /* 读不到就不计 */
      }
    }
    return out;
  }
  const dir = target === EVOLVE_TARGET ? 'evolve' : SKILL_DIR_BY_NAME[target.slice('skill:cosyee:'.length)];
  return dir ? skillMdFiles(dir) : {};
}

/** 根据 spec 的类型与覆盖值度量当前 skill */
export function skillStructureOf(target: string, files: Record<string, string>, growthDir: string | null,
  spec: EvolveSkillSpec | null = readSpec(target, { factoryDir: factoryGrowthDir(), userDir: growthDir }),
): EvolveSkillStructure {
  const name = target.startsWith('skill:cosyee:') ? target.slice('skill:cosyee:'.length) : null;
  const dir = target === EVOLVE_TARGET ? 'evolve' : name ? SKILL_DIR_BY_NAME[name] : undefined;
  const factorySkillMd = dir ? (factoryText(`${dir}/SKILL.md`) ?? undefined) : undefined;
  return analyzeSkill({ target, files, spec, ...(factorySkillMd !== undefined ? { factorySkillMd } : {}) });
}

/** 把本次改动套到当前文件上，写盘前检查硬拒绝线并汇总警示项；多个 skill 时 item 带对象前缀 */
function skillOverLimits(
  prepared: { file: string; resolved: ResolvedFile; after: string; delete?: boolean }[],
  growthDir: string,
): EvolveOverLimit[] {
  const byTarget = new Map<string, typeof prepared>();
  for (const item of prepared) {
    const t = item.resolved.target;
    const isSkillFile =
      (item.resolved.kind === 'assets' && item.resolved.budget.factory && Object.hasOwn(SKILL_NAME_BY_DIR, dirOf(item.file))) ||
      item.resolved.kind === 'userskill';
    if (!isSkillFile) continue;
    byTarget.set(t, [...(byTarget.get(t) ?? []), item]);
  }
  const out: EvolveOverLimit[] = [];
  for (const [target, items] of byTarget) {
    const files = skillFilesOf(target);
    const previous = skillStructureOf(target, files, growthDir);
    const prefix = target.startsWith('skill:user:') ? '' : `${SKILL_DIR_BY_NAME[target.slice('skill:cosyee:'.length)]}/`;
    for (const item of items) {
      const rel = item.file.startsWith('@userskill/') ? item.file.slice('@userskill/'.length + (userSkillName(target) ?? '').length + 1) : item.file.slice(prefix.length);
      if (item.delete) delete files[rel];
      else files[rel] = item.after;
    }
    const proposed = prepared.find(item => item.file === `@growth/${target}/spec.json`);
    const spec = proposed ? parseSpec(JSON.parse(proposed.after)) : undefined;
    if (typeof spec === 'string') throw new EvolveValidationError(spec);
    const st = skillStructureOf(target, files, growthDir, spec);
    for (const key of ['description', 'skillMd'] as const) {
      const { actual, rejectLimit } = st[key];
      if (rejectLimit !== undefined && actual > rejectLimit && actual > previous[key].actual) {
        throw new EvolveValidationError(`${target} ${key === 'skillMd' ? 'SKILL.md 正文' : key} ${actual} 字，超过拒绝线 ${rejectLimit} 字`);
      }
    }
    out.push(...st.overLimits.map((o) => ({ ...o, item: byTarget.size > 1 ? `${target} ${o.item}` : o.item })));
  }
  return out;
}

/** cosyee-evolve list：列出未处理问题 + 对应文件的当前内容、字数/规则预算和出厂更新底稿 */
export function listForCli(issues: IssueStore, target?: string, point?: string, opts: { growthDir?: string | null } = {}): EvolveListResult {
  // 评估对象比 apply 白名单多：evolve 自身与自装 skill 只能 list
  if (target !== undefined && !isEvaluableTarget(target)) {
    throw new EvolveValidationError(`不是可优化的内置对象: ${target}`);
  }
  // 指定上报点时列出该点的全部记录（含 legacy 这类已归档的素材）；否则只列未处理的
  const openIssues = (point ? issues.list().filter((i) => i.point === point) : issues.list('open')).filter((i) => !target || i.target === target);

  // 同步相关目录，保证用户副本与 upstreamPending 最新
  if (target) {
    const dirs = new Set(evaluableTargetFiles(target).filter((f) => !f.startsWith('@')).map(dirOf).filter(Boolean));
    for (const d of dirs) syncUserAssets(d);
    // skill 首次同步后 targetFiles 才会返回文件
    if (target.startsWith('skill:cosyee:')) {
      for (const f of evaluableTargetFiles(target)) {
        const d = dirOf(f);
        if (d) syncUserAssets(d);
      }
    }
  } else {
    for (const d of ASSET_DIRS) {
      if (d !== 'evolve') syncUserAssets(d);
    }
  }

  const upstreamMap = new Map(pendingUpstream().map((u) => [u.file, { base: u.base, next: u.next }]));
  const wanted = new Map<string, EvolveTarget>();

  if (target) {
    for (const f of evaluableTargetFiles(target)) wanted.set(f, target as EvolveTarget);
  } else {
    for (const issue of openIssues) {
      for (const f of targetFiles(issue.target)) {
        if (!wanted.has(f)) wanted.set(f, issue.target);
      }
    }
    for (const file of upstreamMap.keys()) {
      const t = targetOfFile(file);
      if (t && !wanted.has(file)) wanted.set(file, t);
    }
  }

  const files: EvolveFileInfo[] = [];
  for (const [file, t] of wanted) {
    const info = readFileInfo(file, t, upstreamMap, { includeEvolve: true, growthDir: opts.growthDir });
    if (info) files.push(info);
  }
  // skill 对象：各项实际值与上限（description / SKILL.md / 每节 / references / 硬性规则），正文与 description 另有拒绝线
  const skillStructures =
    target && (target.startsWith('skill:cosyee:') || target.startsWith('skill:user:'))
      ? [skillStructureOf(target, skillFilesOf(target), opts.growthDir ?? null)]
      : [];
  const extra = { ...(skillStructures.length ? { skillStructures } : {}) };
  return target ? { issues: openIssues, files, ...extra } : { issues: openIssues, files, workspaces: listWorkspaceSummaries(), ...extra };
}

/** 校验全部通过后原子写入用户副本、落盘变更记录并把关联问题标为已解决 */
export function applyChanges(input: EvolveApplyInput, issues: IssueStore, opts: ApplyOptions): EvolveChange {
  if (!input || !Array.isArray(input.files) || input.files.length === 0) {
    throw new EvolveValidationError('files 不能为空');
  }
  if (!Array.isArray(input.reasons) || !input.reasons.every((r) => typeof r === 'string')) {
    throw new EvolveValidationError('reasons 必须是字符串数组');
  }
  if (!Array.isArray(input.issueIds) || !input.issueIds.every((id) => typeof id === 'string')) {
    throw new EvolveValidationError('issueIds 必须是字符串数组');
  }

  if (input.proposalId !== undefined && typeof input.proposalId !== 'string') {
    throw new EvolveValidationError('proposalId 必须是字符串');
  }
  const growthDir = growthDirOf(opts.changesDir);
  const approved = opts.isApprovedProposal ?? approvalHook;
  const seen = new Set<string>();
  const errors: string[] = [];
  const prepared: {
    file: string;
    resolved: ResolvedFile;
    before: string;
    after: string;
    delete?: boolean;
    created?: boolean;
  }[] = [];

  for (const entry of input.files) {
    if (
      !entry ||
      typeof entry.file !== 'string' ||
      typeof entry.before !== 'string' ||
      typeof entry.after !== 'string' ||
      (entry.delete !== undefined && typeof entry.delete !== 'boolean')
    ) {
      errors.push('files 条目格式不合法，需包含 file / before / after 字符串');
      continue;
    }
    const file = entry.file;
    if (seen.has(file)) {
      errors.push(`重复的文件条目: ${file}`);
      continue;
    }
    seen.add(file);

    const resolved = resolveEvolveFile(file, { growthDir });
    if (!resolved) {
      errors.push(`文件不在可优化白名单内: ${file}`);
      continue;
    }
    // 自装 skill 原件：必须带已批准的待审批卡片 id（第 8 部分接上审批钩子，默认一律未批准）
    if ((resolved.kind === 'userskill' || (resolved.kind === 'growth' && file.endsWith('/spec.json'))) && !(input.proposalId && approved(input.proposalId, resolved.target))) {
      errors.push(`${file}: ${resolved.kind === 'userskill' ? '改自装 skill 原件' : '写入 spec.json'}需要已批准的待审批卡片 id`);
      continue;
    }

    if (resolved.kind === 'assets') {
      const dir = dirOf(file);
      if (dir) syncUserAssets(dir);
    }
    const rd = readAbsFile(resolved.abs);
    const normBefore = normalizeLf(entry.before);
    const normAfter = normalizeLf(entry.after);

    if (entry.delete) {
      if (!resolved.allowDelete) {
        errors.push(`${file}: 该路径不允许删除文件`);
        continue;
      }
      if (normAfter !== '') {
        errors.push(`${file}: 删除文件时 after 必须为空`);
        continue;
      }
      if (!rd.exists || rd.text === null) {
        errors.push(`目标目录中不存在该文本文件: ${file}`);
        continue;
      }
      if (rd.text !== normBefore) {
        errors.push(`${file}: before 与当前用户副本内容不一致`);
        continue;
      }
      prepared.push({ file, resolved, before: normBefore, after: '', delete: true });
      continue;
    }

    if (!rd.exists) {
      if (normBefore !== '') {
        errors.push(`用户目录中不存在该文本文件: ${file}`);
        continue;
      }
      if (!resolved.allowCreate) {
        errors.push(`${file}: 该路径不允许新建文件`);
        continue;
      }
      const contentErrors = validateContent(file, normAfter, resolved, {
        checkTextBudget: true,
        before: '',
        isCreate: true,
      });
      if (contentErrors.length) {
        errors.push(...contentErrors);
        continue;
      }
      prepared.push({ file, resolved, before: '', after: normAfter, created: true });
      continue;
    }

    if (rd.text === null) {
      errors.push(`用户目录中不存在该文本文件: ${file}`);
      continue;
    }
    if (rd.text !== normBefore) {
      errors.push(`${file}: before 与当前用户副本内容不一致`);
      continue;
    }

    const contentErrors = validateContent(file, normAfter, resolved, {
      checkTextBudget: true,
      before: rd.text,
      isCreate: false,
    });
    if (contentErrors.length) {
      errors.push(...contentErrors);
      continue;
    }

    prepared.push({ file, resolved, before: normBefore, after: normAfter });
  }

  if (errors.length) {
    throw new EvolveValidationError(errors[0]!, errors);
  }

  const overLimits = skillOverLimits(prepared, growthDir);
  const touchedMemoryWs = new Set<string>();
  for (const item of prepared) {
    if (item.delete) {
      fs.rmSync(item.resolved.abs, { force: true });
      pruneEmptyParentDirs(item.resolved.abs, item.resolved.rootDir);
    } else {
      writeAtomic(item.resolved.abs, item.after, modeOf(item.resolved, item.file));
    }
    if (item.resolved.kind === 'memory' && item.resolved.wsKey) {
      touchedMemoryWs.add(item.resolved.wsKey);
    }
  }

  const now = opts.now ?? Date.now;
  const at = now();
  const change: EvolveChange = {
    id: `chg_${randomBytes(8).toString('hex')}`,
    at,
    files: prepared.map((item) => ({
      file: item.file,
      before: item.before,
      after: item.after,
      ...(item.delete ? { delete: true } : {}),
      ...(item.created ? { created: true } : {}),
    })),
    reasons: [...input.reasons],
    issueIds: [...input.issueIds],
    ...(overLimits.length ? { overLimits } : {}),
    ...(input.proposalId ? { proposalId: input.proposalId } : {}),
    verdict: 'pending',
  };

  writeAtomic(path.join(opts.changesDir, `${change.id}.json`), JSON.stringify(change, null, 2) + '\n', 0o644);
  if (touchedMemoryWs.size) {
    const stateFile = path.join(path.dirname(opts.changesDir), 'memory-state.json');
    for (const wsKey of touchedMemoryWs) {
      markCurated(stateFile, wsKey, at);
      // 收件箱整理完成即满足条件，不走验证期
      issues.resolveCondition(`memory:${wsKey}`);
    }
  }
  if (change.issueIds.length) issues.resolveMany(change.issueIds, change.id);
  return change;
}

/** 回退一次变更：要求所有文件当前状态与变更后一致才执行反向操作（新建→删除、删除→重建、其它写回 before），标 revertedAt，关联问题改回 open */
export function revertChange(changeId: string, issues: IssueStore, opts: ApplyOptions): EvolveChange {
  if (!changeId || !isSafeId(changeId)) {
    throw new EvolveValidationError(`不合法的变更 id: ${String(changeId)}`);
  }
  const recordFile = path.join(opts.changesDir, `${changeId}.json`);
  let change: EvolveChange;
  try {
    change = JSON.parse(fs.readFileSync(recordFile, 'utf8')) as EvolveChange;
  } catch {
    throw new EvolveValidationError(`找不到变更记录: ${changeId}`);
  }
  if (change.revertedAt) {
    throw new EvolveValidationError(`该变更已回退过: ${changeId}`);
  }

  const mismatches: string[] = [];
  const resolvedList: { entry: EvolveChange['files'][number]; resolved: ResolvedFile }[] = [];
  for (const f of change.files) {
    const resolved = resolveEvolveFile(f.file, { growthDir: growthDirOf(opts.changesDir) });
    if (!resolved) {
      mismatches.push(`文件不在白名单内: ${f.file}`);
      continue;
    }
    const rd = readAbsFile(resolved.abs);
    if (f.delete) {
      if (rd.exists) {
        mismatches.push(`${f.file}: 文件已重新存在，无法回退删除`);
        continue;
      }
    } else if (!rd.exists || rd.text === null || rd.text !== normalizeLf(f.after)) {
      mismatches.push(`${f.file}: 当前内容与变更后的内容不一致，无法回退`);
      continue;
    }
    resolvedList.push({ entry: f, resolved });
  }
  if (mismatches.length) {
    throw new EvolveValidationError(mismatches[0]!, mismatches);
  }

  for (const { entry, resolved } of resolvedList) {
    if (entry.created) {
      fs.rmSync(resolved.abs, { force: true });
      pruneEmptyParentDirs(resolved.abs, resolved.rootDir);
    } else {
      writeAtomic(resolved.abs, normalizeLf(entry.before), modeOf(resolved, entry.file));
    }
  }

  const now = opts.now ?? Date.now;
  const updated: EvolveChange = { ...change, revertedAt: now() };
  writeAtomic(recordFile, JSON.stringify(updated, null, 2) + '\n', 0o644);
  for (const id of change.issueIds) {
    issues.setStatus(id, 'open');
  }
  return updated;
}

/** 列出全部历史变更（按时间倒序） */
export function listChanges(changesDir: string): EvolveChange[] {
  let names: string[];
  try {
    names = fs.readdirSync(changesDir);
  } catch {
    return [];
  }
  const out: EvolveChange[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(changesDir, name), 'utf8')) as Partial<EvolveChange>;
      if (parsed && typeof parsed.id === 'string' && typeof parsed.at === 'number' && Array.isArray(parsed.files)) {
        const c = parsed as EvolveChange;
        out.push(c.verdict || c.revertedAt ? c : { ...c, verdict: 'pending' });
      }
    } catch {
      /* 跳过损坏的记录文件 */
    }
  }
  return out.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
}

const DAY_MS = 24 * 60 * 60_000;

function readChange(file: string): EvolveChange | null {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8')) as EvolveChange;
    return c && typeof c.id === 'string' && typeof c.at === 'number' ? c : null;
  } catch {
    return null;
  }
}

/** 验证期内复发：记进变更记录并把结论定为 regressed；变更不存在时忽略 */
export function recordRegression(changesDir: string, changeId: string, issueId: string, at: number): void {
  if (!isSafeId(changeId)) return;
  const file = path.join(changesDir, `${changeId}.json`);
  const change = readChange(file);
  if (!change || change.revertedAt) return;
  const updated: EvolveChange = {
    ...change,
    regressions: [...(change.regressions ?? []), { issueId, at }],
    verdict: 'regressed',
  };
  writeAtomic(file, JSON.stringify(updated, null, 2) + '\n', 0o644);
}

/** 校验回放评测结果（不含 at）；不合法返回错误说明 */
export function normalizeReplay(raw: unknown): Omit<ChangeReplay, 'at'> | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return '回放结果必须是对象';
  const r = raw as Record<string, unknown>;
  const q = r.questions;
  if (typeof q !== 'number' || !Number.isInteger(q) || q <= 0) return 'questions 必须是正整数';
  const arm = (name: 'withHello' | 'withoutHello'): ReplayArm | string => {
    const a = r[name];
    if (!a || typeof a !== 'object') return `缺少 ${name}`;
    const o = a as Record<string, unknown>;
    const num = (k: string) => (typeof o[k] === 'number' && Number.isFinite(o[k]) && (o[k] as number) >= 0 ? (o[k] as number) : null);
    const recall = num('recall');
    const avgToolCalls = num('avgToolCalls');
    const avgTokens = num('avgTokens');
    if (recall === null || recall > 1) return `${name}.recall 必须在 0 到 1 之间`;
    if (avgToolCalls === null) return `${name}.avgToolCalls 必须是非负数`;
    if (avgTokens === null) return `${name}.avgTokens 必须是非负数`;
    return { recall, avgToolCalls, avgTokens };
  };
  const withHello = arm('withHello');
  if (typeof withHello === 'string') return withHello;
  const withoutHello = arm('withoutHello');
  if (typeof withoutHello === 'string') return withoutHello;
  if (r.note !== undefined && typeof r.note !== 'string') return 'note 必须是字符串';
  const note = typeof r.note === 'string' ? r.note.trim().slice(0, 500) : '';
  return { questions: q, withHello, withoutHello, ...(note ? { note } : {}) };
}

/**
 * 把回放评测结论写进变更（覆盖上一次）。ref 是变更 id，或 `hello:<wsKey>` = 该项目知识最近一次未回退的变更。
 * 找不到变更或结果不合法时抛 EvolveValidationError。
 */
export function recordReplay(changesDir: string, ref: string, raw: unknown, at: number): EvolveChange {
  const replay = normalizeReplay(raw);
  if (typeof replay === 'string') throw new EvolveValidationError(replay);
  let change: EvolveChange | null = null;
  if (ref.startsWith('hello:')) {
    const prefix = `@hello/${ref.slice('hello:'.length)}/`;
    change = listChanges(changesDir).find((c) => !c.revertedAt && c.files.some((f) => f.file.startsWith(prefix))) ?? null;
    if (!change) throw new EvolveValidationError(`${ref} 还没有未回退的变更，回放结果无处记录`);
  } else {
    if (!isSafeId(ref)) throw new EvolveValidationError(`不合法的变更 id: ${ref}`);
    change = readChange(path.join(changesDir, `${ref}.json`));
    if (!change) throw new EvolveValidationError(`找不到变更记录: ${ref}`);
  }
  const updated: EvolveChange = { ...change, replay: { at, ...replay } };
  writeAtomic(path.join(changesDir, `${change.id}.json`), JSON.stringify(updated, null, 2) + '\n', 0o644);
  return updated;
}

/** 对象在 [from, to) 内的活动量；null = 该类对象不计活动量 */
export type ActivityFn = (target: EvolveTarget, from: number, to: number) => number | null;

/** 关联对象在窗口内的活动量合计；所有对象都不计活动量时为 null */
function sumActivity(targets: readonly EvolveTarget[], activity: ActivityFn, from: number, to: number): number | null {
  let total: number | null = null;
  for (const t of targets) {
    const n = activity(t, from, to);
    if (n !== null) total = (total ?? 0) + n;
  }
  return total;
}

/** 按「对象 + 上报点」统计 [from, to) 内的命中次数；legacy 记录（迁移留下的旧通用上报）不计 */
function countHits(pairs: ReadonlySet<string>, all: readonly EvolveIssue[], from: number, to: number): number {
  let n = 0;
  for (const i of all) {
    if (i.point === 'legacy' || !pairs.has(`${i.target}|${i.point}`)) continue;
    for (const t of i.hits ?? []) if (t >= from && t < to) n++;
  }
  return n;
}

/**
 * 变更的效果结论与改动前后出现率（纯函数）。
 * - regressed：验证期内有复发
 * - pending：验证期未满
 * - effective：期满无复发，且关联对象验证期内活动量 ≥ VERDICT_MIN_ACTIVITY（对象都不计活动量时只看复发）
 * - insufficient：期满无复发但活动量不足
 */
export function computeVerdict(
  change: EvolveChange,
  issuesOf: (id: string) => EvolveIssue | undefined,
  activity: ActivityFn,
  now: number,
  verifyDays: number,
  /** 全部问题（按关联问题的 (对象, 上报点) 统计命中用）；缺省只统计关联问题自己 */
  allIssues?: () => readonly EvolveIssue[],
): { verdict: ChangeVerdict; rates: { before: ChangeRate; after: ChangeRate } } {
  const list = change.issueIds.map(issuesOf).filter((i): i is EvolveIssue => !!i);
  const targets = [...new Set(list.map((i) => i.target))];
  const pairs = new Set(list.filter((i) => i.point !== 'legacy').map((i) => `${i.target}|${i.point}`));
  const pool = allIssues ? allIssues() : list;
  const win = RATE_WINDOW_DAYS * DAY_MS;
  const rates = {
    before: { hits: countHits(pairs, pool, change.at - win, change.at), activity: sumActivity(targets, activity, change.at - win, change.at) },
    after: { hits: countHits(pairs, pool, change.at, change.at + win), activity: sumActivity(targets, activity, change.at, Math.min(now, change.at + win)) },
  };
  const verifyEnd = change.at + verifyDays * DAY_MS;
  let verdict: ChangeVerdict;
  if (change.regressions?.length) verdict = 'regressed';
  else if (now < verifyEnd) verdict = 'pending';
  else {
    const act = sumActivity(targets, activity, change.at, verifyEnd);
    verdict = act === null || act >= VERDICT_MIN_ACTIVITY ? 'effective' : 'insufficient';
  }
  return { verdict, rates };
}

/** 每小时：重算验证期和出现率窗口还没过完的变更（已回退的跳过），有变化才写回；返回写回条数 */
export function updateChangeVerdicts(
  changesDir: string,
  issues: IssueStore,
  activity: ActivityFn,
  now: number,
  verifyDays: number,
): number {
  const settleMs = (Math.max(verifyDays, RATE_WINDOW_DAYS) + 1) * DAY_MS;
  let n = 0;
  for (const change of listChanges(changesDir)) {
    if (change.revertedAt) continue;
    const stored = readChange(path.join(changesDir, `${change.id}.json`));
    if (!stored) continue;
    if (stored.verdict && stored.rates && now - stored.at > settleMs) continue;
    const next = computeVerdict(stored, (id) => issues.get(id), activity, now, verifyDays, () => issues.list());
    if (stored.verdict === next.verdict && JSON.stringify(stored.rates) === JSON.stringify(next.rates)) continue;
    writeAtomic(path.join(changesDir, `${change.id}.json`), JSON.stringify({ ...stored, ...next }, null, 2) + '\n', 0o644);
    n++;
  }
  return n;
}

/** 合并出厂更新：写入合并结果到用户副本后推进底稿 */
export function mergeUpstream(file: string, content: string): void {
  requireAssetsRoot();
  const resolved = resolveEvolveFile(file);
  if (!resolved || resolved.kind !== 'assets' || !resolved.budget.factory) {
    throw new EvolveValidationError(`文件不在可优化白名单内: ${file}`);
  }
  if (typeof content !== 'string') {
    throw new EvolveValidationError('content 必须是字符串');
  }
  const dir = dirOf(file);
  if (dir) syncUserAssets(dir);
  if (!pendingUpstream().some((u) => u.file === file)) {
    throw new EvolveValidationError(`没有待合并的出厂更新: ${file}`);
  }
  const norm = normalizeLf(content);
  const errors = validateContent(file, norm, resolved, { checkTextBudget: false });
  if (errors.length) {
    throw new EvolveValidationError(errors[0]!, errors);
  }
  writeAtomic(resolved.abs, norm, modeOf(resolved, file));
  markMerged(file);
}

/** 仅源码模式：把用户副本回写为仓库里的出厂版本 */
export function promote(file: string): void {
  if (!targetOfFile(file)) {
    throw new EvolveValidationError(`文件不在可优化白名单内: ${file}`);
  }
  promoteToFactory(file);
}
