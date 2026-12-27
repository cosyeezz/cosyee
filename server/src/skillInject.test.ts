import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { expandBangLines, injectSkills, missingMcp, resolveDelegateSkills, syncedMcpNames } from './delegate/skillInject.js';
import { ensureHelloPlugin, helloWrapperPath } from './hello/skill.js';
import { stripSkillBlock, TASK_SKILL_NOTE } from './engine/shared/skillMention.js';
import { evolveFooter } from './evolve/skill.js';

let tmp: string;
let configDir: string;
let cwd: string;
let pluginDir: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-skill-inject-'));
  vi.spyOn(os, 'homedir').mockReturnValue(tmp);
  configDir = path.join(tmp, 'config');
  cwd = path.join(tmp, 'repo');
  pluginDir = path.join(tmp, 'claude-plugin');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeFile(p: string, content: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
}

const md = (body: string) => `---\nname: x\ndescription: d\n---\n\n${body}\n`;

describe('resolveDelegateSkills', () => {
  it('管理包子 skill 按 <包>:<子skill> 从 packs/ 读；未下载或包名不认识算 unknown', () => {
    writeFile(path.join(pluginDir, 'packs', 'offices', 'xlsx', 'SKILL.md'), md('xlsx body'));
    const r = resolveDelegateSkills(['offices:xlsx', '/offices:xlsx', 'offices:docx', 'other:xlsx', 'offices:../x'], { configDir, cwd, pluginDir });
    expect(r.skills.map((s) => [s.name, s.body.trim(), s.dir])).toEqual([['offices:xlsx', 'xlsx body', path.join(pluginDir, 'packs', 'offices', 'xlsx')]]);
    expect(r.unknown).toEqual(['offices:docx', 'other:xlsx', 'offices:../x']);
  });

  it('内置和两处共享 skill 可解析，外部插件不可解析；正文去掉 frontmatter，dir 为绝对目录；重复与开头的 / 忽略', () => {
    writeFile(path.join(pluginDir, 'skills', 'video', 'SKILL.md'), md('builtin body'));
    const mine = path.join(tmp, '.agents', 'skills', 'mine');
    const local = path.join(cwd, '.agents', 'skills', 'local');
    writeFile(path.join(mine, 'SKILL.md'), md('user body'));
    writeFile(path.join(local, 'SKILL.md'), md('project body'));
    const installPath = path.join(tmp, 'acme');
    writeFile(path.join(installPath, 'skills', 'pdf', 'SKILL.md'), md('plugin body'));
    writeFile(
      path.join(configDir, 'plugins', 'installed_plugins.json'),
      JSON.stringify({ plugins: { 'acme@1': [{ installPath }] } }),
    );

    const r = resolveDelegateSkills(['cosyee:video', 'mine', '/local', 'acme:pdf', 'mine'], {
      configDir, cwd, pluginDir, authorize: () => 'approved-version',
    });
    expect(r.unknown).toEqual(['acme:pdf']);
    expect(r.skills.map((s) => [s.name, s.body.trim()])).toEqual([
      ['cosyee:video', 'builtin body'],
      ['mine', 'user body'],
      ['local', 'project body'],
    ]);
    expect(r.skills[1]!.dir).toBe(mine);
    expect(r.skills[2]!.dir).toBe(local);
    expect(r.skills[0]!.dir).toBe(path.join(pluginDir, 'skills', 'video'));
    for (const s of r.skills) expect(path.isAbsolute(s.dir)).toBe(true);
  });

  it('即使授权也不解析原生目录、同步桶或跨范围重名项', () => {
    const org = '11111111-1111-4111-8111-111111111111';
    const acc = '22222222-2222-4222-8222-222222222222';
    writeFile(path.join(configDir, '.claude.json'), JSON.stringify({ oauthAccount: { organizationUuid: org, accountUuid: acc } }));
    writeFile(path.join(configDir, 'skills', 'synced', `${org}_${acc}`, 'cloud', 'SKILL.md'), md('cloud'));
    writeFile(path.join(configDir, 'skills', 'mine', 'SKILL.md'), md('native user'));
    writeFile(path.join(cwd, '.claude', 'skills', 'local', 'SKILL.md'), md('native project'));
    for (const base of [tmp, cwd]) writeFile(path.join(base, '.agents', 'skills', 'dup', 'SKILL.md'), md(base));
    const names = ['mine', 'local', 'anthropic-skills:cloud', 'cloud', 'dup'];
    expect(resolveDelegateSkills(names, { configDir, cwd, pluginDir, authorize: () => 'approved-version' }))
      .toEqual({ skills: [], unknown: names });
  });

  it('委派名单和斜杠前缀不替代手动授权，授权回调拒绝时不注入', () => {
    writeFile(path.join(cwd, '.agents', 'skills', 'manual', 'SKILL.md'), md('manual body'));
    const authorize = vi.fn(() => undefined);
    expect(resolveDelegateSkills(['/manual', 'manual'], { configDir, cwd, pluginDir, authorize }))
      .toEqual({ skills: [], unknown: ['manual'], unavailable: ['manual'] });
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(authorize).toHaveBeenCalledWith('manual', cwd);
  });

  it('内置 skill 去掉末尾旧版问题记录段落，不再被当成依赖 cosyee MCP；中间同名标题的正文保留；纳入成长的「上报」页脚保留', () => {
    const body = '# T\n\n正文\n\n## 问题记录\n\n这是正文自己的一节，没有上报工具。\n\n## 其它\n\n尾\n';
    const legacy =
      '## 问题记录\n\n执行中遇到问题时，运行 `\'/data/bin/cosyee-evolve\' report --target "skill:cosyee:ui-design" --kind other --title "<一句话>"` 记录，不要直接修改技能文件。';
    writeFile(path.join(pluginDir, 'skills', 'ui-design', 'SKILL.md'), `${md(body)}\n${legacy}\n`);
    const r = resolveDelegateSkills(['cosyee:ui-design'], { configDir, cwd, pluginDir });
    expect(r.skills[0]!.body.trim()).toBe(body.trim());
    expect(missingMcp(r.skills, new Set())).toEqual([]);

    const growth = evolveFooter([{ footer: '情况 A：运行 `/data/bin/cosyee-hello miss`。' }])!;
    writeFile(path.join(pluginDir, 'skills', 'ui-design', 'SKILL.md'), `${md(body)}\n${growth}\n`);
    const r2 = resolveDelegateSkills(['cosyee:ui-design'], { configDir, cwd, pluginDir });
    expect(r2.skills[0]!.body).toContain(`尾\n`);
    expect(r2.skills[0]!.body.trim().endsWith(growth)).toBe(true);
  });

  it('未知名字（含路径穿越、不带前缀的内置短名）进 unknown', () => {
    writeFile(path.join(pluginDir, 'skills', 'video', 'SKILL.md'), md('b'));
    writeFile(path.join(pluginDir, 'SKILL.md'), md('outside'));
    const r = resolveDelegateSkills(['nope', 'video', 'cosyee:..', 'cosyee:missing'], { configDir, cwd, pluginDir });
    expect(r.skills).toEqual([]);
    expect(r.unknown).toEqual(['nope', 'video', 'cosyee:..', 'cosyee:missing']);
  });

  it('内置 skill 读取时在 cwd 下展开匹配 hello 包装路径的 !`…` 行，其它 !`…` 保留原样', () => {
    const legacyDir = pluginDir;
    ensureHelloPlugin({ pluginDir: legacyDir, assetsRoot: null, agentApiFile: null });
    pluginDir = path.join(tmp, 'plugin with spaces');
    ensureHelloPlugin({ pluginDir, assetsRoot: null, agentApiFile: null });
    writeFile(path.join(cwd, 'docs', 'hello', 'index.md'), '- auth：认证与会话入口\n');
    const r = resolveDelegateSkills(['cosyee:hello'], { configDir, cwd, pluginDir });
    expect(r.unknown).toEqual([]);
    expect(r.skills).toHaveLength(1);
    const body = r.skills[0]!.body;
    expect(body).toContain('- auth：认证与会话入口');
    expect(body).not.toContain('!`');

    const legacy = helloWrapperPath(legacyDir).replace(/\\/g, '/');
    writeFile(path.join(legacyDir, 'skills', 'custom', 'SKILL.md'), md(`!\`${legacy} root\``));
    const old = resolveDelegateSkills(['cosyee:custom'], { configDir, cwd, pluginDir: legacyDir });
    expect(old.skills[0]!.body).toContain('- auth：认证与会话入口');

    // 其它内置 skill 里不匹配 hello 包装的 !`…` 原样保留，匹配的会被展开
    const wrapper = helloWrapperPath(pluginDir).replace(/\\/g, '/');
    writeFile(
      path.join(pluginDir, 'skills', 'custom', 'SKILL.md'),
      md(`head\n!\`node "${wrapper}.mjs" root\`\n!\`node "${wrapper}.mjs.bak" root\`\n!\`echo keep-me\`\ntail`),
    );
    const r2 = resolveDelegateSkills(['cosyee:custom'], { configDir, cwd, pluginDir });
    expect(r2.skills[0]!.body).toContain('- auth：认证与会话入口');
    expect(r2.skills[0]!.body).toContain('.mjs.bak" root');
    expect(r2.skills[0]!.body).toContain('!`echo keep-me`');
  });
});

