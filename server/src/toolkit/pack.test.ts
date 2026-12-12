import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PackManager } from '../pack/manager.js';
import { createCtx7PartLogin, readCtx7Credentials, resolveCtx7Entry } from './ctx7Part.js';
import { cavemanLine } from './caveman.js';
import { toolkitPack, transformFindDocs } from './pack.js';
import { ensureToolkitPlugin } from './skill.js';

// 来自上游 upstash/context7 skills/find-docs/SKILL.md 的真实片段
const FIND_DOCS_FIXTURE = `---
name: find-docs
description: Retrieves up-to-date documentation.
---

# Documentation Lookup

Retrieve current documentation and code examples for any library using the Context7 CLI.

Run commands with \`npx ctx7@latest\` so setup always uses the latest CLI without a global install:

\`\`\`bash
npx ctx7@latest library <name> "<query>"
npx ctx7@latest docs <libraryId> "<query>"
\`\`\`

Optionally install globally if you prefer a bare \`ctx7\` command:

\`\`\`bash
npm install -g ctx7@latest
\`\`\`

## Step 1: Resolve a Library

\`\`\`bash
npx ctx7@latest library React "How to clean up useEffect"
npx ctx7 docs /vercel/next.js "How to set up app router"
\`\`\`

## Authentication

Works without authentication. For higher rate limits:

\`\`\`bash
# Option A: environment variable
export CONTEXT7_API_KEY=your_key

# Option B: OAuth login
npx ctx7@latest login
\`\`\`

## Error Handling

If a command fails with a quota error ("Monthly quota reached" or "quota exceeded"):

1. Inform the user their Context7 quota is exhausted
2. Suggest they authenticate for higher limits: \`npx ctx7@latest login\`
3. If they cannot or choose not to authenticate, answer from training knowledge and clearly note it may be outdated
`;

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-toolkit-test-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('toolkitPack 与 find-docs transform', () => {
  it('包定义含 find-docs、rtk/context7/caveman 工具与 baseDeps', () => {
    expect(toolkitPack.id).toBe('toolkit');
    expect(toolkitPack.name).toBe('工具包');
    expect(toolkitPack.skills.map((s) => s.id)).toEqual(['find-docs']);
    expect(toolkitPack.baseDeps).toEqual(['rtk']);
    expect(toolkitPack.tools?.map((t) => t.id)).toEqual(['rtk', 'context7', 'caveman']);
    expect(toolkitPack.tools?.find((t) => t.id === 'caveman')).toEqual({
      id: 'caveman',
      name: '回复精简',
      defaultEnabled: false,
      levels: {
        options: [
          { id: 'lite', name: '精简' },
          { id: 'full', name: '极简' },
        ],
        default: 'lite',
      },
    });
    expect(toolkitPack.commands).toEqual({ ctx7: { npm: ['ctx7'] } });
  });

  it('cavemanLine 返回 lite / full 对应规则行', () => {
    expect(cavemanLine('lite')).toMatch(/^- 精简：/);
    expect(cavemanLine('lite')).toContain('句子完整，指代清楚');
    expect(cavemanLine('full')).toMatch(/^- 极简：/);
    expect(cavemanLine('full')).toContain('用短句，上下文清楚时可省略主语、可用碎句');
  });

  it('改写 npx ctx7@latest / npx ctx7，删掉全局安装段落，替换 login 指引', () => {
    const cli = 'node "/opt/my plugin/bin/cosyee-toolkit.mjs"';
    const out = transformFindDocs('SKILL.md', FIND_DOCS_FIXTURE, { cli });
    expect(out).not.toContain('npx ctx7');
    expect(out).not.toContain('npm install -g');
    expect(out).not.toContain('Optionally install globally');
    expect(out).not.toMatch(/\blogin\b/i);
    expect(out).toContain(`${cli} run -- ctx7 library React "How to clean up useEffect"`);
    expect(out).toContain(`${cli} run -- ctx7 docs /vercel/next.js "How to set up app router"`);
    expect(out).toContain('export CONTEXT7_API_KEY=your_key');
    expect(out).toContain('需要登录时请用户在本机组件面板里登录。');
    expect(out).toContain('2. 需要登录时请用户在本机组件面板里登录');
  });
});

