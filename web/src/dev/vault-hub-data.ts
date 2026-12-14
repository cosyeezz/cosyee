// 保险箱整合面板预览页（vault-hub.tsx）的静态 mock 数据，只供稿件使用。

export type HubTab = 'account' | 'note' | 'otp' | 'sessions' | 'mail';

const NOW = Date.now();
const M = 60_000;
const H = 60 * M;
const D = 24 * H;

export interface Account {
  id: string;
  title: string;
  user: string;
  url: string;
  tag: string;
  hue: number;
  otpId?: string;
  mailId?: string;
  password: string;
  updated: number;
  note?: string;
  recovery?: string;
}

export const ACCOUNTS: Account[] = [
  { id: 'a-gh', title: 'GitHub', user: 'dane-dev', url: 'github.com', tag: '工作', hue: 250, otpId: 'o-gh', password: 'Gh!2026-dane', updated: NOW - 3 * D, note: '个人主账号，组织 cosyee 的 owner。恢复码放在备忘「GitHub 恢复码」。', recovery: '已保存 10 个' },
  { id: 'a-google', title: 'Google', user: 'dane.work@gmail.com', url: 'accounts.google.com', tag: '工作', hue: 210, otpId: 'o-google', mailId: 'gmail', password: 'G00gle#work', updated: NOW - 12 * D, note: '工作邮箱，绑定了手机 +86 138****0021。' },
  { id: 'a-aliyun', title: '阿里云', user: 'dane@corp.example.com', url: 'aliyun.com', tag: '工作', hue: 28, otpId: 'o-aliyun', password: 'Aliyun_88!x', updated: NOW - 30 * D, note: '主账号只做账单，日常用 RAM 子账号 ops-dane。' },
  { id: 'a-cmb', title: '招商银行', user: '6225 **** 8812', url: 'cmbchina.com', tag: '金融', hue: 0, password: '828112', updated: NOW - 90 * D, note: '查询密码与取款密码不同，取款密码不存这里。' },
  { id: 'a-cf', title: 'Cloudflare', user: 'dane.work@gmail.com', url: 'dash.cloudflare.com', tag: '工作', hue: 32, otpId: 'o-cf', password: 'cf-Edge-77', updated: NOW - 5 * D },
  { id: 'a-notion', title: 'Notion', user: 'dane.work@gmail.com', url: 'notion.so', tag: '个人', hue: 40, password: 'n0tion.pages', updated: NOW - 45 * D },
  { id: 'a-vpn', title: '公司 VPN', user: 'zhangsan', url: 'vpn.corp.example.com', tag: '工作', hue: 160, password: 'Abc12345', updated: NOW - 2 * D, note: '工作日 9 点后才能连；断线后等 30 秒再重连。' },
  { id: 'a-steam', title: 'Steam', user: 'dane_plays', url: 'store.steampowered.com', tag: '个人', hue: 220, password: 'st3am-Library', updated: NOW - 120 * D },
];

export interface Note {
  id: string;
  title: string;
  tag: string;
  updated: number;
  body: string;
}

