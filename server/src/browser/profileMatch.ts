import type { KeepLoginItem, KeepLoginStatus } from '@cosyee/shared';
import { hostMatches } from './keepLoginCookies.js';
import { exactHostMatches, extractHost, getRegisteredHosts, normalizeSiteId } from './keepLoginRules.js';

const STALE_MS = 24 * 3_600_000;

export interface ProfileCandidate {
  profile: string;
  name: string;
  source: 'keepLogin' | 'tab';
  account?: string;
  status: KeepLoginStatus;
  reason?: string;
  loggedIn: boolean | null;
  confirmedAt?: number;
  manual?: boolean;
  strong: boolean;
}

interface MatchDeps {
  profiles: { id: string; name: string; running: boolean; url: string | null }[];
  keepLogin?: {
    listView(): Promise<Pick<
      KeepLoginItem,
      'profile' | 'url' | 'siteId' | 'account' | 'verifiedId' | 'status' | 'reason' | 'confirmedAt' | 'manual' | 'conflict' | 'cooldownUntil' | 'ruleForked'
    >[]>;
  };
  now?: () => number;
}

const sameSite = (a: string, b: string) => hostMatches(a, b) || hostMatches(b, a);

function itemMatchesHost(item: Pick<KeepLoginItem, 'url' | 'siteId'>, host: string): boolean {
  const itemHost = extractHost(item.url);
  if (itemHost && sameSite(itemHost, host)) return true;
  if (item.siteId && sameSite(item.siteId, host)) return true;
  const siteId = normalizeSiteId(item.siteId, item.url);
  const hosts = getRegisteredHosts(siteId, itemHost ? [itemHost] : []);
  if (hosts.some(h => exactHostMatches(host, h) || sameSite(h, host))) return true;
  return false;
}

export async function resolveProfilesForUrl(url: string, deps: MatchDeps, account?: string) {
  const { hostname: host } = new URL(url);
  const now = deps.now ? deps.now() : Date.now();
  const wanted = account?.trim().toLowerCase();
  const names = new Map(deps.profiles.map(p => [p.id, p.name]));
  const candidates: ProfileCandidate[] = [];

  const items = await deps.keepLogin?.listView() ?? [];
  for (const item of items) {
    if (!itemMatchesHost(item, host)) continue;
    const name = names.get(item.profile);
    if (name === undefined) continue;
    if (wanted && item.account.trim().toLowerCase() !== wanted && item.verifiedId?.trim().toLowerCase() !== wanted) {
      continue;
    }
    const fresh = item.confirmedAt !== undefined && now - item.confirmedAt <= STALE_MS;
    const inCooldown = item.cooldownUntil !== undefined && item.cooldownUntil > now;
    const strong = item.status === 'in'
      && !item.manual
      && !item.conflict
      && !item.ruleForked
      && !inCooldown
      && fresh;
    const loggedIn = item.status === 'in' ? true : (item.status === 'out' || item.status === 'mismatch') ? false : null;
    candidates.push({
      profile: item.profile,
      name,
      source: 'keepLogin',
      account: item.account || undefined,
      status: item.status,
      reason: item.reason,
      loggedIn,
      ...(item.confirmedAt !== undefined ? { confirmedAt: item.confirmedAt } : {}),
      ...(item.manual !== undefined ? { manual: item.manual } : {}),
      strong,
    });
  }

  for (const p of deps.profiles) {
    if (!wanted && p.running && p.url && URL.canParse(p.url) && sameSite(new URL(p.url).hostname, host)) {
      candidates.push({
        profile: p.id,
        name: p.name,
        source: 'tab',
        status: 'unknown',
        loggedIn: null,
        strong: false,
      });
    }
  }

  const strongCandidates = candidates.filter(c => c.strong);
  const strongProfiles = new Set(strongCandidates.map(c => c.profile));
  const recommended = strongCandidates.length === 1 && strongProfiles.size === 1
    ? strongCandidates[0]!.profile
    : null;
  return { host, candidates, recommended };
}

export function formatProfileMatch(result: Awaited<ReturnType<typeof resolveProfilesForUrl>>, locked: boolean, hint: boolean) {
  const { host, candidates, recommended } = result;
  const clean = (value: string) => value.replace(/[\x00-\x1f\x7f]/g, ' ');
  if (hint) {
    const c = recommended ? candidates.find(x => x.strong && x.profile === recommended && x.profile !== 'default') : undefined;
    return c ? `[profile] ${host} 在身份「${clean(c.name)}」(${c.profile}) 已登录；需要时加 --profile ${c.profile}\n` : '';
  }
  const lines = [`${host} 推荐身份：${recommended ?? '无'}`];
  for (const c of candidates) {
    const state = c.status === 'in'
      ? (c.manual ? '已登录(手动确认)' : '已登录')
      : c.status === 'out' ? '未登录'
      : c.status === 'mismatch' ? '账号不符'
      : c.status === 'error' ? '检查失败'
      : '未确认';
    lines.push(clean(`「${c.name}」(${c.profile}) ${c.source} ${state} ${c.account ?? ''} confirmedAt=${c.confirmedAt ?? '未知'}`));
  }
  if (!candidates.length) lines.push('无候选身份');
  if (locked) lines.push('隐私库已锁定或未启用');
  return lines.join('\n') + '\n';
}
