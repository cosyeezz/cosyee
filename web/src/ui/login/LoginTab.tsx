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
  onOpenUrl?: (url: string, profile: string) => void;
}) {
  const data = useLoginData(client, ctx);
  const { selected, items, err, load, now, stamp, locate } = data;
  const defaultProfile = 'default';
  const { gate, registerActions, closeDrawer } = ctx;
  const [adding, setAdding] = useState(false);
  useLayoutEffect(() => registerActions({ primary: () => setAdding(true) }), [registerActions]);

  return (
    <>
      {ctx.panes(
        <LoginList key={data.revision} data={data} closeDrawer={closeDrawer} />,
        selected ? (
          <LoginDetail key={selected.id} item={selected} now={now} stamp={stamp} client={client}
            withUnlock={gate.withUnlock} load={load} onOpenUrl={onOpenUrl}
            profiles={data.browserProfiles} profileLabel={data.profileLabel} renameProfile={data.renameProfile}
            onCreateProfile={data.createProfile} onLocate={locate}
            row={data.rowOf(selected)} items={data.visible} siteGroups={data.siteGroups} saveGroups={data.saveGroups}
            onSelect={data.setSelId} />
        ) : (
          <div className="vh-dempty">
            {err ? <><p>取不到登录态列表，{err}</p><Button onClick={load}>重试</Button></> :
              items ? <><p>添加网站后会在后台定时检查和续期</p><Button onClick={() => setAdding(true)}>添加登录态</Button></> :
                '正在读取登录态…'}
          </div>
        ),
      )}
      {adding && (
        <LoginAddDialog
          defaultProfile={defaultProfile}
          profiles={data.browserProfiles}
          onCreateProfile={data.createProfile}
          onClose={() => setAdding(false)}
          onSubmit={async input => {
            const saved = await gate.withUnlock(() => client.upsert({ ...input, profile: input.profile || defaultProfile }));
            setAdding(false);
            closeDrawer();
            locate(saved);
            load();
            void client.check(saved.id).then(load, load);
          }}
        />
      )}
    </>
  );
}