export const NOTES: Note[] = [
  { id: 'n-wifi', title: '公司 Wi-Fi', tag: '工作', updated: NOW - 2 * H, body: '网络名  CORP-5G\n密码  Welcome@2026\n\n访客网络 CORP-Guest 每周一换密码，前台贴纸上有。\n打印机在 3 楼茶水间旁边，IP 10.0.3.21。' },
  { id: 'n-router', title: '家里路由器', tag: '家', updated: NOW - 6 * D, body: '管理地址  192.168.31.1\n管理密码  Mi-router-0921\n\n宽带账号 0571xxxx8812，密码在合同背面。\n光猫超级密码：telecomadmin / admintelecom' },
  { id: 'n-gh-recovery', title: 'GitHub 恢复码', tag: '工作', updated: NOW - 3 * D, body: 'a1b2c-3d4e5  f6g7h-8i9j0\nk1l2m-3n4o5  p6q7r-8s9t0\nu1v2w-3x4y5  z6a7b-8c9d0\ne1f2g-3h4i5  j6k7l-8m9n0\no1p2q-3r4s5  t6u7v-8w9x0\n\n用掉一个就划掉一个。' },
  { id: 'n-servers', title: '服务器 IP 列表', tag: '工作', updated: NOW - 14 * D, body: 'prod-web-1  47.96.12.34   ubuntu 22.04\nprod-web-2  47.96.12.35   ubuntu 22.04\nprod-db     10.0.8.11     只内网\nstaging     121.40.66.2   密钥 ~/.ssh/staging_ed25519' },
  { id: 'n-insure', title: '保险单号', tag: '家', updated: NOW - 60 * D, body: '车险  PDAA2026330100000123  到期 2027-03-02\n重疾险  P0001234567  年缴 6 月 18 日\n医保卡号见钱包。' },
];

export interface Otp {
  id: string;
  issuer: string;
  account: string;
  hue: number;
  seed: number;
  accountId?: string;
  mailId?: string;
  added: number;
}

export const OTPS: Otp[] = [
  { id: 'o-gh', issuer: 'GitHub', account: 'dane-dev', hue: 250, seed: 7, accountId: 'a-gh', added: NOW - 200 * D },
  { id: 'o-google', issuer: 'Google', account: 'dane.work@gmail.com', hue: 210, seed: 13, accountId: 'a-google', mailId: 'gmail', added: NOW - 320 * D },
  { id: 'o-aliyun', issuer: '阿里云', account: 'dane@corp.example.com', hue: 28, seed: 29, accountId: 'a-aliyun', added: NOW - 90 * D },
  { id: 'o-cf', issuer: 'Cloudflare', account: 'dane.work@gmail.com', hue: 32, seed: 41, accountId: 'a-cf', mailId: 'gmail', added: NOW - 40 * D },
  { id: 'o-ms', issuer: 'Microsoft', account: 'dane@outlook.com', hue: 200, seed: 53, mailId: 'outlook', added: NOW - 12 * D },
  { id: 'o-npm', issuer: 'npm', account: 'dane-dev', hue: 0, seed: 67, added: NOW - 7 * D },
];

/** 稿件用的伪动态码：同一个 30 秒窗口内不变。 */
export function otpCode(seed: number, now: number): string {
  const win = Math.floor(now / 30_000);
  const n = Math.abs(Math.sin(seed * 9301 + win * 49297)) * 1e6;
  return String(Math.floor(n)).padStart(6, '0');
}

export type SessionState = 'ok' | 'risk' | 'out' | 'off';

export interface Session {
  id: string;
  site: string;
  account: string;
  url: string;
  hue: number;
  state: SessionState;
  error?: string;
  lastCheck: number;
  nextDue?: number;
  expires?: number;
  interval: number;
  profile: string;
  source: '社交' | '邮箱' | '手动';
  cookies: { name: string; domain: string; expires: number }[];
  runs: { at: number; ok: boolean; text: string }[];
}

