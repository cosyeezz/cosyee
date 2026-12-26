import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { useFakeBrowser } from './fakeBrowser.testHelper.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserInstall } from './install.js';
import {
  CHROME_ARGS,
  CHROME_DISABLE_FEATURES,
  CHROME_HEADED_DISABLE_FEATURES,
  CHROME_SCREEN_INFO,
  buildChromeArgs,
  buildHeadedChromeArgs,
  chromeArgs,
  ensureBrowserPlugin,
  resolveBrowserLang,
  skillMarkdown,
  wrapperScript,
} from './skill.js';

function findSh(): string | null {
  if (process.platform !== 'win32') return 'sh';
  for (const p of ['C:\\Program Files\\Git\\bin\\sh.exe', 'C:\\Program Files\\Git\\usr\\bin\\sh.exe']) {
    if (fs.existsSync(p)) return p;
  }
  const probe = spawnSync('sh', ['-c', ':'], { encoding: 'utf8' });
  return probe.status === 0 ? 'sh' : null;
}

const SH_PATH = findSh();

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-skill-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** 假的 agent-browser：把参数逐行写进 args.log */
function fakeBin(): string {
  const bin = path.join(dir, 'fake-agent-browser');
  const toPosix = (p: string) => (process.platform === 'win32' ? p.replace(/\\/g, '/') : p);
  fs.writeFileSync(
    bin,
    `#!/bin/sh
printf '%s\\n' "--- AGENT_BROWSER_SKILLS_DIR=\${AGENT_BROWSER_SKILLS_DIR:-}" "$@" >> '${toPosix(path.join(dir, 'args.log'))}'
`,
    { mode: 0o755 },
  );
  return bin;
}

const install = (bin: string | null, skillsDir = path.join(dir, 'skill-data')) =>
  ({ binPath: () => bin, skillsDir: () => skillsDir }) as unknown as BrowserInstall;

