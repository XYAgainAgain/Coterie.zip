import { describe, it, expect, beforeEach } from 'vitest';
import {
  coterieState, blankCoterie, coterieDirtyFields, markCoterieDirty, clearCoterieDirty,
  setCoterieType, setHavenDescription, setHavenPicks, adjustCoterieStat, mergeCoterieStats, changedCoterieStats, settleCoterieStats, pinStats,
} from '../state/coterie';

beforeEach(() => {
  coterieState.value = blankCoterie();
  clearCoterieDirty();
});

describe('per-field dirty set', () => {
  it('marks and clears individual fields without touching the rest', () => {
    markCoterieDirty('stats', 'havenDescription');
    clearCoterieDirty(['stats']);
    expect([...coterieDirtyFields.value]).toEqual(['havenDescription']);
  });

  it('clears everything with no args', () => {
    markCoterieDirty('typeName', 'stats', 'havenPositives');
    clearCoterieDirty();
    expect(coterieDirtyFields.value.size).toBe(0);
  });

  it('replaces the set object on change (signal subscribers must re-run)', () => {
    const before = coterieDirtyFields.value;
    markCoterieDirty('stats');
    expect(coterieDirtyFields.value).not.toBe(before);
  });
});

describe('mutators mark exactly the fields they touch', () => {
  it('adjustCoterieStat dirties stats only, replacing the stats ref', () => {
    const statsBefore = coterieState.value.stats;
    adjustCoterieStat('Clout', 1);
    expect([...coterieDirtyFields.value]).toEqual(['stats']);
    /* saveCoterie's guard-clear detects mid-write edits by ref replacement */
    expect(coterieState.value.stats).not.toBe(statsBefore);
    expect(coterieState.value.stats.Clout).toBe(1);
  });

  it('setHavenDescription dirties havenDescription only', () => {
    setHavenDescription('A crumbling brownstone.');
    expect([...coterieDirtyFields.value]).toEqual(['havenDescription']);
  });

  it('setHavenPicks dirties both haven pick fields', () => {
    setHavenPicks(['Hidden'], ['Creepy']);
    expect([...coterieDirtyFields.value].sort()).toEqual(['havenNegatives', 'havenPositives']);
  });

  it('setCoterieType dirties typeName and stats together', () => {
    setCoterieType('Nomads', { Clout: 1, Cohesion: 0, Charm: 0, Claim: -1, Currency: 0 });
    expect([...coterieDirtyFields.value].sort()).toEqual(['stats', 'typeName']);
  });
});

describe('per-stat merge', () => {
  const base = { Clout: 0, Cohesion: 0, Charm: 0, Claim: 0, Currency: 0 };
  it('keeps local edits and takes the remote for the rest', () => {
    const local = { ...base, Clout: 2 };
    expect(mergeCoterieStats(local, { ...base, Charm: -1 }, base)).toEqual({ ...base, Clout: 2, Charm: -1 });
    expect(mergeCoterieStats(local, { ...base, Clout: 1 }, base)).toEqual({ ...base, Clout: 2 });
  });
  it('returns the same object when nothing changes', () => {
    const local = { ...base, Clout: 2 };
    expect(mergeCoterieStats(local, base, base)).toBe(local);
  });
  it('sends only the changed stats', () => {
    expect(changedCoterieStats({ ...base, Clout: 2, Claim: 1 }, base)).toEqual({ Clout: 2, Claim: 1 });
    expect(changedCoterieStats(base, base)).toEqual({});
  });
  it('keeps an edit back to the old value made during a save, whichever lands first', () => {
    const sent = { Clout: 1 };
    const echo = { ...base, Clout: 1, Charm: -1 };
    const echoFirst = settleCoterieStats(base, base, sent, echo, true);
    expect(echoFirst.stats).toEqual({ ...base, Charm: -1 });
    expect(changedCoterieStats(echoFirst.stats, echoFirst.base)).toEqual({ Clout: 0 });
    const ackFirst = settleCoterieStats(base, base, sent, null, true);
    expect(ackFirst.base.Clout).toBe(1);
    expect(mergeCoterieStats(base, echo, ackFirst.base)).toEqual({ ...base, Charm: -1 });
  });
  it('keeps an undo made during a save when the held snapshot predates the commit', () => {
    const sent = { Clout: 1 };
    const before = { ...base, Cohesion: 2 };
    const out = settleCoterieStats(base, base, sent, pinStats(before, sent), true);
    expect(out.stats).toEqual({ ...base, Cohesion: 2 });
    expect(out.base.Clout).toBe(1);
    expect(changedCoterieStats(out.stats, out.base)).toEqual({ Clout: 0 });
    expect(pinStats(before, null)).toBe(before);
  });
  it('keeps the unsent edit after a failed save, and takes the rest from a held snapshot', () => {
    const local = { ...base, Clout: 1 };
    const out = settleCoterieStats(local, base, { Clout: 1 }, { ...base, Charm: 2 }, false);
    expect(out.stats).toEqual({ ...base, Clout: 1, Charm: 2 });
    expect(changedCoterieStats(out.stats, out.base)).toEqual({ Clout: 1 });
  });
});
