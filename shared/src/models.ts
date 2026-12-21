import { type ApiModelMap, type CliModel, type Effort, MODEL_ALIASES } from './protocol.ts';

export interface ModelOption {
  /** 传给 --model 的值 */
  id: string;
  label: string;
  /** 菜单快捷键 1–4 */
  key?: string;
  isDefault?: boolean;
  /** 例如「包含至 November 16」 */
  note?: string;
  /** 映射过的别名实际请求的模型 id（菜单里复制用）；其他条目不填，id 本身就是模型名 */
  target?: string;
}

/** 模型菜单的常用 4 项 */
export const PRIMARY_MODELS: ModelOption[] = [
  { id: 'opus', label: 'Opus 5.5', key: '1' },
  { id: 'sonnet', label: 'Sonnet 5.5', key: '2', isDefault: true },
  { id: 'fable', label: 'Fable 5.2', key: '3', note: '包含至 November 16' },
  { id: 'haiku', label: 'Haiku 5.5', key: '4' },
];

/** 「更多模型」子菜单 */
export const MORE_MODELS: ModelOption[] = [
  { id: 'claude-fable-5-1', label: 'Fable 5.1', note: '包含至 November 16' },
  { id: 'claude-haiku-4-5', label: 'Haiku 4.5' },
  { id: 'claude-sonnet-5', label: 'Sonnet 5' },
  { id: 'claude-opus-5', label: 'Opus 5' },
  { id: 'claude-fable-5', label: 'Fable 5', note: '包含至 November 16' },
  { id: 'claude-opus-4-8', label: 'Opus 4.8' },
  { id: 'claude-opus-4-7', label: 'Opus 4.7' },
  { id: 'claude-opus-4-6', label: 'Opus 4.6' },
  { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
];

export const EFFORTS: { id: Effort; label: string; badge?: string; info?: boolean }[] = [
  { id: 'low', label: '低' },
  { id: 'medium', label: '中等', badge: '推荐' },
  { id: 'high', label: '高' },
  { id: 'xhigh', label: '超高' },
  { id: 'max', label: '最高', info: true },
];

export const EFFORT_HINT = '投入程度越高，回复越详尽，但耗时越长，且会更快消耗您的使用限额。';

/**
 * 把会话记录里的完整模型 id（claude-sonnet-5-5-20260101 / claude-opus-4-8 …）归一成菜单里的 id：
 * 精确命中菜单项 → 原样；菜单项 id + 日期后缀 → 该菜单项；否则按系列关键字落到 opus / sonnet / fable / haiku；
 * 都不是（含 <synthetic>）返回 undefined。
 */
export function canonicalModel(raw: string | undefined | null): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const id = raw.trim().toLowerCase().replace(/\[[^\]]*\]$/, '');
  if (!id || id.startsWith('<')) return undefined;
  const all = [...PRIMARY_MODELS, ...MORE_MODELS];
  const exact = all.find((m) => m.id === id);
  if (exact) return exact.id;
  const dated = all.find((m) => id.startsWith(m.id + '-') && /^\d{8}$/.test(id.slice(m.id.length + 1)));
  if (dated) return dated.id;
  const fam = PRIMARY_MODELS.find((m) => id.includes(m.id));
  return fam?.id;
}

export function modelLabel(id: string | undefined): string {
  if (!id) return '';
  const all = [...PRIMARY_MODELS, ...MORE_MODELS];
  return all.find((m) => m.id === id)?.label ?? id;
}

/**
 * 完整的 Claude 模型 id → 显示名：内置表里有的用内置名；claude-sonnet-4.5（Kiro 的点号写法）、
 * claude-sonnet-4-5、claude-haiku-4-5-20251001 拼成「Sonnet 4.5」；其它（第三方模型名）原样返回。
 */
