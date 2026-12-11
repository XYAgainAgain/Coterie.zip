import { describe, it, expect } from 'vitest';
import {
  blankInitiative, addOpponent, renameOpponent, setOpponentTpr, removeOpponent,
  setTurnPosition, mergeLadder, nextTurn, prevTurn, coerceInitiative, opponentColor,
  resolveTurn, keepCurrent, BOTTOM_SLOT, MAX_TPR,
  type InitiativeState, type OpponentEntry, type TurnEntry, type PcLadderInput,
} from '../state/stInitiativeLogic';

const opp = (id: string, color = 0, name = id): OpponentEntry => ({ id, name, color });
const trn = (id: string, opponentId: string, slot: number): TurnEntry => ({ id, opponentId, slot });
const pc = (characterId: string, initiative: number | null, name = characterId): PcLadderInput => ({ characterId, name, initiative });
const state = (opponents: OpponentEntry[], turns: TurnEntry[], turn = 0, round = 1): InitiativeState => ({ opponents, turns, turn, round });
const keys = (rows: { key: string }[]) => rows.map(r => r.key);
const names = (rows: { name?: string }[]) => rows.map(r => r.name ?? '');

describe('mergeLadder (PC autosort + turn-entry slotting)', () => {
  it('sorts PCs by Initiative descending, unset scores sinking to the bottom (stable)', () => {
    const rows = mergeLadder([pc('a', 8), pc('b', 12), pc('c', null), pc('d', 8)], blankInitiative());
    expect(keys(rows)).toEqual(['pc:b', 'pc:a', 'pc:d', 'pc:c']);
  });

  it('slots turn entries between the sorted PCs by slot = PCs above (clamped to the PC count)', () => {
    const s = state([opp('x')], [trn('top', 'x', 0), trn('mid', 'x', 1), trn('bot', 'x', 9)]);
    const rows = mergeLadder([pc('a', 5), pc('b', 10)], s);
    expect(keys(rows)).toEqual(['npc:top', 'pc:b', 'npc:mid', 'pc:a', 'npc:bot']);
  });

  it('keeps same-slot turn entries in array order', () => {
    const s = state([opp('x')], [trn('t1', 'x', 0), trn('t2', 'x', 0)]);
    const rows = mergeLadder([pc('a', 5)], s);
    expect(keys(rows)).toEqual(['npc:t1', 'npc:t2', 'pc:a']);
  });

  it('a turn slot survives a PC re-sort (stays after the same number of PCs)', () => {
    const s = state([opp('x')], [trn('m', 'x', 1)]);
    expect(keys(mergeLadder([pc('a', 10), pc('b', 5)], s))).toEqual(['pc:a', 'npc:m', 'pc:b']);
    expect(keys(mergeLadder([pc('a', 4), pc('b', 9)], s))).toEqual(['pc:b', 'npc:m', 'pc:a']);
  });

  it('passes the PC accent through (neutral null when unset)', () => {
    const rows = mergeLadder([{ characterId: 'a', name: 'A', initiative: 5, accent: '#ff0000' }, pc('b', 3)], blankInitiative());
    const pcs = rows.filter(r => r.kind === 'pc') as Extract<typeof rows[number], { kind: 'pc' }>[];
    expect(pcs.map(r => r.accent)).toEqual(['#ff0000', null]);
  });
});

