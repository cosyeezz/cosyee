/** 仅用于展示。在本地解析公开站点和签发方名称，不把账号、网址发给图标服务。 */
const services = {
  chatgpt: ['ChatGPT', 'chatgpt.com', 'openai.com'],
  claude: ['Claude', 'claude.ai', 'claude.com', 'anthropic.com'],
  git: ['Git', 'git-scm.com'],
  github: ['GitHub', 'github.com'],
  gitlab: ['GitLab', 'gitlab.com', 'gitlab.cn'],
  gitee: ['Gitee', 'gitee.com'],
  docker: ['Docker', 'docker.com', 'docker.io'],
  aliyun: ['阿里云', 'aliyun.com', 'alibabacloud.com'],
  qqmail: ['QQ 邮箱', 'mail.qq.com'],
  wechat: ['微信', 'wechat.com', 'weixin.qq.com'],
  stripe: ['Stripe', 'stripe.com'],
  outlook: ['Outlook', 'outlook.com', 'hotmail.com', 'outlook.live.com', 'outlook.office.com', 'outlook.office365.com'],
  gmail: ['Gmail', 'gmail.com', 'mail.google.com', 'googlemail.com'],
  gemini: ['Gemini', 'gemini.google.com'],
  google: ['Google', 'google.com', 'google.com.hk'],
  microsoft: ['Microsoft', 'microsoft.com', 'microsoftonline.com', 'live.com', 'office.com'],
  figma: ['Figma', 'figma.com'],
  npm: ['npm', 'npmjs.com', 'npmjs.org'],
  bilibili: ['哔哩哔哩', 'bilibili.com'],
  linuxdo: ['LINUX DO', 'linux.do'],
  zhihu: ['知乎', 'zhihu.com'],
  xhs: ['小红书', 'xiaohongshu.com', 'xhslink.com'],
  douyin: ['抖音', 'douyin.com'],
  weibo: ['微博', 'weibo.com', 'weibo.cn'],
  facebook: ['Facebook', 'facebook.com'],
  linkedin: ['LinkedIn', 'linkedin.com'],
  instagram: ['Instagram', 'instagram.com'],
  apple: ['Apple', 'apple.com', 'icloud.com'],
  amazon: ['Amazon', 'amazon.com', 'amazon.cn', 'amazon.co.jp', 'amazonaws.com'],
  steam: ['Steam', 'steampowered.com', 'steamcommunity.com'],
  discord: ['Discord', 'discord.com'],
  telegram: ['Telegram', 'telegram.org', 't.me'],
  x: ['X', 'x.com', 'twitter.com'],
  cloudflare: ['Cloudflare', 'cloudflare.com'],
  vercel: ['Vercel', 'vercel.com'],
  youtube: ['YouTube', 'youtube.com', 'youtu.be'],
  deepseek: ['DeepSeek', 'deepseek.com'],
  kiro: ['Kiro', 'kiro.dev'],
  antigravity: ['Antigravity', 'antigravity.google'],
  codebuddy: ['CodeBuddy', 'codebuddy.ai', 'codebuddy.cn'],
} as const;

export type Service = keyof typeof services;
const domains = new Map<string, Service>();
const aliases = new Map<string, Service>([
  ['openai', 'chatgpt'], ['codex', 'chatgpt'], ['anthropic', 'claude'], ['hotmail', 'outlook'],
  ['微软', 'microsoft'], ['谷歌', 'google'], ['谷歌邮箱', 'gmail'], ['苹果', 'apple'],
  ['aws', 'amazon'], ['亚马逊', 'amazon'], ['twitter', 'x'], ['b站', 'bilibili'],
  ['googlemail', 'gmail'], ['steam guard', 'steam'], ['bilibili', 'bilibili'],
  ['wechat', 'wechat'], ['aliyun', 'aliyun'], ['qq邮箱', 'qqmail'], ['码云', 'gitee'],
  ['zhihu', 'zhihu'], ['rednote', 'xhs'], ['xiaohongshu', 'xhs'], ['douyin', 'douyin'], ['weibo', 'weibo'],
]);
for (const [key, label] of Object.entries(services)) {
  aliases.set(label[0].toLowerCase(), key as Service);
  for (const host of label.slice(1)) domains.set(host, key as Service);
}

export function siteHost(raw: string): string {
  const value = raw.trim();
  if (!value) return '';
  try {
    const url = new URL(value.includes('://') ? value : 'https://' + value);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return '';
    return url.hostname.replace(/^www\.|\.$/g, '');
  } catch { return ''; }
}

export function serviceFor(host?: string, issuer?: string): Service | undefined {
  // 网址优先，只接受完整域名或子域；不按 URL 路径、发件人显示名或账号后缀猜站点。
  const name = issuer?.trim().toLowerCase() ?? '';
  if (host || /^[^\s@/]+\.[a-z]{2,}$/i.test(name)) {
    let domain = siteHost(host || name);
    while (domain) {
      const service = domains.get(domain);
      if (service) return service;
      const dot = domain.indexOf('.');
      if (dot === -1) break;
      domain = domain.slice(dot + 1);
    }
    return;
  }
  const first = name.split(/[\s:：/（(\-·]+/)[0]!;
  return aliases.get(name) ?? (first.length > 1 ? aliases.get(first) : undefined);
}

export function serviceTitle(host: string, title?: string) {
  const domain = siteHost(host);
  const key = domain === 'google' ? 'google' : serviceFor(domain);
  const label = title?.trim();
  if (label && label.toLowerCase() !== domain && label.toLowerCase() !== host.toLowerCase()) return label;
  return key ? services[key][0] : domain || label || host;
}

export function mailboxHost(address?: string) {
  const host = address?.split('@').at(-1)?.toLowerCase();
  return host === 'qq.com' || host === 'foxmail.com' ? 'mail.qq.com' : host;
}
