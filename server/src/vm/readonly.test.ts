import { link as hardlink, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkView, readCommand, serveRead, type IsolatedProject, type ReadCommand } from './readonly.ts';
import { junction, memoryLink, tempDir, waitFor } from './testkit.ts';

const ROOT = '/mnt/f/proj';

describe('只读代跑命令白名单', () => {
  it('构造受限的 git status/diff 参数和清空继承配置的环境', () => {
    const status = readCommand({ tool: 'git', args: ['status', '-s', '--', 'src', '.'], cwd: ROOT });
    expect(status.command.tool).toBe('git');
    expect(status.command.env).toEqual({
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL', GIT_ATTR_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1',
      GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C.UTF-8',
    });
    const args = status.command.args;
    expect(args.slice(0, 4)).toEqual(['--no-pager', '--no-replace-objects', '--literal-pathspecs', '-c']);
    expect(args).toContain('core.hooksPath=NUL');
    expect(args).toContain('core.fsmonitor=false');
    expect(args).toContain('protocol.allow=never');
    expect(args).toContain('submodule.recurse=false');
    expect(args).toContain('core.pager=');
    expect(args).toContain('core.attributesFile=NUL');
    expect(args).toContain('core.excludesFile=NUL');
    expect(args).toContain('maintenance.auto=false');
    expect(args).toContain('gc.auto=0');
    expect(args.slice(-6)).toEqual(['status', '--ignore-submodules=all', '-s', '--', 'src', '.']);
    // 绝对路径在 cwd 内才转为相对路径；'.' 原样。
    expect(args.at(-2)).toBe('src');
    expect(readCommand({ tool: 'git', args: ['status', ROOT + '/src/a.ts'], cwd: ROOT }).command.args.slice(-2))
      .toEqual(['--', 'src/a.ts']);
    expect(readCommand({ tool: 'git', args: ['status', ROOT], cwd: ROOT }).command.args.slice(-2))
      .toEqual(['--', '.']);

    const diff = readCommand({ tool: 'git', args: ['diff', '--stat', '--', 'src/a.ts'], cwd: ROOT }).command.args;
    expect(diff).toContain('--no-ext-diff');
    expect(diff).toContain('--no-textconv');
    expect(diff.slice(-5)).toEqual(['--no-ext-diff', '--no-textconv', '--stat', '--', 'src/a.ts']);
    expect(diff.slice(-7, -3)).toEqual(['diff', '--ignore-submodules=all', '--no-ext-diff', '--no-textconv']);
    expect(diff[0]).toBe('--no-pager');
  });

  it('构造受限的 rg 参数，只允许白名单 flag 和两种 glob', () => {
    const result = readCommand({
      tool: 'rg', cwd: ROOT, args: ['-n', '-i', '-g', '!.git', '--glob', '!node_modules', 'foo', ROOT + '/src'],
    });
    expect(result.cwd).toBe(ROOT);
    expect(result.command.env).toEqual({ LC_ALL: 'C.UTF-8' });
    expect(result.command.args).toEqual([
      '--no-config', '--no-follow', '--no-ignore-parent', '--no-ignore-global', '--path-separator', '/',
      '-n', '-i', '-g', '!.git', '--glob', '!node_modules', '--', 'foo', 'src',
    ]);
    const files = readCommand({ tool: 'rg', cwd: ROOT, args: ['--files', '-l'] });
    expect(files.command.args.slice(-2)).toEqual(['--', '.']);
    expect(files.command.args).toContain('--files');
    const dash = readCommand({ tool: 'rg', cwd: ROOT, args: ['--', 'foo', 'a.ts'] });
    expect(dash.command.args.slice(-3)).toEqual(['--', 'foo', 'a.ts']);
  });

  it('拒绝畸形请求、越界路径和未知工具', () => {
    const bad: unknown[] = [
      null, undefined, 'rg', [], { tool: 'rg', args: ['x'], cwd: 'relative' },
      { tool: 'rg', args: ['x'], cwd: '/mnt/f/../x' }, { tool: 'rg', args: ['x'], cwd: '/mnt/f/proj/' },
      { tool: 'rg', args: ['x'], cwd: '/mnt/f/pro\nj' }, { tool: 'rg', args: ['x'], cwd: '/mnt/f/proj\\x' },
      { tool: 'rg', args: 'foo', cwd: ROOT }, { tool: 'rg', args: [1], cwd: ROOT },
      { tool: 'rg', args: ['x\0'], cwd: ROOT }, { tool: 'rg', args: ['x\ny'], cwd: ROOT },
      { tool: 'rg', args: Array(25).fill('x'), cwd: ROOT },
      { tool: 'rg', args: ['x'.repeat(513)], cwd: ROOT },
      { tool: 'ls', args: ['x'], cwd: ROOT }, { tool: 'rg', args: [], cwd: ROOT },
      { tool: 'rg', args: ['x', '../secret'], cwd: ROOT },
      { tool: 'rg', args: ['x', 'a/../../secret'], cwd: ROOT },
      { tool: 'rg', args: ['x', '/etc/passwd'], cwd: ROOT },
      { tool: 'rg', args: ['x', 'C:/Windows'], cwd: ROOT },
      { tool: 'rg', args: ['x', 'a\\b'], cwd: ROOT },
      { tool: 'rg', args: ['x', 'a/./b'], cwd: ROOT },
      { tool: 'rg', args: ['x', 'a//b'], cwd: ROOT },
      { tool: 'rg', args: ['x', 'a/'], cwd: ROOT },
      { tool: 'rg', args: ['x', '.hidden'], cwd: ROOT },
      { tool: 'rg', args: ['x', 'con.txt'], cwd: ROOT },
      { tool: 'rg', args: ['x', 'nul'], cwd: ROOT },
      { tool: 'rg', args: ['x', ROOT + '2/a'], cwd: ROOT },
      { tool: 'rg', args: ['x', ROOT + '/../a'], cwd: ROOT },
      { tool: 'git', args: ['status', '../x'], cwd: ROOT },
      { tool: 'git', args: ['status', ROOT + '2/x'], cwd: ROOT },
      { tool: 'git', args: ['status', 'C:/Windows'], cwd: ROOT },
    ];
    for (const raw of bad) {
      expect(() => readCommand(raw), JSON.stringify(raw)).toThrowError(expect.objectContaining({ message: '只读代跑拒绝该请求' }));
    }
  });

  it('拒绝代跑之外的 git 子命令和危险参数', () => {
    const bad: unknown[] = [
      { tool: 'git', args: [], cwd: ROOT },
      ...['fetch', 'push', 'pull', 'clone', 'remote', 'log', 'show', 'config', 'rev-parse', 'submodule']
        .map(op => ({ tool: 'git', args: [op], cwd: ROOT })),
      { tool: 'git', args: ['status', '--exec=x'], cwd: ROOT },
      { tool: 'git', args: ['status', '-sb'], cwd: ROOT },
      { tool: 'git', args: ['status', '--ignore-submodules=all'], cwd: ROOT },
      { tool: 'git', args: ['diff', '--ext-diff'], cwd: ROOT },
      { tool: 'git', args: ['diff', '--textconv'], cwd: ROOT },
      { tool: 'git', args: ['diff', '--no-index'], cwd: ROOT },
      { tool: 'git', args: ['diff', '--output=x.patch'], cwd: ROOT },
      { tool: 'git', args: ['diff', '-c', 'core.pager=cat'], cwd: ROOT },
      { tool: 'git', args: ['diff', '--config-env=core.pager=EVIL'], cwd: ROOT },
      { tool: 'git', args: ['diff', '--', '--output=x'], cwd: ROOT },
      { tool: 'git', args: ['status', '--', '--', 'src'], cwd: ROOT },
    ];
    for (const raw of bad) {
      expect(() => readCommand(raw), JSON.stringify(raw)).toThrowError(expect.objectContaining({ message: '只读代跑拒绝该请求' }));
    }
  });

  it('拒绝 rg 的非白名单 flag、glob 和参数注入', () => {
    const bad: string[][] = [
      ['-e', 'foo'], ['-c'], ['-L'], ['-M', '10'], ['--pre', 'x'], ['--pre-glob', '*.x'],
      ['--config-path', 'x'], ['--type', 'ts'], ['--type-add', 'x:*.x'], ['--ignore-file', 'x'],
      ['--robots'], ['--debug'], ['--engine', 'auto'], ['--iglob', '!.git'], ['-g', '*.ts'],
      ['-g', '!.git', '-g', '*.ts'], ['-g'], ['--glob'], ['--glob=!.git'],
      ['--hidden=yes'], ['-n', '-foo'], ['-n', '@foo'], ['-n', ''],
      ['-n', 'foo', '--', '-bar'], ['-n', 'foo', '--', '@bar'],
    ];
    for (const args of bad) {
      expect(() => readCommand({ tool: 'rg', args, cwd: ROOT }), JSON.stringify(args))
        .toThrowError(expect.objectContaining({ message: '只读代跑拒绝该请求' }));
    }
  });
});

