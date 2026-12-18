import { once } from 'node:events';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import type { Link } from '../engine/contract.ts';

export interface ReadCommand {
  tool: 'rg' | 'git';
  args: string[];
  env: Record<string, string>;
}

/**
 * A trusted OS broker must pin the authorized root at grant time. Each acquire
 * must expose a fresh, immutable view with no links, reparse points, device or
 * network paths (including .git). Pinning must outlive the last read. The
 * worker can read only that view and trusted binaries. No writes, sockets,
 * children or inherited handles. A watch event or a realpath is never a grant.
 */
export interface IsolatedProject {
  acquire(signal: AbortSignal): Promise<{
    root: string;
    run(command: ReadCommand, signal: AbortSignal,
        write: (fd: 1 | 2, data: Buffer) => Promise<void>): Promise<number>;
    release(): Promise<void>;
  }>;
  close(): Promise<void>;
}

function requireSafe(ok: unknown): asserts ok {
  if (!ok) throw Error('只读代跑拒绝该请求');
}

const safePart = (s: string) => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(s) && !s.endsWith('.')
  && !/^(con|aux|prn|nul|com\d|lpt\d)(\.|$)/i.test(s);

const gitFlags: Record<string, Set<string>> = {
  status: new Set(['-s', '--short', '-b', '--branch', '--porcelain', '--porcelain=v1', '--porcelain=v2', '-z', '-uno']),
  diff: new Set(['--stat', '--name-only', '--name-status', '--no-color', '--numstat', '--shortstat', '--check', '-z']),
};
const rgFlags = new Set(['-l', '-n', '-i', '-F', '-S', '--line-number', '--files-with-matches', '--files',
  '--hidden', '--no-ignore', '--no-config', '--json', '--count', '--no-heading', '--color=never']);

export function readCommand(raw: unknown) {
  requireSafe(!!raw && typeof raw === 'object');
  const { tool, args, cwd } = raw as { tool: string; args: string[]; cwd: string };
  requireSafe(typeof cwd === 'string' && cwd.startsWith('/') && cwd.length <= 1024
    && !/[\x00-\x1f\\]/.test(cwd) && !cwd.split('/').slice(1).some(part => !part || part === '.' || part === '..')
    && Array.isArray(args) && args.length <= 24
    && args.every(a => typeof a === 'string' && a.length <= 512 && !/[\x00-\x1f]/.test(a)));
  const paths = (list: string[]) => list.map(path => {
    if (path === '.' || path === cwd) return '.';
    const rel = path.startsWith(cwd + '/') ? path.slice(cwd.length + 1) : path;
    requireSafe(rel.split('/').every(safePart));
    return rel;
  });
  let command: ReadCommand;
  if (tool === 'git') {
    const [op, ...rest] = args;
    requireSafe(op === 'status' || op === 'diff');
    const sep = rest.indexOf('--');
    const head = sep < 0 ? rest : rest.slice(0, sep);
    const flags: string[] = [];
    const positional: string[] = [];
    for (const token of head) {
      if (token.startsWith('-')) {
        requireSafe(gitFlags[op].has(token));
        flags.push(token);
      } else positional.push(token);
    }
    const controls = ['core.hooksPath=NUL', 'core.fsmonitor=false', 'core.pager=', 'core.attributesFile=NUL',
      'core.excludesFile=NUL', 'protocol.allow=never', 'submodule.recurse=false', 'maintenance.auto=false', 'gc.auto=0'];
    command = {
      tool, env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL', GIT_ATTR_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C.UTF-8' },
      args: ['--no-pager', '--no-replace-objects', '--literal-pathspecs', ...controls.flatMap(c => ['-c', c]), op,
        '--ignore-submodules=all', ...(op === 'diff' ? ['--no-ext-diff', '--no-textconv'] : []),
        ...flags, '--', ...paths([...(sep < 0 ? [] : rest.slice(sep + 1)), ...positional])],
    };
  } else {
    requireSafe(tool === 'rg');
    const flags: string[] = [];
    let i = 0;
    while (args[i]?.startsWith('-')) {
      const flag = args[i++];
      if (flag === '--') break;
      if (flag === '-g' || flag === '--glob') {
        requireSafe(['!.git', '!node_modules'].includes(args[i]));
        flags.push(flag, args[i++]);
      } else {
        requireSafe(rgFlags.has(flag));
        flags.push(flag);
      }
    }
    const pattern = flags.includes('--files') ? [] : [args[i++]];
    requireSafe(pattern.every(p => p && !/^[-@]/.test(p)));
    const input = paths(args.slice(i));
    command = { tool, env: { LC_ALL: 'C.UTF-8' }, args: ['--no-config', '--no-follow', '--no-ignore-parent',
      '--no-ignore-global', '--path-separator', '/', ...flags, '--', ...pattern, ...(input.length ? input : ['.'])] };
  }
  return { command, cwd };
}

