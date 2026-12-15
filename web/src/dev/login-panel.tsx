import { LoginTab } from '../ui/login/LoginTab';
import type { LoginClient } from '../ui/login/loginClient';
// 登录态面板真实组件验收页（?dev=login-panel）
// ?scene=list|empty|error 切换数据，?detail=<id> 选中某条，?add=1 打开添加表单，?theme=dark|light 切换主题。
import { useLayoutEffect, useMemo, useState } from 'react';
import type { KeepLoginGroup, KeepLoginItem } from '@cosyee/shared';
import { VaultHub } from '../ui/vault/hub/VaultHub';
import { useVaultPreview } from './vault-hub-live';

type Scene = 'list' | 'empty' | 'error';
const SCENES: Scene[] = ['list', 'empty', 'error'];

function sample(siteId: string, id: string, patch: Partial<KeepLoginItem> = {}): KeepLoginItem {
  return { siteId, id, name: siteId, vaultItemId: siteId, rowId: id, profile: 'default', logicalId: 'l1',
    account: id + '@example.com', revision: '1', url: 'https://' + siteId, reason: '网站要求重新登录',
    conflict: false, paused: false, status: 'out', ruleSource: 'builtin', ruleVersion: '1', ...patch };
}

export function makeClient(scene: Scene): LoginClient {
  const now = Date.now();
  const online = { status: 'in' as const, reason: '当前账号与登记账号一致', confirmedAt: now - 3600000 };
  let items = scene === 'empty' ? [] : [
    sample('chatgpt.com', 'chat'),
    sample('chatgpt.com', 'work', { ...online, profile: 'Work', logicalId: 'l2' }),
    sample('bilibili.com', 'b1', online),
    sample('bilibili.com', 'b2', { profile: 'Work', logicalId: 'l2' }),
    sample('linux.do', 'linux', { ...online, cooldownUntil: now + 3600000, nextAt: now + 7200000 }),
    ...Array.from({ length: 6 }, (_, i) => sample('accounts.google.com', 'g' + i, {
      profile: 'profile' + i, logicalId: 'g' + i, status: 'unknown', reason: '短用户名无法与邮箱直接比对',
    })),
    sample('example.com', 'new', { profile: '', logicalId: '', reason: '请先绑定身份', ruleSource: 'generic' }),
  ];
  let groups: KeepLoginGroup[] = [];
  return {
    list: async () => { if (scene === 'error') throw new Error('服务不可用'); return items; },
    groups: async () => groups,
    saveGroups: async next => (groups = next),
    upsert: async input => {
      const prev = items.find(i => i.id === input.id);
      const updated = { ...(prev ?? sample(new URL(input.url!).host, crypto.randomUUID())), ...input };
      if (input.profile !== undefined) {
        updated.logicalId = input.profile;
        updated.status = input.profile ? 'unknown' : 'out';
        updated.reason = input.profile ? '等待检查' : '请先绑定身份';
      }
      items = [...items.filter(i => i.id !== input.id), updated];
      return updated;
    },
    check: async id => items.find(i => i.id === id)!,
    action: async (id, action) => action === 'open' ? items.find(i => i.id === id) : { versions: [], gaps: ['演示环境不保存规则'] },
  };
}

export default function LoginPanelDevPage() {
  const params = new URLSearchParams(location.search);
  const [scene, setScene] = useState<Scene>(() => (SCENES.includes(params.get('scene') as Scene) ? (params.get('scene') as Scene) : 'list'));
  const [theme, setTheme] = useState<'dark' | 'light'>(() => (params.get('theme') === 'light' ? 'light' : 'dark'));
  const detail = params.get('detail') ?? undefined;
  const add = params.get('add') === '1';
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  const client = useMemo(() => makeClient(scene), [scene]);

  const { open, renderTab } = useVaultPreview();

  useLayoutEffect(() => {
    if (!add) return;
    const t = window.setTimeout(() => {
      Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.getAttribute('aria-label') === '添加登录态')?.click();
    }, 300);
    return () => window.clearTimeout(t);
  }, [add, scene]);

  return (
    <div style={{ background: 'var(--bg)', color: 'var(--text)', padding: 16, display: 'flex', gap: 8, fontSize: 12 }}>
      {SCENES.map((s) => (
        <button className="ui-btn" key={s} type="button" aria-pressed={scene === s} onClick={() => setScene(s)}>{s}</button>
      ))}
      <button className="ui-btn" type="button" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? '浅色' : '深色'}</button>
      <VaultHub key={scene} open={open} mode="dock" onClose={() => undefined}
        target={{ tab: 'sessions', loginId: detail, seq: 1 }}
        renderTab={(tab, ctx) => tab === 'sessions'
          ? <LoginTab ctx={ctx} client={client} onOpenUrl={() => undefined} />
          : renderTab(tab, ctx)} />
    </div>
  );
}
