import { MailTab } from '../ui/mail/MailTab';
import type { MailClient, View as MailView } from '../ui/mail/mailClient';
// 邮件面板与通知浮窗的真实组件验收页（?dev=mail）
// 假数据客户端：?scene=ready|empty|error|outlook|notice 切换场景，?theme=dark|light 切换主题。
//   ready   三个密码邮箱 + 一个微软登录邮箱，带 AI 整理结果
//   empty   未添加邮箱（直接进入添加表单，Gmail 指引）
//   error   一个邮箱连不上、微软登录失效
//   outlook 未添加邮箱，默认选中 Outlook（设备码登录流程）
//   notice  不开面板，只看顶部通知浮窗；?notice=pill 不弹新通知横幅
import { useLayoutEffect, useMemo, useState } from 'react';
import {
  DEFAULT_MAIL_SETTINGS,
  type KeepLoginItem,
  type MailAccount,
  type MailAiInfo,
  type MailAliasInput,
  type MailAliasPatch,
  type MailArchivedItem,
  type MailRoutingAlias,
  type MailRoutingDomain,
  type MailRoutingOverview,
  type MailBatchFilter,
  type MailCategoryFilter,
  type MailDigestDetail,
  type MailDigestSummary,
  type MailListResponse,
  type MailMessage,
  type MailNotice as Notice,
  type MailPreset,
  type MailSettings,
  type MailSummary,
  type ServerMsg,
} from '@cosyee/shared';
import type { TwoFaEntry } from '../core/twofa/types';
import { VaultHub } from '../ui/vault/hub/VaultHub';
import { useVaultPreview } from './vault-hub-live';
import { MailNotice, type MailNoticeClient } from '../ui/mail/MailNotice';

