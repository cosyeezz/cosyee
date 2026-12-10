// 邮件面板真实组件验收页（?dev=mail）
// 假数据客户端：?scene=ready|empty|error 切换场景，?theme=dark|light 切换主题。
import { useLayoutEffect, useMemo, useState } from 'react';
import type { MailAccount, MailListResponse, MailMessage, MailPreset, MailSummary } from '@cosyee/shared';
import MailPanel, { type MailClient } from '../ui/mail/MailPanel';

type Scene = 'ready' | 'empty' | 'error';
const SCENES: { id: Scene; name: string }[] = [
  { id: 'ready', name: '三个邮箱' },
  { id: 'empty', name: '未添加' },
  { id: 'error', name: '有账号连不上' },
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PRESETS: MailPreset[] = [
  { id: 'gmail', name: 'Gmail', host: 'imap.gmail.com', port: 993, secure: true, domains: ['gmail.com', 'googlemail.com'], note: '需先开启两步验证，再生成 16 位应用密码；Google Workspace 账号可能被管理员禁用。', helpUrl: 'https://myaccount.google.com/apppasswords' },
  { id: 'qq', name: 'QQ 邮箱', host: 'imap.qq.com', port: 993, secure: true, domains: ['qq.com', 'foxmail.com'], note: 'QQ 邮箱设置 → 账号 → 开启 IMAP 服务后生成授权码。' },
  { id: '163', name: '网易 163', host: 'imap.163.com', port: 993, secure: true, domains: ['163.com'], note: '设置 → POP3/SMTP/IMAP → 开启 IMAP，使用客户端授权密码。' },
  { id: 'outlook', name: 'Outlook', host: 'outlook.office365.com', port: 993, secure: true, domains: ['outlook.com', 'hotmail.com', 'live.com'], note: '个人 Outlook.com 已停用基本认证，可能无法连接。' },
  { id: 'custom', name: '自定义 IMAP', host: '', port: 993, secure: true, domains: [] },
];

const ACCOUNTS: MailAccount[] = [
  { id: 'a1', label: '个人', email: 'lin.personal@gmail.com', host: 'imap.gmail.com', port: 993, secure: true, user: 'lin.personal@gmail.com', color: '#4f8cff', proxy: 'auto', mailbox: 'INBOX', createdAt: 0 },
  { id: 'a2', label: '工作', email: 'lin.work.longaddress@gmail.com', host: 'imap.gmail.com', port: 993, secure: true, user: 'lin.work.longaddress@gmail.com', color: '#e0803a', proxy: 'socks5://127.0.0.1:7890', mailbox: 'INBOX', createdAt: 0 },
  { id: 'a3', label: '', email: '10086@qq.com', host: 'imap.qq.com', port: 993, secure: true, user: '10086@qq.com', color: '#3bb37a', proxy: 'none', mailbox: 'INBOX', createdAt: 0 },
];

const SENDERS = [
  ['GitHub', 'noreply@github.com', '[cosyee] 新的 Pull Request：邮件聚合模块 #482'],
  ['Google', 'no-reply@accounts.google.com', '安全提醒：有新的应用密码已创建'],
  ['张三', 'zhangsan@example.com', '周五的评审会议改到下午三点，附件是更新后的议程和上周遗留问题清单，请提前过一遍'],
  ['Stripe', 'receipts@stripe.com', 'Your receipt from Example Inc. #2291-0042'],
  ['QQ邮箱团队', '10000@qq.com', '欢迎使用 QQ 邮箱'],
  ['', 'alerts@monitoring.example.net', '[告警] api-gateway 5xx 比例超过阈值'],
  ['李四', 'lisi@example.org', 'Re: 关于下季度预算'],
  ['Medium Daily Digest', 'noreply@medium.com', 'The quiet rise of local-first software'],
];

function makeItems(): MailSummary[] {
  const now = Date.now();
  const out: MailSummary[] = [];
  for (let i = 0; i < 130; i++) {
    const [name, address, subject] = SENDERS[i % SENDERS.length];
    const acct = ACCOUNTS[i % 3];
    out.push({
      id: `${acct.id}:1:${1000 - i}`,
      accountId: acct.id,
      subject: i >= SENDERS.length ? `${subject}（${Math.floor(i / SENDERS.length)}）` : subject,
      from: { name, address },
      date: now - i * 3.7 * 3600_000 - 600_000,
      seen: i % 3 !== 0,
      flagged: false,
      size: 4000 + i * 37,
      hasAttachments: i % 4 === 2,
    });
  }
  return out;
}

const HTML = `
<div style="max-width:600px;margin:0 auto;font-family:Arial,sans-serif">
  <img src="https://example.com/logo.png" width="120" alt="Logo">
  <h2 style="color:#24292f">邮件聚合模块</h2>
  <p>你好，这是一封带远程图片的 HTML 邮件。远程图片默认被拦截，点「显示图片」后加载。</p>
  <table style="width:100%;border-collapse:collapse"><tr><td style="border:1px solid #ddd;padding:8px">项目</td><td style="border:1px solid #ddd;padding:8px">cosyee</td></tr></table>
  <p><a href="https://github.com">在 GitHub 上查看</a></p>
  <script>document.body.innerHTML='脚本被执行了'</script>
</div>`;

function makeClient(scene: Scene): MailClient {
  let accounts = scene === 'empty' ? [] : ACCOUNTS.slice();
  const items = makeItems();
  let window = 50;
  return {
    accounts: async () => { await sleep(150); return accounts.slice(); },
    presets: async () => PRESETS,
    add: async (i) => {
      await sleep(900);
      if (i.password === 'bad') throw new Error('AUTHENTICATIONFAILED: [AUTHENTICATIONFAILED] Invalid credentials (Failure)');
      const a: MailAccount = { id: `n${accounts.length}`, label: i.label ?? '', email: i.email, host: i.host, port: i.port, secure: i.secure, user: i.email, color: '#a070e0', proxy: i.proxy ?? 'auto', mailbox: 'INBOX', createdAt: Date.now() };
      accounts.push(a);
      return a;
    },
    update: async (id, i) => {
      await sleep(600);
      accounts = accounts.map((a) => (a.id === id ? { ...a, ...i, password: undefined } as MailAccount : a));
      return accounts.find((a) => a.id === id)!;
    },
    remove: async (id) => { await sleep(300); accounts = accounts.filter((a) => a.id !== id); return { ok: true }; },
    test: async (i) => {
      await sleep(800);
      return i.password === 'bad' ? { ok: false, message: 'AUTHENTICATIONFAILED: Invalid credentials (Failure)' } : { ok: true };
    },
    list: async (o): Promise<MailListResponse> => {
      await sleep(400);
      if (o.more) window = Math.min(500, window + 50);
      const live = new Set(accounts.map((a) => a.id));
      let pool = items.filter((m) => live.has(m.accountId));
      const errors = scene === 'error' ? [{ accountId: 'a2', message: 'Connection timed out after 15000ms (connect ETIMEDOUT 142.250.157.108:993)' }] : [];
      if (scene === 'error') pool = pool.filter((m) => m.accountId !== 'a2');
      if (o.account) pool = pool.filter((m) => m.accountId === o.account);
      if (o.q) pool = pool.filter((m) => m.subject.includes(o.q!) || m.from?.name.includes(o.q!));
      const perAcct = Math.ceil(window / 1);
      const capped = pool.slice(0, Math.min(pool.length, perAcct * (o.account ? 1 : 3)));
      const unread: Record<string, number> = {};
      for (const a of accounts) unread[a.id] = items.filter((m) => m.accountId === a.id && !m.seen).length;
      const off = o.offset ?? 0;
      return { items: capped.slice(off, off + (o.limit ?? 50)), total: capped.length, hasMore: capped.length < pool.length, unread, errors };
    },
    message: async (id) => {
      await sleep(350);
      const s = items.find((m) => m.id === id)!;
      s.seen = true;
      const idx = items.indexOf(s);
      const m: MailMessage = {
        id,
        accountId: s.accountId,
        subject: s.subject,
        from: s.from,
        to: [{ name: '林', address: ACCOUNTS.find((a) => a.id === s.accountId)!.email }],
        cc: idx % 2 ? [{ name: '王五', address: 'wangwu@example.com' }] : [],
        date: s.date,
        seen: true,
        html: idx % 2 === 0 ? HTML : '',
        text: '你好，\n\n这是一封纯文本邮件，用来验证换行与长链接 https://example.com/a/very/long/path/that/should/wrap/instead/of/overflowing/the/reader/column 的显示。\n\n—— 张三',
        attachments: s.hasAttachments ? [{ filename: '议程-2026Q4-更新版.pdf', size: 248_331, contentType: 'application/pdf' }, { filename: 'photo.jpg', size: 1_830_221, contentType: 'image/jpeg' }] : [],
      };
      return m;
    },
    setSeen: async (id, seen) => {
      await sleep(250);
      const s = items.find((m) => m.id === id);
      if (s) s.seen = seen;
      return { ok: true };
    },
  };
}

export default function MailDevPage() {
  const params = new URLSearchParams(location.search);
  const [scene, setScene] = useState<Scene>(() => (SCENES.some((s) => s.id === params.get('scene')) ? (params.get('scene') as Scene) : 'ready'));
  const [theme, setTheme] = useState<'dark' | 'light'>(() => (params.get('theme') === 'light' ? 'light' : 'dark'));
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  const client = useMemo(() => makeClient(scene), [scene]);

  return (
    <div style={{ padding: 16, display: 'flex', gap: 8, fontSize: 12 }}>
      {SCENES.map((s) => (
        <button key={s.id} type="button" aria-pressed={scene === s.id} onClick={() => setScene(s.id)}>{s.name}</button>
      ))}
      <button type="button" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? '浅色' : '深色'}</button>
      <MailPanel key={scene} open onClose={() => undefined} client={client} />
    </div>
  );
}
