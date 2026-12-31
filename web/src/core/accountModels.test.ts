import { expect, it } from 'vitest';
import { modelLabels } from './accountModels';

it('同名模型用完整 ID 区分，别名本身不成为选择键', () => {
  const labels = modelLabels([{ value: 'a/x', displayName: '通用' }, { value: 'b/x', displayName: '通用' }, { value: 'c/y', displayName: '' }]);
  expect([...labels]).toEqual([['a/x', '通用 · a/x'], ['b/x', '通用 · b/x'], ['c/y', 'c/y']]);
  expect(labels.has('通用')).toBe(false);
});
