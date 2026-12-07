// Skill 优化五阶段的状态持久化、内容哈希、展示态派生、依赖锁与阶段流转：
// 存盘：<dataHome>/evolve/skill-opt/<对象目录>/state.json（对象目录编码 `:` → `__`）。
// 工作目录：<dataHome>/evolve/skill-opt/<对象目录>/work（隐藏阶段会话的 cwd）。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  SKILL_STAGES,
  type EvolveApplyInput,
  type EvolveChange,
  type SkillCheck,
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
} from '@cosyee/shared';
import { collectFiles } from '../skillAssets.js';
import { writeJsonAtomicSync } from '../state.js';
import { applyChanges, EvolveValidationError, type ApprovalHook } from './apply.js';
import { estimateTokens } from './budget.js';
import type { IssueStore } from './issues.js';
import { encodeObjectDir } from './points.js';
import { runSkillChecks } from './skillChecks.js';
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
const PATTERN_SET: ReadonlySet<string> = new Set<SkillPattern>(['single', 'guide', 'domain', 'conditional']);
const MAX_HISTORY = 50;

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

/** skill 内容哈希：生效的 SKILL.md + references/** + scripts/** 按路径排序后 sha256 */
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

/** 派生展示状态与依赖锁 */
export function deriveSkillOptView(state: SkillOptState, currentHash: string, programChecks?: SkillCheck[]): SkillOptView {
  const view = {} as Record<SkillStageKey, SkillStageView>;
  for (const k of SKILL_STAGES) {
    const rec = state.stages[k];
    if ((rec.status === 'pass' || rec.status === 'issue') && rec.hash && currentHash && rec.hash !== currentHash) {
      view[k] = 'stale';
    } else {
      view[k] = rec.status;
    }
  }
  const locks: Partial<Record<SkillStageKey, string>> = {};
  if (view.cases !== 'pass' && view.cases !== 'stale') {
    locks.effect = '需要先完成「准备用例」';
  }
  if (view.struct !== 'pass' && view.struct !== 'issue' && view.struct !== 'stale' && view.effect !== 'issue') {
    locks.improve = '需要先完成「结构检查」，或在「效果评估」中发现问题';
  }
  const stages: Record<SkillStageKey, SkillStageRecord> = {
    ...state.stages,
    struct: programChecks
      ? {
          ...state.stages.struct,
          checks: [
            ...programChecks,
            ...(state.stages.struct.checks ?? []).filter((c) => c.by === 'model'),
          ],
        }
      : state.stages.struct,
  };
  return {
    ...state,
    stages,
    hash: currentHash,
    view,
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

  /** 读取五阶段视图（含当前内容哈希、程序结构检查项、展示态与锁） */
  getView(target: string): SkillOptView {
    assertSkillTarget(target);
    const state = this.readState(target);
    const files = this.readFilesFn(target);
    const hash = computeSkillHash(files);
    const casesCount = state.stages.cases.cases?.length ?? 0;
    const programChecks = runSkillChecks({ files, casesCount });
    return deriveSkillOptView(state, hash, programChecks);
  }

  /** 列表页摘要（不抛错）：tokens、五阶段展示态、完成时间、结构模式 */
  summaryForRow(target: string): {
    tokens: number | null;
    stages: SkillStageView[];
    stageAt: (number | null)[];
    pattern?: SkillPattern;
  } {
    try {
      const files = this.readFilesFn(target);
      const tokens = skillBodyTokens(files);
      const state = this.readState(target);
      const hash = computeSkillHash(files);
      const v = deriveSkillOptView(state, hash);
      return {
        tokens,
        stages: SKILL_STAGES.map((k) => v.view[k]),
        stageAt: SKILL_STAGES.map((k) => state.stages[k].finishedAt ?? null),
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

  /** 面板操作：skip / reset / apply / discard */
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
          this.applySkillFiles(
            input.target,
            rec.improve.files,
            [`Skill 优化（改进正文 第 ${rec.improve.iteration} 轮）${rec.improve.note ? `：${rec.improve.note}` : ''}`],
          );
          rec.improve.decision = 'applied';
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
          this.applySkillFiles(input.target, [{ path: 'SKILL.md', before, after }], ['Skill 优化（触发评估更新 description）']);
          rec.trigger.decision = 'applied';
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
      default:
        throw new EvolveValidationError(`未知操作: ${String(input.action)}`);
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
      ...(userName !== null ? { proposalId: 'skill-opt-manual' } : {}),
    };
    // 面板「采用」为人工批准，自装 skill 不需要待审批卡片 id
    const manualApproved: ApprovalHook = () => true;
    return applyChanges(input, this.opts.issues, {
      changesDir: this.opts.changesDir,
      now: this.now,
      isApprovedProposal: manualApproved,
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
    const hash = computeSkillHash(files);
    const now = this.now();

    const next: SkillStageRecord = {
      ...prev,
      status: input.status,
      finishedAt: now,
      hash,
      summary: input.summary.trim(),
    };

    if (input.pattern) state.pattern = input.pattern;

    if (input.stage === 'struct') {
      const casesCount = state.stages.cases.cases?.length ?? 0;
      const programChecks = runSkillChecks({ files, casesCount });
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
      next.checks = [...programChecks, ...modelChecks];
    } else if (input.stage === 'cases' && input.cases !== undefined) {
      if (!Array.isArray(input.cases)) throw new EvolveValidationError('cases 必须是数组');
      next.cases = input.cases;
    } else if (input.stage === 'effect' && input.effect !== undefined) {
      next.effect = input.effect;
    } else if (input.stage === 'improve' && input.improve !== undefined) {
      if (!Array.isArray(input.improve.files)) throw new EvolveValidationError('improve.files 必须是数组');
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
      next.improve = {
        iteration: typeof input.improve.iteration === 'number' ? input.improve.iteration : 1,
        files: improveFiles,
        ...(typeof input.improve.note === 'string' && input.improve.note ? { note: input.improve.note } : {}),
        decision: 'pending',
      };
    } else if (input.stage === 'trigger' && input.trigger !== undefined) {
      next.trigger = {
        ...input.trigger,
        decision: input.trigger.decision ?? (input.trigger.descAfter ? 'pending' : undefined),
      };
    }

    state.stages[input.stage] = next;
    if (prev.sessionId) this.activeSessions.delete(prev.sessionId);

    this.appendHistory(state, {
      at: now,
      stage: input.stage,
      text: input.history?.text?.trim() || next.summary!,
      ...(input.history?.delta ? { delta: input.history.delta } : {}),
      ...(next.sessionId ? { sessionId: next.sessionId } : {}),
      ...(next.sessionCwd ? { sessionCwd: next.sessionCwd } : {}),
    });

    this.writeState(state);
    return this.getView(input.target);
  }
}
