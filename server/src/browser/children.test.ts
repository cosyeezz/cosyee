import { describe, expect, it } from 'vitest';
import { pagesOf, targetInfosOf } from './children.js';

const id = (n: number) => n.toString(16).toUpperCase().padStart(32, '0');
const A = id(2);
const B = id(3);
const POP = id(4);

describe('children：CDP Target 解析', () => {
  it('pagesOf / targetInfosOf 只留页面并校验 targetId', () => {
    expect(
      pagesOf([
        { type: 'page', targetId: A, url: 'u', title: 't', active: true },
        { type: 'service_worker', targetId: B },
        { type: 'page', targetId: 'bad' },
        null,
      ]),
    ).toEqual([{ targetId: A, url: 'u', title: 't', active: true }]);
    expect(
      targetInfosOf([
        { type: 'page', targetId: POP, url: 'u', title: 't', openerId: A },
        { type: 'iframe', targetId: B },
      ]),
    ).toEqual([{ targetId: POP, url: 'u', title: 't', openerId: A }]);
  });
});
