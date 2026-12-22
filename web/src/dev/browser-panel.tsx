// 内置浏览器面板调试页：http://127.0.0.1:5273/?dev=browser-panel
// 用假的接口和推流渲染真实的 BrowserPanel，不连服务端、不启动 Chrome。
// 参数：remote=1 远程布局；headless=1 没有窗口的主机；owner=user 用户暂停了当前页签；ai=main|child AI 正在操作；
//       display=front|hidden|closed；case=alert|confirm|prompt|select|file|auth|down|missing|blank|preparing（虚拟机准备中）|multi（多代理页签）；
//       pop=1 独立窗口；popover=1 窄栏页签列表展开；menu=1 页签右键菜单展开
import '../styles/tokens.css';
import '../styles/motion.css';
import '../ui/layout/AppShell.css';
import '../ui/kit/kit.css';
import { useEffect, useState } from 'react';
import { BrowserPanel } from '../ui/browser/BrowserPanel';

const q = new URLSearchParams(location.search);
const remote = q.get('remote') === '1';
const kase = q.get('case') ?? '';
const state = {
  display: q.get('headless') === '1' ? 'headless' : (q.get('display') ?? 'front'),
  viewing: String(1).padStart(32, '0'),
  paused: q.get('owner') === 'user',
  tabOwner: { kind: 'user' as const, caller: 'main', label: '用户' },
  ai: { active: !!q.get('ai'), ...(q.get('ai') === 'child' ? { caller: 'dlg_1', label: '子代理' } : {}) },
  picking: q.get('picking') === '1',
};
const PAGE = { w: 1280, h: 800 };
const id = (n: number) => String(n).padStart(32, '0');
const icon = (bg: string, ch: string) =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="4" fill="${bg}"/><text x="8" y="12" font-size="11" font-family="sans-serif" font-weight="700" text-anchor="middle" fill="white">${ch}</text></svg>`)}`;

const tabs = kase === 'blank'
  ? [{ targetId: id(1), url: 'about:blank', title: '', active: true, type: 'page' }]
  : [
      { targetId: id(1), url: 'https://shop.example.com/orders', title: '我的订单 - 示例商城', active: true, type: 'page', favicon: icon('#d9601a', '商') },
      { targetId: id(2), url: 'https://docs.example.com/guide/start', title: '快速开始 · 产品文档', active: false, type: 'page', favicon: icon('#1f7a5c', '文') },
      { targetId: id(3), url: 'https://news.example.com/', title: '今日要闻', active: false, type: 'page', loading: true },
    ];
const children = [{ targetId: id(4), url: 'https://search.example.com/?q=agent', title: '搜索：agent', active: false, session: 's1', caller: 'dlg_1', favicon: icon('#3a5bbf', '搜') }];
// 多代理：本会话、另一个主会话（AI 正在操作）、它的子代理、一个被用户暂停的页签
const others = [
  { targetId: id(5), url: 'https://calendar.example.com/week', title: '本周日程 · 团队日历', owner: { kind: 'session' as const, caller: 's1abc', label: '整理上周的订单', sessionId: 'sess-1' }, favicon: icon('#7a5c1f', '历') },
  { targetId: id(6), url: 'https://github.com/example/repo/pull/42', title: '修复页签归属与移交时的在途命令 · Pull Request #42', owner: { kind: 'session' as const, caller: 's2xyz', label: '看一下这个 PR 的问题', sessionId: 'sess-2' }, ai: true, favicon: icon('#333', 'G') },
  { targetId: id(7), url: 'https://linux.do/t/topic/123', title: '内置浏览器页签归属的设计讨论', owner: { kind: 'delegate' as const, caller: 'dlg_9', label: '读帖子并总结' }, paused: true, favicon: icon('#a0503a', 'L') },
];
const multi = kase === 'multi';
const profile = (pid: string, name: string, running: boolean) => ({ id: pid, name, running, display: 'hidden' as const, owner: 'ai' as const, url: null, title: null, viewers: 1 });

