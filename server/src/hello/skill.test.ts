import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HELLO_INDEX_LIMIT } from '../evolve/roots.js';
import { normalizeDir } from '../paths.js';
import { encodeCwd } from '../engine/shared/pathIds.js';
import {
  ensureHelloPlugin,
  HELLO_FULL_SKILL,
  HELLO_SKILL_NAME,
  helloCliSource,
  helloWrapperPath,
  helloWrapperScript,
} from './skill.js';

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCli(
  cliPath: string,
  args: string[],
  opts: { cwd: string; env?: Record<string, string | undefined> },
): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [cliPath, ...args],
      {
        cwd: opts.cwd,
        env: { ...process.env, ...opts.env },
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        const code = err && typeof (err as NodeJS.ErrnoException).code === 'number'
          ? Number((err as NodeJS.ErrnoException).code)
          : err
            ? 1
            : 0;
        resolve({ code, stdout: stdout.toString(), stderr: stderr.toString() });
      },
    );
  });
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function initSampleRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test User']);

  // 源码文件与提交记录（供 read 的 git log 验证）
  fs.mkdirSync(path.join(repoDir, 'src', 'auth', 'oauth'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'src', 'billing'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'auth', 'login.ts'), 'export const login = () => true;\n');
  fs.writeFileSync(path.join(repoDir, 'src', 'auth', 'oauth', 'callback.ts'), 'export const cb = () => true;\n');
  fs.writeFileSync(path.join(repoDir, 'src', 'billing', 'invoice.ts'), 'export const inv = () => 1;\n');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'feat: init auth and billing']);

  fs.appendFileSync(path.join(repoDir, 'src', 'auth', 'oauth', 'callback.ts'), '// fix token\n');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'fix: oauth callback token refresh']);

  // 2 个领域 / 3 个叶子样例
  const helloDir = path.join(repoDir, 'docs', 'hello');
  fs.mkdirSync(path.join(helloDir, 'auth'), { recursive: true });
  fs.mkdirSync(path.join(helloDir, 'billing'), { recursive: true });

  fs.writeFileSync(
    path.join(helloDir, 'index.md'),
    '- auth 认证登录：账号登录与 OAuth 回调\n- billing 账单计费：发票生成与对账\n',
  );
  fs.writeFileSync(
    path.join(helloDir, 'auth', 'index.md'),
    '- 登录流程：密码与会话签发 → login.md\n- OAuth 回调：第三方令牌刷新 → oauth.md\n',
  );
  fs.writeFileSync(
    path.join(helloDir, 'billing', 'index.md'),
    '- 发票生成：月结账单导出 → invoice.md\n',
  );
  fs.writeFileSync(
    path.join(helloDir, 'auth', 'login.md'),
    `---
paths:
  - src/auth
---
## 概要
登录入口在 src/auth/login.ts。

## 踩坑
无。

## 关键变更
无。
`,
  );
  fs.writeFileSync(
    path.join(helloDir, 'auth', 'oauth.md'),
    `---
paths:
  - src/auth/oauth
---
## 概要
OAuth 回调入口在 src/auth/oauth/callback.ts。

## 踩坑
刷新令牌并发竞争导致失效。

## 关键变更
引入单飞锁避免重复刷新。
`,
  );
  fs.writeFileSync(
    path.join(helloDir, 'billing', 'invoice.md'),
    `---
paths: [src/billing/invoice.ts]
---
## 概要
发票导出入口在 src/billing/invoice.ts。

## 踩坑
跨月时区偏移。

## 关键变更
统一按 UTC+8 切分账期。
`,
  );
}

interface RecordedReport {
  token: string;
  body: Record<string, unknown>;
}

