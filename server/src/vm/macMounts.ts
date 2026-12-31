import { createHash } from 'node:crypto';
import { lstat, mkdir, realpath, rmdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { fault, type SandboxMount } from '../engine/contract.ts';
import { macPaths } from './paths.ts';

export interface MacGrant {
  /** SandboxHost.open key; never reuse another account's mounted tags. */
  key: string;
  mount: SandboxMount;
}

export interface MacMountPlan {
  shares: { tag: string; hostPath: string; readOnly: boolean }[];
  mounts: { key: string; tag: string; guest: string; mode: SandboxMount['mode'] }[];
  revision: string;
  prepare(key: string, mount: SandboxMount, account: boolean): Promise<{
    host: string; guest: string; mode: SandboxMount['mode']; file: false; tag: string;
  }>;
}

const invalid = () => fault('INVALID_ARGUMENT', '不安全的 macOS 共享目录');
const rebuild = () => fault('CONFLICT', '共享目录授权已变化，请排空会话并重建虚拟机');
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fold = (path: string) => path.normalize('NFD').toLowerCase();
const contains = (root: string, path: string) => path === root || path.startsWith(root + '/');
const overlaps = (a: string, b: string) => contains(a, b) || contains(b, a);

function validate(m: SandboxMount, home: string, data: string) {
  const host = fold(macPaths.toGuest(m.host));
  const guest = macPaths.toGuest(m.guest);
  if (!['ro', 'rw'].includes(m.mode) || contains(host, home) || contains(host, data)
    || /^\/(?:private\/)?(?:var\/db|var\/root|etc)(?:\/|$)/.test(host)
    || /\/keychains(?:\/|$)/.test(host)
    || /^\/(?:users(?:\/[^/]+)?|volumes(?:\/[^/]+)?)$/.test(host) || /^\/system(?:\/|$)/.test(host)
    || /^\/(usr|bin|sbin|lib(?:64)?|etc|proc|dev|sys|engine|cli|ipc|start\.json|run)(\/|$)/.test(guest)) throw invalid();
  const accounts = data + '/engine-isolated/accounts';
  const parts = host.startsWith(accounts + '/') ? host.slice(accounts.length + 1).split('/') : [];
  const account = parts.length >= 2;
  if (guest === '/storage' || account) {
    if (!account || m.guest === m.host || (guest === '/storage'
      ? parts.length !== 2 || parts[0] !== 'claude'
      : !guest.startsWith('/home/'))) throw invalid();
  } else {
    if (/^\/users\/[^/]+\/(?:library|\.cosyee|\.claude-accounts|\.codex|\.kiro|\.codebuddy|\.gemini|\.agy|\.ssh|\.gnupg|\.aws|\.config|\.pi|\.dsh)(?:\/|$)/.test(host)) throw invalid();
    const record = /^\/home\/self\/\.claude\/projects\/[^/]+$/.test(guest)
      && m.host.endsWith('/projects/' + guest.split('/').at(-1));
    if (guest !== m.host && !record) throw invalid();
    if (contains(data, host) || ['.cosyee', '.ssh', '.gnupg', '.pi', '.dsh', 'library', '.aws', '.config', '.claude-accounts',
      '.claude-subagents', '.codex', '.kiro', '.codebuddy', '.gemini', '.agy']
      .some(dir => overlaps(host, home + '/' + dir))) throw invalid();
    if (contains(home + '/.claude', host) && !(record && host.startsWith(home + '/.claude/projects/')
      && !host.slice((home + '/.claude/projects/').length).includes('/'))) throw invalid();
  }
  return account;
}

// No file-to-parent promotion. Check each component before creating a missing leaf.
async function inspect(path: string, created?: string[]) {
  let current = '';
  for (const part of path.slice(1).split('/')) {
    current += '/' + part;
    let info = await lstat(current).catch(err => {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      return null;
    });
    if (!info && created) {
      try {
        await mkdir(current, { mode: 0o700 });
        created.push(current);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      info = await lstat(current);
    }
    if (!info?.isDirectory()) throw invalid();
  }
  if (await realpath(path) !== path) throw invalid();
  const info = await lstat(path, { bigint: true });
  if (!info.isDirectory()) throw invalid();
  return `${info.dev}:${info.ino}`;
}

/** 排队阶段只做纯校验，不创建目录；启动时再检查每级目录和文件标识。 */
export function validateMacGrants(grants: readonly MacGrant[], cosyeeHome: string) {
  if (grants.length > 256) throw invalid();
  const home = fold(macPaths.toGuest(homedir()));
  const data = fold(macPaths.toGuest(cosyeeHome));
  const entries = grants.map(({ key, mount }) => {
    if (typeof key !== 'string' || !key.trim() || key.length > 256) throw invalid();
    const account = validate(mount, home, data);
    return { key, host: mount.host, guest: mount.guest, mode: mount.mode, account, create: !!mount.create };
  });
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  entries.sort((a, b) => compare(a.host, b.host) || compare(a.key, b.key) || compare(a.guest, b.guest));
  for (const [i, a] of entries.entries()) {
    for (const b of entries.slice(0, i)) {
      if (a.key === b.key && overlaps(a.guest, b.guest)) throw invalid();
      if (overlaps(fold(a.host), fold(b.host)) && (a.host !== b.host || a.mode !== b.mode || a.account)) throw invalid();
    }
  }
  return entries;
}

/** Build once from trusted account sites + explicit project/resource grants before VM boot. */
export async function planMacMounts(grants: readonly MacGrant[], cosyeeHome: string): Promise<MacMountPlan> {
  const entries = validateMacGrants(grants, cosyeeHome);
  const shares: MacMountPlan['shares'] = [];
  const mounts: MacMountPlan['mounts'] = [];
  const lookup = new Map<string, { host: string; tag: string; account: boolean; mode: SandboxMount['mode'] }>();
  const created: string[] = [];
  try {
    for (const { key, host, guest, mode, account, create } of entries) {
      const identity = await inspect(host, create ? created : undefined);
      const tag = 'cy-' + digest([host, identity, mode]).slice(0, 28);
      if (!shares.some(s => s.tag === tag)) shares.push({ tag, hostPath: host, readOnly: mode === 'ro' });
      mounts.push({ key, tag, guest, mode });
      lookup.set(JSON.stringify([key, guest]), { host, tag, mode, account });
    }
  } catch (err) {
    for (const dir of created.reverse()) await rmdir(dir).catch(() => {});
    throw err;
  }
  for (const item of [...shares, ...mounts]) Object.freeze(item);
  Object.freeze(shares);
  Object.freeze(mounts);
  const plan: MacMountPlan = {
    shares, mounts, revision: digest([shares, mounts]),
    async prepare(key, { host, guest, mode }, account) {
      const grant = lookup.get(JSON.stringify([key, guest]));
      if (!grant || grant.host !== host || grant.mode !== mode || grant.account !== account) throw rebuild();
      const identity = await inspect(host);
      if ('cy-' + digest([host, identity, mode]).slice(0, 28) !== grant.tag) throw rebuild();
      return { host, guest, mode, file: false, tag: grant.tag };
    },
  };
  return Object.freeze(plan);
}

/** A full revision change requires rechecking this sandbox's entire grant set. */
export function sameMacGrants(a: MacMountPlan, b: MacMountPlan, key: string) {
  if (a.revision === b.revision) return true;
  const scope = (plan: MacMountPlan) => {
    const mounts = plan.mounts.filter(m => m.key === key);
    const tags = new Set(mounts.map(m => m.tag));
    return JSON.stringify([mounts, plan.shares.filter(s => tags.has(s.tag))]);
  };
  return scope(a) === scope(b);
}
