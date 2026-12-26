import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextSkill, SkillMode } from '@cosyee/shared';
import { Manager } from './claude/manager.js';
import { setUserAssetsRoot } from './evolve/userAssets.js';
import { hashSkillRaw, parseFrontmatter, READONLY_REASONS, readSkillDetail, saveSkillDetail, SkillConflictError } from './skillDetail.js';
import { HttpError } from './workspaces.js';
import { testDual, testSessionStore } from './engine/testing/testDual.js';

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

describe('skillDetail', () => {
  let tmp: string;
  let configDir: string;
  let cwd: string;
  let dataHome: string;
  let pluginDir: string;
  let claudeJson: string;
  let prevClaudeConfigDir: string | undefined;
  let prevCosyeeHome: string | undefined;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-skill-detail-'));
    vi.spyOn(os, 'homedir').mockReturnValue(tmp);
    configDir = path.join(tmp, 'claude');
    cwd = path.join(tmp, 'workspace');
    dataHome = path.join(tmp, 'cosyee');
    pluginDir = path.join(dataHome, 'claude-plugin');
    claudeJson = path.join(configDir, '.claude.json');
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(dataHome, { recursive: true });
    setUserAssetsRoot(null);
    prevClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    prevCosyeeHome = process.env.COSYEE_HOME;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    process.env.COSYEE_HOME = dataHome;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setUserAssetsRoot(null);
    if (prevClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaudeConfigDir;
    if (prevCosyeeHome === undefined) delete process.env.COSYEE_HOME;
    else process.env.COSYEE_HOME = prevCosyeeHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('用户级与项目级磁盘 skill：可写，解析 frontmatter、body 与 hash，重名后拒绝读写', () => {
    const userRaw = [
      '---',
      'name: my-skill',
      'description: "用户级描述"',
      '---',
      '',
      '# 正文内容',
      'Hello world',
    ].join('\n');
    const userDir = path.join(tmp, '.agents', 'skills', 'my-skill');
    writeFile(path.join(userDir, 'SKILL.md'), userRaw);

    const d1 = readSkillDetail({
      name: 'my-skill',
      configDir,
      cwd,
      claudeJsonFile: claudeJson,
      dataHome,
      modes: { 'my-skill': 'on' },
      contextSkill: { name: 'my-skill', mode: 'on', tokens: 42, source: 'userSettings' },
    });

    expect(d1).toEqual({
      name: 'my-skill',
      raw: userRaw,
      frontmatter: { name: 'my-skill', description: '用户级描述' },
      body: '# 正文内容\nHello world',
      source: 'userSettings',
      dir: userDir,
      path: path.join(userDir, 'SKILL.md'),
      writable: true,
      mode: 'on',
      tokens: 42,
      hash: hashSkillRaw(userRaw),
    });
    expect(d1?.hash).toMatch(/^[0-9a-f]{16}$/);

    const projRaw = '---\nname: local-skill\ndescription: >\n  项目级\n  多行描述\n---\n\n项目正文\n';
    const projDir = path.join(cwd, '.agents', 'skills', 'local-skill');
    writeFile(path.join(projDir, 'SKILL.md'), projRaw);

    const d2 = readSkillDetail({
      name: 'local-skill',
      configDir,
      cwd,
      claudeJsonFile: claudeJson,
      dataHome,
      modes: { 'local-skill': 'user-invocable-only' },
    });
    expect(d2).toMatchObject({
      source: 'projectSettings',
      dir: projDir,
      path: path.join(projDir, 'SKILL.md'),
      writable: true,
      mode: 'user-invocable-only',
      tokens: null,
      frontmatter: { name: 'local-skill', description: '项目级 多行描述' },
      body: '项目正文\n',
      hash: hashSkillRaw(projRaw),
    });
    expect(d2?.readonlyReason).toBeUndefined();

    const conflict = path.join(cwd, '.agents', 'skills', 'my-skill', 'SKILL.md');
    const otherRaw = projRaw.replace('local-skill', 'my-skill');
    writeFile(conflict, otherRaw);
    const opts = { name: 'my-skill', configDir, cwd, dataHome, claudeJsonFile: claudeJson };
    expect(readSkillDetail(opts)).toBeNull();
    expect(() => saveSkillDetail({ ...opts, raw: otherRaw, baseHash: d1!.hash })).toThrow(expect.objectContaining({ status: 404 }));
    expect(fs.readFileSync(conflict, 'utf8')).toBe(otherRaw);
    expect(fs.readFileSync(d1!.path!, 'utf8')).toBe(userRaw);
  });

  it('内置 cosyee:* 无用户副本时读内置原件（保留 {{…}} 占位符）且 customized=false，有副本时读副本且 customized=true', () => {
    const noCopy = readSkillDetail({
      name: 'cosyee:browser',
      configDir,
      cwd,
      claudeJsonFile: claudeJson,
      dataHome,
      modes: { 'cosyee:browser': 'on' },
    });

    expect(noCopy).not.toBeNull();
    expect(noCopy).toMatchObject({
      name: 'cosyee:browser',
      source: 'plugin',
      writable: true,
      customized: false,
      mode: 'on',
    });
    expect(noCopy?.raw).toContain('{{SKILL_NAME}}');
    expect(noCopy?.raw).toContain('{{W}}');
    expect(noCopy?.path).toBeTruthy();
    expect(noCopy?.hash).toBe(hashSkillRaw(noCopy!.raw));

    // 启动同步出的副本与出厂原文一致（换行不同也算一致）：不算自定义
    const copyDir = path.join(dataHome, 'assets', 'browser');
    const copyPath = path.join(copyDir, 'SKILL.md');
    writeFile(copyPath, noCopy!.raw.replace(/\r?\n/g, '\r\n'));
    const synced = readSkillDetail({ name: 'cosyee:browser', configDir, cwd, claudeJsonFile: claudeJson, dataHome, modes: { 'cosyee:browser': 'on' } });
    expect(synced).toMatchObject({ path: copyPath, customized: false });

    // 写入用户副本 <dataHome>/assets/browser/SKILL.md
    const customRaw = '---\nname: {{SKILL_NAME}}\ndescription: 自定义浏览器说明\n---\n\n自定义正文 {{W}}\n';
    writeFile(copyPath, customRaw);

    const withCopy = readSkillDetail({
      name: 'cosyee:browser',
      configDir,
      cwd,
      claudeJsonFile: claudeJson,
      dataHome,
      modes: { 'cosyee:browser': 'on' },
    });
    expect(withCopy).toEqual({
      name: 'cosyee:browser',
      raw: customRaw,
      frontmatter: { name: '{{SKILL_NAME}}', description: '自定义浏览器说明' },
      body: '自定义正文 {{W}}\n',
      source: 'plugin',
      dir: copyDir,
      path: copyPath,
      writable: true,
      customized: true,
      mode: 'on',
      tokens: null,
      hash: hashSkillRaw(customRaw),
    });
  });

  it('原生用户与项目技能不可读写，CLI 观测只能提供只读元数据', () => {
    for (const [name, root] of [['native', configDir], ['legacy', path.join(cwd, '.claude')]] as const) {
      const file = path.join(root, 'skills', name, 'SKILL.md');
      const raw = `---\nname: ${name}\ndescription: native\n---\noriginal`;
      writeFile(file, raw);
      const opts = { name, configDir, cwd, dataHome, claudeJsonFile: claudeJson };
      expect(readSkillDetail(opts)).toBeNull();
      const observed = { ...opts, initSkills: [name] };
      expect(readSkillDetail(observed)).toMatchObject({
        raw: '', body: '', path: null, dir: null, writable: false, readonlyReason: READONLY_REASONS.cliBuiltin,
      });
      expect(() => saveSkillDetail({ ...observed, raw: raw + ' changed', baseHash: hashSkillRaw(raw) }))
        .toThrow(expect.objectContaining({ status: 403 }));
      expect(fs.readFileSync(file, 'utf8')).toBe(raw);
    }
  });

  it('插件和云端同步 skill 不返回正文；管理包子 skill 返回 raw 且只读', () => {
    // 1. 插件 skill
    const pluginInstall = path.join(tmp, 'ext-plugin');
    const pluginSkillDir = path.join(pluginInstall, 'skills', 'helper');
    const pluginRaw = '---\nname: helper\ndescription: 插件技能\n---\n\n插件正文\n';
    writeFile(path.join(pluginSkillDir, 'SKILL.md'), pluginRaw);
    writeFile(
      path.join(configDir, 'plugins', 'installed_plugins.json'),
      JSON.stringify({ plugins: { 'acme@mp': [{ installPath: pluginInstall }] } }),
    );

    const dPlugin = readSkillDetail({
      name: 'acme:helper',
      configDir,
      cwd,
      claudeJsonFile: claudeJson,
      dataHome,
    });
    expect(dPlugin).toBeNull();
    expect(fs.readFileSync(path.join(pluginSkillDir, 'SKILL.md'), 'utf8')).toBe(pluginRaw);

    // 2. 云端同步 skill
    const org = '11111111-1111-4111-8111-111111111111';
    const acc = '22222222-2222-4222-8222-222222222222';
    writeFile(claudeJson, JSON.stringify({ oauthAccount: { organizationUuid: org, accountUuid: acc } }));
    const syncedDir = path.join(configDir, 'skills', 'synced', `${org}_${acc}`, 'deep-research');
    const syncedRaw = '---\nname: deep-research\ndescription: 云端技能\n---\n\n云端正文\n';
    writeFile(path.join(syncedDir, 'SKILL.md'), syncedRaw);

    const dSynced = readSkillDetail({
      name: 'anthropic-skills:deep-research',
      configDir,
      cwd,
      claudeJsonFile: claudeJson,
      dataHome,
    });
    expect(dSynced).toBeNull();
    for (const [name, source, file, raw] of [
      ['acme:helper', 'plugin', path.join(pluginSkillDir, 'SKILL.md'), pluginRaw],
      ['anthropic-skills:deep-research', 'syncedSkills', path.join(syncedDir, 'SKILL.md'), syncedRaw],
    ] as const) {
      const opts = { name, configDir, cwd, dataHome, claudeJsonFile: claudeJson,
        contextSkill: { name, source, mode: 'on', tokens: 10 } } as const;
      expect(readSkillDetail(opts)).toMatchObject({
        name, source, raw: '', body: '', dir: null, path: null, writable: false,
        readonlyReason: READONLY_REASONS.cliBuiltin, hash: hashSkillRaw(''),
      });
      expect(() => saveSkillDetail({ ...opts, raw: raw + ' changed', baseHash: hashSkillRaw(raw) }))
        .toThrow(expect.objectContaining({ status: 403 }));
      expect(fs.readFileSync(file, 'utf8')).toBe(raw);
    }

    // 3. 管理包子 skill
    const packSubDir = path.join(pluginDir, 'packs', 'offices', 'xlsx');
    const packRaw = '---\nname: xlsx\ndescription: 表格处理\n---\n\n子 skill 正文\n';
    writeFile(path.join(packSubDir, 'SKILL.md'), packRaw);

    const dPack = readSkillDetail({
      name: 'offices:xlsx',
      configDir,
      cwd,
      claudeJsonFile: claudeJson,
      pluginDir,
      dataHome,
    });
    expect(dPack).toMatchObject({
      name: 'offices:xlsx',
      raw: packRaw,
      source: 'plugin',
      dir: packSubDir,
      path: path.join(packSubDir, 'SKILL.md'),
      writable: false,
      readonlyReason: READONLY_REASONS.pack,
      hash: hashSkillRaw(packRaw),
    });
  });

  it('CLI 自带 skill（磁盘找不到）：raw 为空、dir/path 为 null、只读并带原因', () => {
    const ctxSkill: ContextSkill = { name: 'simplify', mode: 'on', tokens: 120, source: 'bundled' };
    const d = readSkillDetail({
      name: 'simplify',
      configDir,
      cwd,
      claudeJsonFile: claudeJson,
      dataHome,
      contextSkill: ctxSkill,
    });
    expect(d).toEqual({
      name: 'simplify',
      raw: '',
      frontmatter: {},
      body: '',
      source: 'bundled',
      dir: null,
      path: null,
      writable: false,
      readonlyReason: READONLY_REASONS.cliBuiltin,
      mode: 'on',
      tokens: 120,
      hash: hashSkillRaw(''),
    });

    // 仅出现在 initSkills 中也识别为 CLI 自带
    const dInit = readSkillDetail({
      name: 'schedule',
      configDir,
      cwd,
      claudeJsonFile: claudeJson,
      dataHome,
      initSkills: ['schedule'],
    });
    expect(dInit).toMatchObject({
      name: 'schedule',
      raw: '',
      dir: null,
      path: null,
      writable: false,
      readonlyReason: READONLY_REASONS.cliBuiltin,
      source: 'bundled',
    });
  });

  it('不存在的 skill：readSkillDetail 返回 null，Manager.readSkillDetail 抛 404', async () => {
    const d = readSkillDetail({
      name: 'non-existent-skill',
      configDir,
      cwd,
      claudeJsonFile: claudeJson,
      dataHome,
    });
    expect(d).toBeNull();

    const m = new Manager({ sessionStore: testSessionStore(), dual: testDual(), skills: { get: () => ({} as Record<string, SkillMode>), setMany: () => {} } } as never);
    await expect(m.readSkillDetail('sid', 'non-existent-skill', cwd)).rejects.toBeInstanceOf(HttpError);
    await expect(m.readSkillDetail('sid', 'non-existent-skill', cwd)).rejects.toMatchObject({ status: 404 });
  });

  it('Manager.readSkillDetail：被托管隐藏的 skill 返回 writable=false 且 readonlyReason 为托管原因', async () => {
    const pdfDir = path.join(tmp, '.agents', 'skills', 'pdf');
    const pdfRaw = '---\nname: pdf\ndescription: local pdf\n---\n\nPDF body\n';
    writeFile(path.join(pdfDir, 'SKILL.md'), pdfRaw);

    const m = new Manager({ sessionStore: testSessionStore(), dual: testDual(), skills: { get: () => ({} as Record<string, SkillMode>), setMany: () => {} } } as never);
    const detail = await m.readSkillDetail('sid', 'pdf', cwd);
    expect(detail).toMatchObject({
      name: 'pdf',
      raw: pdfRaw,
      writable: false,
      mode: 'off',
    });
    expect(detail.readonlyReason).toContain('整合接管');
  });

  it('parseFrontmatter 支持空输入、引号、注释与多行块', () => {
    expect(parseFrontmatter('')).toEqual({});
    expect(
      parseFrontmatter('# comment\nname: "foo"\ndesc: |\n  line1\n  line2\nfolded: >\n  a\n  b'),
    ).toEqual({
      name: 'foo',
      desc: 'line1\nline2',
      folded: 'a b',
    });
  });

  it('saveSkillDetail：用户级保存成功并原子写回，baseHash 不一致时抛 409 并带当前 hash', () => {
    const userDir = path.join(tmp, '.agents', 'skills', 'editable');
    const skillPath = path.join(userDir, 'SKILL.md');
    const v1 = '---\nname: editable\ndescription: 第一版\n---\n\n正文 v1\n';
    writeFile(skillPath, v1);

    const v2 = '---\nname: editable\ndescription: 第二版\n---\n\n正文 v2\n';
    const saved = saveSkillDetail({
      name: 'editable',
      configDir,
      cwd,
      claudeJsonFile: claudeJson,
      dataHome,
      raw: v2,
      baseHash: hashSkillRaw(v1),
    });
    expect(saved).toEqual({ hash: hashSkillRaw(v2) });
    expect(fs.readFileSync(skillPath, 'utf8')).toBe(v2);

    // 用旧 baseHash 再次保存 → 409，带当前磁盘 hash
    const v3 = '---\nname: editable\ndescription: 第三版\n---\n\n正文 v3\n';
    let caught: unknown;
    try {
      saveSkillDetail({
        name: 'editable',
        configDir,
        cwd,
        claudeJsonFile: claudeJson,
        dataHome,
        raw: v3,
        baseHash: hashSkillRaw(v1),
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(SkillConflictError);
    expect(caught).toMatchObject({ status: 409, hash: hashSkillRaw(v2) });
    // 磁盘内容未被覆盖
    expect(fs.readFileSync(skillPath, 'utf8')).toBe(v2);
  });

  it('saveSkillDetail：内置 skill 写用户副本后 customized=true，reset=true 后恢复出厂原文且 customized=false', () => {
    const initial = readSkillDetail({
      name: 'cosyee:browser',
      configDir,
      cwd,
      claudeJsonFile: claudeJson,
      dataHome,
    });
    expect(initial).not.toBeNull();
    expect(initial?.customized).toBe(false);

    const customRaw = '---\nname: {{SKILL_NAME}}\ndescription: 自定义内置浏览器说明\n---\n\n自定义正文 {{W}}\n';
    const saved = saveSkillDetail({
      name: 'cosyee:browser',
      configDir,
      cwd,
      claudeJsonFile: claudeJson,
      dataHome,
      raw: customRaw,
      baseHash: initial!.hash,
    });
    expect(saved).toEqual({ hash: hashSkillRaw(customRaw), customized: true });

    const copyPath = path.join(dataHome, 'assets', 'browser', 'SKILL.md');
    expect(fs.readFileSync(copyPath, 'utf8')).toBe(customRaw);
    expect(
      readSkillDetail({ name: 'cosyee:browser', configDir, cwd, claudeJsonFile: claudeJson, dataHome }),
    ).toMatchObject({ raw: customRaw, path: copyPath, customized: true });

    // reset: true 不需要 raw / baseHash，恢复出厂原文且 customized=false
    const resetRes = saveSkillDetail({
      name: 'cosyee:browser',
      configDir,
      cwd,
      claudeJsonFile: claudeJson,
      dataHome,
      reset: true,
    });
    expect(resetRes.customized).toBe(false);
    expect(resetRes.hash).toMatch(/^[0-9a-f]{16}$/);
    expect(fs.readFileSync(copyPath, 'utf8').replace(/\r\n/g, '\n')).toBe(initial!.raw.replace(/\r\n/g, '\n'));

    const afterReset = readSkillDetail({
      name: 'cosyee:browser',
      configDir,
      cwd,
      claudeJsonFile: claudeJson,
      dataHome,
    });
    expect(afterReset).toMatchObject({ customized: false, hash: resetRes.hash });
  });

  it('saveSkillDetail：外部插件、托管隐藏与不存在分别拒绝，frontmatter 缺失或字段不全返回 400', async () => {
    // 1. 外部插件不属于可定位来源（404）
    const pluginInstall = path.join(tmp, 'ro-plugin');
    const pluginRaw = '---\nname: ro\ndescription: 插件\n---\n\n正文\n';
    writeFile(path.join(pluginInstall, 'skills', 'ro', 'SKILL.md'), pluginRaw);
    writeFile(
      path.join(configDir, 'plugins', 'installed_plugins.json'),
      JSON.stringify({ plugins: { 'acme@mp': [{ installPath: pluginInstall }] } }),
    );
    expect(() =>
      saveSkillDetail({
        name: 'acme:ro',
        configDir,
        cwd,
        claudeJsonFile: claudeJson,
        dataHome,
        raw: pluginRaw + ' changed',
        baseHash: hashSkillRaw(pluginRaw),
      }),
    ).toThrow(expect.objectContaining({ status: 404 }));
    expect(fs.readFileSync(path.join(pluginInstall, 'skills', 'ro', 'SKILL.md'), 'utf8')).toBe(pluginRaw);

    // 2. frontmatter 缺失 / 缺少 name / 缺少 description → 400
    const userDir = path.join(tmp, '.agents', 'skills', 'check-fm');
    const validRaw = '---\nname: check-fm\ndescription: ok\n---\n\nbody\n';
    writeFile(path.join(userDir, 'SKILL.md'), validRaw);
    const validHash = hashSkillRaw(validRaw);

    for (const badRaw of [
      '# 没有 frontmatter\n',
      '---\nname: check-fm\n---\n\n缺少 description\n',
      '---\ndescription: only desc\n---\n\n缺少 name\n',
      '---\nname:   \ndescription: ok\n---\n\n空白 name\n',
    ]) {
      expect(() =>
        saveSkillDetail({
          name: 'check-fm',
          configDir,
          cwd,
          claudeJsonFile: claudeJson,
          dataHome,
          raw: badRaw,
          baseHash: validHash,
        }),
      ).toThrow(expect.objectContaining({ status: 400 }));
    }

    // 3. Manager.saveSkill：不存在 → 404，托管隐藏 → 403，用户级可正常保存
    const m = new Manager({ sessionStore: testSessionStore(), dual: testDual(), skills: { get: () => ({} as Record<string, SkillMode>), setMany: () => {} } } as never);
    await expect(m.saveSkill('sid', 'missing-skill', cwd, validRaw, validHash)).rejects.toMatchObject({ status: 404 });

    const pdfRaw = '---\nname: pdf\ndescription: local pdf\n---\n\nbody\n';
    writeFile(path.join(tmp, '.agents', 'skills', 'pdf', 'SKILL.md'), pdfRaw);
    await expect(m.saveSkill('sid', 'pdf', cwd, pdfRaw, hashSkillRaw(pdfRaw))).rejects.toMatchObject({ status: 403 });

    const nextRaw = '---\nname: check-fm\ndescription: updated\n---\n\nnew body\n';
    const res = await m.saveSkill('sid', 'check-fm', cwd, nextRaw, validHash);
    expect(res).toEqual({ hash: hashSkillRaw(nextRaw) });
  });
});
