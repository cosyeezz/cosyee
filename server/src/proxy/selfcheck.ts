import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isIP } from 'node:net';
import type { ProxyMonitorView, ProxySelfCheckItem, ProxySelfCheckResult, ProxyStatus } from '@cosyee/shared';
import { withBackgroundTab } from '../browser/cdpTab.js';
import { withProxyChildEnv, gitSshCommand } from './env.js';
import { createDirectMatcher } from './match.js';
import { ip } from './monitor/tracker.js';

const url = 'https://ipinfo.io/json';
const run = promisify(execFile);

function readIp(body: string) {
  const value = JSON.parse(body).ip;
  if (!isIP(value)) throw new Error('出口 IP 无效');
  return ip(value);
}

async function childExit() {
  const env = withProxyChildEnv({ ...process.env });
  const opts = { windowsHide: true, timeout: 10000, env };
  try {
    const r = await run(process.platform === 'win32' ? 'curl.exe' : 'curl', ['-q', '-fsS', '--max-time', '9', url], opts);
    return { method: 'curl', ip: readIp(r.stdout) };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('curl 探测失败');
  }
  env.NODE_USE_ENV_PROXY = '1';
  try {
    const r = await run(process.execPath, ['-e', 'fetch(process.argv[1]).then(r=>r.text()).then(console.log)', url], opts);
    return { method: 'node', ip: readIp(r.stdout) };
  } catch { throw new Error('node 探测失败'); }
}

async function claudeOverrides() {
  const found: string[] = [];
  for (const dir of new Set([path.join(homedir(), '.claude'), process.env.CLAUDE_CONFIG_DIR])) {
    if (!dir) continue;
    try {
      const data = JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8'));
      found.push(...Object.keys(data.env ?? {}).filter(k => /^(https?|all)_proxy$/i.test(k)));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') found.push('无法读取 Claude 设置');
    }
  }
  return found;
}

interface Candidate { type: string; address: string }
const ice = `(async () => {
  const pc = new RTCPeerConnection({iceServers:[{urls:'stun:stun.l.google.com:19302'}]});
  const results = [];
  try {
    pc.onicecandidate = ({candidate:c}) => { if (c) results.push({type:c.type,address:c.address}); };
    pc.createDataChannel('check');
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise(resolve => setTimeout(resolve, 5000));
    return results;
  } finally { pc.close(); }
})()`;

const local = createDirectMatcher(['10.0.0.0/8','172.16.0.0/12','192.168.0.0/16','127.0.0.0/8',
  '169.254.0.0/16','fc00::/7','fe80::/10','::1/128'], []);

export function exposed(candidates: Candidate[], exit?: string) {
  return candidates.filter(c => {
    if (!isIP(c.address)) return false;
    const address = ip(c.address);
    return (c.type === 'host' && !local.match(address)) || (c.type === 'srflx' && !!exit && address !== exit);
  });
}

function deadline<T>(task: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('超时')), ms); });
  return Promise.race([task, limit]).finally(() => clearTimeout(timer));
}

async function browserExit(ws: string) {
  return withBackgroundTab(ws, url, async tab => {
    const body = deadline(tab.evaluate<string>('document.body.innerText').then(readIp), 3000);
    const candidates = deadline(tab.evaluate<Candidate[]>(ice), 7500);
    const [chrome, rtc] = await Promise.allSettled([body, candidates]);
    return { chrome, rtc };
  }, { dwellMs: [0, 0], timeoutMs: 21000, signal: AbortSignal.timeout(21500) });
}

interface Checks {
  gateway: (port: number) => Promise<string>;
  ws?: string | null;
  monitor: () => ProxyMonitorView;
  child?: typeof childExit;
  browser?: typeof browserExit;
  ssh?: typeof gitSshCommand;
  claude?: typeof claudeOverrides;
}

type Verdict = [ProxySelfCheckItem['status'], string];

