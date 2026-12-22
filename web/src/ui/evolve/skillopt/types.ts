// Skill 优化五阶段共享类型、数据合并与辅助函数。
import { useEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import {
  SKILL_STAGES,
  type ContextSkill,
  type EvolveSkillRow,
  type SkillMode,
  type SkillPattern,
  type SkillStageKey,
  type SkillStageView,
} from '@cosyee/shared';
import { skillGroupOf, skillShortName } from '../../context/skillGrouping';

export type UiMode = 'on' | 'manual' | 'off';

export const STAGE_LIST: { key: SkillStageKey; label: string; short: string }[] = [
  { key: 'struct', label: '结构检查', short: '结构' },
  { key: 'cases', label: '准备用例', short: '用例' },
  { key: 'effect', label: '效果评估', short: '效果' },
  { key: 'improve', label: '改进正文', short: '改进' },
  { key: 'trigger', label: '触发评估', short: '触发' },
];

export const ST_TEXT: Record<SkillStageView, string> = {
  todo: '未做',
  run: '进行中',
  pass: '通过',
  issue: '有问题',
  skip: '已跳过',
  stale: '已过期',
};

export const RECHECK_TEXT = '已更新·待复评';

/** 去掉 frontmatter 取正文 */
export function stripFrontmatterBody(md: string): string {
  const m = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(md);
  return m ? md.slice(m[0].length) : md;
}

/** 按 Unicode 码点计数（与服务端 countChars 一致） */
export function codepointLen(s: string): number {
  return Array.from(s).length;
}

export const MODE_TEXT: Record<UiMode, string> = {
  on: '开',
  manual: '手动',
  off: '关',
};

const POLICY_MODE = { resident: '常驻', deferred: '按需', manual: '手动', disabled: '禁用' };
const POLICY_BLOCK = { global: '全局禁用', collision: '同名冲突', policy: '策略阻止' };

export function skillPolicyText(policy: NonNullable<ContextSkill['skillPolicy']>): string {
  return [
    `本范围：${POLICY_MODE[policy.mode]}`,
    policy.block && POLICY_BLOCK[policy.block],
    policy.override && `覆盖设置：${POLICY_MODE[policy.override]}`,
    !policy.block && policy.manualDefault && policy.global === 'on' && '共享技能默认仅手动',
    '可在能力管理中调整本范围',
  ].filter(Boolean).join(' · ');
}

export function toUiMode(m: SkillMode): UiMode {
  return m === 'user-invocable-only' ? 'manual' : m;
}

export function fromUiMode(m: UiMode): SkillMode {
  return m === 'manual' ? 'user-invocable-only' : m;
}

/** 合并后的 Skill 列表项（ContextUsage.skills + api.evolveSkills()） */
export interface MergedSkill {
  /** 唯一键：优先用 ctx.name，其次 row.target */
  id: string;
  /** 上下文 skill 名（如 cosyee:ui-design、quant-mastery、skill-creator:skill-creator）；纯 evolve 行推算得出 */
  name: string;
  /** 列表短名 */
  short: string;
  /** 对应的 evolve target（插件 / 项目 skill 没有时为 null） */
  target: string | null;
  source?: string | null;
  kind?: 'builtin' | 'user';
  isPlugin: boolean;
  isProject: boolean;
  /** 全局模式，供列表色点、三态开关和批量撤销使用；没有会话上下文时为 null */
  mode: SkillMode | null;
  /** SKILL.md token 估算：优先 row.tokens，其次 ctx.tokens */
  tokens: number | null;
  removable: boolean;
  onDisk: boolean;
  row: EvolveSkillRow | null;
  ctx: ContextSkill | null;
  /** 五阶段展示状态（用于列表小点与初始展示） */
  stages: SkillStageView[];
  stageAt: (number | null)[];
  staleBy?: Partial<Record<SkillStageKey, SkillStageKey>>;
  pattern?: SkillPattern;
}

const DEFAULT_STAGES: SkillStageView[] = ['todo', 'todo', 'todo', 'todo', 'todo'];
const DEFAULT_STAGE_AT: (number | null)[] = [null, null, null, null, null];

/** 由 evolve target 推算 ContextSkill.name */
export function contextNameOfTarget(target: string): string {
  if (target === 'evolve') return 'cosyee:evolve';
  if (target.startsWith('skill:cosyee:')) return target.slice('skill:'.length);
  if (target.startsWith('skill:user:')) return target.slice('skill:user:'.length);
  if (target.startsWith('skill:')) return target.slice('skill:'.length);
  return target;
}

/** 由 ContextSkill 推算可能的 evolve target */
export function targetOfContextSkill(s: ContextSkill): string | null {
  if (s.name.startsWith('cosyee:')) return `skill:${s.name}`;
  if (s.name.includes(':')) return null; // 插件 skill
  if (s.source === 'projectSettings') return null;
  return `skill:user:${s.name}`;
}

/** 按名字合并 ContextUsage.skills 与 api.evolveSkills() 行；无会话上下文时退回只用 evolve 行 */
export function mergeSkills(
  ctxSkills: readonly ContextSkill[] | undefined,
  evolveRows: readonly EvolveSkillRow[] | null,
): MergedSkill[] {
  const rowByName = new Map<string, EvolveSkillRow>();
  for (const r of evolveRows ?? []) {
    rowByName.set(contextNameOfTarget(r.target), r);
  }
  const usedTargets = new Set<string>();
  const out: MergedSkill[] = [];

  for (const ctx of ctxSkills ?? []) {
    const row = rowByName.get(ctx.name)
      ?? (ctx.name === 'cosyee:evolve' ? evolveRows?.find((r) => r.target === 'evolve') : undefined)
      ?? null;
    if (row) usedTargets.add(row.target);
    const grp = skillGroupOf(ctx);
    const isProject = ctx.source === 'projectSettings';
    const target = row?.target ?? targetOfContextSkill(ctx);
    out.push({
      id: ctx.name,
      name: ctx.name,
      short: skillShortName(ctx.name),
      target,
      source: ctx.source,
      kind: row?.kind ?? (grp.key === 'builtin' ? 'builtin' : grp.key === 'own' ? 'user' : undefined),
      isPlugin: grp.isPlugin,
      isProject,
      mode: ctx.skillPolicy?.global ?? ctx.mode,
      tokens: row?.tokens ?? ctx.tokens ?? null,
      removable: !!ctx.removable,
      onDisk: !!ctx.onDisk,
      row,
      ctx,
      stages: row?.stages && row.stages.length === SKILL_STAGES.length ? row.stages : DEFAULT_STAGES,
      stageAt: row?.stageAt && row.stageAt.length === SKILL_STAGES.length ? row.stageAt : DEFAULT_STAGE_AT,
      staleBy: row?.staleBy,
      pattern: row?.pattern,
    });
  }

  for (const row of evolveRows ?? []) {
    if (usedTargets.has(row.target)) continue;
    const name = contextNameOfTarget(row.target);
    out.push({
      id: row.target,
      name,
      short: row.name || skillShortName(name),
      target: row.target,
      kind: row.kind,
      isPlugin: false,
      isProject: false,
      mode: null,
      tokens: row.tokens ?? null,
      removable: false,
      onDisk: false,
      row,
      ctx: null,
      stages: row.stages && row.stages.length === SKILL_STAGES.length ? row.stages : DEFAULT_STAGES,
      stageAt: row.stageAt && row.stageAt.length === SKILL_STAGES.length ? row.stageAt : DEFAULT_STAGE_AT,
      staleBy: row.staleBy,
      pattern: row.pattern,
    });
  }

  return out;
}

/** 根据 initialTarget（可能是 target 或 ContextSkill.name）找到匹配的 MergedSkill.id */
export function matchSkillId(items: readonly MergedSkill[], target: string | null | undefined): string | null {
  if (!target) return null;
  const hit = items.find(
    (s) => s.id === target || s.target === target || s.name === target || contextNameOfTarget(target) === s.name,
  );
  return hit?.id ?? null;
}

export function fmtTok(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`;
}

export function tokOf(s: string): number {
  return Math.max(1, Math.round(s.length * 0.45));
}

export function fmtStageTime(ms: number | null | undefined): string | null {
  if (!ms || !Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const vars = (o: Record<string, string | number>) => o as CSSProperties;

export const spot = (e: PointerEvent<HTMLElement>) => {
  const r = e.currentTarget.getBoundingClientRect();
  e.currentTarget.style.setProperty('--spot-x', `${e.clientX - r.left}px`);
  e.currentTarget.style.setProperty('--spot-y', `${e.clientY - r.top}px`);
};

export function isReducedMotion(): boolean {
  if (typeof document === 'undefined') return true;
  if (document.documentElement.dataset.motion === 'reduce') return true;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }
  return false;
}

/** 数据唤醒：首次挂载 / key 变化时从 0 滚到目标值（easeOutCubic），之后改值从当前值平滑过渡 */
export function useCountUp(target: number, ms = 700): number {
  const [v, setV] = useState(() => (isReducedMotion() ? target : 0));
  const cur = useRef(isReducedMotion() ? target : 0);
  useEffect(() => {
    if (isReducedMotion() || typeof requestAnimationFrame === 'undefined') {
      cur.current = target;
      setV(target);
      return;
    }
    const from = cur.current;
    const t0 = performance.now();
    let raf = 0;
    const tick = (now: number) => {
      const p = Math.min(1, (now - t0) / ms);
      const x = from + (target - from) * (1 - (1 - p) ** 3);
      cur.current = x;
      setV(x);
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return v;
}

export function Num({ value, digits = 0 }: { value: number; digits?: number }): string {
  const v = useCountUp(value);
  return v.toFixed(digits);
}

export type DrawerState =
  | { kind: 'text'; title: string; sub: string; tok?: number; body: string }
  | { kind: 'session'; title: string; sub: string; sessionId: string; sessionCwd?: string }
  | null;