describe('turn-entry spawning, labels, and duplicate-name suffixing', () => {
  it('spawns TPR separate turn entries, numbered T1..TN in ladder order', () => {
    const s = addOpponent(blankInitiative(), 'Bad Guy', 3);
    const rows = mergeLadder([], s);
    expect(names(rows)).toEqual(['Bad Guy (T1)', 'Bad Guy (T2)', 'Bad Guy (T3)']);
  });

  it('omits the T-number for a single-turn opponent', () => {
    const s = addOpponent(blankInitiative(), 'Lone Wolf', 1);
    expect(names(mergeLadder([], s))).toEqual(['Lone Wolf']);
  });

  it('suffixes duplicate base names A/B (retroactively) and prefixes it before the turn', () => {
    let s = addOpponent(blankInitiative(), 'Bad Guy', 2);
    s = addOpponent(s, 'Bad Guy', 1);
    expect(names(mergeLadder([], s))).toEqual(['Bad Guy A (T1)', 'Bad Guy A (T2)', 'Bad Guy B']);
  });

  it('gives each opponent a distinct auto-assigned color, reused after removal', () => {
    let s = addOpponent(blankInitiative(), 'A', 1);
    s = addOpponent(s, 'B', 1);
    expect(s.opponents.map(o => o.color)).toEqual([0, 1]);
    s = removeOpponent(s, s.opponents[0].id);
    s = addOpponent(s, 'C', 1);
    expect(s.opponents.map(o => o.color).sort()).toEqual([0, 1]);
    const rows = mergeLadder([], s).filter(r => r.kind === 'npc') as Extract<ReturnType<typeof mergeLadder>[number], { kind: 'npc' }>[];
    expect(new Set(rows.map(r => r.color)).size).toBe(2);
  });

  it('opponentColor is deterministic and oklch', () => {
    expect(opponentColor(0)).toBe(opponentColor(0));
    expect(opponentColor(0)).not.toBe(opponentColor(1));
    expect(opponentColor(2).startsWith('oklch(')).toBe(true);
  });
});

describe('add / rename / TPR / remove opponents', () => {
  it('adds an opponent with a trimmed name and TPR turn entries at the bottom', () => {
    const out = addOpponent(blankInitiative(), '  Ghoul  ', 3);
    expect(out.opponents).toHaveLength(1);
    expect(out.opponents[0].name).toBe('Ghoul');
    expect(out.turns).toHaveLength(3);
    expect(out.turns.every(t => t.slot === BOTTOM_SLOT && t.opponentId === out.opponents[0].id)).toBe(true);
  });

  it('keeps a bottom opponent below a PC who joins later', () => {
    const s = addOpponent(blankInitiative(), 'Ghoul', 1);
    expect(keys(mergeLadder([pc('a', 10), pc('b', null)], s)).at(-1)).toBe('npc:' + s.turns[0].id);
  });

  it('floors a bad TPR to 1', () => {
    expect(addOpponent(blankInitiative(), 'x', 0).turns).toHaveLength(1);
  });

  it('caps TPR at MAX_TPR on add, on change, and in the legacy npcs migration', () => {
    const s = addOpponent(blankInitiative(), 'Swarm', 500);
    expect(s.turns).toHaveLength(MAX_TPR);
    expect(setOpponentTpr(s, s.opponents[0].id, MAX_TPR + 1)).toBe(s);
    const small = addOpponent(blankInitiative(), 'G', 2);
    expect(setOpponentTpr(small, small.opponents[0].id, 1e9).turns).toHaveLength(MAX_TPR);
    expect(coerceInitiative({ npcs: [{ id: 'n', name: 'N', tpr: 999, slot: 0 }] }).turns).toHaveLength(MAX_TPR);
    const saved = {
      opponents: [{ id: 'a', name: 'A', color: 0 }, { id: 'b', name: 'B', color: 1 }],
      turns: [
        ...Array.from({ length: MAX_TPR + 5 }, (_, i) => ({ id: `a${i}`, opponentId: 'a', slot: 0 })),
        { id: 'b0', opponentId: 'b', slot: 0 },
      ],
    };
    const out = coerceInitiative(saved);
    expect(out.turns.filter(t => t.opponentId === 'a').map(t => t.id)).toEqual(saved.turns.slice(0, MAX_TPR).map(t => t.id));
    expect(out.turns.filter(t => t.opponentId === 'b')).toHaveLength(1);
  });

  it('keeps the typed name (spaces, empty) in rawName while baseName trims and defaults', () => {
    const s = addOpponent(blankInitiative(), 'x', 1);
    const typed = renameOpponent(s, s.opponents[0].id, 'Big ');
    const row = mergeLadder([], typed)[0] as Extract<ReturnType<typeof mergeLadder>[number], { kind: 'npc' }>;
    expect([row.rawName, row.baseName]).toEqual(['Big ', 'Big']);
    const cleared = mergeLadder([], renameOpponent(s, s.opponents[0].id, ''))[0] as typeof row;
    expect([cleared.rawName, cleared.baseName]).toEqual(['', 'Opponent']);
  });

  it('renames the shared opponent (every turn row follows)', () => {
    const s = addOpponent(blankInitiative(), 'Old', 2);
    const out = renameOpponent(s, s.opponents[0].id, 'New');
    expect(names(mergeLadder([], out))).toEqual(['New (T1)', 'New (T2)']);
  });

  it('growing TPR appends new turns at the bottom, preserving surviving turn positions', () => {
    const pcs = [pc('a', 10)];
    let s = addOpponent(blankInitiative(), 'G', 1);
    s = { ...s, turns: s.turns.map(t => ({ ...t, slot: 0 })) };
    const id = s.opponents[0].id;
    expect(keys(mergeLadder(pcs, s))).toEqual(['npc:' + s.turns[0].id, 'pc:a']);
    s = setOpponentTpr(s, id, 3);
    const rows = mergeLadder(pcs, s);
    expect(rows[0].kind).toBe('npc');
    expect(rows[1].key).toBe('pc:a');
    expect(rows.slice(2).every(r => r.kind === 'npc')).toBe(true);
    expect(rows).toHaveLength(4);
  });

  it('shrinking TPR drops the highest T-numbers, keeping the earlier turns put', () => {
    let s = addOpponent(blankInitiative(), 'G', 3);
    const id = s.opponents[0].id;
    const firstTwo = s.turns.slice(0, 2).map(t => t.id);
    s = setOpponentTpr(s, id, 2);
    expect(s.turns.map(t => t.id)).toEqual(firstTwo);
  });

  it('TPR change is a no-op when the count is unchanged or the opponent is missing', () => {
    const s = addOpponent(blankInitiative(), 'G', 2);
    expect(setOpponentTpr(s, s.opponents[0].id, 2)).toBe(s);
    expect(setOpponentTpr(s, 'ghost', 5)).toBe(s);
  });

  it('removing an opponent drops it and all its turn entries; no-op by reference when missing', () => {
    let s = addOpponent(blankInitiative(), 'A', 2);
    s = addOpponent(s, 'B', 1);
    const aId = s.opponents[0].id;
    const out = removeOpponent(s, aId);
    expect(out.opponents.map(o => o.name)).toEqual(['B']);
    expect(out.turns.every(t => t.opponentId !== aId)).toBe(true);
    expect(removeOpponent(s, 'ghost')).toBe(s);
  });
});

