// 代理设置：~/.cosyee/proxy/settings.json 的读写、默认值与校验。
import fs from 'node:fs';
import path from 'node:path';
import { isDelegateBackendId, DEFAULT_BROWSER_LANG, isBrowserLang, DEFAULT_DIRECT_CIDRS, DEFAULT_DIRECT_DOMAINS, type ProxyMode, type ProxySettings } from '@cosyee/shared';
import { cosyeeHome } from '../paths.js';
import { isValidCidr, normalizeDomain } from './match.js';
import { parseUpstream } from './upstream.js';

const MODES: ProxyMode[] = ['off', 'kernel', 'system', 'custom'];

export function proxyDir(): string {
  return path.join(cosyeeHome(), 'proxy');
}

const LEGACY_VIDEO_DOMAINS: readonly string[] = [
  'douyin.com', 'douyinvod.com', 'douyinpic.com', 'iesdouyin.com',
  'bilibili.com', 'b23.tv', 'bilivideo.com', 'bilivideo.cn', 'hdslb.com',
  'xiaohongshu.com', 'xhslink.com', 'xhscdn.com',
];
type OnMode = Exclude<ProxyMode, 'off'>;
const isOnMode = (m: unknown): m is OnMode => m === 'kernel' || m === 'system' || m === 'custom';

export function defaultProxySettings(): ProxySettings {
  return {
    mode: 'off',
    customUrl: '',
    gatewayPort: 0,
    directBackends: [],
    directCidrs: [],
    directDomains: [],
    proxyDomains: [],
    blockDomains: [],
    rules: { cnDomains: true, cnIp: true, ads: false, autoUpdate: true },
    browserLang: DEFAULT_BROWSER_LANG,
    monitor: { enabled: true, intervalMs: 2000, etw: false },
    kernel: { selected: null, subscriptions: [] },
  };
}

function strList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean) : [];
}

/** 宽松读取：缺字段用默认值，坏字段丢弃 */
export function normalizeSettings(raw: unknown): ProxySettings {
  const d = defaultProxySettings();
  if (!raw || typeof raw !== 'object') return d;
  const r = raw as Record<string, unknown>;
  const mon = (r.monitor && typeof r.monitor === 'object' ? r.monitor : {}) as Record<string, unknown>;
  const ker = (r.kernel && typeof r.kernel === 'object' ? r.kernel : {}) as Record<string, unknown>;
  const rules = d.rules;
  if (r.rules && typeof r.rules === 'object') {
    for (const [key, value] of Object.entries(r.rules)) {
      if (Object.hasOwn(rules, key) && typeof value === 'boolean') rules[key as keyof typeof rules] = value;
    }
  }
  const domains = (v: unknown) => strList(v).map(normalizeDomain).filter((x): x is string => x !== null);
  const port = Number(r.gatewayPort);
  const mode = MODES.includes(r.mode as ProxyMode) ? (r.mode as ProxyMode) : d.mode;
  const lastMode = isOnMode(mode) ? mode : isOnMode(r.lastMode) ? r.lastMode : undefined;
  return {
    mode,
    ...(lastMode ? { lastMode } : {}),
    customUrl: typeof r.customUrl === 'string' ? r.customUrl.trim() : '',
    gatewayPort: Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0,
    directBackends: Array.isArray(r.directBackends) ? [...new Set(r.directBackends.filter(isDelegateBackendId))] : [],
    directCidrs: strList(r.directCidrs).filter(isValidCidr),
    directDomains: domains(r.directDomains),
    proxyDomains: domains(r.proxyDomains),
    blockDomains: domains(r.blockDomains),
    rules,
    browserLang: isBrowserLang(r.browserLang) ? r.browserLang : r.keepChinese === false ? 'auto' /* 旧字段迁移 */ : DEFAULT_BROWSER_LANG,
    monitor: {
      enabled: mon.enabled !== false,
      intervalMs: Number.isInteger(mon.intervalMs) && (mon.intervalMs as number) >= 500 ? (mon.intervalMs as number) : d.monitor.intervalMs,
      etw: mon.etw === true,
    },
    kernel: {
      selected: typeof ker.selected === 'string' ? ker.selected : null,
      subscriptions: Array.isArray(ker.subscriptions) ? (ker.subscriptions as ProxySettings['kernel']['subscriptions']) : [],
    },
  };
}