export async function selfCheck(status: ProxyStatus, deps: Checks): Promise<ProxySelfCheckResult> {
  const at = Date.now();
  if (status.mode === 'off') return { at, durationMs: 0, ok: true,
    items: [{ id: 'gateway-exit', label: '服务端出口', status: 'skip', detail: '代理未开启' }] };
  if (!status.gatewayPort) return { at, durationMs: 0, ok: false,
    items: [{ id: 'gateway-exit', label: '服务端出口', status: 'fail', detail: status.gatewayError || '网关未启动，已阻断外网' }] };
  const port = status.gatewayPort;
  const gateway = deadline(Promise.resolve().then(() => deps.gateway(port)), 15000);
  const browser = deps.ws ? deadline(Promise.resolve().then(() => (deps.browser ?? browserExit)(deps.ws!)), 23000) : null;
  const expected = gateway.catch(() => status.exit?.ip);
  const skip: Verdict = ['skip', '内置浏览器未运行'];
  async function compare(actual: string, method: string): Promise<Verdict> {
    const target = await expected;
    return [target && ip(actual) === ip(target) ? 'pass' : 'fail', method + ' ' + actual + '，网关 ' + (target ?? '未知')];
  }
  async function check(id: string, label: string, fn: () => Verdict | Promise<Verdict>, ms = 24000): Promise<ProxySelfCheckItem> {
    try {
      const [status, detail] = await deadline(Promise.resolve().then(fn), Math.min(ms, 25000 - (Date.now() - at)));
      return { id, label, status, detail };
    } catch (e) {
      const detail = e instanceof Error && /^(超时|curl 探测失败|node 探测失败)$/.test(e.message) ? e.message : label + '探测失败';
      return { id, label, status: 'fail', detail };
    }
  }
  const items = await Promise.all([
    check('gateway-exit', '服务端出口', async () => {
      const actual = await gateway;
      const recorded = status.exit?.ip;
      return [recorded && ip(recorded) === ip(actual) ? 'pass' : 'fail', actual + '，已记录 ' + (recorded ?? '未知')];
    }),
    check('child-exit', '子进程出口', async () => {
      const child = await deadline((deps.child ?? childExit)(), 12000);
      return compare(child.ip, child.method);
    }),
    check('chrome-exit', '浏览器出口', async () => {
      if (!browser) return skip;
      const { chrome } = await browser;
      if (chrome.status === 'rejected') throw chrome.reason;
      return compare(chrome.value, 'Chrome');
    }),
    check('webrtc', 'WebRTC', async () => {
      if (!browser) return skip;
      const { rtc } = await browser;
      if (rtc.status === 'rejected') throw rtc.reason;
      const target = await expected;
      const bad = exposed(rtc.value, target && ip(target));
      if (bad.length) return ['fail', bad.map(c => c.type + ' ' + c.address).join('，')];
      if (!target && rtc.value.some(c => c.type === 'srflx')) return ['warn', '无法核对出口 IP'];
      return ['pass', '未发现异常候选'];
    }),
    check('chrome-args', '浏览器代理参数', () => status.chromeNeedsRestart ? ['warn', '需重启内置浏览器生效'] : ['pass', '无需重启']),
    check('git-ssh', 'ssh 走代理', () => (deps.ssh ?? gitSshCommand)(port) ? ['pass', '代理命令可用'] :
      ['warn', '缺少 connect/nc，SSH 已阻断']),
    check('leaks', '泄露事件', () => {
      const { events, recentCount } = deps.monitor();
      return recentCount ? ['fail', recentCount + ' 条，' + events.slice(0, Math.min(3, recentCount))
        .map(e => e.name + ' ' + e.remote + ':' + e.remotePort).join('，')] : ['pass', '近 10 分钟无事件。仅监控进程树，无法强制拦截 Bash、原始 socket、Chrome 更新或 tailscaled，CLI 仍需关闭 TUN 后验证'];
    }),
    check('claude-env', 'Claude 设置覆盖', async () => {
      const keys = await (deps.claude ?? claudeOverrides)();
      return keys.length ? ['warn', keys.join('，')] : ['pass', '无代理覆盖'];
    }, 3000),
  ]);
  return { at, durationMs: Date.now() - at, ok: !items.some(item => item.status === 'fail'), items };
}