function drawPage(): string {
  const c = document.createElement('canvas');
  c.width = PAGE.w;
  c.height = PAGE.h;
  const g = c.getContext('2d')!;
  const box = (x: number, y: number, w: number, h: number, f: string) => { g.fillStyle = f; g.beginPath(); g.roundRect(x, y, w, h, 8); g.fill(); };
  const text = (s: string, x: number, y: number, f: string, size = 14, weight = 400) => { g.fillStyle = f; g.font = `${weight} ${size}px "Segoe UI","Microsoft YaHei",sans-serif`; g.fillText(s, x, y); };
  g.fillStyle = '#f6f7f9';
  g.fillRect(0, 0, PAGE.w, PAGE.h);
  g.fillStyle = '#fff';
  g.fillRect(0, 0, PAGE.w, 64);
  text('示例商城', 40, 40, '#d9601a', 20, 700);
  ['首页', '分类', '我的订单', '消息'].forEach((s, i) => text(s, 200 + i * 96, 39, i === 2 ? '#111' : '#666', 15, i === 2 ? 600 : 400));
  text('我的订单', 320, 124, '#111', 24, 700);
  for (let i = 0; i < 4; i++) {
    const y = 152 + i * 148;
    box(320, y, 640, 132, '#fff');
    box(340, y + 20, 92, 92, ['#f3d9c6', '#cfe3d8', '#d5dbef', '#ece0c8'][i]!);
    text(['手冲咖啡壶 600ml', '亚麻桌布 140×200', '机械键盘 87 键', '便携台灯'][i]!, 452, y + 44, '#222', 16, 600);
    text('已签收 · 12 月 8 日', 452, y + 72, '#888', 13);
    text(['¥ 168.00', '¥ 96.00', '¥ 429.00', '¥ 79.00'][i]!, 452, y + 102, '#222', 15, 600);
    box(850, y + 78, 92, 34, '#d9601a');
    text('再次购买', 866, y + 100, '#fff', 14);
  }
  return c.toDataURL('image/jpeg', 0.85).split(',')[1]!;
}

const PROMPTS: Record<string, object> = {
  alert: { type: 'cosyee_dialog', id: 'd1', kind: 'alert', message: '库存不足，请稍后再试。', url: 'https://shop.example.com/orders' },
  confirm: { type: 'cosyee_dialog', id: 'd1', kind: 'confirm', message: '确定取消这笔订单吗？取消后优惠券不会退回。', url: 'https://shop.example.com/orders' },
  prompt: { type: 'cosyee_dialog', id: 'd1', kind: 'prompt', message: '给这个地址起个名字', defaultValue: '公司', url: 'https://shop.example.com/address' },
  select: {
    type: 'cosyee_select', id: 's1', rect: { x: 340, y: 230, w: 220, h: 34 }, multiple: false,
    options: [{ label: '顺丰速运', disabled: false, selected: true, group: '快递' }, { label: '中通快递', disabled: false, selected: false, group: '快递' }, { label: '邮政 EMS（暂不可用）', disabled: true, selected: false, group: '快递' }, { label: '到店自取', disabled: false, selected: false, group: '其他' }],
  },
  file: { type: 'cosyee_file', id: 'f1', multiple: true, accept: 'image/*' },
  auth: { type: 'cosyee_auth', id: 'a1', origin: 'https://intranet.example.com', realm: 'Staff Only' },
};

