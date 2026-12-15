import { useMemo } from 'react';
import { memoPreview, memoStatus } from './vault-hub-live-memo';
import { otpPreview } from './vault-hub-live-otp';
import { mailPreview } from './vault-hub-live-mail';
import { useEffect, useState } from 'react';
import type { VaultAutoLock } from '@cosyee/shared';
import { makeClient } from './login-panel';
import { VaultHub } from '../ui/vault/hub/VaultHub';
import { TABS } from '../ui/vault/hub/types';
import { setVaultUnlockToken } from '../core/vault/unlockToken';

const query = new URLSearchParams(location.search);
const tab = TABS.find(t => t.value === query.get('tab'))?.value ?? 'account';

export function useVaultPreview() {
  const renderTab = useMemo(() => memoPreview(mailPreview(otpPreview())), []);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const original = window.fetch;
    const sessions = makeClient('list');
    const profiles = [
      { id: 'default', name: '默认', running: true },
      { id: 'Work', name: '工作', running: true },
      { id: 'home', name: '家庭', running: false },
    ];
    let unlocked = query.get('scene') !== 'locked';
    let autoLock: VaultAutoLock = { value: 15, unit: 'minute' };
    let expiresAt = Date.now() + 900000;
    const theme = query.get('theme');
    if (theme) document.documentElement.dataset.theme = theme;
    window.fetch = async (input, init) => {
      const path = String(input);
      if (path === '/api/browser') return Response.json({ profiles });
      if (path === '/api/browser/profile-tabs') return Response.json({
        profiles: profiles.map(p => ({ ...p, tabs: !p.running ? [] : [
          { targetId: 'video', title: '视频首页', url: 'https://www.bilibili.com/', owner: { kind: 'user' } },
          { targetId: 'docs', title: '项目文档', url: 'https://docs.example.com/', owner: { kind: p.id === 'Work' ? 'delegate' : 'session' } },
        ] })),
      });
      const rename = path.match(/^\/api\/browser\/profiles\/([^/]+)\/rename$/);
      if (rename) {
        const profile = profiles.find(p => p.id === rename[1])!;
        const { name } = JSON.parse(String(init?.body));
        if (profiles.some(p => p !== profile && p.name.toLowerCase() === name.toLowerCase())) {
          return Response.json({ error: '已经有同名的身份' }, { status: 409 });
        }
        profile.name = name;
        return Response.json(profile);
      }
      if (path === '/api/vault/status') return Response.json(memoStatus);
      if (path === '/api/vault/unlock/status') {
        return Response.json({ masterSet: true, unlocked, autoLock, expiresAt: unlocked ? expiresAt : undefined });
      }
      if (path === '/api/vault/unlock') {
        const body = JSON.parse(String(init?.body));
        if (body.password !== '1234') return Response.json({ error: '主密码错误' }, { status: 403 });
        autoLock = body.autoLock;
        expiresAt = Date.now() + autoLock.value * (autoLock.unit === 'hour' ? 3600000 : 60000);
        unlocked = true;
        return Response.json({ token: 'preview', expiresAt });
      }
      if (path === '/api/vault/lock') {
        unlocked = false;
        return Response.json({});
      }
      const base = '/api/browser/keep-login';
      if (path.startsWith(base)) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const route = path.split('?')[0].slice(base.length);
        if (!route) return Response.json(init?.method === 'POST' ? await sessions.upsert(body) : { items: await sessions.list() });
        if (route === '/check') return Response.json(await sessions.check(body.id));
        if (route === '/login') return Response.json(await sessions.login(body.id));
        if (route === '/delete') {
          await sessions.remove(body.id);
          return Response.json({ ok: true, removed: true });
        }
        return Response.json({ items: await sessions.candidates(decodeURIComponent(route.split('/')[1])) });
      }
      const history = path.match(/^\/api\/schedule\/internal\/([^/]+)\/history$/);
      if (history) return Response.json({ history: await sessions.history(decodeURIComponent(history[1]).split(':').pop()!) });
      if (path === '/api/mail/accounts') {
        const ids = (await sessions.list()).flatMap(i => i.mailAccountId ? [i.mailAccountId] : []);
        return Response.json(await Promise.all(ids.map(id => sessions.mailAccount(id))));
      }
      if (path.startsWith('/api/mail/accounts/') && init?.method === 'PUT') {
        return Response.json(await sessions.mailUpdate(decodeURIComponent(path.split('/').pop()!), JSON.parse(String(init.body))));
      }
      return original(input, init);
    };
    setOpen(true);
    return () => {
      window.fetch = original;
      setVaultUnlockToken('');
    };
  }, []);
  return { open, setOpen, renderTab };
}

export default function VaultHubLive() {
  const { open, setOpen, renderTab } = useVaultPreview();
  return <VaultHub open={open} mode={query.get('mode') === 'window' ? 'window' : 'dock'}
    renderTab={renderTab}
    target={tab === 'otp' || tab === 'account' || tab === 'note' ? { tab, itemId: query.get('itemId') ?? undefined, seq: 1 } : tab === 'sessions' ? { tab, loginId: query.get('loginId') ?? undefined, seq: 1 } : {
      tab, messageId: query.get('messageId') ?? undefined, digestId: query.get('digestId') ?? undefined, seq: 1,
    }} onClose={() => setOpen(false)} />;
}