function spawnCliAsync(
  wrapper: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd?: string,
  shell?: string,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const argv = [wrapper + '.mjs', ...args];
    // tabs 用例从 Git Bash 传入 /tmp、/c/... 等路径，让 MSYS 在启动 Node 时转换。
    const child = shell && process.platform === 'win32'
      ? spawn(shell, ['-c', 'exec node "$@"', 'sh', ...argv], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(process.execPath, argv, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => { stdout += d; });
    child.stderr.on('data', (d: string) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

async function startCdpServer(
  handler?: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{
  url: string;
  requests: Array<{ method: string; url: string; token: string | undefined }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{ method: string; url: string; token: string | undefined }> = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/api/browser/agent/vm') {
      res.end(JSON.stringify({ guest: false }));
      return;
    }
    requests.push({
      method: req.method ?? '',
      url: req.url ?? '',
      token: typeof req.headers['x-cosyee-agent-token'] === 'string' ? req.headers['x-cosyee-agent-token'] : undefined,
    });
    if (handler) {
      handler(req, res);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('ws://127.0.0.1:19222/devtools/browser/relay');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function gen(bin: string | null) {
  const pluginDir = path.join(dir, 'plugin');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'profiles.json'), JSON.stringify({ profiles: [{ id: 'default', name: '默认' }, { id: 'deadbeef', name: '测试' }] }));
  ensureBrowserPlugin({ pluginDir, dataDir, install: install(bin), platform: 'darwin', agentApiFile: null });
  const wrapper = path.join(pluginDir, 'bin', 'cosyee-browser');
  if (bin) useFakeBrowser(wrapper, SH_PATH);
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [wrapper + '.mjs', ...args], { encoding: 'utf8', env: { ...process.env, COSYEE_BROWSER_CALLER: '' } });
  const runAsync = (env: NodeJS.ProcessEnv, ...args: string[]) =>
    spawnCliAsync(wrapper, args, { ...process.env, COSYEE_BROWSER_CALLER: '', ...env });
  const calls = () =>
    fs
      .readFileSync(path.join(dir, 'args.log'), 'utf8')
      .split('--- ')
      .filter(Boolean)
      .map((c) => c.trim().split('\n'));
  return { pluginDir, dataDir, wrapper, run, runAsync, calls };
}

describe('cosyee:browser 插件', () => {
  it('生成插件清单、SKILL.md 和可执行的包装脚本，sh 语法正确', () => {
    const { pluginDir, wrapper } = gen(fakeBin());
    expect(JSON.parse(fs.readFileSync(path.join(pluginDir, '.claude-plugin', 'plugin.json'), 'utf8')).name).toBe('cosyee');
    const md = fs.readFileSync(path.join(pluginDir, 'skills', 'browser', 'SKILL.md'), 'utf8');
    expect(md).toMatch(/^---\nname: browser\ndescription: .*⟦内置浏览器元素｜/);
    expect(md).toContain(`node "${wrapper.replace(/\\/g, '/')}.mjs" snapshot -i`);
    expect(md).toContain('skills get core');
    expect(md).toContain('⇧⌘P');
    if (process.platform !== 'win32') {
      expect(fs.statSync(wrapper).mode & 0o777).toBe(0o755);
    }
    if (SH_PATH) execFileSync(SH_PATH, ['-n', wrapper]);
  });

  it('profiles 直接运行原始 mjs，不依赖 PATH 中的 shell 或 curl', () => {
    const pluginDir = path.join(dir, 'plugin with spaces');
    ensureBrowserPlugin({ pluginDir, dataDir: dir, install: install(process.execPath), agentApiFile: null });
    const cli = path.join(pluginDir, 'bin', 'cosyee-browser.mjs');
    const result = execFileSync(process.execPath, [cli, 'profiles'], {
      env: { ...process.env, PATH: '' }, encoding: 'utf8',
    });
    expect(JSON.parse(result)).toEqual({ profiles: [{ id: 'default', name: '默认' }] });
  });

  it('内容没变不重写', () => {
    const { wrapper, pluginDir, dataDir } = gen(fakeBin());
    fs.utimesSync(wrapper, new Date(0), new Date(0));
    ensureBrowserPlugin({ pluginDir, dataDir, install: install(path.join(dir, 'fake-agent-browser')), platform: 'darwin', agentApiFile: null });
    expect(fs.statSync(wrapper).mtimeMs).toBe(0);
  });

  it('Windows 路径换成正斜杠，快捷键写 Ctrl+Shift+P', () => {
    const s = wrapperScript({ bin: 'C:/Users/a/agent-browser.exe', dataDir: 'C:/Users/a/browser', skillsDir: 'C:/x' });
    expect(s).toContain("BIN='C:/Users/a/agent-browser.exe'");
    expect(skillMarkdown('C:/p/bin/cosyee-browser', 'win32')).toContain('Ctrl+Shift+P');
    const pluginDir = path.join(dir, 'p');
    ensureBrowserPlugin({ pluginDir, dataDir: 'C:\\Users\\a\\browser', install: install('C:\\a\\agent-browser.exe', 'C:\\a\\skill-data'), platform: 'win32' });
    const w = fs.readFileSync(path.join(pluginDir, 'bin', 'cosyee-browser'), 'utf8');
    expect(w).toContain("BIN='C:/a/agent-browser.exe'");
    expect(w).toContain("DATA='C:/Users/a/browser'");
    expect(w).not.toContain('\\a');
  });

  it.skipIf(!SH_PATH)('没装时提示去面板安装', () => {
    const r = gen(null).run('open', 'https://example.com');
    expect(r.status).toBe(3);
    expect(r.stderr).toContain('还没有安装');
  });

  it('handoff 直接提交步骤与主会话 caller，不请求 CDP', async () => {
    const { runAsync } = gen(fakeBin());
    let body = '';
    const srv = await startCdpServer((req, res) => {
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => res.end('{"ok":true}'));
    });
    try {
      const env = { COSYEE_API_URL: srv.url, COSYEE_AGENT_TOKEN: 'tok', COSYEE_BROWSER_CALLER: 's123' };
      const result = await runAsync(env, 'handoff', '登录', '点 "确认"');
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe('已交给用户处理，请结束本轮回复，等待用户点「继续」');
      expect(srv.requests).toEqual([{ method: 'POST', url: '/api/browser/handoff', token: 'tok' }]);
      expect(JSON.parse(body)).toEqual({ profile: 'default', caller: 's123', steps: ['登录', '点 "确认"'] });
    } finally {
      await srv.close();
    }
  });

  it.skipIf(!SH_PATH)('who 查身份，open 和 tab new 只在未指定身份时提示，查询失败仍打开', async () => {
    const { runAsync, wrapper } = gen(fakeBin());
    const hint = '[profile] example.com 在身份「测试」(deadbeef) 已登录；需要时加 --profile deadbeef';
    const srv = await startCdpServer((req, res) => {
      const q = new URL(req.url!, 'http://x');
      if (q.pathname.endsWith('/cdp')) res.end('ws://127.0.0.1:19222/devtools/browser/relay');
      else if (q.searchParams.get('url')?.includes('fail')) res.writeHead(503).end('unavailable');
      else res.end(q.searchParams.has('hint') ? hint + '\n' : '推荐身份：deadbeef');
    });
    const env = { COSYEE_API_URL: srv.url, COSYEE_AGENT_TOKEN: 'tok' };
    const url = 'https://example.com';
    try {
      expect((await runAsync(env, 'who', url, '--account', 'a+b')).stdout).toContain('推荐身份：deadbeef');
      expect(srv.requests[0].url).toBe('/api/browser/agent/profiles/resolve?url=https%3A%2F%2Fexample.com&account=a%2Bb&format=text');
      for (const args of [['open', url], ['tab', 'new', url]]) {
        const r = await runAsync(env, ...args);
        expect(r.stderr.trim()).toBe(hint);
        expect(srv.requests.at(-1)?.url).toContain('cdp?profile=default');
      }
      expect((await runAsync(env, '--profile', 'default', 'open', url)).stderr).toBe('');
      expect(await runAsync(env, 'open', url + '/fail')).toMatchObject({ status: 0, stderr: '' });
      expect(srv.requests.filter(r => r.url.includes('/resolve'))).toHaveLength(4);
      const sh = (...args: string[]) => promisify(execFile)(SH_PATH!, [wrapper, ...args], { env: { ...process.env, ...env } });
      expect((await sh('who', url, '--account', 'a+b')).stdout).toContain('推荐身份：deadbeef');
      expect((await sh('open', url)).stderr.trim()).toBe(hint);
      expect((await sh('--profile=default', 'tab', 'new', url)).stderr).toBe('');
      expect((await sh('tab', 'new', url + '/fail')).stderr).toBe('');
    } finally {
      await srv.close();
    }
  });

  it.skipIf(!SH_PATH)('通过 /api/browser/agent/cdp 附着中转；--profile 选身份；主会话不带 --pin-tab', async () => {
    const { runAsync, calls, dataDir } = gen(fakeBin());
    const srv = await startCdpServer();
    const env = { COSYEE_API_URL: srv.url, COSYEE_AGENT_TOKEN: 'cdp-tok' };
    try {
      expect((await runAsync(env, 'get', 'url')).status).toBe(0);
      expect((await runAsync(env, '--profile', 'deadbeef', 'get', 'title')).status).toBe(0);
      expect((await runAsync(env, '--profile=deadbeef', 'get', 'url')).status).toBe(0);
      expect(fs.existsSync(path.join(dataDir, 'ua.txt'))).toBe(false);
      expect(fs.existsSync(path.join(dataDir, 'callers'))).toBe(false);
      expect(srv.requests).toEqual([
        { method: 'GET', url: '/api/browser/agent/cdp?profile=default&caller=', token: 'cdp-tok' },
        { method: 'GET', url: '/api/browser/agent/cdp?profile=deadbeef&caller=', token: 'cdp-tok' },
        { method: 'GET', url: '/api/browser/agent/cdp?profile=deadbeef&caller=', token: 'cdp-tok' },
      ]);
      const c = calls();
      const ws = 'ws://127.0.0.1:19222/devtools/browser/relay';
      expect(c[0]).toEqual(['AGENT_BROWSER_SKILLS_DIR=', '--namespace', 'cosyee', '--session', 'cosyee', '--cdp', ws, '--idle-timeout', '1h', '--input-mode', 'human', 'get', 'url']);
      expect(c[1]).toEqual(['AGENT_BROWSER_SKILLS_DIR=', '--namespace', 'cosyee', '--session', 'cosyee-deadbeef', '--cdp', ws, '--idle-timeout', '1h', '--input-mode', 'human', 'get', 'title']);
      expect(c[2]).toEqual(['AGENT_BROWSER_SKILLS_DIR=', '--namespace', 'cosyee', '--session', 'cosyee-deadbeef', '--cdp', ws, '--idle-timeout', '1h', '--input-mode', 'human', 'get', 'url']);
      expect(c.flat().some((a) => a === '--pin-tab' || a === '--profile' || a === '--args' || a === '--user-agent')).toBe(false);
    } finally {
      await srv.close();
    }
  });

  it.skipIf(!SH_PATH)('有官方文档时设 AGENT_BROWSER_SKILLS_DIR；skills 直接转给程序', () => {
    fs.mkdirSync(path.join(dir, 'skill-data', 'core'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'skill-data', 'core', 'SKILL.md'), '# core');
    const { run, calls } = gen(fakeBin());
    expect(run('skills', 'get', 'core').status).toBe(0);
    expect(calls()[0]).toEqual([`AGENT_BROWSER_SKILLS_DIR=${path.join(dir, 'skill-data')}`, 'skills', 'get', 'core']);
  });

  it.skipIf(!SH_PATH)('拒绝：未知身份、关闭、安装、自带启动参数', () => {
    const { run } = gen(fakeBin());
    for (const [args, text] of [
      [['--profile', '12345678', 'get', 'url'], '没有这个身份：12345678（'],
      [['--profile', '../x', 'get', 'url'], '没有这个身份'],
      [['close'], '不要关闭'],
      [['quit'], '不要关闭'],
      [['install'], '由本应用管理'],
      [['open', 'x', '--session', 's'], '不要带 --session：'],
      [['open', 'x', '--cdp=9222'], '不要带 --cdp=9222：'],
      [['open', 'x', '--headed'], '不要带 --headed：'],
      [['open', 'x', '--args', '--no-sandbox'], '不要带 --args：'],
    ] as const) {
      const r = run(...args);
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.stderr).toContain(text);
    }
    expect(fs.existsSync(path.join(dir, 'args.log'))).toBe(false);
    const u = run();
    expect(u.stdout).toContain('cosyee-browser profiles');
    expect(u.stdout).not.toContain('BIN=');
    expect(JSON.parse(run('profiles').stdout).profiles).toHaveLength(2);
  });

  it.skipIf(!SH_PATH)('agent/cdp 返回 409 → stderr 打印正文并 exit 7；其他错误/非法地址 → exit 5；401/403 重读令牌重试', async () => {
    const { runAsync } = gen(fakeBin());
    let mode: '409' | '500' | 'badws' | 'auth' = '409';
    const srv = await startCdpServer((req, res) => {
      if (mode === '409') {
        res.writeHead(409, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('用户已接管该页签，停下来结束本轮，等用户点「继续」');
      } else if (mode === '500') {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('chrome failed');
      } else if (mode === 'badws') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('http://not-ws');
      } else {
        if (req.headers['x-cosyee-agent-token'] !== 'fresh-cdp-tok') {
          res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('unauthorized');
          return;
        }
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('ws://127.0.0.1:19222/devtools/browser/retried');
      }
    });
    const env = { COSYEE_API_URL: srv.url, COSYEE_AGENT_TOKEN: 'tok' };
    try {
      const r409 = await runAsync(env, 'get', 'url');
      expect(r409.status).toBe(7);
      expect(r409.stderr).toContain('用户已接管该页签');
      expect(fs.existsSync(path.join(dir, 'args.log'))).toBe(false);

      mode = '500';
      const r500 = await runAsync(env, 'get', 'url');
      expect(r500.status).toBe(5);
      expect(fs.existsSync(path.join(dir, 'args.log'))).toBe(false);

      mode = 'badws';
      const rBad = await runAsync(env, 'get', 'url');
      expect(rBad.status).toBe(5);
      expect(fs.existsSync(path.join(dir, 'args.log'))).toBe(false);

      mode = 'auth';
      const apiFile = path.join(dir, 'cdp-api.json');
      fs.writeFileSync(apiFile, JSON.stringify({ url: srv.url, token: 'fresh-cdp-tok' }));
      const rRetry = await runAsync({ ...env, COSYEE_AGENT_API_FILE: apiFile, COSYEE_AGENT_TOKEN: 'stale-tok' }, 'get', 'url');
      expect(rRetry.status, rRetry.stderr).toBe(0);
      expect(srv.requests.slice(-2).map((r) => r.token)).toEqual(['stale-tok', 'fresh-cdp-tok']);
    } finally {
      await srv.close();
    }
  });

  it.skipIf(!SH_PATH)('委派子代理（COSYEE_BROWSER_CALLER）：带 caller 请求 agent/cdp、独立会话 --pin-tab、登记 callers、净化截断', async () => {
    const { runAsync, calls, dataDir } = gen(fakeBin());
    const srv = await startCdpServer();
    const baseEnv = { COSYEE_API_URL: srv.url, COSYEE_AGENT_TOKEN: 'cdp-tok' };
    try {
      expect((await runAsync({ ...baseEnv, COSYEE_BROWSER_CALLER: 'job_A-1' }, 'get', 'title')).status).toBe(0);
      expect((await runAsync({ ...baseEnv, COSYEE_BROWSER_CALLER: 'job_A-1' }, '--profile', 'deadbeef', 'get', 'title')).status).toBe(0);
      const ws = 'ws://127.0.0.1:19222/devtools/browser/relay';
      expect(srv.requests).toEqual([
        { method: 'GET', url: '/api/browser/agent/cdp?profile=default&caller=job_A-1', token: 'cdp-tok' },
        { method: 'GET', url: '/api/browser/agent/cdp?profile=deadbeef&caller=job_A-1', token: 'cdp-tok' },
      ]);
      const c = calls();
      expect(c).toHaveLength(2);
      expect(c[0]).toEqual(['AGENT_BROWSER_SKILLS_DIR=', '--namespace', 'cosyee', '--session', 'cosyee-c-job_A-1', '--cdp', ws, '--pin-tab', '--idle-timeout', '1h', '--input-mode', 'human', 'get', 'title']);
      expect(c[1]).toEqual(['AGENT_BROWSER_SKILLS_DIR=', '--namespace', 'cosyee', '--session', 'cosyee-deadbeef-c-job_A-1', '--cdp', ws, '--pin-tab', '--idle-timeout', '1h', '--input-mode', 'human', 'get', 'title']);
      expect(fs.existsSync(path.join(dataDir, 'callers', 'cosyee-c-job_A-1'))).toBe(true);
      expect(fs.existsSync(path.join(dataDir, 'callers', 'cosyee-deadbeef-c-job_A-1'))).toBe(true);

      // profiles / skills / close 不碰浏览器，也不请求 agent/cdp
      const reqCountBefore = srv.requests.length;
      const dirtyEnv = { ...baseEnv, COSYEE_BROWSER_CALLER: 'a'.repeat(30) + '$(x)' };
      expect((await runAsync(dirtyEnv, 'profiles')).status).toBe(0);
      expect((await runAsync(dirtyEnv, 'close')).status).toBe(2);
      expect((await runAsync(dirtyEnv, 'skills', 'get', 'core')).status).toBe(0);
      expect(srv.requests.length).toBe(reqCountBefore);

      // 调用方 id 被净化截断到 24 字符
      expect((await runAsync(dirtyEnv, 'get', 'title')).status).toBe(0);
      expect(srv.requests.at(-1)!.url).toBe(`/api/browser/agent/cdp?profile=default&caller=${'a'.repeat(24)}`);
      expect(calls().at(-1)![4]).toBe(`cosyee-c-${'a'.repeat(24)}`);
    } finally {
      await srv.close();
    }
  });

  it.skipIf(!SH_PATH)('拟人输入：click / fill / type / press / hover / scroll，剥离 --human，scroll 分段，hover 停顿，失败退回', async () => {
    const g = gen(fakeBin());
    const bin = path.join(dir, 'fake-agent-browser');
    const toPosix = (p: string) => (process.platform === 'win32' ? p.replace(/\\/g, '/') : p);
    const batchLog = toPosix(path.join(dir, 'batch.log'));
    fs.appendFileSync(
      bin,
      `case " $* " in
  *" batch "*) cat >> '${batchLog}'; echo >> '${batchLog}'
    if [ -n "\${FAKE_BATCH:-}" ]; then i=0; while [ $i -lt 400 ]; do printf '{"success":true}'; i=$((i+1)); done; echo '{"result":"cosyee-ok:1"}'; fi ;;
esac
`,
    );
    const plans = () => fs.readFileSync(path.join(dir, 'batch.log'), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as string[][]);
    const srv = await startCdpServer();
    const baseEnv = { COSYEE_API_URL: srv.url, COSYEE_AGENT_TOKEN: 'cdp-tok' };
    const ok = { ...baseEnv, FAKE_BATCH: '1' };
    try {
      const r1 = await g.runAsync(ok, 'click', '#a "b"');
      expect(r1.status).toBe(0);
      expect(r1.stdout).toContain('✓ Done');
      const click = plans()[0]!;
      expect(click[0]).toEqual(['hover', '#a "b"']);
      expect(click.filter((s) => s[0] === 'mouse').map((s) => s[1])).toEqual(['down', 'up']);
      expect(click.every((s) => s[0] !== 'wait' || /^\d+$/.test(s[1]!))).toBe(true);
      const batchCall = g.calls().at(-1)!;
      expect(batchCall.slice(-5)).toEqual(['--input-mode', 'human', '--json', 'batch', '--bail']);
      expect(g.calls().some((c) => c.at(-2) === 'click')).toBe(false);

      // 带 --human 的 click / fill / type / press 剥离 --human 后仍走拟人 batch（不退回 1ms 机械点击）
      expect((await g.runAsync(ok, 'click', '@e3', '--human')).status).toBe(0);
      expect(plans().at(-1)![0]).toEqual(['hover', '@e3']);
      expect((await g.runAsync(ok, 'click', '--human', '@e4')).status).toBe(0);
      expect(plans().at(-1)![0]).toEqual(['hover', '@e4']);

      expect((await g.runAsync(ok, 'fill', '@e1', '--human', '--', 'a 中文')).status).toBe(0);
      const [prep, keys] = plans().slice(-2);
      expect(prep!.at(-1)![0]).toBe('eval');
      expect(prep!.at(-1)![1]).toContain('e.select()');
      const steps = keys!.filter((s) => s[0] !== 'wait');
      expect(steps.slice(0, 2)).toEqual([['keydown', '--', 'Backspace'], ['keyup', '--', 'Backspace']]);
      expect(steps.filter((s) => s[0] === 'keydown').map((s) => s[2])).toEqual(['Backspace', 'a', ' ']);
      expect(steps.filter((s) => s[0] === 'keyboard').map((s) => s[3]).join('')).toBe('中文');

      expect((await g.runAsync(ok, 'press', 'Enter', '--human')).status).toBe(0);
      expect(plans().at(-1)!.filter((s) => s[0] !== 'wait')).toEqual([['keydown', '--', 'Enter'], ['keyup', '--', 'Enter']]);

      // hover：hover 后停 80–250ms
      expect((await g.runAsync(ok, 'hover', '@e5', '--human')).status).toBe(0);
      const hov = plans().at(-1)!;
      expect(hov[0]).toEqual(['hover', '@e5']);
      expect(hov[1]![0]).toBe('wait');
      const hovWait = Number(hov[1]![1]);
      expect(hovWait).toBeGreaterThanOrEqual(80);
      expect(hovWait).toBeLessThanOrEqual(250);

      // scroll：分段 mouse wheel，每段 60–140px，间隔 20–70ms
      expect((await g.runAsync(ok, 'scroll', 'down', '500')).status).toBe(0);
      const scDown = plans().at(-1)!;
      const wheelDown = scDown.filter((s) => s[0] === 'mouse' && s[1] === 'wheel');
      const waitsDown = scDown.filter((s) => s[0] === 'wait').map((s) => Number(s[1]));
      expect(wheelDown.length).toBeGreaterThanOrEqual(4);
      const dyList = wheelDown.map((s) => Number(s[2]));
      expect(dyList.reduce((a, b) => a + b, 0)).toBe(500);
      for (const dy of dyList) {
        expect(dy).toBeGreaterThanOrEqual(60);
        expect(dy).toBeLessThanOrEqual(140);
      }
      expect(waitsDown.length).toBe(wheelDown.length - 1);
      for (const ms of waitsDown) {
        expect(ms).toBeGreaterThanOrEqual(20);
        expect(ms).toBeLessThanOrEqual(70);
      }

      // scroll up / right / left / 默认
      expect((await g.runAsync(ok, 'scroll', 'up', '300', '--human')).status).toBe(0);
      const wheelUp = plans().at(-1)!.filter((s) => s[0] === 'mouse' && s[1] === 'wheel');
      expect(wheelUp.map((s) => Number(s[2])).reduce((a, b) => a + b, 0)).toBe(-300);

      expect((await g.runAsync(ok, 'scroll', 'right', '200')).status).toBe(0);
      const wheelRight = plans().at(-1)!.filter((s) => s[0] === 'mouse' && s[1] === 'wheel');
      expect(wheelRight.every((s) => s[2] === '0')).toBe(true);
      expect(wheelRight.map((s) => Number(s[3])).reduce((a, b) => a + b, 0)).toBe(200);

      expect((await g.runAsync(ok, 'scroll', 'left', '200')).status).toBe(0);
      const wheelLeft = plans().at(-1)!.filter((s) => s[0] === 'mouse' && s[1] === 'wheel');
      expect(wheelLeft.every((s) => s[2] === '0')).toBe(true);
      expect(wheelLeft.map((s) => Number(s[3])).reduce((a, b) => a + b, 0)).toBe(-200);

      expect((await g.runAsync(ok, 'scroll')).status).toBe(0);
      const wheelDef = plans().at(-1)!.filter((s) => s[0] === 'mouse' && s[1] === 'wheel');
      expect(wheelDef.map((s) => Number(s[2])).reduce((a, b) => a + b, 0)).toBe(300);

      // batch 没有任何一步成功（比如找不到元素）：交给原生命令给出报错
      fs.rmSync(path.join(dir, 'args.log'));
      await g.runAsync(baseEnv, 'click', '@e9');
      expect(g.calls().at(-1)!.slice(-2)).toEqual(['click', '@e9']);
      await g.runAsync(baseEnv, 'fill', '@e9', 'x');
      expect(g.calls().at(-1)!.slice(-3)).toEqual(['fill', '@e9', 'x']);
      await g.runAsync(baseEnv, 'hover', '@e9');
      expect(g.calls().at(-1)!.slice(-2)).toEqual(['hover', '@e9']);
      await g.runAsync(baseEnv, 'scroll', 'down', '300');
      expect(g.calls().at(-1)!.slice(-3)).toEqual(['scroll', 'down', '300']);

      // 带选项、组合键或显式关闭：原样转发，不走 batch
      fs.rmSync(path.join(dir, 'args.log'));
      await g.runAsync(ok, 'click', '--new-tab', '@e1');
      await g.runAsync(ok, 'press', 'Control+a');
      await g.runAsync(ok, 'type', '@e1', '--delay', '10', '--', 'x');
      await g.runAsync(ok, 'scroll', 'down', '500', '--selector', '.box');
      await g.runAsync({ ...ok, COSYEE_BROWSER_INPUT: 'fast' }, 'fill', '@e1', 'x');
      expect(g.calls().map((c) => c.slice(c.indexOf('human') + 1))).toEqual([
        ['click', '--new-tab', '@e1'],
        ['press', 'Control+a'],
        ['type', '@e1', '--delay', '10', '--', 'x'],
        ['scroll', 'down', '500', '--selector', '.box'],
        ['fill', '@e1', 'x'],
      ]);
    } finally {
      await srv.close();
    }
  }, 60_000);

  it('CHROME_ARGS / chromeArgs（无界面）与 buildHeadedChromeArgs（有界面）分离，包装脚本改走 agent/cdp', () => {
    expect(resolveBrowserLang({ locale: 'zh-Hans-CN', env: {}, platform: 'darwin' })).toEqual({ lang: 'zh-CN', acceptLang: 'zh-CN,zh' });
    expect(resolveBrowserLang({ locale: 'zh-TW', env: {}, platform: 'darwin' })).toEqual({ lang: 'zh-TW', acceptLang: 'zh-TW,zh' });
    expect(resolveBrowserLang({ locale: 'en-US', env: { LANG: 'zh_CN.UTF-8' }, platform: 'linux' })).toEqual({ lang: 'zh-CN', acceptLang: 'zh-CN,zh' });
    expect(resolveBrowserLang({ locale: 'en-US', env: {}, platform: 'darwin' })).toEqual({ lang: 'en-US', acceptLang: 'en-US,en' });
    expect(resolveBrowserLang({ env: {}, platform: 'win32', winLocale: () => 'zh-CN' })).toEqual({ lang: 'zh-CN', acceptLang: 'zh-CN,zh' });

    const built = buildChromeArgs({ lang: 'zh-CN', acceptLang: 'zh-CN,zh' });
    expect(built).toBe([
      CHROME_DISABLE_FEATURES,
      '--disable-blink-features=AutomationControlled',
      '--lang=zh-CN',
      '--accept-lang=zh-CN,zh',
      CHROME_SCREEN_INFO,
    ].join(','));

    const headed = buildHeadedChromeArgs({ lang: 'zh-CN', acceptLang: 'zh-CN,zh' });
    expect(headed).toEqual([
      CHROME_HEADED_DISABLE_FEATURES,
      '--lang=zh-CN',
      '--accept-lang=zh-CN,zh',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--deny-permission-prompts',
      '--hide-crash-restore-bubble',
      '--mute-audio',
      '--restore-last-session',
    ]);
    expect(headed.join(' ')).toContain('CalculateNativeWinOcclusion');
    expect(headed.join(' ')).not.toMatch(/AutomationControlled|screen-info|user-agent|enable-automation|hide-scrollbars/);

    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
    expect(chromeArgs(null)).toBe(CHROME_ARGS);
    expect(chromeArgs(ua)).toBe(`${CHROME_ARGS},--user-agent=${ua}`);

    const script = wrapperScript({ bin: '/b/ab', dataDir: '/d', skillsDir: '/s' });
    expect(script).toContain('/api/browser/agent/cdp');
    expect(script).toContain('_api /api/browser/handoff -X POST');
    expect(script).toContain('已交给用户处理，请结束本轮回复，等待用户点「继续」');
    expect(script).toContain('--max-time 60');
    expect(script).toContain('--cdp "$CDP" --idle-timeout 1h --input-mode human "$@"');
    expect(script).toContain('--cdp "$CDP" --pin-tab --idle-timeout 1h --input-mode human "$@"');
    expect(script).not.toContain('CosyeeWindow');
    expect(script).not.toContain('ua.txt');
    expect(script).not.toContain('DevToolsActivePort');
    expect(script).not.toContain('get cdp-url');
  });

  it('SKILL.md 指向 social skill 与 references 读取条件，满足长度与无品牌名约束', () => {
    const md = skillMarkdown('/tmp/cosyee-browser', 'darwin');
    expect(md).toContain('social skill');
    expect(md).toContain('references/grab.md');
    expect(md).toContain('references/scripting.md');
    expect(md).toContain('⟦内置浏览器元素｜');
    expect(md).toContain('handoff');
    expect(md).toContain('继续');
    expect(md).toContain('退出码 7');
    expect(md).toContain('tab list');
    expect(md).not.toContain('references/social.md');
    expect(md).not.toMatch(/Cosyee/);
    const fm = /^---\n[\s\S]*?\ndescription:\s*(.+)\n---\n([\s\S]*)$/.exec(md);
    expect(fm).not.toBeNull();
    expect([...fm![1]!].length).toBeLessThanOrEqual(200);
    expect([...fm![2]!].length).toBeLessThan(8000);
  });

  it('tabs list/give/take/view 使用代理令牌；截图路径按调用方目录转换', async () => {
    if (!SH_PATH) return;
    const { wrapper } = gen(fakeBin());
    const bodies: unknown[] = [];
    const srv = await startCdpServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        bodies.push(body ? JSON.parse(body) : null);
        res.setHeader('Content-Type', 'application/json');
        res.end('{"ok":true}');
      });
    });
    const cwd = path.join(dir, 'caller cwd');
    fs.mkdirSync(cwd);
    const env = { ...process.env, COSYEE_API_URL: srv.url, COSYEE_AGENT_TOKEN: 'tabs-test', COSYEE_BROWSER_CALLER: 'task-1' };
    const abs = (p: string) => process.platform === 'win32'
      ? execFileSync(SH_PATH, ['-c', 'cygpath -am -- "$1"', 'sh', p], { cwd, encoding: 'utf8' }).trim()
      : path.resolve(cwd, p);
    const paths = ['shots/screen with spaces.png', '/tmp/cosyee-tab-view-test.png'];
    if (process.platform === 'win32') paths.push('/c/Temp/cosyee-tab-view.png');
    const cases = [
      ['list'], ['give', 'T1', 'parent'], ['take', 'T2'], ['view', 'T3'],
      ['view', 'T4', 'snapshot'], ...paths.map((p) => ['view', 'T5', 'screenshot', p]),
    ];
    try {
      for (const args of cases) {
        const res = await spawnCliAsync(wrapper, ['--profile', 'deadbeef', 'tabs', ...args], env, cwd, SH_PATH);
        expect(res.status, res.stderr).toBe(0);
      }
      expect(srv.requests.map((r) => r.token)).toEqual(cases.map(() => 'tabs-test'));
      expect(srv.requests.map((r) => r.url)).toEqual([
        '/api/browser/agent/tabs?profile=deadbeef&caller=task-1&format=text',
        '/api/browser/agent/tabs/give', '/api/browser/agent/tabs/take',
        ...cases.slice(3).map(() => '/api/browser/agent/tabs/view'),
      ]);
      expect(bodies).toEqual([
        null,
        { profile: 'deadbeef', caller: 'task-1', targetId: 'T1', to: 'parent' },
        { profile: 'deadbeef', caller: 'task-1', targetId: 'T2' },
        { profile: 'deadbeef', caller: 'task-1', targetId: 'T3', mode: 'text' },
        { profile: 'deadbeef', caller: 'task-1', targetId: 'T4', mode: 'snapshot' },
        ...paths.map((p) => ({ profile: 'deadbeef', caller: 'task-1', targetId: 'T5', mode: 'screenshot', path: abs(p) })),
      ]);
      expect(fs.existsSync(path.join(dir, 'args.log'))).toBe(false);
    } finally {
      await srv.close();
    }
  }, 60_000);

  it('sites 与 sites block 子命令：鉴权、profile 传递、JSON 转义与错误提示', async () => {
    const sh = findSh();
    if (!sh) return;
    const pluginDir = path.join(dir, 'plugin-sites');
    const dataDir = path.join(dir, 'data-sites');
    fs.mkdirSync(dataDir, { recursive: true });
    ensureBrowserPlugin({ pluginDir, dataDir, install: install(fakeBin()), platform: process.platform, agentApiFile: null });
    const wrapper = path.join(pluginDir, 'bin', 'cosyee-browser');
    execFileSync(sh, ['-n', wrapper]);

    const runCli = (args: string[], env: NodeJS.ProcessEnv = process.env) => spawnCliAsync(wrapper, args, env);

    // 无参数打印用法包含 sites 且不含 BIN=
    const usage = await runCli([]);
    expect(usage.status).toBe(2);
    expect(usage.stdout).toContain('cosyee-browser [--profile <身份 id>] sites');
    expect(usage.stdout).toContain('cosyee-browser sites block');
    expect(usage.stdout).not.toContain('BIN=');

    // 缺少环境变量且无 agent-api.json 报错 exit 2
    const emptyHome = path.join(dir, 'empty-home');
    fs.mkdirSync(emptyHome, { recursive: true });
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env, HOME: emptyHome, USERPROFILE: emptyHome };
    delete cleanEnv.COSYEE_API_URL;
    delete cleanEnv.COSYEE_AGENT_TOKEN;
    delete cleanEnv.COSYEE_HOME;
    const noEnv = await runCli(['sites'], cleanEnv);
    expect(noEnv.status).toBe(2);
    expect(noEnv.stderr).toContain('未找到本机服务（agent-api.json）');

    // 缺少 curl 报错 exit 2（在已启动的 shell 内清空 PATH，避免 Git Bash 启动时自动补回 /usr/bin）
    const noCurl = spawnSync(sh, ['-c', 'W="$1"; PATH=/nonexistent; set -- sites; . "$W"', '_', wrapper], {
      encoding: 'utf8',
      env: {
        ...process.env,
        COSYEE_API_URL: 'http://127.0.0.1:1',
        COSYEE_AGENT_TOKEN: 'tok',
      },
    });
    expect(noCurl.status).toBe(2);
    expect(noCurl.stderr).toContain('curl');

    // 启动本地模拟 HTTP 服务测试真实 fetch 请求
    const received: Array<{ method: string; url: string; token: string | undefined; body: string }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        received.push({
          method: req.method ?? '',
          url: req.url ?? '',
          token: typeof req.headers['x-cosyee-agent-token'] === 'string' ? req.headers['x-cosyee-agent-token'] : undefined,
          body,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, echo: { url: req.url, body: body ? JSON.parse(body) : null } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const apiEnv = {
      ...process.env,
      COSYEE_API_URL: `http://127.0.0.1:${port}/`,
      COSYEE_AGENT_TOKEN: 'secret-agent-tok',
    };

    try {
      // GET sites（默认身份）
      const r1 = await runCli(['sites'], apiEnv);
      expect(r1.status, r1.stderr).toBe(0);
      expect(JSON.parse(r1.stdout)).toMatchObject({ ok: true });
      expect(received[0]).toEqual({
        method: 'GET',
        url: '/api/browser/agent/sites?profile=default',
        token: 'secret-agent-tok',
        body: '',
      });

      // GET --profile deadbeef sites
      const r2 = await runCli(['--profile', 'deadbeef', 'sites'], apiEnv);
      expect(r2.status, r2.stderr).toBe(0);
      expect(received[1]).toMatchObject({
        method: 'GET',
        url: '/api/browser/agent/sites?profile=deadbeef',
        token: 'secret-agent-tok',
      });

      // POST sites block：原因含双引号、反斜杠与多词空格，JSON 转义必须合法
      const r3 = await runCli(['sites', 'block', 'xiaohongshu', '触发', '"滑块验证码"', '路径\\test'], apiEnv);
      expect(r3.status, r3.stderr).toBe(0);
      expect(received[2]).toMatchObject({
        method: 'POST',
        url: '/api/browser/agent/sites/block',
        token: 'secret-agent-tok',
      });
      expect(JSON.parse(received[2]!.body)).toEqual({
        platform: 'xiaohongshu',
        reason: '触发 "滑块验证码" 路径\\test',
      });

      // POST sites block 缺参数报 exit 2
      const r4 = await runCli(['sites', 'block', 'bilibili'], apiEnv);
      expect(r4.status).toBe(2);
      expect(r4.stderr).toContain('原因');

      // env 缺失 + agent-api.json 存在：从 HOME/.cosyee/agent-api.json 取到 url 与 token
      const fileHome = path.join(dir, 'file-home');
      fs.mkdirSync(path.join(fileHome, '.cosyee'), { recursive: true });
      fs.writeFileSync(
        path.join(fileHome, '.cosyee', 'agent-api.json'),
        JSON.stringify({ url: `http://127.0.0.1:${port}`, token: 'file-agent-tok', pid: process.pid }),
      );
      const fromHomeEnv: NodeJS.ProcessEnv = { ...process.env, HOME: fileHome, USERPROFILE: emptyHome };
      delete fromHomeEnv.COSYEE_API_URL;
      delete fromHomeEnv.COSYEE_AGENT_TOKEN;
      const r5 = await runCli(['sites'], fromHomeEnv);
      expect(r5.status, r5.stderr).toBe(0);
      expect(received[3]).toEqual({
        method: 'GET',
        url: '/api/browser/agent/sites?profile=default',
        token: 'file-agent-tok',
        body: '',
      });

      // HOME 下无 agent-api.json 时回退到 USERPROFILE（含 Windows 反斜杠路径）
      const fromUserProfileEnv: NodeJS.ProcessEnv = { ...process.env, HOME: emptyHome, USERPROFILE: fileHome };
      delete fromUserProfileEnv.COSYEE_API_URL;
      delete fromUserProfileEnv.COSYEE_AGENT_TOKEN;
      const r6 = await runCli(['sites'], fromUserProfileEnv);
      expect(r6.status, r6.stderr).toBe(0);
      expect(received[4]).toMatchObject({
        method: 'GET',
        url: '/api/browser/agent/sites?profile=default',
        token: 'file-agent-tok',
      });

      // 环境变量优先于 agent-api.json
      const overrideEnv: NodeJS.ProcessEnv = {
        ...fromHomeEnv,
        COSYEE_API_URL: `http://127.0.0.1:${port}`,
        COSYEE_AGENT_TOKEN: 'env-wins-tok',
      };
      const r7 = await runCli(['sites'], overrideEnv);
      expect(r7.status, r7.stderr).toBe(0);
      expect(received[5]).toMatchObject({
        method: 'GET',
        url: '/api/browser/agent/sites?profile=default',
        token: 'env-wins-tok',
      });

      // HOME/USERPROFILE 指向别处时，通过 COSYEE_AGENT_API_FILE 找到 agent-api.json
      const isolatedApiFile = path.join(dir, 'isolated-data', 'agent-api.json');
      fs.mkdirSync(path.dirname(isolatedApiFile), { recursive: true });
      fs.writeFileSync(
        isolatedApiFile,
        JSON.stringify({ url: `http://127.0.0.1:${port}`, token: 'explicit-file-tok', pid: process.pid }),
      );
      const explicitPluginDir = path.join(dir, 'plugin-explicit');
      ensureBrowserPlugin({
        pluginDir: explicitPluginDir,
        dataDir,
        install: install(fakeBin()),
        platform: process.platform,
        agentApiFile: isolatedApiFile,
      });
      const explicitWrapper = path.join(explicitPluginDir, 'bin', 'cosyee-browser');
      const runExplicitCli = (args: string[], env: NodeJS.ProcessEnv) => spawnCliAsync(explicitWrapper, args, env);
      const r8 = await runExplicitCli(['sites'], { ...cleanEnv, COSYEE_HOME: '' });
      expect(r8.status, r8.stderr).toBe(0);
      expect(received[6]).toMatchObject({
        method: 'GET',
        url: '/api/browser/agent/sites?profile=default',
        token: 'explicit-file-tok',
      });

      // 环境变量令牌过期返回 403 时，自动用 COSYEE_AGENT_API_FILE 里的新令牌重试一次成功
      const authTokens: string[] = [];
      const authServer = http.createServer((req, res) => {
        const tok = String(req.headers['x-cosyee-agent-token'] || '');
        authTokens.push(tok);
        res.setHeader('content-type', 'application/json');
        if (tok !== 'fresh-browser-tok') {
          res.statusCode = 403;
          res.end(JSON.stringify({ error: '缺少或错误的代理访问令牌' }));
          return;
        }
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true }));
      });
      await new Promise<void>((resolve) => authServer.listen(0, '127.0.0.1', resolve));
      const authPort = (authServer.address() as { port: number }).port;
      try {
        fs.writeFileSync(
          isolatedApiFile,
          JSON.stringify({ url: `http://127.0.0.1:${authPort}`, token: 'fresh-browser-tok', pid: process.pid }),
        );
        const r9 = await runExplicitCli(['sites'], {
          ...cleanEnv,
          COSYEE_HOME: '',
          COSYEE_API_URL: `http://127.0.0.1:${authPort}`,
          COSYEE_AGENT_TOKEN: 'stale-browser-tok',
        });
        expect(r9.status, r9.stderr).toBe(0);
        expect(JSON.parse(r9.stdout)).toEqual({ ok: true });
        expect(authTokens).toEqual(['stale-browser-tok', 'fresh-browser-tok']);
      } finally {
        await new Promise<void>((resolve) => authServer.close(() => resolve()));
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20_000);

  it('agentHome：只在调用 $BIN 时临时设置 HOME/USERPROFILE，不全局导出也不破坏 sites 分支', async () => {
    const script = wrapperScript({
      bin: 'C:/Users/real/agent-browser.exe',
      dataDir: 'C:/Users/real/browser',
      skillsDir: 'C:/Users/real/skills',
      agentHome: "C:/Users/real's home",
    });
    expect(script).toContain(`AB_HOME='C:/Users/real'\\''s home'`);
    expect(script).not.toMatch(/^\s*export\s+(?:HOME|USERPROFILE)=/m);
    // 所有调用 "$BIN" 的命令行都必须带 HOME="$AB_HOME" USERPROFILE="$AB_HOME"
    const binInvokeLines = script
      .split('\n')
      .filter((line) => line.includes('"$BIN"') && !line.includes('if [ -z "$BIN"'));
    expect(binInvokeLines.length).toBe(3);
    for (const line of binInvokeLines) {
      expect(line).toContain('HOME="$AB_HOME" USERPROFILE="$AB_HOME"');
    }

    // ensureBrowserPlugin 在 Windows 下将 agentHome 反斜杠转为正斜杠
    const winPlugin = path.join(dir, 'win-home-plugin');
    ensureBrowserPlugin({
      pluginDir: winPlugin,
      dataDir: 'C:\\Users\\real\\browser',
      install: install('C:\\Users\\real\\agent-browser.exe', 'C:\\Users\\real\\skills'),
      agentHome: 'C:\\Users\\real',
      platform: 'win32',
    });
    const winWrapper = fs.readFileSync(path.join(winPlugin, 'bin', 'cosyee-browser'), 'utf8');
    expect(winWrapper).toContain("AB_HOME='C:/Users/real'");

    // 真实 sh 执行验证：外部 HOME/USERPROFILE 被账号隔离改写后，$BIN 收到 canonical home，sites 仍读外部 HOME
    const sh = findSh();
    if (!sh) return;
    const pluginDir = path.join(dir, 'plugin-home');
    const dataDir = path.join(dir, 'data-home');
    const canonicalHome = path.join(dir, 'canonical-home');
    const isolatedHome = path.join(dir, 'isolated-home');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(canonicalHome, { recursive: true });
    fs.mkdirSync(path.join(isolatedHome, '.cosyee'), { recursive: true });
    const envLog = path.join(dir, 'env.log');
    const fakeEnvBin = path.join(dir, 'fake-ab-env');
    const toPosix = (p: string) => (process.platform === 'win32' ? p.replace(/\\/g, '/') : p);
    fs.writeFileSync(
      fakeEnvBin,
      `#!/bin/sh
if command -v cygpath >/dev/null; then HOME=$(cygpath -am "$HOME"); USERPROFILE=$(cygpath -am "$USERPROFILE"); fi
printf 'HOME=%s USERPROFILE=%s ARGS=%s\\n' "$HOME" "$USERPROFILE" "$*" >> '${toPosix(envLog)}'
case " $* " in
  *" eval "*) echo '{"success":true,"data":{"result":"Mozilla/5.0 HeadlessChrome/158.0.0.0 Safari/537.36"}}' ;;
  *" get cdp-url "*) [ -n "\${FAKE_NO_CDP:-}" ] || echo '{"success":true,"data":{"cdpUrl":"ws://127.0.0.1:9999/devtools/browser/x"}}' ;;
esac
`,
      { mode: 0o755 },
    );
    ensureBrowserPlugin({
      pluginDir,
      dataDir,
      install: install(fakeEnvBin),
      agentHome: canonicalHome,
      agentApiFile: null,
      platform: process.platform,
    });
    const wrapper = path.join(pluginDir, 'bin', 'cosyee-browser');
    execFileSync(sh, ['-n', wrapper]);

    useFakeBrowser(wrapper, sh);
    const srv = await startCdpServer();
    try {
      const isolatedEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: toPosix(isolatedHome),
        USERPROFILE: toPosix(isolatedHome),
        COSYEE_API_URL: srv.url,
        COSYEE_AGENT_TOKEN: 'home-tok',
      };
      delete isolatedEnv.COSYEE_AGENT_API_FILE;
      delete isolatedEnv.COSYEE_HOME;
      delete isolatedEnv.COSYEE_BROWSER_CALLER;

      const r1 = await spawnCliAsync(wrapper, ['skills', 'get', 'core'], isolatedEnv);
      expect(r1.status).toBe(0);
      const r2 = await spawnCliAsync(wrapper, ['get', 'url'], isolatedEnv);
      expect(r2.status).toBe(0);

      const expectedHome = toPosix(canonicalHome);
      const lines = fs.readFileSync(envLog, 'utf8').trim().split('\n');
      expect(lines.length).toBe(2); // skills + get url
      for (const line of lines) {
        expect(line).toContain(`HOME=${expectedHome} `);
        expect(line).toContain(`USERPROFILE=${expectedHome} `);
      }
    } finally {
      await srv.close();
    }
  });
});

