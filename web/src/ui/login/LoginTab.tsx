import { useLayoutEffect, useState } from 'react';
import { openInPanel } from '../browser/links';
import { Button } from '../kit';
import type { HubTabContext } from '../vault/hub/VaultHub';
import { defaultClient, type LoginClient } from './loginClient';
import { useLoginData } from './useLoginData';
import { LoginAddDialog } from './LoginAddDialog';
import { LoginDetail } from './LoginDetail';
import { LoginList } from './LoginList';
import './LoginPanel.css';

export function LoginTab({ ctx, client = defaultClient, onOpenUrl = openInPanel }: {
  ctx: HubTabContext;
  client?: LoginClient;
  onOpenUrl?: (url: string, profile: string) => boolean | void;
}) {
  const data = useLoginData(client, ctx);
  const { selected, items, err, load, locate } = data;
  const { gate, registerActions, closeDrawer } = ctx;
  const [adding, setAdding] = useState(false);
  useLayoutEffect(() => registerActions({ primary: () => setAdding(true) }), [registerActions]);

  return (
    <>
      {ctx.panes(
        <LoginList key={data.revision} data={data} closeDrawer={closeDrawer} />,
        selected ? (
          <LoginDetail key={JSON.stringify([selected.id, selected.revision])} item={selected} data={data} onOpenUrl={onOpenUrl} />
        ) : (
          <div className="vh-dempty">
            {err ? <><p>取不到登录态列表，{err}</p><Button onClick={load}>重试</Button></> :
              items ? <><p>没有匹配的账号</p><Button onClick={() => setAdding(true)}>添加账号</Button></> :
                '正在读取登录态…'}
          </div>
        ),
      )}
      {adding && (
        <LoginAddDialog
          profiles={data.browserProfiles}
          onCreateProfile={data.createProfile}
          onClose={() => setAdding(false)}
          onSubmit={async input => {
            const saved = await gate.withUnlock(() => client.upsert(input));
            setAdding(false);
            closeDrawer();
            locate(saved);
            load();
          }}
        />
      )}
    </>
  );
}
