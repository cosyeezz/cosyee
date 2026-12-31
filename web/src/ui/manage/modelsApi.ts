import { MODEL_ALIASES, type ApiModelMap, type ModelAlias } from '@cosyee/shared';

// 仅修改显式编辑的角色，保留目标的显示名、上下文标记、额外模型和未来字段。
export function mergeAliases(source: ApiModelMap, edits: Partial<Record<ModelAlias, string>>): ApiModelMap {
  const alias = { ...source.alias };
  for (const key of MODEL_ALIASES) {
    const id = edits[key]?.trim();
    if (id === undefined) continue;
    if (id) alias[key] = { ...alias[key], id };
    else delete alias[key];
  }
  return { ...source, alias };
}