/** 校验并合并用户提交的部分设置；不合法抛 Error（消息给用户看） */
export function mergeSettings(cur: ProxySettings, patch: Record<string, unknown>): ProxySettings {
  const next: ProxySettings = { ...cur, monitor: { ...cur.monitor }, kernel: { ...cur.kernel } };
  if (patch.mode !== undefined) {
    if (!MODES.includes(patch.mode as ProxyMode)) throw new Error('mode 不合法');
    next.mode = patch.mode as ProxyMode;
    if (isOnMode(next.mode)) next.lastMode = next.mode;
  }
  if (patch.customUrl !== undefined) {
    if (typeof patch.customUrl !== 'string') throw new Error('customUrl 必须是字符串');
    const s = patch.customUrl.trim();
    if (s && !parseUpstream(s)) throw new Error('自定义代理地址不合法，应为 http://host:port 或 socks5://host:port');
    next.customUrl = s;
  }
  if (patch.directBackends !== undefined) {
    if (!Array.isArray(patch.directBackends) || !patch.directBackends.every(isDelegateBackendId)) {
      throw new Error('directBackends 必须是有效的委派后端 id 数组');
    }
    next.directBackends = [...new Set(patch.directBackends)];
  }
  if (patch.directCidrs !== undefined) {
    if (!Array.isArray(patch.directCidrs)) throw new Error('directCidrs 必须是数组');
    const bad = patch.directCidrs.filter(c => typeof c !== 'string' || !isValidCidr(c));
    if (bad.length) throw new Error(`不合法的 CIDR：${bad.map(String).join('、')}`);
    next.directCidrs = [...new Set(strList(patch.directCidrs))];
  }
  for (const key of ['directDomains', 'proxyDomains', 'blockDomains'] as const) {
    const list = patch[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new Error(key + ' 必须是数组');
    next[key] = [...new Set(list.map(value => {
      const domain = typeof value === 'string' && normalizeDomain(value);
      if (!domain) throw new Error('不合法的域名：' + String(value));
      return domain;
    }))];
  }
  if (patch.rules !== undefined) {
    if (!patch.rules || typeof patch.rules !== 'object' || Array.isArray(patch.rules)) throw new Error('分流规则设置不合法');
    next.rules = { ...cur.rules };
    for (const [key, value] of Object.entries(patch.rules)) {
      if (!Object.hasOwn(next.rules, key) || typeof value !== 'boolean') throw new Error('分流规则开关不合法：' + key);
      next.rules[key as keyof typeof next.rules] = value;
    }
  }
  if (patch.browserLang !== undefined) {
    if (!isBrowserLang(patch.browserLang)) throw new Error('browserLang 不合法');
    next.browserLang = patch.browserLang;
  }
  if (patch.monitor !== undefined) {
    const m = patch.monitor as Record<string, unknown>;
    if (!m || typeof m !== 'object') throw new Error('monitor 不合法');
    if (m.enabled !== undefined) next.monitor.enabled = m.enabled === true;
    if (m.etw !== undefined) next.monitor.etw = m.etw === true;
    if (m.intervalMs !== undefined) {
      const n = Number(m.intervalMs);
      if (!Number.isInteger(n) || n < 500 || n > 60_000) throw new Error('监控间隔应在 500–60000 毫秒之间');
      next.monitor.intervalMs = n;
    }
  }
  if (next.mode === 'custom' && !next.customUrl) throw new Error('自定义模式需要填写上游代理地址');
  return next;
}

/** 生效的白名单（默认 + 用户） */
export function effectiveDirect(s: ProxySettings): { cidrs: string[]; domains: string[] } {
  return {
    cidrs: [...new Set([...DEFAULT_DIRECT_CIDRS, ...s.directCidrs])],
    domains: [...new Set([...DEFAULT_DIRECT_DOMAINS, ...s.directDomains])],
  };
}

export class ProxySettingsStore {
  constructor(private readonly file: string = path.join(proxyDir(), 'settings.json')) {}

  load(): ProxySettings {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const settings = normalizeSettings(raw);
      if (raw?.presetDomainsRemoved !== true) {
        settings.directDomains = settings.directDomains.filter(domain => !LEGACY_VIDEO_DOMAINS.includes(domain));
        // 迁移写入失败也要保留已读出的代理模式，不能落回 off。
        try {
          this.save(settings);
        } catch (e) {
          console.warn('[proxy] 直连列表迁移保存失败', e);
        }
      }
      return settings;
    } catch {
      return defaultProxySettings();
    }
  }

  save(s: ProxySettings): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...s, presetDomainsRemoved: true }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