describe('setTurnPosition (drag one turn entry within the merged ladder)', () => {
  const pcs = [pc('a', 10), pc('b', 5)];

  it('drops a turn entry to the very top (slot 0)', () => {
    const s = state([opp('x')], [trn('n', 'x', 2)]);
    expect(keys(mergeLadder(pcs, s))).toEqual(['pc:a', 'pc:b', 'npc:n']);
    const out = setTurnPosition(s, pcs, 'n', 0);
    expect(out.turns[0].slot).toBe(0);
    expect(keys(mergeLadder(pcs, out))).toEqual(['npc:n', 'pc:a', 'pc:b']);
  });

  it('drops between the two PCs (slot becomes 1)', () => {
    const s = state([opp('x')], [trn('n', 'x', 0)]);
    const out = setTurnPosition(s, pcs, 'n', 1);
    expect(out.turns[0].slot).toBe(1);
    expect(keys(mergeLadder(pcs, out))).toEqual(['pc:a', 'npc:n', 'pc:b']);
  });

  it('reorders two same-opponent turns relative to each other via array order', () => {
    const s = state([opp('x')], [trn('t1', 'x', 2), trn('t2', 'x', 2)]);
    expect(keys(mergeLadder(pcs, s))).toEqual(['pc:a', 'pc:b', 'npc:t1', 'npc:t2']);
    const out = setTurnPosition(s, pcs, 't2', 2);
    expect(keys(mergeLadder(pcs, out))).toEqual(['pc:a', 'pc:b', 'npc:t2', 'npc:t1']);
  });

  it('is a no-op for an unknown turn id', () => {
    const s = state([opp('x')], [trn('n', 'x', 0)]);
    expect(setTurnPosition(s, pcs, 'ghost', 0)).toBe(s);
  });

  it('leaves an untouched entry\'s slot alone while a PC is off the roster', () => {
    const s = state([opp('x'), opp('y')], [trn('x1', 'x', 1), trn('y1', 'y', BOTTOM_SLOT)]);
    const out = setTurnPosition(s, [pc('a', 10)], 'y1', 1);
    expect(out.turns.find(t => t.id === 'x1')?.slot).toBe(1);
    expect(keys(mergeLadder(pcs, out))).toEqual(['pc:a', 'npc:x1', 'pc:b', 'npc:y1']);
  });
});