export function claudeModelDisplayName(id: string): string {
  const known = modelLabel(id);
  if (known !== id) return known;
  const m = /^claude-(opus|sonnet|fable|haiku)-(\d+)(?:[.-](\d{1,2}))?(?:-\d{8})?$/i.exec(id.trim());
  if (!m) return id;
  const fam = m[1]!.toLowerCase();
  return `${fam[0]!.toUpperCase()}${fam.slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
}

/** 映射表里有没有任何一项能进菜单（四个别名 + 自定义条目）。false = 不介入菜单 */
export function hasModelMapping(map: ApiModelMap | undefined | null): boolean {
  if (!map) return false;
  if (MODEL_ALIASES.some((a) => map.alias?.[a]?.id)) return true;
  return !!map.extra?.some((e) => e.id);
}

/**
 * 配了映射的 API 账号的菜单项：只列配过的别名（显示名用映射里的 label，没填就用别名的标准名），
 * 快捷键沿用 PRIMARY_MODELS 的 1–4。传给 --model 的仍是别名本身，由 CLI 按环境变量换成实际模型。
 */
export function mappedPrimaryModels(map: ApiModelMap): ModelOption[] {
  const out: ModelOption[] = [];
  for (const base of PRIMARY_MODELS) {
    const t = map.alias?.[base.id as (typeof MODEL_ALIASES)[number]];
    if (!t?.id) continue;
    out.push({
      id: base.id,
      label: t.label?.trim() || base.label,
      key: base.key,
      isDefault: base.isDefault,
      note: t.m1 ? '1M 上下文' : undefined,
    });
  }
  return out;
}

/** 映射里 extra 的条目（「自定义模型」子菜单的后半段），id 直接当 --model 的值 */
export function mappedExtraModels(map: ApiModelMap): ModelOption[] {
  return (map.extra ?? [])
    .filter((e) => e.id)
    .map((e) => ({ id: e.id, label: e.label?.trim() || e.id, note: e.m1 ? '1M 上下文' : undefined }));
}

/**
 * 配了映射的 API 账号的「自定义模型」子菜单：映射里的全部模型。先列配过的别名（--model 仍传别名，
 * 显示名默认是实际模型 id，target 记实际模型），再列 extra 里的条目（跳过和别名重复的）。
 * extra 为空时返回空数组：别名都已在常用项里，不再单开一个子菜单重复列一遍。
 */
export function mappedMenuModels(map: ApiModelMap): ModelOption[] {
  const extra = mappedExtraModels(map);
  if (!extra.length) return [];
  const out: ModelOption[] = [];
  const seen = new Set<string>();
  for (const base of PRIMARY_MODELS) {
    const t = map.alias?.[base.id as (typeof MODEL_ALIASES)[number]];
    if (!t?.id) continue;
    out.push({ id: base.id, label: t.label?.trim() || t.id, target: t.id, note: t.m1 ? '1M 上下文' : undefined });
    seen.add(base.id).add(t.id);
  }
  return [...out, ...extra.filter((e) => !seen.has(e.id))];
}

/** 菜单里某个 id 的显示名：先查映射表，再退回内置表 */
export function modelLabelFor(id: string | undefined, map: ApiModelMap | undefined | null): string {
  if (!id) return '';
  if (map) {
    const alias = MODEL_ALIASES.find((a) => a === id);
    const t = alias ? map.alias?.[alias] : map.extra?.find((e) => e.id === id);
    if (t?.label?.trim()) return t.label.trim();
    if (t && !alias) return t.id;
  }
  return modelLabel(id);
}

// ───────────── CLI 报告的模型列表（GET /api/models）驱动菜单 ─────────────

/** 常用项里别名的顺序；热键 1–4 按这个顺序分给列表里实际有的别名 */
export const ALIAS_ORDER = ['opus', 'sonnet', 'fable', 'haiku'] as const;

const ALL_EFFORTS: Effort[] = EFFORTS.map((e) => e.id);
/** 动态档位的强弱顺序（与 Pi 的档位表一致，含 none/minimal/ultra）；仅用于非精确值回落 */
const DYNAMIC_EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;

/** 兼容 CliModel（Claude CLI）与 /api/engines 动态模型（引擎模型可能带默认标记） */
export type ModelListItem = CliModel & {
  isDefault?: boolean;
};

export interface ModelEffortOption {
  id: string;
  label: string;
  badge?: string;
  info?: boolean;
  /** effortDescriptions 里的说明文字（仅悬停提示，也用作未支持项的原因） */
  description?: string;
  disabled?: boolean;
  reason?: string;
}

export const PI_EFFORT_UNSUPPORTED = '当前 pi 不支持该档位';

/** 强度悬停提示：禁用项同时给中文原因与原始详细描述，可用项只给详细描述 */
export function modelEffortTooltip(option: ModelEffortOption): string | undefined {
  const description = option.description?.trim();
  if (option.disabled) {
    return description && description !== PI_EFFORT_UNSUPPORTED
      ? `${PI_EFFORT_UNSUPPORTED} · ${description}`
      : PI_EFFORT_UNSUPPORTED;
  }
  return description || undefined;
}

/** Pi 的 off 统一用 none；其它档位保留原名 */
export function normalizeEffortId(id: string): string {
  const v = typeof id === 'string' ? id.trim() : '';
  return v.toLowerCase() === 'off' ? 'none' : v;
}

/** Pi 档位的简短中文名；其他已知档位沿用既有名称，未知值原样返回 */
const PI_EFFORT_LABELS: Record<string, string> = {
  none: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中等',
  high: '高',
  xhigh: '超高',
  max: '最大',
  ultra: '极致',
  persistent: '持续',
  default: '默认',
};

export function piEffortLabel(id: string): string {
  const normalized = normalizeEffortId(id);
  return PI_EFFORT_LABELS[normalized] ?? normalized;
}

/** 归一化并去重，保留服务端顺序；非数组返回 undefined（缺失） */
export function normalizeEffortList(list: readonly string[] | null | undefined): string[] | undefined {
  if (!Array.isArray(list)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const id = normalizeEffortId(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function effortDescriptionLookup(meta: ModelListItem | null | undefined, id: string): string | undefined {
  const map = meta?.effortDescriptions;
  if (!map) return undefined;
  for (const key of id === 'none' ? ['none', 'off'] : [id]) {
    const v = map[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

export function effortDescriptionFor(model: ModelListItem | null | undefined, id: string): string | undefined {
  return effortDescriptionLookup(model, normalizeEffortId(id));
}

/** 模型的可用/未支持档位（都已 off→none 归一；未支持项不算可用） */
export function modelEffortLists(model: ModelListItem | null | undefined): { supported: string[]; unsupported: string[] } | undefined {
  if (!model) return undefined;
  const supportedRaw = normalizeEffortList(model.efforts) ?? [];
  const unsupportedRaw = normalizeEffortList(model.unsupportedEfforts) ?? [];
  const blocked = new Set(unsupportedRaw);
  return {
    supported: supportedRaw.filter((id) => !blocked.has(id)),
    unsupported: unsupportedRaw,
  };
}

/** 强度选项：先按返回顺序列可用项，再列服务端明确返回的未支持项（disabled + 原因） */
export function modelEffortOptions(model: ModelListItem | null | undefined): ModelEffortOption[] {
  const lists = modelEffortLists(model);
  if (!lists) return [];
  const option = (id: string, unsupported: boolean): ModelEffortOption => {
    const builtin = EFFORTS.find((e) => e.id === id);
    const description = effortDescriptionFor(model, id);
    const out: ModelEffortOption = { id, label: piEffortLabel(id) };
    if (builtin?.badge) out.badge = builtin.badge;
    if (builtin?.info) out.info = builtin.info;
    if (description) out.description = description;
    if (unsupported) {
      out.disabled = true;
      out.reason = PI_EFFORT_UNSUPPORTED;
    }
    return out;
  };
  const raw = normalizeEffortList(model?.efforts) ?? [];
  const blocked = new Set(lists.unsupported);
  const entries: { id: string; unsupported: boolean }[] = [];
  const seen = new Set<string>();
  for (const id of raw) {
    if (seen.has(id)) continue;
    seen.add(id);
    entries.push({ id, unsupported: blocked.has(id) });
  }
  for (const id of lists.unsupported) {
    if (seen.has(id)) continue;
    seen.add(id);
    entries.push({ id, unsupported: true });
  }
  return entries.map(({ id, unsupported }) => option(id, unsupported));
}

/** 模型声明的默认强度（仅当它在可用档位里时有效） */
export function validDefaultEffort(model: ModelListItem | null | undefined): string | undefined {
  if (!model || typeof model.defaultEffort !== 'string') return undefined;
  const def = normalizeEffortId(model.defaultEffort);
  if (!def) return undefined;
  const unsupported = new Set(normalizeEffortList(model.unsupportedEfforts) ?? []);
  if (unsupported.has(def)) return undefined;
  if (!Array.isArray(model.efforts)) return def;
  const lists = modelEffortLists(model);
  return def && lists?.supported.includes(def) ? def : undefined;
}

/**
 * 动态模型的强度适配：当前值仍可用（任意字符串）则原样保留；
 * 否则优先模型 defaultEffort；再按内置档位顺序找最近档；都不行取返回的第一个可用档。
 * 模型没有可用档位时保留当前值（与旧行为一致，不伪造档位）。
 */
export function fitEffortForModel(
  current: string | null | undefined,
  model: ModelListItem | null | undefined,
  fallback?: string | null,
  emptyEffort?: string,
): string | undefined {
  const cur = typeof current === 'string' && current.trim() ? normalizeEffortId(current) : undefined;
  const fb = typeof fallback === 'string' && fallback.trim() ? normalizeEffortId(fallback) : undefined;
  if (model && Array.isArray(model.efforts)) {
    const declared = normalizeEffortList(model.efforts) ?? [];
    if (!declared.length && emptyEffort) return normalizeEffortId(emptyEffort);
  }
  if (model && !Array.isArray(model.efforts)) {
    const unsupported = new Set(normalizeEffortList(model.unsupportedEfforts) ?? []);
    if (cur && !unsupported.has(cur)) return cur;
    const def = validDefaultEffort(model);
    if (def) return def;
    if (fb && !unsupported.has(fb)) return fb;
    if (!unsupported.has('medium')) return 'medium';
    if (!unsupported.has('none')) return 'none';
    return 'none';
  }
  const lists = modelEffortLists(model);
  if (!model || !lists) return cur ?? fb;
  const { supported } = lists;
  if (!supported.length) return cur ?? fb;
  if (cur && supported.includes(cur)) return cur;
  const def = validDefaultEffort(model);
  if (def) return def;
  const nearest = (want: string | undefined): string | undefined => {
    if (!want) return undefined;
    const i = DYNAMIC_EFFORT_ORDER.indexOf(want as (typeof DYNAMIC_EFFORT_ORDER)[number]);
    if (i < 0) return undefined;
    for (let j = i - 1; j >= 0; j--) if (supported.includes(DYNAMIC_EFFORT_ORDER[j]!)) return DYNAMIC_EFFORT_ORDER[j]!;
    for (let j = i + 1; j < DYNAMIC_EFFORT_ORDER.length; j++) if (supported.includes(DYNAMIC_EFFORT_ORDER[j]!)) return DYNAMIC_EFFORT_ORDER[j]!;
    return undefined;
  };
  if (cur) return nearest(cur) ?? supported[0]!;
  if (fb) {
    if (supported.includes(fb)) return fb;
    const near = nearest(fb);
    if (near) return near;
  }
  return supported.includes('medium') ? 'medium' : nearest('medium') ?? supported[0]!;
}

/** 内置表里同 id 的备注（如 Fable 的「包含至 November 16」）；CLI 的 description 是英文营销文案，不用 */
function builtinNote(id: string): string | undefined {
  const c = canonicalModel(id);
  return c && [...PRIMARY_MODELS, ...MORE_MODELS].find((m) => m.id === c && (c === id || id.startsWith(c + '-')))?.note;
}

/**
 * CLI 条目的显示名。第三方 Base URL 下别名的 displayName 只有「Opus」，版本写在 description 开头
 * （「Opus 5.5 · Best for … · $4/$20 per Mtok」），这时取 description 的第一段。
 */
export function cliModelLabel(m: ModelListItem): string {
  const head = m.description?.split(' · ')[0]?.trim();
  if (head && head.length <= 40 && head !== m.displayName && head.toLowerCase().startsWith(m.displayName.toLowerCase() + ' ')) return head;
  return m.displayName;
}

const stripSuffix = (s: string) => s.trim().toLowerCase().replace(/\[[^\]]*\]$/, '');
const isDated = (long: string, short: string) => long.startsWith(short + '-') && /^\d{8}$/.test(long.slice(short.length + 1));

/**
 * 会话里的模型 id 对应列表里哪一项：value 精确 → 带 / 不带日期后缀 → resolvedModel → canonicalModel 归一。
 * 用于勾选与显示名（会话记录里是 claude-haiku-4-5-20251001，旧设置里可能是 claude-haiku-4-5）。
 */
export function findModel(id: string | undefined | null, list: readonly ModelListItem[] | null | undefined): ModelListItem | undefined {
  if (!id || !list?.length) return undefined;
  const exact = list.find((m) => m.value === id);
  if (exact) return exact;
  const k = stripSuffix(id);
  return (
    list.find((m) => { const v = m.value.toLowerCase(); return v === k || isDated(v, k) || isDated(k, v); }) ??
    list.find((m) => m.resolvedModel && stripSuffix(m.resolvedModel) === k) ??
    (() => { const c = canonicalModel(id); return c ? list.find((m) => m.value === c) : undefined; })()
  );
}

/** 某个模型支持的思考强度：null = 不支持强度；列表没拉到 / 不在列表里（自定义条目）= 全部 5 档 */
export function effortsFor(id: string | undefined | null, list: readonly CliModel[] | null | undefined): Effort[] | null;
export function effortsFor(id: string | undefined | null, list: readonly ModelListItem[] | null | undefined): string[] | null;
export function effortsFor(id: string | undefined | null, list: readonly ModelListItem[] | null | undefined): string[] | null {
  if (!list?.length) return ALL_EFFORTS;
  const m = findModel(id, list);
  if (!m) return ALL_EFFORTS;
  return m.efforts?.length ? [...m.efforts] : null;
}

/** 强度不在支持范围内时落到最接近的档位：先往低找，找不到再往高；不支持强度时原样保留（切回来还能用） */
export function clampEffort(effort: Effort, levels: readonly string[] | null): Effort {
  if (!levels?.length || levels.includes(effort)) return effort;
  const i = ALL_EFFORTS.indexOf(effort);
  for (let j = i - 1; j >= 0; j--) if (levels.includes(ALL_EFFORTS[j]!)) return ALL_EFFORTS[j]!;
  for (let j = i + 1; j < ALL_EFFORTS.length; j++) if (levels.includes(ALL_EFFORTS[j]!)) return ALL_EFFORTS[j]!;
  return levels[0] as Effort;
}

export interface MenuModels {
  /** 常用项（带热键） */
  primary: ModelOption[];
  /** 二级子菜单 */
  more: ModelOption[];
  moreLabel: string;
}

/**
 * 模型菜单的条目。
 * - list 为 null（没拉到）：退回内置表 / 映射表，与原来完全一致。
 * - 没配映射：常用项 = 列表里的别名，其余条目进「更多模型」。
 * - 配了映射（API 账号）：常用项只留映射过的别名（显示名：映射的 label → CLI displayName），
 *   「自定义模型」= 映射里的全部模型（别名 + 自定义条目，见 mappedMenuModels）；
 *   CLI 的其余条目不列（第三方网关不认 Claude 全名）。
 */
export function menuModels(list: readonly ModelListItem[] | null | undefined, map: ApiModelMap | null | undefined): MenuModels {
  const mapped = hasModelMapping(map);
  if (!list?.length) {
    return mapped
      ? { primary: mappedPrimaryModels(map!), more: mappedMenuModels(map!), moreLabel: '自定义模型' }
      : { primary: PRIMARY_MODELS, more: MORE_MODELS, moreLabel: '更多模型' };
  }
  const primary: ModelOption[] = [];
  const add = (o: Omit<ModelOption, 'key'>) => primary.push({ ...o, key: String(primary.length + 1) });
  if (mapped) {
    const byId = new Map(mappedPrimaryModels(map!).map((o) => [o.id, o]));
    for (const a of ALIAS_ORDER) {
      const o = byId.get(a);
      if (!o) continue;
      const m = list.find((x) => x.value === a);
      const label = map!.alias?.[a]?.label?.trim() || (m ? cliModelLabel(m) : o.label);
      add({ id: a, label, isDefault: o.isDefault, note: o.note });
    }
    return { primary, more: mappedMenuModels(map!), moreLabel: '自定义模型' };
  }
  const aliases = new Set<string>(ALIAS_ORDER);
  for (const a of ALIAS_ORDER) {
    const m = list.find((x) => x.value === a);
    if (m) add({ id: a, label: cliModelLabel(m), isDefault: a === 'sonnet' || undefined, note: builtinNote(a) });
  }
  const more = list
    .filter((m) => !aliases.has(m.value))
    .map((m): ModelOption => ({ id: m.value, label: cliModelLabel(m), note: builtinNote(m.value) }));
  return { primary, more, moreLabel: '更多模型' };
}

/** 菜单 / 触发按钮上某个 id 的显示名：映射里写的显示名 → 映射的自定义条目 → CLI 列表 → 内置表 */
export function menuModelLabel(id: string | undefined, list: readonly ModelListItem[] | null | undefined, map: ApiModelMap | null | undefined): string {
  if (!id) return '';
  if (map && hasModelMapping(map)) {
    const alias = MODEL_ALIASES.find((a) => a === id);
    const t = alias ? map.alias?.[alias] : map.extra?.find((e) => e.id === id);
    if (t?.label?.trim()) return t.label.trim();
    if (t && !alias) return t.id;
    if (t && !list?.length) return modelLabel(id);
  }
  const m = findModel(id, list);
  return m ? cliModelLabel(m) : modelLabel(id);
}