async function gitRepo(extra?: (root: string) => Promise<void>) {
  const dir = await tempDir('cosyee-view-');
  await mkdir(join(dir.path, '.git', 'objects'), { recursive: true });
  await writeFile(join(dir.path, '.git', 'config'), [
    '[core]', 'repositoryformatversion = 0', 'bare = false', 'filemode = true', 'logallrefupdates = true',
    '[remote "origin"]', 'url = C:/dev/project', 'fetch = +refs/heads/*:refs/remotes/origin/*',
    '[branch "main"]', 'remote = origin', 'merge = refs/heads/main', '',
  ].join('\n'));
  await extra?.(dir.path);
  return dir;
}

async function checkConfig(text: string, ok: boolean) {
  const dir = await gitRepo(async root => writeFile(join(root, '.git', 'config'), text));
  try {
    if (ok) await expect(checkView(dir.path, true)).resolves.toBeUndefined();
    else await expect(checkView(dir.path, true)).rejects.toThrow();
  } finally { await dir.remove(); }
}

describe('冻结视图纵深校验', () => {
  it('接受普通目录和受限 git 配置', async () => {
    const plain = await tempDir('cosyee-view-');
    try {
      await expect(checkView(plain.path, false)).resolves.toBeUndefined();
      await mkdir(join(plain.path, '.git'));
      await expect(checkView(plain.path, true)).rejects.toThrow();
    } finally { await plain.remove(); }
    const repo = await gitRepo();
    try { await expect(checkView(repo.path, true)).resolves.toBeUndefined(); } finally { await repo.remove(); }
  });

  it('拒绝外部配置 include/filter/diff/alias/hooks、未知 core 键和越界 remote/branch', async () => {
    const bad = [
      '[core]\nrepositoryformatversion = 0\nhooksPath = C:/hooks\n',
      '[core]\nrepositoryformatversion = 0\nfsmonitor = C:/evil.exe\n',
      '[core]\nrepositoryformatversion = 0\nsshCommand = C:/ssh.exe\n',
      '[core]\nrepositoryformatversion = 0\n[core "x"]\nfoo = bar\n',
      '[core]\nrepositoryformatversion = 0\n[diff "x"]\ntextconv = C:/evil.exe\n',
      '[core]\nrepositoryformatversion = 0\n[filter "lfs"]\nprocess = C:/evil.exe\n',
      '[core]\nrepositoryformatversion = 0\n[include]\npath = C:/evil.gitconfig\n',
      '[core]\nrepositoryformatversion = 0\n[includeIf "gitdir:C:/"]\npath = C:/evil\n',
      '[core]\nrepositoryformatversion = 0\n[alias]\nst = status\n',
      '[core]\nrepositoryformatversion = 0\n[remote "origin"]\nurl = https://example.invalid/repo\n',
      '[core]\nrepositoryformatversion = 0\n[remote "origin"]\nurl = //server/share/repo\n',
      '[core]\nrepositoryformatversion = 0\n[remote "origin"]\nurl = C:/repo\nproxy = http://x\n',
      '[core]\nrepositoryformatversion = 0\n[remote "origin"]\nfetch = +refs/heads/*:refs/remotes/upstream/*\n',
      '[core]\nrepositoryformatversion = 0\n[remote "upstream"]\nurl = C:/repo\n',
      '[core]\nrepositoryformatversion = 0\n[branch "main"]\nremote = upstream\n',
      '[core]\nrepositoryformatversion = 0\n[branch "main"]\nmerge = refs/tags/main\n',
      '[core]\nrepositoryformatversion = 1\n',
      '[core]\nrepositoryformatversion = 0\n' + 'x = ' + 'a'.repeat(33000) + '\n',
    ];
    for (const text of bad) await checkConfig(text, false);
    for (const text of [
      '[core]\nrepositoryformatversion = 0\nbare = false\n',
      '[core]\nrepositoryformatversion = 0\nfilemode = true\nsymlinks = false\nautocrlf = true\n',
      '[core]\nrepositoryformatversion = 0\n[remote "origin"]\nurl = C:/ok/repo\nfetch = +refs/heads/*:refs/remotes/origin/*\n',
      '[core]\nrepositoryformatversion = 0\n[branch "feature/x"]\nremote = origin\nmerge = refs/heads/feature/x\n',
    ]) await checkConfig(text, true);
  });

  it('拒绝符号链接/联接点、硬链接、alternates/grafts/modules 等外部 Git 配置入口', async () => {
    const cases = [
      async (root: string) => writeFile(join(root, '.git', 'commondir'), '../x\n'),
      async (root: string) => writeFile(join(root, '.git', 'config.worktree'), '[core]\n'),
      async (root: string) => {
        await mkdir(join(root, '.git', 'objects', 'info'), { recursive: true });
        await writeFile(join(root, '.git', 'objects', 'info', 'alternates'), 'C:/other/.git/objects\n');
      },
      async (root: string) => {
        await mkdir(join(root, '.git', 'objects', 'info'), { recursive: true });
        await writeFile(join(root, '.git', 'objects', 'info', 'http-alternates'), 'https://example.invalid\n');
      },
      async (root: string) => {
        await mkdir(join(root, '.git', 'info'), { recursive: true });
        await writeFile(join(root, '.git', 'info', 'grafts'), 'x\n');
      },
      async (root: string) => mkdir(join(root, '.git', 'modules')),
      async (root: string) => writeFile(join(root, '.gitmodules'), '[submodule "x"]\n'),
    ];
    for (const extra of cases) {
      const repo = await gitRepo(extra);
      try { await expect(checkView(repo.path, true)).rejects.toThrow(); } finally { await repo.remove(); }
    }

    const config = await tempDir('cosyee-hard-');
    const repo2 = await gitRepo();
    try {
      await writeFile(join(config.path, 'config'), '[core]\nrepositoryformatversion = 0\n');
      const { rm } = await import('node:fs/promises');
      await rm(join(repo2.path, '.git', 'config'));
      await hardlink(join(config.path, 'config'), join(repo2.path, '.git', 'config'));
      await expect(checkView(repo2.path, true)).rejects.toThrow();
    } finally {
      await repo2.remove();
      await config.remove();
    }

    // config 是指向目录的联接点：lstat 必须拒绝。
    const repoJunction = await gitRepo();
    try {
      const target = await tempDir('cosyee-junction-target-');
      try {
        const { rm } = await import('node:fs/promises');
        await rm(join(repoJunction.path, '.git', 'config'));
        const remove = await junction(target.path, join(repoJunction.path, '.git', 'config'));
        try { await expect(checkView(repoJunction.path, true)).rejects.toThrow(); } finally { await remove(); }
      } finally { await target.remove(); }
    } finally { await repoJunction.remove(); }

    // .git 与 .git/objects 的联接点必须在 realpath/lstat 层被拒绝。
    for (const at of ['.git', '.git/objects']) {
      const repo2 = await gitRepo();
      const target = await tempDir('cosyee-junction-target-');
      try {
        const linkPath = join(repo2.path, at);
        const { rm } = await import('node:fs/promises');
        await rm(linkPath, { recursive: true, force: true });
        const remove = await junction(target.path, linkPath);
        try { await expect(checkView(repo2.path, true)).rejects.toThrow(); } finally { await remove(); }
      } finally {
        await target.remove();
        await repo2.remove();
      }
    }

    // 视图根目录本身是联接点也要拒绝。
    const repoRoot = await gitRepo();
    const linkParent = await tempDir('cosyee-junction-link-');
    try {
      const remove = await junction(repoRoot.path, join(linkParent.path, 'view'));
      try { await expect(checkView(join(linkParent.path, 'view'), false)).rejects.toThrow(); } finally { await remove(); }
    } finally {
      await linkParent.remove();
      await repoRoot.remove();
    }
  });
});

