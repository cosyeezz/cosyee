import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assetDir, fillTemplate, renderSkillDir, writeIfChanged } from './skillAssets.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-assets-'));
});
afterEach(() => {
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
});
