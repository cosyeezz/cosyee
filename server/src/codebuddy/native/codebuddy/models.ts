import type { NativeModel, NativeThinkingLevel, NativeThinkingLevelMap } from "../contracts.js";
import { codeBuddyBuiltinModels } from "../../../engine/shared/gatewayModels.js";

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const identifier = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/.test(value);
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** Whitelist metadata only: remote endpoint, headers, credentials, prompts and price claims never propagate. */
export function parseCodeBuddyConfiguration(configuration: unknown, baseline: readonly NativeModel[] = codeBuddyBuiltinModels()): NativeModel[] {
  if (!record(configuration)) throw new Error("CodeBuddy 目录配置格式无效。");
  const result = new Map(baseline.map(model => [model.id, structuredClone(model)]));
  if (configuration.models !== undefined) {
    if (!Array.isArray(configuration.models) || configuration.models.length > 2000) throw new Error("CodeBuddy 模型目录格式无效。");
    const seen = new Set<string>();
    for (const entry of configuration.models) {
      if (!record(entry) || !identifier(entry.id) || seen.has(entry.id)) throw new Error("CodeBuddy 模型目录包含无效或重复标识。");
      seen.add(entry.id);
      const existing = result.get(entry.id);
      const model: NativeModel = existing ?? { id: entry.id, name: entry.id, input: ["text"], thinking: { supported: false } };
      if (typeof entry.name === "string" && entry.name.trim() && entry.name.length <= 256) model.name = entry.name;
      for (const [remote, domain] of [["maxInputTokens", "contextWindow"], ["maxOutputTokens", "maxOutputTokens"]] as const) {
        if (entry[remote] !== undefined) {
          if (!positive(entry[remote])) throw new Error("CodeBuddy 模型目录的限制无效。");
          model[domain] = entry[remote];
        }
      }
      if (typeof entry.supportsImages === "boolean") model.input = entry.supportsImages ? ["text", "image"] : ["text"];
      if (typeof entry.supportsReasoning === "boolean") {
        if (!entry.supportsReasoning) model.thinking = { supported: false };
        else if (!existing) {
          const effort = record(entry.reasoning) ? entry.reasoning.effort : undefined;
          // A declared default is evidence for that effort, not evidence for every level.
          const levels: NativeThinkingLevelMap = { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null };
          if (typeof effort === "string" && Object.hasOwn(levels, effort) && effort !== "off") levels[effort as NativeThinkingLevel] = effort;
          model.thinking = { supported: true, levels };
        } else model.thinking.supported = true;
      }
      // Pi needs both limits to represent a chat model: a usable output cap and a context
      // window for accounting. Entries without them are non-chat assets (image/video
      // generation), so they are skipped instead of failing the whole catalog refresh.
      if (!model.contextWindow || !model.maxOutputTokens) continue;
      result.set(model.id, model);
    }
  }
  const allowed = configuration.availableModels;
  if (allowed !== undefined && (!Array.isArray(allowed) || allowed.some(id => !identifier(id)))) throw new Error("CodeBuddy 可见模型配置无效。");
  // Empty list does not mean all denied. This is a client visibility filter, never authorization.
  const ids = Array.isArray(allowed) && allowed.length ? new Set(allowed) : undefined;
  return [...result.values()].filter(model => !ids || ids.has(model.id));
}
