import { describe, expect, it } from 'vitest';
import { appendHandoff } from '@cosyee/shared';
import {
  expandLabels, guessKind, itemKind, labelChips, needsMentionSpace, parseUserText, serialize, splitMentions, toAttachments, trimSegments, type Segment,
} from './composer';

const chip = (kind: 'file' | 'img' | 'folder', path: string): Segment => ({ t: 'chip', kind, path, label: '' });
const text = (s: string): Segment => ({ t: 'text', text: s });

it('附件后没有正文时不补分隔空格', () => {
  expect(needsMentionSpace('')).toBe(false);
  expect(needsMentionSpace('正文')).toBe(true);
});

describe('labelChips', () => {
  it('按类型分别从 1 开始编号', () => {
    const out = labelChips([
      chip('file', 'a'), text(' '), chip('img', 'b.png'), text(' '), chip('file', 'c'), chip('folder', 'd/'), chip('img', 'e.jpg'),
    ]);
    const labels = out.filter((s) => s.t === 'chip').map((s) => (s as { label: string }).label);
    expect(labels).toEqual(['file1', 'img1', 'file2', 'folder1', 'img2']);
  });

  it('同一路径重复出现仍分别编号，且不修改入参', () => {
    const input = [chip('file', 'x'), chip('file', 'x')];
    const out = labelChips(input);
    expect(toAttachments(out).map((a) => a.label)).toEqual(['file1', 'file2']);
    expect((input[0] as { label: string }).label).toBe('');
  });

  it('删除前面的标签后重新编号', () => {
    const out = labelChips([chip('file', 'b'), chip('file', 'c')]);
    expect(toAttachments(out).map((a) => a.label)).toEqual(['file1', 'file2']);
  });
});

describe('itemKind / guessKind', () => {
  it('PickedItem → 标签类型', () => {
    expect(itemKind({ path: 'a', kind: 'folder', previewToken: 't', isImage: false })).toBe('folder');
    expect(itemKind({ path: 'a.png', kind: 'file', previewToken: 't', isImage: true })).toBe('img');
    expect(itemKind({ path: 'a.ts', kind: 'file', previewToken: 't', isImage: false })).toBe('file');
    expect(itemKind({ path: '/v/clip.MP4', kind: 'file', previewToken: 't', isImage: false })).toBe('video');
  });
  it('路径启发式', () => {
    expect(guessKind('C:\\a\\b.PNG')).toBe('img');
    expect(guessKind('/a/b.svg')).toBe('img');
    expect(guessKind('/a/b.ts')).toBe('file');
    expect(guessKind('/a/b/')).toBe('folder');
    expect(guessKind('C:\\a\\b\\')).toBe('folder');
    expect(guessKind('/a/src')).toBe('folder');
    expect(guessKind('/a/.gitignore')).toBe('file');
    expect(guessKind('/a/rec.mov')).toBe('video');
    expect(guessKind('/a/rec.webm')).toBe('video');
  });
});

describe('serialize', () => {
  it('标签转成 @"路径"，文本原样', () => {
    const s = labelChips([text('比较 '), chip('file', 'C:\\a\\b.ts'), text(' 和 '), chip('folder', 'D:\\x')]);
    expect(serialize(s)).toBe('比较 @"C:\\a\\b.ts" 和 @"D:\\x"');
  });
  it('紧贴非空白时补空格', () => {
    expect(serialize([text('看'), chip('file', '/a/b.ts'), text('的内容')])).toBe('看 @"/a/b.ts" 的内容');
    expect(serialize([chip('file', '/a'), chip('file', '/b')])).toBe('@"/a" @"/b"');
    expect(serialize([chip('file', '/a'), text('，好')])).toBe('@"/a"，好');
  });
  it('已有空白（含换行）时不重复补', () => {
    expect(serialize([text('a\n'), chip('file', '/a'), text('\nb')])).toBe('a\n@"/a"\nb');
  });
  it('路径含双引号时原样保留', () => {
    expect(serialize([chip('file', '/a/"q".txt')])).toBe('@"/a/"q".txt"');
  });
});

