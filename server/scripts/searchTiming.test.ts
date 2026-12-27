import { strict as assert } from 'node:assert';
import { it } from 'vitest';
import { measureSearchTiming, searchPercentiles, type SearchCommand, type SearchRunner } from './searchTiming.js';

// 仅为请求和回执中的字符串。假 runner 不访问文件、工具或 VM。
const repo = { host: 'X:/perf-repo', guest: '/src/perf-repo', git: 'X:/bin/git.exe', rg: 'X:/bin/rg.exe' };
const git = ['status', '--porcelain=v1'];
const rg = ['-l', '--no-config', '--hidden', '-g', '!.git', '-g', '!node_modules',
  '--path-separator', '/', 'needle', '.'];
const locks = { GIT_OPTIONAL_LOCKS: '0' };
const expected: SearchCommand[] = [
  { tool: 'git', via: 'execFile', file: repo.git, cwd: repo.host, args: git, env: locks },
  { tool: 'git', via: 'client.spawn', file: '/usr/bin/git', cwd: repo.guest, args: git, env: locks },
  { tool: 'rg', via: 'execFile', file: repo.rg, cwd: repo.host, args: rg, env: {} },
  { tool: 'rg', via: 'client.spawn', file: '/usr/bin/rg', cwd: repo.guest, args: rg, env: {} },
];
const listing = [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30, 32, 34, 36, 38]
  .map(i => 'd' + i + '/f0.txt');
const hostListing = listing.map(path => './' + path + '\r\n').join('');
const vmListing = [...listing].reverse().join('\n');
const hot = [
  [5, 1, 2, 9, 3, 4, 6],
  [12, 15, 10, 11, 27 + 1 / 1024, 7, 18],
  [6, 2, 1, 4, 9, 3, 12],
  [20, 17, 11, 14, 13, 12, 25],
];
const versions = ['git version 2.53.0.windows.2\r\n', 'ripgrep 15.0.0\r\nfeatures: a\r\n',
  'git version 2.43.0\n', 'ripgrep 15.0.0\nfeatures: b\n'];

function simulation() {
  const outputs = ['', '', hostListing, vmListing];
  const replies: Awaited<ReturnType<SearchRunner['run']>>[] = [
    ...outputs, ...outputs.flatMap(text => Array<string>(8).fill(text)), ...versions,
  ].map(stdout => ({ code: 0, stderr: '', stdout }));
  const delays = [11, 12, 13, 14, ...hot.flatMap(row => [500, ...row]), 600, 600, 600, 600];
  const mount = { host: repo.host, guest: repo.guest, fs: 'drvfs', mode: 'rw', accelerate: false,
    uid: 1001, gid: 1253, hostFiles: 1600, vmFiles: 1600 };
  const calls: SearchCommand[] = [];
  const state = { clock: 0, busy: false, opened: 0, closed: 0 };
  const runner: SearchRunner = {
    now: () => state.clock,
    async open() {
      state.opened++;
      state.clock += 800;
      return mount;
    },
    async run(cmd) {
      assert.equal(state.busy, false, '命令串行');
      state.busy = true;
      const index = calls.push(cmd) - 1;
      await Promise.resolve();
      state.clock += delays[index];
      state.busy = false;
      const reply = replies[index];
      return {
        code: reply.code, stderr: reply.stderr,
        get stdout() {
          state.clock += 1000; // 模拟取出结果做断言的开销
          return reply.stdout;
        },
      };
    },
    async close() {
      await Promise.resolve();
      state.closed++;
    },
  };
  return { runner, state, mount, calls, replies, delays };
}

async function checkSeries() {
  const fake = simulation();
  const report = await measureSearchTiming(repo, fake.runner);
  assert.deepEqual(fake.calls, [
    ...expected, ...expected.flatMap(cmd => Array<SearchCommand>(8).fill(cmd)),
    ...[0, 2, 1, 3].map(i => ({ ...expected[i], args: ['--version'] })),
  ], '请求顺序、执行路径、参数和显式环境');
  assert.deepEqual([fake.state.opened, fake.state.closed], [1, 1], '夹具只开关一次');
  assert.deepEqual(report.mount, fake.mount, '挂载回执');
  assert.deepEqual([report.openMs, report.files, report.matches, report.samples], [800, 1600, 20, 7], '夹具分段');
  const rows = [report.gitStatus.host, report.gitStatus.vm, report.rg.host, report.rg.vm];
  assert.deepEqual(rows.map(row => row.command), expected, '报告命令');
  assert.deepEqual(rows.map(row => row.firstMs), [11, 12, 13, 14], '首轮单列');
  assert.deepEqual(rows.map(row => row.samples), hot, '七个原始热样本');
  assert.deepEqual(rows.map(row => [row.p50, row.p95]), [[4, 9], [12, 27 + 1 / 1024], [4, 12], [14, 25]], '分位数');
  assert.deepEqual(rows.map(row => row.version), [
    'git version 2.53.0.windows.2', 'git version 2.43.0', 'ripgrep 15.0.0', 'ripgrep 15.0.0',
  ], '两端版本');
  assert.deepEqual([report.gitStatus.p50Ratio, report.gitStatus.p95Ratio, report.rg.p50Ratio, report.rg.p95Ratio],
    [3, (27 + 1 / 1024) / 9, 3.5, 25 / 12], '原始分位数复算');
  assert.deepEqual(report.gitStatus.warnings, ['跨版本，仅作同命令对照', 'P95 超过宿主 3 倍'], '跨版与临界值');
  assert.deepEqual(report.rg.warnings, ['P50 超过宿主 3 倍'], '逐分位提示');
}

