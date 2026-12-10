// Skill 优化五阶段的状态持久化、内容哈希、展示态派生、依赖锁与阶段流转：
// 存盘：<dataHome>/evolve/skill-opt/<对象目录>/state.json（对象目录编码 `:` → `__`）。
// 工作目录：<dataHome>/evolve/skill-opt/<对象目录>/work（隐藏阶段会话的 cwd）。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  SKILL_STAGES,
  TRIGGER_PASS_BAR,
  type EvolveApplyInput,
  type EvolveChange,
  type SkillCheck,
  type SkillHoldoutResult,
  type SkillImproveFile,
  type SkillOptHistoryItem,
  type SkillOptState,
  type SkillOptView,
  type SkillPattern,
  type SkillStageActionInput,
  type SkillStageKey,
  type SkillStageRecord,
  type SkillStageResultInput,
  type SkillStageView,
  type SkillTriggerResult,
} from '@cosyee/shared';
import { collectFiles } from '../skillAssets.js';
import { writeJsonAtomicSync } from '../state.js';
import { applyChanges, EvolveValidationError, revertChange } from './apply.js';
import { estimateTokens } from './budget.js';
import type { IssueStore } from './issues.js';
import { readSpec } from './spec.js';
import { factoryGrowthDir, encodeObjectDir } from './points.js';
import { runSkillChecks } from './skillChecks.js';
import { skillDescription } from './structure.js';
import {
  EVOLVE_TARGET,
  SKILL_DIR_BY_NAME,
  isEvaluableTarget,
  isSafeAssetPath,
  userSkillDir,
  userSkillName,
} from './targets.js';
import { syncUserAssets, userAssetsRoot } from './userAssets.js';

const STAGE_SET: ReadonlySet<string> = new Set(SKILL_STAGES);
const BODY_ONLY_STAGES: ReadonlySet<SkillStageKey> = new Set(['cases', 'effect', 'improve']);
const PATTERN_SET: ReadonlySet<string> = new Set<SkillPattern>(['single', 'guide', 'domain', 'conditional']);
const MAX_HISTORY = 50;

export const AUTO_RECHECK_STRUCT_NOTE =
  '自动复检：本轮优化已改动文件，按当前文件重新判定模型检查项；只写回 struct 结果，不改文件、不做说明以外的改动。';

const normalizeLf = (text: string): string => text.replace(/\r\n/g, '\n');

export function isSkillStageKey(v: unknown): v is SkillStageKey {
  return typeof v === 'string' && STAGE_SET.has(v);
}

export function isSkillPattern(v: unknown): v is SkillPattern {
  return typeof v === 'string' && PATTERN_SET.has(v);
}

/** 只有可评估的 skill 对象（内置 skill + evolve 自身 + 自装 skill）支持五阶段优化；第三方插件 skill 不支持 */
export function isEvaluableSkillTarget(target: string): boolean {
  if (!target) return false;
  if (!target.startsWith('skill:cosyee:') && !target.startsWith('skill:user:')) return false;
  return isEvaluableTarget(target);
}

function assertSkillTarget(target: string): void {
  if (!isEvaluableSkillTarget(target)) {
    throw new EvolveValidationError(`不支持对该对象进行 Skill 阶段优化（仅支持内置 skill 与自装 skill，不支持插件 skill）: ${target}`);
  }
}