interface ProjectOptions {
  root?: string;
  acquire?: () => Promise<void>;
  run?: (command: ReadCommand, signal: AbortSignal, write: (fd: 1 | 2, data: Buffer) => Promise<void>) => Promise<number>;
}

function fakeProject(options: ProjectOptions = {}) {
  const state = { acquires: 0, releases: 0, closed: 0, commands: [] as ReadCommand[], signals: [] as AbortSignal[] };
  const project: IsolatedProject = {
    async acquire(signal) {
      state.acquires++;
      state.signals.push(signal);
      await options.acquire?.();
      if (options.root === '') throw new Error('acquire 失败');
      return {
        root: options.root ?? '',
        async run(command, sig, write) {
          state.commands.push(command);
          if (options.run) return options.run(command, sig, write);
          await write(1, Buffer.from('hello'));
          return 0;
        },
        async release() { state.releases++; },
      };
    },
    async close() { state.closed++; },
  };
  return { project, state };
}

function frames(data: Buffer) {
  const result: { kind: number; data: Buffer; value?: number }[] = [];
  let offset = 0;
  while (offset + 5 <= data.length) {
    const kind = data[offset];
    const field = data.readUInt32BE(offset + 1);
    if (kind === 1 || kind === 2) {
      if (offset + 5 + field > data.length) break;
      result.push({ kind, data: data.subarray(offset + 5, offset + 5 + field) });
      offset += 5 + field;
    } else {
      result.push({ kind, data: Buffer.alloc(0), value: field });
      offset += 5;
    }
  }
  return { result, rest: data.subarray(offset) };
}

