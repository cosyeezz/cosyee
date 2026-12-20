import { useState } from 'react';
import type { BrowserProfileStatus, KeepLoginItem } from '@cosyee/shared';
import { api } from '../../core/api';
import { Icon } from '../icons/Icon';
import { Button, Dialog, DropdownMenuItem, DropdownMenuSeparator, Select, TextField } from '../kit';
import { errText } from './loginClient';
import { isReady, LoginMenu, LoginState, ProfileMark, RefreshSwitch, SiteMark, siteName } from './LoginControls';
import { holdingTime, when } from './loginTimeline';
import { profileGroups, type LoginData, type LoginNavigation } from './useLoginNavigation';

export type ProfileAction = { kind: 'new' } | { kind: 'rename' | 'delete'; profile: BrowserProfileStatus };

export function ProfileDialog({ action, data, nav, close }: {
  action: ProfileAction; data: LoginData; nav: LoginNavigation; close: () => void;
}) {
  const [name, setName] = useState(action.kind === 'rename' ? action.profile.name : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const deleting = action.kind === 'delete';
  const save = async () => {
    if (busy || (!deleting && !name.trim())) return;
    setBusy(true);
    setError('');
    try {
      if (action.kind === 'delete') {
        await api.browserDeleteProfile(action.profile.id);
        nav.clearSource({ profileId: undefined });
        data.reloadProfiles();
      } else if (action.kind === 'rename') {
        await data.renameProfile(action.profile.id, name.trim());
      } else {
        nav.selectProfile(await data.createProfile(name.trim()), true);
      }
      data.load();
      close();
    } catch (e) { setError(errText(e)); setBusy(false); }
  };

  return <Dialog dismiss="form" onClose={close} size="md" busy={busy} scrimClassName="cz-login-dialog-scrim"
    title={deleting ? '删除浏览器身份' : action.kind === 'new' ? '新建身份' : '重命名身份'}
    footer={<>
      <Button variant="ghost" disabled={busy} onClick={close}>取消</Button>
      <Button type="submit" form="cz-profile-form" variant={deleting ? 'danger' : 'primary'}
        disabled={!deleting && !name.trim()} loading={busy}>{deleting ? '确认删除' : '保存'}</Button>
    </>}>
    <form id="cz-profile-form" className="cz-login-form" onSubmit={e => { e.preventDefault(); void save(); }}>
      {deleting ? <p>删除「{action.profile.name}」会清除该身份的浏览器数据和本机映射，其他设备的绑定不变。删除后无法撤销。</p>
        : <TextField data-autofocus aria-label="身份名称" maxLength={32} placeholder="输入身份名称" disabled={busy}
          value={name} onChange={e => setName(e.target.value)} />}
      {error && <span role="alert">{error}</span>}
    </form>
  </Dialog>;
}

interface Props {
  nav: LoginNavigation;
  data: LoginData;
  profile: BrowserProfileStatus;
  onManage: (action: ProfileAction) => void;
  onLogin: (item?: KeepLoginItem) => void;
  onAdd: () => void;
}

export function ProfileDetail({ nav, data, profile, onManage, onLogin, onAdd }: Props) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const group = nav.groupOf(profile);
  const perform = async (id: string, run: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(id);
    setError('');
    try { await run(); }
    catch (e) { setError(errText(e)); }
    finally { setBusy(''); data.load(); }
  };
  const toggleRunning = () => perform('profile', async () => {
    if (profile.running) await api.browserStopProfile(profile.id);
    else await api.browserTabNew(profile.id);
    data.reloadProfiles();
  });
  return <section className="vh-profiles" aria-label={profile.name}>
    <header className="vh-dhead cz-login-head">
      <ProfileMark profile={profile} group={group} large />
      <div className="vh-dhead__text">
        <h2>{profile.name}</h2>
        <div className="cz-profile-meta">
          <Select className="cz-login-filter" aria-label="身份分组" value={group}
            options={profileGroups.map(value => ({ value, label: value }))} onValueChange={g => nav.moveProfile(profile, g)} />
          <span>·</span>
          <span>{new Set(nav.accounts.map(i => i.siteId)).size} 个网站</span>
          <span className="cz-profile-running">{profile.running ? '运行中' : '已关闭'}</span>
        </div>
      </div>
      <div className="cz-login-actions">
        <LoginMenu label={'管理身份 · ' + profile.name}>
          <DropdownMenuItem disabled={!!busy} onSelect={() => void toggleRunning()}>
            <Icon name={profile.running ? 'stop' : 'play'} size={15} />{profile.running ? '停止' : '启动'}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onAdd}><Icon name="plus" size={15} />添加网站</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => onManage({ kind: 'rename', profile })}><Icon name="pencil" size={15} />重命名</DropdownMenuItem>
          {profile.id !== 'default' && <>
            <DropdownMenuSeparator />
            <DropdownMenuItem className="cz-login-destructive" onSelect={() => onManage({ kind: 'delete', profile })}>
              <Icon name="trash" size={15} />删除身份
            </DropdownMenuItem>
          </>}
        </LoginMenu>
        <Button variant="primary" onClick={() => onLogin()}><Icon name="login" size={16} />手动登录</Button>
      </div>
    </header>
    {error && <p role="alert">{error}</p>}
    {nav.accounts.length ? <div className="cz-profile-sites">
      <div className="cz-profile-columns" aria-hidden="true"><span>网站与账号</span><span>保持时间</span><span>自动刷新</span><span>操作</span></div>
      {nav.accounts.map(item => {
        const ready = isReady(item, data);
        const cooling = (item.cooldownUntil ?? 0) > data.now;
        const held = holdingTime(item);
        return <div key={item.id} data-login-id={item.id} className="cz-profile-site"
          data-origin={item.id === nav.page.highlight || undefined}>
          <button type="button" className="cz-profile-link" onClick={() => nav.jump(item)}>
            <SiteMark item={item} />
            <span className="vh-row__main"><strong>{siteName(item)}</strong><bdi>{item.account}</bdi></span>
            <LoginState item={item} now={data.now} />
          </button>
          <span className="cz-profile-time" title={'最近检查 · ' + when(item.attemptAt)}>
            {held !== '—' && held !== '暂无时长' && <span>保持 </span>}{held}
          </span>
          <RefreshSwitch compact item={item} data={data} />
          <LoginMenu label={'更多 · ' + siteName(item) + ' · ' + item.account}>
            <DropdownMenuItem onSelect={() => nav.jump(item)}><Icon name="arrow-right" size={15} />查看登录详情</DropdownMenuItem>
            <DropdownMenuItem disabled={!ready} onSelect={() => onLogin(item)}><Icon name="login" size={15} />手动登录</DropdownMenuItem>
            <DropdownMenuItem disabled={!!busy || !ready || cooling}
              onSelect={() => void perform(item.id, async () => data.updateItem(await data.client.check(item.id)))}>
              <Icon name="refresh" size={15} />{cooling ? '冷却至 ' + when(item.cooldownUntil) : '立即复检'}
            </DropdownMenuItem>
          </LoginMenu>
        </div>;
      })}
    </div> : <div className="cz-login-empty">
      <Icon name="globe" size={25} />
      <strong>这个身份还没有网站</strong>
      <Button onClick={onAdd}><Icon name="plus" size={15} />添加网站</Button>
    </div>}
  </section>;
}