describe('expandBangLines', () => {
  const toPosix = (p: string) => p.replace(/\\/g, '/');

  function makeShWrapper(name: string, jsBody: string): string {
    const mjs = path.join(tmp, 'bin', `${name}.mjs`);
    const sh = path.join(tmp, 'bin', name);
    writeFile(mjs, jsBody);
    const nodePosix = toPosix(process.execPath);
    const mjsPosix = toPosix(mjs);
    writeFile(sh, `#!/bin/sh\nexec '${nodePosix}' '${mjsPosix}' "$@"\n`);
    fs.chmodSync(sh, 0o755);
    return toPosix(sh);
  }

  it('匹配 allow 的行首与空白后 !`…` 在 o.cwd 下执行并替换输出；不匹配或无前导空白的原样保留', () => {
    const sh = makeShWrapper(
      'echo-cwd',
      `import path from 'node:path';
const arg = process.argv[2] || '';
process.stdout.write(arg + '@' + path.basename(process.cwd()) + '\\n');
`,
    );
    const escaped = sh.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const allow = new RegExp(`^${escaped}(?:\\s|$)`);
    const subCwd = path.join(cwd, 'my-proj');
    fs.mkdirSync(subCwd, { recursive: true });

    const input = [
      `!\`${sh} first\``,
      `prefix !\`${sh} second\``,
      `nospace!\`${sh} nope\``,
      `!\`echo other\``,
    ].join('\n');

    const out = expandBangLines(input, { cwd: subCwd, allow });
    expect(out).toBe([
      'first@my-proj',
      'prefix second@my-proj',
      `nospace!\`${sh} nope\``,
      '!`echo other`',
    ].join('\n'));
  });

  it('命令失败（非零退出）或超时时替换为空字符串', () => {
    const failSh = makeShWrapper('fail-cmd', 'process.stderr.write("boom\\n"); process.exit(1);\n');
    const slowSh = makeShWrapper('slow-cmd', 'setTimeout(() => process.stdout.write("late"), 600);\n');
    const binPrefix = toPosix(path.join(tmp, 'bin')).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const allow = new RegExp(`^${binPrefix}/`);

    const outFail = expandBangLines(`before\n!\`${failSh}\`\nafter`, { cwd, allow });
    expect(outFail).toBe('before\n\nafter');

    const outTimeout = expandBangLines(`before\n!\`${slowSh}\`\nafter`, { cwd: os.tmpdir(), allow, timeoutMs: 150 });
    expect(outTimeout).toBe('before\n\nafter');
  });
});

