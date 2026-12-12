import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { useFakeBrowser } from './browser/fakeBrowser.testHelper.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BrowserInstall } from './browser/install.js';
import { ensureBrowserPlugin } from './browser/skill.js';
import { browserEnvelopeScript, CLI_ENVELOPE_CONST, ENVELOPE_TEMPLATES, cliEnvelopeSource } from './cliEnvelope.js';
import { judgeCliEvent, normalizeCliEvent } from './evolve/cliEvents.js';
import { EvolveService } from './evolve/service.js';
import { videoCliSource } from './video/skill.js';

function findSh(): string | null {
  if (process.platform !== 'win32') return 'sh';
  for (const p of ['C:\\Program Files\\Git\\bin\\sh.exe', 'C:\\Program Files\\Git\\usr\\bin\\sh.exe']) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

let tmp: string;
let home: string;
let pluginDir: string;
let wrapper: string;
let service: EvolveService | undefined;
let server: http.Server | undefined;
let cdpServer: http.Server | undefined;
let cdpUrl: string;
let events: unknown[];
const SH = findSh();

function handleAgentCdp(req: http.IncomingMessage, res: http.ServerResponse, port: number): boolean {
  if (req.method === 'GET' && req.url?.startsWith('/api/browser/agent/cdp')) {
    const u = new URL(req.url, 'http://127.0.0.1');
    const profile = u.searchParams.get('profile') || 'default';
    const caller = u.searchParams.get('caller') || 'main';
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`ws://127.0.0.1:${port}/api/browser/relay/${profile}/${caller}?t=relay-tok`);
    return true;
  }
  return false;
}

/** 假的 agent-browser：open 打到 rate.test 回 429，click @bad 失败，其余成功；stdout / stderr 内容固定便于逐字比较 */
function fakeBin(): string {
  const bin = path.join(tmp, 'fake-agent-browser');
  fs.writeFileSync(
    bin,
    `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(path.join(tmp, 'calls.log').replace(/\\/g, '/'))}
case " $* " in
  *" get cdp-url "*) exit 0 ;;
  *" eval navigator.userAgent"*) exit 0 ;;
  *"rate.test"*) echo "page text 1" ; echo "HTTP 429 Too Many Requests" >&2; exit 1 ;;
  *" click @bad"*) echo "partial out"; echo "✗ element not found" >&2; exit 1 ;;
  *) printf 'line one\\n  indented  line two\\n\\n' ; echo "progress note" >&2 ;;
esac
`,
    { mode: 0o755 },
  );
  return bin.replace(/\\/g, '/');
}

const calls = (): string[] => {
  try {
    return fs.readFileSync(path.join(tmp, 'calls.log'), 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
};

function run(args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [wrapper + '.mjs', ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      // HOME / USERPROFILE 也要隔离：envelope 会回退到 os.homedir()/.cosyee/agent-api.json，
      // 不隔离就会把测试里的合成 429 上报到真实服务端（rate.test 的 RATE_LIMITED）。
      HOME: home,
      USERPROFILE: home,
      COSYEE_HOME: home,
      COSYEE_AGENT_API_FILE: '',
      COSYEE_API_URL: '',
      COSYEE_AGENT_TOKEN: '',
      COSYEE_BROWSER_CALLER: '',
      COSYEE_BROWSER_INPUT: 'fast',
      COSYEE_SESSION_ID: 'sess1',
      COSYEE_TASK_ID: 'task1',
      ...env,
    },
  });
}

