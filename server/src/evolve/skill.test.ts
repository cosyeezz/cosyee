import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BrowserInstall } from '../browser/install.js';
import { ensureBrowserPlugin } from '../browser/skill.js';
import { ensureShipPlugin } from '../ship/skill.js';
import { ensureTwoFaPlugin } from '../twofa/skill.js';
import { ensureVideoPlugin } from '../video/skill.js';
import {
  ensureEvolvePlugin,
  EVOLVE_FULL_SKILL,
  EVOLVE_SKILL_DIRS,
  EVOLVE_SKILL_NAME,
  evolveFooter,
  evolveSkillMarkdown,
  evolveWrapperScript,
  LEGACY_EVOLVE_FULL_SKILL,
  LEGACY_EVOLVE_SKILL_NAME,
  watchSkillAssets,
} from './skill.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evolve-skill-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('cosyee:evolve 插件', () => {
  it('名称常量与内置技能映射已更新，且不包含 cosyee:evolve / 旧名', () => {
    expect(EVOLVE_SKILL_NAME).toBe('evolve');
    expect(EVOLVE_FULL_SKILL).toBe('cosyee:evolve');
    expect(LEGACY_EVOLVE_SKILL_NAME).toBe('skill-evolve');
    expect(LEGACY_EVOLVE_FULL_SKILL).toBe('cosyee:skill-evolve');

    expect(Object.keys(EVOLVE_SKILL_DIRS)).not.toContain('cosyee:evolve');
    expect(Object.keys(EVOLVE_SKILL_DIRS)).not.toContain('cosyee:skill-evolve');
    expect(Object.keys(EVOLVE_SKILL_DIRS).sort()).toEqual([
      'cosyee:2fa',
      'cosyee:browser',
      'cosyee:builtin-skill-creator',
      'cosyee:delegate-probe',
      'cosyee:hello',
      'cosyee:offices',
      'cosyee:ship',
      'cosyee:sketch',
      'cosyee:social',
      'cosyee:toolkit',
      'cosyee:ui-design',
      'cosyee:video',
    ]);
  });

  it('生成 skills/evolve/SKILL.md 与 bin/cosyee-evolve(.mjs)，不追加页脚，并清理旧版 skills/skill-evolve/', () => {
    const pluginDir = path.join(dir, 'plugin');
    const legacyDir = path.join(pluginDir, 'skills', 'skill-evolve');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'SKILL.md'), 'old\n');

    ensureEvolvePlugin({
      pluginDir,
      platform: 'win32',
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      isElectron: false,
    });

    expect(fs.existsSync(legacyDir)).toBe(false);

    const mdPath = path.join(pluginDir, 'skills', 'evolve', 'SKILL.md');
    const wrapperPath = path.join(pluginDir, 'bin', 'cosyee-evolve');
    const cliPath = path.join(pluginDir, 'bin', 'cosyee-evolve.mjs');
    expect(fs.existsSync(mdPath)).toBe(true);
    expect(fs.existsSync(wrapperPath)).toBe(true);
    expect(fs.existsSync(cliPath)).toBe(true);
    expect(fs.existsSync(path.join(pluginDir, '.claude-plugin', 'plugin.json'))).toBe(true);

    const md = fs.readFileSync(mdPath, 'utf8');
    expect(md).toMatch(/^---\nname: evolve\ndescription: /);
    expect(md).toContain('不要自动触发');
    expect(md).toContain('EnterPlanMode');
    expect(md).toContain('ExitPlanMode');
    expect(md).toContain('不改的问题及去向');
    expect(md).toContain('可以删的');
    expect(md).toContain('出厂更新的三方对比');
    expect(md).toContain('新会话生效');
    expect(md).toContain('旧会话保持不变');
    expect(md).toContain('已解决');
    expect(md).toContain(wrapperPath.replace(/\\/g, '/'));
    // evolve skill 本身不追加问题记录页脚
    expect(md).not.toContain('## 问题记录');

    const wrapperText = fs.readFileSync(wrapperPath, 'utf8');
    expect(wrapperText).toContain('#!/bin/sh');
    expect(wrapperText).toContain('export COSYEE_AGENT_API_FILE=');
    expect(wrapperText).toContain("exec 'C:/Program Files/nodejs/node.exe'");
    expect(wrapperText).not.toContain('ELECTRON_RUN_AS_NODE');

    const electronWrapper = evolveWrapperScript({
      nodeBin: '/app/Electron',
      cliScript: '/data/bin/cosyee-evolve.mjs',
      isElectron: true,
    });
    expect(electronWrapper).toContain('export ELECTRON_RUN_AS_NODE=1');
    expect(electronWrapper).not.toContain('COSYEE_AGENT_API_FILE');
  });

  it('品牌词断言：SKILL.md 与 evolveFooter 不出现品牌名（允许机器标识）', () => {
    const stripAllowed = (text: string) =>
      text
        .replace(/mcp__cosyee__[a-z0-9_]*/g, '')
        .replace(/cosyee:[a-z0-9-]*/g, '')
        .replace(/cosyee-evolve/g, '')
        .replace(/COSYEE_(?:API_URL|AGENT_TOKEN)/g, '');
    const forbidden = /\b(cosyee|claude|gemini|antigravity|agy)\b/i;

    const md = stripAllowed(evolveSkillMarkdown('/data/bin/cosyee-evolve'));
    expect(md).not.toMatch(forbidden);

    const footer = stripAllowed(evolveFooter('cosyee:video', '/data/bin/cosyee-evolve'));
    expect(footer).not.toMatch(forbidden);
  });

  it('evolveFooter 为记录型页脚，且四个内置 skill 的 ensure* 支持按需追加与移除', () => {
    const pluginDir = path.join(dir, 'plugin');
    const fakeInstall = {
      binPath: () => null,
      skillsDir: () => path.join(dir, 'ab-skills'),
    } as unknown as BrowserInstall;

    ensureBrowserPlugin({
      pluginDir,
      dataDir: path.join(dir, 'browser'),
      install: fakeInstall,
      evolveFooter: evolveFooter('cosyee:browser', '/data/bin/cosyee-evolve'),
    });
    ensureVideoPlugin({ pluginDir, evolveFooter: evolveFooter('cosyee:video', '/data/bin/cosyee-evolve') });
    ensureShipPlugin({ pluginDir, evolveFooter: evolveFooter('cosyee:ship', '/data/bin/cosyee-evolve') });
    ensureTwoFaPlugin({ pluginDir, evolveFooter: evolveFooter('cosyee:2fa', '/data/bin/cosyee-evolve') });

    for (const name of ['browser', 'video', 'ship', '2fa']) {
      const md = fs.readFileSync(path.join(pluginDir, 'skills', name, 'SKILL.md'), 'utf8');
      expect(md).toContain('## 问题记录');
      expect(md).toContain(`'/data/bin/cosyee-evolve' report --target "skill:cosyee:${name}"`);
      expect(md).not.toContain('mcp__cosyee__report_issue');
      expect(md).toContain('不要直接修改技能文件');
    }

    // 关闭参与（不传 footer）重渲染后问题记录段消失
    ensureBrowserPlugin({ pluginDir, dataDir: path.join(dir, 'browser'), install: fakeInstall });
    ensureVideoPlugin({ pluginDir });
    ensureShipPlugin({ pluginDir });
    ensureTwoFaPlugin({ pluginDir });

    for (const name of ['browser', 'video', 'ship', '2fa']) {
      const md = fs.readFileSync(path.join(pluginDir, 'skills', name, 'SKILL.md'), 'utf8');
      expect(md).not.toContain('## 问题记录');
    }
  });

  it('渲染出的 cosyee-evolve.mjs 语法正确、--help 可执行，且 list / apply / revert / resolve / merge 正确调接口', async () => {
    const pluginDir = path.join(dir, 'plugin');
    ensureEvolvePlugin({ pluginDir });
    const cliPath = path.join(pluginDir, 'bin', 'cosyee-evolve.mjs');

    // node --check 与 --help
    execFileSync(process.execPath, ['--check', cliPath], { encoding: 'utf8' });
    const help = spawnSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('list');
    expect(help.stdout).toContain('apply');
    expect(help.stdout).toContain('revert');
    expect(help.stdout).toContain('resolve');
    expect(help.stdout).toContain('triage');
    expect(help.stdout).toContain('merge');
    expect(help.stdout).toContain('report');

    // 起一个本地假服务验证 HTTP 交互
    const received: { method: string; url: string; token: string | undefined; body: unknown }[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? JSON.parse(raw) : undefined;
        received.push({
          method: req.method ?? '',
          url: req.url ?? '',
          token: req.headers['x-cosyee-agent-token'] as string | undefined,
          body,
        });
        res.setHeader('content-type', 'application/json');
        if (req.url?.startsWith('/api/evolve/list')) {
          res.end(
            JSON.stringify({
              issues: [
                {
                  id: 'iss_1',
                  key: 'k1',
                  target: 'agent:research',
                  kind: 'slow_call',
                  layer: 'text',
                  severe: true,
                  title: '慢调用：grep 扫描全仓',
                  suggestion: '先限定目录',
                  count: 4,
                  firstAt: 1700000000000,
                  lastAt: 1700000001000,
                  status: 'open',
                  evidence: [
                    {
                      at: 1700000001000,
                      sessionId: 'sess_1',
                      note: '已运行 11m',
                      calls: [{ tool: 'Bash', summary: 'grep -rn foo .', durationMs: 660000, status: 'ok' }],
                    },
                  ],
                },
              ],
              files: [
                {
                  target: 'agent:research',
                  file: 'delegate/prompts/agents/research.md',
                  path: '/home/u/.cosyee/assets/delegate/prompts/agents/research.md',
                  content: '# Research\nLine 1\n',
                  chars: 18,
                  factoryChars: 18,
                  charLimit: 21,
                  rules: 1,
                  factoryRules: 1,
                  ruleLimit: 4,
                  upstream: { base: 'base text', next: 'next text' },
                },
              ],
              ...(req.url === '/api/evolve/list'
                ? {
                    workspaces: [
                      { wsKey: 'F--Cosyee', name: 'Cosyee', path: 'F:\\Cosyee', hasHello: true, memoryFiles: 3 },
                    ],
                  }
                : {}),
            }),
          );
          return;
        }
        if (req.url === '/api/evolve/apply') {
          if ((body as { fail?: boolean })?.fail) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: '字数超出预算', details: ['detail A', 'detail B'] }));
            return;
          }
          res.end(
            JSON.stringify({
              ok: true,
              change: { id: 'chg_abc', at: 1, files: [{ file: 'delegate/prompts/agents/research.md', before: 'a', after: 'b' }], reasons: ['r1'], issueIds: ['iss_1'] },
            }),
          );
          return;
        }
        if (req.url === '/api/evolve/replay-result') {
          const b = body as { changeId: string };
          res.end(JSON.stringify({ change: { id: b.changeId.startsWith('hello:') ? 'chg_hello' : b.changeId } }));
          return;
        }
        if (req.url === '/api/evolve/revert' || req.url === '/api/evolve/merge') {
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.url === '/api/evolve/resolve') {
          const b = body as { ids?: string[]; commit?: string };
          res.end(
            JSON.stringify({
              ok: true,
              issues: (b.ids ?? []).map((id) => ({ id, status: 'resolved', fixCommit: b.commit })),
            }),
          );
          return;
        }
        if (req.url === '/api/evolve/report') {
          const b = body as { target: string; kind: string; severe?: boolean };
          res.end(JSON.stringify({ issue: { id: 'iss_r', target: b.target, kind: b.kind, count: 1, severe: !!b.severe } }));
          return;
        }
        if (req.url === '/api/evolve/triage') {
          const b = body as { codeIds?: string[]; watchIds?: string[] };
          res.end(
            JSON.stringify({
              ok: true,
              issues: [
                ...(b.codeIds ?? []).map((id) => ({ id, layer: 'code', status: 'open' })),
                ...(b.watchIds ?? []).map((id) => ({ id, status: 'watching', watchBase: 1 })),
              ],
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'not found' }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const env = { ...process.env, COSYEE_API_URL: `http://127.0.0.1:${port}`, COSYEE_AGENT_TOKEN: 'tok-test' };
    const runCli = (args: string[]) =>
      new Promise<{ status: number; stdout: string; stderr: string }>((resolve) => {
        execFile(process.execPath, [cliPath, ...args], { encoding: 'utf8', env }, (err, stdout, stderr) => {
          const code = err && typeof (err as NodeJS.ErrnoException & { code?: number }).code === 'number'
            ? (err as unknown as { code: number }).code
            : err ? 1 : 0;
          resolve({ status: code, stdout, stderr });
        });
      });

    try {
      // 1. list 人类可读
      const listHuman = await runCli(['list', '--target', 'agent:research']);
      expect(listHuman.status).toBe(0);
      expect(listHuman.stdout).toContain('iss_1');
      expect(listHuman.stdout).toContain('slow_call');
      expect(listHuman.stdout).toContain('×4');
      expect(listHuman.stdout).toContain('[严重]');
      expect(listHuman.stdout).toContain('慢调用：grep 扫描全仓');
      expect(listHuman.stdout).toContain('先限定目录');
      expect(listHuman.stdout).toContain('grep -rn foo .');
      expect(listHuman.stdout).toContain('delegate/prompts/agents/research.md');
      expect(listHuman.stdout).toContain('18 / 21');
      expect(listHuman.stdout).toContain('1 / 4');
      expect(listHuman.stdout).toContain('有（待合并）');
      expect(listHuman.stdout).toContain('# Research');
      expect(received[0]).toMatchObject({ method: 'GET', url: '/api/evolve/list?target=agent%3Aresearch', token: 'tok-test' });

      // 2. list --json 与无 target 人类可读输出（含 workspaces）
      const listAllHuman = await runCli(['list']);
      expect(listAllHuman.status).toBe(0);
      expect(listAllHuman.stdout).toContain('工作空间 (1)');
      expect(listAllHuman.stdout).toContain('F--Cosyee');
      expect(listAllHuman.stdout).toContain('hello: 有');
      expect(listAllHuman.stdout).toContain('memory: 3 个文件');

      const listJson = await runCli(['list', '--json']);
      expect(listJson.status).toBe(0);
      const parsed = JSON.parse(listJson.stdout);
      expect(parsed.issues).toHaveLength(1);
      expect(parsed.files).toHaveLength(1);
      expect(parsed.workspaces).toHaveLength(1);

      // 3. apply 成功
      const okFile = path.join(dir, 'ok.json');
      fs.writeFileSync(okFile, JSON.stringify({ files: [{ file: 'delegate/prompts/agents/research.md', before: 'a', after: 'b' }], reasons: ['r1'], issueIds: ['iss_1'] }));
      const applyOk = await runCli(['apply', okFile]);
      expect(applyOk.status).toBe(0);
      expect(applyOk.stdout).toContain('chg_abc');

      // 4. apply 失败：打印 error 和 details 并以非 0 退出
      const badFile = path.join(dir, 'bad.json');
      fs.writeFileSync(badFile, JSON.stringify({ fail: true }));
      const applyBad = await runCli(['apply', badFile]);
      expect(applyBad.status).not.toBe(0);
      expect(applyBad.stderr).toContain('字数超出预算');
      expect(applyBad.stderr).toContain('detail A');
      expect(applyBad.stderr).toContain('detail B');

      // 5. revert
      const rev = await runCli(['revert', 'chg_abc']);
      expect(rev.status).toBe(0);
      expect(rev.stdout).toContain('chg_abc');
      expect(received[received.length - 1]).toMatchObject({ method: 'POST', url: '/api/evolve/revert', body: { changeId: 'chg_abc' } });

      // 5b. replay-result：文件或内联 JSON；hello:<ws> 原样传给服务端；坏 JSON 退出码 2
      const replay = { questions: 2, withHello: { recall: 1, avgToolCalls: 3, avgTokens: 100 }, withoutHello: { recall: 0.5, avgToolCalls: 6, avgTokens: 200 } };
      const replayFile = path.join(dir, 'replay.json');
      fs.writeFileSync(replayFile, JSON.stringify(replay));
      const rp = await runCli(['replay-result', 'hello:ws1', replayFile]);
      expect(rp.status).toBe(0);
      expect(rp.stdout).toContain('chg_hello');
      expect(received[received.length - 1]).toMatchObject({ method: 'POST', url: '/api/evolve/replay-result', body: { changeId: 'hello:ws1', replay } });
      const rpInline = await runCli(['replay-result', 'chg_abc', JSON.stringify(replay)]);
      expect(rpInline.status).toBe(0);
      expect(received[received.length - 1]).toMatchObject({ body: { changeId: 'chg_abc', replay } });
      expect((await runCli(['replay-result', 'chg_abc', '{bad'])).status).toBe(2);
      expect((await runCli(['replay-result', 'chg_abc'])).status).toBe(2);

      // 6. merge
      const mergedFile = path.join(dir, 'merged.md');
      fs.writeFileSync(mergedFile, '# merged content\n');
      const mrg = await runCli(['merge', 'delegate/prompts/agents/research.md', mergedFile]);
      expect(mrg.status).toBe(0);
      expect(received[received.length - 1]).toMatchObject({
        method: 'POST',
        url: '/api/evolve/merge',
        body: { file: 'delegate/prompts/agents/research.md', content: '# merged content\n' },
      });

      // 7. resolve
      const rsl = await runCli(['resolve', 'iss_1', 'iss_2', '--commit', 'a1b2c3d']);
      expect(rsl.status).toBe(0);
      expect(rsl.stdout).toContain('已解决问题 (2)');
      expect(rsl.stdout).toContain('a1b2c3d');
      expect(rsl.stdout).toContain('iss_1, iss_2');
      expect(received[received.length - 1]).toMatchObject({
        method: 'POST',
        url: '/api/evolve/resolve',
        body: { ids: ['iss_1', 'iss_2'], commit: 'a1b2c3d' },
      });

      const rslJson = await runCli(['resolve', 'iss_1', '--commit=a1b2c3d', '--json']);
      expect(rslJson.status).toBe(0);
      expect(JSON.parse(rslJson.stdout)).toMatchObject({
        ok: true,
        issues: [{ id: 'iss_1', status: 'resolved', fixCommit: 'a1b2c3d' }],
      });

      const rslMissingCommit = await runCli(['resolve', 'iss_1']);
      expect(rslMissingCommit.status).toBe(2);

      // 8. triage
      const tri = await runCli(['triage', '--code', 'iss_1', 'iss_2', '--watch', 'iss_3']);
      expect(tri.status).toBe(0);
      expect(tri.stdout).toContain('已转代码层 (2): iss_1, iss_2');
      expect(tri.stdout).toContain('已转观察中 (1): iss_3');
      expect(received[received.length - 1]).toMatchObject({
        method: 'POST',
        url: '/api/evolve/triage',
        body: { codeIds: ['iss_1', 'iss_2'], watchIds: ['iss_3'] },
      });

      const triJson = await runCli(['triage', '--watch=iss_4', '--json']);
      expect(triJson.status).toBe(0);
      expect(JSON.parse(triJson.stdout)).toMatchObject({
        ok: true,
        issues: [{ id: 'iss_4', status: 'watching' }],
      });
      expect(received[received.length - 1]).toMatchObject({
        method: 'POST',
        url: '/api/evolve/triage',
        body: { watchIds: ['iss_4'] },
      });

      const triEmpty = await runCli(['triage']);
      expect(triEmpty.status).toBe(2);

      // report：参数映射到 /api/evolve/report 的字段，带上 COSYEE_SESSION_ID
      Object.assign(env, { COSYEE_SESSION_ID: 'sess-r' });
      const rep = await runCli([
        'report', '--target', 'skill:cosyee:hello', '--kind', 'doc_mismatch', '--title', '步骤与实际不符',
        '--evidence=跑了 hello find', '--job', 'job_1', '--severe',
      ]);
      expect(rep.status).toBe(0);
      expect(rep.stdout).toContain('已记录问题 iss_r');
      expect(received.at(-1)).toMatchObject({
        method: 'POST',
        url: '/api/evolve/report',
        body: {
          target: 'skill:cosyee:hello',
          kind: 'doc_mismatch',
          title: '步骤与实际不符',
          evidence_note: '跑了 hello find',
          jobId: 'job_1',
          severe: true,
          sessionId: 'sess-r',
        },
      });
      expect((await runCli(['report', '--target', 'agent:research'])).status).toBe(2);
      expect((await runCli(['report', '--target', 'agent:research', '--kind', 'other', '--title', 't', '--bogus', 'x'])).status).toBe(2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('cosyee-evolve.mjs：环境变量令牌过期返回 403 时用 agent-api.json 重试；HOME 指向别处时通过 COSYEE_AGENT_API_FILE 找到文件', async () => {
    const pluginDir = path.join(dir, 'plugin-retry');
    const fakeHome = path.join(dir, 'fake-home');
    const realDataDir = path.join(dir, 'real-data');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(realDataDir, { recursive: true });
    const apiFile = path.join(realDataDir, 'agent-api.json');

    ensureEvolvePlugin({ pluginDir, agentApiFile: apiFile });
    const cliPath = path.join(pluginDir, 'bin', 'cosyee-evolve.mjs');
    const wrapperText = fs.readFileSync(path.join(pluginDir, 'bin', 'cosyee-evolve'), 'utf8');
    expect(wrapperText).toContain(`export COSYEE_AGENT_API_FILE='${apiFile.replace(/\\/g, '/')}'`);

    const VALID_TOKEN = 'fresh-evolve-token';
    const seenTokens: string[] = [];
    const server = http.createServer((req, res) => {
      const tok = String(req.headers['x-cosyee-agent-token'] || '');
      seenTokens.push(tok);
      res.setHeader('content-type', 'application/json');
      if (tok !== VALID_TOKEN) {
        res.statusCode = 403;
        res.end(JSON.stringify({ error: '缺少或错误的代理访问令牌' }));
        return;
      }
      res.end(JSON.stringify({ issues: [], files: [] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    const serverUrl = `http://127.0.0.1:${port}`;
    fs.writeFileSync(apiFile, JSON.stringify({ url: serverUrl, token: VALID_TOKEN, pid: process.pid }), 'utf8');

    const runCli = (args: string[], extraEnv: NodeJS.ProcessEnv) =>
      new Promise<{ status: number; stdout: string; stderr: string }>((resolve) => {
        execFile(
          process.execPath,
          [cliPath, ...args],
          { encoding: 'utf8', env: { ...process.env, ...extraEnv } },
          (err, stdout, stderr) => {
            const status = err && typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : err ? 1 : 0;
            resolve({ status, stdout, stderr });
          },
        );
      });

    try {
      // 1. 环境变量带旧令牌 → 403 → 用 COSYEE_AGENT_API_FILE 里的新令牌重试成功
      const rRetry = await runCli(['list', '--json'], {
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        COSYEE_HOME: '',
        COSYEE_AGENT_API_FILE: apiFile,
        COSYEE_API_URL: serverUrl,
        COSYEE_AGENT_TOKEN: 'stale-env-token',
      });
      expect(rRetry.status, rRetry.stderr).toBe(0);
      expect(JSON.parse(rRetry.stdout)).toEqual({ issues: [], files: [] });
      expect(seenTokens).toEqual(['stale-env-token', VALID_TOKEN]);

      // 2. 不设环境变量且 HOME 指向空目录 → 通过 COSYEE_AGENT_API_FILE 找到文件并成功
      seenTokens.length = 0;
      const rFile = await runCli(['list', '--json'], {
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        COSYEE_HOME: '',
        COSYEE_AGENT_API_FILE: apiFile,
        COSYEE_API_URL: '',
        COSYEE_AGENT_TOKEN: '',
      });
      expect(rFile.status, rFile.stderr).toBe(0);
      expect(JSON.parse(rFile.stdout)).toEqual({ issues: [], files: [] });
      expect(seenTokens).toEqual([VALID_TOKEN]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('watchSkillAssets 监听源码 assets 变化并去抖触发，dispose 后停止', async () => {
    const repoRoot = path.join(dir, 'watch-repo');
    const videoAssets = path.join(repoRoot, 'server', 'src', 'video', 'assets');
    fs.mkdirSync(videoAssets, { recursive: true });
    const targetFile = path.join(videoAssets, 'SKILL.md');
    fs.writeFileSync(targetFile, '# v1\n');

    let calls = 0;
    const dispose = watchSkillAssets({ repoRoot, userRoot: null }, () => { calls++; }, 50);
    try {
      // 连续改两次应合并成一次去抖回调
      fs.writeFileSync(targetFile, '# v2\n');
      fs.writeFileSync(targetFile, '# v3\n');
      await new Promise((r) => setTimeout(r, 200));
      expect(calls).toBe(1);
    } finally {
      dispose();
    }

    // dispose 后再改不再触发
    fs.writeFileSync(targetFile, '# v4\n');
    await new Promise((r) => setTimeout(r, 150));
    expect(calls).toBe(1);
  });

  it('watchSkillAssets 服务模式监听用户目录，忽略 .factory 和 .factory.json', async () => {
    const userRoot = path.join(dir, 'assets');
    const videoDir = path.join(userRoot, 'video');
    const baseDir = path.join(userRoot, '.factory', 'video');
    fs.mkdirSync(videoDir, { recursive: true });
    fs.mkdirSync(baseDir, { recursive: true });
    // 等建目录本身的事件过去再开始监听
    await new Promise((r) => setTimeout(r, 100));

    let calls = 0;
    const dispose = watchSkillAssets({ repoRoot: null, userRoot }, () => { calls++; }, 50);
    try {
      fs.writeFileSync(path.join(baseDir, 'SKILL.md'), 'base\n');
      fs.writeFileSync(path.join(userRoot, '.factory.json'), '{}\n');
      await new Promise((r) => setTimeout(r, 200));
      expect(calls).toBe(0);

      fs.writeFileSync(path.join(videoDir, 'SKILL.md'), '# user\n');
      await new Promise((r) => setTimeout(r, 200));
      expect(calls).toBe(1);
    } finally {
      dispose();
    }
  });
});
