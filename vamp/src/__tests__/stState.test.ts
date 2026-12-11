import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  blankStState, coerceStState, shouldCommitStWrite, noteTitle, tilelessNotes, LEGACY_NOTE_ID, ST_GRID_VERSION,
  stJson, stServerBaseline, stMigrationKeys, stDirtyKeys, stMergeKey, mergeStState, type StNote, type StTile, type StState,
} from '../state/stStateLogic';
import { debounce } from '../utils/debounce';

/* No row migration */
const V2 = { gridVersion: 2 };
const BLANK_EXTRAS = { initiative: { opponents: [], turns: [], turn: 0, round: 1 }, clocks: [], stRollMode: 'public' };

describe('coerceStState', () => {
  it('returns a blank state (current grid version) for null/undefined/empty', () => {
    const blank = { layout: [], notes: [], ...BLANK_EXTRAS, gridVersion: ST_GRID_VERSION, theme: null };
    expect(coerceStState(null)).toEqual(blank);
    expect(coerceStState(undefined)).toEqual(blank);
    expect(coerceStState({})).toEqual(blank);
  });

  it('reads a well-formed v2 doc through', () => {
    const doc = {
      ...V2,
      layout: [{ id: 'haven', col: 0, row: 0, colSpan: 4, rowSpan: 2 }],
      notes: [{ id: 'n1', text: 'watch the Sheriff' }],
    };
    expect(coerceStState(doc)).toEqual({
      layout: doc.layout, notes: doc.notes, ...BLANK_EXTRAS, gridVersion: ST_GRID_VERSION, theme: null,
    });
  });

  it('drops tiles without an id and backfills missing spans', () => {
    const out = coerceStState({
      ...V2,
      layout: [
        { col: 1, row: 1 },
        { id: 'haven', col: 2, row: 3 },
      ],
    });
    expect(out.layout).toEqual([{ id: 'haven', col: 2, row: 3, colSpan: 1, rowSpan: 1 }]);
  });

  it('coerces malformed numbers and clamps spans to at least 1', () => {
    const out = coerceStState({
      ...V2,
      layout: [{ id: 'x', col: '3', row: null, colSpan: 0, rowSpan: -5 }],
    });
    expect(out.layout[0]).toEqual({ id: 'x', col: 0, row: 0, colSpan: 1, rowSpan: 1 });
  });

  it('ignores a non-array layout and a non-string, non-array notes field', () => {
    expect(coerceStState({ ...V2, layout: 'nope', notes: 42 }))
      .toEqual({ layout: [], notes: [], ...BLANK_EXTRAS, gridVersion: ST_GRID_VERSION, theme: null });
  });

  it('coerces the ST roll mode, defaulting anything unknown to public', () => {
    expect(coerceStState({ ...V2, stRollMode: 'secret' }).stRollMode).toBe('secret');
    expect(coerceStState({ ...V2, stRollMode: 'hidden' }).stRollMode).toBe('hidden');
    expect(coerceStState({ ...V2, stRollMode: 'nonsense' }).stRollMode).toBe('public');
    expect(coerceStState({ ...V2 }).stRollMode).toBe('public');
  });

  it('blankStState is a fresh object each call', () => {
    expect(blankStState()).not.toBe(blankStState());
  });
});

describe('minimize flag coercion', () => {
  it('keeps min only when strictly true', () => {
    const out = coerceStState({
      ...V2,
      layout: [
        { id: 'prompts', col: 1, row: 1, colSpan: 4, rowSpan: 2, min: true },
        { id: 'haven', col: 5, row: 1, colSpan: 4, rowSpan: 2, min: false },
        { id: 'clocks', col: 1, row: 3, colSpan: 8, rowSpan: 2, min: 'yes' },
      ],
    });
    expect(out.layout[0]).toEqual({ id: 'prompts', col: 1, row: 1, colSpan: 4, rowSpan: 2, min: true });
    expect(out.layout[1]).toEqual({ id: 'haven', col: 5, row: 1, colSpan: 4, rowSpan: 2 });
    expect(out.layout[2]).toEqual({ id: 'clocks', col: 1, row: 3, colSpan: 8, rowSpan: 2 });
  });
});