describe('trimSegments', () => {
  it('只裁首尾空白，丢弃空文本', () => {
    const out = trimSegments([text('  '), chip('file', '/a'), text(' hi \n')]);
    expect(out).toEqual([chip('file', '/a'), text(' hi')]);
  });
});

describe('parseUserText', () => {
  it('去掉附在末尾的计划交接要求', () => {
    const r = parseUserText(appendHandoff('规划 @"C:\a.ts"'));
    expect(r.userText).toBe('规划 file1');
    expect(r.attachments).toHaveLength(1);
  });
  it('Windows 路径含空格', () => {
    const r = parseUserText('看 @"C:\\Users\\Some One\\My Docs\\a b.ts" 这个');
    expect(r.userText).toBe('看 file1 这个');
    expect(r.attachments).toEqual([{ kind: 'file', label: 'file1', path: 'C:\\Users\\Some One\\My Docs\\a b.ts' }]);
  });
  it('中文路径、Mac 路径、图片、文件夹', () => {
    const r = parseUserText('比较 @"D:\\项目\\设计稿.png" @"/Users/张三/文档/报告.md" 和 @"/Users/zs/src/" 以及 @"C:\\data"');
    expect(r.userText).toBe('比较 img1 file1 和 folder1 以及 folder2');
    expect(r.attachments.map((a) => a.kind)).toEqual(['img', 'file', 'folder', 'folder']);
    expect(r.attachments[0].path).toBe('D:\\项目\\设计稿.png');
  });
  it('无引号形式（到空白为止，剥掉末尾标点）', () => {
    const r = parseUserText('看 @C:\\a\\b.ts, 还有 @/usr/lib/x.so。 再见 @~/notes.md.');
    expect(r.userText).toBe('看 file1, 还有 file2。 再见 file3.');
    expect(r.attachments.map((a) => a.path)).toEqual(['C:\\a\\b.ts', '/usr/lib/x.so', '~/notes.md']);
  });
  it('普通 @ 不误判', () => {
    for (const t of ['联系 email@x.com 吧', '问 @someone 一下', '@ 单独的', 'a@/b', '@C 盘', '路径 @/ 结尾']) {
      const r = parseUserText(t);
      expect(r.attachments).toEqual([]);
      expect(r.userText).toBe(t);
    }
  });
  it('无引用时原样返回', () => {
    expect(parseUserText('hello\nworld')).toEqual({ userText: 'hello\nworld', attachments: [] });
  });
  it('同一路径重复出现分别编号', () => {
    const r = parseUserText('@"/a/x.ts" @"/a/x.ts"');
    expect(r.userText).toBe('file1 file2');
    expect(r.attachments).toHaveLength(2);
  });
  it('行首、括号后可识别', () => {
    expect(parseUserText('@"/a/b.ts"\n(@"/c/d.png")').userText).toBe('file1\n(img1)');
  });
  it('路径含双引号时仍可往返（引号后不跟空白/标点）', () => {
    const r = parseUserText(serialize([chip('file', '/a/"q"x.txt')]));
    expect(r.attachments[0].path).toBe('/a/"q"x.txt');
  });
  it('无副作用：连续调用结果一致', () => {
    const t = '看 @"/a/b.ts" 和 @"/a/c/"';
    expect(parseUserText(t)).toEqual(parseUserText(t));
  });
});

describe('往返', () => {
  const cases: Segment[][] = [
    [text('比较 '), chip('file', 'C:\\Users\\Some One\\a b.ts'), text(' 和 '), chip('folder', 'D:\\项目\\资料'), text('，然后看 '), chip('img', '/Users/x/图 1.png')],
    [chip('file', '/a/b.ts'), text(' '), chip('file', '/c/d.ts'), text('\n第二行 '), chip('img', 'C:\\p.jpg')],
    [text('纯文本 @someone')],
  ];
  it.each(cases.map((c, i) => [i, c] as const))('case %i：serialize 后 parse，label / 路径一致', (_i, segs) => {
    const labelled = labelChips(segs);
    const expectAtt = toAttachments(labelled);
    const r = parseUserText(serialize(labelled));
    expect(r.attachments).toEqual(expectAtt);
    // 文本：把标签占位名换回去应与「标签显示文本」一致
    const display = labelled.map((s) => (s.t === 'text' ? s.text : s.label)).join('');
    expect(r.userText).toBe(display);
  });
});