type Scene = 'ready' | 'empty' | 'error' | 'outlook' | 'notice';
const SCENES: { id: Scene; name: string }[] = [
  { id: 'ready', name: '五个邮箱' },
  { id: 'empty', name: '未添加' },
  { id: 'error', name: '有账号连不上' },
  { id: 'outlook', name: 'Outlook 登录' },
  { id: 'notice', name: '通知浮窗' },
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PRESETS: MailPreset[] = [
  {
    id: 'gmail', name: 'Gmail', host: 'imap.gmail.com', port: 993, secure: true, domains: ['gmail.com', 'googlemail.com'], authType: 'password',
    webLoginUrl: 'https://mail.google.com/',
    guide: [
      { text: '开启两步验证', url: 'https://myaccount.google.com/signinoptions/two-step-verification' },
      { text: '生成应用密码', url: 'https://myaccount.google.com/apppasswords' },
      { text: '把 16 位应用密码填进来（不要带空格）' },
      { text: 'IMAP 在 Gmail 中默认开启，如果被关了，去「设置 → 转发和 POP/IMAP」打开' },
    ],
  },
  {
    id: 'qq', name: 'QQ 邮箱', host: 'imap.qq.com', port: 993, secure: true, domains: ['qq.com', 'foxmail.com'], authType: 'password',
    webLoginUrl: 'https://mail.qq.com/',
    guide: [
      { text: '登录 QQ 邮箱网页版', url: 'https://mail.qq.com/' },
      { text: '设置 → 账号与安全（或「账户」）→ 开启 IMAP/SMTP 服务' },
      { text: '按提示发短信，获取授权码' },
      { text: '把授权码填进来' },
    ],
  },
  {
    id: '163', name: '163 邮箱', host: 'imap.163.com', port: 993, secure: true, domains: ['163.com'], authType: 'password',
    webLoginUrl: 'https://mail.163.com/',
    guide: [
      { text: '登录网易 163 邮箱网页版', url: 'https://mail.163.com/' },
      { text: '设置 → POP3/SMTP/IMAP → 开启 IMAP/SMTP 服务' },
      { text: '获取并填写授权码' },
    ],
  },
  {
    id: 'outlook', name: 'Outlook / Hotmail', host: 'outlook.office365.com', port: 993, secure: true, domains: ['outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'outlook.cn'], authType: 'oauth-ms',
    webLoginUrl: 'https://outlook.live.com/mail/',
    helpUrl: 'https://outlook.live.com/mail/0/options/mail/forwarding',
    guide: [
      { text: '在网页版打开「转发和 IMAP」，开启「允许设备和应用使用 IMAP」', url: 'https://outlook.live.com/mail/0/options/mail/forwarding' },
      { text: '点下方「用微软账号登录」，再按提示打开验证页并输入代码' },
    ],
  },
  {
    id: 'custom', name: '自定义 IMAP', host: '', port: 993, secure: true, domains: [], authType: 'password',
    guide: [{ text: '在邮箱服务商的设置里开启 IMAP' }, { text: '填写 IMAP 服务器、端口（一般为 993 SSL）以及应用密码或授权码' }],
  },
];

const ACCOUNTS: MailAccount[] = [
  {
    id: 'a1', label: '个人', email: 'lin.personal@gmail.com', host: 'imap.gmail.com', port: 993, secure: true, user: 'lin.personal@gmail.com',
    color: '#4f8cff', mailbox: 'INBOX', createdAt: 0,
    hasWebPassword: true, hasRecoveryCodes: true, webLoginUrl: 'https://mail.google.com/',
    otpItemId: 'otp-gmail-1', auxEmails: ['lin.alias@gmail.com'], recoveryEmail: 'backup@example.org', keepLogin: true,
  },
  {
    id: 'a2', label: '工作', email: 'lin.work.longaddress@gmail.com', host: 'imap.gmail.com', port: 993, secure: true, user: 'lin.work.longaddress@gmail.com',
    color: '#e0803a', mailbox: 'INBOX', createdAt: 0,
    hasWebPassword: true, hasRecoveryCodes: false, webLoginUrl: 'https://mail.google.com/', keepLogin: true,
  },
  {
    id: 'a3', label: '', email: '10086@qq.com', host: 'imap.qq.com', port: 993, secure: true, user: '10086@qq.com',
    color: '#3bb37a', mailbox: 'INBOX', createdAt: 0,
    hasWebPassword: true, hasRecoveryCodes: false, webLoginUrl: 'https://mail.qq.com/', keepLogin: true,
  },
  {
    id: 'a4', label: 'Outlook', email: 'lin.demo@outlook.com', host: 'outlook.office365.com', port: 993, secure: true, user: 'lin.demo@outlook.com',
    color: '#a070e0', mailbox: 'INBOX', createdAt: 0, authType: 'oauth-ms',
    hasWebPassword: false, hasRecoveryCodes: true, webLoginUrl: 'https://outlook.live.com/mail/',
    otpItemId: 'otp-ms-1', keepLogin: true,
  },
  {
    id: 'a5', label: '企业邮', email: 'dev@corp.example.dev', host: 'imap.corp.example.dev', port: 993, secure: true, user: 'dev@corp.example.dev',
    color: '#e05a7a', mailbox: 'INBOX', createdAt: 0,
    hasWebPassword: true, hasRecoveryCodes: true, webLoginUrl: 'https://webmail.corp.example.dev/', keepLogin: true,
  },
];

const MOCK_2FA: TwoFaEntry[] = [
  { id: 'otp-gmail-1', issuer: 'Google', account: 'lin.personal@gmail.com', secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30, groupId: null, pinned: false, tags: [], sort: 1, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', version: 1 },
  { id: 'otp-ms-1', issuer: 'Microsoft', account: 'lin.demo@outlook.com', secret: 'JBSWY3DPEHPK3PXQ', algorithm: 'SHA1', digits: 6, period: 30, groupId: null, pinned: false, tags: [], sort: 2, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', version: 1 },
  { id: 'otp-gh-1', issuer: 'GitHub', account: 'lin-dev', secret: 'JBSWY3DPEHPK3PXR', algorithm: 'SHA1', digits: 6, period: 30, groupId: null, pinned: false, tags: [], sort: 3, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', version: 1 },
];

function makeKeepLoginItems(): KeepLoginItem[] {
  return ACCOUNTS.filter(a => a.webLoginUrl).map((a, i) => ({
    id: a.id, rowId: 'primary', vaultItemId: a.id, name: a.email, account: a.email,
    url: a.webLoginUrl!, siteId: new URL(a.webLoginUrl!).host, revision: '1',
    logicalId: a.id, profile: a.profile || 'mail' + i, paused: false, conflict: false,
    ruleSource: 'generic', ruleVersion: '1', status: i ? 'out' : 'in', reason: i ? '请登录' : '账号一致',
  }));
}

type Seed = [name: string, address: string, subject: string, ai: MailAiInfo | null];
const ai = (category: MailAiInfo['category'], summary: string, extra: Partial<MailAiInfo> = {}): MailAiInfo => ({
  category, summary, importance: 1, codes: [], facts: [], ...extra,
});
const SENDERS: Seed[] = [
  ['GitHub', 'noreply@github.com', '[GitHub] Please verify your device', ai('code', '新设备登录 GitHub 需要输入验证码', { importance: 3, codes: [{ value: '482913', label: 'GitHub 设备验证码' }] })],
  ['Stripe', 'receipts@stripe.com', 'Your receipt from Example Inc. #2291-0042', ai('bill', 'Example Inc. 本月订阅扣款 ¥168.00 已成功', { importance: 2, facts: [{ label: '金额', value: '¥168.00' }, { label: '扣款日', value: '2026-12-10' }, { label: '订单号', value: '2291-0042' }] })],
  ['张三', 'zhangsan@example.com', '周五的评审会议改到下午三点，附件是更新后的议程和上周遗留问题清单，请提前过一遍', ai('important', '评审会改到周五 15:00，需提前看议程和遗留问题清单', { importance: 3, facts: [{ label: '时间', value: '周五 15:00' }] })],
  ['Medium Daily Digest', 'noreply@medium.com', 'The quiet rise of local-first software', ai('subscription', 'Medium 每日精选：本地优先软件的兴起')],
  ['Google', 'no-reply@accounts.google.com', '安全提醒：有新的应用密码已创建', ai('notification', '账号新建了应用密码，若非本人操作需立即检查', { importance: 2 })],
  ['某电商', 'promo@shop.example.com', '双十二狂欢 全场 5 折起，限时 48 小时！', ai('promo', '电商促销广告')],
  ['', 'alerts@monitoring.example.net', '[告警] api-gateway 5xx 比例超过阈值', ai('important', 'api-gateway 5xx 比例超过 2% 阈值，持续 10 分钟', { importance: 3 })],
  ['微软账户团队', 'account-security-noreply@accountprotection.microsoft.com', 'Microsoft 帐户安全代码', ai('code', '微软账户登录安全代码', { importance: 3, codes: [{ value: '7316', label: 'Microsoft 安全代码' }] })],
  ['李四', 'lisi@example.org', 'Re: 关于下季度预算', null],
  ['中奖通知', 'winner@lottery.example.biz', '恭喜您获得 iPhone 一台，请点击领取', ai('spam', '疑似中奖诈骗')],
  // 模型整理失败：只有本地规则识别到的验证码 + 失败原因
  ['腾讯云', 'noreply@cloud.tencent.com', '腾讯云邮箱验证码', null],
];
const FAILED_SUBJECT = '腾讯云邮箱验证码';
const FAILED_ERR = 'CodeBuddy 账号「Sky」未登录：请在左下角账号菜单重新登录';

function makeItems(): MailSummary[] {
  const now = Date.now();
  const out: MailSummary[] = [];
  for (let i = 0; i < 130; i++) {
    const [name, address, subject, info] = SENDERS[i % SENDERS.length];
    const acct = ACCOUNTS[i % ACCOUNTS.length];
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
      snippet: '你好，附件是更新后的议程，请在周五前过一遍上周遗留的问题。',
      // 最新的几封还没整理完
      ai: i === 3 || !info ? undefined : info,
      ...(subject === FAILED_SUBJECT && i < SENDERS.length ? { aiError: FAILED_ERR, localCodes: [{ value: '735204' }] } : {}),
    });
  }
  return out;
}

const inCategory = (m: MailSummary, c: MailCategoryFilter | undefined) => {
  const cat = m.ai?.category;
  const filtered = cat === 'promo' || cat === 'spam';
  if (!c || c === 'all') return !filtered;
  if (c === 'filtered') return filtered;
  return cat === c;
};

// 固定宽度营销邮件：验证整体等比缩放与远程图片
const HTML = `
<table role="presentation" width="640" cellpadding="0" cellspacing="0" style="width:640px;margin:0 auto;font-family:Arial,sans-serif;background:#ffffff">
  <tr><td style="padding:24px 32px;background:#24292f"><img src="https://github.githubassets.com/images/email/global/octocat-logo.png" width="32" height="32" alt="GitHub"></td></tr>
  <tr><td style="padding:24px 32px;color:#24292f">
    <h2 style="margin:0 0 12px">邮件聚合模块</h2>
    <p style="line-height:1.6">你好，这是一封固定 640px 宽的 HTML 邮件，阅读区更窄时整体等比缩放，不改邮件自身排版。</p>
    <table style="width:100%;border-collapse:collapse"><tr><td style="border:1px solid #ddd;padding:8px">项目</td><td style="border:1px solid #ddd;padding:8px">cosyee</td></tr></table>
    <p><a href="https://github.com" style="display:inline-block;padding:10px 16px;background:#2da44e;color:#fff;border-radius:6px;text-decoration:none">在 GitHub 上查看</a></p>
  </td></tr>
  <script>document.body.innerHTML='脚本被执行了'</script>
</table>`;

function makeInitialArchived(): MailArchivedItem[] {
  const now = Date.now();
  return [
    { id: 'a1:1:801', accountId: 'a1', uidValidity: '1', uid: 801, archivedAt: now - 2 * 3600_000, subject: '双十一预售提前开启，全场满减叠加券', from: { name: '某电商', address: 'promo@shop.example.com' }, date: now - 40 * 86_400_000 },
    { id: 'a2:1:802', accountId: 'a2', uidValidity: '1', uid: 802, archivedAt: now - 5 * 3600_000, subject: 'Weekly Tech Digest #184: Rust & WebAssembly', from: { name: 'Medium Daily Digest', address: 'noreply@medium.com' }, date: now - 35 * 86_400_000 },
    { id: 'a3:1:803', accountId: 'a3', uidValidity: '1', uid: 803, archivedAt: now - 12 * 3600_000, subject: '月度账单通知（2026 年 10 月）', from: { name: '云服务账单', address: 'billing@cloud.example.cn' }, date: now - 45 * 86_400_000 },
    { id: 'a4:1:804', accountId: 'a4', uidValidity: '1', uid: 804, archivedAt: now - 24 * 3600_000, subject: '您的登录安全代码已失效', from: { name: '微软账户团队', address: 'account-security-noreply@accountprotection.microsoft.com' }, date: now - 12 * 86_400_000 },
    { id: 'a1:1:805', accountId: 'a1', uidValidity: '1', uid: 805, archivedAt: now - 30 * 3600_000, subject: 'Newsletter: Design Systems in 2026', from: { name: 'Design Weekly', address: 'news@design.example.io' }, date: now - 20 * 86_400_000 },
  ];
}

function makeDigests(items: MailSummary[]): MailDigestDetail[] {
  const now = Date.now();
  const m0 = items[0];
  const m1 = items[1];
  const m2 = items[2];
  const m3 = items[4];
  const m4 = items[6];
  return [
    {
      id: 'dg-daily-1',
      kind: 'daily',
      periodKey: 'daily:2026-12-11',
      periodStart: now - 24 * 3600_000,
      periodEnd: now,
      createdAt: now - 35 * 60_000,
      status: 'ready',
      title: '12 月 11 日 邮件整理',
      overview: '今日共收到 18 封邮件，重点包括周五评审会改期、api-gateway 5xx 告警与 Stripe 本月订阅扣款；另已自动过滤 4 封促销推广。',
      model: 'claude-haiku-4-5',
      error: null,
      messageCount: 18,
      content: {
        overview: '今日共收到 18 封邮件，重点包括周五评审会改期、api-gateway 5xx 告警与 Stripe 本月订阅扣款；另已自动过滤 4 封促销推广。',
        highlights: [
          {
            text: 'api-gateway 5xx 比例超过 2% 阈值持续 10 分钟，需要尽快排查网关日志。',
            messageIds: [m4.id],
          },
          {
            text: '张三把周五评审会议改到了下午 15:00，附件含更新后议程和遗留问题清单。',
            messageIds: [m2.id],
          },
          {
            text: 'Example Inc. 本月订阅扣款 ¥168.00 已成功，账号另有新应用密码创建提醒。',
            messageIds: [m1.id, m3.id],
          },
        ],
        groups: [
          {
            title: '工作与告警',
            items: [
              { messageId: m4.id, line: 'api-gateway 5xx 比例超过 2% 阈值，持续 10 分钟' },
              { messageId: m2.id, line: '评审会改到周五 15:00，需提前看议程和遗留问题清单' },
            ],
          },
          {
            title: '安全与账单',
            items: [
              { messageId: m0.id, line: '新设备登录 GitHub 需要输入验证码 482913' },
              { messageId: m1.id, line: 'Example Inc. 本月订阅扣款 ¥168.00 已成功（订单 #2291-0042）' },
              { messageId: m3.id, line: 'Google 账号新建了应用密码，非本人操作需立即检查' },
            ],
          },
          {
            title: '订阅与归档示例',
            items: [
              { messageId: 'a1:1:801', line: '双十一预售提前开启，全场满减叠加券（该邮件已在本地归档）' },
            ],
          },
        ],
        stats: { total: 18, included: 14, filtered: 4 },
      },
      entries: [
        { ord: 0, messageId: m0.id, accountId: m0.accountId, subject: m0.subject, from: m0.from, date: m0.date, category: 'code', importance: 3, summary: m0.ai?.summary ?? '', archived: false },
        { ord: 1, messageId: m1.id, accountId: m1.accountId, subject: m1.subject, from: m1.from, date: m1.date, category: 'bill', importance: 2, summary: m1.ai?.summary ?? '', archived: false },
        { ord: 2, messageId: m2.id, accountId: m2.accountId, subject: m2.subject, from: m2.from, date: m2.date, category: 'important', importance: 3, summary: m2.ai?.summary ?? '', archived: false },
        { ord: 3, messageId: m3.id, accountId: m3.accountId, subject: m3.subject, from: m3.from, date: m3.date, category: 'notification', importance: 2, summary: m3.ai?.summary ?? '', archived: false },
        { ord: 4, messageId: m4.id, accountId: m4.accountId, subject: m4.subject, from: m4.from, date: m4.date, category: 'important', importance: 3, summary: m4.ai?.summary ?? '', archived: false },
        { ord: 5, messageId: 'a1:1:801', accountId: 'a1', subject: '双十一预售提前开启，全场满减叠加券', from: { name: '某电商', address: 'promo@shop.example.com' }, date: now - 40 * 86_400_000, category: 'promo', importance: 0, summary: '电商促销广告', archived: true },
      ],
    },
    {
      id: 'dg-weekly-1',
      kind: 'weekly',
      periodKey: 'weekly:2026-W49',
      periodStart: now - 7 * 86_400_000,
      periodEnd: now - 86_400_000,
      createdAt: now - 3 * 86_400_000,
      status: 'ready',
      title: '2026 年第 49 周 邮件整理',
      overview: '本周共处理 92 封邮件，包含 2 笔云服务与订阅账单、3 条安全提醒以及若干技术周刊订阅。',
      model: 'claude-haiku-4-5',
      error: null,
      messageCount: 92,
      content: {
        overview: '本周共处理 92 封邮件，包含 2 笔云服务与订阅账单、3 条安全提醒以及若干技术周刊订阅。',
        highlights: [
          {
            text: '本周共有 2 笔自动续费扣款成功，金额均在正常范围内。',
            messageIds: [m1.id],
          },
        ],
        groups: [
          {
            title: '账单汇总',
            items: [
              { messageId: m1.id, line: 'Example Inc. 本月订阅扣款 ¥168.00' },
            ],
          },
        ],
        stats: { total: 92, included: 68, filtered: 24 },
      },
      entries: [
        { ord: 0, messageId: m1.id, accountId: m1.accountId, subject: m1.subject, from: m1.from, date: m1.date, category: 'bill', importance: 2, summary: m1.ai?.summary ?? '', archived: false },
      ],
    },
  ];
}

export function makeClient(scene: Scene): MailClient {
  const listeners = new Set<(m: ServerMsg) => void>();
  let accounts: MailAccount[] = scene === 'empty' || scene === 'outlook' ? [] : ACCOUNTS.map((a) => (scene === 'error' && a.id === 'a4' ? { ...a, needsReauth: true } : { ...a }));
  // Outlook 场景：把 Outlook 排第一、去掉 Gmail，让添加表单默认选中它
  const presets = scene === 'outlook' ? [PRESETS[3], ...PRESETS.filter((p) => p.id !== 'gmail' && p.id !== 'outlook')] : PRESETS;
  let items = makeItems();
  let archived: MailArchivedItem[] = makeInitialArchived();
  let digests: MailDigestDetail[] = makeDigests(items);
  let settings: MailSettings = {
    ...DEFAULT_MAIL_SETTINGS,
    digest: { ...DEFAULT_MAIL_SETTINGS.digest, frequency: 'daily', hour: 8, minute: 0 },
  };
  let window = 50;
  const jobs = new Map<string, number>();
  let routing: MailRoutingOverview = scene === 'empty'
    ? { configured: false, tokenValid: false, domains: [] }
    : {
        configured: true,
        tokenValid: true,
        domains: [
          {
            zoneId: 'zone-demo-1', accountId: 'acc-demo', name: 'example.me',
            enabled: true, status: 'ready', errors: [], defaultTo: 'lin.personal@gmail.com',
            destinations: [
              { email: 'lin.personal@gmail.com', verified: true },
              { email: 'lin.demo@outlook.com', verified: true },
              { email: 'pending@example.me', verified: false },
            ],
            aliases: [
              { id: 'rule-1', prefix: 'alice.chen', address: 'alice.chen@example.me', to: ['lin.personal@gmail.com'], enabled: true, tag: '购物' },
              { id: 'rule-2', prefix: 'bob', address: 'bob@example.me', to: ['other@example.org'], enabled: false, tag: '' },
            ],
          },
          {
            zoneId: 'zone-demo-2', accountId: 'acc-demo', name: 'shop.example.dev',
            enabled: false, status: 'misconfigured', errors: ['SPF record is missing or invalid'], defaultTo: '',
            destinations: [{ email: 'lin.demo@outlook.com', verified: true }],
            aliases: [],
          },
        ],
      };
  const routingDomain = (zoneId: string): MailRoutingDomain => {
    const d = routing.domains.find((x) => x.zoneId === zoneId);
    if (!d) throw new Error('未找到域名');
    return d;
  };
  const routingAlias = (zoneId: string, ruleId: string): MailRoutingAlias => {
    const a = routingDomain(zoneId).aliases.find((x) => x.id === ruleId);
    if (!a) throw new Error('未找到别名');
    return a;
  };

  const matchFilter = (m: MailSummary, f: MailBatchFilter): boolean => {
    if (f.accountId && m.accountId !== f.accountId) return false;
    if (f.category && !inCategory(m, f.category)) return false;
    if (f.fromAddr && (m.from?.address ?? '').toLowerCase() !== f.fromAddr.toLowerCase()) return false;
    if (f.before !== undefined && m.date >= f.before) return false;
    if (f.q) {
      const ql = f.q.toLowerCase();
      if (![m.subject, m.from?.name, m.from?.address, m.snippet, m.ai?.summary].some((t) => t?.toLowerCase().includes(ql))) return false;
    }
    return true;
  };

  return {
    accounts: async () => { await sleep(150); return accounts.slice(); },
    presets: async () => presets,
    add: async (i) => {
      await sleep(900);
      if (i.password === 'bad') throw new Error('AUTHENTICATIONFAILED: [AUTHENTICATIONFAILED] Invalid credentials (Failure)');
      const a: MailAccount = {
        id: `n${accounts.length}`, label: i.label ?? '', email: i.email, host: i.host, port: i.port, secure: i.secure,
        user: i.email, color: '#a070e0', mailbox: 'INBOX', createdAt: Date.now(), authType: i.authType,
        hasWebPassword: Boolean(i.webPassword), hasRecoveryCodes: Boolean(i.recoveryCodes),
        webLoginUrl: i.webLoginUrl || undefined, otpItemId: i.otpItemId || undefined,
        auxEmails: i.auxEmails, recoveryEmail: i.recoveryEmail || undefined, keepLogin: i.keepLogin,
      };
      accounts.push(a);
      return a;
    },
    update: async (id, i) => {
      await sleep(600);
      accounts = accounts.map((a) => {
        if (a.id !== id) return a;
        const hasWebPassword = i.webPassword === null ? false : i.webPassword ? true : a.hasWebPassword;
        const hasRecoveryCodes = i.recoveryCodes === null ? false : i.recoveryCodes ? true : a.hasRecoveryCodes;
        const otpItemId = i.otpItemId === null ? undefined : i.otpItemId !== undefined ? i.otpItemId : a.otpItemId;
        return { ...a, ...i, password: undefined, webPassword: undefined, recoveryCodes: undefined, hasWebPassword, hasRecoveryCodes, otpItemId } as MailAccount;
      });
      return accounts.find((a) => a.id === id)!;
    },
    remove: async (id) => { await sleep(300); accounts = accounts.filter((a) => a.id !== id); return { ok: true }; },
    test: async (i) => {
      await sleep(800);
      return i.password === 'bad' ? { ok: false, message: 'AUTHENTICATIONFAILED: Invalid credentials (Failure)' } : { ok: true };
    },
    list: async (o): Promise<MailListResponse> => {
      await sleep(60);
      if (o.more) window = Math.min(500, window + 50);
      const live = new Set(accounts.map((a) => a.id));
      let pool = items.filter((m) => live.has(m.accountId));
      const errors = scene === 'error' ? [{ accountId: 'a2', message: 'Connection timed out after 15000ms (connect ETIMEDOUT 142.250.157.108:993)' }] : [];
      if (scene === 'error') pool = pool.filter((m) => m.accountId !== 'a2');
      if (o.account) pool = pool.filter((m) => m.accountId === o.account);
      if (o.q) {
        const ql = o.q.toLowerCase();
        pool = pool.filter((m) => [m.subject, m.from?.name, m.from?.address, m.snippet, m.ai?.summary].some((t) => t?.toLowerCase().includes(ql)));
        await sleep(600);
      }
      const counts: Partial<Record<MailCategoryFilter, number>> = {};
      for (const c of ['all', 'important', 'code', 'bill', 'subscription', 'filtered'] as const) counts[c] = pool.filter((m) => inCategory(m, c) && (c === 'all' || c === 'filtered' || !m.seen)).length;
      pool = pool.filter((m) => inCategory(m, o.category));
      const capped = pool.slice(0, Math.min(pool.length, window * (o.account ? 1 : 3)));
      const unread: Record<string, number> = {};
      for (const a of accounts) unread[a.id] = items.filter((m) => m.accountId === a.id && !m.seen && inCategory(m, 'all')).length;
      const syncedAt: Record<string, number> = {};
      for (const a of accounts) syncedAt[a.id] = Date.now() - 2 * 60_000;
      const off = o.offset ?? 0;
      return {
        items: capped.slice(off, off + (o.limit ?? 50)),
        total: capped.length,
        hasMore: capped.length < pool.length,
        unread,
        errors,
        counts,
        syncedAt,
        archivedCount: archived.length,
      };
    },
    message: async (id) => {
      await sleep(120);
      const s = items.find((m) => m.id === id);
      if (!s) throw new Error('已归档');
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
        attachments: s.hasAttachments ? [{ index: 0, filename: '议程-2026Q4-更新版.pdf', size: 248_331, contentType: 'application/pdf' }, { index: 1, filename: 'photo.jpg', size: 1_830_221, contentType: 'image/jpeg' }] : [],
        ai: s.ai,
        aiError: s.aiError,
        localCodes: s.localCodes,
      };
      return m;
    },
    setSeen: async (id, seen) => {
      await sleep(250);
      const s = items.find((m) => m.id === id);
      if (s) s.seen = seen;
      return { ok: true };
    },
    sync: async (account) => {
      const targets = accounts.filter(a => !account || a.id === account);
      await sleep(900);
      const results = targets.map(({ id, needsReauth }) => ({
        accountId: id,
        added: 0,
        error: needsReauth ? '请重新授权' : scene === 'error' && id === 'a2' ? '连接超时' : undefined,
      }));
      return { ok: true, results };
    },
    settings: async () => settings,
    saveSettings: async (p) => {
      await sleep(200);
      settings = {
        ...settings,
        ...p,
        ai: p.ai ? { ...settings.ai, ...p.ai } : settings.ai,
        digest: p.digest ? { ...settings.digest, ...p.digest } : settings.digest,
      };
      return settings;
    },
    batch: async (req) => {
      await sleep(180);
      if (req.action === 'unarchive') {
        const idSet = new Set(req.ids ?? []);
        const hit = archived.filter((a) => idSet.has(a.id));
        if (!req.dryRun) {
          archived = archived.filter((a) => !idSet.has(a.id));
        }
        return { matched: hit.length, done: req.dryRun ? 0 : hit.length, errors: [] };
      }
      const targets = req.ids
        ? items.filter((m) => req.ids!.includes(m.id))
        : req.filter
          ? items.filter((m) => matchFilter(m, req.filter!))
          : [];
      if (req.dryRun) return { matched: targets.length, done: 0, errors: [] };
      const idSet = new Set(targets.map((t) => t.id));
      if (req.action === 'archive') {
        const now = Date.now();
        const added: MailArchivedItem[] = targets.map((t) => {
          const [, uv = '1', u = '0'] = t.id.split(':');
          return {
            id: t.id,
            accountId: t.accountId,
            uidValidity: uv,
            uid: Number(u),
            archivedAt: now,
            subject: t.subject,
            from: t.from,
            date: t.date,
          };
        });
        archived = [...added, ...archived];
        items = items.filter((m) => !idSet.has(m.id));
        digests = digests.map((d) => ({
          ...d,
          entries: d.entries.map((e) => (idSet.has(e.messageId) ? { ...e, archived: true } : e)),
        }));
      } else if (req.action === 'seen' || req.action === 'unseen') {
        const seen = req.action === 'seen';
        items = items.map((m) => (idSet.has(m.id) ? { ...m, seen } : m));
      }
      return { matched: targets.length, done: targets.length, errors: [] };
    },
    archivedList: async (o = {}) => {
      await sleep(80);
      const pool = o.account ? archived.filter((a) => a.accountId === o.account) : archived;
      const off = o.offset ?? 0;
      const lim = o.limit ?? 50;
      return { items: pool.slice(off, off + lim), total: pool.length };
    },
    digests: async () => {
      await sleep(80);
      return digests.map(({ content: _c, entries: _e, ...sum }): MailDigestSummary => sum);
    },
    digest: async (id) => {
      await sleep(80);
      const d = digests.find((x) => x.id === id);
      if (!d) throw new Error('整理不存在');
      return { ...d, entries: d.entries.map((e) => ({ ...e })) };
    },
    digestRun: async (kind = 'daily') => {
      await sleep(500);
      const base = digests[0];
      const next: MailDigestDetail = {
        ...base,
        id: `dg-run-${Date.now()}`,
        kind,
        createdAt: Date.now(),
        title: kind === 'weekly' ? '本周即时整理' : '今日即时整理',
      };
      digests = [next, ...digests];
      return next;
    },
    oauthStart: async () => {
      await sleep(500);
      const jobId = `job${jobs.size + 1}`;
      jobs.set(jobId, Date.now());
      return { jobId, verificationUri: 'https://www.microsoft.com/link', userCode: 'ABCD-1234', expiresIn: 900 };
    },
    // 假流程：一直等待，方便截图；?oauth=done 时 6 秒后成功
    oauthJob: async (jobId) => {
      await sleep(100);
      const t = jobs.get(jobId) ?? 0;
      if (new URLSearchParams(location.search).get('oauth') === 'done' && Date.now() - t > 6000) return { status: 'done' };
      return { status: 'pending' };
    },
    attachment: async (_, index) => index === 1
      ? new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#8899bb"/><circle cx="160" cy="90" r="48" fill="white"/></svg>'], { type: 'image/svg+xml' })
      : new Blob(['%PDF-1.4\n%%EOF'], { type: 'application/pdf' }),
    retriage: async (id) => {
      await sleep(200);
      const s = items.find((m) => m.id === id);
      if (s) s.aiError = undefined;
      // 模拟模型稍后整理完成并推送 mail.synced
      globalThis.setTimeout(() => {
        if (s) s.ai = ai('code', '腾讯云登录邮箱验证码，5 分钟内有效', { importance: 3, codes: [{ value: '735204', label: '腾讯云验证码' }] });
        for (const l of listeners) l({ t: 'mail.synced', accountId: s?.accountId ?? '', added: 0 } as ServerMsg);
      }, 1800);
      return { ok: true as const };
    },
    subscribe: (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
    reveal: async (id, field) => {
      await sleep(80);
      if (field === 'recoveryCodes') return { value: 'ABCD-1234-EFGH\n5678-IJKL-9012\nMNOP-3456-QRST' };
      return { value: `mock-web-pass-${id}!` };
    },
    fill: async (id, field) => {
      await sleep(120);
      if (id === 'a2') {
        const err = new Error('先打开内置浏览器并点中输入框') as Error & { status?: number };
        err.status = 409;
        throw err;
      }
      const acct = accounts.find((a) => a.id === id);
      const host = acct?.webLoginUrl ? new URL(acct.webLoginUrl).host : 'mail.example.com';
      return { ok: true, host: `${host} (${field})` };
    },
    twoFaCode: async (id) => {
      const period = 30;
      const nowSec = Math.floor(Date.now() / 1000);
      const remaining = period - (nowSec % period);
      return { code: id === 'otp-ms-1' ? '731642' : '482913', remaining, period };
    },
    twoFaEntries: async () => MOCK_2FA,
    keepLoginList: async () => ({ items: scene === 'empty' || scene === 'outlook' ? [] : makeKeepLoginItems() }),
    openLoginPage: async () => {},
    routingOverview: async () => {
      await sleep(120);
      return { ...routing, domains: routing.domains.map((d) => ({ ...d, aliases: d.aliases.map((a) => ({ ...a, to: [...a.to] })) })) };
    },
    routingSaveToken: async (token) => {
      await sleep(500);
      if (token === 'bad') throw new Error('Token 校验失败：Invalid API Token');
      routing = { ...routing, configured: true, tokenValid: true, error: undefined };
      return routing;
    },
    routingClearToken: async () => {
      await sleep(200);
      routing = { configured: false, tokenValid: false, domains: [] };
      return { ok: true as const };
    },
    routingSetDomainDefault: async (zoneId, email) => {
      await sleep(200);
      const d = routingDomain(zoneId);
      d.defaultTo = email;
      return { ok: true as const };
    },
    routingCreateAlias: async (zoneId, input: MailAliasInput) => {
      await sleep(500);
      const d = routingDomain(zoneId);
      if (input.to === 'unverified@example.org') throw new Error(`已向 ${input.to} 发送验证邮件，请先完成验证后再创建`);
      const prefix = input.prefix.toLowerCase();
      if (d.aliases.some((a) => a.prefix === prefix)) throw new Error('该前缀已被使用');
      const alias: MailRoutingAlias = {
        id: `rule-${Date.now()}`, prefix, address: `${prefix}@${d.name}`, to: [input.to], enabled: true, tag: input.tag ?? '',
      };
      d.aliases.push(alias);
      if (!d.defaultTo) d.defaultTo = input.to;
      return alias;
    },
    routingUpdateAlias: async (zoneId, ruleId, patch: MailAliasPatch) => {
      await sleep(300);
      const a = routingAlias(zoneId, ruleId);
      if (patch.enabled !== undefined) a.enabled = patch.enabled;
      if (patch.to !== undefined) a.to = [patch.to];
      if (patch.tag !== undefined) a.tag = patch.tag;
      return { ...a, to: [...a.to] };
    },
    routingDeleteAlias: async (zoneId, ruleId) => {
      await sleep(300);
      const d = routingDomain(zoneId);
      d.aliases = d.aliases.filter((a) => a.id !== ruleId);
      return { ok: true as const };
    },
  };
}

function makeNotices(): Notice[] {
  const now = Date.now();
  return [
    { id: 'n1', messageId: 'a1:1:1000', accountId: 'a1', kind: 'code', from: 'GitHub', title: '新设备登录 GitHub 需要输入验证码', code: '482913', createdAt: now - 60_000, expiresAt: now + 14 * 60_000, read: false },
    { id: 'n2', messageId: 'a2:1:999', accountId: 'a2', kind: 'bill', from: 'Stripe', title: 'Example Inc. 本月订阅扣款 ¥168.00 已成功', createdAt: now - 40 * 60_000, read: false },
    { id: 'n3', messageId: 'a4:1:993', accountId: 'a4', kind: 'code', from: '微软账户团队', title: '微软账户登录安全代码', code: '7316', createdAt: now - 3 * 3600_000, expiresAt: now - 3 * 3600_000 + 15 * 60_000, read: false },
    { id: 'n4', messageId: 'a3:1:998', accountId: 'a3', kind: 'important', from: '张三', title: '评审会改到周五 15:00，需提前看议程和遗留问题清单', createdAt: now - 5 * 3600_000, read: true },
  ];
}

function makeNoticeClient(mode: string | null): MailNoticeClient {
  const all = makeNotices();
  return {
    list: async () => all.slice(1),
    read: async () => ({ ok: true }),
    subscribe: (l: (m: ServerMsg) => void) => {
      if (mode === 'pill') return () => {};
      if (mode === 'digest') {
        const t = setTimeout(() => l({ t: 'mail.digest', digest: { id: 'dg-daily-1', title: '12 月 11 日 邮件整理', kind: 'daily' } } as ServerMsg), 300);
        return () => clearTimeout(t);
      }
      const t = setTimeout(() => l({ t: 'mail.notify', notice: all[0] } as ServerMsg), 300);
      return () => clearTimeout(t);
    },
  };
}

export default function MailDevPage() {
  const params = new URLSearchParams(location.search);
  const isWindow = params.get('window') === '1';
  const rawView = params.get('view');
  const initialView: MailView | undefined =
    rawView === 'accounts' || rawView === 'settings' || rawView === 'inbox' || rawView === 'digests' || rawView === 'archived'
      ? rawView
      : undefined;
  const initialSelectMode = params.get('select') === '1';
  const [scene, setScene] = useState<Scene>(() => (SCENES.some((s) => s.id === params.get('scene')) ? (params.get('scene') as Scene) : 'ready'));
  const [theme, setTheme] = useState<'dark' | 'light'>(() => (params.get('theme') === 'light' ? 'light' : 'dark'));
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  const client = useMemo(() => makeClient(scene), [scene]);
  const noticeClient = useMemo(() => makeNoticeClient(params.get('notice')), [scene]); // eslint-disable-line react-hooks/exhaustive-deps

  const { open, renderTab } = useVaultPreview();
  const hub = (
    <VaultHub key={scene} open={open && (isWindow || scene !== 'notice')} mode={isWindow ? 'window' : 'dock'}
      target={{ tab: 'mail', seq: 1 }} onClose={() => undefined}
      renderTab={(tab, ctx) => tab === 'mail'
        ? <MailTab ctx={ctx} client={client} initialView={initialView} initialSelectMode={initialSelectMode} />
        : renderTab(tab, ctx)} />
  );
  if (isWindow) return hub;

  return (
    <div style={{ padding: 16, display: 'flex', gap: 8, fontSize: 12 }}>
      {SCENES.map((s) => (
        <button key={s.id} type="button" aria-pressed={scene === s.id} onClick={() => setScene(s.id)}>{s.name}</button>
      ))}
      <button type="button" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? '浅色' : '深色'}</button>
      {hub}
      {scene === 'notice' && <MailNotice key={scene} suppressed={false} onOpen={() => undefined} onOpenDigest={() => undefined} client={noticeClient} />}
    </div>
  );
}
