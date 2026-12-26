// 账号弹层（AccountMenu）和统一管理面板共用的小工具与小组件。
import { useState, type CSSProperties } from 'react';
import type { AccountApiInfo, AccountEntry, AgyAccountEntry, CodeBuddyAccountEntry, CodexAccountEntry, DshAccountEntry, PiAccountEntry } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { avatarColor, avatarInitial } from './avatar';

/** API 账号显示的主机名（Base URL 为空 = 官方） */
export function apiHost(baseUrl: string): string {
  if (!baseUrl) return 'api.anthropic.com';
  try {
    return new URL(baseUrl).host || baseUrl;
  } catch {
    return baseUrl;
  }
}

/** API 账号的说明：按量计费 + 模型映射了几项（别名 + 自定义条目） */
export function apiMapNote(info: AccountApiInfo): string {
  const m = info.models;
  const n = Object.keys(m?.alias ?? {}).length + (m?.extra?.length ?? 0);
  return n ? `按量计费 · 已映射 ${n} 个模型` : '按量计费 · 未配置模型映射';
}

/** 标题：显示名，读不到时用备注名；都没有就叫「Claude 账号」（没登录的叫「未登录账号」） */
export function entryTitle(a: AccountEntry): string {
  return a.name ?? (a.label || (a.loggedIn ? 'Claude 账号' : '未登录账号'));
}

/** 副标题：备注名 · 需要登录；API 账号：主机名；Kiro 账号：邮箱（套餐另做成名字后面的小标签，见 planChip） */
export function entrySubtitle(a: AccountEntry): string {
  const parts: string[] = [];
  if (a.label && a.label !== entryTitle(a)) parts.push(a.label);
  if (a.api && !a.codebuddy) {
    const host = apiHost(a.api.baseUrl);
    if (host !== entryTitle(a)) parts.push(host);
  }
  if (a.kiro?.email && a.kiro.email !== entryTitle(a)) parts.push(a.kiro.email);
  if (!a.loggedIn) parts.push('需要登录');
  return parts.join(' · ');
}

const PLAN_LABELS: Record<string, string> = {
  plus: 'Plus',
  pro: 'Pro',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
  edu: 'Edu',
  free: 'Free',
  apikey: 'API Key',
  'api key': 'API Key',
  api_key: 'API Key',
};

/** 名字后面的套餐小标签：「Google AI Pro」→「Pro」，Codex 原始套餐名映射为标准写法；没有套餐返回 null */
export function planChip(plan: string | null | undefined): string | null {
  const s = (plan ?? '').replace(/^google\s+ai\s+/i, '').trim();
  if (!s) return null;
  return PLAN_LABELS[s.toLowerCase()] ?? s;
}

/** Codex 套餐标签：优先 planType / plan，API Key 账号无套餐时显示「API Key」 */
export function codexPlan(a: Pick<CodexAccountEntry, 'plan' | 'planType' | 'authMode'>): string | null {
  const chip = planChip(a.planType ?? a.plan);
  if (chip) return chip;
  if (a.authMode === 'apiKey') return 'API Key';
  return null;
}

/** Antigravity 标题：备注名 → 登录邮箱 → 「Antigravity 账号」 */
export function agyTitle(a: AgyAccountEntry): string {
  return a.label || a.email || 'Antigravity 账号';
}

/** Antigravity 副标题：N 个执行中 · 邮箱（标题是备注名时）· 需要登录 */
export function agySubtitle(a: AgyAccountEntry): string {
  const parts: string[] = [];
  if (a.running > 0) parts.push(`${a.running} 个执行中`);
  if (a.email && a.email !== agyTitle(a)) parts.push(a.email);
  if (a.loggedIn === false) parts.push('需要登录');
  return parts.join(' · ');
}

/** CodeBuddy 标题：备注名 → 昵称 → 「CodeBuddy 账号」 */
export function codebuddyTitle(a: CodeBuddyAccountEntry): string {
  return a.label || a.nickname || 'CodeBuddy 账号';
}

/** DeepSeek 标题：备注名 → 邮箱 / 手机号 → 「DeepSeek API Key」/「DeepSeek 账号」 */
export function dshTitle(a: DshAccountEntry): string {
  return a.label || a.email || (a.authMode === 'apiKey' ? 'DeepSeek API Key' : 'DeepSeek 账号');
}

/** Codex 标题：备注名 → 登录邮箱 → 默认账号「本机 Codex」 → 「Codex 账号」 */
export function codexTitle(a: CodexAccountEntry): string {
  return a.label || a.email || (a.isDefault ? '本机 Codex' : 'Codex 账号');
}

