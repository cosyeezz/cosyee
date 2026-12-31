import { expect, it } from 'vitest';
import { piDelegateModel } from './piDelegateModel.js';

const model = { id: 'provider/a', label: 'a', efforts: [] };

it('Pi 委派按完整模型 ID 命中 provider/a', () => {
  expect(piDelegateModel([model], 'provider/a')).toBe(model);
});

it('Pi 委派即使短名 a 唯一命中也拒绝', () => {
  expect(() => piDelegateModel([model], 'a')).toThrowError(expect.objectContaining({ code: 'MODEL_UNAVAILABLE' }));
});

it('Pi 委派拒绝其他 provider 下的同名模型', () => {
  expect(() => piDelegateModel([model], 'other/a')).toThrowError(expect.objectContaining({ code: 'MODEL_UNAVAILABLE' }));
});