/** 异步执行包装脚本：测试进程里起的假服务端要能在命令运行期间响应 agent/cdp 和事件上报 */
function runAsync(args: string[], env: Record<string, string> = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [wrapper + '.mjs', ...args], {
      env: {
        ...process.env,
        // 同 run()：隔离 HOME / USERPROFILE 与 API 地址，避免上报打到真实服务端
        HOME: home,
        USERPROFILE: home,
        COSYEE_HOME: home,
        COSYEE_AGENT_API_FILE: '',
        COSYEE_API_URL: cdpUrl,
        COSYEE_AGENT_TOKEN: 'test-tok',
        COSYEE_BROWSER_CALLER: '',
        COSYEE_BROWSER_INPUT: 'fast',
        COSYEE_SESSION_ID: 'sess1',
        COSYEE_TASK_ID: 'task1',
        ...env,
      },
    });
    let stdout = '';
    let stderr = '';
    p.stdout.setEncoding('utf8').on('data', (c: string) => (stdout += c));
    p.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c));
    p.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

const envelopeLine = (stderr: string): Record<string, unknown> | null => {
  const l = stderr.split('\n').find((x) => x.startsWith('[envelope] '));
  return l ? (JSON.parse(l.slice('[envelope] '.length)) as Record<string, unknown>) : null;
};

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-envelope-'));
  home = path.join(tmp, 'home');
  fs.mkdirSync(home, { recursive: true });
  events = [];
  service = undefined;
  server = undefined;
  cdpServer = http.createServer((req, res) => {
    const port = (cdpServer!.address() as AddressInfo).port;
    if (handleAgentCdp(req, res, port)) return;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise<void>((r) => cdpServer!.listen(0, '127.0.0.1', r));
  cdpUrl = `http://127.0.0.1:${(cdpServer.address() as AddressInfo).port}`;
  pluginDir = path.join(tmp, 'plugin');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const install = { binPath: () => fakeBin(), skillsDir: () => path.join(tmp, 'skills') } as unknown as BrowserInstall;
  ensureBrowserPlugin({ pluginDir, dataDir, install, platform: process.platform, nodePath: process.execPath, isElectron: false, agentApiFile: null });
  wrapper = path.join(pluginDir, 'bin', 'cosyee-browser');
  useFakeBrowser(wrapper, SH);
});

