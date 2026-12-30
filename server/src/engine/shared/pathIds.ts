/**
 * cwd -> ~/.claude/projects 下的目录名：每个非 ASCII 字母数字字符各换成一个 `-`。
 * 有损且不可逆（见 spike/FINDINGS2.md B2 §1）。
 */
export function encodeCwd(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

/**
 * 编码候选：原样、盘符大写、盘符小写（Windows 盘符大小写可能不同）。
 * NTFS 默认大小写不敏感，多数情况下第一个就命中；这里保留候选以防在大小写敏感的文件系统上。
 */
export function encodeCwdCandidates(cwd: string): string[] {
  const base = encodeCwd(cwd);
  const out = [base];
  if (/^[A-Za-z]/.test(base)) {
    const up = base[0]!.toUpperCase() + base.slice(1);
    const lo = base[0]!.toLowerCase() + base.slice(1);
    for (const v of [up, lo]) if (!out.includes(v)) out.push(v);
  }
  return out;
}

/** 校验会话 ID / tool_use id：只允许安全字符，防路径穿越。 */
export function isSafeId(s: unknown): s is string {
  return typeof s === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(s);
}

/** 合法会话编号也可能是 constructor 等原型属性名，只认持久表自身的记录。 */
export function sessionEntry<T>(table: Readonly<Record<string, T>> | undefined, id: string): T | undefined {
  return table && Object.hasOwn(table, id) ? table[id] : undefined;
}

/** 兼容旧的普通对象表；__proto__ 必须写成可枚举的数据属性。 */
export function setSessionEntry<T>(table: Record<string, T>, id: string, value: T): void {
  Object.defineProperty(table, id, { value, enumerable: true, configurable: true, writable: true });
}

/** 会话 UUID（Claude Code 的会话记录文件名）。永久删除前用它做严格校验。 */
export function isSessionUuid(s: unknown): s is string {
  return typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}