describe('nextTurn / prevTurn over the merged count', () => {
  const empty = blankInitiative();
  it('advances within a round', () => {
    expect(nextTurn(state([], [], 0, 1), 3)).toMatchObject({ turn: 1, round: 1 });
  });
  it('wraps past the last row and increments the round', () => {
    expect(nextTurn(state([], [], 2, 1), 3)).toMatchObject({ turn: 0, round: 2 });
  });
  it('steps back within a round', () => {
    expect(prevTurn(state([], [], 1, 2), 3)).toMatchObject({ turn: 0, round: 2 });
  });
  it('wraps before the first row and rewinds the round (floored at 1)', () => {
    expect(prevTurn(state([], [], 0, 3), 3)).toMatchObject({ turn: 2, round: 2 });
    expect(prevTurn(state([], [], 0, 1), 3)).toMatchObject({ turn: 2, round: 1 });
  });
  it('is a no-op on an empty ladder', () => {
    expect(nextTurn(empty, 0)).toBe(empty);
    expect(prevTurn(empty, 0)).toBe(empty);
  });
});

describe('coerceInitiative', () => {
  it('returns a blank ladder for junk input', () => {
    expect(coerceInitiative(null)).toEqual({ opponents: [], turns: [], turn: 0, round: 1 });
    expect(coerceInitiative('nope')).toEqual({ opponents: [], turns: [], turn: 0, round: 1 });
  });

  it('reads a well-formed opponents/turns doc through, dropping id-less and orphaned rows', () => {
    const out = coerceInitiative({
      opponents: [{ id: 'a', name: 'Ghoul', color: 1 }, { name: 'no id', color: 0 }],
      turns: [{ id: 't1', opponentId: 'a', slot: 1 }, { id: 't2', opponentId: 'ghost', slot: 0 }, { id: '', opponentId: 'a', slot: 0 }],
      turn: 5, round: -2,
    });
    expect(out.opponents).toEqual([{ id: 'a', name: 'Ghoul', color: 1 }]);
    expect(out.turns).toEqual([{ id: 't1', opponentId: 'a', slot: 1 }]);
    expect(out).toMatchObject({ turn: 5, round: 1 });
  });

  it('is idempotent on its own output', () => {
    let s = addOpponent(blankInitiative(), 'Bad Guy', 3);
    s = addOpponent(s, 'Bad Guy', 1);
    const once = coerceInitiative(JSON.parse(JSON.stringify(s)));
    const twice = coerceInitiative(JSON.parse(JSON.stringify(once)));
    expect(twice).toEqual(once);
  });

  it('synthesizes a turn entry for an opponent that lost all of them', () => {
    const out = coerceInitiative({ opponents: [{ id: 'a', name: 'A', color: 0 }], turns: [] });
    expect(out.turns).toHaveLength(1);
    expect(out.turns[0].opponentId).toBe('a');
  });

  it('migrates the {npcs:[{id,name,tpr,slot}]} model: one opponent, TPR turn entries at its old slot', () => {
    const out = coerceInitiative({
      npcs: [{ id: 'a', name: 'Ghoul', tpr: 3, slot: 1 }, { id: 'b', name: 'Mook', tpr: 1, slot: 0 }],
      turn: 2, round: 4,
    });
    expect(out.opponents).toEqual([{ id: 'a', name: 'Ghoul', color: 0 }, { id: 'b', name: 'Mook', color: 1 }]);
    expect(out.turns.filter(t => t.opponentId === 'a')).toHaveLength(3);
    expect(out.turns.filter(t => t.opponentId === 'a').every(t => t.slot === 1)).toBe(true);
    expect(out.turns.filter(t => t.opponentId === 'b')).toHaveLength(1);
    expect(out).toMatchObject({ turn: 2, round: 4 });
  });

  it('derives the same turn ids from a legacy doc on every read, so two devices merge one copy', () => {
    const raw = { npcs: [{ id: 'a', name: 'Ghoul', tpr: 2, slot: 1 }] };
    const ids = coerceInitiative(raw).turns.map(t => t.id);
    expect(coerceInitiative(raw).turns.map(t => t.id)).toEqual(ids);
    expect(new Set(ids).size).toBe(2);
    expect(coerceInitiative({ entries: [{ id: 'x', name: 'Moe' }] }).turns.map(t => t.id))
      .toEqual(coerceInitiative({ entries: [{ id: 'x', name: 'Moe' }] }).turns.map(t => t.id));
    const bare = { opponents: [{ id: 'a', name: 'A', color: 0 }], turns: [] };
    expect(coerceInitiative(bare).turns).toEqual(coerceInitiative(bare).turns);
  });

  it('migrates the oldest {entries} model into single-turn opponents', () => {
    const out = coerceInitiative({ entries: [{ id: 'x', name: 'Moe', value: 12 }, { id: 'y', name: 'Lor', value: 9 }], round: 2 });
    expect(out.opponents.map(o => o.name)).toEqual(['Moe', 'Lor']);
    expect(out.turns).toHaveLength(2);
    expect(out.round).toBe(2);
  });
});

