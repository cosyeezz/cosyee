// 辅助模型统一配置：翻译、会话标题等宿主级辅助任务共用的配置协议。
// GET /api/auxiliary/config → AuxiliaryModelsState；POST /api/auxiliary/config 提交 AuxiliaryModelsConfig → AuxiliaryModelsState。
import type { SubagentRoute, SubagentRouteStep } from './protocol.ts';
import type { TranslateEngineStatus, TranslateLang } from './translate.ts';

export type AuxiliaryCapabilityId = 'translate' | 'title';
export const AUXILIARY_CAPABILITY_IDS: readonly AuxiliaryCapabilityId[] = ['translate', 'title'] as const;

export interface AuxiliaryCapabilityBase {
  route: SubagentRoute | null;
}

export interface AuxiliaryTranslateConfig extends AuxiliaryCapabilityBase {
  /** 常驻热进程（默认开）：配置好后预先启动并保持一个待命进程，请求毫秒级发出 */
  warm: boolean;
  /** 译成哪种语言（默认简体中文） */
  target: TranslateLang;
  /** 原文已经是 target 时改译成哪种语言（默认 English）；与 target 相同时视为 English */
  alt: TranslateLang;
}

export interface AuxiliaryTitleConfig extends AuxiliaryCapabilityBase {}

export interface AuxiliaryModelsConfig {
  translate: AuxiliaryTranslateConfig;
  title: AuxiliaryTitleConfig;
}

export const DEFAULT_AUXILIARY_TRANSLATE_CONFIG: AuxiliaryTranslateConfig = {
  route: null,
  warm: true,
  target: 'zh',
  alt: 'en',
};

export const DEFAULT_AUXILIARY_TITLE_CONFIG: AuxiliaryTitleConfig = {
  route: null,
};

export const DEFAULT_AUXILIARY_MODELS_CONFIG: AuxiliaryModelsConfig = {
  translate: DEFAULT_AUXILIARY_TRANSLATE_CONFIG,
  title: DEFAULT_AUXILIARY_TITLE_CONFIG,
};

export interface AuxiliaryTranslateRuntime {
  status: TranslateEngineStatus;
  error?: string;
  /** 实际使用的模型显示名（服务端解析默认模型后给出），未知不给 */
  modelLabel?: string;
}

export interface AuxiliaryModelsState {
  config: AuxiliaryModelsConfig;
  translate: AuxiliaryTranslateRuntime;
}

/** 深拷贝一条辅助模型路线（含 fallbacks 数组各项） */
export function copyAuxiliaryRoute(r: SubagentRoute | null): SubagentRoute | null {
  if (!r) return null;
  const fallbacks: SubagentRouteStep[] | undefined = r.fallbacks?.length
    ? r.fallbacks.map((step) => ({ ...step }))
    : undefined;
  return {
    backend: r.backend,
    group: r.group,
    ...(r.pinAccount !== undefined ? { pinAccount: r.pinAccount } : {}),
    model: r.model,
    effort: r.effort,
    ...(fallbacks ? { fallbacks } : {}),
  };
}

export function copyAuxiliaryTranslateConfig(c: AuxiliaryTranslateConfig): AuxiliaryTranslateConfig {
  return {
    route: copyAuxiliaryRoute(c.route),
    warm: c.warm,
    target: c.target,
    alt: c.alt,
  };
}

export function copyAuxiliaryTitleConfig(c: AuxiliaryTitleConfig): AuxiliaryTitleConfig {
  return {
    route: copyAuxiliaryRoute(c.route),
  };
}

export function copyAuxiliaryModelsConfig(c: AuxiliaryModelsConfig): AuxiliaryModelsConfig {
  return {
    translate: copyAuxiliaryTranslateConfig(c.translate),
    title: copyAuxiliaryTitleConfig(c.title),
  };
}