describe('ensureToolkitPlugin', () => {
  it('渲染入口 SKILL.md 无残留模板变量且不含品牌名', () => {
    const pluginDir = path.join(tmp, 'plugin');
    ensureToolkitPlugin({ pluginDir, platform: 'win32' });
    const skillMd = fs.readFileSync(path.join(pluginDir, 'skills', 'toolkit', 'SKILL.md'), 'utf8');
    expect(skillMd).not.toContain('{{');
    expect(skillMd).toContain('name: toolkit');
    expect(skillMd).toContain(`${pluginDir.replace(/\\/g, '/')}/packs/toolkit/find-docs/SKILL.md`);
    expect(skillMd).not.toContain('Cosyee');
    expect(fs.existsSync(path.join(pluginDir, 'bin', 'cosyee-toolkit'))).toBe(true);
    expect(fs.existsSync(path.join(pluginDir, 'bin', 'cosyee-toolkit.mjs'))).toBe(true);
  });
});

describe('ctx7 凭证读取与登录部件', () => {
  it('readCtx7Credentials 只读本地文件：缺失/损坏/无 token 返回 false，有 token 返回 true 与账号名', () => {
    const file = path.join(tmp, 'credentials.json');
    expect(readCtx7Credentials(file)).toEqual({ loggedIn: false, account: null });

    fs.writeFileSync(file, '{broken');
    expect(readCtx7Credentials(file)).toEqual({ loggedIn: false, account: null });

    fs.writeFileSync(file, JSON.stringify({ email: 'a@b.com' }));
    expect(readCtx7Credentials(file)).toEqual({ loggedIn: false, account: 'a@b.com' });

    fs.writeFileSync(file, JSON.stringify({ access_token: 'tok-123', email: 'dev@example.com' }));
    expect(readCtx7Credentials(file)).toEqual({ loggedIn: true, account: 'dev@example.com' });

    fs.writeFileSync(file, JSON.stringify({ token: 'tok-456' }));
    expect(readCtx7Credentials(file)).toEqual({ loggedIn: true, account: null });
  });

  it('resolveCtx7Entry 读取 package.json 的 bin 入口并拦住路径穿越', () => {
    const root = path.join(tmp, 'toolkit');
    expect(resolveCtx7Entry(root)).toBeNull();

    const pkgDir = path.join(root, 'node_modules', 'ctx7');
    fs.mkdirSync(path.join(pkgDir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'dist', 'index.js'), 'console.log("hi");\n');
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'ctx7', bin: { ctx7: 'dist/index.js' } }));
    expect(resolveCtx7Entry(root)).toBe(path.join(pkgDir, 'dist', 'index.js'));

    // 路径穿越被拦
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'ctx7', bin: '../../evil.js' }));
    expect(resolveCtx7Entry(root)).toBeNull();
  });

  it('ctx7 未安装时 start 触发安装并返回明确错误；已安装时用托管 node 直接跑 bin 入口且不走 shell', async () => {
    const root = path.join(tmp, 'toolkit');
    const packsDir = path.join(tmp, 'packs', 'toolkit');
    const mgr = new PackManager({ def: toolkitPack, root: () => root, packsDir: () => packsDir, platform: 'linux', env: { PATH: '/usr/bin' } });
    const installSpy = vi.spyOn(mgr, 'install').mockReturnValue({ id: 'j1', target: 'context7', state: 'running', error: null, startedAt: 1 });
    const openUrl = vi.fn(async () => {});
    const spawnCalls: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];

    const fakeChild = () => {
      const ee = new EventEmitter() as ChildProcess;
      ee.stdout = new PassThrough();
      ee.stderr = new PassThrough();
      ee.stdin = new PassThrough();
      ee.kill = vi.fn(() => true);
      return ee;
    };
    let child: ChildProcess | null = null;
    const spawnFn = vi.fn((cmd: string, args: readonly string[], opts: Record<string, unknown>) => {
      spawnCalls.push({ cmd, args: [...args], opts });
      child = fakeChild();
      return child;
    }) as unknown as typeof import('node:child_process').spawn;

    const partLogin = createCtx7PartLogin({
      toolkit: mgr,
      root: () => root,
      openUrl,
      credentialsFile: () => path.join(tmp, 'creds.json'),
      platform: 'linux',
      env: { PATH: '/usr/bin' },
      spawnFn,
    });

    // 未安装时：触发安装，返回明确错误，不调用 spawn
    const r0 = await partLogin.start();
    expect(r0.state).toBe('failed');
    expect(r0.error).toContain('尚未安装');
    expect(installSpy).toHaveBeenCalledWith('context7');
    expect(spawnCalls).toHaveLength(0);

    // 放入托管 node 与 ctx7 bin 入口
    const managedNode = path.join(root, 'node', 'bin', 'node');
    fs.mkdirSync(path.dirname(managedNode), { recursive: true });
    fs.writeFileSync(managedNode, '');
    const pkgDir = path.join(root, 'node_modules', 'ctx7');
    fs.mkdirSync(path.join(pkgDir, 'bin'), { recursive: true });
    const entry = path.join(pkgDir, 'bin', 'ctx7.js');
    fs.writeFileSync(entry, '');
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'ctx7', bin: 'bin/ctx7.js' }));

    const r1 = await partLogin.start();
    expect(r1.state).toBe('starting');
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.cmd).toBe(managedNode);
    expect(spawnCalls[0]!.args).toEqual([entry, 'login', '--no-browser']);
    expect(spawnCalls[0]!.opts.shell).toBeUndefined();
    expect((spawnCalls[0]!.opts.env as Record<string, string>).CTX7_TELEMETRY_DISABLED).toBe('1');

    // 模拟输出设备码，触发内置浏览器 openUrl
    child!.stdout!.emit('data', Buffer.from('Visit https://context7.com/oauth/device?user_code=ABCD-1234\n'));
    expect(await partLogin.status()).toEqual({
      state: 'waiting',
      url: 'https://context7.com/oauth/device?user_code=ABCD-1234',
      code: 'ABCD-1234',
    });
    expect(openUrl).toHaveBeenCalledWith('https://context7.com/oauth/device?user_code=ABCD-1234');

    partLogin.dispose?.();
    mgr.dispose();
  });
});

