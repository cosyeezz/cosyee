import { isIPv6 } from 'node:net';
import { readFileSync, statSync } from 'node:fs';
import { uptime } from 'node:os';
import type { ProxyLeakEvent } from '@cosyee/shared';
import type { DirectMatcher } from '../match.js';
import type { DirectSocketInfo } from '../gateway.js';
import type { Proc, Snapshot } from './snapshot.js';

type Root = { pid: number; kind?: string; cmd?: string; backend?: string; direct?: boolean };
type Tracked = Proc & { chain: string[]; root?: Root };

// Windows 可能复用已退出父进程的 PID。创建时间 0 表示读取失败，不能证明亲缘或跨轮身份。
function validParent(parent: Proc, child: Proc) {
  return parent.startTime > 0 && child.startTime >= parent.startTime;
}

function sameProcess(old: Proc, current: Proc) {
  return current.startTime > 0 && current.startTime === old.startTime;
}

export class Tree {
  private current = new Map<number, Tracked>();

  update(procs: Proc[], roots: (Root | number)[]) {
    const byPid = new Map(procs.map(p => [p.pid, p]));
    const children = new Map<number, Proc[]>();
    for (const p of procs) {
      if (!children.has(p.ppid)) children.set(p.ppid, []);
      children.get(p.ppid)!.push(p);
    }
    const next = new Map<number, Tracked>();
    const add = (p: Proc, chain: string[]) => {
      if (!next.has(p.pid)) next.set(p.pid, { ...p, chain });
    };
    const root = byPid.get(process.pid);
    if (root) add(root, [root.name]);
    for (const [pid, old] of this.current) {
      const p = byPid.get(pid);
      if (p && sameProcess(old, p)) add(p, old.chain);
    }
    // Map 迭代包含后来插入的子孙。先展开真实父链，再补登记的孤儿根。
    const expand = () => {
      for (const parent of next.values()) {
        for (const p of children.get(parent.pid) ?? []) {
          if (!validParent(parent, p)) continue;
          add(p, [...parent.chain.slice(0, 5), p.name]);
        }
      }
    };
    expand();
    const registered = new Map<number, Root>();
    for (const entry of roots) {
      const pid = typeof entry === 'number' ? entry : entry.pid;
      if (typeof entry !== 'number') registered.set(pid, entry);
      const p = byPid.get(pid);
      if (p) add(p, root ? [root.name, p.name] : [p.name]);
    }
    expand();
    // 登记可能比进程快照晚一轮。按当前父链重新传播，父进程已退出时沿用上次身份。
    const visited = new Set<number>();
    const inherit = (p: Tracked): Root | undefined => {
      if (visited.has(p.pid)) return p.root;
      visited.add(p.pid);
      const parent = next.get(p.ppid);
      const old = this.current.get(p.pid);
      return p.root = registered.get(p.pid) ??
        (parent && validParent(parent, p) ? inherit(parent) : undefined) ??
        (old && sameProcess(old, p) ? old.root : undefined);
    };
    for (const p of next.values()) inherit(p);
    return this.current = next;
  }
}

// 日志只追加，文件大小未变化时不重复读取。仅接受与登记时间相符的实例。
export class Journal {
  private size = 0;
  private entries = new Map<number, { recorded: number; start?: number; root: Root }>();
  constructor(private file: string) {}

  roots(procs: Proc[]) {
    const size = statSync(this.file, { throwIfNoEntry: false })?.size;
    if (!size) return [];
    if (size !== this.size) {
      const data = readFileSync(this.file, 'utf8');
      for (const line of data.split('\n')) {
        if (!line) continue;
        try {
          const r = JSON.parse(line);
          if (!Number.isInteger(r.pid) || !Number.isFinite(r.recordedAt)) continue;
          const root: Root = { pid: r.pid };
          if (typeof r.kind === 'string') root.kind = r.kind;
          if (typeof r.cmd === 'string') root.cmd = r.cmd;
          if (typeof r.backend === 'string') root.backend = r.backend;
          if (typeof r.direct === 'boolean') root.direct = r.direct;
          const previous = this.entries.get(r.pid);
          if (!previous || previous.recorded < r.recordedAt) this.entries.set(r.pid, { recorded: r.recordedAt, root });
        } catch { /* 写入中断的记录 */ }
      }
      this.size = size;
    }
    const boot = Date.now() - uptime() * 1000;
    return procs.filter(p => {
      const entry = this.entries.get(p.pid);
      if (!entry) return false;
      if (entry.start !== undefined) return entry.start === p.startTime;
      // Linux /proc/stat 的启动时间单位为 USER_HZ（常用平台 100 Hz）。
      const start = process.platform === 'linux' ? boot + p.startTime * 10 : p.startTime;
      if (!p.startTime || Math.abs(start - entry.recorded) > 5000) return false;
      entry.start = p.startTime;
      return true;
    }).map(p => this.entries.get(p.pid)!.root);
  }
}

export function ip(raw: string) {
  const addr = raw.replace(/[\[\]]/g, '').split('%')[0];
  if (!isIPv6(addr)) return addr;
  const canonical = new URL('http://[' + addr + ']').hostname.slice(1, -1);
  if (!canonical.startsWith('::ffff:')) return canonical;
  const parts = canonical.slice(7).split(':');
  if (parts.length !== 2) return canonical;
  return parts.flatMap(h => [parseInt(h, 16) >> 8, parseInt(h, 16) & 255]).join('.');
}

export interface Exclusions {
  matcher: DirectMatcher;
  hostFor?: (remote: string) => string | undefined;
  direct: Pick<DirectSocketInfo, 'localPort' | 'remoteAddress' | 'remotePort'>[];
  pending?: Pick<DirectSocketInfo, 'remoteAddress' | 'remotePort'>[];
  selfPid?: number;
  kernel: number[];
  upstream: string[];
  port?: number;
}

export function leaks(s: Snapshot, tree: Map<number, Tracked>, exclude: Exclusions, now: number) {
  const listens = new Set(s.listens.map(l => l.pid + ':' + l.localPort));
  const direct = new Set(exclude.direct.map(d => [d.localPort, ip(d.remoteAddress), d.remotePort].join('|')));
  const pending = new Set(exclude.pending?.map(d => ip(d.remoteAddress) + '|' + d.remotePort));
  const found = new Map<string, ProxyLeakEvent>();
  for (const c of s.conns) {
    const { pid, localPort, remotePort, state } = c;
    const p = tree.get(pid);
    if (!p || p.root?.direct || exclude.kernel.includes(pid) || !['ESTABLISHED', 'SYN_SENT'].includes(state)) continue;
    if (listens.has(pid + ':' + localPort)) continue;
    const remote = ip(c.remoteAddress);
    if (/^127\./.test(remote) || ['0.0.0.0', '::', '::1'].includes(remote) || exclude.matcher.match(remote)) continue;
    if (remotePort === exclude.port && exclude.upstream.includes(remote)) continue;
    if (direct.has([localPort, remote, remotePort].join('|'))) continue;
    if (pid === exclude.selfPid && pending.has(remote + '|' + remotePort)) continue;
    const host = exclude.hostFor?.(remote);
    if (host && exclude.matcher.match(host)) continue;
    const id = [pid, p.startTime, p.name, remote, remotePort].join('|');
    found.set(id, { ...(host ? { host, hostSource: 'dns-cache' as const } : {}),
      kind: p.root?.kind, backend: p.root?.backend, cmd: p.root?.cmd?.slice(0, 200),
      id, pid, name: p.name, chain: p.chain, remote, remotePort, state, firstAt: now, lastAt: now, count: 1 });
  }
  return [...found.values()];
}