describe('missingMcp', () => {
  it('提取 server 名、去重，只返回没有的', () => {
    const skills = [
      { name: 'a', dir: '/a', body: 'use mcp__github__create_issue and mcp__my-db__run__query' },
      { name: 'b', dir: '/b', body: 'mcp__github__list, mcp__have__x' },
    ];
    expect(missingMcp(skills, new Set(['have']))).toEqual(['github', 'my-db']);
    expect(missingMcp(skills, new Set(['have', 'github', 'my-db']))).toEqual([]);
  });
});

describe('injectSkills', () => {
  it('接在任务正文后面，说明为随任务提供；任务正文里的 /名字 不展开；可被 stripSkillBlock 去掉', () => {
    const skills = [
      { name: 'a', dir: 'C:\\s\\a', body: 'run ${CLAUDE_SKILL_DIR}/x.sh' },
      { name: 'b', dir: '/s/b', body: 'second' },
    ];
    const out = injectSkills('do /a now', skills);
    expect(out.startsWith('do /a now\n\n<skill-content>\n')).toBe(true);
    expect(out).toContain('Skill: a\nBase directory for this skill: C:/s/a\n\nrun C:/s/a/x.sh\n\n---\n\nSkill: b\nBase directory for this skill: /s/b\n\nsecond\n</skill-content>');
    expect(out.match(/<skill-content>/g)).toHaveLength(1);
    expect(stripSkillBlock(out)).toBe('do /a now');
    expect(injectSkills('plain', [])).toBe('plain');
  });
});

describe('syncedMcpNames', () => {
  it('账号 .claude.json 顶层与当前项目、项目 .mcp.json，去掉停用的；名字按工具名写法归一', () => {
    writeFile(
      path.join(configDir, '.claude.json'),
      JSON.stringify({
        mcpServers: { top: { command: 'a' }, off: { command: 'b' } },
        projects: {
          [cwd.replace(/\\/g, '/')]: { mcpServers: { 'proj.db': { type: 'http', url: 'https://x' } }, disabledMcpServers: ['off'] },
          '/elsewhere': { mcpServers: { other: { command: 'o' } } },
        },
      }),
    );
    writeFile(path.join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { filed: { command: 'f' } } }));
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'no-base');
    try {
      expect([...syncedMcpNames({ cwd, accountDir: configDir })].sort()).toEqual(['filed', 'proj_db', 'top']);
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prev;
    }
  });
});
