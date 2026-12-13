import { execFile } from 'node:child_process';
import { readFile, readdir, readlink } from 'node:fs/promises';
import { promisify } from 'node:util';
import { basename } from 'node:path';
import { endianness } from 'node:os';
import { WindowsSampler } from './windows.js';

export interface Proc { pid: number; ppid: number; name: string; startTime: number }
export interface Snapshot {
  procs: Proc[];
  conns: { pid: number; localAddress: string; localPort: number; remoteAddress: string; remotePort: number; state: string }[];
  listens: { pid: number; localPort: number }[];
}

export function parseStat(stat: string): Proc {
  const end = stat.lastIndexOf(')');
  const fields = stat.slice(end + 2).split(' ');
  return { pid: parseInt(stat), name: stat.slice(stat.indexOf('(') + 1, end), ppid: +fields[1], startTime: +fields[19] };
}

function endpoint(raw: string) {
  const [host, port] = raw.split(':');
  const bytes = Buffer.from(host, 'hex');
  if (endianness() === 'LE') bytes.swap32();
  const address = bytes.length === 4 ? [...bytes].join('.') :
    new URL('http://[' + bytes.toString('hex').match(/..../g)!.join(':') + ']').hostname.slice(1, -1);
  return { address, port: parseInt(port, 16) };
}

export function parseTcp(table: string, owners: Map<string, number[]>): Snapshot {
  const s: Snapshot = { procs: [], conns: [], listens: [] };
  for (const line of table.split('\n')) {
    const cols = line.trim().split(/\s+/);
    for (const pid of owners.get(cols[9]) ?? []) {
      const local = endpoint(cols[1]);
      if (cols[3] === '0A') s.listens.push({ pid, localPort: local.port });
      if (cols[3] !== '01' && cols[3] !== '02') continue;
      const remote = endpoint(cols[2]);
      s.conns.push({ pid, localAddress: local.address, localPort: local.port, remoteAddress: remote.address,
        remotePort: remote.port, state: cols[3] === '01' ? 'ESTABLISHED' : 'SYN_SENT' });
    }
  }
  return s;
}

async function linux(select: (procs: Proc[]) => Iterable<number>) {
  const dirs = (await readdir('/proc')).filter(d => /^\d+$/.test(d));
  const rows = await Promise.all(dirs.map(d => readFile('/proc/' + d + '/stat', 'utf8').then(parseStat, () => null)));
  const procs = rows.filter((p): p is Proc => !!p);
  const owners = new Map<string, number[]>();
  // 仅遍历进程树内的 fd，跳过已退出或无权读取的进程。
  await Promise.all([...select(procs)].map(async pid => {
    const dir = '/proc/' + pid + '/fd/';
    const files = await readdir(dir).catch(() => []);
    await Promise.all(files.map(async file => {
      const inode = /^socket:\[(\d+)\]$/.exec(await readlink(dir + file).catch(() => ''))?.[1];
      if (inode) owners.set(inode, [...(owners.get(inode) ?? []), pid]);
    }));
  }));
  const tcp = await readFile('/proc/net/tcp', 'utf8');
  const tcp6 = await readFile('/proc/net/tcp6', 'utf8').catch(e => {
    if (e.code !== 'ENOENT') throw e;
    return '';
  });
  return { ...parseTcp(tcp + '\n' + tcp6, owners), procs };
}

export function parseMac(ps: string, lsof: string): Snapshot {
  const s: Snapshot = { procs: [], conns: [], listens: [] };
  for (const line of ps.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.+)$/.exec(line);
    if (m) s.procs.push({ pid: +m[1], ppid: +m[2], startTime: Date.parse(m[3]) || 0, name: basename(m[4]) });
  }
  let pid = 0;
  let pair = '';
  for (const line of lsof.split('\n')) {
    if (line.startsWith('p')) pid = +line.slice(1);
    if (line.startsWith('n')) pair = line.slice(1);
    if (!line.startsWith('TST=')) continue;
    const [local, remote] = pair.split('->').map(value => {
      const i = value.lastIndexOf(':');
      return { address: value.slice(0, i).replace(/[\[\]]/g, ''), port: +value.slice(i + 1) };
    });
    const state = line.slice(4);
    if (state === 'LISTEN') s.listens.push({ pid, localPort: local.port });
    else if (remote) s.conns.push({ pid, localAddress: local.address, localPort: local.port,
      remoteAddress: remote.address, remotePort: remote.port, state });
  }
  return s;
}

async function mac() {
  const run = promisify(execFile);
  const opts = { env: { ...process.env, LC_ALL: 'C' }, timeout: 8000, maxBuffer: 16 << 20 };
  const [ps, lsof] = await Promise.all([
    run('/bin/ps', ['-axo', 'pid=,ppid=,lstart=,comm='], opts),
    run('/usr/sbin/lsof', ['-nP', '-iTCP', '-sTCP:ESTABLISHED,SYN_SENT,LISTEN', '-FpcnT'], opts),
  ]);
  return parseMac(ps.stdout, lsof.stdout);
}

export function sampler(select: (procs: Proc[]) => Iterable<number> = procs => procs.map(p => p.pid)) {
  switch (process.platform) {
    case 'win32': return new WindowsSampler();
    case 'linux': return { snapshot: () => linux(select), killSync() {} };
    case 'darwin': return { snapshot: mac, killSync() {} };
    default: return null;
  }
}
