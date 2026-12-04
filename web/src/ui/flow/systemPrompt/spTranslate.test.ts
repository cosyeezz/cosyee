import { describe, expect, it } from 'vitest';
import { cutAfterLine, locateEnd, spMsgId, splitForTranslations } from './spTranslate';

const TEXT = 'Line one here.\nYou are helpful.\n  - Be concise.\nYou are helpful.\nLast line';

describe('spTranslate', () => {
  it('msgId 带段 id，没有段 id 用 pre', () => {
    expect(spMsgId('cli:tone')).toBe('sysprompt:cli:tone');
    expect(spMsgId(null)).toBe('sysprompt:pre');
  });

  it('按 prefix / suffix 区分重复原文', () => {
    const first = locateEnd(TEXT, { exact: 'You are helpful.', prefix: 'Line one here.', suffix: '- Be concise.' });
    const second = locateEnd(TEXT, { exact: 'You are helpful.', prefix: '- Be concise.', suffix: 'Last line' });
    expect(first).toBe(TEXT.indexOf('You are helpful.') + 16);
    expect(second).toBe(TEXT.lastIndexOf('You are helpful.') + 16);
  });

  it('选区空白和原文不同也能找到；找不到返回 null', () => {
    expect(locateEnd(TEXT, { exact: 'helpful. - Be' })).toBe(TEXT.indexOf('- Be') + 4);
    expect(locateEnd(TEXT, { exact: 'not here' })).toBeNull();
  });

  it('插入点在所在行的换行之后，最后一行插在末尾', () => {
    expect(cutAfterLine(TEXT, 3)).toBe(TEXT.indexOf('\n') + 1);
    expect(cutAfterLine(TEXT, TEXT.length - 2)).toBe(TEXT.length);
  });

  it('切块：同一行的译文合并，拼回去就是原文', () => {
    const items = [
      { key: 'a', source: { msgId: 'm', exact: 'Line one' } },
      { key: 'b', source: { msgId: 'm', exact: 'here.' } },
      { key: 'c', source: { msgId: 'm', exact: 'Be concise' } },
      { key: 'd', source: { msgId: 'm', exact: 'missing' } },
    ];
    const pieces = splitForTranslations(TEXT, items);
    expect(pieces.map((p) => p.text).join('')).toBe(TEXT);
    expect(pieces.map((p) => p.after.map((i) => i.key))).toEqual([['a', 'b'], ['c'], []]);
  });
});
