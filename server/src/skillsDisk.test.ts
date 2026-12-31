import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listDiskSkills, listSyncedSkills, readSkillContent, removeDiskSkill } from './skillsDisk.js';

let tmp: string;
let userRoot: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-skills-'));
  vi.spyOn(os, 'homedir').mockReturnValue(tmp);
  userRoot = path.join(tmp, '.agents', 'skills');
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function mkSkill(root: string, name: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---
name: ${name}
---
hi`);
  return dir;
}

describe('skillsDisk', () => {
  it('仅列出两处共享根，跳过隐藏、缺 SKILL.md、跨范围重名和原生插件', () => {
    const cfg = path.join(tmp, 'cfg');
    const proj = path.join(tmp, 'proj');
    const projectRoot = path.join(proj, '.agents', 'skills');
    const alpha = mkSkill(userRoot, 'alpha');
    const local = mkSkill(projectRoot, 'local');
    const first = mkSkill(userRoot, 'dup');
    const second = mkSkill(projectRoot, 'dup');
    mkSkill(userRoot, '.trash');
    fs.mkdirSync(path.join(userRoot, 'empty'), { recursive: true });
    const native = mkSkill(path.join(cfg, 'skills'), 'native');
    const legacy = mkSkill(path.join(proj, '.claude', 'skills'), 'legacy');
    const plug = path.join(tmp, 'plug');
    mkSkill(path.join(plug, 'skills'), 'pdf');
    fs.mkdirSync(path.join(cfg, 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(cfg, 'plugins', 'installed_plugins.json'),
      JSON.stringify({ plugins: { 'anthropic-skills@official': [{ installPath: plug }, { installPath: plug }] } }),
    );

    const list = listDiskSkills(cfg, proj);
    expect(list.map((s) => s.name).sort()).toEqual(['alpha', 'local']);
    expect(list.find((s) => s.name === 'local')).toMatchObject({ source: 'projectSettings', removable: true, dir: local });
    expect(list.find((s) => s.name === 'alpha')).toMatchObject({ source: 'userSettings', removable: true, dir: alpha });
    expect(list.find((s) => s.name === 'anthropic-skills:pdf')).toBeUndefined();
    for (const name of ['dup', 'native', 'legacy']) {
      expect(readSkillContent(name, cfg, proj)).toBeNull();
      expect(() => removeDiskSkill(name, cfg, proj)).toThrow('找不到');
    }
    for (const dir of [first, second, native, legacy]) expect(fs.existsSync(path.join(dir, 'SKILL.md'))).toBe(true);
  });

  it.each(['user', 'project'])('移除 %s：只移到同范围备份目录；不存在 / 带路径的名字都拒绝', (scope) => {
    const cfg = path.join(tmp, 'cfg');
    const backup = path.join(tmp, 'bak');
    const proj = path.join(tmp, 'proj');
    const parent = path.join(scope === 'user' ? tmp : proj, '.agents');
    const dir = mkSkill(path.join(parent, 'skills'), 'alpha');
    fs.writeFileSync(path.join(dir, 'extra.txt'), 'x');

    const dest = removeDiskSkill('alpha', cfg, proj, backup);
    expect(fs.existsSync(dir)).toBe(false);
    expect(path.dirname(dest)).toBe(path.join(parent, '.cosyee-removed'));
    expect(path.basename(dest)).toMatch(/^[0-9a-f-]{36}-alpha$/);
    expect(fs.existsSync(backup)).toBe(false);
    expect(fs.readFileSync(path.join(dest, 'extra.txt'), 'utf8')).toBe('x');

    expect(() => removeDiskSkill('alpha', cfg, proj, backup)).toThrow('找不到');
    expect(() => removeDiskSkill('../escape', cfg, proj, backup)).toThrow('找不到');
  });

  it('客体只发现项目共享技能，不能读取或删除宿主全局技能', () => {
    const host = mkSkill(userRoot, 'private');
    const cwd = path.join(tmp, 'project');
    mkSkill(path.join(cwd, '.agents', 'skills'), 'local');
    expect(listDiskSkills('', cwd).map(s => s.name)).toEqual(['local']);
    expect(readSkillContent('private', '', cwd)).toBeNull();
    expect(() => removeDiskSkill('private', '', cwd)).toThrow();
    expect(fs.existsSync(host)).toBe(true);
  });

  it('移除插件里的 skill 被拒绝', () => {
    const cfg = path.join(tmp, 'cfg');
    const plug = path.join(tmp, 'plug');
    mkSkill(path.join(plug, 'skills'), 'pdf');
    fs.mkdirSync(path.join(cfg, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(cfg, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'p@m': [{ installPath: plug }] } }));
    expect(() => removeDiskSkill('p:pdf', cfg, null, path.join(tmp, 'bak'))).toThrow('找不到可移除的共享技能');
    expect(fs.existsSync(path.join(plug, 'skills', 'pdf'))).toBe(true);
  });
});

describe('readSkillContent', () => {
  const write = (root: string, name: string, text: string): string => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), text);
    return dir;
  };

  it('去掉 frontmatter，取 description（单行带引号 / 多行块）；项目独有可读，跨范围同名拒绝', () => {
    const cfg = path.join(tmp, 'cfg');
    const proj = path.join(tmp, 'proj');
    write(userRoot, 'one', '---\nname: one\ndescription: "单行描述"\n---\n\n# 标题\n正文 $ARGUMENTS\n');
    write(userRoot, 'multi', '---\nname: multi\ndescription: >\n  第一行\n  第二行\nallowed-tools: Read\n---\n正文');
    write(userRoot, 'plain', '没有 frontmatter');
    write(userRoot, 'dup', '---\ndescription: user\n---\nU');
    const pdir = write(path.join(proj, '.agents', 'skills'), 'local', '---\ndescription: project\n---\nP');
    expect(readSkillContent('one', cfg, null)).toMatchObject({ name: 'one', description: '单行描述', body: '# 标题\n正文 $ARGUMENTS\n', dir: path.join(userRoot, 'one') });
    expect(readSkillContent('multi', cfg, null)).toMatchObject({ description: '第一行 第二行', body: '正文' });
    const plain = readSkillContent('plain', cfg, null)!;
    expect(plain.body).toBe('没有 frontmatter');
    expect(plain.description).toBeUndefined();
    write(path.join(proj, '.agents', 'skills'), 'dup', 'P');
    expect(readSkillContent('dup', cfg, null)).toMatchObject({ description: 'user', body: 'U' });
    expect(readSkillContent('dup', cfg, proj)).toBeNull();
    expect(readSkillContent('local', cfg, proj)).toMatchObject({ description: 'project', body: 'P', dir: pdir });
  });

  it('插件 skill 按 plugin:name 也不可读；不在扫描结果里的名字（含穿越写法）一律 null', () => {
    const cfg = path.join(tmp, 'cfg');
    const plug = path.join(tmp, 'plug');
    write(path.join(plug, 'skills'), 'pdf', '---\ndescription: pdf\n---\nPDF');
    fs.mkdirSync(path.join(cfg, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(cfg, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'anthropic-skills@official': [{ installPath: plug }] } }));
    expect(readSkillContent('anthropic-skills:pdf', cfg, null)).toBeNull();
    expect(readSkillContent('pdf', cfg, null)).toBeNull();
    expect(readSkillContent('../../etc/passwd', cfg, null)).toBeNull();
    expect(readSkillContent('nope', cfg, null)).toBeNull();
  });
});

describe('listSyncedSkills', () => {
  const ORG = '11111111-2222-4333-8444-555555555555';
  const ACC = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const OTHER_ORG = '99999999-2222-4333-8444-555555555555';
  const OTHER_ACC = 'ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee';

  it('只精确匹配当前账号的桶，返回 anthropic-skills:<名字> -> 目录；不影响 listDiskSkills', () => {
    const cfg = path.join(tmp, 'cfg');
    const cjson = path.join(tmp, '.claude.json');
    fs.writeFileSync(cjson, JSON.stringify({ oauthAccount: { organizationUuid: ORG, accountUuid: ACC } }));
    const pdfDir = mkSkill(path.join(cfg, 'skills', 'synced', `${ORG}_${ACC}`), 'pdf');
    mkSkill(path.join(cfg, 'skills', 'synced', `${OTHER_ORG}_${OTHER_ACC}`), 'docx');

    const map = listSyncedSkills(cfg, cjson);
    expect([...map.entries()]).toEqual([['anthropic-skills:pdf', pdfDir]]);
    expect(map.has('anthropic-skills:docx')).toBe(false);
    expect(readSkillContent('anthropic-skills:pdf', cfg, null)).toBeNull();
    expect(readSkillContent('pdf', cfg, null)).toBeNull();
    expect(() => removeDiskSkill('anthropic-skills:pdf', cfg, null)).toThrow('找不到');
    expect(fs.existsSync(path.join(pdfDir, 'SKILL.md'))).toBe(true);
    // 不并入 listDiskSkills
    expect(listDiskSkills(cfg, null)).toEqual([]);
  });

  it('uuid 非法 / 缺少 oauthAccount / .claude.json 不存在 / 桶目录不存在时均返回空', () => {
    const cfg = path.join(tmp, 'cfg');
    mkSkill(path.join(cfg, 'skills', 'synced', `${ORG}_${ACC}`), 'pdf');

    // 不存在的 .claude.json
    expect(listSyncedSkills(cfg, path.join(tmp, 'missing.json')).size).toBe(0);

    // 缺少 oauthAccount
    const noOauth = path.join(tmp, 'no-oauth.json');
    fs.writeFileSync(noOauth, JSON.stringify({ theme: 'dark' }));
    expect(listSyncedSkills(cfg, noOauth).size).toBe(0);

    // uuid 非法（含路径穿越）
    const badUuid = path.join(tmp, 'bad-uuid.json');
    fs.writeFileSync(badUuid, JSON.stringify({ oauthAccount: { organizationUuid: '../escape', accountUuid: ACC } }));
    expect(listSyncedSkills(cfg, badUuid).size).toBe(0);

    const notUuid = path.join(tmp, 'not-uuid.json');
    fs.writeFileSync(notUuid, JSON.stringify({ oauthAccount: { organizationUuid: ORG, accountUuid: 'not-a-uuid' } }));
    expect(listSyncedSkills(cfg, notUuid).size).toBe(0);

    // 合法 uuid 但桶目录不存在
    const emptyBucket = path.join(tmp, 'empty-bucket.json');
    fs.writeFileSync(emptyBucket, JSON.stringify({ oauthAccount: { organizationUuid: OTHER_ORG, accountUuid: OTHER_ACC } }));
    expect(listSyncedSkills(cfg, emptyBucket).size).toBe(0);
  });
});
