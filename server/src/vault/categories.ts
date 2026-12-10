// 通用加密存储 vault 类别注册表（规格第六节）

export interface VaultCategory {
  /** 类别标识，如 '2fa.entry' */
  cat: string;
  /** 远端文件名（不带扩展名），多个类别可共用同一个文件 */
  file: string;
  /** 计算自然键（用于跨设备去重）；无自然键时省略或返回 null */
  naturalKey?(fields: Record<string, unknown>): string | null;
  /** 计数字段列表（按设备分桶取最大值，展示时求和） */
  counters?: readonly string[];
  /** 仅本机保存的字段列表（不进远端、不参与合并） */
  localFields?: readonly string[];
  /** 生成回收站展示用的可读标签（绝不包含秘密值） */
  label?(fields: Record<string, unknown>): string;
}

/** 规范化 Base32 字符串（用于 2fa.entry 自然键，不抛异常） */
function normBase32(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.toUpperCase().replace(/[\s=-]+/g, '');
}

const DEFAULT_CATEGORIES: readonly VaultCategory[] = [
  {
    cat: '2fa.entry',
    file: '2fa',
    naturalKey(fields) {
      const secret = normBase32(fields.secret);
      if (!secret) return null;
      const issuer = typeof fields.issuer === 'string' ? fields.issuer.trim().toLowerCase() : '';
      const account = typeof fields.account === 'string' ? fields.account.trim().toLowerCase() : '';
      return `${issuer}|${account}|${secret}`;
    },
    counters: ['uses'],
    label(fields) {
      const issuer = typeof fields.issuer === 'string' ? fields.issuer.trim() : '';
      const account = typeof fields.account === 'string' ? fields.account.trim() : '';
      if (issuer && account) return `${issuer} (${account})`;
      return issuer || account || '2FA 条目';
    },
  },
  {
    cat: '2fa.group',
    file: '2fa',
    label(fields) {
      return typeof fields.name === 'string' && fields.name.trim() ? fields.name.trim() : '2FA 分组';
    },
  },
  {
    cat: '2fa.tag',
    file: '2fa',
    label(fields) {
      return typeof fields.name === 'string' && fields.name.trim() ? fields.name.trim() : '2FA 标签';
    },
  },
  {
    cat: 'mail.account',
    file: 'mail',
    naturalKey(fields) {
      const email = typeof fields.email === 'string' ? fields.email.trim().toLowerCase() : '';
      return email || null;
    },
    localFields: ['proxy'],
    label(fields) {
      const email = typeof fields.email === 'string' ? fields.email.trim() : '';
      const label = typeof fields.label === 'string' ? fields.label.trim() : '';
      if (label && email && label !== email) return `${label} (${email})`;
      return email || label || '邮箱账号';
    },
  },
];

export class VaultCategoryRegistry {
  private readonly byCat = new Map<string, VaultCategory>();

  constructor(initial: readonly VaultCategory[] = DEFAULT_CATEGORIES) {
    for (const c of initial) {
      this.register(c);
    }
  }

  register(category: VaultCategory): void {
    this.byCat.set(category.cat, category);
  }

  get(cat: string): VaultCategory | undefined {
    return this.byCat.get(cat);
  }

  require(cat: string): VaultCategory {
    const c = this.byCat.get(cat);
    if (!c) throw new Error(`未注册的 vault 类别：${cat}`);
    return c;
  }

  all(): VaultCategory[] {
    return [...this.byCat.values()];
  }

  /** 返回所有已注册的远端文件名（去重、排序） */
  files(): string[] {
    const set = new Set<string>();
    for (const c of this.byCat.values()) set.add(c.file);
    return [...set].sort();
  }

  /** 返回属于指定远端文件的全部类别 */
  categoriesForFile(file: string): VaultCategory[] {
    return [...this.byCat.values()].filter((c) => c.file === file);
  }
}

export const defaultCategories = new VaultCategoryRegistry();
