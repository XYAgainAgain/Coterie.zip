import { describe, it, expect, beforeEach } from 'vitest';
import {
  coterieState, blankCoterie, coterieDirtyFields, clearCoterieDirty, adjustCoterieStat,
  COTERIE_STAT_MIN, COTERIE_STAT_MAX,
} from '../state/coterie';

beforeEach(() => {
  coterieState.value = blankCoterie();
  clearCoterieDirty();
});

describe('adjustCoterieStat at the clamp', () => {
  it('is a no-op at the maximum: no dirty mark, no new stats ref', () => {
    coterieState.value = { ...coterieState.value, stats: { ...coterieState.value.stats, Clout: COTERIE_STAT_MAX } };
    const before = coterieState.value.stats;
    adjustCoterieStat('Clout', 1);
    expect(coterieState.value.stats).toBe(before);
    expect(coterieDirtyFields.value.size).toBe(0);
  });

  it('is a no-op at the minimum', () => {
    coterieState.value = { ...coterieState.value, stats: { ...coterieState.value.stats, Charm: COTERIE_STAT_MIN } };
    adjustCoterieStat('Charm', -1);
    expect(coterieState.value.stats.Charm).toBe(COTERIE_STAT_MIN);
    expect(coterieDirtyFields.value.size).toBe(0);
  });

  it('still clamps an overshooting step and marks it dirty', () => {
    coterieState.value = { ...coterieState.value, stats: { ...coterieState.value.stats, Claim: COTERIE_STAT_MAX - 1 } };
    adjustCoterieStat('Claim', 5);
    expect(coterieState.value.stats.Claim).toBe(COTERIE_STAT_MAX);
    expect([...coterieDirtyFields.value]).toEqual(['stats']);
  });
});
