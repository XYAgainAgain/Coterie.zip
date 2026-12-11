import { describe, it, expect, vi } from 'vitest';
import {
  parentJson, stableJson, dirtyKeys, notesDirty, isPending, mergeRemote, mergeRemoteNotes, ackPush, ackCommit, ackItemsKey, migrateSyncMeta,
  adoptLegacy, onceTimer, mergeById, parentNotesChoice, type KeyJson,
} from '../state/charSync';

type Sheet = { name: string; hunger: number; harm: { superficial: number; aggravated: number }; notes: string[] };
const cloud: Sheet = { name: 'Ana', hunger: 1, harm: { superficial: 0, aggravated: 0 }, notes: ['n'] };

function device(state: Sheet = cloud) {
  return { state: { ...state }, baseline: parentJson(state) as KeyJson, notesBaseline: stableJson(state.notes) as string | undefined };
}
function sendDiff(d: ReturnType<typeof device>) {
  const keys = dirtyKeys(d.state, d.baseline);
  const sent: KeyJson = {};
  for (const k of keys) sent[k] = stableJson((d.state as Record<string, unknown>)[k]);
  return { keys, sent, atSend: d.baseline };
}
function ack(d: ReturnType<typeof device>, push: ReturnType<typeof sendDiff>) {
  d.baseline = ackPush(d.baseline, push.sent, push.atSend);
}
function snapshot(d: ReturnType<typeof device>, remote: Sheet) {
  const m = mergeRemote(d.state, remote, d.baseline);
  d.state = m.merged;
  d.baseline = m.baseline;
}
const pending = (d: ReturnType<typeof device>) => isPending(d.state, d);

describe('character sync model', () => {
  it('a remote-only edit lands and never rides the local push (finding 2)', () => {
    const a = device();
    a.state.hunger = 2;
    snapshot(a, { ...cloud, harm: { superficial: 3, aggravated: 0 } });
    expect(a.state).toMatchObject({ hunger: 2, harm: { superficial: 3 } });
    expect(dirtyKeys(a.state, a.baseline)).toEqual(['hunger']);
  });

  it('undoing a refused edit leaves nothing to retry (finding 3)', () => {
    const a = device();
    a.state.hunger = 2;
    sendDiff(a);
    a.state.hunger = 1;
    expect(dirtyKeys(a.state, a.baseline)).toEqual([]);
    expect(pending(a)).toBe(false);
  });

  it('a retry derives its diff from the live sheet, not the row the autosave has yet to update', () => {
    const a = device();
    const row = { ...a.state, hunger: 2 };
    const live = { ...row, hunger: 1 };
    expect(dirtyKeys(row, a.baseline)).toEqual(['hunger']);
    expect(dirtyKeys(live, a.baseline)).toEqual([]);
  });

  it('an undo made while a write is out survives the confirming snapshot (finding 4)', () => {
    const a = device();
    a.state.hunger = 2;
    a.state.notes = ['n', 'new'];
    const push = sendDiff(a);
    const echo = { ...cloud, hunger: 2 };
    a.state.hunger = 1;
    /* A snapshot that arrives mid-flight is held and applied after the ack */
    ack(a, push);
    snapshot(a, echo);
    expect(a.state.hunger).toBe(1);
    expect(dirtyKeys(a.state, a.baseline)).toEqual(['hunger']);
    expect(notesDirty(a.state.notes, a.notesBaseline)).toBe(true);
  });

  it('a late ack never rolls back a baseline a newer snapshot moved', () => {
    const a = device();
    a.state.hunger = 2;
    const push = sendDiff(a);
    snapshot(a, { ...cloud, hunger: 4 });
    ack(a, push);
    expect(JSON.parse(a.baseline.hunger)).toBe(4);
  });

  it('a duplicate save sends the same diff once and the ack clears it (finding 6)', () => {
    const a = device();
    a.state = { ...a.state, hunger: 3 };
    const first = sendDiff(a);
    const second = sendDiff(a);
    expect(second.keys).toEqual(first.keys);
    ack(a, first);
    expect(pending(a)).toBe(false);
  });

  it('a pending sheet edit never carries the Notebook (finding b)', () => {
    const a = device();
    a.state.hunger = 2;
    expect(dirtyKeys(a.state, a.baseline)).toEqual(['hunger']);
    expect(notesDirty(a.state.notes, a.notesBaseline)).toBe(false);
    expect(dirtyKeys({ ...a.state, notes: ['other'] }, a.baseline)).not.toContain('notes');
  });

  it('a clean Notebook takes the cloud copy; an edited one keeps the local copy', () => {
    expect(mergeRemoteNotes(['n'], ['cloud'], stableJson(['n']))).toMatchObject({ notes: ['cloud'], changed: true });
    expect(mergeRemoteNotes(['mine'], ['cloud'], stableJson(['n']))).toMatchObject({ notes: ['mine'], changed: false });
    expect(mergeRemoteNotes(['mine'], ['cloud'], undefined).notes).toEqual(['mine']);
  });

  it('a push ack takes the copy the transaction left, merging an edit made meanwhile against what was sent', () => {
    type Inv = { hunger: number; items: Array<{ id: string; qty: number }>; notes: string[] };
    const base: Inv = { hunger: 1, items: [{ id: 'x', qty: 1 }], notes: [] };
    const atSend = parentJson(base);
    const sent: Inv = { ...base, items: [...base.items, { id: 'rope', qty: 1 }] };
    const after: Inv = { ...sent, hunger: 2, items: [...sent.items, { id: 'gift', qty: 1 }] };
    const local: Inv = { ...sent, items: [{ id: 'x', qty: 5 }, { id: 'rope', qty: 1 }] };
    const m = ackCommit(local, after, parentJson(sent), atSend, atSend);
    expect(m.merged).toMatchObject({ hunger: 2, items: [{ id: 'x', qty: 5 }, { id: 'rope', qty: 1 }, { id: 'gift', qty: 1 }] });
    expect(dirtyKeys(m.merged, m.baseline)).toEqual(['items']);
    const moved = { ...atSend, hunger: stableJson(7) };
    expect(ackCommit(local, after, parentJson(sent), moved, atSend).merged.hunger).toBe(1);
  });

  it('an echo with reordered nested keys changes nothing', () => {
    const a = device();
    snapshot(a, { ...cloud, harm: { aggravated: 0, superficial: 0 } });
    expect(pending(a)).toBe(false);
  });
});

