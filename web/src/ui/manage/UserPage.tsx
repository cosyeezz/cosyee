import { useEffect, useState } from 'react';
import type { GitHubAccount, GitHubLogin, GitHubLoginStatus } from '@cosyee/shared';
import { api } from '../../core/api';
import { copyText } from '../../core/browser';
import { openVaultDialog, refreshVault, setVaultStatus, useVaultStatus } from '../../core/vault/store';
import { Icon } from '../icons/Icon';
import { Button } from '../kit';
import { vaultTone } from '../vault/vaultTone';
import type { ManageClient } from './client';
import { githubApi } from './githubApi';
import { PageHead } from './shell';
import './user.css';

export interface UserPageProps { client: ManageClient }

function Avatar({ account }: { account: GitHubAccount }) {
  const [failed, setFailed] = useState(false);
  return <div className="cz-user-avatar">{account.avatarUrl && !failed
    ? <img alt="" referrerPolicy="no-referrer" src={account.avatarUrl} onError={() => setFailed(true)} />
    : account.login?.slice(0, 1).toUpperCase() || <Icon name="github" size={24} />}</div>;
}

function Sync({ signedOut }: { signedOut: boolean }) {
  const vault = useVaultStatus();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function sync() {
    setBusy(true);
    setError('');
    try { setVaultStatus(await api.vaultSync()); }
    catch (e) { setError(e instanceof Error ? e.message : '同步失败'); }
    finally { setBusy(false); }
  }
  let label = vault ? vaultTone(vault).short : '正在读取…';
  if (vault?.state === 'enabled' && !vault.syncing && !vault.lastError && !vault.alert) {
    if (vault.files.some(file => file.lastError)) label = '同步出错';
    else if (vault.files.some(file => file.dirty)) label = '有更改待同步';
    else if (!vault.lastSyncAt) label = '尚未同步';
  }
  return <section>
    <h4>隐私库同步</h4>
    <p>数据在本机加密后存入 GitHub 私有仓库，密钥不上传。</p>
    {!signedOut && <div className="cz-user-row"><strong>{label}</strong>
      {vault?.lastSyncAt && <span>上次同步：{new Date(vault.lastSyncAt).toLocaleString('zh-CN')}</span>}
    </div>}
    <div className="cz-user-row">
      {!signedOut && <Button size="sm" disabled={vault?.state !== 'enabled' || vault.syncing} loading={busy} onClick={sync}>立即同步</Button>}
      <Button size="sm" variant="ghost" onClick={openVaultDialog}>前往隐私库</Button>
    </div>
    {error && <p role="alert">{error}</p>}
  </section>;
}

function DeviceCode({ login, cancel, busy }: { login: GitHubLogin; cancel: () => void; busy: boolean }) {
  const [now, setNow] = useState(Date.now);
  const [copy, setCopy] = useState('复制');
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.ceil((login.expiresAt - now) / 1000));
  return <>
    <p>在 GitHub 验证页输入验证码</p>
    <div className="cz-user-row"><code>{login.userCode}</code>
      <Button size="sm" variant="ghost" onClick={async () => setCopy(await copyText(login.userCode) ? '已复制' : '复制失败')}>{copy}</Button>
      <span>剩余 {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>
    </div>
    <div className="cz-user-row">
      <Button size="sm" variant="primary" onClick={() => window.open(login.verificationUrl, '_blank', 'noopener,noreferrer')}>打开验证页</Button>
      <Button size="sm" variant="ghost" loading={busy} onClick={cancel}>取消</Button>
    </div>
  </>;
}

export function UserPage(_props: UserPageProps) {
  const [account, setAccount] = useState<GitHubAccount>();
  const [flow, setFlow] = useState(githubApi.resume);
  const [login, setLogin] = useState<GitHubLogin>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const refresh = () => { setRevision(v => v + 1); void refreshVault(); };
  useEffect(() => {
    let live = true;
    githubApi.account().then(a => { if (live) setAccount(a); }, e => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [revision]);

  function finish(status: GitHubLoginStatus) {
    if (!flow) return;
    githubApi.finish(flow);
    setFlow(undefined);
    setLogin(undefined);
    setError(status.message || (status.state === 'expired' ? '验证码已过期，请重新登录' : status.state === 'failed' ? '登录失败，请重试' : ''));
    if (status.state === 'done') refresh();
  }
  useEffect(() => {
    if (!flow || busy) return;
    let live = true;
    let timer: number;
    let deadline: number;
    function complete(status: GitHubLoginStatus) {
      if (!live) return;
      live = false;
      window.clearTimeout(timer);
      window.clearTimeout(deadline);
      finish(status);
    }
    async function poll(device: GitHubLogin) {
      try {
        const status = await githubApi.status(device.id);
        if (!live) return;
        if (status.state !== 'pending') return complete(status);
        setError('');
      } catch { if (live) setError('暂时无法获取登录状态，正在重试'); }
      if (live) timer = window.setTimeout(() => void poll(device), 2500);
    }
    flow.then(device => {
      if (!live) return;
      setLogin(device);
      deadline = window.setTimeout(() => complete({ state: 'expired' }), Math.max(0, device.expiresAt - Date.now()));
      void poll(device);
    }, e => complete({ state: 'failed', message: e.message }));
    return () => { live = false; window.clearTimeout(timer); window.clearTimeout(deadline); };
  }, [flow, busy]);

  async function leave() {
    setBusy(true);
    setError('');
    try {
      if (login) finish(await githubApi.status(login.id, true));
      else { await githubApi.logout(); refresh(); }
    } catch (e) { setError(e instanceof Error ? e.message : '操作失败'); }
    finally { setBusy(false); }
  }
  return <>
    <PageHead title="用户" />
    <div className="cz-mc-body cz-user">
      <section>
        <h4>GitHub 账号</h4>
        {flow ? login ? <DeviceCode login={login} busy={busy} cancel={leave} /> : <p>正在获取验证码…</p>
          : !account ? error ? <Button size="sm" onClick={() => { setError(''); refresh(); }}>重试</Button> : <p>正在读取账号…</p>
          : account.state === 'signed-out' ? <>
            <p>登录 GitHub，用于在设备间同步隐私库数据。</p>
            <Button size="sm" variant="primary" onClick={() => { setError(''); setFlow(githubApi.login()); }}><Icon name="github" size={15} />登录 GitHub</Button>
          </> : account.state === 'missing-cli' ? <>
            <p>请在运行服务的电脑上安装 GitHub CLI，再重新读取账号。</p>
            <div className="cz-user-row"><samp>winget install --id GitHub.cli</samp><Button size="sm" onClick={refresh}>重新读取</Button></div>
          </> : <div className="cz-user-row">
            <Avatar key={account.avatarUrl} account={account} />
            <div><strong>{account.name || account.login || 'GitHub'}</strong>
              {account.login && account.name && <div>@{account.login}</div>}
              {account.state === 'env' && <div>令牌来自环境变量，不能在这里退出。</div>}
            </div>
            {account.state === 'signed-in' && <Button size="sm" variant="ghost" loading={busy} onClick={leave}>退出</Button>}
          </div>}
        {error && <p role="alert">{error}</p>}
      </section>
      <Sync signedOut={account?.state === 'signed-out' || account?.state === 'missing-cli'} />
    </div>
  </>;
}
