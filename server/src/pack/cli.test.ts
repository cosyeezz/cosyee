import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { defaultAgentApiFile } from '../agentApiCli.js';
import { packAgentRoutes } from './api.js';
import { ensurePackPlugin, packCliSource, packWrapperScript } from './cli.js';
import type { PackJob, PackManager } from './manager.js';

const WIN = process.platform === 'win32';

let tmp: string;
let cli: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-pack-cli-'));
  cli = path.join(tmp, 'cosyee-offices.mjs');
  fs.writeFileSync(cli, packCliSource('offices'));
});
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('packCliSource', () => {
  it('生成的源码能通过 node --check', () => {
    for (const pack of ['offices', 'toolkit']) {
      const file = path.join(tmp, `check-${pack}.mjs`);
      fs.writeFileSync(file, packCliSource(pack));
      expect(() => execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' })).not.toThrow();
    }
  });

  it('零依赖、按包名生成、模型可见文本不带品牌名', () => {
    const src = packCliSource('toolkit');
    expect(src).toContain("const PACK = 'toolkit';");
    expect(src).not.toContain('__PACK__');
    expect(src).not.toContain('Cosyee');
    for (const m of src.matchAll(/^import .* from '([^']+)';$/gm)) expect(m[1]).toMatch(/^node:/);
    expect(src).toContain('const CMD_META = /([()\\][%!^"`<>&|;, *?])/g;');
  });

  it('包名不合法时报错', () => {
    expect(() => packCliSource("x'; process.exit(1); '")).toThrow('包名不合法');
    expect(() => packCliSource('../x')).toThrow('包名不合法');
  });
});

describe('包装脚本与插件目录', () => {
  it('sh 包装内容', () => {
    const script = packWrapperScript({ nodeBin: "/opt/it's/node", cliScript: '/p/bin/cosyee-offices.mjs', isElectron: false });
    expect(script.startsWith('#!/bin/sh\n')).toBe(true);
    expect(script).toContain(`exec '/opt/it'\\''s/node' '/p/bin/cosyee-offices.mjs' "$@"`);
    expect(script).not.toContain('ELECTRON_RUN_AS_NODE');
    expect(script).not.toContain('\r');
    expect(packWrapperScript({ nodeBin: 'n', cliScript: 'c', isElectron: true })).toContain('export ELECTRON_RUN_AS_NODE=1\nexec ');
  });

  it('ensurePackPlugin 写出 CLI、包装、plugin.json，并按模板变量渲染入口 skill', () => {
    const pluginDir = path.join(tmp, 'plugin dir');
    const assetDir = path.join(tmp, 'assets');
    fs.mkdirSync(path.join(assetDir, 'references'), { recursive: true });
    fs.writeFileSync(path.join(assetDir, 'SKILL.md'), '---\nname: offices\n---\n运行 {{W}} doctor；子 skill 在 {{PACKS_DIR}}/docx；{{EXTRA}}\n');
    fs.writeFileSync(path.join(assetDir, 'references', 'a.md'), '{{W}}\n');

    const out = ensurePackPlugin({
      pluginDir,
      pack: 'offices',
      assetDir,
      vars: { EXTRA: '附加', W: '不能覆盖' },
      evolveFooter: '复盘段落',
      nodePath: process.execPath,
      isElectron: false,
    });
    expect(out).toBe(pluginDir);
    const posix = (p: string) => (WIN ? p.replace(/\\/g, '/') : p);
    const wrapper = posix(path.join(pluginDir, 'bin', 'cosyee-offices'));
    expect(fs.readFileSync(path.join(pluginDir, 'bin', 'cosyee-offices.mjs'), 'utf8')).toBe(packCliSource('offices', posix(defaultAgentApiFile())));
    expect(fs.readFileSync(path.join(pluginDir, 'bin', 'cosyee-offices'), 'utf8')).toBe(
      packWrapperScript({
        nodeBin: posix(process.execPath),
        cliScript: `${wrapper}.mjs`,
        isElectron: false,
        agentApiFile: posix(defaultAgentApiFile()),
      }),
    );
    expect(JSON.parse(fs.readFileSync(path.join(pluginDir, '.claude-plugin', 'plugin.json'), 'utf8')).name).toBe('cosyee');
    const skill = fs.readFileSync(path.join(pluginDir, 'skills', 'offices', 'SKILL.md'), 'utf8');
    expect(skill).toContain(`运行 node "${wrapper}.mjs" doctor`);
    expect(skill).toContain(`子 skill 在 ${posix(path.join(pluginDir, 'packs', 'offices'))}/docx；附加`);
    expect(skill).toContain('复盘段落');
    expect(fs.readFileSync(path.join(pluginDir, 'skills', 'offices', 'references', 'a.md'), 'utf8')).toContain(wrapper);
    // 已有的 plugin.json 不覆盖
    fs.writeFileSync(path.join(pluginDir, '.claude-plugin', 'plugin.json'), '{"name":"x"}');
    ensurePackPlugin({ pluginDir, pack: 'offices', assetDir, vars: { EXTRA: '' }, isElectron: false });
    expect(fs.readFileSync(path.join(pluginDir, '.claude-plugin', 'plugin.json'), 'utf8')).toBe('{"name":"x"}');
  });

  it.runIf(!WIN)('sh 包装能直接执行', () => {
    const pluginDir = path.join(tmp, 'sh-plugin');
    const assetDir = path.join(tmp, 'sh-assets');
    fs.mkdirSync(assetDir, { recursive: true });
    fs.writeFileSync(path.join(assetDir, 'SKILL.md'), 'x\n');
    ensurePackPlugin({ pluginDir, pack: 'offices', assetDir, isElectron: false });
    const out = execFileSync(path.join(pluginDir, 'bin', 'cosyee-offices'), ['--help'], { stdio: 'pipe' });
    expect(out.toString()).toBe('');
  });
});

describe('生成的 CLI 对接 agent 接口', () => {
  const TOKEN = 'test-token';
  let server: http.Server;
  let url: string;
  const calls: string[] = [];
  let envChanges: Record<string, string> = {};
  let jobs: Map<string, PackJob>;
  /** target → 轮询几次后的结局 */
  let outcome: Map<string, { polls: number; state: 'done' | 'error'; error?: string }>;
  let prepareTargets: Map<string, string>;

  const start = (target: string): PackJob => {
    const job: PackJob = { id: `offices-${jobs.size + 1}`, target, state: 'running', error: null, startedAt: 0 };
    jobs.set(job.id, job);
    return { ...job };
  };

  const stub = {
    def: { id: 'offices' },
    doctor: () => ({ pack: 'offices', skills: [] }),
    install: (target: string) => start(target),
    prepare: (cmd: string) => (prepareTargets.has(cmd) ? start(prepareTargets.get(cmd)!) : null),
    runEnv: () => envChanges,
    jobDetail: () => '下载中 50%',
    async wait(id: string) {
      const job = jobs.get(id);
      if (!job) return null;
      const plan = outcome.get(job.target);
      if (plan && job.state === 'running' && --plan.polls <= 0) {
        job.state = plan.state;
        job.error = plan.error ?? null;
      }
      return { ...job };
    },
  } as unknown as PackManager;

  beforeAll(async () => {
    const routes = packAgentRoutes(new Map([['offices', stub]]));
    server = http.createServer((req, res) => {
      const u = new URL(req.url!, 'http://localhost');
      calls.push(`${req.method} ${u.pathname.replace('/api/offices/agent/', '')}`);
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.headers['x-cosyee-agent-token'] !== TOKEN) return send(401, { error: '未授权' });
      void routes({
        method: req.method!,
        pathname: u.pathname,
        query: u.searchParams,
        body: async () => {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
        },
      }).then((r) => (r ? send(r.status, r.body) : send(404, { error: '未找到' })));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  beforeEach(() => {
    calls.length = 0;
    envChanges = {};
    jobs = new Map();
    outcome = new Map();
    prepareTargets = new Map();
  });

  function run(args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cli, ...args], {
        cwd: tmp,
        env: { ...process.env, HOME: tmp, USERPROFILE: tmp, COSYEE_API_URL: url, COSYEE_AGENT_TOKEN: TOKEN, ...extraEnv },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  }

  it('无参数打印用法', async () => {
    const r = await run([]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('cosyee-offices <命令>');
    expect(r.stderr).not.toContain('rebuild');
    expect((await run(['--help'])).code).toBe(0);
  });

  it('非 toolkit 包不识别 rebuild', async () => {
    const r = await run(['rebuild']);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST', message: '未知命令：rebuild' } });
  });

  it('doctor 输出 JSON 信封；错误走统一格式', async () => {
    const r = await run(['doctor']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ ok: true, data: { pack: 'offices', skills: [] } });
    const bad = await run(['nope']);
    expect(bad.code).toBe(1);
    expect(JSON.parse(bad.stdout)).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
    const denied = await run(['doctor'], { COSYEE_AGENT_TOKEN: 'wrong' });
    expect(JSON.parse(denied.stdout)).toEqual({ ok: false, error: { code: 'INTERNAL', message: '未授权' } });
    const offline = await run(['doctor'], { COSYEE_API_URL: 'http://127.0.0.1:1' });
    expect(JSON.parse(offline.stdout).error.code).toBe('NETWORK');
    const noService = await run(['doctor'], { COSYEE_API_URL: '', COSYEE_AGENT_TOKEN: '' });
    expect(JSON.parse(noService.stdout).error.code).toBe('INTERNAL');
  });

  it('notes / note add：经验库可写可读，下次 install 同一对象的信封计数加 1', async () => {
    const added = await run(['note', 'add', 'docx', '--type', 'quirk', '--step', 'run pandoc']);
    expect(added.code).toBe(0);
    expect(JSON.parse(added.stdout)).toMatchObject({ ok: true });
    const listed = await run(['notes', 'docx']);
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.stdout)).toMatchObject({ ok: true });
    outcome.set('docx', { polls: 1, state: 'done' });
    const r = await run(['install', 'docx']);
    expect(JSON.parse(r.stdout).notes).toMatchObject({ scope: 'offices:docx', count: 1 });
  });

  it('install 轮询到结束，进度写 stderr；失败给 INSTALL_FAILED', async () => {
    outcome.set('docx', { polls: 2, state: 'done' });
    const r = await run(['install', 'docx']);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out).toMatchObject({ ok: true, data: { jobId: 'offices-1', target: 'docx', state: 'done' } });
    // 输出过信封：带上该对象的经验库摘要
    expect(out.notes).toMatchObject({ scope: 'offices:docx' });
    expect(r.stderr).toContain('正在安装 docx');
    expect(r.stderr).toContain('下载中 50%');
    expect(calls.filter((c) => c === 'GET job')).toHaveLength(2);

    outcome.set('xlsx', { polls: 1, state: 'error', error: '磁盘满了' });
    const failed = await run(['install', 'xlsx']);
    expect(failed.code).toBe(1);
    expect(JSON.parse(failed.stdout).error).toMatchObject({ code: 'INSTALL_FAILED', message: '磁盘满了' });

    const invalid = await run(['install', '../etc']);
    expect(JSON.parse(invalid.stdout).error.code).toBe('BAD_REQUEST');
    expect(JSON.parse((await run(['install'])).stdout).error.code).toBe('BAD_REQUEST');
  });

  it('wait 续等已有任务；任务不存在给 NOT_FOUND', async () => {
    start('docx');
    outcome.set('docx', { polls: 2, state: 'done' });
    const r = await run(['wait', 'offices-1']);
    expect(JSON.parse(r.stdout)).toEqual({ ok: true, data: { jobId: 'offices-1', target: 'docx', state: 'done' } });
    expect(JSON.parse((await run(['wait', 'offices-9'])).stdout).error.code).toBe('NOT_FOUND');
  });

  it('env 输出可 eval 的语句，错误写 stderr', async () => {
    const extra = path.join(tmp, 'managed-bin');
    envChanges = { COSYEE_X: "it's", COSYEE_GONE: '', PATH: extra };
    const local = { COSYEE_GONE: '1' };

    const sh = await run(['env'], local);
    expect(sh.code).toBe(0);
    expect(sh.stdout).toContain("export COSYEE_X='it'\\''s'\n");
    expect(sh.stdout).toContain('unset COSYEE_GONE\n');
    const shDir = WIN ? extra.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_m, d: string) => `/${d.toLowerCase()}`) : extra;
    expect(sh.stdout).toContain(`export PATH='${shDir}:`);

    const ps = await run(['env', '--shell', 'powershell'], local);
    expect(ps.stdout).toContain("$env:COSYEE_X = 'it''s'\n");
    expect(ps.stdout).toContain('Remove-Item Env:COSYEE_GONE -ErrorAction SilentlyContinue\n');
    expect(ps.stdout.toLowerCase()).toContain(`$env:path = '${(extra + path.delimiter).toLowerCase()}`);

    const bad = await run(['env', '--shell=fish']);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toBe('');
    expect(JSON.parse(bad.stderr).error.code).toBe('BAD_REQUEST');
  });

  it('run：先补装依赖，再带着合并后的环境运行，透传输出与退出码', async () => {
    const nodeName = path.basename(process.execPath).replace(/\.exe$/i, '');
    prepareTargets.set(nodeName, 'python');
    outcome.set('python', { polls: 2, state: 'done' });
    envChanges = { COSYEE_X: 'from-server', PATH: path.dirname(process.execPath) };
    const script = 'process.stdout.write(JSON.stringify([process.env.COSYEE_X, process.argv.slice(1)])); process.exit(7)';
    const r = await run(['run', '--', nodeName, '-e', script, '--', 'a b', '--shell']);
    expect(r.stderr).toContain('正在安装 python');
    expect(r.stdout).toBe(JSON.stringify(['from-server', ['a b', '--shell']]));
    expect(r.code).toBe(7);
    expect(calls).toEqual(['POST prepare', 'GET job', 'GET job', 'GET env']);
  });

  it('run：带路径的命令不做补装；依赖装失败则不运行', async () => {
    const r = await run(['run', process.execPath, '-p', '1+1']);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe('2');
    expect(calls).toEqual(['GET env']);

    prepareTargets.set('soffice', 'office');
    outcome.set('office', { polls: 1, state: 'error', error: '请用系统包管理器安装' });
    const failed = await run(['run', 'soffice', '--version']);
    expect(failed.code).toBe(1);
    expect(failed.stdout).toBe('');
    expect(failed.stderr).toContain('"code":"INSTALL_FAILED"');
  });

  it('run：找不到命令时退出码 127', async () => {
    const r = await run(['run', 'definitely-not-a-command-xyz']);
    expect(r.code).toBe(127);
    expect(r.stderr).toContain('找不到命令：definitely-not-a-command-xyz');
    expect(JSON.parse((await run(['run', '--'])).stderr).error.code).toBe('BAD_REQUEST');
  });

  it.runIf(WIN)('Windows：按 PATH + PATHEXT 找到 .cmd，参数原样到达（转发 %* 的批处理）', async () => {
    const dir = path.join(tmp, 'batch dir (x86) & co');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'echo.cjs'), 'process.stdout.write(JSON.stringify(process.argv.slice(2))); process.exit(5);\n');
    // 与 npm 生成的 .cmd 垫片一样，用 %* 转发
    fs.writeFileSync(path.join(dir, 'echoargs.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0echo.cjs" %*\r\n`);
    envChanges = { PATH: dir };
    const tricky = [
      'plain', 'a b', 'quo"te', '"quoted"', 'amp&whoami', 'pipe|more', 'gt>out.txt', 'lt<in', '%PATH%', '%', '100%', 'caret^x', '^^',
      'bang!PATH!', '(paren)', 'semi;comma,', 'star*?', 'trail\\', 'trail space\\', 'back\\"slash', '', "single'q", '中文 参数', '"&echo pwned&"',
    ];
    const r = await run(['run', 'echoargs', ...tricky]);
    expect(r.stderr).toBe('');
    expect(JSON.parse(r.stdout)).toEqual(tricky);
    expect(r.code).toBe(5);
    expect(fs.existsSync(path.join(tmp, 'out.txt'))).toBe(false);

    const newline = await run(['run', 'echoargs', 'a\nb']);
    expect(newline.code).toBe(1);
    expect(newline.stderr).toContain('不能有换行');
  });

  it.runIf(WIN)('Windows：不转发参数的批处理只转义一层', async () => {
    const dir = path.join(tmp, 'batch-plain');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'first.bat'), '@echo off\r\necho [%~1]\r\n');
    envChanges = { PATH: dir };
    const r = await run(['run', 'first', 'a b']);
    expect(r.stdout.trim()).toBe('[a b]');
    expect(r.code).toBe(0);
  });
});

