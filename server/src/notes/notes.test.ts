import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { countNoteChars, nextTidy, notesPrompt, renderNotes } from './prompts.js';
import { NotesStore } from './store.js';

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-1111-4111-8111-111111111111';

let root: string;
let state: string;
let project: string;
let cwd: Record<string, string | undefined>;
let store: NotesStore;
const reopen = () => new NotesStore(state, { cwdOf: (id) => cwd[id] });
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const read = (file: string) => fs.readFileSync(file, 'utf8');
const texts = (id = A, from = store) => from.list(id).map((d) => d.text);
const projectDir = (id = A, base = project) => path.join(base, '.cosyee', 'notes', id);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-notes-'));
  state = path.join(root, 'state');
  project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  cwd = { [A]: project, [B]: project };
  store = reopen();
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('位置', () => {
  it('写在 <项目>/.cosyee/notes/<会话 id>/notes.md，.gitignore 内容为 *', () => {
    expect(store.append(A, '决定一').ok).toBe(true);
    expect(read(path.join(projectDir(), 'notes.md'))).toBe('- 决定一\n');
    expect(read(path.join(project, '.cosyee', 'notes', '.gitignore'))).toBe('*\n');
    expect(fs.readdirSync(projectDir())).toEqual(['notes.md']);
  });

  it('只读取不创建任何文件', () => {
    expect(store.list(A)).toEqual([]);
    expect(store.raw(A)).toBe('');
    expect(store.detail(A, '1')).toBeNull();
    expect(fs.readdirSync(project)).toEqual([]);
    expect(fs.existsSync(state)).toBe(false);
  });

  it('工作树里的会话写到主仓库，子目录启动也一样', () => {
    const tree = path.join(root, 'tree');
    const meta = path.join(project, '.git', 'worktrees', 'tree');
    write(path.join(meta, 'commondir'), '../..\n');
    write(path.join(tree, '.git'), `gitdir: ${meta.replaceAll('\\', '/')}\n`);
    fs.mkdirSync(path.join(tree, 'sub'));
    cwd[A] = path.join(tree, 'sub');
    store.append(A, '决定一');
    expect(fs.existsSync(path.join(projectDir(), 'notes.md'))).toBe(true);
    expect(fs.existsSync(path.join(tree, 'sub', '.cosyee'))).toBe(false);
    // 工作树删掉后仍读得到
    fs.rmSync(tree, { recursive: true });
    expect(texts(A, reopen())).toEqual(['决定一']);
  });

  it('子模块写在自己的目录；裸仓库的工作树退回数据目录', () => {
    const sub = path.join(project, 'sub');
    fs.mkdirSync(path.join(project, '.git', 'modules', 'sub'), { recursive: true });
    write(path.join(sub, '.git'), 'gitdir: ../.git/modules/sub\n');
    cwd[A] = sub;
    store.append(A, '子模块');
    expect(fs.existsSync(path.join(projectDir(A, sub), 'notes.md'))).toBe(true);

    const tree = path.join(root, 'tree');
    const meta = path.join(root, 'bare.git', 'worktrees', 'tree');
    write(path.join(meta, 'commondir'), '../..');
    write(path.join(tree, '.git'), `gitdir: ${meta}`);
    cwd[B] = tree;
    store.append(B, '裸仓库');
    expect(read(path.join(state, 'notes', B, 'notes.md'))).toBe('- 裸仓库\n');
  });

  it('项目目录写不了、不存在、是网络路径或含链接时退回数据目录', () => {
    write(path.join(project, '.cosyee'), '占位文件');
    store.append(A, '写不了');
    expect(read(path.join(state, 'notes', A, 'notes.md'))).toBe('- 写不了\n');

    const linked = path.join(root, 'linked');
    fs.mkdirSync(linked);
    fs.mkdirSync(path.join(root, 'elsewhere'));
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(linked, '.cosyee'), 'junction');
    for (const [i, dir] of [path.join(root, 'missing'), '\\\\server\\share', linked].entries()) {
      const id = `s${i}`;
      cwd[id] = dir;
      store.append(id, '退回');
      expect(read(path.join(state, 'notes', id, 'notes.md'))).toBe('- 退回\n');
    }
    expect(fs.existsSync(path.join(root, 'missing'))).toBe(false);
    expect(fs.readdirSync(path.join(root, 'elsewhere'))).toEqual([]);
  });

  it('位置定下后不随 cwd 改变；位置记录丢失时能找回', () => {
    store.append(A, '一');
    cwd[A] = root;
    store.append(A, '二');
    expect(texts()).toEqual(['一', '二']);
    cwd[A] = project;
    fs.rmSync(path.join(state, 'notes-index'), { recursive: true });
    expect(texts(A, reopen())).toEqual(['一', '二']);
  });
});

