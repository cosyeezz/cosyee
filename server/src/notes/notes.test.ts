import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { countNoteChars, nextTidy, notesLocation, notesPrompt, renderNotes } from './prompts.js';
import { appendBullets, parseDecisionsMarkdown } from './markdown.js';
import { NotesStore } from './store.js';
import { publishedFixture } from './publishedFixture.js';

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
afterEach(() => {
  expect(path.dirname(root)).toBe(os.tmpdir());
  expect(path.basename(root)).toMatch(/^cosyee-notes-/);
  fs.rmSync(root, { recursive: true, force: true });
});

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
  it.each(['#123 已确认无需迁移', '确认保留：', '待确认:', '【单独事实】', '……'])('逐行追加，末条 %s 不消失也不并入下一批', last => {
    const first = '用户选择 SQLite';
    const expected = [first, last.replace(/^#/, '\\#')];
    const res = store.append(A, `- ${first}\r\n- ${last}`, 100);
    const items = expected.map(text => ({ text, at: 100 }));
    expect(res).toEqual({ ok: true, added: items, items });
    expect(read(store.filePath(A))).toContain(last);
    expect(texts(A, reopen())).toEqual(expected);
    expect(store.append(A, '下一批').ok).toBe(true);
    expect(texts(A, reopen())).toEqual([...expected, '下一批']);
  });

  it('不改旧标题、子项和续行语义；新记录按非空行保留', () => {
    const { file } = store.prepare(A);
    const old = '# 旧版\n- 父项\n  - 子项\n续行\n- 【旧标题】\n';
    write(file, old);
    expect(texts()).toEqual(['【旧版】父项；子项 续行']);
    expect(store.append(A, '新增\r- #123 已确认无需迁移\n  - 结论：\n继续').ok).toBe(true);
    expect(read(file).startsWith(old)).toBe(true);
    expect(texts(A, reopen())).toEqual(['【旧版】父项；子项 续行', '新增', '\\#123 已确认无需迁移', '结论：', '继续']);
  });

  it('同步落盘后回读失败，不误报未写入或引导重复追加', () => {
    store.append(A, '已有');
    const sync = fs.fsyncSync;
    const reader = vi.spyOn(fs, 'readFileSync');
    const writer = vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(fd => {
      sync(fd);
      reader.mockImplementationOnce(() => { throw new Error('read failed'); });
    });
    try {
      const res = store.append(A, '只写一次');
      expect(res).toMatchObject({ ok: false, error: expect.stringContaining('已保存') });
      if (!res.ok) expect(res.error).toContain('不要重复追加');
    } finally { writer.mockRestore(); reader.mockRestore(); }
    expect(texts(A, reopen())).toEqual(['已有', '只写一次']);
  });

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
  it('按编号读，拒绝其他文件名、链接和不存在的编号', async () => {
    await publishedFixture(state, A, '方案定案', '详情全文', { cwdOf: (id) => cwd[id] });
    write(path.join(root, 'secret', 'x.md'), '外部');
    fs.symlinkSync(path.join(root, 'secret'), path.join(projectDir(), '7.md'), 'junction');
    expect(store.detail(A, '1')).toBe('详情全文');
    for (const id of ['2', '7', '', 'notes', '../1', '1.md', '-1', ' 1']) expect(store.detail(A, id)).toBeNull();
    expect(store.detail(B, '1')).toBeNull();
  });
});

