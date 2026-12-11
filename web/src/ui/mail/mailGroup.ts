// 邮箱账号按服务商分组的纯函数：
// host.trim().toLowerCase() 匹配 presets；未命中且 authType === 'oauth-ms' 归 Outlook；其余归「自定义 IMAP」。
// 组顺序按 presets，自定义最后，空组不输出。
import type { MailAccount, MailPreset } from '@cosyee/shared';

export interface MailAccountGroup {
  id: string;
  name: string;
  accounts: MailAccount[];
}

const CUSTOM_ID = 'custom';
const CUSTOM_NAME = '自定义 IMAP';
const OUTLOOK_ID = 'outlook';
const OUTLOOK_NAME = 'Outlook / Hotmail';

/** 识别账号所属的服务商预设 id 与名称 */
export function matchMailProvider(
  account: Pick<MailAccount, 'host' | 'authType'>,
  presets: readonly MailPreset[],
): { id: string; name: string } {
  const host = account.host.trim().toLowerCase();
  if (host) {
    const hit = presets.find((p) => p.id !== CUSTOM_ID && p.host.trim().toLowerCase() === host);
    if (hit) return { id: hit.id, name: hit.name };
  }
  if (account.authType === 'oauth-ms') {
    const outlook = presets.find((p) => p.id === OUTLOOK_ID);
    return { id: OUTLOOK_ID, name: outlook?.name ?? OUTLOOK_NAME };
  }
  const custom = presets.find((p) => p.id === CUSTOM_ID);
  return { id: CUSTOM_ID, name: custom?.name ?? CUSTOM_NAME };
}

/** 按服务商分组：顺序跟随 presets，自定义 IMAP 排在最后，仅返回非空组 */
export function groupMailAccounts(
  accounts: readonly MailAccount[],
  presets: readonly MailPreset[],
): MailAccountGroup[] {
  if (accounts.length === 0) return [];
  const buckets = new Map<string, MailAccountGroup>();

  for (const a of accounts) {
    const { id, name } = matchMailProvider(a, presets);
    let g = buckets.get(id);
    if (!g) {
      g = { id, name, accounts: [] };
      buckets.set(id, g);
    }
    g.accounts.push(a);
  }

  const ordered: MailAccountGroup[] = [];
  const seen = new Set<string>();

  for (const p of presets) {
    if (p.id === CUSTOM_ID || seen.has(p.id)) continue;
    const g = buckets.get(p.id);
    if (g) {
      ordered.push(g);
      seen.add(p.id);
    }
  }

  // 若 presets 缺省 outlook 但有 oauth-ms 账号，放在自定义之前
  for (const [id, g] of buckets) {
    if (id !== CUSTOM_ID && !seen.has(id)) {
      ordered.push(g);
      seen.add(id);
    }
  }

  const customGroup = buckets.get(CUSTOM_ID);
  if (customGroup) ordered.push(customGroup);

  return ordered;
}
