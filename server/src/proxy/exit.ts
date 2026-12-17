// 出口探测：经网关请求 ipinfo.io → ipapi.co → 1.1.1.1 trace，得到出口 IP、国家、时区；国家映射 Accept-Language。
import { ProxyAgent, fetch as undiciFetch } from 'undici';
import type { ProxyExitInfo } from '@cosyee/shared';

const LANG_BY_COUNTRY: Record<string, string> = {
  US: 'en-US,en', GB: 'en-GB,en', CA: 'en-CA,en,fr-CA', AU: 'en-AU,en', NZ: 'en-NZ,en', IE: 'en-IE,en', IN: 'en-IN,en,hi',
  SG: 'en-SG,en,zh-SG', HK: 'zh-HK,zh,en', TW: 'zh-TW,zh,en', MO: 'zh-MO,zh,en', CN: 'zh-CN,zh',
  JP: 'ja-JP,ja,en', KR: 'ko-KR,ko,en', DE: 'de-DE,de,en', AT: 'de-AT,de,en', CH: 'de-CH,de,fr,en', FR: 'fr-FR,fr,en',
  BE: 'nl-BE,fr-BE,en', NL: 'nl-NL,nl,en', ES: 'es-ES,es,en', MX: 'es-MX,es,en', AR: 'es-AR,es,en', IT: 'it-IT,it,en',
  PT: 'pt-PT,pt,en', BR: 'pt-BR,pt,en', RU: 'ru-RU,ru,en', UA: 'uk-UA,uk,en', PL: 'pl-PL,pl,en', SE: 'sv-SE,sv,en',
  NO: 'nb-NO,no,en', DK: 'da-DK,da,en', FI: 'fi-FI,fi,en', TR: 'tr-TR,tr,en', TH: 'th-TH,th,en', VN: 'vi-VN,vi,en',
  ID: 'id-ID,id,en', MY: 'ms-MY,ms,en', PH: 'en-PH,en,fil', IL: 'he-IL,he,en', AE: 'ar-AE,ar,en', SA: 'ar-SA,ar,en',
};

export function acceptLanguageFor(country: string): string {
  return LANG_BY_COUNTRY[country.toUpperCase()] ?? 'en-US,en';
}

/** Accept-Language 的首个语言标签，用作 Chrome locale */
export function localeOf(acceptLanguage: string): string {
  return acceptLanguage.split(',')[0]?.trim() || 'en-US';
}

type Fetcher = (url: string, signal?: AbortSignal) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

interface Source {
  name: string;
  url: string;
  parse: (body: string) => { ip: string; country: string; timezone: string } | null;
}

const SOURCES: Source[] = [
  {
    name: 'ipinfo.io',
    url: 'https://ipinfo.io/json',
    parse: (b) => {
      const j = JSON.parse(b) as { ip?: string; country?: string; timezone?: string };
      return j.ip ? { ip: j.ip, country: (j.country ?? '').toUpperCase(), timezone: j.timezone ?? '' } : null;
    },
  },
  {
    name: 'ipapi.co',
    url: 'https://ipapi.co/json/',
    parse: (b) => {
      const j = JSON.parse(b) as { ip?: string; country_code?: string; country?: string; timezone?: string };
      return j.ip ? { ip: j.ip, country: (j.country_code ?? j.country ?? '').toUpperCase(), timezone: j.timezone ?? '' } : null;
    },
  },
  {
    name: '1.1.1.1',
    url: 'https://1.1.1.1/cdn-cgi/trace',
    parse: (b) => {
      const kv = Object.fromEntries(b.split('\n').map((l) => l.split('=')).filter((p) => p.length === 2)) as Record<string, string>;
      return kv.ip ? { ip: kv.ip.trim(), country: (kv.loc ?? '').trim().toUpperCase(), timezone: '' } : null;
    },
  },
];

/** 经网关的 fetcher（显式 dispatcher，不依赖全局 dispatcher） */
export function gatewayFetcher(port: number, timeoutMs = 8000, generation?: number): Fetcher & { close: () => Promise<void> } {
  const agent = new ProxyAgent({
    uri: `http://127.0.0.1:${port}`,
    headers: generation === undefined ? undefined : { 'x-upstream-only': '1', 'x-probe-generation': String(generation) },
  });
  const f = (async (url: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(timeoutMs);
    const r = await undiciFetch(url, { dispatcher: agent, signal: signal ? AbortSignal.any([signal, timeout]) : timeout, headers: { accept: 'application/json, text/plain' } });
    return { ok: r.ok, status: r.status, text: () => r.text() };
  }) as Fetcher & { close: () => Promise<void> };
  f.close = () => agent.close();
  return f;
}

/** 依次尝试各来源；全部失败抛最后一个错误 */
export async function probeExit(fetcher: Fetcher, now: () => number = Date.now, signal?: AbortSignal): Promise<ProxyExitInfo> {
  let last: unknown = new Error('没有可用的出口探测来源');
  for (const s of SOURCES) {
    signal?.throwIfAborted();
    try {
      const r = await fetcher(s.url, signal);
      if (!r.ok) throw new Error(`${s.name} 返回 ${r.status}`);
      const p = s.parse(await r.text());
      if (!p) throw new Error(`${s.name} 响应里没有 IP`);
      return { ...p, acceptLanguage: acceptLanguageFor(p.country), source: s.name, at: now() };
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

/** 经网关请求 generate_204，验证上游真正能出网 */
export async function probe204(fetcher: Fetcher, signal?: AbortSignal): Promise<boolean> {
  try {
    const r = await fetcher('https://www.gstatic.com/generate_204', signal);
    return r.status === 204 || r.ok;
  } catch {
    return false;
  }
}