async function fails(fake: ReturnType<typeof simulation>, error: RegExp, reason: string) {
  await assert.rejects(measureSearchTiming(repo, fake.runner), error, reason);
  assert.equal(fake.state.closed, 1, '失败也释放夹具');
}

async function checkFixture() {
  for (const change of [{ host: 'relative' }, { guest: '' }, { git: 'git' }, { rg: '' }]) {
    const fake = simulation();
    await assert.rejects(measureSearchTiming({ ...repo, ...change }, fake.runner), /绝对路径/, '路径不完整');
    assert.equal(fake.state.opened, 0);
  }
  for (const change of [
    { fs: 'other' }, { mode: 'ro' }, { accelerate: true }, { host: 'X:/other' }, { guest: '/other' },
    { uid: 1000 }, { gid: 1254 }, { uid: 1200.5 },
  ]) {
    const fake = simulation();
    Object.assign(fake.mount, change);
    await fails(fake, /挂载/, Object.keys(change)[0]);
    assert.equal(fake.calls.length, 0);
  }
  for (const change of [{ hostFiles: 1599 }, { vmFiles: 1601 }, { hostFiles: 1, vmFiles: 1 }]) {
    const fake = simulation();
    Object.assign(fake.mount, change);
    await fails(fake, /1600/, Object.keys(change).join('+'));
    assert.equal(fake.calls.length, 0);
  }
}

async function checkListings() {
  for (const index of [0, 12, 19]) {
    const fake = simulation();
    fake.replies[index].stdout = '?? extra\n';
    await fails(fake, /干净/, 'git-' + index);
    assert.equal(fake.calls.length, index + 1);
  }
  for (const [index, output] of [
    [2, ''], [3, vmListing.replace('d2/', 'd0/')], [20, vmListing.replace('f0.', 'f1.')],
    [28, vmListing + '\n\n'], [35, vmListing.replace('d38/', 'd39/')],
  ] as const) {
    const fake = simulation();
    fake.replies[index].stdout = output;
    await fails(fake, /命中/, 'rg-' + index);
    assert.equal(fake.calls.length, index + 1);
  }
  const both = simulation();
  both.replies[2].stdout = both.replies[3].stdout = vmListing.replace('d0/', 'd1/');
  await fails(both, /命中/, '两端同错');
  const large = simulation();
  large.replies[3].stdout = hostListing + '\n';
  await fails(large, /夹具上限/, '命中输出超限');
}

async function checkTools() {
  for (const [index, change, error] of [
    [1, { code: null }, /执行失败/], [29, { code: 1 }, /执行失败/],
    [10, { stderr: 'warning' }, /执行失败/], [11, { stdout: null }, /执行失败/],
    [36, { stdout: '' }, /版本无效/], [37, { stdout: 'git version 2.43.0' }, /版本无效/],
    [38, { code: 2 }, /执行失败/], [39, { stdout: 'ripgrep 15.0.0\n' + 'x'.repeat(4096) }, /版本输出超限/],
  ] as const) {
    const fake = simulation();
    Object.assign(fake.replies[index], change);
    await fails(fake, error, '回执-' + index);
    assert.equal(fake.calls.length, index + 1);
  }
}

async function checkStats() {
  for (const row of [hot[0].slice(1), [...hot[0], 8]])
    assert.throws(() => searchPercentiles(row), /7 个热样本/, '样本数量');
  for (const value of [NaN, Infinity, -1])
    assert.throws(() => searchPercentiles([value, ...hot[0].slice(1)]), /有效/, '样本数值');
  const zero = simulation();
  zero.delays.fill(0, 5, 12);
  zero.delays.fill(0, 29, 36);
  const report = await measureSearchTiming(repo, zero.runner);
  assert.deepEqual([report.gitStatus.p50Ratio, report.gitStatus.p95Ratio, report.rg.p50Ratio, report.rg.p95Ratio],
    [null, null, null, null], '零耗时无比值');
  const partial = simulation();
  partial.delays.fill(0, 5, 9);
  const { gitStatus } = await measureSearchTiming(repo, partial.runner);
  assert.deepEqual([gitStatus.p50Ratio, gitStatus.p95Ratio], [null, (27 + 1 / 1024) / 6], '分位独立');
  const overflow = simulation();
  let tick = 0;
  overflow.runner.now = () => {
    const i = tick++;
    if (i < 10) return 0; // 打开和四条首轮命令
    return i < 24 ? (i - 9) * Number.MIN_VALUE : i - 23;
  };
  const tiny = await measureSearchTiming(repo, overflow.runner);
  assert.equal(tiny.gitStatus.p95Ratio, null, '倍数溢出');
  for (const value of [NaN, Infinity, -1]) {
    const fake = simulation();
    fake.delays[0] = value;
    await fails(fake, /时钟/, '时钟异常');
  }
}

async function checkRelease() {
  const opening = simulation();
  opening.runner.open = async () => { throw new Error('打开失败'); };
  await fails(opening, /打开失败/, '打开');
  const running = simulation();
  running.runner.run = async () => { throw new Error('执行异常'); };
  await fails(running, /执行异常/, '执行');
  const closing = simulation();
  closing.runner.close = async () => { throw new Error('释放失败'); };
  await assert.rejects(measureSearchTiming(repo, closing.runner), /释放失败/);
}

it('保持 S3 顺序，分开夹具、首轮、预热、热样本和版本查询', checkSeries);
it('比较前核对实际挂载、工具路径和两端工作量', checkFixture);
it('首轮、预热和每个样本都要求干净状态和精确命中集合', checkListings);
it('拒绝工具失败、错误版本、空值和超限输出', checkTools);
it('拒绝无效时钟和不完整样本，零耗时不报倍数', checkStats);
it('打开或运行失败仍释放夹具，释放失败向上传递', checkRelease);