describe('theme coercion', () => {
  it('drops a theme with no valid base or accent', () => {
    expect(coerceStState({ ...V2, theme: { accent: '#fff' } }).theme).toBeNull();
    expect(coerceStState({ ...V2, theme: { base: 'chartreuse', accent: '#fff' } }).theme).toBeNull();
    expect(coerceStState({ ...V2, theme: { base: 'night' } }).theme).toBeNull();
    expect(coerceStState({ ...V2, theme: 'nope' }).theme).toBeNull();
  });

  it('reads a valid theme through and defaults a missing eyeAnim', () => {
    const out = coerceStState({ ...V2, theme: { base: 'abyss', accent: '#A88BFF' } });
    expect(out.theme).toEqual({ base: 'abyss', accent: '#A88BFF', eyeAnim: 'heartbeat' });
  });

  it('carries the optional theme fields when present and well-typed', () => {
    const out = coerceStState({
      ...V2,
      theme: { base: 'sunset', accent: '#E84545', accent2: '#2B2E4A', accentB: false, eyeAnim: 'glow', diceFont: 'Sinistre, fantasy', diceMetalness: 0.5 },
    });
    expect(out.theme).toEqual({
      base: 'sunset', accent: '#E84545', accent2: '#2B2E4A', accentB: false, eyeAnim: 'glow', diceFont: 'Sinistre, fantasy', diceMetalness: 0.5,
    });
  });
});

describe('row-grid migration (v1 9rem -> v2 4.5rem)', () => {
  it('doubles spans and remaps anchors for a legacy (versionless) doc', () => {
    const out = coerceStState({
      layout: [
        { id: 'prompts', col: 1, row: 1, colSpan: 4, rowSpan: 2 },
        { id: 'clocks', col: 1, row: 2, colSpan: 8, rowSpan: 1 },
      ],
    });
    expect(out.gridVersion).toBe(ST_GRID_VERSION);
    expect(out.layout[0]).toMatchObject({ row: 1, rowSpan: 4 });
    expect(out.layout[1]).toMatchObject({ row: 3, rowSpan: 2 });
    expect(out.layout[0].col).toBe(1);
    expect(out.layout[1].colSpan).toBe(8);
  });

  it('leaves a v2 doc rows alone', () => {
    const out = coerceStState({ ...V2, layout: [{ id: 'notes', col: 2, row: 3, colSpan: 4, rowSpan: 2 }] });
    expect(out.layout[0]).toMatchObject({ row: 3, rowSpan: 2 });
  });
});

describe('notes migration (legacy string -> note list)', () => {
  it('migrates a non-empty legacy string into one note, and renames the singleton tile', () => {
    const out = coerceStState({
      layout: [{ id: 'notes', col: 1, row: 1, colSpan: 4, rowSpan: 4 }],
      notes: 'watch the Sheriff',
    });
    expect(out.notes).toEqual([{ id: LEGACY_NOTE_ID, text: 'watch the Sheriff' }]);
    expect(out.layout[0].id).toBe(`notes:${LEGACY_NOTE_ID}`);
  });

  it('drops an empty legacy string to no notes when no notes tile references it', () => {
    expect(coerceStState({ ...V2, notes: '' }).notes).toEqual([]);
    expect(coerceStState({ ...V2, notes: '   ' }).notes).toEqual([]);
  });

  it('backfills an empty legacy note when a migrated notes tile would otherwise dangle', () => {
    const out = coerceStState({ ...V2, layout: [{ id: 'notes', col: 1, row: 1, colSpan: 4, rowSpan: 2 }], notes: '' });
    expect(out.layout[0].id).toBe(`notes:${LEGACY_NOTE_ID}`);
    expect(out.notes).toEqual([{ id: LEGACY_NOTE_ID, text: '' }]);
  });

  it('is idempotent: re-coercing an already-migrated doc is a fixed point', () => {
    const once = coerceStState({ layout: [{ id: 'notes', col: 1, row: 1, colSpan: 4, rowSpan: 2 }], notes: 'plans' });
    const twice = coerceStState(once as unknown as Record<string, unknown>);
    expect(twice).toEqual(once);
  });

  it('coerces a note list through, dropping malformed entries', () => {
    const out = coerceStState({ ...V2, notes: [{ id: 'a', text: 'x' }, { text: 'no id' }, null, { id: 'b', text: '' }] });
    expect(out.notes).toEqual([{ id: 'a', text: 'x' }, { id: 'b', text: '' }]);
  });
});

