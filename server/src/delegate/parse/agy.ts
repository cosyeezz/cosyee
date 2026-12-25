// Agy 的额度、上游错误与模型未就绪判断。
import { DEFAULT_ID } from '../../accounts/index.js';
import { type AcpAccountRef } from './acp.js';
import { parseHms } from '../quota.js';

/** agy 冷启动竞态：会话建立时模型配置为空，prompt 立即以文字报这个错 */
const MODEL_NOT_READY = /^(?:⚠️?\s*)?(?:failed to construct executor:\s*(?:unknown model key MODEL_PLACEHOLDER_M\d+:\s*model not found|plan model not specified\b.*)|plan model not specified)$/i;

export function agyModelNotReady(text: string): boolean {
  const lines = text.trim().split('\n').map(line => line.trim()).filter(Boolean);
  return lines.length > 0 && lines.every(line => MODEL_NOT_READY.test(line));
}

export function agyModelNotReadyPrefix(text: string): boolean {
  const start = text.trimStart().replace(/^⚠️?\s*/, '').slice(0, 'failed to construct executor'.length).toLowerCase();
  return ['failed to construct executor', 'plan model not specified'].some(
    prefix => prefix.startsWith(start) || start.startsWith(prefix),
  );
}

/**
 * 账号额度用完：agy 不报错，而是以 end_turn 回一句「⚠ Individual quota reached. … Resets in 3h36m4s.」；
 * Claude 等第三方模型的额度单独计算，用完时回「⚠ Third-party quota reached. Please switch to Gemini models … Resets in 4h32m15s.」
 */
const QUOTA_RE = /^\s*(?:⚠️?\s*)?Individual quota reached\b/i;
const THIRD_PARTY_QUOTA_RE = /^\s*(?:⚠️?\s*)?Third-party quota reached\b/i;
const RESETS_RE = /Resets in\s+([0-9hms ]+?)\s*\.?\s*$/i;

export function agyQuotaResetMs(response: string): number | null {
  const span = RESETS_RE.exec(response)?.[1];
  return span ? parseHms(span) : null;
}

/** 账号被封：同样以 end_turn 回一句「⚠ This service has been disabled in this account for violation of Terms of Service. …」 */
const DISABLED_RE = /^\s*(?:⚠️?\s*)?This service has been disabled in this account\b/i;

/** 回答只有额度提示 / 封号提示时的报错文案；都不是返回 null */
export function agyQuotaError(response: string, account: AcpAccountRef): string | null {
  const text = response.trim();
  const who = account.id === DEFAULT_ID ? 'Antigravity 账号' : `Antigravity 账号「${account.label || account.id}」`;
  if (DISABLED_RE.test(text)) return `${who}已被 Google 停用（违反服务条款）：请换一个账号，或按提示提交申诉`;
  const thirdParty = THIRD_PARTY_QUOTA_RE.test(text);
  if (!thirdParty && !QUOTA_RE.test(text)) return null;
  const resets = RESETS_RE.exec(text)?.[1]?.trim();
  const when = resets ? `，约 ${resets} 后重置` : '';
  if (thirdParty) return `${who}的 Claude 等第三方模型额度已用完${when}：请改用 Gemini 模型、换一个账号或稍后再试`;
  return `${who}额度已用完${when}：请换一个账号或稍后再试`;
}

/**
 * 上游接口传输错误：agy 同样不报错，而是以 end_turn 回一句「⚠ NOT_FOUND (code 404): Requested entity was not found.」，
 * 可能接在这一轮已输出的文字和工具调用之后；只认结尾这一行，原文交给失败分类决定重试还是换号。
 */
const UPSTREAM_ERROR_RE = /(?:^|\n)[ \t]*⚠️?[ \t]*([A-Z][A-Z_]+ \(code \d{3}\):[^\n]*)$/;

/** 回答以上游接口报错结尾时的报错文案；不是返回 null */
export function agyUpstreamError(response: string): string | null {
  const m = UPSTREAM_ERROR_RE.exec(response.trimEnd());
  return m ? `Antigravity 上游接口报错：${m[1]!.trim()}` : null;
}
