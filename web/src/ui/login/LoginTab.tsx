import { useLayoutEffect, useRef, useState } from 'react';
import type { KeepLoginItem } from '@cosyee/shared';
import { openInPanel } from '../browser/links';
import { Button } from '../kit';
import { Icon } from '../icons/Icon';
import type { HubTabContext } from '../vault/hub/VaultHub';
import { defaultClient, type LoginClient } from './loginClient';
import { useLoginData } from './useLoginData';
import { useLoginNavigation } from './useLoginNavigation';
import { LoginAddDialog } from './LoginAddDialog';
import { LoginDetail } from './LoginDetail';
import { LoginList } from './LoginList';
import { ManualLogin } from './ManualLogin';
import { ProfileDetail, ProfileDialog, type ProfileAction } from './ProfileDetail';
import './LoginPanel.css';

type DialogState =
  | { kind: 'add'; url?: string; profile?: string }
  | { kind: 'login'; id?: string; profile?: string }
  | { kind: 'manage'; action: ProfileAction };

export function LoginTab({ ctx, client = defaultClient, onOpenUrl = openInPanel }: {
  ctx: HubTabContext;
  client?: LoginClient;
  onOpenUrl?: (url: string, profile: string) => boolean | void;
}) {
  const data = useLoginData(client, ctx);
  const nav = useLoginNavigation(data, ctx);
  const { selected, items, err, load, locate } = data;
  const { profile, profiles } = nav;
  const { gate, registerActions, closeDrawer } = ctx;
  const [dialog, setDialog] = useState<DialogState>();
  const close = () => setDialog(undefined);
  const add = () => setDialog({ kind: 'add', profile: profiles ? profile?.id : undefined });
  const login = (item?: KeepLoginItem) => {
    if (profiles && !nav.accounts.length) return add();
    setDialog({ kind: 'login', id: item?.id, profile: profiles ? profile?.id : undefined });
  };
  const manage = (action: ProfileAction) => setDialog({ kind: 'manage', action });
  const back = useRef(nav.back);
  useLayoutEffect(() => { back.current = () => !!nav.source && nav.back(); });
  useLayoutEffect(() => registerActions({ onBack: () => back.current() }), [registerActions]);
  useLayoutEffect(() => { if (ctx.target?.tab === 'sessions' && ctx.target.loginId) close(); }, [ctx.target]);

  const empty = <div className="vh-dempty">
    {err ? <><p role="alert">取不到登录态列表，{err}</p><Button onClick={load}>重试</Button></>
      : !items || (profiles && !data.profilesLoaded) ? <>正在读取…<Button onClick={() => { load(); data.reloadProfiles(); }}>重试</Button></>
      : profiles ? <><p>没有匹配的身份</p><Button onClick={() => manage({ kind: 'new' })}>新建身份</Button></>
      : <><p>没有匹配的账号</p><Button onClick={add}>添加账号</Button></>}
  </div>;
  const detail = profiles && profile && items
    ? <ProfileDetail key={profile.id} profile={profile} data={data} nav={nav}
        onManage={manage} onLogin={login} onAdd={add} />
    : !profiles && selected
    ? <LoginDetail key={JSON.stringify([selected.id, selected.revision])} item={selected} data={data} nav={nav}
        onLogin={() => login(selected)} onAdd={() => setDialog({ kind: 'add', url: selected.url })} />
    : empty;

  return <>
    {ctx.panes(
      <LoginList data={data} nav={nav} onAdd={add} onCreateProfile={() => manage({ kind: 'new' })} />,
      <div className="vh-dscroll cz-login-scroll" ref={nav.detail}>
        {nav.source && <Button variant="ghost" className="cz-login-back" onClick={nav.back}>
          <Icon name="arrow-left" size={15} />返回 <bdi>{nav.source}</bdi>
        </Button>}
        {detail}
      </div>,
    )}
    {dialog?.kind === 'add' && <LoginAddDialog
      defaultProfile={dialog.profile} defaultUrl={dialog.url}
      profiles={data.browserProfiles} items={items ?? []} onCreateProfile={data.createProfile} onClose={close}
      onSubmit={async input => {
        const saved = await gate.withUnlock(() => client.upsert({ ...input, paused: true }));
        closeDrawer();
        locate(saved);
        load();
        if (saved.profile && !saved.conflict) setDialog({ kind: 'login', id: saved.id });
        else close();
      }}
    />}
    {dialog?.kind === 'manage' && <ProfileDialog action={dialog.action} data={data} nav={nav} close={close} />}
    {dialog?.kind === 'login' && <ManualLogin data={data} initial={dialog.id}
      choices={(items ?? []).filter(i => dialog.profile ? i.profile === dialog.profile : i.id === dialog.id)}
      add={() => setDialog({ kind: 'add', profile: dialog.profile,
        url: dialog.profile ? undefined : items?.find(i => i.id === dialog.id)?.url })}
      close={close} onOpenUrl={onOpenUrl} />}
  </>;
}
