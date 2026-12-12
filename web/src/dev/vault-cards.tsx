// 会话流保险箱卡片调试页（?dev=vault-cards&theme=dark|light&locked=1）
// locked=1 时首次「存入保险箱」会弹解锁框（密码 1234）。
import { useEffect, useMemo, useState } from 'react';
import type { VaultCard } from '@cosyee/shared';
import '../styles/tokens.css';
import '../ui/layout/AppShell.css';
import { VaultCardView } from '../ui/flow/VaultCard';
import { makeVaultMemoMock } from './vaultMemoMock';

const now = Date.now();
const BASE: VaultCard[] = [
  { id: 'saved', kind: 'item', itemId: 'i1', title: 'Cloudflare 账号', tags: ['工作', '域名'], types: ['login'], excerpt: 'admin@example.com · 主域名 DNS 托管', action: 'saved', at: now },
  { id: 'found', kind: 'item', itemId: 'i2', title: '家里路由器与光猫的管理地址和超长超长超长的备注标题', tags: [], types: ['note'], excerpt: '光猫 192.168.1.1，路由器 10.0.0.1，超级管理员账号在背面贴纸上', action: 'found', at: now },
  { id: 'ask', kind: 'secret', itemId: 'i1', title: 'Cloudflare 账号', tags: [], types: ['login'], keys: ['login.password'], action: 'updated', state: 'pending', at: now },
  { id: 'ask2', kind: 'secret', itemId: 'i3', title: '服务器 SSH', tags: [], types: ['login'], keys: ['login.password', 'passphrase'], action: 'updated', state: 'pending', at: now },
  { id: 'done', kind: 'secret', itemId: 'i1', title: 'Cloudflare 账号', tags: [], types: ['login'], keys: ['login.password'], action: 'updated', state: 'done', at: now },
  { id: 'cancelled', kind: 'secret', itemId: 'i3', title: '服务器 SSH', tags: [], types: ['login'], keys: ['passphrase'], action: 'updated', state: 'cancelled', at: now },
  { id: 'expired', kind: 'secret', itemId: 'i3', title: '服务器 SSH', tags: [], types: ['login'], keys: ['login.password'], action: 'updated', state: 'expired', at: now },
];

export default function VaultCardsDevPage() {
  const params = new URLSearchParams(location.search);
  const theme = params.get('theme');
  const locked = params.get('locked') === '1';
  useEffect(() => {
    if (theme) document.documentElement.setAttribute('data-theme', theme === 'light' ? 'light' : 'dark');
  }, [theme]);

  const [cards, setCards] = useState(BASE);
  const client = useMemo(() => {
    const mock = makeVaultMemoMock(locked ? 'locked' : 'ready');
    return {
      ...mock,
      async replySecret(sessionId: string, cardId: string, values: Record<string, string> | null) {
        await mock.replySecret(sessionId, cardId, values);
        await new Promise((r) => setTimeout(r, 400));
        setCards((list) => list.map((c) => (c.id === cardId ? { ...c, state: values ? 'done' : 'cancelled' } : c)));
      },
    };
  }, [locked]);

  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg)', color: 'var(--text)', padding: 24 }}>
      <div data-vcard-demos style={{ display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 720, margin: '0 auto' }}>
        {cards.map((card) => (
          <div key={card.id} data-vcard-demo={card.id}>
            <VaultCardView card={card} client={client} sessionId="dev" onOpen={(c) => console.log('open', c.itemId)} />
          </div>
        ))}
      </div>
    </div>
  );
}