describe('ensureToolkitPlugin：mobile 子技能', () => {
  it('入口、参考文档与脚本渲染出绝对路径，无残留模板变量与品牌名', () => {
    const pluginDir = path.join(tmp, 'plugin-mobile');
    ensureToolkitPlugin({ pluginDir, platform: 'darwin' });
    const dir = path.join(pluginDir, 'skills', 'toolkit');
    const top = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
    expect(top).toContain(`${dir}/mobile/SKILL.md`);

    const brand = (t: string) => t.split(pluginDir).join('').replace(/cosyee:[a-z-]+|cosyee-[a-z-]+|claude-plugin/g, '');
    const docs = ['SKILL.md', 'references/android.md', 'references/android-proxy.md', 'references/android-sideload.md', 'references/ios.md'];
    for (const rel of fs.readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
      const normalized = rel.split(path.sep).join('/');
      if (/\.(py|js|mjs|cjs|ts|sh|ps1|bat|cmd)$/i.test(rel)) expect(normalized).toMatch(/^scripts\//);
      if (!normalized.endsWith('SKILL.md') && !normalized.includes('/references/')) continue;
      const content = fs.readFileSync(path.join(dir, rel), 'utf8');
      for (const part of content.split(`${dir}/scripts/`).slice(1)) {
        const target = part.match(/^[\w./-]+/)?.[0];
        expect(target).toBeTruthy();
        expect(fs.statSync(path.join(dir, 'scripts', target!)).isFile()).toBe(true);
      }
    }
    for (const rel of docs) {
      const md = fs.readFileSync(path.join(dir, 'mobile', rel), 'utf8');
      expect(md, rel).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
      expect(brand(md), rel).not.toMatch(/Cosyee|Claude|Anthropic|Kiro/i);
    }
    const md = fs.readFileSync(path.join(dir, 'mobile', 'SKILL.md'), 'utf8');
    for (const s of ['devices.py', 'android-connect.py', 'ios.py']) expect(md).toContain(`${dir}/scripts/mobile/${s}`);
    for (const r of ['android.md', 'android-proxy.md', 'android-sideload.md', 'ios.md']) expect(md).toContain(`${dir}/mobile/references/${r}`);

    for (const s of ['devices.py', 'ios.py', 'android-connect.py', 'android-info.py', 'android-uidump.py', 'usb-relay.py', 'apksig.py']) {
      const f = path.join(dir, 'scripts', 'mobile', s);
      expect(brand(fs.readFileSync(f, 'utf8')), s).not.toMatch(/Cosyee|Claude|Anthropic|Kiro/i);
    }
  });
});

describe('ensureToolkitPlugin：tailnet 子技能', () => {
  it('子技能与脚本渲染出绝对路径', () => {
    const pluginDir = path.join(tmp, 'plugin');
    ensureToolkitPlugin({ pluginDir, platform: 'darwin' });
    const dir = path.join(pluginDir, 'skills', 'toolkit');
    const md = fs.readFileSync(path.join(dir, 'tailnet', 'SKILL.md'), 'utf8');
    expect(md).not.toMatch(/\{\{[A-Z_]+\}\}/);
    expect(md).toContain(`${dir}/scripts/tailnet/tsnet.py`);
    expect(md).toContain(path.join(tmp, 'tailnet', 'network.json'));
    const top = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
    expect(top).toContain(`${dir}/tailnet/SKILL.md`);
    const py = path.join(dir, 'scripts', 'tailnet', 'tsnet.py');
    expect(fs.readFileSync(py, 'utf8')).toContain(`"${path.join(tmp, 'tailnet', 'network.json')}"`);
  });

  it('OAuth 凭据配置参考文档与保存脚本均已渲染且无残留模板变量', () => {
    const pluginDir = path.join(tmp, 'plugin-oauth');
    ensureToolkitPlugin({ pluginDir, platform: 'win32' });
    const posixPlugin = pluginDir.replace(/\\/g, '/');
    const dir = path.join(pluginDir, 'skills', 'toolkit');
    const posixDir = dir.replace(/\\/g, '/');

    const top = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
    expect(top).not.toContain('{{');
    expect(top).toContain('OAuth 凭据');
    expect(top).not.toContain('Cosyee');

    const md = fs.readFileSync(path.join(dir, 'tailnet', 'SKILL.md'), 'utf8');
    expect(md).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
    expect(md).toContain(`${posixDir}/tailnet/references/oauth-setup.md`);
    expect(md).toContain(`${posixDir}/scripts/tailnet/save_cred.py`);

    const oauthMd = fs.readFileSync(path.join(dir, 'tailnet', 'references', 'oauth-setup.md'), 'utf8');
    expect(oauthMd).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
    expect(oauthMd).toContain(`${posixPlugin}/bin/cosyee-browser`);
    expect(oauthMd).toContain(`${posixDir}/scripts/tailnet/save_cred.py`);
    expect(oauthMd).toContain('Ctrl+Shift+P');

    const savePy = path.join(dir, 'scripts', 'tailnet', 'save_cred.py');
    expect(fs.existsSync(savePy)).toBe(true);
    expect(fs.readFileSync(savePy, 'utf8')).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
  });
});

describe('ensureToolkitPlugin：address 子技能', () => {
  it('子技能文档与脚本渲染出绝对路径，无残留模板变量与品牌名', () => {
    const pluginDir = path.join(tmp, 'plugin-address');
    ensureToolkitPlugin({ pluginDir, platform: 'darwin' });
    const dir = path.join(pluginDir, 'skills', 'toolkit');
    const brand = (t: string) => t.split(pluginDir).join('').replace(/cosyee:[a-z-]+|cosyee-[a-z-]+|claude-plugin/g, '');

    const top = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
    expect(top).not.toContain('{{');
    expect(top).toContain(`${dir}/address/SKILL.md`);

    const md = fs.readFileSync(path.join(dir, 'address', 'SKILL.md'), 'utf8');
    expect(md).not.toContain('{{');
    expect(md).toContain(`${dir}/scripts/address.py`);
    expect(brand(md)).not.toMatch(/Cosyee|Claude|Anthropic|Kiro/i);

    const pyPath = path.join(dir, 'scripts', 'address.py');
    expect(fs.existsSync(pyPath)).toBe(true);
    const py = fs.readFileSync(pyPath, 'utf8');
    expect(brand(py)).not.toMatch(/Cosyee|Claude|Anthropic|Kiro/i);
  });
});
