import { beforeEach, describe, expect, it } from 'vitest';
import { forgetNewDraftId, NEW_DRAFT_IDS_KEY, newDraftId, setNewDraftId } from './newDraftId';

describe('newDraftId', () => {
  let n = 0;
  const gen = () => `id-${++n}`;
  beforeEach(() => {
    localStorage.clear();
    n = 0;
  });

  it('同一工作空间未发出前沿用同一个 id（路径大小写 / 末尾分隔符不影响）', () => {
    const a = newDraftId('F:\\Work\\proj', gen);
    expect(newDraftId('f:\\work\\proj\\', gen)).toBe(a);
    expect(newDraftId('F:\\Other', gen)).not.toBe(a);
  });

  it('发出首条消息后下次新建分配新 id', () => {
    const a = newDraftId('/repo', gen);
    forgetNewDraftId(a);
    expect(newDraftId('/repo', gen)).not.toBe(a);
  });

  it('setNewDraftId 换成指定 id；存储损坏时重新分配', () => {
    setNewDraftId('/repo', 'fork-1');
    expect(newDraftId('/repo', gen)).toBe('fork-1');
    localStorage.setItem(NEW_DRAFT_IDS_KEY, '{bad');
    expect(newDraftId('/repo', gen)).toBe('id-1');
  });
});