describe('tilelessNotes (reopen list for closed notes)', () => {
  const notes: StNote[] = [
    { id: 'a', text: '# The Sheriff\nnotes' },
    { id: 'b', text: 'no heading, just prose' },
    { id: 'c', text: '## Safehouse' },
  ];
  const tile = (id: string): StTile => ({ id, col: 1, row: 1, colSpan: 4, rowSpan: 2 });

  it('lists only notes with no open tile, titled by their first heading (else "ST Notes")', () => {
    const layout = [tile('notes:a'), tile('haven')];
    expect(tilelessNotes(notes, layout)).toEqual([
      { id: 'b', title: 'ST Notes' },
      { id: 'c', title: 'Safehouse' },
    ]);
  });

  it('is empty when every note has a tile', () => {
    const layout = [tile('notes:a'), tile('notes:b'), tile('notes:c')];
    expect(tilelessNotes(notes, layout)).toEqual([]);
  });
});

describe('noteTitle (tile title from first heading)', () => {
  it('takes the first markdown heading of any level', () => {
    expect(noteTitle('# The Sheriff')).toBe('The Sheriff');
    expect(noteTitle('### Small heading')).toBe('Small heading');
    expect(noteTitle('intro line\n## Second line is the heading')).toBe('Second line is the heading');
  });
  it('trims trailing closing hashes and surrounding space', () => {
    expect(noteTitle('##  Padded  ##')).toBe('Padded');
  });
  it('returns empty when there is no heading (caller falls back to "ST Notes")', () => {
    expect(noteTitle('just a paragraph, no heading here')).toBe('');
    expect(noteTitle('not a heading #inline')).toBe('');
    expect(noteTitle('')).toBe('');
  });
});

describe('clock coercion (ST-private clocks)', () => {
  it('reads valid clocks through and clamps fill into segment range', () => {
    const out = coerceStState({ ...V2, clocks: [
      { id: 'c1', name: 'Heat', segments: 6, filled: 3, condition: 'rising' },
      { id: 'c2', name: 'Over', segments: 4, filled: 99 },
    ] });
    expect(out.clocks).toEqual([
      { id: 'c1', name: 'Heat', segments: 6, filled: 3, condition: 'rising' },
      { id: 'c2', name: 'Over', segments: 4, filled: 4 },
    ]);
  });
  it('defaults bad segments to 4 and drops entries with no id', () => {
    const out = coerceStState({ ...V2, clocks: [
      { id: 'c1', name: 'Weird', segments: 5, filled: -2 },
      { name: 'no id', segments: 4, filled: 1 },
    ] });
    expect(out.clocks).toEqual([{ id: 'c1', name: 'Weird', segments: 4, filled: 0 }]);
  });
  it('yields no clocks for a missing or non-array field', () => {
    expect(coerceStState({ ...V2 }).clocks).toEqual([]);
    expect(coerceStState({ ...V2, clocks: 'nope' }).clocks).toEqual([]);
  });
});

describe('shouldCommitStWrite (stale-switch guard)', () => {
  it('commits when the intended code is still active', () => {
    expect(shouldCommitStWrite('77SZB', '77SZB')).toBe(true);
  });
  it('drops a write whose Coterie was switched away from', () => {
    expect(shouldCommitStWrite('77SZB', 'ABCDE')).toBe(false);
  });
  it('never commits with no active dashboard', () => {
    expect(shouldCommitStWrite('77SZB', null)).toBe(false);
    expect(shouldCommitStWrite(null, null)).toBe(false);
  });
});

describe('debounced write + guard', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('coalesces rapid edits and only the last scheduled code fires', () => {
    const commits: string[] = [];
    let active: string | null = 'A';
    const save = debounce((code: string) => {
      if (shouldCommitStWrite(code, active)) commits.push(code);
    }, 3000);

    save('A');
    save('A');
    vi.advanceTimersByTime(3000);
    expect(commits).toEqual(['A']);

    save('A');
    active = 'B';
    vi.advanceTimersByTime(3000);
    expect(commits).toEqual(['A']);
  });
});

