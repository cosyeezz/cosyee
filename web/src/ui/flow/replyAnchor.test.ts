// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { Turn } from '@cosyee/shared';
import { findAnswerForMsgId, locateReplyRange } from './replyAnchor';

function makeAnswer(html: string): HTMLElement {
  const div = document.createElement('div');
  div.className = 'cz-flow__answer';
  div.innerHTML = html;
  return div;
}

describe('locateReplyRange', () => {
  it('定位跨内联元素的精确文本', () => {
    const el = makeAnswer('<p>Hello <strong>world</strong> today</p>');
    const range = locateReplyRange(el, { msgId: 'm1', exact: 'Hello world' });
    expect(range).not.toBeNull();
    expect(range!.toString()).toBe('Hello world');
  });

  it('重复文字靠 prefix / suffix 区分位置', () => {
    const el = makeAnswer('<p>苹果很好吃，香蕉也很好吃，苹果最甜</p>');
    const r1 = locateReplyRange(el, { msgId: 'm1', exact: '苹果', prefix: '', suffix: '很好吃' });
    const r2 = locateReplyRange(el, { msgId: 'm1', exact: '苹果', prefix: '香蕉也很好吃，', suffix: '最甜' });
    expect(r1).not.toBeNull();
    expect(r2).not.toBeNull();
    expect(r1!.startOffset).toBe(0);
    expect(r2!.startOffset).toBe(13);
    expect(r2!.toString()).toBe('苹果');
  });

  it('prefix / suffix 不匹配时回退到 exact', () => {
    const el = makeAnswer('<p>唯一的一段话</p>');
    const range = locateReplyRange(el, { msgId: 'm1', exact: '一段话', prefix: '不存在的前缀', suffix: '不存在的后缀' });
    expect(range).not.toBeNull();
    expect(range!.toString()).toBe('一段话');
  });

  it('规范化空白与跨段落换行差异', () => {
    const el1 = makeAnswer('<p>foo   \n\t  bar</p>');
    const r1 = locateReplyRange(el1, { msgId: 'm1', exact: 'foo bar' });
    expect(r1).not.toBeNull();
    expect(r1!.toString()).toBe('foo   \n\t  bar');

    // 跨 <p> 选区：sel.toString() 带换行，textContent 无空格
    const el2 = makeAnswer('<p>第一段</p><p>第二段</p>');
    const r2 = locateReplyRange(el2, { msgId: 'm1', exact: '第一段\n\n第二段' });
    expect(r2).not.toBeNull();
    expect(r2!.toString()).toBe('第一段第二段');
  });

  it('找不到或 exact 为空时返回 null', () => {
    const el = makeAnswer('<p>hello world</p>');
    expect(locateReplyRange(el, { msgId: 'm1', exact: 'not here' })).toBeNull();
    expect(locateReplyRange(el, { msgId: 'm1', exact: '   ' })).toBeNull();
  });
});

describe('findAnswerForMsgId', () => {
  it('按 Turn.userId 或 turn.id 找到对应 section 的 .cz-flow__answer', () => {
    const root = document.createElement('div');
    root.innerHTML = `
      <section class="cz-flow__item" data-turn-id="t1 t2">
        <div data-prompt-block="intent" data-tool-use-id="tu"><div class="cz-prompt-block__md">卡片内容</div></div>
        <div class="cz-flow__answer"><p>答复内容</p></div>
      </section>
    `;
    const turns: Turn[] = [
      { id: 't1', userId: 'u1', userText: 'q1', attachments: [], steps: [], statusText: '', answer: '', subagents: [], status: 'done', startedAt: 1 },
      { id: 't2', userId: 'u2', userText: 'q2', attachments: [], steps: [], statusText: '', answer: '答复内容', subagents: [], status: 'done', startedAt: 2 },
    ];

    const source = { msgId: 'u1', exact: '卡片内容' };
    expect(findAnswerForMsgId(root, turns, 'u1', source)?.textContent).toBe('卡片内容');
    expect(findAnswerForMsgId(root, turns, 'u1', { ...source, toolUseId: 'missing' })?.textContent).toBe('卡片内容');
    expect(findAnswerForMsgId(root, turns, 'u2')?.textContent).toBe('答复内容');
    expect(findAnswerForMsgId(root, turns, 't2')?.textContent).toBe('答复内容');
    expect(findAnswerForMsgId(root, turns, 'missing')).toBeNull();
  });
});
