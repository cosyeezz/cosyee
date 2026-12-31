// 虚拟机登录只在客体暂存 home 运行。这里不接收账号目录，不接触 SQLite。
import type { KiroLoginMethod } from '@cosyee/shared';
import { cleanKiroEmail } from '../accounts/api-config.js';
import { stripAnsi } from '../accounts/index.js';
import type { DriverProcess } from '../engine/contract.js';
import { HttpError } from '../workspaces.js';
import type { StartKiroLoginOpts } from './login.js';
import { isValidRegion, normalizeStartUrl } from './sanitize.js';

export interface KiroVmLoginBridge {
  start(accountId: string, signal: AbortSignal, args: string[]): Promise<DriverProcess>;
  page(login: { accountId: string; label: string; flowId: string; page(): string | null }): { url: string; end(): Promise<void> };
}

/** 从 whoami 的 JSON 里判断是否已登录；未登录时 account 为 null */
export function parseWhoami(output: string): { email: string | null } | null {
  const text = stripAnsi(output);
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) return null;
  let j: Record<string, unknown>;
  try { j = JSON.parse(text.slice(start, end + 1)); } catch { return null; }
  if (!j || typeof j !== 'object' || ('account' in j && !j.account) || !Object.values(j).some(Boolean)) return null;
  const account = j.account;
  const nested = account && typeof account === 'object' ? (account as Record<string, unknown>).email : account;
  const email = [j.email, nested].map(cleanKiroEmail).find(v => v?.includes('@'));
  return { email: email ?? null };
}

/** 登录页地址和验证码；只认完整的一行，避免输出还没写完就截取 */
export function parseDevicePrompt(output: string): { url: string | null; code: string | null } {
  const text = stripAnsi(output);
  let url: string | null = null;
  const raw = /Open this URL:\s*(https:\/\/\S+)\s/i.exec(text)?.[1];
  try { if (raw) url = new URL(raw).href; } catch { /* 地址不完整 */ }
  return { url, code: /\bCode:\s*([A-Za-z0-9-]{4,32})\s/.exec(text)?.[1] ?? null };
}

export function loginArgs(raw: StartKiroLoginOpts): { method: KiroLoginMethod; args: string[] } {
  switch (raw.method) {
    case 'google': case 'github':
      return { method: raw.method, args: ['login', '--social', raw.method, '--use-device-flow'] };
    case 'builderId':
      return { method: raw.method, args: ['login', '--license', 'free', '--use-device-flow'] };
    case 'idc': {
      const region = typeof raw.region === 'string' && raw.region.trim() ? raw.region.trim() : 'us-east-1';
      if (!isValidRegion(region)) throw new HttpError(400, 'region 格式不合法（如 us-east-1）');
      const url = normalizeStartUrl(raw.startUrl);
      if (!url) throw new HttpError(400, 'Start URL 不合法，必须是 https://*.awsapps.com 或 https://*.app.aws');
      return { method: raw.method, args: ['login', '--license', 'pro', '--identity-provider', url, '--region', region, '--use-device-flow'] };
    }
    case 'kiroIde': case 'kiroCli':
      throw new HttpError(400, '这个账号在虚拟机里运行，不能导入本机登录，请选择网页登录方式');
    case 'apiKey':
      throw new HttpError(400, '这个账号在虚拟机里运行，暂不支持 API Key 登录，请选择网页登录方式');
    default:
      throw new HttpError(400, '不支持的 Kiro 登录方式');
  }
}
