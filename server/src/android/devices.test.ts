import { describe, expect, it } from 'vitest';
import { DEVICE_TABLE, densityFor, presetsFrom, validateDevices, type DeviceTable } from './devices.js';
import { PRESETS } from './avd.js';

const phone = { id: 'x_1', brand: '小米', model: 'Xiaomi 1', year: 2024, kind: 'phone' as const, screens: [{ label: '主屏', inches: 6.36, width: 1200, height: 2670, ppi: 460 }], source: 'https://example.com/1' };
const fold = {
  id: 's_fold',
  brand: '三星',
  model: 'Galaxy Z Fold7',
  year: 2025,
  kind: 'foldable' as const,
  screens: [
    { label: '内屏', inches: 8, width: 1968, height: 2184, ppi: 368 },
    { label: '外屏', inches: 6.5, width: 1080, height: 2520, ppi: 422 },
  ],
  source: 'https://example.com/2',
};
const tbl = (devices: unknown[]): DeviceTable => ({ updated: '2026-12-08', devices: devices as DeviceTable['devices'] });

describe('真机机型表', () => {
  it('随包的 devices.json 通过校验，三类都有，预设 id 不重复', () => {
    expect(validateDevices(DEVICE_TABLE)).toEqual([]);
    const kinds = new Set(DEVICE_TABLE.devices.map((d) => d.kind));
    expect([...kinds].sort()).toEqual(['foldable', 'phone', 'tablet']);
    const ids = PRESETS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(PRESETS.at(-1)!.id).toBe('small_phone');
  });

  it('密度取最近的标准档', () => {
    expect(densityFor(460)).toBe(440);
    expect(densityFor(522)).toBe(560);
    expect(densityFor(419)).toBe(420);
    expect(densityFor(368)).toBe(360);
    expect(densityFor(280)).toBe(280);
  });

  it('折叠屏展开成内屏、外屏两个预设，按品牌顺序排', () => {
    const ps = presetsFrom(tbl([fold, phone]));
    expect(ps.map((p) => p.id)).toEqual(['x_1', 's_fold_inner', 's_fold_outer']);
    expect(ps[1]).toMatchObject({ name: 'Galaxy Z Fold7 内屏（8 英寸）', width: 1968, height: 2184, density: 360, kind: 'foldable', screen: '内屏' });
    expect(ps[0]).toMatchObject({ name: 'Xiaomi 1（6.36 英寸）', density: 440, brand: '小米' });
  });

  it('校验能拦下常见错误', () => {
    expect(validateDevices(tbl([phone, phone])).join()).toMatch(/id 重复/);
    expect(validateDevices(tbl([{ ...phone, screens: [{ ...phone.screens[0], width: 2670, height: 1200 }] }])).join()).toMatch(/竖屏/);
    expect(validateDevices(tbl([{ ...fold, screens: [fold.screens[0]] }])).join()).toMatch(/内屏、外屏/);
    expect(validateDevices(tbl([{ ...phone, screens: [{ ...phone.screens[0], ppi: 300 }] }])).join()).toMatch(/相差超过/);
    expect(validateDevices(tbl([{ ...phone, source: 'gsmarena' }])).join()).toMatch(/https/);
  });
});