describe('id-keyed arrays', () => {
  const x = { id: 'x', qty: 1 };
  const y = { id: 'y', qty: 1 };
  const gift = { id: 'gift', qty: 1 };
  const base = [x, y];
  it.each([
    ['an addition on either side stays', [x, y, { id: 'l' }], [x, y, gift], [x, y, { id: 'l' }, gift]],
    ['a removal against an unchanged element goes', [y], [x, y], [y]],
    ['a removal on both sides goes', [y], [y], [y]],
    ['a one-sided change wins', [{ ...x, qty: 2 }, y], [x, { ...y, qty: 3 }], [{ ...x, qty: 2 }, { ...y, qty: 3 }]],
    ['a change on both sides keeps local', [{ ...x, qty: 2 }, y], [{ ...x, qty: 5 }, y], [{ ...x, qty: 2 }, y]],
    ['a remote change survives a local removal', [y], [{ ...x, qty: 4 }, y], [y, { ...x, qty: 4 }]],
    ['a local change survives a remote removal', [{ ...x, qty: 2 }, y], [y], [{ ...x, qty: 2 }, y]],
    ['order follows local, with remote additions last', [y, x], [gift, x, y], [y, x, gift]],
  ])('%s', (_label, local, remote, expected) => {
    expect(mergeById(local, remote, base)).toEqual(expected);
  });

  it.each([
    ['a local removal beats a remote change', [y], [{ ...x, qty: 4 }, y], [y]],
    ['a remote removal beats a local change', [{ ...x, qty: 2 }, y], [y], [y]],
  ])('items: %s, since a transfer removes the item', (_label, local, remote, expected) => {
    expect(mergeById(local, remote, base, true)).toEqual(expected);
    const baseline = { items: stableJson(base) };
    expect(mergeRemote({ items: local }, { items: remote }, baseline).merged.items).toEqual(expected);
  });

  it("a Haven ack takes the written items unless a newer ack moved the baseline since the send", () => {
    const sent = stableJson([x]);
    const written = [x, gift];
    const out = ackItemsKey([x, y], { items: sent }, written, sent, sent, 3, 3);
    expect(out?.items).toEqual([x, y, gift]);
    expect(out?.baseline.items).toBe(stableJson(written));
    expect(ackItemsKey([], { items: stableJson([]) }, written, sent, sent, 3, 3)).toBeNull();
    expect(ackItemsKey([x], undefined, written, sent, sent, 3, 3)).toBeNull();
    expect(ackItemsKey([x], { items: sent }, written, sent, sent, 4, 3)).toBeNull();
  });

  it('arrays without unique string ids stay whole-field', () => {
    expect(mergeById([{ name: 'a' }], [{ name: 'b' }], [])).toBeNull();
    expect(mergeById([x, x], [x], [x])).toBeNull();
    expect(mergeById(['a'], ['b'], ['a'])).toBeNull();
  });

  it('a gift claimed elsewhere survives an unsaved inventory edit, and the merged key stays dirty', () => {
    type Inv = { name: string; items: Array<{ id: string; qty: number }>; touchstones: Array<{ name: string }>; notes: string[] };
    const cloudInv: Inv = { name: 'Ana', items: base, touchstones: [{ name: 'Mom' }], notes: [] };
    const baseline = parentJson(cloudInv);
    const local: Inv = { ...cloudInv, items: [{ ...x, qty: 2 }, y], touchstones: [{ name: 'Dad' }] };
    const remote: Inv = { ...cloudInv, items: [x, y, gift], touchstones: [{ name: 'Sis' }] };
    const m = mergeRemote(local, remote, baseline);
    expect(m.merged.items).toEqual([{ ...x, qty: 2 }, y, gift]);
    expect(m.merged.touchstones).toEqual([{ name: 'Dad' }]);
    expect(m.changed).toBe(true);
    expect(dirtyKeys(m.merged, m.baseline).sort()).toEqual(['items', 'touchstones']);
  });
});

