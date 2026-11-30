import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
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
    expect(md).toContain('SECURITY_BLOCK');
    expect(md).toContain('COOLDOWN');
    expect(md).toContain('DAILY_LIMIT');
    expect(md).toContain('AUTH_REQUIRED');
    expect(md).toContain('COMPONENT_MISSING');
    expect(md).toContain('frames');
    expect(md).toContain('读画面里的小字');
    expect(md).toContain('测试整条流程');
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

  it('品牌词断言：SKILL.md 与 CLI 源码中不出现品牌名（允许命令名 cosyee-video 与环境变量/请求头）', () => {
    const stripAllowed = (text: string) =>
      text
        .replace(/cosyee-video(?:\.mjs)?/g, '')
        .replace(/COSYEE_(?:API_URL|AGENT_TOKEN|SESSION_ID)/g, '')
        .replace(/x-cosyee-agent-token/g, '');

    const forbidden = /\b(cosyee|claude|gemini|antigravity|agy)\b/i;

    const md = stripAllowed(videoSkillMarkdown('/path/to/bin/cosyee-video'));
    expect(md).not.toMatch(forbidden);

    const cli = stripAllowed(videoCliSource());
    expect(cli).not.toMatch(forbidden);
  });

});
