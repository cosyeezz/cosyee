import { describe, expect, it } from 'vitest';
import {
  EMPTY_SELECTION,
  clearSelectionOnFilterChange,
  enterSelection,
  exitSelection,
  selectAllFiltered,
  selectAllLoaded,
  syncSelectionWithItems,
  toggleSelect,
} from './mailSelection';

const IDS = ['m1', 'm2', 'm3', 'm4', 'm5'];

describe('mailSelection', () => {
  it('enters and exits selection mode', () => {
    const s1 = enterSelection(EMPTY_SELECTION);
    expect(s1.active).toBe(true);
    expect(s1.ids.size).toBe(0);

    const s2 = toggleSelect(s1, 'm2', IDS);
    expect(Array.from(s2.ids)).toEqual(['m2']);

    const s3 = exitSelection();
    expect(s3.active).toBe(false);
    expect(s3.ids.size).toBe(0);
    expect(s3.anchorId).toBeNull();
    expect(s3.allFiltered).toBe(false);
  });

  it('toggles single item and updates anchor', () => {
    const s1 = toggleSelect(EMPTY_SELECTION, 'm2', IDS);
    expect(s1.active).toBe(true);
    expect(Array.from(s1.ids)).toEqual(['m2']);
    expect(s1.anchorId).toBe('m2');

    const s2 = toggleSelect(s1, 'm2', IDS);
    expect(s2.active).toBe(true);
    expect(s2.ids.size).toBe(0);
    expect(s2.anchorId).toBe('m2');
  });

  it('selects contiguous range with Shift in both directions', () => {
    const s1 = toggleSelect(EMPTY_SELECTION, 'm2', IDS);
    const s2 = toggleSelect(s1, 'm5', IDS, { shift: true });
    expect(Array.from(s2.ids)).toEqual(['m2', 'm3', 'm4', 'm5']);
    expect(s2.anchorId).toBe('m2');

    // Shift-click backwards from anchor m2 to m1
    const s3 = toggleSelect(s1, 'm1', IDS, { shift: true });
    expect(Array.from(s3.ids).sort()).toEqual(['m1', 'm2']);
  });

  it('falls back to single toggle on Shift when anchor is missing or not in list', () => {
    const s1 = toggleSelect(EMPTY_SELECTION, 'm3', IDS, { shift: true });
    expect(Array.from(s1.ids)).toEqual(['m3']);
    expect(s1.anchorId).toBe('m3');

    const stale = { active: true, ids: new Set(['x']), anchorId: 'x', allFiltered: false };
    const s2 = toggleSelect(stale, 'm4', IDS, { shift: true });
    expect(s2.ids.has('m4')).toBe(true);
    expect(s2.anchorId).toBe('m4');
  });

  it('selects all loaded items and all filtered items', () => {
    const s1 = selectAllLoaded(IDS);
    expect(s1.active).toBe(true);
    expect(s1.allFiltered).toBe(false);
    expect(Array.from(s1.ids)).toEqual(IDS);

    expect(selectAllLoaded([]).active).toBe(false);

    const s2 = selectAllFiltered(IDS);
    expect(s2.active).toBe(true);
    expect(s2.allFiltered).toBe(true);
    expect(Array.from(s2.ids)).toEqual(IDS);

    // Toggling an item drops allFiltered
    const s3 = toggleSelect(s2, 'm3', IDS);
    expect(s3.allFiltered).toBe(false);
    expect(s3.ids.has('m3')).toBe(false);
    expect(s3.ids.size).toBe(4);
  });

  it('clears selection when filter or search changes', () => {
    const s1 = selectAllFiltered(IDS);
    const cleared = clearSelectionOnFilterChange();
    expect(cleared.active).toBe(false);
    expect(cleared.ids.size).toBe(0);
    expect(cleared.anchorId).toBeNull();
    expect(cleared.allFiltered).toBe(false);
    expect(s1.allFiltered).toBe(true);
  });

  it('prunes stale ids and expands allFiltered when items sync', () => {
    const s1 = toggleSelect(toggleSelect(EMPTY_SELECTION, 'm1', IDS), 'm3', IDS);
    const pruned = syncSelectionWithItems(s1, ['m2', 'm3', 'm4']);
    expect(Array.from(pruned.ids)).toEqual(['m3']);
    expect(pruned.anchorId).toBe('m3');

    const s2 = selectAllFiltered(['m1', 'm2']);
    const expanded = syncSelectionWithItems(s2, ['m1', 'm2', 'm3']);
    expect(expanded.allFiltered).toBe(true);
    expect(Array.from(expanded.ids)).toEqual(['m1', 'm2', 'm3']);
  });
});
