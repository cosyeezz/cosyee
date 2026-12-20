import { useMemo } from 'react';
import { memoPreview, memoStatus } from './vault-hub-live-memo';
import { otpPreview } from './vault-hub-live-otp';
import { mailPreview } from './vault-hub-live-mail';
import { useEffect, useState } from 'react';
import type { VaultAutoLock } from '@cosyee/shared';
import { focusProfiles, makeClient } from './login-panel';
import { LoginTab } from '../ui/login/LoginTab';
import { VaultHub } from '../ui/vault/hub/VaultHub';
import { TABS } from '../ui/vault/hub/types';
import { setVaultUnlockToken } from '../core/vault/unlockToken';

const query = new URLSearchParams(location.search);
const tab = TABS.find(t => t.value === query.get('tab'))?.value ?? 'account';

export function useVaultPreview() {
  const renderTab = useMemo(() => {
    const render = memoPreview(mailPreview(otpPreview()));
    return ((tab, ctx) => tab === 'sessions' ? <LoginTab ctx={ctx} onOpenUrl={() => true} /> : render(tab, ctx)) as typeof render;
  }, []);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const original = window.fetch;
    const focus = query.get('scene') === 'focus';
    const sessions = makeClient(focus ? 'focus' : 'list');
    const profiles = focus ? focusProfiles.map(p => ({ ...p })) : [
      ...Array.from({ length: 6 }, (_, n) => ({ id: 'profile' + n, name: '测试身份 ' + (n + 1), running: false })),
      { id: 'default', name: '默认', running: true },
      { id: 'Work', name: '工作', running: true },
      { id: 'home', name: '家庭', running: false },
    ];
    let unlocked = query.get('scene') !== 'locked';
    let reviewing = false;
    const snapshot = { snapshotId: 'preview', deviceId: '演示设备', source: 'local', createdAt: new Date().toISOString() };
    let autoLock: VaultAutoLock = { value: 15, unit: 'minute' };
    let expiresAt = Date.now() + 900000;
    const theme = query.get('theme');
    if (theme) document.documentElement.dataset.theme = theme;
    window.fetch = async (input, init) => {
      const path = String(input);
      if (path === '/api/browser') return Response.json({ profiles });
      if (path === '/api/browser/profiles') {
        const { name } = JSON.parse(String(init?.body));
        const profile = { id: crypto.randomUUID(), name, running: false };
        profiles.push(profile);
        return Response.json(profile);
      }
      if (path === '/api/browser/tab') {
        const body = JSON.parse(String(init?.body));
        const profile = profiles.find(p => p.id === body.profile);
        if (profile) profile.running = true;
        return Response.json({ targetId: 'preview' });
      }
      const manage = path.match(/^\/api\/browser\/profiles\/([^/]+)\/(stop|delete)$/);
      if (manage) {
        const i = profiles.findIndex(p => p.id === manage[1]);
        if (i >= 0 && manage[2] === 'stop') profiles[i]!.running = false;
        if (i >= 0 && manage[2] === 'delete') profiles.splice(i, 1);
        return Response.json({ ok: true });
      }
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
      if (path === '/api/vault/snapshots') {
        const { action } = JSON.parse(String(init?.body ?? '{}'));
        if (action === 'list') return Response.json({ snapshots: [snapshot] });
        if (action === 'preview') return Response.json({
          snapshot, integrityOk: true, previewToken: 'preview', previewExpiresAt: Date.now() + 60000,
          counts: { snapshot: { accounts: 12, sites: 5, rules: 2 } }, missingExternalDeps: [],
        });
        if (action === 'restore') reviewing = true;
        if (action === 'restore.rollback' || action === 'restore.complete') reviewing = false;
        if (action === 'restore.remoteDiff') return Response.json({ diff: { localOnlyItems: 1, remoteOnlyItems: 2, modifiedItems: 3 } });
        return Response.json({ modeLabel: '仅本地', config: { retention: { daily: 7, weekly: 4 } },
          restoreSession: reviewing ? { phase: 'offline_review' } : undefined });
      }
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
        if (route === '/migration') return Response.json({ report: { total: 2, imported: 1, skipped: 0, merged: 0,
          pending: [{ sourceId: 'demo', siteId: 'example.com', reason: '无法唯一关联' }] } });
        if (route === '/action') return Response.json(await sessions.action(body.id, body.action, body.input));
        if (route === '/groups') return Response.json({ groups: init?.method === 'PUT'
          ? await sessions.saveGroups(body.groups) : await sessions.groups() });
        return new Response(null, { status: 404 });
      }
      if (path === '/api/mail/accounts') return Response.json([]);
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
