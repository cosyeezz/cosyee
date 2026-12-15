export type HubTab = 'account' | 'note' | 'otp' | 'sessions' | 'mail';

export type HubTarget =
  | { tab: 'account' | 'note' | 'otp'; itemId?: string; seq: number }
  | { tab: 'sessions'; loginId?: string; seq: number }
  | { tab: 'mail'; messageId?: string; digestId?: string; seq: number };

type WithoutSeq<T> = T extends HubTarget ? Omit<T, 'seq'> : never;
export type HubRequest = WithoutSeq<HubTarget>;

export function memoTab(type: 'login' | 'note'): HubTab {
  return type === 'login' ? 'account' : 'note';
}

export const TABS: { value: HubTab; label: string }[] = [
  { value: 'account', label: '账号' },
  { value: 'note', label: '备忘' },
  { value: 'otp', label: '动态码' },
  { value: 'sessions', label: '内置浏览器' },
  { value: 'mail', label: '邮件' },
];