async function runRead(link: ReturnType<typeof memoryLink>['a'], meta: unknown) {
  const stream = await link.openStream('vm.read', meta);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

describe('vm.read 字节流与回退帧', () => {
  it('按 24KiB 分块输出 stdout/stderr 并写退出码，释放视图', async () => {
    const dir = await tempDir('cosyee-read-');
    const links = memoryLink();
    const payload = Buffer.alloc(30000, 'a');
    const { project, state } = fakeProject({
      root: dir.path,
      run: async (_command, _signal, write) => {
        await write(1, payload);
        await write(2, Buffer.from('err'));
        return 3;
      },
    });
    const off = serveRead(links.b, new Map([['/mnt/f/proj', project]]));
    try {
      const output = await runRead(links.a, { tool: 'rg', args: ['foo'], cwd: '/mnt/f/proj' });
      const { result, rest } = frames(output);
      expect(rest.length).toBe(0);
      expect(result.map(f => f.kind)).toEqual([1, 1, 2, 3]);
      expect(result[0].data.length).toBe(24576);
      expect(result[1].data.length).toBe(30000 - 24576);
      expect(Buffer.concat([result[0].data, result[1].data])).toEqual(payload);
      expect(result[2].data.toString()).toBe('err');
      expect(result[3].value).toBe(3);
      expect(output.subarray(output.length - 5)).toEqual(Buffer.from([3, 0, 0, 0, 3]));
      expect(state.acquires).toBe(1);
      expect(state.releases).toBe(1);
      expect(state.commands[0].args).toContain('foo');
    } finally { off(); await dir.remove(); }
  });

  it('未开始输出前失败回退原生（frame 0），已开始后失败退出 125', async () => {
    const dir = await tempDir('cosyee-read-');
    const links = memoryLink();
    let failAcquire = true;
    let partial = false;
    const { project, state } = fakeProject({
      root: dir.path,
      acquire: async () => { if (failAcquire) throw new Error('acquire 失败'); },
      run: async (_command, _signal, write) => {
        if (partial) {
          await write(1, Buffer.from('part'));
          throw new Error('worker 失败');
        }
        return 0;
      },
    });
    const off = serveRead(links.b, new Map([['/mnt/f/proj', project]]));
    try {
      const fallback = await runRead(links.a, { tool: 'rg', args: ['foo'], cwd: '/mnt/f/proj' });
      expect([...fallback]).toEqual([0, 0, 0, 0, 0]);
      failAcquire = false;
      const invalid = await runRead(links.a, { tool: 'git', args: ['fetch'], cwd: '/mnt/f/proj' });
      expect([...invalid]).toEqual([0, 0, 0, 0, 0]);
      const outside = await runRead(links.a, { tool: 'rg', args: ['foo', '../x'], cwd: '/mnt/f/proj' });
      expect([...outside]).toEqual([0, 0, 0, 0, 0]);
      expect(state.acquires).toBe(1); // fetch/越界在 acquire 之前被拒绝
      partial = true;
      const partialOutput = await runRead(links.a, { tool: 'rg', args: ['foo'], cwd: '/mnt/f/proj' });
      const { result } = frames(partialOutput);
      expect(result.map(f => f.kind)).toEqual([1, 3]);
      expect(result[0].data.toString()).toBe('part');
      expect(result[1].value).toBe(125);
      expect(partialOutput.subarray(partialOutput.length - 5)).toEqual(Buffer.from([3, 0, 0, 0, 125]));
      expect(state.releases).toBe(1);
      expect(state.acquires).toBe(2);
    } finally { off(); await dir.remove(); }
  });

  it('视图校验失败也回退，并释放已获取的视图', async () => {
    const notDir = await tempDir('cosyee-read-');
    const links = memoryLink();
    const { project, state } = fakeProject({ root: join(notDir.path, 'missing') });
    const off = serveRead(links.b, new Map([['/mnt/f/proj', project]]));
    try {
      const output = await runRead(links.a, { tool: 'rg', args: ['foo'], cwd: '/mnt/f/proj' });
      expect([...output]).toEqual([0, 0, 0, 0, 0]);
      expect(state.acquires).toBe(1);
      expect(state.releases).toBe(1);
    } finally { off(); await notDir.remove(); }
  });

  it('取消传播到视图并在并发超限时丢弃新流', async () => {
    const dir = await tempDir('cosyee-read-');
    const links = memoryLink();
    let started = 0;
    let releases = 0;
    const project: IsolatedProject = {
      async acquire(signal) {
        return {
          root: dir.path,
          async run(_command, sig) {
            started++;
            await new Promise<void>((resolve, reject) => {
              sig.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            });
            return 0;
          },
          async release() { releases++; },
        };
      },
      async close() {},
    };
    const off = serveRead(links.b, new Map([['/mnt/f/proj', project]]));
    try {
      const streams = await Promise.all([0, 1, 2, 3].map(() => links.a.openStream('vm.read', {
        tool: 'rg', args: ['foo'], cwd: '/mnt/f/proj',
      })));
      await waitFor(() => started === 4);
      const fifth = await links.a.openStream('vm.read', { tool: 'rg', args: ['foo'], cwd: '/mnt/f/proj' });
      fifth.on('error', () => {});
      await waitFor(() => fifth.destroyed || fifth.readableEnded);
      expect(started).toBe(4);
      // 关闭第一条流应中止其对端信号，释放并发槽位。
      streams[0].destroy();
      await waitFor(() => releases >= 1);
      // 其余流在测试结束时由 off() 中止。
      expect(started).toBe(4);
    } finally { off(); await dir.remove(); }
  });
});
