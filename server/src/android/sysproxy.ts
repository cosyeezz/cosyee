// 读本机系统代理（HTTP），给模拟器 -http-proxy 当默认值；启动前试连代理端口。
// Windows：注册表 Internet Settings；macOS：scutil --proxy；Linux：GNOME gsettings。PAC 自动配置不解析。

import net from 'node:net';
import { runProcess } from '../video/proc.js';

const READ_TIMEOUT_MS = 3000;

const hostPort = (host: string, port: string): string | null => {
  const h = host.trim().replace(/^\[|\]$/g, '');
  const p = Number(port.trim());
  if (!h || !Number.isInteger(p) || p <= 0 || p > 65535) return null;
  return `http://${h.includes(':') ? `[${h}]` : h}:${p}`;
};

/** ProxyServer 值：`host:port`，或按协议写的 `http=h:p;https=h:p;socks=h:p`（只取 http / https） */
export function parseWinProxyServer(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  const pick = (v: string) => {
    const t = v.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const m = /^(.+):(\d+)$/.exec(t);
    return m ? hostPort(m[1], m[2]) : null;
  };
  if (!s.includes('=')) return pick(s);
  const parts = new Map<string, string>();
  for (const seg of s.split(';')) {
    const i = seg.indexOf('=');
    if (i > 0) parts.set(seg.slice(0, i).trim().toLowerCase(), seg.slice(i + 1));
  }
  for (const k of ['http', 'https']) {
    const v = parts.get(k);
    const r = v ? pick(v) : null;
    if (r) return r;
  }
  return null;
}

/** `reg query "HKCU\...\Internet Settings"` 的输出 */
export function parseWinRegProxy(out: string): string | null {
  const val = (name: string) => new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.*)$`, 'mi').exec(out)?.[1]?.trim() ?? '';
  const enable = val('ProxyEnable');
  if (!/^(0x)?0*1$/i.test(enable)) return null;
  return parseWinProxyServer(val('ProxyServer'));
}

/** `scutil --proxy` 的输出：先取 HTTP，再取 HTTPS */
export function parseScutilProxy(out: string): string | null {
  const val = (k: string) => new RegExp(`^\\s*${k}\\s*:\\s*(\\S+)\\s*$`, 'm').exec(out)?.[1] ?? '';
  for (const p of ['HTTP', 'HTTPS']) {
    if (val(`${p}Enable`) !== '1') continue;
    const r = hostPort(val(`${p}Proxy`), val(`${p}Port`));
    if (r) return r;
  }
  return null;
}

/** gsettings 三项输出：mode、http.host、http.port（字符串带单引号） */
export function parseGsettingsProxy(mode: string, host: string, port: string): string | null {
  const unq = (s: string) => s.trim().replace(/^'(.*)'$/, '$1');
  if (unq(mode) !== 'manual') return null;
  return hostPort(unq(host), unq(port));
}

type Run = typeof runProcess;

/** 读系统 HTTP 代理，返回 http://host:port；没开、只有 PAC / SOCKS、读失败都返回 null */
export async function readSystemProxy(platform: NodeJS.Platform, run: Run = runProcess): Promise<string | null> {
  const out = async (cmd: string, args: string[]) => {
    const r = await run(cmd, args, { timeoutMs: READ_TIMEOUT_MS });
    return r.code === 0 && !r.timedOut ? r.stdout : '';
  };
  try {
    if (platform === 'win32') {
      return parseWinRegProxy(await out('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings']));
    }
    if (platform === 'darwin') return parseScutilProxy(await out('scutil', ['--proxy']));
    if (platform === 'linux') {
      const mode = await out('gsettings', ['get', 'org.gnome.system.proxy', 'mode']);
      if (!mode) return null;
      const [host, port] = await Promise.all([
        out('gsettings', ['get', 'org.gnome.system.proxy.http', 'host']),
        out('gsettings', ['get', 'org.gnome.system.proxy.http', 'port']),
      ]);
      return parseGsettingsProxy(mode, host, port);
    }
  } catch {
    /* 命令不存在等 */
  }
  return null;
}

/** 试连代理的 TCP 端口；能连上返回 true */
export function proxyReachable(url: string, timeoutMs = 2000): Promise<boolean> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return Promise.resolve(false);
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port);
  if (!host || !port) return Promise.resolve(false);
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (ok: boolean) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}
