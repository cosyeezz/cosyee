import { MemoTab } from '../memo/VaultPanel';
import { TwoFactorTab } from '../../twofa/TwoFactorTab';
import { LoginTab } from '../../login/LoginTab';
import { MailTab } from '../../mail/MailTab';
import type { ReactNode } from 'react';
import type { HubTabContext } from './VaultHub';
import { TABS, type HubTab } from './types';

// 每个标签接入时在这里分支；未接入的标签显示占位
export function renderVaultTab(tab: HubTab, ctx: HubTabContext): ReactNode {
  switch (tab) {
    case 'account':
    case 'note':
      return <MemoTab ctx={ctx} />;
    case 'otp':
      return <TwoFactorTab ctx={ctx} />;
    case 'sessions':
      return <LoginTab ctx={ctx} />;
    case 'mail':
      return <MailTab ctx={ctx} />;
    default:
      return placeholder(tab, ctx);
  }
}

function placeholder(tab: HubTab, ctx: HubTabContext) {
  const label = TABS.find(t => t.value === tab)?.label;
  return ctx.panes(
    <div className="vh-empty"><strong>暂无{label}</strong></div>,
    <div className="vh-dempty">选择{label}查看详情</div>,
  );
}