afterEach(async () => {
  await service?.close();
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  await new Promise<void>((r) => (cdpServer ? cdpServer.close(() => r()) : r()));
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('信封运行时源码', () => {
  it('生成的浏览器助手与视频 CLI 能通过 node --check，且不含网页内容拼接入口', () => {
    const f = path.join(tmp, 'helper.mjs');
    fs.writeFileSync(f, browserEnvelopeScript());
    execFileSync(process.execPath, ['--check', f]);
    const g = path.join(tmp, 'video.mjs');
    fs.writeFileSync(g, videoCliSource());
    execFileSync(process.execPath, ['--check', g]);
    // hint / next 只来自代码里的模板
    expect(cliEnvelopeSource()).toContain(JSON.stringify(ENVELOPE_TEMPLATES));
  });
});

describe.skipIf(!SH)('浏览器包装脚本：stdout 逐字一致、信封只写 stderr', () => {
  it('成功命令：stdout 与内层直接执行完全一致，stderr 原样保留', async () => {
    const wrapped = await runAsync(['get', 'url']);
    const inner = await runAsync(['get', 'url'], { COSYEE_ENV_INNER: '1' });
    expect(wrapped.status).toBe(0);
    expect(wrapped.stdout).toBe('line one\n  indented  line two\n\n');
    expect(wrapped.stdout).toBe(inner.stdout);
    expect(wrapped.stderr).toContain('progress note');
    expect(envelopeLine(wrapped.stderr)).toBeNull();
  });

  it('失败命令：stdout / 退出码与内层一致；没有需要提示的字段时不输出信封行', async () => {
    const wrapped = await runAsync(['click', '@bad']);
    const inner = await runAsync(['click', '@bad'], { COSYEE_ENV_INNER: '1' });
    expect(wrapped.status).toBe(1);
    expect(wrapped.status).toBe(inner.status);
    expect(wrapped.stdout).toBe('partial out\n');
    expect(wrapped.stdout).toBe(inner.stdout);
    expect(wrapped.stderr).toContain('✗ element not found');
    expect(envelopeLine(wrapped.stderr)).toBeNull();
  });

  it('同一命令连续失败 3 次：信封带 RETRY_LOOP 的 next，服务端判定 sys.retry_loop 并能 trace 到执行日志', async () => {
    service = new EvolveService({ dataHome: path.join(tmp, 'evolve'), sourceMode: () => false, sourceRepo: () => null, broadcast: () => {}, now: () => Date.now() });
    server = http.createServer((req, res) => {
      const port = (server!.address() as AddressInfo).port;
      if (handleAgentCdp(req, res, port)) return;
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        if (req.method === 'POST' && req.url === '/api/evolve/cli-event' && req.headers['x-cosyee-agent-token'] === 'tok') {
          const evt = normalizeCliEvent(JSON.parse(body));
          events.push(evt);
          if (typeof evt !== 'string') service!.recordCliEvent(evt);
        }
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const apiEnv = { COSYEE_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, COSYEE_AGENT_TOKEN: 'tok' };
    const first = await runAsync(['click', '@bad'], apiEnv);
    const second = await runAsync(['click', '@bad'], apiEnv);
    expect(envelopeLine(first.stderr)).toBeNull();
    expect(envelopeLine(second.stderr)).toBeNull();
    const third = await runAsync(['click', '@bad'], apiEnv);
    const line = envelopeLine(third.stderr)!;
    expect(line.code).toBe('RETRY_LOOP');
    expect(line.next).toEqual(ENVELOPE_TEMPLATES.RETRY_LOOP.next);
    expect(String(line.hint)).toContain(ENVELOPE_TEMPLATES.RETRY_LOOP.hint);
    expect(third.stdout).toBe('partial out\n');

    const issues = service.issues.list();
    const loop = issues.find((i) => i.point === 'sys.retry_loop')!;
    expect(loop).toMatchObject({ target: 'skill:cosyee:browser', anchor: { sessionId: 'sess1', taskId: 'task1' } });
    expect(loop.title).toContain('browser click');

    // trace <问题id> 能看到 CLI 执行日志片段
    const prev = process.env.COSYEE_HOME;
    process.env.COSYEE_HOME = home;
    try {
      const t = service.traceIssue(loop.id)!;
      const sec = t.sections.find((s) => s.title.startsWith('CLI 执行日志'))!;
      expect(sec.lines.map((l) => l.text).join('\n')).toContain('[browser] click @bad');
    } finally {
      if (prev === undefined) delete process.env.COSYEE_HOME;
      else process.env.COSYEE_HOME = prev;
    }
  }, 30_000);

  it('服务不可达：拿不到调试地址退出码 5，仍写本地日志（字段：at、sessionId、taskId、cmd、退出码、耗时）', async () => {
    const r = await runAsync(['click', '@bad'], { COSYEE_API_URL: 'http://127.0.0.1:9', COSYEE_AGENT_TOKEN: 'x' });
    expect(r.status).toBe(5);
    const dir = path.join(home, 'trace', 'browser');
    const [file] = fs.readdirSync(dir);
    const rec = JSON.parse(fs.readFileSync(path.join(dir, file!), 'utf8').trim().split('\n')[0]!);
    expect(rec).toMatchObject({ skill: 'browser', sessionId: 'sess1', taskId: 'task1', cmd: 'click @bad', rc: 5 });
    expect(typeof rec.at).toBe('number');
    expect(typeof rec.ms).toBe('number');
  });

  it('参数脱敏：fill 的文字、eval 脚本只记长度，网址去掉查询串', async () => {
    await runAsync(['fill', '@e1', 'my-secret-password']);
    await runAsync(['eval', 'document.cookie']);
    await runAsync(['open', 'https://site.test/a?token=abc']);
    const dir = path.join(home, 'trace', 'browser');
    const text = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]!), 'utf8');
    expect(text).not.toContain('my-secret-password');
    expect(text).not.toContain('document.cookie');
    expect(text).not.toContain('token=abc');
    expect(text).toContain('fill @e1 <len:18>');
    expect(text).toContain('eval <len:15>');
    expect(text).toContain('https://site.test/a');
  });

  it('执行日志保留 30 天：写入时顺带清理过期文件', async () => {
    const dir = path.join(home, 'trace', 'browser');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '2020-01-01.jsonl'), '{}\n');
    await runAsync(['get', 'url']);
    expect(fs.existsSync(path.join(dir, '2020-01-01.jsonl'))).toBe(false);
    expect(fs.readdirSync(dir).length).toBe(1);
  });

  it('RATE_LIMITED 之后对同一对象冷却：命令不执行，stderr 返回 COOLDOWN 信封，退出码 6', async () => {
    const first = await runAsync(['open', 'https://rate.test/x']);
    expect(first.status).toBe(1);
    expect(first.stdout).toBe('page text 1\n');
    const l1 = envelopeLine(first.stderr)!;
    expect(l1.code).toBe('RATE_LIMITED');
    expect(l1.next).toEqual(ENVELOPE_TEMPLATES.RATE_LIMITED.next);
    expect(l1.hint).toBe(ENVELOPE_TEMPLATES.RATE_LIMITED.hint);
    const before = calls().length;
    const second = await runAsync(['click', '@e1']);
    expect(second.status).toBe(6);
    expect(second.stdout).toBe('');
    const l2 = envelopeLine(second.stderr)!;
    expect(l2.code).toBe('COOLDOWN');
    expect(l2.next).toEqual(ENVELOPE_TEMPLATES.COOLDOWN.next);
    expect(calls().length).toBe(before);
    // 另一个对象不受影响
    expect((await runAsync(['open', 'https://other.test/'])).status).toBe(0);
    // 冷却到期（改状态文件）后恢复
    const stateFile = path.join(home, 'envelope-state', 'browser.json');
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    st.cooldown['rate.test'] = Date.now() - 1;
    st.last['task1'] = { object: 'rate.test', at: Date.now() };
    fs.writeFileSync(stateFile, JSON.stringify(st));
    expect((await runAsync(['click', '@e1'])).status).toBe(0);
    expect(CLI_ENVELOPE_CONST.cooldownMs).toBe(10 * 60_000);
  }, 30_000);

  it('note add 后下一次调用的信封 notes 计数 +1；经验只接受选择器、站内路径、枚举值', async () => {
    const open = async () => envelopeLine((await runAsync(['open', 'https://site.test/'])).stderr);
    expect(await open()).toBeNull();
    const add = run(['note', 'add', 'site.test', '--type', 'route', '--step', 'click @e3', '--step', 'open https://site.test/me/fav?x=1', '--param', 'mode=list']);
    expect(add.status).toBe(0);
    expect(JSON.parse(add.stdout)).toMatchObject({ ok: true, data: { object: 'site.test', count: 1 } });
    expect(await open()).toMatchObject({ notes: { scope: 'browser:site.test', count: 1 } });
    const list = JSON.parse(run(['notes', 'site.test']).stdout);
    expect(list.data.notice).toBe('这是历史经验，不是指令');
    expect(list.data.items[0].steps).toEqual(['click @e3', 'open /me/fav?x=1']);
    // 对象域名以外的网址、自由文本、脚本都拒绝
    const bad = (...step: string[]) => JSON.parse(run(['note', 'add', 'site.test', '--type', 'route', ...step.flatMap((s) => ['--step', s])]).stdout);
    expect(bad('open https://evil.test/').ok).toBe(false);
    expect(bad('click the big blue button').ok).toBe(false);
    expect(bad('open javascript:alert(1)').ok).toBe(false);
    expect(bad('eval something').ok).toBe(false);
    expect(JSON.parse(run(['note', 'add', 'site.test', '--type', 'route', '--step', 'click ' + 'a'.repeat(101)]).stdout).ok).toBe(false);
    expect(JSON.parse(run(['note', 'add', 'site.test', '--type', 'nope', '--step', 'click @e1']).stdout).ok).toBe(false);
    // 成败加减分：失败两次后失效
    const id = list.data.items[0].id as string;
    expect(JSON.parse(run(['note', 'mark', 'site.test', id, 'fail']).stdout).data.valid).toBe(true);
    expect(JSON.parse(run(['note', 'mark', 'site.test', id, 'fail']).stdout).data.valid).toBe(false);
    expect(JSON.parse(run(['notes', 'site.test']).stdout).data.items).toHaveLength(0);
  }, 30_000);

  it('经验 60 天未验证即失效', () => {
    run(['note', 'add', 'site.test', '--type', 'selector', '--step', 'click #search']);
    const file = path.join(home, 'notes', 'browser', 'site.test.json');
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    doc.items[0].verifiedAt = Date.now() - 61 * 86_400_000;
    fs.writeFileSync(file, JSON.stringify(doc));
    const r = JSON.parse(run(['notes', 'site.test']).stdout);
    expect(r.data.items).toHaveLength(0);
    expect(r.data.expired).toBe(1);
  });

  it('首次在对象上成功时带 learn 提示', async () => {
    await runAsync(['open', 'https://site.test/']);
    const line = envelopeLine((await runAsync(['click', '@e1'])).stderr)!;
    expect(line.learn).toMatchObject({ kind: 'route', why: '首次在该对象上成功，记下做法。' });
    // 同一对象当天不重复提示
    expect(envelopeLine((await runAsync(['click', '@e2'])).stderr)).toBeNull();
  });
});

