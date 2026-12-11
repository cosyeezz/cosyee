import { describe, expect, it } from 'vitest';
import type { MailAccount, MailPreset } from '@cosyee/shared';
import { groupMailAccounts, matchMailProvider } from './mailGroup';

const PRESETS: MailPreset[] = [
  { id: 'gmail', name: 'Gmail', host: 'imap.gmail.com', port: 993, secure: true, domains: ['gmail.com'], authType: 'password', guide: [] },
  { id: 'qq', name: 'QQ 邮箱', host: 'imap.qq.com', port: 993, secure: true, domains: ['qq.com'], authType: 'password', guide: [] },
  { id: 'outlook', name: 'Outlook / Hotmail', host: 'outlook.office365.com', port: 993, secure: true, domains: ['outlook.com'], authType: 'oauth-ms', guide: [] },
  { id: 'custom', name: '自定义 IMAP', host: '', port: 993, secure: true, domains: [], authType: 'password', guide: [] },
];

const acct = (id: string, host: string, authType?: MailAccount['authType']): MailAccount => ({
  id,
  label: '',
  email: `${id}@example.com`,
  host,
  port: 993,
  secure: true,
  user: `${id}@example.com`,
  color: '#4f8cff',
  proxy: 'auto',
  mailbox: 'INBOX',
  createdAt: 0,
  authType,
  hasWebPassword: false,
  hasRecoveryCodes: false,
});

describe('mailGroup', () => {
  it('空列表返回空数组', () => {
    expect(groupMailAccounts([], PRESETS)).toEqual([]);
  });

  it('按 host.trim().toLowerCase() 匹配预设并按 presets 顺序排列，自定义排最后', () => {
    const accounts = [
      acct('c1', 'imap.corp.example.dev'),
      acct('q1', '  IMAP.QQ.COM  '),
      acct('g1', 'imap.gmail.com'),
      acct('g2', 'IMAP.GMAIL.COM'),
    ];
    const groups = groupMailAccounts(accounts, PRESETS);
    expect(groups.map((g) => [g.id, g.name, g.accounts.map((a) => a.id)])).toEqual([
      ['gmail', 'Gmail', ['g1', 'g2']],
      ['qq', 'QQ 邮箱', ['q1']],
      ['custom', '自定义 IMAP', ['c1']],
    ]);
  });

  it('未命中 host 但 authType === oauth-ms 时归入 Outlook 组', () => {
    const a = acct('o1', 'imap-mail.outlook.com', 'oauth-ms');
    expect(matchMailProvider(a, PRESETS)).toEqual({ id: 'outlook', name: 'Outlook / Hotmail' });
    const groups = groupMailAccounts([acct('c1', 'mail.self.dev'), a], PRESETS);
    expect(groups.map((g) => g.id)).toEqual(['outlook', 'custom']);
  });

  it('presets 缺失 outlook 或 custom 时使用兜底名称并保持自定义在最后', () => {
    const slim: MailPreset[] = [PRESETS[0]];
    const groups = groupMailAccounts(
      [acct('c1', 'imap.other.dev'), acct('o1', 'unknown.host', 'oauth-ms'), acct('g1', 'imap.gmail.com')],
      slim,
    );
    expect(groups.map((g) => [g.id, g.name])).toEqual([
      ['gmail', 'Gmail'],
      ['outlook', 'Outlook / Hotmail'],
      ['custom', '自定义 IMAP'],
    ]);
  });
});
