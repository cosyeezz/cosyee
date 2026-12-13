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

it('折叠空白并仅在超过 24 字时加省略号', () => {
  expect(pinLabel('  a\n  b  ')).toBe('a b');
  const full = '字'.repeat(23) + '🙂';
  expect(pinLabel(full)).toBe(full);
  expect(pinLabel(full + '多')).toBe(full + '…');
});
