import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assetDir, fillTemplate, renderSkillDir, setProjectSectionWrapper, writeIfChanged } from './skillAssets.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-assets-'));
  setProjectSectionWrapper(null);
});
afterEach(() => {
  setProjectSectionWrapper(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('skillAssets', () => {
  it('fillTemplate 替换占位符，残留 {{ 时抛错', () => {
    expect(fillTemplate('hello {{NAME}}, path={{PATH}}', { NAME: 'world', PATH: '$1 $&' })).toBe('hello world, path=$1 $&');
    expect(() => fillTemplate('hello {{MISSING}}', { NAME: 'world' })).toThrow(/未替换的占位符/);
    expect(() => fillTemplate('broken {{ open', {})).toThrow(/未替换的占位符/);
    // 非 strict（脚本等）：允许正常的 {{，只拦未替换的大写占位符
    expect(fillTemplate('print(f"{{x}}") {{W}}', { W: 'w' }, false)).toBe('print(f"{{x}}") w');
    expect(() => fillTemplate('{{MISSING}}', {}, false)).toThrow(/未替换的占位符/);
  });

  it('writeIfChanged 内容未变时不重写', () => {
    const file = path.join(dir, 'a.txt');
    writeIfChanged(file, 'hello\n', 0o644);
    fs.utimesSync(file, new Date(1000), new Date(1000));
    writeIfChanged(file, 'hello\n', 0o644);
    expect(fs.statSync(file).mtimeMs).toBe(1000);

    writeIfChanged(file, 'changed\n', 0o644);
    expect(fs.readFileSync(file, 'utf8')).toBe('changed\n');
  });

  it('renderSkillDir 递归渲染、追加 footer、写入清单并清理已删除的旧文件', () => {
    const src = path.join(dir, 'src');
    const target = path.join(dir, 'target');
    fs.mkdirSync(path.join(src, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(src, 'references'), { recursive: true });
    fs.writeFileSync(path.join(src, 'SKILL.md'), '# Skill\nRun {{CMD}}\n');
    fs.writeFileSync(path.join(src, 'scripts', 'run.sh'), '#!/bin/sh\necho {{CMD}}\n');
    fs.writeFileSync(path.join(src, 'references', 'extra.md'), 'extra doc\n');

    // 目标目录里预先放一个清单外的文件，确保不会被误删
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'keep-me.txt'), 'keep');

    renderSkillDir({
      dir: 'custom',
      sourceDir: src,
      target,
      vars: { CMD: 'echo hi' },
      footer: '## 复盘\n检查规则。',
    });

    expect(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8')).toBe('# Skill\nRun echo hi\n\n## 复盘\n检查规则。\n');
    expect(fs.readFileSync(path.join(target, 'scripts', 'run.sh'), 'utf8')).toBe('#!/bin/sh\necho echo hi\n');
    expect(fs.readFileSync(path.join(target, 'references', 'extra.md'), 'utf8')).toBe('extra doc\n');
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(target, 'scripts', 'run.sh')).mode & 0o777).toBe(0o755);
      expect(fs.statSync(path.join(target, 'SKILL.md')).mode & 0o777).toBe(0o644);
    }

    // 删除 references/extra.md 并去掉 footer 重新渲染
    fs.rmSync(path.join(src, 'references', 'extra.md'));
    renderSkillDir({ dir: 'custom', sourceDir: src, target, vars: { CMD: 'echo hi' } });

    expect(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8')).toBe('# Skill\nRun echo hi\n');
    expect(fs.existsSync(path.join(target, 'references', 'extra.md'))).toBe(false);
    expect(fs.existsSync(path.join(target, 'references'))).toBe(false);
    expect(fs.readFileSync(path.join(target, 'keep-me.txt'), 'utf8')).toBe('keep');
  });

  it('assetDir 找不到不存在的目录返回 null', () => {
    expect(assetDir('__nonexistent_skill_dir__')).toBeNull();
  });

  it('renderSkillDir 支持 projectSection（无 allowed-tools、有 footer 顺序、跳过 projects/）', () => {
    const src = path.join(dir, 'src-ps');
    const target = path.join(dir, 'target-ps');
    fs.mkdirSync(path.join(src, 'projects'), { recursive: true });
    fs.mkdirSync(path.join(src, 'references'), { recursive: true });
    fs.writeFileSync(
      path.join(src, 'SKILL.md'),
      '---\nname: browser\ndescription: 浏览器技能。\n---\n\n# 浏览器\n\n正文内容。\n',
    );
    fs.writeFileSync(path.join(src, 'projects', 'ws-1.md'), '仅本项目可见\n');
    fs.writeFileSync(path.join(src, 'references', 'doc.md'), '参考文档\n');

    renderSkillDir({
      dir: 'browser',
      sourceDir: src,
      target,
      projectSection: { wrapper: '/opt/plugin/bin/cosyee-hello', skill: 'browser' },
      footer: '## 复盘\n发现问题时上报。',
    });

    const md = fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8');
    expect(md).toMatch(/^---\nname: browser\ndescription: 浏览器技能。\nallowed-tools: Bash\(\/opt\/plugin\/bin\/cosyee-hello section \*\)\n---/);
    const bangIdx = md.indexOf('\n!`/opt/plugin/bin/cosyee-hello section browser`\n');
    const footerIdx = md.indexOf('\n## 复盘\n');
    expect(bangIdx).toBeGreaterThan(0);
    expect(footerIdx).toBeGreaterThan(bangIdx);
    expect(fs.existsSync(path.join(target, 'projects'))).toBe(false);
    expect(fs.existsSync(path.join(target, 'references', 'doc.md'))).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(path.join(target, '.rendered.json'), 'utf8')) as { files: string[] };
    expect(manifest.files).toEqual(['SKILL.md', 'references/doc.md']);
  });

  it('renderSkillDir 合并已有 allowed-tools（逗号分隔 / 方括号 / YAML 列表）并对含空格包装路径加引号', () => {
    const wrapper = 'node "C:/Program Files/App/bin/cosyee-hello.mjs"';
    const cases: Array<{ name: string; fm: string; expectedFm: string }> = [
      {
        name: 'comma',
        fm: '---\nname: s1\ndescription: d1\nallowed-tools: Bash(a *)\n---',
        expectedFm: `---\nname: s1\ndescription: d1\nallowed-tools: Bash(a *), Bash(${wrapper} section *)\n---`,
      },
      {
        name: 'bracket',
        fm: '---\nname: s2\ndescription: d2\nallowed-tools: [Bash(a *), Read]\n---',
        expectedFm: `---\nname: s2\ndescription: d2\nallowed-tools: [Bash(a *), Read, Bash(${wrapper} section *)]\n---`,
      },
      {
        name: 'block-list',
        fm: '---\nname: s3\ndescription: d3\nallowed-tools:\n  - Bash(a *)\n---',
        expectedFm: `---\nname: s3\ndescription: d3\nallowed-tools:\n  - Bash(a *)\n  - Bash(${wrapper} section *)\n---`,
      },
      {
        name: 'dedup',
        fm: `---\nname: s4\ndescription: d4\nallowed-tools: Bash(${wrapper} section *)\n---`,
        expectedFm: `---\nname: s4\ndescription: d4\nallowed-tools: Bash(${wrapper} section *)\n---`,
      },
    ];

    for (const c of cases) {
      const src = path.join(dir, `src-${c.name}`);
      const target = path.join(dir, `target-${c.name}`);
      fs.mkdirSync(src, { recursive: true });
      fs.writeFileSync(path.join(src, 'SKILL.md'), `${c.fm}\n\n# Body\n`);

      renderSkillDir({
        dir: c.name,
        sourceDir: src,
        target,
        projectSection: { wrapper, skill: '2fa' },
      });

      const md = fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8');
      expect(md.startsWith(c.expectedFm), c.name).toBe(true);
      expect(md).toContain(`\n!\`${wrapper} section 2fa\`\n`);
    }
  });

  it('setProjectSectionWrapper 默认套用内置 skill 并排除 evolve 与 hello', () => {
    const mkSkill = (name: string) => {
      const src = path.join(dir, `src-${name}`);
      const target = path.join(dir, `target-${name}`);
      fs.mkdirSync(src, { recursive: true });
      fs.writeFileSync(path.join(src, 'SKILL.md'), `---\nname: ${name}\ndescription: desc\n---\n\n# ${name}\n`);
      return { src, target };
    };

    const twofa = mkSkill('2fa');
    const hello = mkSkill('hello');
    const evolve = mkSkill('evolve');

    setProjectSectionWrapper('/p/bin/cosyee-hello', (d) => (d === 'twofa' ? '2fa' : d === 'hello' ? 'hello' : null));

    renderSkillDir({ dir: 'twofa', sourceDir: twofa.src, target: twofa.target });
    renderSkillDir({ dir: 'hello', sourceDir: hello.src, target: hello.target });
    renderSkillDir({ dir: 'evolve', sourceDir: evolve.src, target: evolve.target });

    const twofaMd = fs.readFileSync(path.join(twofa.target, 'SKILL.md'), 'utf8');
    expect(twofaMd).toContain('allowed-tools: Bash(/p/bin/cosyee-hello section *)');
    expect(twofaMd).toContain('\n!`/p/bin/cosyee-hello section 2fa`\n');

    const helloMd = fs.readFileSync(path.join(hello.target, 'SKILL.md'), 'utf8');
    expect(helloMd).not.toContain('section hello');

    const evolveMd = fs.readFileSync(path.join(evolve.target, 'SKILL.md'), 'utf8');
    expect(evolveMd).not.toContain('section evolve');
  });
});
