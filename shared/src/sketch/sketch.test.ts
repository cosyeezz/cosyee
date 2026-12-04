import { describe, expect, it } from 'vitest';
import { applyMove, buildSketch, checkSketch, setLabel, sketchScene, sketchToSvg, textWidth } from './index.ts';

import { IDEAS, V4 } from './fixtures.ts';

describe('measure', () => {
  it('中文 1em、ASCII 0.6em、空格 0.3em，乘 1.1', () => {
    expect(textWidth('中', 10)).toBeCloseTo(11);
    expect(textWidth('a', 10)).toBeCloseTo(6.6);
    expect(textWidth(' ', 10)).toBeCloseTo(3.3);
  });
});

describe('parse', () => {
  it('首行必须声明图类型', () => {
    expect(checkSketch('box a 你好').issues[0]).toMatch(/首行/);
    expect(checkSketch('sketch 960\nbox a 你好').issues[0]).toMatch(/首行/);
  });
  it('未知 id 报错', () => {
    expect(checkSketch('sketch layout\nbox a 甲\na -> b').issues.join()).toMatch(/不存在的 id b/);
  });
});

describe('layout', () => {
  it('样张 v4：无问题、画布贴紧内容、grow 生效', () => {
    const b = buildSketch(V4);
    expect(b.issues).toEqual([]);
    expect(b.width).toBeLessThan(960);
    const win = [...b.doc.byKey.values()].find((n) => n.kind === 'win')!;
    expect(Math.abs(b.width - (win.x + win.w) - 16)).toBeLessThan(1);
    const msg = b.doc.byKey.get('msg')!;
    expect(msg.h).toBeGreaterThan(5 * 18 + 40);
  });
  it('写死 h 且没有 grow 报留白', () => {
    const src = `sketch layout
win 会话页 h=420
  col gap=14
    box msg 消息列表 fill
    box c 输入框 fill h=52`;
    expect(checkSketch(src).issues.join()).toMatch(/留白/);
  });
  it('并排过宽、窄栏里只能横向滚动时报过宽，改竖排后不报', () => {
    const wide = ['sketch layout', 'row gap=24', ...['甲', '乙', '丙'].flatMap((n) => [`  win ${n} 窗口`, `    box ${n}1 一个比较长的标题文字|副标题说明文字 h=52`])].join('\n');
    expect(checkSketch(wide).issues.join()).toMatch(/过宽/);
    expect(checkSketch(wide.replace('row gap=24', 'col gap=24')).issues.join()).not.toMatch(/过宽/);
  });
  it('挤压换行与连线穿框', () => {
    const squeeze = `sketch layout 300
row
  box a 这是一个特别特别长的方框标签文字
  box b 另一个也很长很长的方框标签`;
    expect(checkSketch(squeeze).issues.join()).toMatch(/挤压换行/);
    const cross = `sketch layout
col gap=30
  box a 起点
  box mid 中间
  box b 终点
a -> b`;
    expect(checkSketch(cross).issues.join()).toMatch(/连线穿框/);
  });
  it('批注：旁边放得下不画箭头，放不下画箭头', () => {
    const roomy = buildSketch(`sketch layout
row gap=200
  box a 甲
  box b 乙
note a 说明`);
    expect(roomy.doc.notes[0].arrow).toBeUndefined();
    const tight = buildSketch(`sketch layout
win 会话页
  col gap=6
    box m 消息 fill
    box c 输入框 fill
note c.top 加附件栏`);
    expect(tight.doc.notes[0].arrow).toBeDefined();
  });
});

describe('idea', () => {
  for (const [name, src] of Object.entries(IDEAS)) {
    it(`${name} 无问题`, () => {
      expect(checkSketch(src).issues).toEqual([]);
    });
  }
  it('元素超过 7 个、重点数不对要报', () => {
    const many = `sketch idea\nhub\n${Array.from({ length: 8 }, (_, i) => `  doc 文件${i}${i === 0 ? ' bold' : ''}`).join('\n')}`;
    expect(checkSketch(many).issues.join()).toMatch(/元素过多/);
    expect(checkSketch('sketch idea\nstack\n  db 数据\n  screen 界面').issues.join()).toMatch(/重点数/);
  });
  it('同一源码两次渲染完全一样', () => {
    expect(sketchToSvg(IDEAS.compare).svg).toBe(sketchToSvg(IDEAS.compare).svg);
    expect(sketchToSvg(V4).svg).toBe(sketchToSvg(V4).svg);
  });
});

describe('edit', () => {
  it('拖动生成并合并 move，没有 id 时补 id', () => {
    let r = applyMove(IDEAS.compare, '#4', 10, 5);
    expect(r.id).toBe('person1');
    expect(r.src).toMatch(/person person1 用户/);
    expect(r.src.trim().endsWith('move person1 10,5')).toBe(true);
    r = applyMove(r.src, r.id, 5, -5);
    expect(r.src.match(/move person1/g)).toHaveLength(1);
    expect(r.src).toMatch(/move person1 15,0/);
    const moved = buildSketch(r.src).doc.byKey.get('person1')!;
    const base = buildSketch(IDEAS.compare).doc.byKey.get('#4')!;
    expect(moved.x - base.x).toBeCloseTo(15, 0);
  });
  it('改字只改文字，保留 id 和标记', () => {
    const src = setLabel(V4, 18, '附件区');
    expect(src.split('\n')[18]).toBe('        box att 附件区 fill bold h=40');
    expect(setLabel(V4, 20, '对').split('\n')[20]).toBe('q1 -> none 对');
  });
  it('场景按元素分组，元素可拖', () => {
    const s = sketchScene(V4);
    expect(s.items.find((i) => i.key === 'msg')?.drag).toBe(true);
    expect(s.items.find((i) => i.key === 'msg')?.paths.length).toBeGreaterThan(0);
  });
});