describe('two-device merge', () => {
  const tile = (id: string): StTile => ({ id, col: 1, row: 1, colSpan: 2, rowSpan: 2 });
  const withNotes = (...ids: string[]): StState => ({
    ...blankStState(), notes: ids.map(id => ({ id, text: id })), layout: ids.map(id => tile(`notes:${id}`)),
  });

  it('a clean key takes the remote, and notes and tiles merge per id', () => {
    const base = withNotes('a');
    const local = withNotes('a', 'mine');
    const remote = { ...withNotes('a', 'theirs'), stRollMode: 'secret' as const };
    const json = stJson(base);
    const { merged, changed } = mergeStState(local, remote, k => json[k]);
    expect(changed).toBe(true);
    expect(merged.notes.map(n => n.id)).toEqual(['a', 'mine', 'theirs']);
    expect(merged.layout.map(t => t.id)).toEqual(['notes:a', 'notes:mine', 'notes:theirs']);
    expect(merged.stRollMode).toBe('secret');
  });

  it('a dirty scalar keeps the local edit', () => {
    const json = stJson(blankStState());
    const local = { ...blankStState(), stRollMode: 'hidden' as const };
    const remote = { ...blankStState(), stRollMode: 'secret' as const };
    expect(mergeStState(local, remote, k => json[k]).merged.stRollMode).toBe('hidden');
  });

  it('a note open in an editor and its tile survive a remote delete', () => {
    const base = withNotes('a', 'open');
    const json = stJson(base);
    const out = mergeStState(base, withNotes('a'), k => json[k], new Set(['open']));
    expect(out.merged.notes.map(n => n.id)).toEqual(['a', 'open']);
    expect(out.merged.layout.map(t => t.id)).toEqual(['notes:a', 'notes:open']);
    expect(mergeStState(base, withNotes('a'), k => json[k]).merged.notes.map(n => n.id)).toEqual(['a']);
  });

  it('initiative changed on both sides merges opponents and turns by id', () => {
    const opp = (id: string) => ({ id, name: id, color: 0 });
    const turn = (id: string, opponentId: string) => ({ id, opponentId, slot: 1 });
    const base = { opponents: [opp('o1')], turns: [turn('t1', 'o1')], turn: 0, round: 1 };
    const local = { ...base, opponents: [opp('o1'), opp('o2')], turns: [turn('t1', 'o1'), turn('t2', 'o2')], round: 2 };
    const remote = { ...base, opponents: [opp('o3')], turns: [turn('t3', 'o3')] };
    const out = stMergeKey('initiative', local, remote, JSON.stringify(base)) as typeof local;
    expect(out.opponents.map(o => o.id)).toEqual(['o2', 'o3']);
    expect(out.turns.map(t => t.id)).toEqual(['t2', 't3']);
    expect(out.round).toBe(2);
  });

  it('the turn pointer takes the side that moved it, per field', () => {
    const opp = (id: string, name = id) => ({ id, name, color: 0 });
    const turn = (id: string, opponentId: string) => ({ id, opponentId, slot: 1 });
    const base = { opponents: [opp('o1')], turns: [turn('t1', 'o1')], turn: 0, round: 1, current: 'pc:a' };
    const advanced = { ...base, turn: 1, round: 2, current: 'npc:t1' };
    const renamed = { ...base, opponents: [opp('o1', 'Ghoul')] };
    const out = stMergeKey('initiative', renamed, advanced, JSON.stringify(base)) as typeof base;
    expect(out).toMatchObject({ turn: 1, round: 2, current: 'npc:t1' });
    expect(out.opponents[0].name).toBe('Ghoul');
    const both = stMergeKey('initiative', { ...renamed, round: 5 }, advanced, JSON.stringify(base)) as typeof base;
    expect(both).toMatchObject({ turn: 1, round: 5, current: 'npc:t1' });
  });

  it('a doc stored in an older format keeps a normalized baseline and flags the keys to write back', () => {
    const raw = { gridVersion: 1, layout: [tile('haven')], notes: 'old string' };
    expect(stMigrationKeys(raw)).toEqual(['layout', 'notes']);
    expect(stMigrationKeys({ ...V2, initiative: { npcs: [{ id: 'n', name: 'N', tpr: 1, slot: 0 }] } })).toEqual(['initiative']);
    expect(stMigrationKeys({ ...V2, initiative: { opponents: [], turns: [] } })).toEqual([]);
    expect(stMigrationKeys({ ...V2 })).toEqual([]);
    expect(stMigrationKeys(null)).toEqual([]);
    const base = stServerBaseline(raw);
    expect(stDirtyKeys(coerceStState(raw), base)).toEqual([]);
    expect(stServerBaseline(null)).toEqual(stJson(blankStState()));
  });

  it('a stale device merges against the normalized baseline of a legacy doc instead of winning outright', () => {
    const raw = { gridVersion: 2, notes: 'old string' };
    const json = stServerBaseline(raw);
    const local = coerceStState(raw);
    const remote: StState = { ...local, notes: [...local.notes, { id: 'new', text: 'from the other device' }] };
    expect(mergeStState(local, remote, k => json[k]).merged.notes.map(n => n.id)).toEqual(['legacy', 'new']);
  });
});
