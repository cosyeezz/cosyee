import { expect, it } from 'vitest';
import type { VaultItemView } from '../../../core/vault/memoTypes';
import { itemPins, pinLabel } from './memoFormat';

it('按时间排列固定片段，忽略墓碑、无效值和其他界面字段', () => {
  const pin = { label: '示例', text: ' abc ', at: 2 };
  const ui = {
    'pins.b': pin, 'pins.a': { ...pin, at: 1, id: 'wrong' }, photo: pin,
    'pins.c': null, 'pins.d': { ...pin, text: ' ' }, 'pins.e': { ...pin, at: '1' },
  };
  const item: VaultItemView = {
    id: 'memo', rev: 1, title: '', note: '', types: ['note'], tags: [], params: {}, custom: {}, ui,
    uses: 0, local: {}, del: null, mergedInto: null, createdHlc: '', updatedHlc: '',
  };
  expect(itemPins(item)).toEqual([{ ...pin, id: 'a', at: 1 }, { ...pin, id: 'b' }]);
});

it('名称可清空，展示完整内容，由列表按宽度省略', () => {
  const text = '字'.repeat(100) + '\n下一行';
  expect(pinLabel({ label: '  ', text })).toBe(text);
  expect(pinLabel({ label: '名称', text })).toBe('名称');
});
