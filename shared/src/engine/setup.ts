/** 账号还不能运行时缺的那一项；按检查顺序排列，只报第一项 */
export const SETUP_NEEDS = ['engine', 'account', 'login', 'network', 'vm', 'install'] as const;
export type SetupNeed = (typeof SETUP_NEEDS)[number];

export interface SetupIssue {
  need: SetupNeed;
  /** 引擎类型；引擎整体打不开时可能为空串 */
  type: string;
  accountId?: string;
}

/** 校验并只取已知字段，读档和跨机数据都经过这里 */
export function parseSetupIssue(value: unknown): SetupIssue | undefined {
  const v = value as Partial<SetupIssue> | null | undefined;
  if (!v || typeof v !== 'object' || typeof v.type !== 'string' || !SETUP_NEEDS.includes(v.need as SetupNeed)) return;
  return { need: v.need as SetupNeed, type: v.type, ...(typeof v.accountId === 'string' && v.accountId ? { accountId: v.accountId } : {}) };
}

/** 从引擎错误里取“缺什么”，兼容抛出的 EngineFault 和序列化后的 EngineError */
export function setupIssueOf(error: unknown): SetupIssue | undefined {
  if (!error || typeof error !== 'object') return;
  const e = error as { detail?: { setup?: unknown }; error?: { detail?: { setup?: unknown } } };
  return parseSetupIssue(e.error?.detail?.setup ?? e.detail?.setup);
}