describe('highlight follows the combatant', () => {
  const pcs = [pc('a', 10), pc('b', 5)];
  // ladder: x1(slot0), a, y1(slot1), b
  const base = () => state([opp('x'), opp('y')], [trn('x1', 'x', 0), trn('y1', 'y', 1)]);
  const ladderKeys = (s: InitiativeState) => keys(mergeLadder(pcs, s));

  it('removing an opponent above the current turn keeps the same combatant highlighted', () => {
    const prev = { ...base(), turn: 2, current: 'npc:y1' };
    const next = keepCurrent(prev, removeOpponent(prev, 'x'), pcs);
    const k = ladderKeys(next);
    expect(k[resolveTurn(next, k.length, k)]).toBe('npc:y1');
    expect(next.turn).toBe(1);
  });

  it('removing the current opponent lands on the row that takes its place', () => {
    const prev = { ...base(), turn: 2, current: 'npc:y1' };
    const next = keepCurrent(prev, removeOpponent(prev, 'y'), pcs);
    expect(next.current).toBe('pc:b');
  });

  it('dragging a turn entry past the current row does not move the highlight', () => {
    const prev = { ...base(), turn: 1, current: 'pc:a' };
    const next = keepCurrent(prev, setTurnPosition(prev, pcs, 'x1', 3), pcs);
    expect(next.current).toBe('pc:a');
    expect(next.turn).toBe(ladderKeys(next).indexOf('pc:a'));
  });

  it('a PC re-sort moves the index but not the highlighted combatant', () => {
    const s = { ...base(), turn: 1, current: 'pc:a' };
    const resorted = [pc('a', 1), pc('b', 5)];
    const k = keys(mergeLadder(resorted, s));
    expect(k[resolveTurn(s, k.length, k)]).toBe('pc:a');
  });

  it('Prev after the ladder shrinks steps down immediately from the clamped position', () => {
    const shrunk = { ...state([], []), turn: 9 };
    expect(prevTurn(shrunk, 3).turn).toBe(1);
    expect(nextTurn(shrunk, 3)).toMatchObject({ turn: 0, round: 2 });
  });

  it('Next and Prev step from the current key and record the new one', () => {
    const s = { ...base(), turn: 0, current: 'pc:a' };
    const k = ladderKeys(s);
    expect(nextTurn(s, k.length, k).current).toBe('npc:y1');
    expect(prevTurn(s, k.length, k).current).toBe('npc:x1');
  });

  it('coerceInitiative keeps a string current and drops anything else', () => {
    expect(coerceInitiative({ opponents: [], turns: [], current: 'pc:a' }).current).toBe('pc:a');
    expect('current' in coerceInitiative({ opponents: [], turns: [], current: 4 })).toBe(false);
  });
});