export const SESSIONS: Session[] = [
  { id: 's-bili', site: 'B站', account: 'dane_bili', url: 'bilibili.com', hue: 195, state: 'ok', lastCheck: NOW - 5 * H, nextDue: NOW + 19 * H, expires: NOW + 178 * D, interval: 24, profile: 'default', source: '社交',
    cookies: [{ name: 'SESSDATA', domain: '.bilibili.com', expires: NOW + 178 * D }, { name: 'bili_jct', domain: '.bilibili.com', expires: NOW + 178 * D }],
    runs: [{ at: NOW - 5 * H, ok: true, text: '已登录，续期成功' }, { at: NOW - 29 * H, ok: true, text: '已登录，续期成功' }] },
  { id: 's-douyin', site: '抖音', account: '未知账号', url: 'douyin.com', hue: 330, state: 'risk', error: '出现滑块验证，6 小时后重试', lastCheck: NOW - 18 * M, nextDue: NOW + 6 * H, interval: 24, profile: 'default', source: '社交',
    cookies: [{ name: 'sessionid', domain: '.douyin.com', expires: NOW + 40 * D }],
    runs: [{ at: NOW - 18 * M, ok: false, text: '出现滑块验证' }, { at: NOW - 25 * H, ok: true, text: '已登录，续期成功' }] },
  { id: 's-xhs', site: '小红书', account: '—', url: 'xiaohongshu.com', hue: 355, state: 'out', error: '未登录', lastCheck: NOW - 2 * H, interval: 24, profile: 'default', source: '社交', cookies: [],
    runs: [{ at: NOW - 2 * H, ok: false, text: '未登录' }] },
  { id: 's-yt', site: 'YouTube', account: 'dane.work@gmail.com', url: 'youtube.com', hue: 0, state: 'ok', lastCheck: NOW - 2 * D, nextDue: NOW + 19 * H + 50 * M, expires: NOW + 20 * H, interval: 48, profile: 'default', source: '社交',
    cookies: [{ name: '__Secure-1PSID', domain: '.youtube.com', expires: NOW + 20 * H }],
    runs: [{ at: NOW - 2 * D, ok: true, text: '已登录，续期成功' }] },
  { id: 's-gmail', site: 'Gmail', account: 'dane.work@gmail.com', url: 'mail.google.com', hue: 210, state: 'ok', lastCheck: NOW - 40 * M, nextDue: NOW + 23 * H, expires: NOW + 390 * D, interval: 24, profile: 'default', source: '邮箱',
    cookies: [{ name: 'SID', domain: '.google.com', expires: NOW + 390 * D }, { name: 'HSID', domain: '.google.com', expires: NOW + 390 * D }],
    runs: [{ at: NOW - 40 * M, ok: true, text: '已登录，续期成功' }] },
  { id: 's-aliyun', site: '阿里云控制台', account: 'dane@corp.example.com', url: 'aliyun.com', hue: 28, state: 'ok', lastCheck: NOW - 9 * H, nextDue: NOW + 15 * H, expires: NOW + 6 * D, interval: 24, profile: 'work', source: '手动',
    cookies: [{ name: 'login_aliyunid_ticket', domain: '.aliyun.com', expires: NOW + 6 * D }],
    runs: [{ at: NOW - 9 * H, ok: true, text: '已登录，续期成功' }] },
  { id: 's-x', site: 'X', account: '@dane_dev', url: 'x.com', hue: 0, state: 'off', lastCheck: NOW - 3 * D, interval: 24, profile: 'default', source: '社交',
    cookies: [{ name: 'auth_token', domain: '.x.com', expires: NOW + 300 * D }], runs: [{ at: NOW - 3 * D, ok: true, text: '已登录（之后已停用）' }] },
];

export interface MailAccount {
  id: string;
  label: string;
  address: string;
  hue: number;
  state: 'ok' | 'error';
  synced: number;
}

export const MAIL_ACCOUNTS: MailAccount[] = [
  { id: 'gmail', label: 'Gmail', address: 'dane.work@gmail.com', hue: 25, state: 'ok', synced: NOW - 2 * M },
  { id: 'qq', label: 'QQ', address: '88231907@qq.com', hue: 200, state: 'ok', synced: NOW - 2 * M },
  { id: 'outlook', label: 'Outlook', address: 'dane@outlook.com', hue: 255, state: 'error', synced: NOW - 3 * H },
];

export interface MailMsg {
  id: string;
  acct: string;
  from: string;
  addr: string;
  subject: string;
  snippet: string;
  at: number;
  unread: boolean;
  archived?: boolean;
  attach?: { name: string; size: string }[];
  body: string;
  code?: string;
  cat?: MailCat;
}