async function startMockReportServer(): Promise<{
  url: string;
  reports: RecordedReport[];
  events: Record<string, unknown>[];
  close: () => Promise<void>;
}> {
  const reports: RecordedReport[] = [];
  const events: Record<string, unknown>[] = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/evolve/hello-event') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        events.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    if (req.method === 'POST' && req.url === '/api/evolve/report') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        reports.push({
          token: String(req.headers['x-cosyee-agent-token'] || ''),
          body,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('failed to bind mock server');
  return {
    url: `http://127.0.0.1:${addr.port}`,
    reports,
    events,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

let tmpRoot: string;
beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hello-skill-'));
});
afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('cosyee:hello 插件渲染与包装脚本', () => {
  it('生成 SKILL.md、global.md、包装脚本与 CLI，且格式符合约束', () => {
    expect(HELLO_SKILL_NAME).toBe('hello');
    expect(HELLO_FULL_SKILL).toBe('cosyee:hello');

    const pluginDir = path.join(tmpRoot, 'plugin');
    const assetsRoot = path.join(tmpRoot, 'user-assets');
    ensureHelloPlugin({
      pluginDir,
      platform: 'win32',
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      isElectron: true,
      assetsRoot,
    });

    const wrapper = helloWrapperPath(pluginDir);
    const cli = path.join(pluginDir, 'bin', 'cosyee-hello.mjs');
    const skillMd = path.join(pluginDir, 'skills', 'hello', 'SKILL.md');
    const globalMd = path.join(pluginDir, 'skills', 'hello', 'global.md');

    expect(fs.existsSync(wrapper)).toBe(true);
    expect(fs.existsSync(cli)).toBe(true);
    expect(fs.existsSync(skillMd)).toBe(true);
    expect(fs.existsSync(globalMd)).toBe(true);
    expect(fs.existsSync(path.join(pluginDir, '.claude-plugin', 'plugin.json'))).toBe(true);

    const md = fs.readFileSync(skillMd, 'utf8');
    const posixWrapper = `node "${cli.replace(/\\/g, '/')}"`;
    expect(md).toMatch(/^---\nname: hello\ndescription: /);
    expect(md).toContain(`allowed-tools: Bash(${posixWrapper} *)`);
    expect(md).toMatch(new RegExp(`^!\`${posixWrapper.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} root\`$`, 'm'));
    expect(md).not.toContain('{{');
    expect(md.replaceAll(posixWrapper, '').toLowerCase()).not.toContain('cosyee');

    const globalText = fs.readFileSync(globalMd, 'utf8');
    expect(globalText).toContain('## 偏好');
    expect(globalText).toContain('## 经验');
    expect(globalText).toContain('## 环境');

    const sh = fs.readFileSync(wrapper, 'utf8');
    expect(sh).toContain('export ELECTRON_RUN_AS_NODE=1');
    expect(sh).toContain(`export COSYEE_USER_ASSETS_ROOT='${assetsRoot.replace(/\\/g, '/')}'`);
    expect(sh).toContain('export COSYEE_AGENT_API_FILE=');

    const shNoElectron = helloWrapperScript({
      nodeBin: '/usr/bin/node',
      cliScript: '/opt/cosyee-hello.mjs',
      isElectron: false,
    });
    expect(shNoElectron).not.toContain('ELECTRON_RUN_AS_NODE');
    expect(shNoElectron).not.toContain('COSYEE_USER_ASSETS_ROOT');
    expect(shNoElectron).not.toContain('COSYEE_AGENT_API_FILE');
  });
});

