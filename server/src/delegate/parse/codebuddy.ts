// CodeBuddy 模型列表解析。
import { DELEGATE_EFFORTS, type DelegateEffort } from '@cosyee/shared';
import type { Json } from '../../transcript.js';

/** 一个模型的原始信息（parseModels 的 raw） */
export interface CodeBuddyModel {
  id: string;
  name: string;
  /** 如 "x0.29 credits" */
  credits: string;
  efforts: DelegateEffort[];
  maxInputTokens: number | null;
}

/** CodeBuddy 只使用原有委托档位；persistent 是 Codex 专属，不作为它的模型选项 */
const EFFORT_SET = new Set<string>(DELEGATE_EFFORTS.filter((e) => e !== 'persistent'));

export function parseCodeBuddyModels(models: Json | undefined): CodeBuddyModel[] {
  const list: Json[] = Array.isArray(models?.availableModels) ? models.availableModels : [];
  const out: CodeBuddyModel[] = [];
  for (const m of list) {
    if (!m || typeof m.modelId !== 'string' || !m.modelId) continue;
    const meta = m._meta && typeof m._meta === 'object' ? m._meta : {};
    const efforts: DelegateEffort[] = [];
    for (const o of Array.isArray(meta.effortOptions) ? meta.effortOptions : []) {
      const v = typeof o?.value === 'string' ? o.value : '';
      if (EFFORT_SET.has(v) && !efforts.includes(v as DelegateEffort)) efforts.push(v as DelegateEffort);
    }
    efforts.sort((a, b) => DELEGATE_EFFORTS.indexOf(a) - DELEGATE_EFFORTS.indexOf(b));
    const credits = typeof m.description === 'string' ? m.description.trim().slice(0, 40) : '';
    out.push({
      id: m.modelId,
      name: typeof m.name === 'string' && m.name ? m.name : m.modelId,
      credits,
      // 只有一档的不让选（选了也等于默认）
      efforts: efforts.length > 1 ? efforts : [],
      maxInputTokens: typeof meta.maxInputTokens === 'number' && meta.maxInputTokens > 0 ? meta.maxInputTokens : null,
    });
  }
  return out;
}
