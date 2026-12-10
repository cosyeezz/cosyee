// 左下角账户按钮的内容（头像 + 两行文字），懒加载前的占位按钮和完整账号弹层共用。
// gh 已登录：头像用 gh 头像，主行 gh 登录名，副行模型账号名（· 套餐）；保险箱同步连续失败满 24 小时，头像右下角红点。
// gh 不可用：保持原样（模型账号名 + 套餐）。
import type { Account } from '@cosyee/shared';
import { useVaultStatus } from '../../core/vault/store';
import { Avatar } from './accountParts';

export function AccountFace({ account, failed }: { account: Account | null; failed?: boolean }) {
  const vault = useVaultStatus();
  const gh = vault?.gh;
  const alert = !!vault?.alert;
  const failedLine = <span className="cz-sidebar__account-plan cz-sidebar__account-plan--error">加载失败，点击重试</span>;

  if (gh) {
    const sub = account ? [account.name, account.plan].filter(Boolean).join(' · ') : '未登录模型账号';
    return (
      <>
        <Avatar
          title={gh.login}
          loggedIn
          imageUrl={gh.hasAvatar ? `/api/vault/avatar?u=${encodeURIComponent(gh.login)}` : undefined}
          dot={alert}
        />
        <span className="cz-sidebar__account-text">
          <span className="cz-sidebar__account-name">{gh.login}</span>
          {failed ? failedLine : <span className="cz-sidebar__account-plan">{sub}</span>}
          {alert && <span className="cz-sidebar__sr-only">保险箱同步已连续失败超过 24 小时</span>}
        </span>
      </>
    );
  }

  if (account) {
    return (
      <>
        <Avatar title={account.name} loggedIn dot={alert} />
        <span className="cz-sidebar__account-text">
          <span className="cz-sidebar__account-name">{account.name}</span>
          {failed ? failedLine : account.plan && <span className="cz-sidebar__account-plan">{account.plan}</span>}
        </span>
      </>
    );
  }
  return (
    <>
      <Avatar title="" loggedIn={false} />
      <span className="cz-sidebar__account-text cz-sidebar__account-text--muted">
        {failed ? <span className="cz-sidebar__account-plan--error">加载失败，点击重试</span> : '未登录'}
      </span>
    </>
  );
}
