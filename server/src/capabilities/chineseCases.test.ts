import { expect, it } from 'vitest';
import { chineseCatalog, chineseQueries } from './chineseCases.fixture.js';

for (const size of ['small', 'large'] as const) {
  const rows = chineseCatalog(size);
  const count = size === 'small' ? 10 : 100;

  it(`${size}: keeps distinct, reproducible Chinese entries`, () => {
    expect(rows.filter(row => row.kind === 'skill')).toHaveLength(count);
    expect(rows.filter(row => row.kind === 'tool')).toHaveLength(count * 5);
    expect(new Set(rows.map(row => row.id)).size).toBe(rows.length);
    expect(new Set(rows.map(row => row.name)).size).toBe(rows.length);
    expect(new Set(rows.map(row => row.description)).size).toBe(rows.length);
    expect(new Set(rows.map(row => row.provider)).size).toBeGreaterThan(1);
    expect(rows).toEqual(chineseCatalog(size));
    for (const row of rows) {
      expect(row.id).toMatch(/^[a-z][a-zA-Z_]*$/);
      expect([row.name, row.description, row.category].every(value => /[一-龥]/.test(value))).toBe(true);
      expect(row.keywords.length).toBeLessThanOrEqual(3);
      expect(row.keywords.every(word => word.trim().length > 0)).toBe(true);
    }
  });

  it(`${size}: labels refer only to eligible entries of the requested kind`, () => {
    const byId = new Map(rows.map(row => [row.id, row]));
    const denied = new Set<string>();
    for (const { query, type, tag, expected } of chineseQueries) {
      expect(query).toMatch(/[一-龥]/);
      expect(new Set(expected).size).toBe(expected.length);
      expect(expected.length).toBeLessThanOrEqual(5);
      if (tag === 'none' || tag === 'denied') expect(expected).toEqual([]);
      else if (tag === 'filter') expect(['tool', 'skill']).toContain(type);
      else expect(expected.length).toBeGreaterThanOrEqual(tag === 'multi' ? 2 : 1);
      if (tag === 'denied') {
        const target = rows.find(row => row.name === query);
        expect(['manual', 'disabled']).toContain(target?.mode);
        if (target) denied.add(target.mode);
      }
      for (const id of expected) {
        const row = byId.get(id);
        expect(['resident', 'deferred']).toContain(row?.mode);
        if (type && type !== 'all') expect(row?.kind).toBe(type);
      }
    }
    expect(denied).toEqual(new Set(['manual', 'disabled']));
  });
}

it('preserves the small catalog and adds diverse distractors', () => {
  const small = chineseCatalog('small');
  const large = chineseCatalog('large');
  expect(large.slice(0, small.length)).toEqual(small);
  const categories = new Set(large.map(row => row.category));
  expect(categories.size).toBeGreaterThanOrEqual(12);
  expect(categories.size).toBeLessThanOrEqual(25);
});

it('covers all six labels with distinct query and type pairs', () => {
  expect(chineseQueries.length).toBeGreaterThanOrEqual(36);
  const keys = chineseQueries.map(({ query, type }) => `${type ?? 'all'}:${query.trim()}`);
  expect(new Set(keys).size).toBe(keys.length);
  for (const tag of ['synonym', 'similar', 'multi', 'none', 'denied', 'filter']) {
    expect(chineseQueries.filter(item => item.tag === tag).length).toBeGreaterThanOrEqual(2);
  }
});