async function validate(path: string, file = false) {
  const info = await lstat(path);
  requireSafe(!info.isSymbolicLink() && (file ? info.isFile() && info.nlink === 1 : info.isDirectory())
    && resolve(await realpath(path)) === resolve(path));
}

/** Defense in depth on a broker-owned frozen view, never on the live project. */
export async function checkView(root: string, git: boolean) {
  await validate(root);
  if (!git) return;
  const dir = join(root, '.git');
  await validate(dir);
  await validate(join(dir, 'objects'));
  for (const file of ['commondir', 'config.worktree', 'objects/info/alternates', 'objects/info/http-alternates',
    'info/grafts', 'modules', '../.gitmodules']) {
    const exists = await lstat(join(dir, file)).catch(e => {
      if (e.code !== 'ENOENT') throw e;
      return null;
    });
    requireSafe(!exists);
  }
  const config = join(dir, 'config');
  await validate(config, true);
  const handle = await open(config, 'r');
  try {
    requireSafe((await handle.stat()).size <= 32768);
    const lines = (await handle.readFile('utf8')).split(/\r?\n/);
    let section = '';
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      if (line === '[core]') section = 'core';
      else if (/^\[remote "origin"\]$/.test(line)) section = 'remote';
      else if (/^\[branch "[a-zA-Z0-9_.\/-]+"\]$/.test(line)) section = 'branch';
      else if (section === 'core') requireSafe(/^(repositoryformatversion\s*=\s*0|bare\s*=\s*false|(filemode|logallrefupdates|symlinks|ignorecase|autocrlf)\s*=\s*(true|false))$/i.test(line));
      else if (section === 'remote') requireSafe(/^(url\s*=\s*[A-Za-z]:\/[a-zA-Z0-9_.\/-]+|fetch\s*=\s*\+refs\/heads\/\*:refs\/remotes\/origin\/\*)$/.test(line));
      else requireSafe(section === 'branch' && /^(remote\s*=\s*origin|merge\s*=\s*refs\/heads\/[a-zA-Z0-9_.\/-]+)$/.test(line));
    }
  } finally { await handle.close(); }
}

export function serveRead(link: Link, projects: Map<string, IsolatedProject>) {
  const pending = new Set<AbortController>();
  const off = link.onStream('vm.read', (stream, meta) => {
    if (pending.size >= 4) { stream.destroy(); return; }
    stream.resume();
    const abort = new AbortController();
    pending.add(abort);
    stream.on('error', () => abort.abort());
    stream.once('close', () => abort.abort());
    const timer = setTimeout(() => abort.abort(), 30_000);
    void dispatch(stream, meta, projects, abort.signal).catch(() => stream.destroy()).finally(() => {
      clearTimeout(timer);
      pending.delete(abort);
    });
  });
  return () => { off(); pending.forEach(c => c.abort()); };
}

async function dispatch(stream: Duplex, meta: unknown, projects: Map<string, IsolatedProject>, signal: AbortSignal) {
  let started = false;
  const frame = (kind: number, value: number) => {
    const header = Buffer.alloc(5);
    header[0] = kind;
    header.writeUInt32BE(value, 1);
    return header;
  };
  try {
    const { command, cwd } = readCommand(meta);
    const project = projects.get(cwd);
    requireSafe(project);
    const view = await project.acquire(signal);
    try {
      await checkView(view.root, command.tool === 'git');
      signal.throwIfAborted();
      const code = await view.run(command, signal, async (fd, data) => {
        for (let i = 0; i < data.length; i += 24576) {
          signal.throwIfAborted();
          started = true;
          const part = data.subarray(i, i + 24576);
          if (!stream.write(Buffer.concat([frame(fd, part.length), part]))) await once(stream, 'drain', { signal });
        }
      });
      requireSafe(Number.isInteger(code) && code >= 0 && code <= 255);
      stream.end(frame(3, code));
    } finally { await view.release(); }
  } catch {
    if (!stream.destroyed && !stream.writableEnded) stream.end(started ? frame(3, 125) : frame(0, 0));
  }
}
