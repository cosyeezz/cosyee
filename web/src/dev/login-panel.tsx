import { LoginTab } from '../ui/login/LoginTab';
import type { LoginClient } from '../ui/login/loginClient';
// 登录态面板真实组件验收页（?dev=login-panel）
// ?scene=list|focus|empty|error 切换数据，?detail=<id> 选中某条，?add=1 打开添加表单，?theme=dark|light 切换主题。
import { useLayoutEffect, useMemo, useState } from 'react';
import type { KeepLoginGroup, KeepLoginItem } from '@cosyee/shared';
import { VaultHub } from '../ui/vault/hub/VaultHub';
import { useVaultPreview } from './vault-hub-live';

type Scene = 'list' | 'empty' | 'error' | 'focus';
const SCENES: Scene[] = ['list', 'empty', 'error', 'focus'];

function sample(siteId: string, id: string, patch: Partial<KeepLoginItem> = {}): KeepLoginItem {
  return { siteId, id, name: siteId, vaultItemId: siteId, rowId: id, profile: 'default', logicalId: 'l1',
    account: id + '@example.com', revision: '1', url: 'https://' + siteId, reason: '网站要求重新登录',
    conflict: false, paused: false, status: 'out', ruleSource: 'builtin', ruleVersion: '1', ...patch };
}

export const focusProfiles = [
  { id: 'default', name: '工作 A', running: true },
  { id: 'work-b', name: '工作 B', running: false },
  { id: 'personal', name: '个人 B', running: false },
  { id: 'study', name: '学习 C', running: false },
  { id: 'community', name: '社区 D', running: false },
  { id: 'spare', name: '备用 E', running: false },
];

function focusItems(now: number) {
  const row = (host: string, id: string, n: number, user: string, hours: number, status: KeepLoginItem['status'] = 'in') => {
    const profile = focusProfiles[n]!.id;
    const hour = 3600000;
    const checked = now - 18 * 60000;
    const reason = status === 'in' ? '账号一致' : '等待人工确认';
    const check = (ago: number, state: KeepLoginItem['status']) => ({
      at: checked - ago * hour, status: state, reason: state === 'out' ? '已退出' : reason,
      ruleSource: 'builtin' as const, ruleVersion: '3',
    });
    return sample(host, id, {
      profile, logicalId: profile, account: user + '@example.com', paused: true, status, reason,
      attemptAt: checked, confirmedAt: status === 'in' ? checked : undefined, ruleVersion: '3',
      history: [check(hours + 42, 'in'), check(hours + 28, 'out'), check(hours, 'in'), check(0, status)],
    });
  };
  return [
    row('chatgpt.com', 'chat', 0, 'lin.work', 19),
    row('chatgpt.com', 'studio', 1, 'studio', 10, 'unknown'),
    row('chatgpt.com', 'personal', 2, 'lin.personal', 48),
    row('chatgpt.com', 'study', 3, 'study.demo', 32),
    row('chatgpt.com', 'contact', 4, 'contact', 72),
    row('gitlab.com', 'gitlab', 0, 'lin.work', 72),
    row('outlook.com', 'outlook', 0, 'lin.work', 55),
    row('claude.ai', 'claude', 1, 'studio', 42),
    row('github.com', 'github', 2, 'lin.personal', 24),
  ];
}

export function makeClient(scene: Scene): LoginClient {
  const now = Date.now();
  const online = { status: 'in' as const, reason: '当前账号与登记账号一致', confirmedAt: now - 3600000 };
  let items = scene === 'empty' ? [] : scene === 'focus' ? focusItems(now) : [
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
  let groups: KeepLoginGroup[] = scene === 'focus' ? [
    { id: 'main', name: '常用', sites: ['chatgpt.com'] },
    { id: 'team', name: '工作协作', sites: ['gitlab.com', 'outlook.com', 'claude.ai', 'github.com'] },
  ] : [];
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
      if (updated.profile && items.some(i => i.id !== updated.id && i.profile === updated.profile && i.siteId === updated.siteId)) {
        throw new Error('该身份已绑定此网站的其他账号');
      }
      items = prev ? items.map(i => i.id === prev.id ? updated : i) : [...items, updated];
      return updated;
    },
    check: async id => {
      const row = items.find(i => i.id === id)!;
      const at = Date.now();
      const next = { ...row, attemptAt: at, history: [...(row.history ?? []), {
        at, status: row.status, reason: row.reason, ruleSource: row.ruleSource, ruleVersion: row.ruleVersion,
      }] };
      items = items.map(i => i.id === id ? next : i);
      return next;
    },
    action: async (id, action, input) => {
      const row = items.find(i => i.id === id);
      if (!row) throw new Error('记录不存在');
      if (action === 'open') return row;
      if (action === 'map') {
        const { profile } = input as { profile: string };
        if (!row.logicalId || items.some(i => i.profile === profile && i.logicalId !== row.logicalId)) {
          throw new Error('本机身份不可用');
        }
        items = items.map(i => i.logicalId !== row.logicalId ? i :
          { ...i, profile, status: 'unknown', reason: '等待检查', history: [], attemptAt: undefined, confirmedAt: undefined });
        return items.find(i => i.id === id);
      }
      if (action === 'confirm' || action === 'verifyId') {
        const at = Date.now();
        const next: KeepLoginItem = { ...row, attemptAt: at, confirmedAt: at, status: 'in', reason: '已手动确认', manual: true,
          history: [...(row.history ?? []), { at, status: 'in', manual: true, reason: '已手动确认',
            ruleSource: row.ruleSource, ruleVersion: row.ruleVersion }] };
        items = items.map(i => i.id === id ? next : i);
        return next;
      }
      return { versions: [], gaps: ['演示环境不保存规则'] };
    },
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