describe('expandLabels', () => {
  const att = (kind: 'file' | 'img' | 'folder', label: string, path: string) => ({ kind, label, path });

  it('占位名换回 @"绝对路径"', () => {
    const out = expandLabels('看 file1 和 img1', [att('file', 'file1', 'C:\\a b\\c.ts'), att('img', 'img1', '/x/图 1.png')]);
    expect(out).toBe('看 @"C:\\a b\\c.ts" 和 @"/x/图 1.png"');
  });

  it('没有附件时原样返回；不命中 myfile1 这类相邻字母数字', () => {
    expect(expandLabels('file1 照旧', [])).toBe('file1 照旧');
    expect(expandLabels('myfile1 与 file1x 与 file1', [att('file', 'file1', '/a.ts')])).toBe('myfile1 与 file1x 与 @"/a.ts"');
  });

  it('长标签优先：file10 不被 file1 抢走', () => {
    const out = expandLabels('file1 file10', [att('file', 'file1', '/a.ts'), att('file', 'file10', '/b.ts')]);
    expect(out).toBe('@"/a.ts" @"/b.ts"');
  });

  it('是 parseUserText 的逆向：展开后再解析回到原文与附件', () => {
    const atts = [att('file', 'file1', 'C:\\p q\\a.ts'), att('folder', 'folder1', 'D:\\项目\\资料'), att('img', 'img1', '/u/x.png')];
    const body = '改 file1，看 folder1 里的 img1';
    const back = parseUserText(expandLabels(body, atts));
    expect(back.userText).toBe(body);
    expect(back.attachments).toEqual(atts);
  });
});

describe('splitMentions', () => {
  it('把 @"路径" 与 @路径 还原为标签，其余保持文字', () => {
    expect(splitMentions('看 @"C:\\a b\\c.ts" 和 @/src/x.ts, 好')).toEqual([
      text('看 '), chip('file', 'C:\\a b\\c.ts'), text(' 和 '), chip('file', '/src/x.ts'), text(', 好'),
    ]);
  });
  it('没有提及时返回单段文字；空串返回空数组', () => {
    expect(splitMentions('普通文字')).toEqual([text('普通文字')]);
    expect(splitMentions('')).toEqual([]);
  });
});

describe('内置浏览器元素（标签里是定位文字）', () => {
  const ref = '⟦内置浏览器元素｜<button>｜选择器 `button[aria-label="新建 会话"]`｜页面 https://example.com/a?b=1｜身份 默认（default）⟧';

  it('发出去是定位文字本身，不是 @ 引用', () => {
    expect(serialize([{ t: 'text', text: '看看' }, { t: 'chip', kind: 'el', path: ref, label: 'el1' }, { t: 'text', text: '为什么点不动' }])).toBe(
      `看看 ${ref} 为什么点不动`,
    );
  });

  it('历史消息里还原成标签，复制时展开回原文', () => {
    const text = `看看${ref}，还有 @"/a/b.ts"`;
    const { userText, attachments } = parseUserText(text);
    expect(userText).toBe('看看el1，还有 file1');
    expect(attachments).toEqual([
      { kind: 'el', label: 'el1', path: ref },
      { kind: 'file', label: 'file1', path: '/a/b.ts' },
    ]);
    expect(expandLabels(userText, attachments)).toBe(`看看${ref}，还有 @"/a/b.ts"`);
  });

  it('撤回时拆回标签', () => {
    expect(splitMentions(`x ${ref} y`)).toEqual([
      { t: 'text', text: 'x ' },
      { t: 'chip', kind: 'el', path: ref, label: '' },
      { t: 'text', text: ' y' },
    ]);
  });
});
