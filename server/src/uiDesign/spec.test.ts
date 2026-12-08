import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const uiScript = path.join(here, 'assets', 'scripts', 'ui.mjs');

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function mkTmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-spec-test-'));
  dirs.push(d);
  return d;
}

function spec(cwd: string, ...args: string[]): { code: number; out: any; raw: string } {
  const r = spawnSync(process.execPath, [uiScript, 'spec', ...args], { cwd, encoding: 'utf8', timeout: 60_000 });
  const raw = r.stdout || '';
  // stdout 必须是单行纯 JSON
  const lines = raw.trim().split('\n');
  expect(lines.length, `stdout 应为单行 JSON：${raw}\n${r.stderr}`).toBe(1);
  return { code: r.status ?? -1, out: JSON.parse(lines[0]), raw };
}

function write(root: string, rel: string, text: string) {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
}

function initProject(): string {
  const root = mkTmp();
  const r = spec(root, 'init', '--preset', 'starter');
  expect(r.code).toBe(0);
  return root;
}

describe('spec 子命令', () => {
  it('init → validate → gen → lint 在空项目走通', () => {
    const root = initProject();
    for (const f of ['design/ui-spec.json', 'design/designs/default.json', 'design/active.json', 'design/ui-spec.md', 'design/gallery.html', 'src/styles/tokens.css']) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(true);
    }
    const tokens = fs.readFileSync(path.join(root, 'src/styles/tokens.css'), 'utf8');
    expect(tokens).toContain('/* @spec-gen:start */');
    expect(tokens).toMatch(/--surface-0: #[0-9a-f]{6};/);
    expect(tokens).toContain('--fs-sm: 13px;');
    expect(tokens).toContain('--ui-btn-md-height: var(--ctl-md);');
    expect(tokens).toContain(':root[data-theme="light"]');

    expect(spec(root, 'validate').code).toBe(0);
    const lint = spec(root, 'lint');
    expect(lint.code).toBe(0);
    expect(lint.out.total).toBe(0);

    // 子目录里也能向上找到规范；gen 再跑一次不改文件
    fs.mkdirSync(path.join(root, 'src', 'deep'), { recursive: true });
    const gen = spec(path.join(root, 'src', 'deep'), 'gen');
    expect(gen.code).toBe(0);
    expect(gen.out.files.every((f: any) => f.changed === false)).toBe(true);

    const md = fs.readFileSync(path.join(root, 'design/ui-spec.md'), 'utf8');
    expect(md).toContain('`.ui-btn`');
    expect(md).toContain('【模型】');
  });

  it('gen 只替换生成标记之间，保留手写内容；无标记时拒绝覆盖', () => {
    const root = initProject();
    const tokensPath = path.join(root, 'src/styles/tokens.css');
    const generated = fs.readFileSync(tokensPath, 'utf8');
    fs.writeFileSync(tokensPath, `/* 手写头 */\n${generated}body { margin: 0; }\n`);
    const design = JSON.parse(fs.readFileSync(path.join(root, 'design/designs/default.json'), 'utf8'));
    design.scales.fs.sm = '13.5px';
    fs.writeFileSync(path.join(root, 'design/designs/default.json'), JSON.stringify(design));
    expect(spec(root, 'gen').code).toBe(0);
    const after = fs.readFileSync(tokensPath, 'utf8');
    expect(after.startsWith('/* 手写头 */')).toBe(true);
    expect(after).toContain('body { margin: 0; }');
    expect(after).toContain('--fs-sm: 13.5px;');

    fs.writeFileSync(tokensPath, ':root { --x: 1; }\n');
    const r = spawnSync(process.execPath, [uiScript, 'spec', 'gen'], { cwd: root, encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('生成标记');
    expect(spec(root, 'gen', '--force').code).toBe(0);
  });

  it('lint 各条程序规则都能命中，并给出修法', () => {
    const root = initProject();
    write(root, 'src/a/a.css', [
      '.x-btn { color: #fff; }',
      '.p { font-size: 15px; }',
      '.q { border-radius: 7px; }',
      '.y-input { height: 31px; }',
      '.w { width: 320px; }',
      '.ok { font-size: var(--fs-sm); border-radius: 50%; height: 31px; color: var(--text-1); }',
      '',
    ].join('\n'));
    write(root, 'src/a/b.tsx', [
      'export const A = () => (',
      '  <div className="text-[13px]" style={{ color: "#f00", fontSize: 12, width: w }}>',
      '    <svg fill="#000" />',
      '  </div>',
      ');',
      '',
    ].join('\n'));
    write(root, 'src/ui/kit/kit.css', '.ui-btn { color: #fff; font-size: 15px; }\n');
    const { out } = spec(root, 'lint');
    expect(out.byRule).toEqual({
      'no-raw-color': 2,
      'no-custom-component': 1,
      'fs-on-scale': 1,
      'radius-on-scale': 1,
      'ctl-on-scale': 1,
      'no-fixed-width': 1,
      'no-inline-style-literal': 2,
      'no-tw-arbitrary': 1,
    });
    expect(out.byFile['src/ui/kit/kit.css']).toBeUndefined();
    const fsIssue = out.issues.find((i: any) => i.rule === 'fs-on-scale');
    expect(fsIssue).toMatchObject({ file: 'src/a/a.css', line: 2 });
    expect(fsIssue.fix).toContain('var(--fs-');
    const tw = out.issues.find((i: any) => i.rule === 'no-tw-arbitrary');
    expect(tw).toMatchObject({ file: 'src/a/b.tsx', line: 2 });
  });

  it('棘轮：新增违规失败、减少通过、增加时拒绝写基线', () => {
    const root = initProject();
    write(root, 'src/a.css', '.a { color: #111; }\n.b { color: #222; }\n');
    const b1 = spec(root, 'baseline');
    expect(b1.code).toBe(0);
    expect(b1.out.written).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(root, 'design/baseline.json'), 'utf8'))).toEqual({ 'no-raw-color': { 'src/a.css': 2 } });
    expect(spec(root, 'lint', '--baseline').code).toBe(0);

    write(root, 'src/a.css', '.a { color: #111; }\n.b { color: #222; }\n.c { color: #333; }\n');
    const worse = spec(root, 'lint', '--baseline');
    expect(worse.code).toBe(1);
    expect(worse.out.baseline.increased).toEqual([{ rule: 'no-raw-color', file: 'src/a.css', base: 2, now: 3 }]);
    const refuse = spec(root, 'baseline');
    expect(refuse.code).toBe(1);
    expect(refuse.out.written).toBe(false);

    write(root, 'src/a.css', '.a { color: #111; }\n');
    const better = spec(root, 'lint', '--baseline');
    expect(better.code).toBe(0);
    expect(better.out.baseline.decreased).toBe(1);
    expect(spec(root, 'baseline').out.written).toBe(true);

    // 新文件里的违规同样算新增
    write(root, 'src/new.css', '.n { background: rgb(1 2 3); }\n');
    expect(spec(root, 'lint', '--baseline').code).toBe(1);
    // --files 只看指定文件
    const scoped = spec(root, 'lint', '--baseline', '--files', path.join(root, 'src/a.css'));
    expect(scoped.code).toBe(0);
    expect(scoped.out.total).toBe(1);
  });

  it('validate 查出缺角色、缺槽位和对比度不达标', () => {
    const root = initProject();
    const file = path.join(root, 'design/designs/default.json');
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete d.palette.light.warn;
    d.palette.dark['text-1'] = d.palette.dark['surface-0'];
    delete d.recipes.button.sm.height;
    fs.writeFileSync(file, JSON.stringify(d));
    const r = spec(root, 'validate');
    expect(r.code).toBe(1);
    const errs: string[] = r.out.designs[0].errors;
    expect(errs.some((e) => e.includes('palette.light 缺角色 warn'))).toBe(true);
    expect(errs.some((e) => e.includes('recipes.button.sm.height'))).toBe(true);
    expect(r.out.designs[0].contrastFails.some((c: any) => c.fg === 'text-1' && c.bg === 'surface-0' && c.mode === 'dark')).toBe(true);
    // 不完整的设计 gen 拒绝生成；lint 把它记为 design-complete / contrast
    expect(spec(root, 'gen').code).toBe(1);
    const lint = spec(root, 'lint');
    expect(lint.out.byRule['design-complete']).toBeGreaterThan(0);
    expect(lint.out.byRule.contrast).toBeGreaterThan(0);
  });

  it('extract 对样例 CSS 聚类出阶梯与自造组件', () => {
    const root = mkTmp();
    write(root, 'src/vars.css', ':root { --fs-a: 12px; --c-text: #eeeeee; }\n');
    write(root, 'src/a.css', [
      '.a { font-size: 12px; } .b { font-size: 12px; } .c { font-size: var(--fs-a); }',
      '.d { font-size: 12.5px; } .e { font-size: 16px; } .f { font-size: 16px; }',
      '.g { border-radius: 6px; } .h { border-radius: 6px; } .i { border-radius: 10px; } .j { border-radius: 10px; } .k { border-radius: 999px; }',
      '.my-btn { height: 28px; border-radius: 6px; } .other-btn { height: 28px; } .x-card { padding: 8px; }',
      '.t { color: #eeeeee; } .u { color: #efefef; } .v { color: #ff0000; }',
    ].join('\n'));
    write(root, 'src/a.tsx', 'export const A = () => <button className="my-btn" /> ;\nconst B = () => <i className="my-btn" />;\n');
    const { code, out } = spec(root, 'extract');
    expect(code).toBe(0);
    expect(out.scales.fs.steps.map((s: any) => s.value)).toEqual(['12px', '16px']);
    expect(out.scales.fs.mapping['12.5px']).toBe(out.scales.fs.steps[0].step);
    expect(out.scales.radius.steps.map((s: any) => s.value)).toEqual(['6px', '10px']);
    expect(out.scales.radius.pill).toBe(1);
    expect(out.scales.ctl.steps.map((s: any) => s.value)).toEqual(['28px']);
    expect(out.components.btn.candidate).toBe('my-btn');
    expect(out.components.card.count).toBe(1);
    const near = out.colors.clusters.find((c: any) => c.hex === '#eeeeee');
    expect(near.members).toContain('#efefef');
    expect(fs.existsSync(path.join(root, 'design'))).toBe(false);

    const w = spec(root, 'extract', '--write');
    expect(w.out.written).toContain('design/ui-spec.json');
    expect(JSON.parse(fs.readFileSync(path.join(root, 'design/ui-spec.json'), 'utf8')).scales.fs.steps).toHaveLength(2);
  });

  it('无参数打印帮助，未知子命令报错', () => {
    const help = spawnSync(process.execPath, [uiScript, 'spec'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('spec <子命令>');
    expect(help.stdout).toContain('codegen');
    const bad = spawnSync(process.execPath, [uiScript, 'spec', 'nope'], { encoding: 'utf8' });
    expect(bad.status).toBe(1);
  });

  it('codegen：嵌套 slot、split aside、label 转义、--out 相对路径与生成代码 lint 为 0', () => {
    const root = initProject();
    const board = {
      id: 'settings-page',
      name: '设置页',
      data: {
        root: { props: {} },
        content: [
          {
            type: 'Split',
            props: {
              id: 'sp-1',
              side: 'start',
              sideWidth: 240,
              collapse: 'compact',
              aside: [
                {
                  type: 'Stack',
                  props: {
                    id: 'st-aside',
                    gap: '2',
                    items: [
                      { type: 'Text', props: { id: 't-nav', label: '导航 <A> {1}', variant: 'heading' } },
                    ],
                  },
                },
              ],
              items: [
                {
                  type: 'Stack',
                  props: {
                    id: 'st-main',
                    gap: '4',
                    items: [
                      {
                        type: 'Row',
                        props: {
                          id: 'r-head',
                          gap: '2',
                          justify: 'between',
                          overflow: 'more',
                          wrap: false,
                          items: [
                            { type: 'Text', props: { id: 't-title', label: '偏好设置', variant: 'title', truncate: true } },
                            { type: 'Button', props: { id: 'b-save', label: '保存', variant: 'primary', disabled: false, loading: true } },
                          ],
                        },
                      },
                      {
                        type: 'Card',
                        props: {
                          id: 'c-1',
                          variant: 'raised',
                          items: [
                            { type: 'TextField', props: { id: 'tf-1', placeholder: '输入名称', value: '' } },
                          ],
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        ],
      },
    };
    const boardFile = path.join(root, 'design', 'boards', 'settings-page.json');
    write(root, 'design/boards/settings-page.json', JSON.stringify(board, null, 2));

    const outFile = path.join(root, 'src', 'pages', 'SettingsView.tsx');
    const r = spec(root, 'codegen', boardFile, '--out', outFile, '--name', 'SettingsView');
    expect(r.code).toBe(0);
    expect(r.out.errors).toEqual([]);
    expect(r.out.lint.total).toBe(0);
    expect(r.out.lint.issues).toEqual([]);
    expect(r.out.components).toEqual(['Button', 'Card', 'Row', 'Split', 'Stack', 'Text', 'TextField']);
    expect(r.out.code).toContain("import { Button, Card, Row, Split, Stack, Text, TextField } from '../ui/kit';");
    expect(r.out.code).toContain('export default function SettingsView()');
    expect(r.out.code).toContain('sideWidth={240}');
    expect(r.out.code).toContain('aside={');
    expect(r.out.code).toContain('导航 &lt;A&gt; {\'{\'}1{\'}\'}');
    expect(r.out.code).toContain('truncate');
    expect(r.out.code).toContain('loading');
    expect(r.out.code).not.toContain('disabled');
    expect(r.out.code).not.toContain('wrap');
    expect(r.out.code).not.toContain('value=');
    expect(fs.readFileSync(outFile, 'utf8')).toBe(r.out.code);

    // 裸 DesignBoardData 输入 + 不传 --out 从项目根算相对路径
    const bareFile = path.join(root, 'bare.json');
    write(root, 'bare.json', JSON.stringify(board.data));
    const rBare = spec(root, 'codegen', bareFile);
    expect(rBare.code).toBe(0);
    expect(rBare.out.code).toContain("from './src/ui/kit';");
    expect(rBare.out.code).toContain('export default function Bare()');
  });

  it('codegen 校验：根层非布局、未知 prop、未知组件、非容器带 slot、id 重复与 --check 模式', () => {
    const root = initProject();
    const badBoard = {
      root: { props: {} },
      content: [
        { type: 'Button', props: { id: 'dup', label: '顶层按钮', badProp: 'x', variant: 'nope', items: [{ type: 'Text', props: { id: 't1', label: 'a' } }] } },
        {
          type: 'Stack',
          props: {
            id: 'dup',
            gap: '99',
            items: [
              { type: 'GhostWidget', props: { id: 'g1' } },
              { type: 'Text', props: { id: 't2', truncate: 'yes' } },
            ],
          },
        },
      ],
    };
    const badFile = path.join(root, 'bad.json');
    write(root, 'bad.json', JSON.stringify(badBoard));

    const chk = spec(root, 'codegen', badFile, '--check');
    expect(chk.code).toBe(1);
    expect(chk.out.code).toBe('');
    const msgs: string[] = chk.out.errors.map((e: any) => `${e.path}:${e.message}`);
    expect(msgs.some((m) => m.startsWith('content[0]:') && m.includes('根层只允许布局组件'))).toBe(true);
    expect(msgs.some((m) => m.startsWith('content[0]:') && m.includes('未知属性: badProp'))).toBe(true);
    expect(msgs.some((m) => m.startsWith('content[0]:') && m.includes('variant'))).toBe(true);
    expect(msgs.some((m) => m.startsWith('content[0]:') && m.includes('非容器组件 Button 不允许包含插槽 items'))).toBe(true);
    expect(msgs.some((m) => m.startsWith('content[1]:') && m.includes('id 重复: dup'))).toBe(true);
    expect(msgs.some((m) => m.startsWith('content[1]:') && m.includes('gap'))).toBe(true);
    expect(msgs.some((m) => m.startsWith('content[1].items[0]:') && m.includes('未知组件: GhostWidget'))).toBe(true);
    expect(msgs.some((m) => m.startsWith('content[1].items[1]:') && m.includes('布尔值'))).toBe(true);
  });
});
it('默认初始化 Cosyee 三套设计并采用 starter 的项目路径', () => {
  const root = mkTmp();
  const result = spec(root, 'init');
  expect(result.code).toBe(0);
  expect(result.out.preset).toBe('cosyee');
  const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
  const design = path.join(root, 'design');
  expect(read(path.join(design, 'active.json')).id).toBe('stone');
  expect(fs.readdirSync(path.join(design, 'designs')).sort()).toEqual(['mist.json', 'paper.json', 'stone.json']);
  const config = read(path.join(design, 'ui-spec.json'));
  const starter = read(path.join(here, 'assets/spec/starter/ui-spec.json'));
  for (const key of ['tokensOut', 'scan', 'ignore', 'kitDir']) expect(config[key]).toEqual(starter[key]);
  expect(config).not.toHaveProperty('gallery');
  expect(spec(root, 'validate').code).toBe(0);
  expect(spec(root, 'gen').code).toBe(0);
});

it('拒绝未知预设并支持覆盖 Cosyee 的 tokens 路径', () => {
  const root = mkTmp();
  const invalid = spawnSync(process.execPath, [uiScript, 'spec', 'init', '--preset', 'other'], { cwd: root, encoding: 'utf8' });
  expect(invalid.status).toBe(1);
  expect(invalid.stderr).toMatch(/cosyee.*starter/);
  expect(spec(root, 'init', '--preset', 'cosyee', '--tokens', 'styles/custom.css').code).toBe(0);
  expect(fs.existsSync(path.join(root, 'styles/custom.css'))).toBe(true);
});