describe('cosyee-hello CLI 子命令', () => {
  it('覆盖 root / open / read / read --path / section / miss / check 与 worktree wsKey 归并', async () => {
    const pluginDir = path.join(tmpRoot, 'plugin');
    const assetsRoot = path.join(tmpRoot, 'assets');
    const repoDir = path.join(tmpRoot, 'my repo');
    const emptyDir = path.join(tmpRoot, 'empty-dir');
    const wtDir = path.join(tmpRoot, 'wt-branch');
    fs.mkdirSync(emptyDir, { recursive: true });
    initSampleRepo(repoDir);

    ensureHelloPlugin({ pluginDir, assetsRoot });
    const cliPath = path.join(pluginDir, 'bin', 'cosyee-hello.mjs');
    expect(helloCliSource()).toContain(`HELLO_INDEX_LIMIT = ${HELLO_INDEX_LIMIT}`);

    const mainKey = encodeCwd(normalizeDir(fs.realpathSync(repoDir)));
    const mock = await startMockReportServer();
    const apiEnv = {
      COSYEE_API_URL: mock.url,
      COSYEE_AGENT_TOKEN: 'tok-hello-test',
      COSYEE_SESSION_ID: 'sess-hello',
      COSYEE_USER_ASSETS_ROOT: assetsRoot,
      // 验证 CLI 忽略 CLAUDE_PROJECT_DIR，只使用 process.cwd()
      CLAUDE_PROJECT_DIR: emptyDir,
    };

    try {
      // 1. root：有索引时输出内容，无索引时输出初始化提示
      const rRoot = await runCli(cliPath, ['root'], { cwd: repoDir, env: apiEnv });
      expect(rRoot.code).toBe(0);
      expect(rRoot.stdout).toContain('auth 认证登录');
      expect(rRoot.stdout).toContain('billing 账单计费');
      expect(mock.events.at(-1)).toMatchObject({ wsKey: mainKey, cmd: 'root', sessionId: 'sess-hello', hit: true });

      const rEmpty = await runCli(cliPath, ['root'], { cwd: emptyDir, env: apiEnv });
      expect(rEmpty.code).toBe(0);
      expect(rEmpty.stdout).toContain('docs/hello/index.md');
      expect(rEmpty.stdout).toContain('- 领域关键词：一句话');

      // 2. open：批量输出第二层，超过 3 个报错
      const rOpen = await runCli(cliPath, ['open', 'auth', 'billing'], { cwd: repoDir, env: apiEnv });
      expect(rOpen.code).toBe(0);
      expect(rOpen.stdout).toContain('=== auth/index.md ===');
      expect(rOpen.stdout).toContain('OAuth 回调');
      expect(rOpen.stdout).toContain('=== billing/index.md ===');
      expect(rOpen.stdout).toContain('发票生成');
      expect(mock.events.at(-1)).toMatchObject({ cmd: 'open', args: 'auth billing' });

      const rOpenTooMany = await runCli(cliPath, ['open', 'a', 'b', 'c', 'd'], { cwd: repoDir, env: apiEnv });
      expect(rOpenTooMany.code).toBe(2);

      // 3. read：输出叶子与 git log -n 5
      const rRead = await runCli(cliPath, ['read', 'auth/oauth', 'billing/invoice.md'], { cwd: repoDir, env: apiEnv });
      expect(rRead.code).toBe(0);
      expect(rRead.stdout).toContain('=== auth/oauth.md ===');
      expect(rRead.stdout).toContain('引入单飞锁避免重复刷新');
      expect(rRead.stdout).toContain('fix: oauth callback token refresh');
      expect(rRead.stdout).toContain('=== billing/invoice.md ===');
      expect(rRead.stdout).toContain('feat: init auth and billing');
      expect(mock.events.at(-1)).toMatchObject({
        cmd: 'read',
        leaves: ['auth/oauth.md', 'billing/invoice.md'],
        paths: ['src/auth/oauth', 'src/billing/invoice.ts'],
        hit: true,
      });

      // 4. read --path：最长前缀优先（src/auth/oauth 优于 src/auth）
      const rPath = await runCli(cliPath, ['read', '--path', 'src\\auth\\oauth\\callback.ts'], {
        cwd: repoDir,
        env: apiEnv,
      });
      expect(rPath.code).toBe(0);
      const oauthPos = rPath.stdout.indexOf('=== auth/oauth.md ===');
      const loginPos = rPath.stdout.indexOf('=== auth/login.md ===');
      expect(oauthPos).toBeGreaterThanOrEqual(0);
      expect(loginPos).toBeGreaterThan(oauthPos);
      expect(mock.events.at(-1)).toMatchObject({ cmd: 'read', leaves: ['auth/oauth.md', 'auth/login.md'], hit: true });

      const rNoPath = await runCli(cliPath, ['read', '--path', 'src/unknown/foo.ts'], {
        cwd: repoDir,
        env: apiEnv,
      });
      expect(rNoPath.code).toBe(0);
      expect(rNoPath.stdout).toContain('未找到与路径');
      expect(mock.events.at(-1)).toMatchObject({ cmd: 'read', args: '--path src/unknown/foo.ts', leaves: [], hit: false });

      // 5. section：支持短名与 cosyee: 前缀，有内容时前置标题，缺失或纯空白输出空
      const projSecFile = path.join(assetsRoot, 'browser', 'projects', `${mainKey}.md`);
      fs.mkdirSync(path.dirname(projSecFile), { recursive: true });
      fs.writeFileSync(projSecFile, '本项目登录页地址：http://localhost:3000/login\n');

      const rSec1 = await runCli(cliPath, ['section', 'browser'], {
        cwd: repoDir, env: { ...apiEnv, COSYEE_USER_ASSETS_ROOT: '' },
      });
      expect(rSec1.code).toBe(0);
      expect(rSec1.stdout).toBe('## 本项目补充\n\n本项目登录页地址：http://localhost:3000/login\n');

      expect(mock.events.at(-1)).toMatchObject({ cmd: 'section', args: 'browser', hit: true });

      const rSec2 = await runCli(cliPath, ['section', 'cosyee:browser'], { cwd: repoDir, env: apiEnv });
      expect(rSec2.code).toBe(0);
      expect(rSec2.stdout).toBe('## 本项目补充\n\n本项目登录页地址：http://localhost:3000/login\n');

      // 已有标题时不重复前置；纯空白文件输出空
      const headedFile = path.join(assetsRoot, 'ship', 'projects', `${mainKey}.md`);
      fs.mkdirSync(path.dirname(headedFile), { recursive: true });
      fs.writeFileSync(headedFile, '## 本项目补充\n\n- 只推送到 staging\n');
      const rSecHeaded = await runCli(cliPath, ['section', 'ship'], { cwd: repoDir, env: apiEnv });
      expect(rSecHeaded.code).toBe(0);
      expect(rSecHeaded.stdout).toBe('## 本项目补充\n\n- 只推送到 staging\n');

      const blankFile = path.join(assetsRoot, 'twofa', 'projects', `${mainKey}.md`);
      fs.mkdirSync(path.dirname(blankFile), { recursive: true });
      fs.writeFileSync(blankFile, '   \n\n  ');
      const rSecBlank = await runCli(cliPath, ['section', '2fa'], { cwd: repoDir, env: apiEnv });
      expect(rSecBlank.code).toBe(0);
      expect(rSecBlank.stdout).toBe('');

      const rSecMissing = await runCli(cliPath, ['section', 'video'], { cwd: repoDir, env: apiEnv });
      expect(rSecMissing.code).toBe(0);
      expect(rSecMissing.stdout).toBe('');

      // 6. miss：验证上报请求体与 encodeCwd 一致性
      const rMiss = await runCli(
        cliPath,
        ['miss', '--query', '支付回调超时', '--walked', 'billing/invoice', '--found', 'src/billing/webhook.ts', 'src/billing/retry.ts'],
        { cwd: repoDir, env: apiEnv },
      );
      expect(rMiss.code).toBe(0);
      expect(mock.reports).toHaveLength(1);
      expect(mock.reports[0]!.token).toBe('tok-hello-test');
      // miss 转发到统一上报接口 point=hello.miss；对象与标题由服务端按声明和 cwd 生成
      expect(mock.reports[0]!.body).toMatchObject({
        point: 'hello.miss',
        fields: { query: '支付回调超时', walked: 'billing/invoice', found: 'src/billing/webhook.ts\nsrc/billing/retry.ts' },
        sessionId: 'sess-hello',
      });
      expect(mock.reports[0]!.body).not.toHaveProperty('kind');
      expect(fs.realpathSync(String(mock.reports[0]!.body.cwd))).toBe(fs.realpathSync(repoDir));
      expect(mock.events.at(-1)).toMatchObject({ cmd: 'miss', args: '支付回调超时', hit: false });

      // 页脚写的是「逗号分隔」：一个参数里的逗号分隔路径拆成多行，与多个参数等价
      const rMissComma = await runCli(
        cliPath,
        ['miss', '--query', '逗号分隔', '--found', 'src/billing/webhook.ts, src/billing/retry.ts'],
        { cwd: repoDir, env: apiEnv },
      );
      expect(rMissComma.code).toBe(0);
      expect(mock.reports.at(-1)!.body).toMatchObject({ fields: { query: '逗号分隔', found: 'src/billing/webhook.ts\nsrc/billing/retry.ts' } });
      mock.reports.pop();

      // 7. check：正常时不发事件；超 300 字发 check 事件（带超限文件，服务端内部记 sys.index_overflow，不走 report）
      const rCheckOk = await runCli(cliPath, ['check'], { cwd: repoDir, env: apiEnv });
      expect(rCheckOk.code).toBe(0);
      expect(rCheckOk.stdout).toContain('正常');
      expect(mock.reports).toHaveLength(1);
      expect(mock.events.some((e) => e.cmd === 'check')).toBe(false);

      fs.writeFileSync(path.join(repoDir, 'docs', 'hello', 'auth', 'index.md'), '超'.repeat(HELLO_INDEX_LIMIT + 15));
      const rCheckOver = await runCli(cliPath, ['check'], { cwd: repoDir, env: apiEnv });
      expect(rCheckOver.code).toBe(0);
      expect(rCheckOver.stdout).toContain('超限');
      expect(mock.reports).toHaveLength(1);
      expect(mock.events.at(-1)).toMatchObject({
        cmd: 'check',
        wsKey: mainKey,
        over: [{ rel: 'auth/index.md', chars: HELLO_INDEX_LIMIT + 15 }],
      });

      // root 内部调用 check，上报失败时静默且不影响输出
      const rRootOffline = await runCli(cliPath, ['root'], {
        cwd: repoDir,
        env: {
          ...apiEnv,
          COSYEE_API_URL: 'http://127.0.0.1:1',
          COSYEE_AGENT_TOKEN: 'bad',
        },
      });
      expect(rRootOffline.code).toBe(0);
      expect(rRootOffline.stdout).toContain('auth 认证登录');

      // 8. worktree 下 wsKey 归并到主仓库
      git(repoDir, ['worktree', 'add', '-b', 'wt-test', wtDir]);
      try {
        const rWtSec = await runCli(cliPath, ['section', 'browser'], { cwd: wtDir, env: apiEnv });
        expect(rWtSec.code).toBe(0);
        expect(rWtSec.stdout).toBe('## 本项目补充\n\n本项目登录页地址：http://localhost:3000/login\n');

        const rWtMiss = await runCli(
          cliPath,
          ['miss', '--query', 'worktree 测试', '--walked', 'root', '--found', 'src/a.ts'],
          { cwd: wtDir, env: apiEnv },
        );
        expect(rWtMiss.code).toBe(0);
        const lastReport = mock.reports[mock.reports.length - 1]!;
        // 对象由服务端按 cwd 解析（helloWsKeyOf 把 worktree 归并到主仓库）；CLI 只带工作目录
        expect(lastReport.body.point).toBe('hello.miss');
        expect(fs.realpathSync(String(lastReport.body.cwd))).toBe(fs.realpathSync(wtDir));
      } finally {
        git(repoDir, ['worktree', 'remove', '--force', wtDir]);
      }
    } finally {
      await mock.close();
    }
  }, 30_000);

  it('环境变量令牌过期返回 403 时回退读 agent-api.json 重试；HOME 指向别处时通过 COSYEE_AGENT_API_FILE 找到文件', async () => {
    const pluginDir = path.join(tmpRoot, 'plugin-retry');
    const repoDir = path.join(tmpRoot, 'repo-retry');
    const fakeHome = path.join(tmpRoot, 'fake-home');
    const realDataDir = path.join(tmpRoot, 'real-data');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(realDataDir, { recursive: true });
    initSampleRepo(repoDir);

    const apiFile = path.join(realDataDir, 'agent-api.json');
    ensureHelloPlugin({ pluginDir, assetsRoot: null, agentApiFile: apiFile });
    const cliPath = path.join(pluginDir, 'bin', 'cosyee-hello.mjs');
    const wrapperText = fs.readFileSync(helloWrapperPath(pluginDir), 'utf8');
    expect(wrapperText).toContain(`export COSYEE_AGENT_API_FILE='${apiFile.replace(/\\/g, '/')}'`);

    const VALID_TOKEN = 'fresh-hello-token';
    const seenTokens: string[] = [];
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/evolve/report') {
        const tok = String(req.headers['x-cosyee-agent-token'] || '');
        seenTokens.push(tok);
        req.resume();
        req.on('end', () => {
          if (tok !== VALID_TOKEN) {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: '缺少或错误的代理访问令牌' }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    const serverUrl = `http://127.0.0.1:${port}`;
    fs.writeFileSync(apiFile, JSON.stringify({ url: serverUrl, token: VALID_TOKEN, pid: process.pid }), 'utf8');

    try {
      // 1. 环境变量带旧令牌 → 首次 403 → 用 COSYEE_AGENT_API_FILE 里的新令牌重试成功
      const rRetry = await runCli(
        cliPath,
        ['miss', '--query', '旧令牌重试测试'],
        {
          cwd: repoDir,
          env: {
            HOME: fakeHome,
            USERPROFILE: fakeHome,
            COSYEE_HOME: '',
            COSYEE_AGENT_API_FILE: apiFile,
            COSYEE_API_URL: serverUrl,
            COSYEE_AGENT_TOKEN: 'stale-env-token',
          },
        },
      );
      expect(rRetry.code, rRetry.stderr).toBe(0);
      expect(seenTokens).toEqual(['stale-env-token', VALID_TOKEN]);

      // 2. 不设 COSYEE_API_URL / COSYEE_AGENT_TOKEN 且 HOME 指向空目录，通过脚本内置路径 定位成功
      seenTokens.length = 0;
      const rFromFile = await runCli(
        cliPath,
        ['miss', '--query', '独立路径定位测试'],
        {
          cwd: repoDir,
          env: {
            HOME: fakeHome,
            USERPROFILE: fakeHome,
            COSYEE_HOME: '',
            COSYEE_AGENT_API_FILE: '',
            COSYEE_API_URL: '',
            COSYEE_AGENT_TOKEN: '',
          },
        },
      );
      expect(rFromFile.code, rFromFile.stderr).toBe(0);
      expect(seenTokens).toEqual([VALID_TOKEN]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