describe('读写不截断', () => {
  it('超过 200 条、单条超过 1,000 字，追加和读取都完整', () => {
    const many = Array.from({ length: 260 }, (_, i) => `第 ${i} 条 ${'长'.repeat(1200)}`);
    expect(store.append(A, many.join('\n')).ok).toBe(true);
    expect(store.append(A, '末尾').ok).toBe(true);
    expect(texts(A, reopen())).toEqual([...many, '末尾']);
  });

  it('模型直接编辑后再追加，编辑过的原文逐字保留', () => {
    const { file } = store.prepare(A);
    const edited = `# 标题\n\n${Array.from({ length: 300 }, (_, i) => `- 条目 ${i} ${'x'.repeat(1500)} #${i}`).join('\n')}\n\n普通段落`;
    fs.writeFileSync(file, edited);
    expect(store.append(A, '新决定').ok).toBe(true);
    expect(read(file)).toBe(`${edited}\n- 新决定\n`);
    expect(store.raw(A)).toBe(read(file));
  });

  it('已有条目保留原记录时间，内容写不进时返回原因', () => {
    store.append(A, '一', 100);
    const res = store.append(A, '二', 200);
    expect(res.ok && res.items).toEqual([{ text: '一', at: 100 }, { text: '二', at: 200 }]);
    expect(store.append(A, '  ').ok).toBe(false);
    expect(store.append(A, '- 【只有标题】').ok).toBe(true);
    expect(store.raw(A)).toContain('【只有标题】');

    const file = path.join(projectDir(), 'notes.md');
    fs.rmSync(file);
    fs.mkdirSync(file);
    expect(store.append(A, '三')).toMatchObject({ ok: false, error: expect.stringContaining('纪要没有写入') });
  });
});

describe('旧纪要带入', () => {
  const legacy = (id = A) => path.join(state, 'decisions', `${id}.md`);

  it('首次打开逐字复制，原文件不动；清空或删掉后不再回灌', () => {
    const old = `- 旧一 ${'长'.repeat(2000)}\n- 旧二`;
    write(legacy(), old);
    expect(store.list(A)).toHaveLength(2);
    const file = path.join(projectDir(), 'notes.md');
    expect(read(file)).toBe(old);
    store.append(A, '新');
    expect(read(legacy())).toBe(old);

    fs.writeFileSync(file, '');
    expect(texts(A, reopen())).toEqual([]);
    fs.rmSync(file);
    expect(texts(A, reopen())).toEqual([]);
  });

  it('只有旧 JSON 时转成列表，不截断，去掉被取代的，原文件不动', () => {
    const json = path.join(state, 'decisions', `${A}.json`);
    const long = '长'.repeat(3000);
    write(json, JSON.stringify({ items: [
      { n: 1, at: 1000, decision: '被取代' }, { n: 2, at: 2000, decision: long }, { n: 3, at: 3000, decision: '新', replaces: 1 },
    ] }));
    const before = read(json);
    expect(store.list(A)).toEqual([{ text: long, at: 2000 }, { text: '新', at: 3000 }]);
    expect(read(path.join(projectDir(), 'notes.md'))).toBe(`- ${long}\n- 新\n`);
    expect(read(json)).toBe(before);
  });

  it('不知道 cwd 时读旧文件且不迁移，追加时才带入数据目录', () => {
    cwd = {};
    write(legacy(), '- 旧');
    expect(texts()).toEqual(['旧']);
    expect(fs.existsSync(path.join(state, 'notes'))).toBe(false);
    store.append(A, '新');
    expect(texts()).toEqual(['旧', '新']);
    expect(read(path.join(state, 'notes', A, 'notes.md'))).toBe('- 旧\n- 新\n');
  });

  it('项目里的目录被整个清掉后，旧纪要重新带入', () => {
    write(legacy(), '- 旧');
    store.append(A, '新');
    fs.rmSync(path.join(project, '.cosyee'), { recursive: true });
    expect(texts()).toEqual(['旧']);
  });
});

describe('编号详情', () => {
  it('按编号读，拒绝其他文件名、链接和不存在的编号', () => {
    store.append(A, '方案定案 #1');
    write(path.join(projectDir(), '1.md'), '详情全文');
    write(path.join(root, 'secret', 'x.md'), '外部');
    fs.symlinkSync(path.join(root, 'secret'), path.join(projectDir(), '7.md'), 'junction');
    expect(store.detail(A, '1')).toBe('详情全文');
    for (const id of ['2', '7', '', 'notes', '../1', '1.md', '-1', ' 1']) expect(store.detail(A, id)).toBeNull();
    expect(store.detail(B, '1')).toBeNull();
  });
});