function isBinaryBuf(buf: Buffer): boolean {
  const len = Math.min(buf.length, 8000);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/** 读取 skill 生效目录下的全部文件（相对 skill 根目录，正斜杠 → 文本内容；二进制文件记录为空串以便脚本位置检查） */
export function readSkillEffectiveFiles(target: string): Record<string, string> {
  const out: Record<string, string> = {};
  const userName = userSkillName(target);
  let root: string | null = null;
  if (userName !== null) {
    root = userSkillDir(userName);
  } else if (target === EVOLVE_TARGET) {
    syncUserAssets('evolve');
    const assetsRoot = userAssetsRoot();
    root = assetsRoot ? path.join(assetsRoot, 'evolve') : null;
  } else if (target.startsWith('skill:cosyee:')) {
    const dir = SKILL_DIR_BY_NAME[target.slice('skill:cosyee:'.length)];
    if (dir) {
      syncUserAssets(dir);
      const assetsRoot = userAssetsRoot();
      root = assetsRoot ? path.join(assetsRoot, dir) : null;
    }
  }
  if (!root || !fs.existsSync(root)) return out;
  for (const rel of collectFiles(root).sort()) {
    if (rel.startsWith('.') || rel.split('/').some((p) => p.startsWith('.'))) continue;
    const full = path.join(root, ...rel.split('/'));
    try {
      const buf = fs.readFileSync(full);
      out[rel] = isBinaryBuf(buf) ? '' : normalizeLf(buf.toString('utf8'));
    } catch {
      /* ignore unreadable */
    }
  }
  return out;
}

/** 旧版整体内容哈希（兼容旧记录）：根 SKILL.md + 顶层 references/** + scripts/** 按路径排序后 sha256 前 16 位 */
export function computeSkillHash(files: Record<string, string>): string {
  const h = createHash('sha256');
  const keys = Object.keys(files)
    .filter((f) => f === 'SKILL.md' || f.startsWith('references/') || f.startsWith('scripts/'))
    .sort();
  for (const k of keys) {
    h.update(k + '\0');
    h.update(files[k]!);
    h.update('\0');
  }
  return h.digest('hex').slice(0, 16);
}

/** 去掉 SKILL.md frontmatter 中的 description 行（含缩进续行），用于正文哈希计算 */
export function stripFrontmatterDescription(skillMd: string): string {
  const normalized = normalizeLf(skillMd);
  const m = /^---\n([\s\S]*?)\n---([ \t]*(?:\n|$))/.exec(normalized);
  if (!m) return normalized;
  const lines = m[1]!.split('\n');
  const idx = lines.findIndex((l) => /^description\s*:/.test(l));
  if (idx < 0) return normalized;
  let end = idx + 1;
  while (end < lines.length && /^[ \t]/.test(lines[end]!)) end++;
  lines.splice(idx, end - idx);
  return `---\n${lines.join('\n')}\n---${m[2]}${normalized.slice(m[0].length)}`;
}

function isBodyHashFile(relPath: string): boolean {
  const segs = relPath.split('/');
  return segs[segs.length - 1] === 'SKILL.md' || segs.slice(0, -1).some((s) => s === 'references' || s === 'scripts');
}

/** 正文哈希：去掉 description 行后的根 SKILL.md + 任意层级的 SKILL.md + 路径段含 references/scripts 目录的文件，排序后 sha256 前 16 位 */
export function computeSkillBodyHash(files: Record<string, string>): string {
  const h = createHash('sha256');
  const keys = Object.keys(files).filter(isBodyHashFile).sort();
  for (const k of keys) {
    h.update(k + '\0');
    const content = k === 'SKILL.md' ? stripFrontmatterDescription(files[k]!) : normalizeLf(files[k]!);
    h.update(content);
    h.update('\0');
  }
  return h.digest('hex').slice(0, 16);
}

/** 描述哈希：规范化后的根 SKILL.md frontmatter description 值，sha256 前 16 位 */
export function computeSkillDescHash(files: Record<string, string>): string {
  const desc = skillDescription(normalizeLf(files['SKILL.md'] ?? ''));
  return createHash('sha256').update(desc).digest('hex').slice(0, 16);
}

export interface SkillHashes {
  hash: string;
  bodyHash: string;
  descHash: string;
}

/** 同时计算整体哈希（兼容旧记录）、正文哈希与描述哈希 */
export function computeSkillHashes(files: Record<string, string>): SkillHashes {
  return {
    hash: computeSkillHash(files),
    bodyHash: computeSkillBodyHash(files),
    descHash: computeSkillDescHash(files),
  };
}

/** 估算 SKILL.md 正文 token（读不到文件时返回 null） */
export function skillBodyTokens(files: Record<string, string>): number | null {
  const md = files['SKILL.md'];
  if (md === undefined) return null;
  const m = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(md);
  const body = m ? md.slice(m[0].length) : md;
  return estimateTokens(body);
}

function emptyStages(): Record<SkillStageKey, SkillStageRecord> {
  return {
    struct: { status: 'todo' },
    cases: { status: 'todo' },
    effect: { status: 'todo' },
    improve: { status: 'todo' },
    trigger: { status: 'todo' },
  };
}

function emptyState(target: string): SkillOptState {
  return { target, stages: emptyStages(), history: [] };
}

/** 替换 SKILL.md frontmatter 里的 description 字段 */
export function replaceFrontmatterDescription(skillMd: string, newDesc: string): string {
  const normalized = normalizeLf(skillMd);
  const m = /^---\n([\s\S]*?)\n---([ \t]*(?:\n|$))/.exec(normalized);
  const safeVal = /[:\n#"'[\]{},&*?|>!%@`]/.test(newDesc) || /^\s|\s$/.test(newDesc)
    ? JSON.stringify(newDesc.replace(/\r?\n/g, ' ').trim())
    : newDesc.trim();
  const descLine = `description: ${safeVal}`;
  if (!m) {
    return `---\n${descLine}\n---\n\n${normalized}`;
  }
  const lines = m[1]!.split('\n');
  const idx = lines.findIndex((l) => /^description\s*:/.test(l));
  if (idx < 0) {
    lines.push(descLine);
  } else {
    let end = idx + 1;
    while (end < lines.length && /^[ \t]/.test(lines[end]!)) end++;
    lines.splice(idx, end - idx, descLine);
  }
  return `---\n${lines.join('\n')}\n---${m[2]}${normalized.slice(m[0].length)}`;
}

/** 派生展示状态、staleBy、struct 模型项降级与依赖锁 */
export function deriveSkillOptView(
  state: SkillOptState,
  current: SkillHashes,
  programChecks?: SkillCheck[],
): SkillOptView {
  const view = {} as Record<SkillStageKey, SkillStageView>;
  for (const k of SKILL_STAGES) {
    const rec = state.stages[k];
    if (rec.status === 'pass' || rec.status === 'issue') {
      if (rec.bodyHash !== undefined) {
        const bodyChanged = Boolean(current.bodyHash && rec.bodyHash !== current.bodyHash);
        const descChanged = Boolean(rec.descHash !== undefined && current.descHash && rec.descHash !== current.descHash);
        const isStale = BODY_ONLY_STAGES.has(k) ? bodyChanged : (bodyChanged || descChanged);
        view[k] = isStale ? 'stale' : rec.status;
      } else if (rec.hash && current.hash && rec.hash !== current.hash) {
        view[k] = 'stale';
      } else {
        view[k] = rec.status;
      }
    } else {
      view[k] = rec.status;
    }
  }

  const staleBy: Partial<Record<SkillStageKey, SkillStageKey>> = {};
  for (const k of SKILL_STAGES) {
    if (view[k] !== 'stale') continue;
    const stageAt = state.stages[k].finishedAt;
    if (stageAt === undefined) continue;
    const candidates: SkillStageKey[] = BODY_ONLY_STAGES.has(k) ? ['improve'] : ['improve', 'trigger'];
    let picked: SkillStageKey | undefined;
    let pickedAt = -1;
    for (const c of candidates) {
      if (c === k) continue;
      const applied =
        c === 'improve'
          ? state.stages.improve.improve?.decision === 'applied'
          : state.stages.trigger.trigger?.decision === 'applied';
      const cAt = state.stages[c].finishedAt;
      if (applied && cAt !== undefined && cAt > stageAt && cAt > pickedAt) {
        picked = c;
        pickedAt = cAt;
      }
    }
    if (picked) staleBy[k] = picked;
  }

  const locks: Partial<Record<SkillStageKey, string>> = {};
  if (view.cases !== 'pass' && view.cases !== 'stale') {
    locks.effect = '需要先完成「准备用例」';
  }
  if (view.struct !== 'pass' && view.struct !== 'issue' && view.struct !== 'stale' && view.effect !== 'issue') {
    locks.improve = '需要先完成「结构检查」，或在「效果评估」中发现问题';
  }
  const structStale = view.struct === 'stale';
  const rawStructChecks = state.stages.struct.checks ?? [];
  const modelChecks = rawStructChecks
    .filter((c) => c.by === 'model')
    .map((c) => (structStale ? { ...c, stale: true } : c));
  const structRecord: SkillStageRecord = programChecks
    ? { ...state.stages.struct, checks: [...programChecks, ...modelChecks] }
    : state.stages.struct.checks
      ? {
          ...state.stages.struct,
          checks: [...rawStructChecks.filter((c) => c.by !== 'model'), ...modelChecks],
        }
      : state.stages.struct;
  const stages: Record<SkillStageKey, SkillStageRecord> = {
    ...state.stages,
    struct: structRecord,
  };
  return {
    ...state,
    stages,
    hash: current.hash,
    bodyHash: current.bodyHash,
    descHash: current.descHash,
    view,
    ...(Object.keys(staleBy).length > 0 ? { staleBy } : {}),
    locks,
  };
}

export interface SkillOptStoreOptions {
  dataHome: string;
  changesDir: string;
  issues: IssueStore;
  now?: () => number;
  /** 测试覆盖读取文件 */
  readFiles?: (target: string) => Record<string, string>;
}

export class SkillOptStore {
  private readonly now: () => number;
  private readonly readFilesFn: (target: string) => Record<string, string>;
  /** 活跃中的阶段会话 sessionId → { target, stage } */
  private readonly activeSessions = new Map<string, { target: string; stage: SkillStageKey }>();

  constructor(private readonly opts: SkillOptStoreOptions) {
    this.now = opts.now ?? Date.now;
    this.readFilesFn = opts.readFiles ?? readSkillEffectiveFiles;
  }

  private get rootDir(): string {
    return path.join(this.opts.dataHome, 'evolve', 'skill-opt');
  }

  private dirOf(target: string): string {
    return path.join(this.rootDir, encodeObjectDir(target));
  }

  private stateFileOf(target: string): string {
    return path.join(this.dirOf(target), 'state.json');
  }

  /** 阶段会话的工作目录：<dataHome>/evolve/skill-opt/<对象目录>/work */
  workDirOf(target: string): string {
    assertSkillTarget(target);
    const dir = path.join(this.dirOf(target), 'work');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private readState(target: string): SkillOptState {
    const file = this.stateFileOf(target);
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<SkillOptState>;
      const base = emptyState(target);
      if (raw.pattern && isSkillPattern(raw.pattern)) base.pattern = raw.pattern;
      if (raw.stages && typeof raw.stages === 'object') {
        for (const k of SKILL_STAGES) {
          const r = (raw.stages as Record<string, SkillStageRecord | undefined>)[k];
          if (r && typeof r === 'object' && typeof r.status === 'string') base.stages[k] = r;
        }
      }
      if (Array.isArray(raw.history)) base.history = raw.history;
      return base;
    } catch {
      return emptyState(target);
    }
  }

  private writeState(state: SkillOptState): void {
    writeJsonAtomicSync(this.stateFileOf(state.target), state, 'skill-opt');
  }

  private appendHistory(state: SkillOptState, item: SkillOptHistoryItem): void {
    state.history = [item, ...state.history].slice(0, MAX_HISTORY);
  }

  private checks(target: string, files: Record<string, string>, casesCount: number): SkillCheck[] {
    const spec = readSpec(target, { factoryDir: factoryGrowthDir(), userDir: path.join(this.opts.dataHome, 'evolve', 'growth') });
    return runSkillChecks({ files, casesCount, type: spec?.type ?? 'single', spec });
  }

  /** 读取五阶段视图（含当前内容哈希、程序结构检查项、展示态与锁） */
  getView(target: string): SkillOptView {
    assertSkillTarget(target);
    const state = this.readState(target);
    const files = this.readFilesFn(target);
    const hashes = computeSkillHashes(files);
    const casesCount = state.stages.cases.cases?.length ?? 0;
    const programChecks = this.checks(target, files, casesCount);
    return deriveSkillOptView(state, hashes, programChecks);
  }

  /** 列表页摘要（不抛错）：tokens、五阶段展示态、完成时间、待复评来源、结构模式 */
  summaryForRow(target: string): {
    tokens: number | null;
    stages: SkillStageView[];
    stageAt: (number | null)[];
    staleBy?: Partial<Record<SkillStageKey, SkillStageKey>>;
    pattern?: SkillPattern;
  } {
    try {
      const files = this.readFilesFn(target);
      const tokens = skillBodyTokens(files);
      const state = this.readState(target);
      const hashes = computeSkillHashes(files);
      const v = deriveSkillOptView(state, hashes);
      return {
        tokens,
        stages: SKILL_STAGES.map((k) => v.view[k]),
        stageAt: SKILL_STAGES.map((k) => state.stages[k].finishedAt ?? null),
        ...(v.staleBy ? { staleBy: v.staleBy } : {}),
        ...(state.pattern ? { pattern: state.pattern } : {}),
      };
    } catch {
      return {
        tokens: null,
        stages: SKILL_STAGES.map(() => 'todo'),
        stageAt: SKILL_STAGES.map(() => null),
      };
    }
  }

  /** 校验能否启动某阶段（返回锁原因，null 表示可启动） */
  checkCanStart(target: string, stage: SkillStageKey): string | null {
    assertSkillTarget(target);
    const view = this.getView(target);
    return view.locks[stage] ?? null;
  }

  /** 标记阶段进入 run，记录阶段会话 id 与工作目录 */
  markStarted(target: string, stage: SkillStageKey, sessionId: string, sessionCwd: string): SkillOptView {
    assertSkillTarget(target);
    const lock = this.checkCanStart(target, stage);
    if (lock) throw new EvolveValidationError(lock);
    const state = this.readState(target);
    const prev = state.stages[stage];
    state.stages[stage] = {
      ...prev,
      status: 'run',
      startedAt: this.now(),
      sessionId,
      sessionCwd,
    };
    delete state.stages[stage].finishedAt;
    this.writeState(state);
    this.activeSessions.set(sessionId, { target, stage });
    return this.getView(target);
  }

  /** 阶段会话回到空闲时调用：若仍为 run 且未写回结果，标为 issue */
  onSessionIdle(sessionId: string): boolean {
    const tracked = this.activeSessions.get(sessionId);
    if (!tracked) return false;
    this.activeSessions.delete(sessionId);
    const state = this.readState(tracked.target);
    const rec = state.stages[tracked.stage];
    if (rec.status !== 'run' || rec.sessionId !== sessionId) return false;
    rec.status = 'issue';
    rec.finishedAt = this.now();
    rec.summary = '阶段会话已结束，没有写回结果';
    this.writeState(state);
    return true;
  }

  /** 阶段会话派生接续会话（plan handoff / handoff / send 新建）时把阶段指针与活跃跟踪切到新会话 */
  adoptContinuedSession(
    fromId: string,
    toId: string,
    mark: { target: string; stage: SkillStageKey },
    toCwd: string,
  ): boolean {
    if (fromId === toId) return false;
    let changed = false;
    const tracked = this.activeSessions.get(fromId);
    if (tracked) {
      this.activeSessions.delete(fromId);
      this.activeSessions.set(toId, tracked);
      changed = true;
    }
    const state = this.readState(mark.target);
    const rec = state.stages[mark.stage];
    if (rec && rec.sessionId === fromId) {
      rec.sessionId = toId;
      rec.sessionCwd = toCwd;
      this.writeState(state);
      changed = true;
    }
    return changed;
  }

  /** 面板操作：skip / reset / apply / discard / revert */
  stageAction(input: SkillStageActionInput): SkillOptView {
    assertSkillTarget(input.target);
    if (!isSkillStageKey(input.stage)) throw new EvolveValidationError(`未知阶段: ${String(input.stage)}`);
    const state = this.readState(input.target);
    const rec = state.stages[input.stage];
    const now = this.now();

    switch (input.action) {
      case 'skip': {
        rec.status = 'skip';
        rec.finishedAt = now;
        this.writeState(state);
        return this.getView(input.target);
      }
      case 'reset': {
        state.stages[input.stage] = { status: 'todo' };
        this.writeState(state);
        return this.getView(input.target);
      }
      case 'discard': {
        if (input.stage === 'improve' && rec.improve) {
          rec.improve.decision = 'discarded';
          this.appendHistory(state, { at: now, stage: 'improve', text: '已放弃正文改动' });
        } else if (input.stage === 'trigger' && rec.trigger) {
          rec.trigger.decision = 'discarded';
          this.appendHistory(state, { at: now, stage: 'trigger', text: '已放弃 description 改动' });
        } else {
          throw new EvolveValidationError(`当前阶段 ${input.stage} 没有可放弃的改动`);
        }
        this.writeState(state);
        return this.getView(input.target);
      }
      case 'apply': {
        if (input.stage === 'improve') {
          if (!rec.improve || !rec.improve.files.length) throw new EvolveValidationError('没有可采用的正文改动');
          if (rec.improve.decision === 'applied') throw new EvolveValidationError('该正文改动已采用');
          const change = this.applySkillFiles(
            input.target,
            rec.improve.files,
            [`Skill 优化（改进正文 第 ${rec.improve.iteration} 轮）${rec.improve.note ? `：${rec.improve.note}` : ''}`],
          );
          rec.improve.decision = 'applied';
          rec.improve.changeId = change.id;
          Object.assign(rec, computeSkillHashes(this.readFilesFn(input.target)));
          this.appendHistory(state, {
            at: now,
            stage: 'improve',
            text: `已采用正文改动（${rec.improve.files.length} 个文件）`,
            ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
            ...(rec.sessionCwd ? { sessionCwd: rec.sessionCwd } : {}),
          });
          this.writeState(state);
          return this.getView(input.target);
        }
        if (input.stage === 'trigger') {
          if (!rec.trigger?.descAfter) throw new EvolveValidationError('没有可采用的 description 改动');
          if (rec.trigger.decision === 'applied') throw new EvolveValidationError('该 description 改动已采用');
          const files = this.readFilesFn(input.target);
          const before = files['SKILL.md'];
          if (before === undefined) throw new EvolveValidationError('读不到 SKILL.md');
          const after = replaceFrontmatterDescription(before, rec.trigger.descAfter);
          const change = this.applySkillFiles(input.target, [{ path: 'SKILL.md', before, after }], ['Skill 优化（触发评估更新 description）']);
          rec.trigger.decision = 'applied';
          rec.trigger.changeId = change.id;
          Object.assign(rec, computeSkillHashes(this.readFilesFn(input.target)));
          const delta =
            rec.trigger.baseScore !== undefined && rec.trigger.bestScore !== undefined
              ? `触发准确率 ${Math.round(rec.trigger.baseScore * 100)}% → ${Math.round(rec.trigger.bestScore * 100)}%`
              : undefined;
          this.appendHistory(state, {
            at: now,
            stage: 'trigger',
            text: '已采用新的 description',
            ...(delta ? { delta } : {}),
            ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
            ...(rec.sessionCwd ? { sessionCwd: rec.sessionCwd } : {}),
          });
          this.writeState(state);
          return this.getView(input.target);
        }
        throw new EvolveValidationError(`阶段 ${input.stage} 不支持 apply 操作`);
      }
      case 'revert': {
        if (input.stage === 'improve') {
          if (!rec.improve || rec.improve.decision !== 'applied' || !rec.improve.changeId) {
            throw new EvolveValidationError('当前没有可撤销的已采用正文改动');
          }
          this.revertSkillChange(rec.improve.changeId);
          rec.improve.decision = 'reverted';
          Object.assign(rec, computeSkillHashes(this.readFilesFn(input.target)));
          this.appendHistory(state, {
            at: now,
            stage: 'improve',
            text: '已撤销正文改动',
            ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
            ...(rec.sessionCwd ? { sessionCwd: rec.sessionCwd } : {}),
          });
          this.writeState(state);
          return this.getView(input.target);
        }
        if (input.stage === 'trigger') {
          if (!rec.trigger || rec.trigger.decision !== 'applied' || !rec.trigger.changeId) {
            throw new EvolveValidationError('当前没有可撤销的已采用 description 改动');
          }
          this.revertSkillChange(rec.trigger.changeId);
          rec.trigger.decision = 'reverted';
          Object.assign(rec, computeSkillHashes(this.readFilesFn(input.target)));
          this.appendHistory(state, {
            at: now,
            stage: 'trigger',
            text: '已撤销 description 改动',
            ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
            ...(rec.sessionCwd ? { sessionCwd: rec.sessionCwd } : {}),
          });
          this.writeState(state);
          return this.getView(input.target);
        }
        throw new EvolveValidationError(`阶段 ${input.stage} 不支持 revert 操作`);
      }
      default:
        throw new EvolveValidationError(`未知操作: ${String(input.action)}`);
    }
  }

  /** 撤销一次已写入的 skill 改动；若文件已被再次修改导致无法回退，转为 409 冲突错误 */
  private revertSkillChange(changeId: string): EvolveChange {
    try {
      return revertChange(changeId, this.opts.issues, {
        changesDir: this.opts.changesDir,
        now: this.now,
      });
    } catch (e) {
      if (e instanceof EvolveValidationError && /不一致|无法回退|已重新存在/.test(e.message)) {
        throw new EvolveValidationError('当前文件已被再次修改，无法撤销本次改动', e.details, 409);
      }
      throw e;
    }
  }

  /** 将相对 skill 目录的改动映射为 evolve apply 路径并走现有 applyChanges 写入与变更记录 */
  private applySkillFiles(target: string, files: SkillImproveFile[], reasons: string[]): EvolveChange {
    if (target === EVOLVE_TARGET) {
      throw new EvolveValidationError('cosyee:evolve 自身不支持直接采用写入，请在源码仓库修改并提交');
    }
    const userName = userSkillName(target);
    const builtinDir = userName === null ? SKILL_DIR_BY_NAME[target.slice('skill:cosyee:'.length)] : undefined;
    if (userName === null && !builtinDir) {
      throw new EvolveValidationError(`无法定位 skill 文件路径: ${target}`);
    }
    const applyFiles = files.map((f) => {
      if (!isSafeAssetPath(`skill/${f.path}`)) {
        throw new EvolveValidationError(`不安全的 skill 相对路径: ${f.path}`);
      }
      const mapped = userName !== null ? `@userskill/${userName}/${f.path}` : `${builtinDir}/${f.path}`;
      return { file: mapped, before: f.before, after: f.after };
    });
    const input: EvolveApplyInput = {
      files: applyFiles,
      reasons,
      issueIds: [],
    };
    return applyChanges(input, this.opts.issues, {
      changesDir: this.opts.changesDir,
      now: this.now,
    });
  }

  /** cosyee-evolve stage-result：阶段会话写回阶段结论 */
  recordResult(input: SkillStageResultInput): SkillOptView {
    assertSkillTarget(input.target);
    if (!isSkillStageKey(input.stage)) throw new EvolveValidationError(`未知阶段: ${String(input.stage)}`);
    if (input.status !== 'pass' && input.status !== 'issue') {
      throw new EvolveValidationError('status 只能是 pass 或 issue');
    }
    if (typeof input.summary !== 'string' || !input.summary.trim()) {
      throw new EvolveValidationError('summary 不能为空');
    }
    if (input.pattern !== undefined && !isSkillPattern(input.pattern)) {
      throw new EvolveValidationError(`pattern 不合法: ${String(input.pattern)}`);
    }

    const state = this.readState(input.target);
    const prev = state.stages[input.stage];
    const files = this.readFilesFn(input.target);
    const hashes = computeSkillHashes(files);
    const now = this.now();

    const next: SkillStageRecord = {
      ...prev,
      status: input.status,
      finishedAt: now,
      hash: hashes.hash,
      bodyHash: hashes.bodyHash,
      descHash: hashes.descHash,
      summary: input.summary.trim(),
    };

    if (input.pattern) state.pattern = input.pattern;
    let historyText = input.history?.text?.trim() || '';

    if (input.stage === 'struct') {
      const casesCount = state.stages.cases.cases?.length ?? 0;
      const programChecks = this.checks(input.target, files, casesCount);
      const modelChecks = (Array.isArray(input.checks) ? input.checks : [])
        .filter((c) => c && typeof c === 'object' && c.by === 'model')
        .map((c): SkillCheck => ({
          id: String(c.id || ''),
          rule: String(c.rule || ''),
          by: 'model',
          ok: c.ok === 'warn' ? 'warn' : Boolean(c.ok),
          value: String(c.value ?? ''),
          ...(typeof c.file === 'string' && c.file ? { file: c.file } : {}),
        }));
      if (programChecks.some((c) => c.ok === false)) next.status = 'issue';
      next.checks = [...programChecks, ...modelChecks];
    } else if (input.stage === 'cases' && input.cases !== undefined) {
      if (!Array.isArray(input.cases)) throw new EvolveValidationError('cases 必须是数组');
      const seenIds = new Set<number>();
      for (const c of input.cases) {
        if (!c || typeof c !== 'object' || typeof c.id !== 'number' || !Number.isFinite(c.id)) {
          throw new EvolveValidationError('cases 每项必须包含数字 id');
        }
        if (seenIds.has(c.id)) {
          throw new EvolveValidationError(`cases 存在重复的用例 id: ${c.id}`);
        }
        seenIds.add(c.id);
        if (c.split !== undefined && c.split !== 'dev' && c.split !== 'holdout') {
          throw new EvolveValidationError(`cases.split 只能是 dev 或 holdout（收到: ${String(c.split)}）`);
        }
      }
      next.cases = input.cases;
    } else if (input.stage === 'effect' && input.effect !== undefined) {
      const holdoutIds = new Set(
        (state.stages.cases.cases ?? []).filter((c) => c.split === 'holdout').map((c) => c.id),
      );
      if (holdoutIds.size > 0 && Array.isArray(input.effect.runs)) {
        for (const r of input.effect.runs) {
          if (holdoutIds.has(r.caseId)) {
            throw new EvolveValidationError(`效果评估不能引用留出集用例（caseId: ${r.caseId}）`);
          }
        }
      }
      if (
        prev.effect &&
        ((prev.bodyHash && prev.bodyHash !== hashes.bodyHash) ||
          (!prev.bodyHash && prev.hash && prev.hash !== hashes.hash))
      ) {
        next.prevEffect = prev.effect;
      }
      next.effect = input.effect;
    } else if (input.stage === 'improve' && input.improve !== undefined) {
      if (!Array.isArray(input.improve.files)) throw new EvolveValidationError('improve.files 必须是数组');
      if (typeof input.improve.keep !== 'boolean') {
        throw new EvolveValidationError('improve.keep 必须是布尔值');
      }
      const improveFiles: SkillImproveFile[] = [];
      for (const f of input.improve.files) {
        if (!f || typeof f.path !== 'string' || typeof f.after !== 'string') {
          throw new EvolveValidationError('improve.files 每项必须包含 path 和 after 字符串');
        }
        if (!isSafeAssetPath(`skill/${f.path}`)) {
          throw new EvolveValidationError(`不安全的 skill 相对路径: ${f.path}`);
        }
        improveFiles.push({
          path: f.path,
          before: files[f.path] ?? '',
          after: normalizeLf(f.after),
        });
      }
      const holdout: SkillHoldoutResult | undefined = input.improve.holdout;
      if (holdout !== undefined) {
        if (
          typeof holdout !== 'object' ||
          typeof holdout.pass !== 'number' ||
          typeof holdout.total !== 'number' ||
          typeof holdout.passed !== 'boolean'
        ) {
          throw new EvolveValidationError('improve.holdout 必须包含 pass、total 数字和 passed 布尔值');
        }
      }
      const hasHoldout = (state.stages.cases.cases ?? []).some((c) => c.split === 'holdout');
      if (input.improve.keep && hasHoldout && !holdout) {
        throw new EvolveValidationError('当前存在留出集用例，keep=true 时必须先跑留出集验收并提交 holdout 结果');
      }
      const iteration = typeof input.improve.iteration === 'number' ? input.improve.iteration : 1;
      const note = typeof input.improve.note === 'string' && input.improve.note ? input.improve.note : undefined;
      const reasonInput =
        typeof input.improve.reason === 'string' && input.improve.reason.trim() ? input.improve.reason.trim() : undefined;
      const holdoutOk = !hasHoldout || holdout?.passed === true;

      let decision: 'pending' | 'applied' | 'discarded' = 'discarded';
      let changeId: string | undefined;
      let reason = reasonInput;

      if (input.improve.keep && improveFiles.length > 0 && holdoutOk) {
        if (input.target === EVOLVE_TARGET) {
          decision = 'pending';
          if (!historyText) historyText = 'cosyee:evolve 自身不支持自动写入，已保留待人工确认';
        } else {
          const change = this.applySkillFiles(input.target, improveFiles, [
            `Skill 优化（改进正文 第 ${iteration} 轮）${note ? `：${note}` : ''}`,
          ]);
          decision = 'applied';
          changeId = change.id;
          Object.assign(next, computeSkillHashes(this.readFilesFn(input.target)));
          if (!historyText) {
            historyText = `已自动采用正文改动（${improveFiles.length} 个文件）${note ? `：${note}` : ''}`;
          }
        }
      } else if (input.improve.keep && hasHoldout && !holdoutOk) {
        decision = 'discarded';
        reason = reasonInput || `留出集验收未通过（${holdout?.pass ?? 0}/${holdout?.total ?? 0}）`;
        if (!historyText) historyText = `未写入改动（${reason}）`;
      } else {
        decision = 'discarded';
        if (!historyText) {
          historyText = reason ? `模型判定不保留：${reason}` : '模型判定不保留正文改动';
        }
      }

      next.improve = {
        iteration,
        files: improveFiles,
        keep: input.improve.keep,
        ...(note ? { note } : {}),
        ...(reason ? { reason } : {}),
        ...(holdout ? { holdout } : {}),
        ...(changeId ? { changeId } : {}),
        decision,
      };
    } else if (input.stage === 'trigger' && input.trigger !== undefined) {
      const trig = input.trigger;
      if (trig.stolen !== undefined && (!Array.isArray(trig.stolen) || trig.stolen.length > 50 || trig.stolen.some(
        (s) => !s || typeof s.query !== 'string' || typeof s.by !== 'string' || !Number.isInteger(s.count) || !Number.isInteger(s.runs),
      ))) throw new EvolveValidationError('stolen 最多 50 条，每条须含 query、by、count、runs');
      // 门槛固定为服务端常量，不接受写回体降低
      const passBar = TRIGGER_PASS_BAR;

      const reason = typeof trig.reason === 'string' && trig.reason.trim() ? trig.reason.trim() : undefined;
      // decision / changeId 只由服务端决定，不信任写回体里的同名字段
      let decision: SkillTriggerResult['decision'];
      let changeId: string | undefined;
      // 新 description 未达门槛或不比原版好时，即使 keep=true 也不写入
      const keepBlocked =
        trig.keep === true && trig.bestScore !== undefined
          ? trig.bestScore < passBar
            ? `新 description 准确率 ${Math.round(trig.bestScore * 100)}% 未达门槛 ${Math.round(passBar * 100)}%`
            : trig.baseScore !== undefined && trig.bestScore <= trig.baseScore
              ? `新 description 准确率未高于原版（${Math.round(trig.baseScore * 100)}%）`
              : null
          : null;

      const keepEffective = trig.keep === true && !keepBlocked;
      const effectiveScore =
        keepEffective && trig.bestScore !== undefined ? trig.bestScore : (trig.baseScore ?? trig.bestScore);
      const passed = effectiveScore !== undefined ? effectiveScore >= passBar : (trig.passed ?? input.status === 'pass');
      next.status = passed ? 'pass' : 'issue';

      if (keepBlocked) {
        decision = 'discarded';
        if (!historyText) historyText = `未写入 description（${keepBlocked}）`;
      } else if (trig.keep === true && trig.descAfter) {
        if (input.target === EVOLVE_TARGET) {
          decision = 'pending';
          if (!historyText) historyText = 'cosyee:evolve 自身不支持自动写入 description，已保留待人工确认';
        } else {
          const before = files['SKILL.md'];
          if (before === undefined) throw new EvolveValidationError('读不到 SKILL.md');
          const after = replaceFrontmatterDescription(before, trig.descAfter);
          const change = this.applySkillFiles(
            input.target,
            [{ path: 'SKILL.md', before, after }],
            ['Skill 优化（触发评估自动更新 description）'],
          );
          decision = 'applied';
          changeId = change.id;
          Object.assign(next, computeSkillHashes(this.readFilesFn(input.target)));
          if (!historyText) historyText = '已自动采用新的 description';
        }
      } else if (trig.keep === false) {
        decision = 'discarded';
        if (!historyText) {
          historyText = reason ? `模型判定不保留 description：${reason}` : '模型判定不保留 description 改动';
        }
      } else if (trig.descAfter && !decision) {
        decision = 'discarded';
      }

      next.trigger = {
        ...trig,
        passBar,
        passed,
        ...(keepBlocked || reason ? { reason: keepBlocked ?? reason } : {}),
        changeId,
        decision,
      };
    }

    state.stages[input.stage] = next;
    if (prev.sessionId) this.activeSessions.delete(prev.sessionId);

    this.appendHistory(state, {
      at: now,
      stage: input.stage,
      text: historyText || next.summary!,
      ...(input.history?.delta ? { delta: input.history.delta } : {}),
      ...(next.sessionId ? { sessionId: next.sessionId } : {}),
      ...(next.sessionCwd ? { sessionCwd: next.sessionCwd } : {}),
    });

    this.writeState(state);
    return this.getView(input.target);
  }

  /**
   * trigger 写回后若 struct 派生为 stale 且当前非 run，调用回调自动发起结构复检并记入历史；
   * 失败只记日志，不影响 stage-result 返回。struct 写回永不触发，避免循环。
   */
  async maybeAutoRecheckStruct(
    target: string,
    stage: SkillStageKey,
    view: SkillOptView,
    startStage: (req: { target: string; stage: 'struct'; note: string }) => unknown | Promise<unknown>,
  ): Promise<boolean> {
    if (stage !== 'trigger') return false;
    if (view.view.struct !== 'stale' || view.stages.struct.status === 'run') return false;
    try {
      await startStage({ target, stage: 'struct', note: AUTO_RECHECK_STRUCT_NOTE });
      const state = this.readState(target);
      this.appendHistory(state, {
        at: this.now(),
        stage: 'struct',
        text: '本轮结束，已自动发起结构复检',
      });
      this.writeState(state);
      return true;
    } catch (e) {
      console.warn(`[skill-opt] 自动复检 struct 失败 (${target}):`, e instanceof Error ? e.message : String(e));
      return false;
    }
  }
}