class MockSocket extends EventTarget {
  static OPEN = 1;
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  constructor(readonly url: string) {
    super();
    setTimeout(() => {
      if (kase === 'down') {
        this.push({ type: 'cosyee_error', message: 'Chrome 没有启动成功' });
        this.readyState = 3;
        this.onclose?.();
        return;
      }
      this.readyState = 1;
      this.onopen?.();
      if (kase === 'preparing') {
        this.push({ type: 'cosyee_state', display: 'closed', progress: '正在检查账号出口并准备虚拟机浏览器，首次安装可能需要几分钟。' });
        return;
      }
      this.push({ type: 'cosyee_state', ...state });
      this.push({ type: 'tabs', tabs });
      this.push({ type: 'cosyee_titles', tabs });
      if (kase !== 'blank') {
        this.push({
          type: 'cosyee_tabs',
          viewing: state.viewing,
          tabs: [
            ...tabs.map((t) => ({ targetId: t.targetId, url: t.url, title: t.title, owner: { kind: 'user', caller: 'main', label: '用户' }, paused: state.paused && t.active, ai: false, active: t.active })),
            ...children.map((c) => ({ targetId: c.targetId, url: c.url, title: c.title, owner: { kind: 'delegate', caller: c.caller, label: '子代理' }, paused: false, ai: state.ai.active, active: false })),
            ...(multi ? others.map((o) => ({ targetId: o.targetId, url: o.url, title: o.title, owner: o.owner, paused: !!o.paused, ai: !!o.ai, active: false, favicon: o.favicon })) : []),
          ],
        });
      }
      if (!url.includes('view=state')) this.push({ type: 'frame', seq: 1, data: drawPage(), metadata: { deviceWidth: PAGE.w, deviceHeight: PAGE.h } });
      const p = PROMPTS[kase];
      if (p) setTimeout(() => this.push(p), 120);
    }, 60);
  }
  push(m: object) {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
  send(s: string) {
    const m = JSON.parse(s) as { type: string };
    ((window as unknown as { __sent?: object[] }).__sent ??= []).push(m);
  }
  close() {
    this.readyState = 3;
  }
}

const realFetch = window.fetch.bind(window);
const json = (o: unknown) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
window.fetch = async (input, init) => {
  const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href);
  if (!u.pathname.startsWith('/api/')) return realFetch(input, init);
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
  ((window as unknown as { __calls?: object[] }).__calls ??= []).push({ path: u.pathname, body });
  if (u.pathname === '/api/browser') {
    return json({ installed: kase !== 'missing', headless: state.display === 'headless', profiles: [profile('default', '默认', true), profile('a1b2c3d4', '淘宝-小号', false)] });
  }
  if (u.pathname === '/api/browser/targets') {
    return json({ targets: [
      { kind: 'user', caller: 'main', label: '用户' },
      { kind: 'session', caller: 's1abc', label: '整理上周的订单', sessionId: 'sess-1' },
      { kind: 'delegate', caller: 'dlg_9', label: '读帖子并总结', parentCaller: 's2xyz' },
      { kind: 'session', caller: 's2xyz', label: '看一下这个 PR 的问题', sessionId: 'sess-2' },
    ] });
  }
  if (u.pathname === '/api/browser/marks') {
    return json({ bookmarks: [{ id: 'b1', url: 'https://shop.example.com/', title: '示例商城' }, { id: 'b2', url: 'https://docs.example.com/', title: '产品文档' }], pins: [{ id: 'p1', url: 'https://mail.example.com/', title: '邮箱', targetId: null }] });
  }
  if (u.pathname === '/api/browser/history') return json({ items: [{ url: 'https://shop.example.com/orders', title: '我的订单', bookmark: true }, { url: 'https://shop.example.com/cart', title: '购物车' }] });
  if (u.pathname === '/api/browser/display') state.display = body.action === 'front' ? 'front' : 'hidden';
  if (u.pathname === '/api/browser/control') state.paused = body.owner === 'user';
  if (u.pathname === '/api/browser/pick-mode') state.picking = body.on === true;
  live?.push({ type: 'cosyee_state', ...state });
  return json({ ok: true });
};
let live: MockSocket | null = null;
const RealSocket = window.WebSocket;
window.WebSocket = new Proxy(RealSocket, {
  construct(T, args: [string]) {
    if (!String(args[0]).includes('/api/browser/stream')) return new T(...args);
    live = new MockSocket(String(args[0]));
    return live as unknown as WebSocket;
  },
});

/** 背后的假主界面：看面板怎么让出位置 */
function Backdrop() {
  return (
    <div className="cz-shell">
      <div className="cz-shell__center">
        <div className="cz-shell__top"><div className="cz-shell__header"><strong>整理上周的订单</strong></div></div>
        <div className="cz-shell__main">
          <div style={{ maxWidth: 640, margin: '0 auto', padding: 'var(--sp-5)', color: 'var(--text-2)', lineHeight: 1.8 }}>
            <p>已经打开订单页，正在逐条核对签收状态。</p>
            <p>共 4 笔订单，其中 3 笔已签收，1 笔还在路上。</p>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function BrowserPanelDev() {
  const [open, setOpen] = useState(true);
  // 截图用：等面板画出来后展开窄栏页签列表或页签右键菜单
  useEffect(() => {
    if (q.get('popover') !== '1' && q.get('menu') !== '1') return;
    const t = setTimeout(() => {
      if (q.get('popover') === '1') {
        document.querySelector<HTMLButtonElement>('.cz-brs__more')?.click();
      } else {
        const tab = document.querySelectorAll<HTMLElement>('.cz-brt__tab')[1];
        if (tab) {
          const r = tab.getBoundingClientRect();
          tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.bottom }));
        }
      }
    }, 900);
    return () => clearTimeout(t);
  }, []);
  return (
    <>
      <Backdrop />
      {open && <BrowserPanel remote={remote} sessionId="sess-1" onClose={() => setOpen(false)} onPick={() => true} onPopout={q.get('pop') === '1' ? () => {} : undefined} />}
    </>
  );
}