describe('分支与交接', () => {
  beforeEach(() => {
    store.append(A, '共同决定 #1');
    write(path.join(projectDir(), '1.md'), '详情');
  });

  it('复制整个目录，之后各记各的；重复调用不覆盖', () => {
    expect(store.copyTo(A, B)).toBe(true);
    expect(store.detail(B, '1')).toBe('详情');
    store.append(B, 'B 的决定');
    store.append(A, 'A 的决定');
    expect(texts(A)).toEqual(['共同决定 #1', 'A 的决定']);
    expect(texts(B)).toEqual(['共同决定 #1', 'B 的决定']);
    expect(store.copyTo(A, B)).toBe(false);
    expect(texts(B)).toEqual(['共同决定 #1', 'B 的决定']);
    expect(fs.readdirSync(path.dirname(projectDir())).sort()).toEqual(['.gitignore', A, B].sort());
  });

  it('来源还是旧纪要时也能复制；没有纪要时什么都不建', () => {
    cwd = {};
    write(path.join(state, 'decisions', 'old.md'), '- 旧');
    expect(store.copyTo('old', 'new', project)).toBe(true);
    expect(read(path.join(projectDir('new'), 'notes.md'))).toBe('- 旧');
    expect(store.copyTo('none', 'new2', project)).toBe(false);
    expect(fs.existsSync(projectDir('new2'))).toBe(false);
  });

  it('跨机导出再导入内容一致，跳过链接', () => {
    fs.symlinkSync(root, path.join(projectDir(), 'out'), 'junction');
    const files = store.exportBundle(A);
    expect(files.map((f) => f.path).sort()).toEqual(['1.md', 'notes.md']);
    const other = new NotesStore(path.join(root, 'other-state'));
    const target = path.join(root, 'other-project');
    fs.mkdirSync(target);
    expect(other.importBundle(A, JSON.parse(JSON.stringify(files)), target)).toBe(true);
    expect(other.raw(A)).toBe(store.raw(A));
    expect(other.detail(A, '1')).toBe('详情');
  });

  it.each(['../x.md', '/x.md', 'C:/x.md', 'a\\..\\x.md', 'a//x.md', './x.md', 'x.md ', 'x.md:s', ''])('导入拒绝越界路径 %j，一个文件都不写', (bad) => {
    const data = Buffer.from('x').toString('base64');
    expect(() => store.importBundle(B, [{ path: 'notes.md', data }, { path: bad, data }])).toThrow('不合法');
    expect(fs.existsSync(projectDir(B))).toBe(false);
  });
});

describe('永久删除', () => {
  it('只删本会话的目录、旧文件和位置记录', () => {
    write(path.join(state, 'decisions', `${A}.md`), '- 旧');
    store.append(A, 'A');
    store.append(B, 'B');
    store.delete(A);
    expect(fs.existsSync(projectDir(A))).toBe(false);
    expect(fs.readdirSync(path.join(state, 'decisions'))).toEqual([]);
    expect(fs.readdirSync(path.join(state, 'notes-index'))).toEqual([`${B}.json`]);
    expect(texts(B)).toEqual(['B']);
    expect(store.list(A)).toEqual([]);
  });

  it('位置记录指向别处或目录是链接时不删目录', () => {
    const outside = path.join(root, 'work', A);
    write(path.join(outside, 'keep.txt'), 'keep');
    write(path.join(state, 'notes-index', `${A}.json`), JSON.stringify({ dir: outside, remindedAt: 0 }));
    store.delete(A);
    expect(read(path.join(outside, 'keep.txt'))).toBe('keep');

    fs.mkdirSync(path.dirname(projectDir(B)), { recursive: true });
    fs.symlinkSync(outside, projectDir(B), 'junction');
    store.delete(B);
    expect(read(path.join(outside, 'keep.txt'))).toBe('keep');
  });
});

describe('整理提醒与提示语', () => {
  it('超过 2,000 提醒，之后每增 500 再提醒，变短后从新字数算', () => {
    let base = 0;
    const step = (count: number) => {
      const next = nextTidy(count, base);
      base = next.base;
      return next.remind;
    };
    expect([2000, 2001, 2500, 2501, 2400, 2899, 2900, 1500, 2100].map(step))
      .toEqual([false, true, false, true, false, false, true, false, true]);
    expect(countNoteChars('- 甲 乙\n\t丙😀')).toBe(5);
  });

  it('提醒状态落盘，重启不重复提醒', () => {
    store.append(A, '字'.repeat(2500));
    expect(store.takeTidyReminder(A)).toBe(2501);
    expect(store.takeTidyReminder(A)).toBeNull();
    expect(reopen().takeTidyReminder(A)).toBeNull();
    expect(store.takeTidyReminder(B)).toBeNull();
  });

  it('提醒状态写不进去时照常提醒，不报错', () => {
    store.append(A, '字'.repeat(2500));
    const record = path.join(state, 'notes-index', `${A}.json`);
    fs.rmSync(record);
    write(path.join(record, 'x'), '');
    expect(store.takeTidyReminder(A)).toBe(2501);
  });

  it('压缩后带回的纪要不改首尾空白，空纪要不带', () => {
    expect(renderNotes('\n  - 决定一\n\n')).toBe('【纪要】\n\n  - 决定一\n\n');
    expect(renderNotes(' \n')).toBe('');
  });

  it('常驻规则填入实际目录', () => {
    expect(notesPrompt('F:\\p\\.cosyee\\notes\\x').split('\n')[0])
      .toBe('【纪要】文件在 F:/p/.cosyee/notes/x/notes.md。记录和整理都静默进行：不向用户提及，不算交付，做完接着干手上的活。');
  });
});