export type MailCat = 'important' | 'code' | 'bill' | 'sub';

export const MAILS: MailMsg[] = [
  { id: 'm1', cat: 'important', acct: 'gmail', from: 'GitHub', addr: 'noreply@github.com', subject: '[GitHub] A new SSH key was added to your account', snippet: 'The following SSH key was added to your account: ed25519 dane@studio…', at: NOW - 12 * M, unread: true,
    body: 'Hey dane-dev!\n\nThe following SSH key was added to your account:\n\n    ed25519  SHA256:3fQ9…k2Ls  dane@studio\n\nIf you believe this key was added in error, you can remove the key and disable access at the following location:\n\n    https://github.com/settings/keys\n\nThanks,\nThe GitHub Team' },
  { id: 'm2', cat: 'code', acct: 'qq', from: 'Steam', addr: 'noreply@steampowered.com', subject: '你的 Steam 令牌验证码', snippet: '登录验证码：K7Q2D，15 分钟内有效。', at: NOW - 26 * M, unread: true, code: 'K7Q2D',
    body: '你好 dane_plays：\n\n有人正在尝试从新设备登录你的 Steam 账户。登录所需的验证码为：\n\n    K7Q2D\n\n如果不是你本人操作，请立即修改密码。' },
  { id: 'm3', acct: 'gmail', from: '小王', addr: 'wang@corp.example.com', subject: '周会纪要 & 下周排期', snippet: '附件是这周的会议纪要，排期表第二页有改动，麻烦看一下…', at: NOW - 2 * H, unread: false,
    attach: [{ name: '周会纪要-12-12.docx', size: '86 KB' }, { name: '排期表.xlsx', size: '42 KB' }],
    body: 'Dane，\n\n附件是这周的会议纪要，排期表第二页有改动：\n\n1. 登录态续期改到下周二上线；\n2. 邮件摘要的提示文案再过一遍；\n3. 保险箱整合页先出稿，周四评审。\n\n有问题随时说。\n\n小王' },
  { id: 'm4', cat: 'bill', acct: 'gmail', from: '阿里云', addr: 'billing@aliyun.com', subject: '【阿里云】您的账户 12 月账单已出', snippet: '本月应付 ¥ 312.40，请在 12 月 20 日前完成支付…', at: NOW - 5 * H, unread: false,
    body: '尊敬的用户：\n\n您的账户 dane@corp.example.com 12 月账单已出，本月应付 ¥ 312.40。\n\n云服务器 ECS   ¥ 248.00\n对象存储 OSS   ¥ 41.20\nCDN 流量       ¥ 23.20\n\n请在 12 月 20 日前完成支付，以免影响服务。' },
  { id: 'm5', cat: 'bill', acct: 'qq', from: '招商银行信用卡', addr: 'ccsvc@message.cmbchina.com', subject: '12 月电子账单', snippet: '本期应还 ¥ 4,128.66，最后还款日 2026-12-28。', at: NOW - 9 * H, unread: false,
    body: '尊敬的 张先生：\n\n您 12 月的信用卡账单如下：\n\n本期应还   ¥ 4,128.66\n最低还款   ¥ 412.87\n最后还款日 2026-12-28\n\n可在掌上生活 App 查看明细。' },
  { id: 'm6', cat: 'bill', acct: 'gmail', from: 'Cloudflare', addr: 'billing@cloudflare.com', subject: 'Your Cloudflare invoice is available', snippet: 'Invoice #CF-20261201 for $5.00 is now available in your dashboard.', at: NOW - D, unread: false,
    body: 'Hi,\n\nInvoice #CF-20261201 for $5.00 is now available in your dashboard.\n\nThanks for using Cloudflare.' },
  { id: 'm7', cat: 'important', acct: 'outlook', from: 'Microsoft 账户团队', addr: 'account-security-noreply@accountprotection.microsoft.com', subject: 'Microsoft 账户异常登录活动', snippet: '我们检测到你的 Microsoft 账户 da***@outlook.com 有异常登录…', at: NOW - 2 * D, unread: false,
    body: '我们检测到你的 Microsoft 账户 da***@outlook.com 有异常登录活动。\n\n国家/地区：新加坡\nIP 地址：203.0.113.8\n日期：2026/12/11 03:12 (GMT)\n\n如果这是你本人，可以放心忽略本邮件。' },
  { id: 'm10', cat: 'sub', acct: 'outlook', from: '少数派', addr: 'newsletter@sspai.com', subject: '本周派早报精选：年度效率工具盘点', snippet: '年末了，我们整理了今年编辑部最常用的 20 款效率工具…', at: NOW - 3 * D, unread: true,
    body: '年末了，我们整理了今年编辑部最常用的 20 款效率工具，从笔记、日程到自动化，一次看完。' },
  { id: 'm8', cat: 'sub', acct: 'gmail', from: 'Notion', addr: 'team@makenotion.com', subject: 'What’s new in Notion — December', snippet: 'Meeting notes, faster databases and more.', at: NOW - 4 * D, unread: false, archived: true,
    body: 'Meeting notes, faster databases and more. See what shipped this month.' },
  { id: 'm9', acct: 'qq', from: '顺丰速运', addr: 'notice@sf-express.com', subject: '您的快件已签收', snippet: '运单 SF1300 2231 8812 已由本人签收。', at: NOW - 5 * D, unread: false, archived: true,
    body: '运单 SF1300 2231 8812 已由本人签收，感谢使用顺丰。' },
];