describe('官方 skill 文档下载', () => {
  const tree = {
    tree: [
      { path: 'skill-data/core/SKILL.md', type: 'blob', size: 10 },
      { path: 'skill-data/core/references/commands.md', type: 'blob', size: 10 },
      { path: 'skill-data/core', type: 'tree' },
      { path: 'skill-data/../evil/x.md', type: 'blob', size: 1 },
      { path: 'skill-data/big/SKILL.md', type: 'blob', size: 10 * 1024 * 1024 },
      { path: 'src/main.rs', type: 'blob', size: 1 },
    ],
  };
  const make = (fetchFn: typeof fetch, version = '0.44.0') => {
    const root = path.join(dir, 'ab');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'agent-browser'), '', { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({ version }));
    return new BrowserInstall({ rootDir: () => root, env: () => ({}), platform: 'darwin', fetch: fetchFn });
  };
  const okFetch = () =>
    vi.fn<typeof fetch>(async (u) => {
      const url = String(u);
      if (url.startsWith('https://api.github.com/')) return new Response(JSON.stringify(tree));
      return new Response(`内容 ${url.split('/v0.44.0/')[1]}`);
    });

  it('只下载 skill-data 下安全的路径，记下版本；版本一致不再下载', async () => {
    const f = okFetch();
    const b = make(f);
    await b.ensureSkills();
    const sd = b.skillsDir();
    expect(f.mock.calls[0]![0]).toBe('https://api.github.com/repos/vercel-labs/agent-browser/git/trees/v0.44.0?recursive=1');
    expect(fs.readFileSync(path.join(sd, 'core', 'SKILL.md'), 'utf8')).toBe('内容 skill-data/core/SKILL.md');
    expect(fs.readFileSync(path.join(sd, 'core', 'references', 'commands.md'), 'utf8')).toBe('内容 skill-data/core/references/commands.md');
    expect(fs.readFileSync(path.join(sd, '.version'), 'utf8')).toBe('0.44.0\n');
    expect(fs.existsSync(path.join(sd, 'big'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'ab', 'evil'))).toBe(false);
    expect(f.mock.calls).toHaveLength(3);
    expect(fs.readdirSync(path.join(dir, 'ab')).filter((n) => n.startsWith('.skill-data-'))).toEqual([]);
    await b.ensureSkills();
    expect(f.mock.calls).toHaveLength(3);
  });

  it('失败只记日志、不抛错，旧文档保留；没装或自定义程序时不下载', async () => {
    const f = vi.fn<typeof fetch>(async () => new Response('x', { status: 500 }));
    const b = make(f);
    fs.mkdirSync(path.join(b.skillsDir(), 'core'), { recursive: true });
    fs.writeFileSync(path.join(b.skillsDir(), 'core', 'SKILL.md'), '旧');
    await expect(b.ensureSkills()).resolves.toBeUndefined();
    expect(b.logs.read().lines.join('\n')).toContain('官方 skill 文档下载失败');
    expect(fs.readFileSync(path.join(b.skillsDir(), 'core', 'SKILL.md'), 'utf8')).toBe('旧');

    const g = okFetch();
    await new BrowserInstall({ rootDir: () => path.join(dir, 'none'), env: () => ({}), fetch: g }).ensureSkills();
    await new BrowserInstall({ rootDir: () => path.join(dir, 'ab'), env: () => ({ COSYEE_AGENT_BROWSER: '/x' }), fetch: g }).ensureSkills();
    expect(g).not.toHaveBeenCalled();
  });
});