/** Codex 副标题：N 个执行中 · 邮箱（标题是备注名时）· API Key · 需要登录 / 正在检测 */
export function codexSubtitle(a: CodexAccountEntry): string {
  const parts: string[] = [];
  if (a.running > 0) parts.push(`${a.running} 个执行中`);
  if (a.email && a.email !== codexTitle(a)) parts.push(a.email);
  if (a.authMode === 'apiKey') parts.push('API Key');
  if (a.loggedIn === false) parts.push('需要登录');
  else if (a.loggedIn === null) parts.push('正在检测…');
  return parts.join(' · ');
}

/** 账号分类：claude.ai 订阅 / API Key / Kiro */
export type ClaudeKind = 'claude' | 'api' | 'kiro';
export const claudeKind = (a: AccountEntry): ClaudeKind => (a.api ? 'api' : a.kiro ? 'kiro' : 'claude');

/** 登录可用：已登录，且 claude.ai 订阅账号的登录没有过期 */
export function claudeUsable(a: AccountEntry, now: number): boolean {
  if (!a.loggedIn) return false;
  return !(claudeKind(a) === 'claude' && a.loginExpiresAt != null && a.loginExpiresAt <= now);
}

/**
 * 头像：名字首字母 + 由名字算出的渐变底色；没登录是虚线空圈。
 * imageUrl：有图时盖在首字母上（加载失败退回首字母）；dot：右下角红点（如保险箱同步连续失败）。
 */
export function Avatar({ title, loggedIn, size = 'md', imageUrl, dot }: { title: string; loggedIn: boolean; size?: 'xs' | 'sm' | 'md'; imageUrl?: string; dot?: boolean }) {
  const [broken, setBroken] = useState<string | null>(null);
  const showImg = loggedIn && !!imageUrl && broken !== imageUrl;
  return (
    <span
      className={`cz-sidebar__avatar cz-sidebar__avatar--${size}${loggedIn ? '' : ' cz-sidebar__avatar--empty'}${showImg ? ' has-img' : ''}`}
      style={loggedIn ? ({ '--av': avatarColor(title) } as CSSProperties) : undefined}
      aria-hidden="true"
    >
      {loggedIn ? avatarInitial(title) : '?'}
      {showImg && <img className="cz-sidebar__avatar-img" src={imageUrl} alt="" draggable={false} onError={() => setBroken(imageUrl!)} />}
      {dot && <span className="cz-sidebar__avatar-dot" />}
    </span>
  );
}

/** 名字后面的套餐小标签 */
export function PlanChip({ plan, tip = true }: { plan: string | null | undefined; tip?: boolean }) {
  const chip = planChip(plan);
  if (!chip) return null;
  return <span className="cz-acct-chip" title={tip ? plan ?? undefined : undefined}>{chip}</span>;
}

/** Kiro 账号凭据被 kiro.rs 停用时的红色问题标签文字；正常返回 null */
export function kiroIssue(a: AccountEntry): string | null {
  const c = a.kiro?.credential;
  return c === 'quota' ? '额度用完' : c === 'disabled' ? '已停用' : null;
}

/** 选中账号的标记：实心小圆里一个勾 */
export function ActiveMark() {
  return (
    <span className="cz-sidebar__acct-check" aria-hidden="true">
      <Icon name="check" size={10} />
    </span>
  );
}

/** Pi 套餐标签：订阅登录显示套餐，API Key / 自定义接口显示凭据类型 */
export function piPlan(a: Pick<PiAccountEntry, 'plan' | 'authType'>): string | null {
  if (a.authType === 'apiKey') return 'API Key';
  if (a.authType === 'custom') return '自定义接口';
  return a.plan ?? '订阅';
}

/** Pi 标题：备注名 → 登录邮箱 → 提供方名 */
export function piTitle(a: PiAccountEntry): string {
  return a.label || a.email || a.providerName || 'Pi 账号';
}

/** Pi 副标题：N 个执行中 · 提供方（标题不是提供方时）· 需要登录 */
export function piSubtitle(a: PiAccountEntry): string {
  const parts: string[] = [];
  if (a.running > 0) parts.push(`${a.running} 个执行中`);
  if (a.providerName && a.providerName !== piTitle(a)) parts.push(a.providerName);
  if (a.email && a.email !== piTitle(a)) parts.push(a.email);
  if (!a.loggedIn) parts.push('需要登录');
  return parts.join(' · ');
}
