import type { KeepLoginItem } from '@cosyee/shared';
import { extractLoginHost } from '../vault/types.js';
import { hostMatches } from './keepLoginCookies.js';
import type { LoginStateResult } from './loginState.js';
import { SOCIAL_SITES } from './sites.js';

export interface ProfileCandidate {
  profile: string;
  name: string;
  source: 'keepLogin' | 'social' | 'vault' | 'tab';
  account?: string;
  loggedIn: boolean | null;
  lastCheckAt?: number;
  strong: boolean;
}

interface MatchDeps {
  profiles: { id: string; name: string; running: boolean; url: string | null }[];
  keepLogin?: { listView(): Promise<Pick<KeepLoginItem, 'profile' | 'expectHost' | 'account' | 'lastResult' | 'lastCheckAt' | 'socialLoggedIn'>[]> };
  loginStates?: (profile: string) => Promise<LoginStateResult>;
  vault?: { isEnabled(): boolean; isLocked(): boolean; listItems(filter: { type: 'login' }): { params: Record<string, unknown> }[] };
}

/** 任一方是另一方的子域即视为同站（expectHost 常为裸域，网址常带 www.） */
const sameSite = (a: string, b: string) => hostMatches(a, b) || hostMatches(b, a);

export async function resolveProfilesForUrl(url: string, deps: MatchDeps, account?: string) {
  const { hostname: host } = new URL(url);
  const wanted = account?.trim().toLowerCase();
  const names = new Map(deps.profiles.map(p => [p.id, p.name]));
  const candidates: ProfileCandidate[] = [];
  function add(profile: string, source: ProfileCandidate['source'], loggedIn: boolean | null, user?: string, lastCheckAt?: number) {
    const name = names.get(profile);
    if (name === undefined || (wanted && user?.trim().toLowerCase() !== wanted)) return;
    candidates.push({ profile, name, source, account: user, loggedIn, lastCheckAt, strong: loggedIn === true });
  }

  const site = SOCIAL_SITES.find(s => hostMatches(host, s.cookieDomain));
  const [items, states] = await Promise.all([
    deps.keepLogin?.listView(),
    Promise.all(deps.profiles.map(p => site && !wanted ? deps.loginStates?.(p.id).catch(() => null) : null)),
  ]);
  for (const item of items ?? []) {
    if (!sameSite(item.expectHost, host)) continue;
    const loggedOut = item.lastResult === 'logged_out' || item.socialLoggedIn === false;
    add(item.profile, 'keepLogin', loggedOut ? false : item.lastResult === 'ok' ? true : null, item.account, item.lastCheckAt);
  }
  deps.profiles.forEach((p, i) => {
    const state = states[i];
    if (site && state?.states[site.platform] === true) add(p.id, 'social', true, undefined, state.checkedAt ?? undefined);
    if (p.running && p.url && URL.canParse(p.url) && sameSite(new URL(p.url).hostname, host)) add(p.id, 'tab', null);
  });
  if (deps.vault?.isEnabled() && !deps.vault.isLocked()) {
    for (const { params } of deps.vault.listItems({ type: 'login' })) {
      const profile = params['login.profile'];
      const user = params['login.username'];
      const urls = params['login.url'];
      if (typeof profile !== 'string' || !profile) continue;
      if ((Array.isArray(urls) ? urls : [urls]).some(u => hostMatches(host, extractLoginHost(u) ?? ''))) {
        add(profile, 'vault', null, typeof user === 'string' ? user : undefined);
      }
    }
  }
  const strong = new Set(candidates.filter(c => c.strong).map(c => c.profile));
  return { host, candidates, recommended: strong.size === 1 ? [...strong][0] : null };
}

export function formatProfileMatch(result: Awaited<ReturnType<typeof resolveProfilesForUrl>>, locked: boolean, hint: boolean) {
  const { host, candidates, recommended } = result;
  const clean = (value: string) => value.replace(/[\x00-\x1f\x7f]/g, ' ');
  if (hint) {
    const c = candidates.find(c => c.strong && c.profile !== 'default');
    return c ? `[profile] ${host} 在身份「${clean(c.name)}」(${c.profile}) 已登录；需要时加 --profile ${c.profile}\n` : '';
  }
  const lines = [`${host} 推荐身份：${recommended ?? '无'}`];
  for (const c of candidates) {
    const state = c.strong ? '已登录' : c.loggedIn === false ? '未登录' : '登录未知';
    lines.push(clean(`「${c.name}」(${c.profile}) ${c.source} ${state} ${c.account ?? ''} lastCheckAt=${c.lastCheckAt ?? '未知'}`));
  }
  if (!candidates.length) lines.push('无候选身份');
  if (locked) lines.push('保险箱锁定或未启用，缺少 vault 来源');
  return lines.join('\n') + '\n';
}