describe('分支与交接', () => {
  beforeEach(async () => {
    await publishedFixture(state, A, '共同决定', '详情', { cwdOf: (id) => cwd[id] });
    expect(store.replaceAll(A, '- 共同决定 #1').ok).toBe(true);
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
    expect(() => store.copyTo('none', 'new2', project)).toThrow('纪要来源位置无法核实');
    expect(fs.existsSync(projectDir('new2'))).toBe(false);
    cwd.none = project;
    expect(store.copyTo('none', 'new2', project)).toBe(false);
    expect(fs.existsSync(projectDir('new2'))).toBe(false);
  });

  it('跨机导出跳过链接；拒绝外部详情和悬空引用，独立正文可往返', () => {
    fs.symlinkSync(root, path.join(projectDir(), 'out'), 'junction');
    const files = store.exportBundle(A);
    expect(files.map((f) => f.path).sort()).toEqual(['1.md', 'notes.md']);
    const other = new NotesStore(path.join(root, 'other-state'));
    const target = path.join(root, 'other-project');
    fs.mkdirSync(target);
    expect(() => other.importBundle(A, JSON.parse(JSON.stringify(files)), target)).toThrow(/受限/);
    expect(() => other.importBundle(A, files.filter(f => f.path === 'notes.md'), target)).toThrow(/受限/);
    expect(fs.readdirSync(target)).toEqual([]);
    expect(other.detail(A, '1')).toBeNull();
    expect(store.detail(A, '1')).toBe('详情');
    expect(store.append(B, '跨机独立正文').ok).toBe(true);
    const standalone = JSON.parse(JSON.stringify(store.exportBundle(B)));
    expect(other.importBundle(B, standalone, target)).toBe(true);
    expect(other.raw(B)).toBe(store.raw(B));
  });

  it.each(['../x.md', '/x.md', 'C:/x.md', 'a\\..\\x.md', 'a//x.md', './x.md', 'x.md ', 'x.md:s', ''])('导入拒绝越界路径 %j，一个文件都不写', (bad) => {
    const data = Buffer.from('x').toString('base64');
    expect(() => store.importBundle(B, [{ path: 'notes.md', data }, { path: bad, data }])).toThrow('不合法');
    expect(fs.existsSync(projectDir(B))).toBe(false);
  });
});