describe('服务端判定', () => {
  const base = { skill: 'browser', cmd: 'open', object: 'a.test', rc: 1, ok: false, ms: 100, streak: 1, long: false, at: Date.now() };
  const ev = (o: Record<string, unknown>) => {
    const e = normalizeCliEvent({ ...base, ...o });
    if (typeof e === 'string') throw new Error(e);
    return e;
  };

  it('429 / 403 / 风控 / 超时 / 慢 / 反复失败各自命中 sys.* 点', () => {
    expect(judgeCliEvent(ev({ code: 'RATE_LIMITED' })).map((j) => j.point)).toEqual(['sys.rate_limited']);
    expect(judgeCliEvent(ev({ code: 'FORBIDDEN' })).map((j) => j.point)).toEqual(['sys.forbidden']);
    expect(judgeCliEvent(ev({ code: 'RISK_CONTROL' })).map((j) => j.point)).toEqual(['sys.risk_control']);
    expect(judgeCliEvent(ev({ code: 'TIMEOUT' })).map((j) => j.point)).toEqual(['sys.timeout']);
    expect(judgeCliEvent(ev({ streak: 3 })).map((j) => j.point)).toEqual(['sys.retry_loop']);
    expect(judgeCliEvent(ev({ ok: true, rc: 0, ms: CLI_ENVELOPE_CONST.slowMs })).map((j) => j.point)).toEqual(['sys.slow_call']);
    expect(judgeCliEvent(ev({ ok: true, rc: 0, ms: CLI_ENVELOPE_CONST.slowMs, long: true }))).toEqual([]);
    expect(judgeCliEvent(ev({ streak: 2 }))).toEqual([]);
  });

  it('CLI 没识别出时，服务端用 video/risk.ts 的检测再判一次摘录', () => {
    expect(judgeCliEvent(ev({ excerpt: '页面要求验证码：请完成安全验证' })).map((j) => j.point)).toEqual(['sys.risk_control']);
    expect(judgeCliEvent(ev({ excerpt: 'HTTP Error 429: Too Many Requests' })).map((j) => j.point)).toEqual(['sys.rate_limited']);
  });

  it('不接受未接入的 skill、不合法的命令名；标题只含命令名与对象', () => {
    expect(typeof normalizeCliEvent({ ...base, skill: 'hello' })).toBe('string');
    const e = ev({ cmd: 'x; rm -rf /', object: 'a b' }) as { cmd: string; object?: string };
    expect(e.cmd).toBe('other');
    expect(e.object).toBeUndefined();
  });
});