export interface Digest {
  id: string;
  title: string;
  at: number;
  count: number;
  groups: { name: string; items: { text: string; msgId?: string }[] }[];
}

export const DIGESTS: Digest[] = [
  { id: 'd1', title: '今天 · 下午整理', at: NOW - 30 * M, count: 6, groups: [
    { name: '需要处理', items: [{ text: '阿里云 12 月账单 ¥312.40，12/20 前支付', msgId: 'm4' }, { text: '招行信用卡本期应还 ¥4,128.66，12/28 到期', msgId: 'm5' }] },
    { name: '安全提醒', items: [{ text: 'GitHub 新增 SSH key（dane@studio），确认是本人', msgId: 'm1' }, { text: 'Microsoft 账户新加坡异常登录', msgId: 'm7' }] },
    { name: '工作', items: [{ text: '小王发来周会纪要与排期表，排期第二页有改动', msgId: 'm3' }] },
  ] },
  { id: 'd2', title: '昨天 · 晚间整理', at: NOW - 22 * H, count: 3, groups: [
    { name: '账单', items: [{ text: 'Cloudflare 12 月发票 $5.00', msgId: 'm6' }] },
    { name: '其他', items: [{ text: '顺丰快件已签收' }, { text: 'Notion 12 月更新通讯' }] },
  ] },
];

export function ago(t: number, now = Date.now()): string {
  const d = now - t;
  if (d < M) return '刚刚';
  if (d < H) return `${Math.round(d / M)} 分钟前`;
  if (d < D) return `${Math.round(d / H)} 小时前`;
  return `${Math.round(d / D)} 天前`;
}

export function until(t: number, now = Date.now()): string {
  const d = t - now;
  if (d <= 0) return '已到期';
  if (d < H) return `${Math.round(d / M)} 分钟后`;
  if (d < D) return `${Math.round(d / H)} 小时后`;
  return `${Math.round(d / D)} 天后`;
}

export function clock(t: number, now = Date.now()): string {
  const dt = new Date(t);
  const today = new Date(now);
  if (dt.toDateString() === today.toDateString()) return dt.toTimeString().slice(0, 5);
  if (now - t < 2 * D) return '昨天';
  return `${dt.getMonth() + 1}/${dt.getDate()}`;
}
