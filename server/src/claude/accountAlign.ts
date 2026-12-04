// 切换账号后让会话配置（模型 / 强度）跟上目标账号：
// 会话 config.model 可能是上一个账号专属的别名 / 自定义型号（如 CodeBuddy 映射里的 glm-5.2），
// 目标账号不认识它，界面显示的模型就和实际调用的不一致。这里是纯函数，Manager 负责取数据与写回。
import {
  MODEL_ALIASES,
  PRIMARY_MODELS,
  clampEffort,
  effortsFor,
  findModel,
  hasModelMapping,
  type ApiModelMap,
  type CliModel,
  type Effort,
  type SessionConfig,
} from '@cosyee/shared';

/** 目标账号的模型来源：api = API 接入账号（含 Kiro / CodeBuddy），models = 生效映射；订阅账号 api 为 false */
export interface AlignAccount {
  api: boolean;
  models?: ApiModelMap | null;
  /** 已缓存的 CLI 模型表（可选）：命中即视为可用，并用来夹取强度 */
  cliModels?: readonly CliModel[] | null;
}

export interface AlignSources {
  /** state.json accountConfigs[账号]：该账号上次使用的模型 / 强度 */
  remembered?: SessionConfig | null;
  /** 全局默认配置 */
  defaults?: SessionConfig | null;
}

const stripSuffix = (m: string): string => m.trim().replace(/\[[^\]]*\]$/, '');

/** 模型在该账号下是否可用（无法确定时偏向「可用」，不擅自改用户的选择） */
export function modelAvailable(model: string, acc: AlignAccount): boolean {
  const id = stripSuffix(model);
  if (!id) return false;
  if (acc.api) {
    const map = acc.models;
    if (!hasModelMapping(map)) return true; // 没配映射 = 原样发给服务商
    if ((MODEL_ALIASES as readonly string[]).includes(id)) return !!map!.alias?.[id as (typeof MODEL_ALIASES)[number]]?.id;
    if (map!.extra?.some((e) => e.id === id)) return true;
    return Object.values(map!.alias ?? {}).some((t) => t?.id === id);
  }
  // 订阅账号：内置别名 / claude-* 型号；第三方模型名（glm-*、deepseek-* …）不认识
  if (PRIMARY_MODELS.some((m) => m.id === id) || /^claude-/i.test(id)) return true;
  return !!findModel(model, acc.cliModels);
}

/** 目标账号第一个可用的模型：优先 sonnet（默认），其次按 opus / fable / haiku，再到自定义条目 */
export function firstAvailableModel(acc: AlignAccount): string {
  if (acc.api && hasModelMapping(acc.models)) {
    const map = acc.models!;
    if (map.alias?.sonnet?.id) return 'sonnet';
    for (const base of PRIMARY_MODELS) if (map.alias?.[base.id as (typeof MODEL_ALIASES)[number]]?.id) return base.id;
    const extra = map.extra?.find((e) => e.id);
    if (extra) return extra.id;
  }
  return 'sonnet';
}

/**
 * 把会话配置对齐到目标账号。当前模型可用 → 原样返回同一个对象；
 * 不可用 → 该账号的记忆配置 → 全局默认 → 第一个可用模型；强度夹取到所选模型支持的档位。
 * 保留 ultracode / permissionMode 等与账号无关的字段。
 */
export function alignSessionConfig(cfg: SessionConfig, acc: AlignAccount, src: AlignSources = {}): SessionConfig {
  if (modelAvailable(cfg.model, acc)) return cfg;
  const pick =
    [src.remembered, src.defaults].find((c): c is SessionConfig => !!c && modelAvailable(c.model, acc)) ?? null;
  const model = pick?.model ?? firstAvailableModel(acc);
  const effort: Effort = clampEffort(pick?.effort ?? cfg.effort, effortsFor(model, acc.cliModels));
  return { ...cfg, model, effort };
}
