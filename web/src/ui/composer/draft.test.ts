// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearSessionDraft,
  DRAFT_KEY,
  DRAFT_MAX_SESSIONS,
  DRAFT_PREFIX,
  draftKey,
  readSessionDraft,
  writeSessionDraft,
} from './draft';

beforeEach(() => {
  localStorage.clear();
});

describe('按会话草稿读写', () => {
  it('按 cosyee.draft.<sessionId> 读写正文、引用卡片与 source', () => {
    const quotes = [
      { quote: '原文', reply: '回复', source: { msgId: 'm1', exact: '原文', prefix: '前', suffix: '后' } },
    ];
    writeSessionDraft('s1', { text: '正文', quotes }, 1000);
    const raw = JSON.parse(localStorage.getItem(draftKey('s1'))!);
    expect(raw).toEqual({ v: 1, text: '正文', quotes, at: 1000 });
    expect(readSessionDraft('s1')).toEqual({ text: '正文', quotes });
    expect(readSessionDraft('s2')).toEqual({ text: '', quotes: [] });
  });

  it('正文与引用都为空时删除该会话键；clearSessionDraft 清除草稿', () => {
    writeSessionDraft('s1', { text: 'hi' }, 1000);
    expect(localStorage.getItem(draftKey('s1'))).not.toBeNull();
    writeSessionDraft('s1', { text: '', quotes: [] }, 2000);
    expect(localStorage.getItem(draftKey('s1'))).toBeNull();

    writeSessionDraft('s1', { text: '', quotes: [{ quote: 'q', reply: '' }] }, 3000);
    expect(localStorage.getItem(draftKey('s1'))).not.toBeNull();
    clearSessionDraft('s1');
    expect(localStorage.getItem(draftKey('s1'))).toBeNull();
  });

  it('损坏的 JSON 静默返回空草稿', () => {
    localStorage.setItem(draftKey('s1'), '{not-json');
    expect(readSessionDraft('s1')).toEqual({ text: '', quotes: [] });
    localStorage.setItem(draftKey('s1'), JSON.stringify({ v: 2, text: 'x', quotes: [], at: 1 }));
    expect(readSessionDraft('s1')).toEqual({ text: '', quotes: [] });
  });
});

describe('旧全局草稿迁移', () => {
  it('迁移写入失败时保留旧草稿，下次读取重试', () => {
    localStorage.setItem(DRAFT_KEY, '旧草稿');
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    try {
      readSessionDraft('s1');
      expect(localStorage.getItem(DRAFT_KEY)).toBe('旧草稿');
      expect(readSessionDraft('s1').text).toBe('旧草稿');
      expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
    } finally {
      write.mockRestore();
    }
  });

  it('首次读取时把旧全局 cosyee.draft 迁到当前会话并删除旧键', () => {
    localStorage.setItem(DRAFT_KEY, '旧草稿内容');
    expect(readSessionDraft('s1', 5000)).toEqual({ text: '旧草稿内容', quotes: [] });
    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
    expect(JSON.parse(localStorage.getItem(draftKey('s1'))!)).toEqual({
      v: 1,
      text: '旧草稿内容',
      quotes: [],
      at: 5000,
    });
    // 之后的其它会话不会再收到旧草稿
    expect(readSessionDraft('s2', 6000)).toEqual({ text: '', quotes: [] });
  });

  it('当前会话已有草稿时不覆盖，仍删掉旧全局键', () => {
    writeSessionDraft('s1', { text: '新草稿' }, 2000);
    localStorage.setItem(DRAFT_KEY, '旧草稿');
    expect(readSessionDraft('s1', 3000)).toEqual({ text: '新草稿', quotes: [] });
    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
  });
});

describe('草稿淘汰上限（50 个会话）', () => {
  it('超过 50 个会话时按 at 淘汰最旧的草稿', () => {
    for (let i = 0; i < DRAFT_MAX_SESSIONS + 5; i++) {
      writeSessionDraft(`s${i}`, { text: `t${i}` }, 1000 + i);
    }
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith(DRAFT_PREFIX)) keys.push(k);
    }
    expect(keys).toHaveLength(DRAFT_MAX_SESSIONS);
    // 最旧的 5 个（s0..s4）被淘汰，最新的保留
    for (let i = 0; i < 5; i++) {
      expect(localStorage.getItem(draftKey(`s${i}`))).toBeNull();
    }
    for (let i = 5; i < DRAFT_MAX_SESSIONS + 5; i++) {
      expect(readSessionDraft(`s${i}`).text).toBe(`t${i}`);
    }
  });
});
