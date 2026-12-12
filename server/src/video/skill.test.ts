import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureVideoPlugin, VIDEO_FULL_SKILL, VIDEO_SKILL_NAME, videoCliSource, videoSkillMarkdown, videoWrapperScript } from './skill.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-skill-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('video 插件与 CLI 生成', () => {
  it('生成 bin/cosyee-video、bin/cosyee-video.mjs、SKILL.md 和 plugin.json，且语法正确', () => {
    const pluginDir = path.join(dir, 'plugin');
    const out = ensureVideoPlugin({ pluginDir, platform: 'darwin', nodePath: '/usr/local/bin/node', isElectron: false });
    expect(out).toBe(pluginDir);
    expect(VIDEO_SKILL_NAME).toBe('video');
    expect(VIDEO_FULL_SKILL).toBe('cosyee:video');

    const wrapper = path.join(pluginDir, 'bin', 'cosyee-video');
    const cli = path.join(pluginDir, 'bin', 'cosyee-video.mjs');
    const mdPath = path.join(pluginDir, 'skills', 'video', 'SKILL.md');
    const manifestPath = path.join(pluginDir, '.claude-plugin', 'plugin.json');

    expect(fs.existsSync(wrapper)).toBe(true);
    expect(fs.existsSync(cli)).toBe(true);
    expect(fs.existsSync(mdPath)).toBe(true);
    expect(fs.existsSync(manifestPath)).toBe(true);

    const w = fs.readFileSync(wrapper, 'utf8');
    expect(w).toContain("exec '/usr/local/bin/node'");
    expect(w).not.toContain('ELECTRON_RUN_AS_NODE');

    const md = fs.readFileSync(mdPath, 'utf8');
    expect(md).toMatch(/^---\nname: video\ndescription: /);
    expect(md).toContain(`node "${wrapper.replace(/\\/g, '/')}.mjs"`);
    expect(md).toContain('SECURITY_BLOCK');
    expect(md).toContain('COOLDOWN');
    expect(md).toContain('DAILY_LIMIT');
    expect(md).toContain('AUTH_REQUIRED');
    expect(md).toContain('COMPONENT_MISSING');
    expect(md).toContain('frames');
    expect(md).toContain('用户问画面里的小字、铭牌、序列号、屏幕参数时，读 `references/small-text.md`');
    expect(md).toContain('用户要求测试视频功能时，读 `references/testing.md`');
    expect(md).toContain('social');
    const refDir = path.join(pluginDir, 'skills', 'video', 'references');
    expect(fs.existsSync(path.join(refDir, 'small-text.md'))).toBe(true);
    expect(fs.existsSync(path.join(refDir, 'testing.md'))).toBe(true);
    // 模型可见文本不带品牌名（命令名 cosyee-video 是机器标识，除外）
    expect(md.replace(/cosyee-video/g, '')).not.toMatch(/cosyee/i);

    // node --check 校验生成的 CLI 语法
    execFileSync(process.execPath, ['--check', cli]);
  });

  it('writeIfChanged：内容未变时不重写文件', () => {
    const pluginDir = path.join(dir, 'plugin');
    const opts = { pluginDir, platform: 'darwin' as const, nodePath: '/usr/local/bin/node', isElectron: false };
    ensureVideoPlugin(opts);

    const files = [
      path.join(pluginDir, 'bin', 'cosyee-video'),
      path.join(pluginDir, 'bin', 'cosyee-video.mjs'),
      path.join(pluginDir, 'skills', 'video', 'SKILL.md'),
    ];
    for (const f of files) fs.utimesSync(f, new Date(1000), new Date(1000));

    ensureVideoPlugin(opts);
    for (const f of files) expect(fs.statSync(f).mtimeMs).toBe(1000);
  });

  it('Electron 模式注入 ELECTRON_RUN_AS_NODE=1，Windows 路径转正斜杠', () => {
    const w = videoWrapperScript({ nodeBin: 'C:/App/electron.exe', cliScript: 'C:/p/bin/cosyee-video.mjs', isElectron: true });
    expect(w).toContain('export ELECTRON_RUN_AS_NODE=1');
    expect(w).toContain("exec 'C:/App/electron.exe' 'C:/p/bin/cosyee-video.mjs' \"$@\"");

    const pluginDir = path.join(dir, 'win-plugin');
    ensureVideoPlugin({ pluginDir, platform: 'win32', nodePath: 'C:\\Program Files\\node.exe', isElectron: false });
    const generated = fs.readFileSync(path.join(pluginDir, 'bin', 'cosyee-video'), 'utf8');
    expect(generated).toContain("'C:/Program Files/node.exe'");
    expect(generated).not.toContain('\\Program Files');
  });

  it('品牌词断言：SKILL.md 与 CLI 源码中不出现品牌名（允许命令名 cosyee-video 与环境变量/请求头/.cosyee 路径）', () => {
    const stripAllowed = (text: string) =>
      text
        .replace(/cosyee-video(?:\.mjs)?/g, '')
        .replace(/COSYEE_(?:API_URL|AGENT_TOKEN|SESSION_ID)/g, '')
        .replace(/x-cosyee-agent-token/g, '')
        .replace(/\.cosyee/g, '');

    const forbidden = /\b(cosyee|claude|gemini|antigravity|agy)\b/i;

    const md = stripAllowed(videoSkillMarkdown('/path/to/bin/cosyee-video'));
    expect(md).not.toMatch(forbidden);

    const cli = stripAllowed(videoCliSource());
    expect(cli).not.toMatch(forbidden);
  });

  it('cosyee-video.mjs：env 缺失时回退读 ~/.cosyee/agent-api.json，env 优先，均缺失报错', async () => {
    const pluginDir = path.join(dir, 'plugin-api');
    ensureVideoPlugin({ pluginDir, platform: process.platform });
    const cli = path.join(pluginDir, 'bin', 'cosyee-video.mjs');

    const runCli = (args: string[], env: NodeJS.ProcessEnv) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [cli, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (d: string) => { stdout += d; });
        child.stderr.on('data', (d: string) => { stderr += d; });
        child.on('error', reject);
        child.on('close', (status) => resolve({ status, stdout, stderr }));
      });

    const emptyHome = path.join(dir, 'empty-home');
    fs.mkdirSync(emptyHome, { recursive: true });
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env, HOME: emptyHome, USERPROFILE: emptyHome };
    delete cleanEnv.COSYEE_API_URL;
    delete cleanEnv.COSYEE_AGENT_TOKEN;
    delete cleanEnv.COSYEE_SESSION_ID;

    // 均缺失：退出码 1，返回未找到本机服务（agent-api.json）
    const rMissing = await runCli(['status'], cleanEnv);
    expect(rMissing.status).toBe(1);
    expect(JSON.parse(rMissing.stdout)).toMatchObject({
      ok: false,
      error: { code: 'INTERNAL', message: expect.stringContaining('未找到本机服务（agent-api.json）') },
    });

    // 启动模拟 HTTP 服务
    const received: Array<{ url: string; token: string | undefined }> = [];
    const server = http.createServer((req, res) => {
      received.push({
        url: req.url ?? '',
        token: typeof req.headers['x-cosyee-agent-token'] === 'string' ? req.headers['x-cosyee-agent-token'] : undefined,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, data: { ready: true } }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const fileHome = path.join(dir, 'file-home');
      fs.mkdirSync(path.join(fileHome, '.cosyee'), { recursive: true });
      fs.writeFileSync(
        path.join(fileHome, '.cosyee', 'agent-api.json'),
        JSON.stringify({ url: `http://127.0.0.1:${port}`, token: 'video-file-tok', pid: process.pid }),
      );
      const fileEnv: NodeJS.ProcessEnv = { ...cleanEnv, HOME: fileHome, USERPROFILE: fileHome };

      const rFile = await runCli(['status'], fileEnv);
      expect(rFile.status, rFile.stderr).toBe(0);
      expect(JSON.parse(rFile.stdout)).toEqual({ ok: true, data: { ready: true } });
      expect(received[0]).toEqual({ url: '/api/video/agent/status', token: 'video-file-tok' });

      // env 优先于 agent-api.json
      const rEnv = await runCli(['status'], {
        ...fileEnv,
        COSYEE_API_URL: `http://127.0.0.1:${port}/`,
        COSYEE_AGENT_TOKEN: 'video-env-tok',
      });
      expect(rEnv.status, rEnv.stderr).toBe(0);
      expect(received[1]).toEqual({ url: '/api/video/agent/status', token: 'video-env-tok' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

});