describe('旧正文、普通工单与冷读兼容', () => {
  const request = (n: number) => ({ sessionId: A, turnId: `turn-${n}`, bindingId: 'binding', generation: 1,
    contextRef: `point-${n}`, requestId: `request-${n}`, attemptId: `attempt-${n}` });
  const allow = (r: ReturnType<typeof request>) => r.sessionId === A && r.bindingId === 'binding' && r.generation === 1;

  it.each([
    { old: '- A\n+ <!--cosyee:fact:v1:1--> B', expected: ['A + <!--cosyee:fact:v1:1--> B'] },
    { old: '- A\n+ <!--cosyee:fact:v1:1--> B\n- 已整理至此', expected: ['A + <!--cosyee:fact:v1:1--> B', '已整理至此'] },
    { old: '- A\n+ **追加** B', expected: ['A + **追加** B'] },
    { old: '+ **追加** B', expected: ['+ **追加** B'] },
    { old: '- A\n+ **追加** B\n- 已整理至此', expected: ['A + **追加** B', '已整理至此'] },
    { old: '- 父项\n* 顶格续行\n  * 缩进续行\n- 末项', expected: ['父项 * 顶格续行 * 缩进续行', '末项'] },
    { old: '旧纯文本\r\n* 字面星号\r\n* 第二行\r\n', expected: ['旧纯文本', '* 字面星号', '* 第二行'] },
    { old: '- <!--cosyee:fact--> 原文\n* 星号续行\n- # 旧标题\n续行', expected: ['<!--cosyee:fact--> 原文 * 星号续行'] },
  ])('旧格式星号与续行不改字、不拆条，追加及重开后仍一致：$old', ({ old, expected }) => {
    const { file } = store.prepare(A);
    write(file, old);
    expect(texts(A, reopen())).toEqual(expected);
    expect(read(file)).toBe(old);
    expect(store.append(A, '新增事实\n#123 已确认').ok).toBe(true);
    expect(reopen().append(A, '结论：').ok).toBe(true);
    const saved = read(file);
    expect(saved.slice(0, old.length)).toBe(old);
    expect(texts(A, reopen())).toEqual([...expected, '新增事实', '\\#123 已确认', '结论：']);
    expect(read(file)).toBe(saved);
  });

  it('只有独立段头紧接的一帧生效，列表续行保持字面，空白帧不产生条目', () => {
    const frame = '+ <!--cosyee:fact:v1:1--> B';
    const blank = '+ <!--cosyee:fact:v1:1-->  ';
    const header = '<!--cosyee:append:v2-->';
    const boundary = '──── 已整理至此 ────';
    const raw = `- A\n${frame}\n\n- 末条\n${boundary}`;
    expect(parseDecisionsMarkdown(`${raw}\n${blank}\n${frame}`)).toEqual([`A ${frame}`, `末条 ${boundary} ${blank.trim()} ${frame}`]);
    for (const line of [frame, blank]) {
      expect(parseDecisionsMarkdown(`- A\n${header}\n${line}`)).toEqual([`A ${header} ${line.trim()}`]);
    }
    expect(parseDecisionsMarkdown(`${header}\n${blank}`)).toEqual([]);
    expect(parseDecisionsMarkdown(blank).every(text => !!text.trim())).toBe(true);
    expect(parseDecisionsMarkdown(`${header}\n${frame}\n- A\n${frame}`)).toEqual(['B', `A ${frame}`]);
    const literals = [header, frame, '结论：'];
    expect(parseDecisionsMarkdown(appendBullets(false, literals))).toEqual(literals);
  });

  it.each(['\n', '\r\n', '\n\n', '\r\n\r\n', '\n\r\n', '\r\n\n'])('无末尾换行时保留并发段头前的换行 %j', eol => {
    const { file } = store.prepare(A);
    write(file, '- A');
    const snap = store.snapshot(request(10), [], allow);
    const header = '<!--cosyee:append:v2-->';
    const frame = '+ <!--cosyee:fact:v1:1--> B';
    const tail = `${eol}${header}\n${frame}`;
    fs.appendFileSync(file, tail);
    const separate = eol.includes('\n', eol.indexOf('\n') + 1);
    const before = texts(A, reopen());
    expect(before).toEqual(separate ? ['A', 'B'] : [`A ${header} ${frame}`]);
    const result = store.commitCandidate(snap, { lines: [{ text: 'A' }], details: [], gaps: [] }, allow);
    if (!separate) {
      expect(result.status).toBe('conflict');
      expect(read(file)).toBe(`- A${tail}`);
      expect(texts(A, reopen())).toEqual(before);
      return;
    }
    expect(result.status).toBe('committed');
    expect(read(file)).toBe(`- A\n- 已整理至此${tail}`);
    expect(texts(A, reopen())).toEqual(['A', '已整理至此', 'B']);
    const second = store.snapshot(request(12), [], allow);
    expect(store.commitCandidate(second, { lines: [{ text: 'A' }, { text: 'B' }], details: [], gaps: [] }, allow).status).toBe('committed');
  });

  it.each(['续行', '  - 子项', '- C\n  - 子项'])('并发追加只允许新增独立条目：%j', tail => {
    const { file } = store.prepare(A);
    write(file, '- A\n');
    const snap = store.snapshot(request(13), [], allow);
    fs.appendFileSync(file, tail);
    const result = store.commitCandidate(snap, { lines: [{ text: '核心' }], details: [], gaps: [] }, allow);
    if (tail.startsWith('- C')) {
      expect(result.status).toBe('committed');
      expect(texts(A, reopen())).toEqual(['核心', '已整理至此', 'C；子项']);
    } else {
      expect(result.status).toBe('conflict');
      expect(read(file)).toBe(`- A\n${tail}`);
    }
  });

  it('快照末行被同行续写时拒绝整理，不把续写拼到分界行', () => {
    const { file } = store.prepare(A);
    write(file, '- A');
    const snap = store.snapshot(request(11), [], allow);
    fs.appendFileSync(file, '同行续写');
    expect(store.commitCandidate(snap, { lines: [{ text: 'A' }], details: [], gaps: [] }, allow).status).toBe('conflict');
    expect(read(file)).toBe('- A同行续写');
  });

  it('整理保留快照末尾为并发段头提供的空行', () => {
    const { file } = store.prepare(A);
    write(file, '- A\n\n');
    const snap = store.snapshot(request(9), [], allow);
    const tail = '<!--cosyee:append:v2-->\n+ <!--cosyee:fact:v1:1--> B';
    fs.appendFileSync(file, tail);
    expect(texts(A, reopen())).toEqual(['A', 'B']);
    expect(store.commitCandidate(snap, { lines: [{ text: 'A' }], details: [], gaps: [] }, allow).status).toBe('committed');
    expect(read(file)).toBe(`- A\n- 已整理至此\n\n${tail}`);
    expect(texts(A, reopen())).toEqual(['A', '已整理至此', 'B']);
  });

  it('并发原始尾部越过新分界，裸帧仍是原行的字面续行', () => {
    expect(store.append(A, 'A').ok).toBe(true);
    const snap = store.snapshot(request(8), [], allow);
    const tail = '- C\n+ <!--cosyee:fact:v1:1--> B';
    fs.appendFileSync(store.prepare(A).file, tail);
    const before = texts(A, reopen());
    expect(before).toEqual(['A', 'C + <!--cosyee:fact:v1:1--> B']);
    expect(store.commitCandidate(snap, { lines: [{ text: 'A' }], details: [], gaps: [] }, allow).status).toBe('committed');
    expect(store.raw(A)).toBe(`- A\n- 已整理至此\n${tail}`);
    expect(texts(A, reopen())).toEqual(['A', '已整理至此', before[1]]);
  });

  it('标题形事实、同形前缀及任意位置工单可随并发尾部进入第二轮', () => {
    expect(store.append(A, '范围').ok).toBe(true);
    const first = store.snapshot(request(6), [], allow);
    const facts = ['#1 已关', '关 #1。', '关 #1 后 #2', '结论：', '+ **追加** B', '+ <!--cosyee:fact:v1:1--> B'];
    const expected = ['\\#1 已关', '关 \\#1。', '关 \\#1 后 \\#2', ...facts.slice(3)];
    expect(store.append(A, facts.join('\n')).ok).toBe(true);
    expect(store.commitCandidate(first, { lines: [{ text: '范围' }], details: [], gaps: [] }, allow).status).toBe('committed');
    const next = reopen();
    expect(texts(A, next)).toEqual(['范围', '已整理至此', ...expected]);
    const second = next.snapshot(request(7), [], allow);
    for (const text of [...facts.slice(0, 3), String.raw`偶数反斜杠 \\#1`]) {
      expect(next.commitCandidate(second, { lines: [{ text }], details: [], gaps: [] }, allow).status).toBe('invalid');
    }
    for (const id of ['0', '01', '1000000000', '1']) {
      const lines = [{ text: '不能凭空引入编号', refs: [{ id }] }];
      expect(next.commitCandidate(second, { lines, details: [], gaps: [] }, allow).status).toBe('invalid');
    }
    const lines = ['范围', ...expected].map(text => ({ text }));
    expect(next.commitCandidate(second, { lines, details: [], gaps: [] }, allow)).toMatchObject({ status: 'committed', assigned: [] });
    expect(texts(A, reopen())).toEqual(['范围', ...expected, '已整理至此']);
  });

  it('并发工单进第二轮真实候选，提交后仍是字面量，不生成或请求详情', () => {
    expect(store.append(A, '已确认范围').ok).toBe(true);
    const first = store.snapshot(request(1), [], allow);
    expect(store.append(A, '关闭工单 #123').ok).toBe(true);
    const ticket = String.raw`关闭工单 \#123`;
    const tail = store.raw(A).slice(first.text.length);
    expect(tail).toContain(ticket);
    expect(store.commitCandidate(first, { lines: [{ text: '范围已确认' }], details: [], gaps: [] }, allow))
      .toMatchObject({ status: 'committed', assigned: [] });
    const next = reopen();
    const second = next.snapshot(request(2), [], allow);
    expect(second.text.endsWith(tail)).toBe(true);
    expect(second.details).toEqual([]);
    const candidate = { lines: [{ text: '已复核范围' }, { text: ticket }], details: [], gaps: [] };
    const result = next.commitCandidate(second, candidate, allow);
    expect(result).toMatchObject({ status: 'committed', assigned: [] });
    const cold = reopen();
    expect(cold.reconcile(request(2), allow)).toEqual(result);
    expect(texts(A, cold)).toEqual(['已复核范围', ticket, '已整理至此']);
    expect(cold.snapshot(request(3), [], allow).details).toEqual([]);
    expect(cold.detail(A, '123')).toBeNull();
    expect(fs.existsSync(path.join(projectDir(), '123.md'))).toBe(false);
  });

  it('同号工单不占用未读详情锚点；拒绝挪用、允许保留原行和字面工单', async () => {
    await publishedFixture(state, A, '原结论', '原依据', { cwdOf: id => cwd[id] });
    const writer = reopen();
    const ticket = String.raw`关闭工单 \#1`;
    expect(writer.append(A, '关闭工单 #1').ok).toBe(true);
    const s = writer.snapshot(request(4), [], allow);
    expect(s.details).toEqual([]);
    expect(s.text).toContain('- 原结论 #1\n');
    expect(s.text).toContain(ticket);
    const moved = { lines: [{ text: '原结论' }, { text: '关闭工单', refs: [{ id: '1' }] }], details: [], gaps: [] };
    expect(writer.commitCandidate(s, moved, allow).status).toBe('restricted');
    expect(writer.raw(A)).toBe(s.text);
    const keep = { lines: [{ text: '原结论', refs: [{ id: '1' }] }, { text: ticket }], details: [], gaps: [] };
    expect(writer.commitCandidate(s, keep, allow)).toMatchObject({ status: 'committed', assigned: [] });
    const cold = reopen();
    expect(texts(A, cold)).toEqual(['原结论 #1', ticket, '已整理至此']);
    expect(cold.detail(A, '1')).toBe('原依据');
    expect(cold.snapshot(request(5), ['1'], allow).details).toMatchObject([{ id: '1', text: '原依据' }]);
  });

  it('未知 cwd 仍可按有效位置冷读；位置也丢失时不能把项目原件判为 absent', () => {
    expect(store.append(A, '只存在项目中的决定').ok).toBe(true);
    const file = path.join(projectDir(), 'notes.md');
    const original = read(file);
    cwd[A] = undefined;
    expect(reopen().raw(A)).toBe(original);
    const index = path.join(state, 'notes-index', `${A}.json`);
    fs.renameSync(index, path.join(root, 'saved-position.json'));
    expect(() => reopen().checkForkSource(A)).toThrow();
    expect(() => reopen().copyForFork(A, B, project)).toThrow();
    expect(fs.existsSync(projectDir(B))).toBe(false);
    expect(fs.existsSync(path.join(state, 'notes-index', `${B}.json`))).toBe(false);
    expect(read(file)).toBe(original);
    cwd[A] = project;
    expect(reopen().copyForFork(A, B, project)).toBe('copied');
    expect(reopen().raw(B)).toBe(original);
    expect(read(file)).toBe(original);
  });

  it('已知 cwd 且确无原件才可按 absent 处理', () => {
    expect(() => store.checkForkSource(A)).not.toThrow();
    expect(store.copyForFork(A, B, project)).toBe('absent');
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
    expect(store.takeTidyReminder(A)).toBe(2500);
    store.append(A, '字'.repeat(501));
    expect(store.takeTidyReminder(A)).toBeNull();
    expect(reopen().takeTidyReminder(A)).toBeNull();
    expect(store.takeTidyReminder(B)).toBeNull();
  });

  it('提醒状态写不进去时照常提醒，不报错', () => {
    store.append(A, '字'.repeat(2500));
    const record = path.join(state, 'notes-index', `${A}.json`);
    fs.rmSync(record);
    write(path.join(record, 'x'), '');
    expect(store.takeTidyReminder(A)).toBe(2500);
  });

  it('压缩后带回的纪要不改首尾空白，空纪要不带', () => {
    expect(renderNotes('\n  - 决定一\n\n')).toBe('【纪要】\n\n  - 决定一\n\n');
    expect(renderNotes(' \n')).toBe('');
  });

  it('纪要原文和私有路径只插入一次，不解释模板或替换字符', () => {
    const raw = '\n  {{fact:file}} $& {{tool:record_decision}}\r\n';
    const file = 'D:/{{fact:raw}}/$&/record_decision/notes.md';
    expect(renderNotes(raw)).toBe(`【纪要】\n${raw}`);
    expect(notesLocation(file).endsWith(`核心原件：${file}`)).toBe(true);
  });

  it('主会话公共纪要规则不带私有目录，也不要求改写文件', () => {
    const prompt = notesPrompt('F:\\p\\.cosyee\\notes\\x');
    expect(prompt).toBe(notesPrompt('D:/other/notes/y'));
    expect(prompt).toContain('record_decision 直接追加');
    expect(prompt).not.toContain('直接编辑');
  });
});
