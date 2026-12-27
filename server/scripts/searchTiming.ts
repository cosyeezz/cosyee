// 只计已建库的 S3 回退场景。调用方负责实测挂载和工作量，不能用计划挂载值代替回执。
type Tool = 'git' | 'rg';
type Side = 'host' | 'vm';

export interface SearchFixture {
  host: string;
  guest: string; // drvfs.toGuest(host)
  git: string;
  rg: string;
}

interface SearchMount {
  host: string;
  guest: string;
  fs: string;
  mode: string;
  accelerate: boolean;
  uid: number;
  gid: number;
  hostFiles: number;
  vmFiles: number;
}

export interface SearchCommand {
  tool: Tool;
  via: 'execFile' | 'client.spawn';
  file: string;
  cwd: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
}

interface SearchOutput {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface SearchRunner {
  now(): number;
  open(): Promise<SearchMount>;
  run(command: SearchCommand): Promise<SearchOutput>;
  close(): Promise<void>; // 包括 open 部分失败的情况
}

const files = 40 * 40;
const samples = 7;
const hits = Array.from({ length: 20 }, (_, i) => 'd' + 2 * i + '/f0.txt').sort();
const maxListing = hits.reduce((sum, hit) => sum + hit.length + 4, 0); // 可带 ./ 和 CRLF
const gitArgs = Object.freeze(['status', '--porcelain=v1']);
const rgArgs = Object.freeze(['-l', '--no-config', '--hidden', '-g', '!.git', '-g', '!node_modules',
  '--path-separator', '/', 'needle', '.']);

function command(repo: SearchFixture, tool: Tool, side: Side): SearchCommand {
  const host = side === 'host';
  const env: Record<string, string> = tool === 'git' ? { GIT_OPTIONAL_LOCKS: '0' } : {};
  return Object.freeze({
    tool, via: host ? 'execFile' : 'client.spawn',
    file: host ? repo[tool] : '/usr/bin/' + tool,
    cwd: host ? repo.host : repo.guest,
    args: tool === 'git' ? gitArgs : rgArgs,
    env: Object.freeze(env),
  });
}

function checkMount(repo: SearchFixture, mount: SearchMount) {
  const validId = (id: number) => Number.isInteger(id) && id >= 1001 && id <= 1253;
  if (mount.fs !== 'drvfs' || mount.mode !== 'rw' || mount.accelerate !== false ||
      mount.host !== repo.host || mount.guest !== repo.guest || !validId(mount.uid) || !validId(mount.gid))
    throw new Error('S3 原生挂载与夹具不符');
  if (mount.hostFiles !== files || mount.vmFiles !== files)
    throw new Error('两端都需要 1600 个夹具文件');
}

function stdout(cmd: SearchCommand, { code, stderr, stdout: text }: SearchOutput) {
  if (code !== 0 || stderr !== '' || typeof text !== 'string')
    throw new Error(cmd.via + ' ' + cmd.tool + ' 执行失败');
  return text;
}

function checkOutput(tool: Tool, text: string) {
  if (tool === 'git') {
    if (text !== '') throw new Error('性能仓库不是干净状态');
    return;
  }
  if (text.length > maxListing) throw new Error('rg 输出超出夹具上限');
  const paths = text.replace(/\r?\n$/, '').split(/\r?\n/).map(line => line.replace(/^\.\//, '')).sort();
  if (paths.length !== hits.length || paths.some((path, i) => path !== hits[i]))
    throw new Error('rg 命中与夹具不符');
}

function version(tool: Tool, text: string) {
  if (text.length > 4096) throw new Error('版本输出超限');
  const line = text.split(/\r?\n/, 1)[0].trim();
  const pattern = tool === 'git' ? /^git version \d+\.\d+\.\d+\b/ : /^ripgrep \d+\.\d+\.\d+\b/;
  if (!pattern.test(line)) throw new Error(tool + ' 版本无效');
  return line;
}

function elapsed(start: number, end: number) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start)
    throw new Error('时钟无效');
  return end - start;
}

export function searchPercentiles(values: readonly number[]) {
  if (values.length !== samples) throw new Error('需要 7 个热样本');
  const sorted = [...values];
  if (sorted.some(ms => !Number.isFinite(ms) || ms < 0))
    throw new Error('需要 7 个有效的热样本');
  sorted.sort((a, b) => a - b);
  return { p50: sorted[Math.floor(samples / 2)], p95: sorted[Math.ceil(0.95 * samples) - 1] };
}

// 原始分位数独立相除。零耗时或不可表示的比值用 null 标明未测得。
function ratio(vm: number, host: number) {
  if (host <= 0 || vm <= 0) return null;
  const value = vm / host;
  return Number.isFinite(value) && value > 0 ? value : null;
}

// VM 时间含 client.spawn 桥接和进程协议，不能由差值推算 drvfs 或代理的净开销。
export async function measureSearchTiming(repo: SearchFixture, runner: SearchRunner) {
  try {
    if (![repo.host, repo.git, repo.rg].every(path => /^[a-z]:[\\/].+/i.test(path)) ||
        !/^\/[^/]/.test(repo.guest)) throw new Error('需要两端的绝对路径');
    const start = runner.now();
    const mount = await runner.open();
    const openMs = elapsed(start, runner.now());
    checkMount(repo, mount);

    async function time(cmd: SearchCommand) {
      const before = runner.now();
      const result = await runner.run(cmd);
      const ms = elapsed(before, runner.now());
      checkOutput(cmd.tool, stdout(cmd, result));
      return ms;
    }

    const hostGit = command(repo, 'git', 'host');
    const vmGit = command(repo, 'git', 'vm');
    const hostRg = command(repo, 'rg', 'host');
    const vmRg = command(repo, 'rg', 'vm');
    const commands = [hostGit, vmGit, hostRg, vmRg];
    const first: number[] = [];
    for (const cmd of commands) first.push(await time(cmd));

    async function bench(cmd: SearchCommand, firstMs: number) {
      checkOutput(cmd.tool, stdout(cmd, await runner.run(cmd))); // 另预热一次
      const times: number[] = [];
      for (let i = 0; i < samples; i++) times.push(await time(cmd));
      return { command: cmd, firstMs, samples: times, ...searchPercentiles(times) };
    }
    const results: Awaited<ReturnType<typeof bench>>[] = [];
    for (const [i, cmd] of commands.entries()) results.push(await bench(cmd, first[i]));

    // 沿用旧顺序，版本查询不预热首轮，也不进入热样本。
    async function readVersion(cmd: SearchCommand) {
      const probe = { ...cmd, args: ['--version'] };
      return version(cmd.tool, stdout(probe, await runner.run(probe)));
    }
    const hostGitVersion = await readVersion(hostGit);
    const hostRgVersion = await readVersion(hostRg);
    const vmGitVersion = await readVersion(vmGit);
    const vmRgVersion = await readVersion(vmRg);

    function compare(index: number, hostVersion: string, vmVersion: string) {
      const host = { ...results[index], version: hostVersion };
      const vm = { ...results[index + 1], version: vmVersion };
      const p50Ratio = ratio(vm.p50, host.p50);
      const p95Ratio = ratio(vm.p95, host.p95);
      const warnings: string[] = [];
      if (hostVersion !== vmVersion) warnings.push('跨版本，仅作同命令对照');
      if (p50Ratio !== null && p50Ratio > 3) warnings.push('P50 超过宿主 3 倍');
      if (p95Ratio !== null && p95Ratio > 3) warnings.push('P95 超过宿主 3 倍');
      return { host, vm, p50Ratio, p95Ratio, warnings };
    }
    return {
      files, matches: hits.length, samples, mount, openMs,
      gitStatus: compare(0, hostGitVersion, vmGitVersion),
      rg: compare(2, hostRgVersion, vmRgVersion),
    };
  } finally {
    await runner.close();
  }
}
