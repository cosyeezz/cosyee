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

it('安全解析固定项动态验证码：有效 otp 强制 text 为空，无效 otp 不回退为文本', () => {
  const ui = {
    'pins.ok1': { label: '登录码', text: '不应该保留', at: 2, otp: { sync: true, period: 30, extra: 1 } },
    'pins.ok2': { label: '', at: 1, otp: { sync: false, period: 60 } },
    'pins.txt': { label: '普通', text: 'hello', at: 3 },
    'pins.bad1': { label: '无效null', text: '有正文也不能回退', at: 4, otp: null },
    'pins.bad2': { label: '无效周期0', text: '有正文也不能回退', at: 5, otp: { sync: true, period: 0 } },
    'pins.bad3': { label: '无效小数', text: '有正文也不能回退', at: 6, otp: { sync: true, period: 30.5 } },
    'pins.bad4': { label: '无效sync', text: '有正文也不能回退', at: 7, otp: { sync: 'true', period: 30 } },
    'pins.bad5': { label: '无效类型', text: '有正文也不能回退', at: 8, otp: 'totp' },
    'pins.bad6': { label: '无效数组', text: '有正文也不能回退', at: 9, otp: [] },
  };
  const item: VaultItemView = {
    id: 'memo', rev: 1, title: '', note: '', types: ['note'], tags: [], params: {}, custom: {}, ui,
    uses: 0, local: {}, del: null, mergedInto: null, createdHlc: '', updatedHlc: '',
  };
  expect(itemPins(item)).toEqual([
    { id: 'ok2', label: '', text: '', at: 1, otp: { sync: false, period: 60 } },
    { id: 'ok1', label: '登录码', text: '', at: 2, otp: { sync: true, period: 30 } },
    { id: 'txt', label: '普通', text: 'hello', at: 3 },
  ]);
});

it('pinLabel 在无名称时对 OTP 返回「动态验证码」', () => {
  const otp = { sync: true, period: 30 };
  expect(pinLabel({ label: '', text: '', otp })).toBe('动态验证码');
  expect(pinLabel({ label: '   ', text: 'ignored', otp })).toBe('动态验证码');
  expect(pinLabel({ label: '  二次验证  ', text: '', otp })).toBe('二次验证');
});
