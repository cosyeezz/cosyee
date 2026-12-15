import type { KeepLoginCredentialCandidate, KeepLoginItem } from '@cosyee/shared';
import type { MailService } from '../mail/index.js';
import type { TwoFaService } from '../twofa/index.js';
import type { VaultService } from '../vault/index.js';
import { extractLoginHost } from '../vault/types.js';
import { extractHost } from './keepLogin.js';
import { hostMatches } from './keepLoginCookies.js';
import type { LoginPlan } from './keepLoginFlow.js';

type Vault = Pick<VaultService, 'listItems' | 'revealParam'>;
type Mail = Pick<MailService, 'getAccount' | 'revealAccountField'>;
const has = (v: unknown) => (v as { has?: boolean } | undefined)?.has === true;

function linkedMail(item: KeepLoginItem, mail?: Mail) {
  const acc = item.source === 'mail' && item.mailAccountId ? mail?.getAccount(item.mailAccountId) : null;
  return acc?.webLoginUrl && extractHost(acc.webLoginUrl) === item.expectHost ? acc : null;
}

export function credentialCandidates(item: KeepLoginItem, vault: Vault, mail?: Mail): KeepLoginCredentialCandidate[] {
  const candidates: KeepLoginCredentialCandidate[] = [];
  const account = item.account?.toLowerCase();
  const acc = linkedMail(item, mail);
  if (acc) candidates.push({ id: acc.id, title: acc.email, username: acc.webUsername || acc.email,
    hasPassword: acc.hasWebPassword, hasOtp: !!acc.otpItemId, kind: 'mail' });
  for (const kind of ['login', 'otp'] as const) {
    let entries = vault.listItems({ type: kind });
    if (kind === 'login') {
      const matching = entries.filter(({ params }) => {
        const host = extractLoginHost(params['login.url']);
        return host && hostMatches(item.expectHost, host);
      });
      const bound = matching.filter(({ params }) => params['login.profile'] === item.profile);
      entries = bound.length ? bound : matching.filter(({ params }) => !params['login.profile']);
    }
    for (const { id, title, params } of entries) {
      const username = typeof params['login.username'] === 'string' ? params['login.username'] : undefined;
      const hasOtp = has(params['otp.seed']);
      if (kind === 'otp') {
        const text = (title + ' ' + (username ?? '')).toLowerCase();
        if (!hasOtp || ![account, item.siteLabel, item.expectHost].some(s => s && text.includes(s.toLowerCase()))) continue;
      }
      candidates.push({ id, title, username, kind, hasOtp, hasPassword: kind === 'login' && has(params['login.password']) });
    }
  }
  const rank = (c: KeepLoginCredentialCandidate) => c.kind === 'otp' ? 2 : account && c.username?.toLowerCase() === account ? 0 : 1;
  return candidates.sort((a, b) => rank(a) - rank(b));
}

export async function resolveLoginPlan(item: KeepLoginItem, vault: Vault, mail?: Mail, twoFa?: Pick<TwoFaService, 'getCode'>):
  Promise<LoginPlan | null> {
  // 每次重新校验关联，不能仅凭 upsert 接受的 id 读取密码。
  if (!hostMatches(extractHost(item.url), item.expectHost) || new URL(item.url).protocol !== 'https:') return null;
  const candidates = credentialCandidates(item, vault, mail);
  const logins = candidates.filter(c => c.kind !== 'otp');
  const selected = item.vaultItemId ? logins.find(c => c.id === item.vaultItemId)
    : logins.find(c => c.kind === 'mail') ?? (logins.length === 1 ? logins[0] : undefined);
  if (!selected?.hasPassword) return null;
  const username = selected.username || item.account;
  if (!username) return null;
  const password = selected.kind === 'mail' ? await mail?.revealAccountField(selected.id, 'webPassword')
    : vault.revealParam(selected.id, 'login.password');
  if (!password) return null;
  const linkedOtp = candidates.find(c => c.kind === 'otp' && c.id === item.otpItemId)?.id;
  const otpId = selected.kind === 'login' && selected.hasOtp ? selected.id
    : linkedOtp ?? (selected.kind === 'mail' ? linkedMail(item, mail)?.otpItemId : undefined);
  return { expectHost: item.expectHost, logoutHosts: item.logoutHosts, username, password,
    getCode: otpId && twoFa ? () => twoFa.getCode(otpId) : undefined };
}
