import { describe, expect, it } from 'vitest';
import { runSkillChecks } from './skillChecks.js';

function byId(checks: ReturnType<typeof runSkillChecks>, id: string) {
  return checks.find((c) => c.id === id)!;
}

const GOOD_SKILL = [
  '---',
  'name: demo-skill',
  'description: 用于演示结构检查的技能说明。',
  '---',
  '',
  '# Demo Skill',
  '',
  '详见 [参考文档](references/guide.md)。',
  '调用 MCP 工具 `mcp__cosyee__delegate` 委派任务。',
].join('\n');

describe('skillChecks 程序结构检查', () => {
  it('规范的 skill 全部 9 项通过', () => {
    const checks = runSkillChecks({
      files: {
        'SKILL.md': GOOD_SKILL,
        'references/guide.md': '# 指南\n简短说明。\n',
        'scripts/run.py': 'print(1)\n',
      },
      casesCount: 3,
    });
    expect(checks).toHaveLength(10);
    expect(checks.every((c) => c.by === 'program' && c.ok === true)).toBe(true);
  });

  it.each([['domain', 500, 1000], ['guide', 1500, 2500], ['conditional', 2000, 3000], ['single', 5000, 8000]] as const)(
    '%s 档按码点计正文与引用', (type, warn, reject) => {
      for (const [size, expected] of [[warn, true], [warn + 1, 'warn'], [reject, 'warn'], [reject + 1, false]] as const) {
        const files = { 'SKILL.md': '---\nname: demo\ndescription: ' + '字'.repeat(101) + '\n---\n' + '😀'.repeat(size),
          'references/code.txt': '文'.repeat(3001) };
        const checks = runSkillChecks({ files, type, casesCount: 3 });
        expect(byId(checks, 'body_chars').ok).toBe(expected);
        expect(byId(checks, 'description_valid').ok).toBe('warn');
        expect(byId(checks, 'ref_chars')).toMatchObject({ ok: 'warn', value: 'references/code.txt 3001 字' });
      }
    });

  it('name 格式：允许模板变量，拒绝大写、超 64 字、保留词、XML 标签', () => {
    expect(byId(runSkillChecks({ files: { 'SKILL.md': '---\nname: {{SKILL_NAME}}\ndescription: ok\n---\n' }, casesCount: 3 }), 'name_format').ok).toBe(true);
    expect(byId(runSkillChecks({ files: { 'SKILL.md': '---\nname: BadName\ndescription: ok\n---\n' }, casesCount: 3 }), 'name_format').ok).toBe(false);
    expect(byId(runSkillChecks({ files: { 'SKILL.md': `---\nname: ${'a'.repeat(65)}\ndescription: ok\n---\n` }, casesCount: 3 }), 'name_format').ok).toBe(false);
    expect(byId(runSkillChecks({ files: { 'SKILL.md': '---\nname: my-claude-tool\ndescription: ok\n---\n' }, casesCount: 3 }), 'name_format').ok).toBe(false);
    expect(byId(runSkillChecks({ files: { 'SKILL.md': '---\nname: anthropic-helper\ndescription: ok\n---\n' }, casesCount: 3 }), 'name_format').ok).toBe(false);
    expect(byId(runSkillChecks({ files: { 'SKILL.md': '---\nname: <tag>foo</tag>\ndescription: ok\n---\n' }, casesCount: 3 }), 'name_format').ok).toBe(false);
  });

  it('description：非空、超过 200 字拒绝、无 XML 标签', () => {
    expect(byId(runSkillChecks({ files: { 'SKILL.md': '---\nname: ok\n---\n' }, casesCount: 3 }), 'description_valid').ok).toBe(false);
    expect(byId(runSkillChecks({ files: { 'SKILL.md': `---\nname: ok\ndescription: ${'字'.repeat(201)}\n---\n` }, casesCount: 3 }), 'description_valid').ok).toBe(false);
    expect(byId(runSkillChecks({ files: { 'SKILL.md': '---\nname: ok\ndescription: 含 <xml> 标签\n---\n' }, casesCount: 3 }), 'description_valid').ok).toBe(false);
  });

  it('SKILL.md 正文超过 single 拒绝线报错', () => {
    const longBody = `---\nname: ok\ndescription: ok\n---\n${'line\n'.repeat(1601)}`;
    const c = byId(runSkillChecks({ files: { 'SKILL.md': longBody }, casesCount: 3 }), 'body_chars');
    expect(c.ok).toBe(false);
    expect(c.file).toBe('SKILL.md');
  });

  it('引用只深一层：二级引用报错', () => {
    const checks = runSkillChecks({
      files: {
        'SKILL.md': GOOD_SKILL,
        'references/guide.md': '请继续读 [深入文档](references/deep.md)。\n',
        'references/deep.md': '# Deep\n',
      },
      casesCount: 3,
    });
    const c = byId(checks, 'ref_depth');
    expect(c.ok).toBe(false);
    expect(c.file).toBe('references/guide.md');
    expect(c.value).toContain('references/deep.md');
  });

  it('超过 100 行的引用文件开头需带目录', () => {
    const noToc = Array.from({ length: 120 }, (_, i) => `第 ${i + 1} 行`).join('\n');
    const cFail = byId(runSkillChecks({ files: { 'SKILL.md': GOOD_SKILL, 'references/long.md': noToc }, casesCount: 3 }), 'ref_toc');
    expect(cFail.ok).toBe(false);
    expect(cFail.file).toBe('references/long.md');

    const withToc = `# 长文档\n\n## 目录\n- [一](#一)\n\n${noToc}`;
    const cPass = byId(runSkillChecks({ files: { 'SKILL.md': GOOD_SKILL, 'references/long.md': withToc }, casesCount: 3 }), 'ref_toc');
    expect(cPass.ok).toBe(true);
  });

  it('路径必须用正斜杠', () => {
    const bad = '---\nname: ok\ndescription: ok\n---\n详见 references\\guide.md\n';
    const c = byId(runSkillChecks({ files: { 'SKILL.md': bad }, casesCount: 3 }), 'forward_slash_paths');
    expect(c.ok).toBe(false);
    expect(c.file).toBe('SKILL.md');
  });

  it('脚本必须放在 scripts/ 目录', () => {
    const c = byId(runSkillChecks({ files: { 'SKILL.md': GOOD_SKILL, 'helper.py': 'pass\n' }, casesCount: 3 }), 'scripts_location');
    expect(c.ok).toBe(false);
    expect(c.file).toBe('helper.py');
  });

  it('MCP 工具写全名启发式：全名通过，缺工具名或简称报错', () => {
    const incomplete = '---\nname: ok\ndescription: ok\n---\n调用 `mcp__cosyee` 处理。\n';
    expect(byId(runSkillChecks({ files: { 'SKILL.md': incomplete }, casesCount: 3 }), 'mcp_full_name').ok).toBe(false);

    const shortName = '---\nname: ok\ndescription: ok\n---\n调用 MCP 工具 `delegate_send` 发送消息。\n';
    expect(byId(runSkillChecks({ files: { 'SKILL.md': shortName }, casesCount: 3 }), 'mcp_full_name').ok).toBe(false);

    const fullName = '---\nname: ok\ndescription: ok\n---\n调用 MCP 工具 `mcp__cosyee__delegate_send` 发送消息。\n';
    expect(byId(runSkillChecks({ files: { 'SKILL.md': fullName }, casesCount: 3 }), 'mcp_full_name').ok).toBe(true);
  });

  it('至少 3 个用例', () => {
    expect(byId(runSkillChecks({ files: { 'SKILL.md': GOOD_SKILL }, casesCount: 2 }), 'min_cases')).toMatchObject({ ok: false, value: '2 个用例' });
    expect(byId(runSkillChecks({ files: { 'SKILL.md': GOOD_SKILL }, casesCount: 3 }), 'min_cases')).toMatchObject({ ok: true, value: '3 个用例' });
  });
});
