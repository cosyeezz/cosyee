// 别名前缀人名生成：内置英文名与姓氏表，生成小写 first 或 first.last。
// 同步保留名与 Cloudflare 的保留前缀，并避开该域名已有前缀；随机函数可注入便于单测。

export const RESERVED_PREFIXES = ['postmaster', 'abuse', 'admin', 'hostmaster', 'webmaster', 'mailer-daemon', 'noreply'] as const;

const FIRST_NAMES = [
  'alice', 'amber', 'anna', 'arthur', 'avery', 'ben', 'blake', 'cara', 'chloe', 'clara',
  'daniel', 'david', 'diana', 'dylan', 'elena', 'ella', 'emily', 'eric', 'eva', 'felix',
  'fiona', 'gavin', 'grace', 'hannah', 'henry', 'hugo', 'iris', 'ivan', 'jade', 'james',
  'jane', 'jason', 'julia', 'kevin', 'laura', 'leo', 'liam', 'lily', 'lucas', 'lucy',
  'maria', 'mark', 'maya', 'milo', 'nina', 'noah', 'olivia', 'oscar', 'owen', 'paul',
  'rose', 'ryan', 'sam', 'sara', 'sophie', 'tom', 'vera', 'victor', 'wendy', 'zoe',
] as const;

const LAST_NAMES = [
  'adams', 'allen', 'baker', 'barnes', 'bell', 'brown', 'carter', 'clark', 'cooper', 'davis',
  'evans', 'fisher', 'foster', 'garcia', 'green', 'hall', 'harris', 'hayes', 'hill', 'hughes',
  'james', 'jones', 'king', 'lee', 'lewis', 'lopez', 'mason', 'miller', 'moore', 'morris',
  'murphy', 'nelson', 'oliver', 'parker', 'perez', 'porter', 'reed', 'russell', 'scott', 'smith',
  'stone', 'taylor', 'thomas', 'turner', 'walker', 'ward', 'watson', 'white', 'wilson', 'wright',
] as const;

export type RandomFn = () => number;

export interface GeneratePrefixOptions {
  /** 该域名已有前缀（小写或任意大小写） */
  existing?: Iterable<string>;
  /** 随机数函数，默认 Math.random；测试可注入固定序列 */
  random?: RandomFn;
  /** 尝试次数上限，超过后返回带数字后缀的候选 */
  attempts?: number;
}

const pick = <T>(list: readonly T[], random: RandomFn): T => list[Math.min(list.length - 1, Math.floor(random() * list.length))]!;

/** 前缀格式与保留名校验；返回错误文案，合法返回 null */
export function validatePrefix(prefix: string): string | null {
  const p = prefix.trim().toLowerCase();
  if (!p) return '请填写前缀';
  if (RESERVED_PREFIXES.includes(p as (typeof RESERVED_PREFIXES)[number])) return `「${p}」是系统保留前缀，请换一个`;
  if (!/^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/.test(p)) {
    return '前缀只能包含小写字母、数字和 . _ + -，且首尾须为字母或数字';
  }
  return null;
}

/**
 * 生成一个该域名尚未占用的前缀：先试 first 或 first.last（各约一半概率），
 * 撞上已有前缀或保留名就换一个新的；多次失败后追加两位数字。
 */
export function generatePrefix(existing: Iterable<string> = [], opts: Omit<GeneratePrefixOptions, 'existing'> = {}): string {
  const used = new Set<string>();
  for (const p of existing) used.add(String(p).trim().toLowerCase());
  for (const r of RESERVED_PREFIXES) used.add(r);
  const random = opts.random ?? Math.random;
  const attempts = opts.attempts ?? 80;
  for (let i = 0; i < attempts; i++) {
    const first = pick(FIRST_NAMES, random);
    const candidate = random() < 0.5 ? `${first}.${pick(LAST_NAMES, random)}` : first;
    if (!used.has(candidate)) return candidate;
  }
  for (let n = 1; n < 10_000; n++) {
    const base = `${pick(FIRST_NAMES, random)}.${pick(LAST_NAMES, random)}`;
    const candidate = `${base}${n}`;
    if (!used.has(candidate)) return candidate;
  }
  return `user.${Date.now()}`;
}