describe('toolkit CLI rebuild 子命令', () => {
  const TOKEN = 'rebuild-token';
  let toolkitCli: string;
  let server: http.Server;
  let url: string;
  let lastReq: { method: string; pathname: string; body: Record<string, unknown> } | null = null;
  let handler: (req: http.IncomingMessage, res: http.ServerResponse, body: Record<string, unknown>) => void;

  beforeAll(async () => {
    toolkitCli = path.join(tmp, 'cosyee-toolkit.mjs');
    fs.writeFileSync(toolkitCli, packCliSource('toolkit'));
    server = http.createServer((req, res) => {
      const u = new URL(req.url!, 'http://localhost');
      if (req.headers['x-cosyee-agent-token'] !== TOKEN) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: '未授权' }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
        lastReq = { method: req.method!, pathname: u.pathname, body };
        handler(req, res, body);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  beforeEach(() => {
    lastReq = null;
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, stage: 'draining', message: '编译完成' }));
    };
  });

  function runToolkit(args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: tmp, USERPROFILE: tmp, COSYEE_API_URL: url, COSYEE_AGENT_TOKEN: TOKEN };
      delete env.COSYEE_SESSION_ID;
      Object.assign(env, extraEnv);
      const child = spawn(process.execPath, [toolkitCli, ...args], {
        cwd: tmp,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  }

  it('rebuild 缺少网关或使用阻断端口时不连接，公网目标经网关，关闭时直连', async () => {
    const env = { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: '', http_proxy: '', NO_PROXY: 'example.test' };
    for (const proxy of ['', 'http://127.0.0.1:1']) {
      const r = await runToolkit(['rebuild'], { ...env, HTTP_PROXY: proxy, http_proxy: proxy });
      expect(r.code).toBe(1);
      expect(r.stdout + r.stderr).toContain('网关未就绪');
      expect(lastReq).toBeNull();
    }
    const routed = await runToolkit(['rebuild'], { ...env, HTTP_PROXY: url, http_proxy: url, COSYEE_API_URL: 'http://example.test' });
    expect(routed.code).toBe(0);
    expect(lastReq).toMatchObject({ pathname: '/api/toolkit/agent/rebuild' });
    lastReq = null;
    const direct = await runToolkit(['rebuild'], { NODE_USE_ENV_PROXY: '0', HTTP_PROXY: 'http://127.0.0.1:1' });
    expect(direct.code).toBe(0);
    expect(lastReq).toBeTruthy();
  });

  it('rebuild 对 HTTPS 使用 CONNECT，直连网段不经过网关', async () => {
    const seen: string[] = [];
    server.once('connect', (req, socket) => {
      seen.push(req.url!);
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
    });
    const env = { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: url, https_proxy: url, NO_PROXY: '127.0.0.0/8,example.test' };
    const rejected = await runToolkit(['rebuild'], { ...env, COSYEE_API_URL: 'https://example.test' });
    expect(seen).toEqual(['example.test:443']);
    expect(rejected.code).toBe(1);
    const direct = await runToolkit(['rebuild'], { ...env, HTTP_PROXY: 'http://127.0.0.1:2', http_proxy: 'http://127.0.0.1:2' });
    expect(direct.code).toBe(0);
    expect(lastReq).toBeTruthy();
  });

  it('toolkit usage 包含 rebuild 说明', async () => {
    const r = await runToolkit(['--help']);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('rebuild');
    expect(r.stderr).not.toContain('Cosyee');
  });

  it('rebuild 发出正确请求体，draining 时打印 message 并追加续接提示', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, stage: 'draining', message: '拉取并编译完成' }));
    };
    const r = await runToolkit(['rebuild'], { COSYEE_SESSION_ID: 'sess-42' });
    expect(r.code).toBe(0);
    expect(lastReq).toEqual({
      method: 'POST',
      pathname: '/api/toolkit/agent/rebuild',
      body: { sessionId: 'sess-42', cwd: fs.realpathSync(tmp) },
    });
    expect(r.stdout).toBe('拉取并编译完成\n已开始排空与重启，本轮将结束，重启后会自动续接。\n');

    // 未设置 COSYEE_SESSION_ID 时不带 sessionId
    const r2 = await runToolkit(['rebuild']);
    expect(r2.code).toBe(0);
    expect(lastReq?.body).toEqual({ cwd: fs.realpathSync(tmp) });
  });

  it('rebuild 返回 ok=false 时原样打印 message 并以退出码 1 退出', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, stage: 'build-failed', message: '编译失败：TS2307' }));
    };
    const r = await runToolkit(['rebuild']);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('编译失败：TS2307\n');
    expect(r.stdout).not.toContain('已开始排空与重启');
  });

  it('rebuild 请求过程中连接被断开时按排空重启处理，退出码 0', async () => {
    handler = (req) => {
      req.socket.destroy();
    };
    const r = await runToolkit(['rebuild']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('已开始排空与重启，本轮将结束，重启后会自动续接。\n');
  });
});