describe('legacy Notebook on the cloud parent', () => {
  const base = stableJson(['old']);
  it.each([
    ['a clean Notebook takes the parent', ['old'], ['newer'], base, 'parent'],
    ['a Notebook with no baseline takes the parent', ['old'], ['newer'], undefined, 'parent'],
    ['a local edit wins over an unchanged parent', ['mine'], ['old'], base, 'local'],
    ['matching copies are no conflict', ['same'], ['same'], base, 'parent'],
    ['both changed is a conflict', ['mine'], ['newer'], base, 'conflict'],
  ] as const)('%s', (_label, local, parent, notesBaseline, expected) => {
    expect(parentNotesChoice(local, parent, notesBaseline)).toBe(expected);
  });
});

describe('row migration', () => {
  it.each([false, undefined])('an old row with pendingSync %s takes its state as the baseline', pendingSync => {
    const meta = migrateSyncMeta({ pendingSync }, cloud);
    expect(isPending(cloud, meta)).toBe(false);
  });

  it('a pending old row is legacy: never a create, and it waits for the cloud copy', () => {
    const meta = migrateSyncMeta({ pendingSync: true }, { ...cloud, hunger: 3 });
    expect(meta).toMatchObject({ baseline: undefined, pendingCreate: false, legacy: true });
  });

  it('a legacy row adopts the cloud copy wholesale and flags its divergent local copy for backup', () => {
    const remote = { ...cloud, harm: { superficial: 1, aggravated: 0 } };
    const a = adoptLegacy({ ...cloud, hunger: 3, notes: ['local'] }, remote, false);
    expect(a.merged).toEqual({ ...remote, notes: ['local'] });
    expect(dirtyKeys(a.merged, a.baseline)).toEqual([]);
    expect(a.diverged).toBe(true);
    expect(adoptLegacy(remote, remote, true).diverged).toBe(false);
    expect(adoptLegacy({ ...remote, notes: ['old'] }, remote, true)).toMatchObject({ merged: remote, diverged: true });
  });

  it('a migrated row passes through unchanged', () => {
    const meta = { baseline: parentJson(cloud), notesBaseline: stableJson(cloud.notes), pendingCreate: false, legacy: false, legacyNotes: false, notesToSubdoc: false };
    expect(migrateSyncMeta({ ...meta, pendingSync: true }, { ...cloud, hunger: 5 })).toEqual(meta);
  });
});

describe('autosave timer', () => {
  it('fires once per dirty period, however many changes arrive', () => {
    vi.useFakeTimers();
    try {
      const fn = vi.fn();
      const t = onceTimer(fn, 2000);
      t.schedule();
      for (let i = 0; i < 10; i++) { vi.advanceTimersByTime(500); t.schedule(); }
      expect(fn).toHaveBeenCalledTimes(2);
      t.schedule();
      t.cancel();
      vi.advanceTimersByTime(5000);
      expect(fn).toHaveBeenCalledTimes(2);
      expect(t.pending).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
