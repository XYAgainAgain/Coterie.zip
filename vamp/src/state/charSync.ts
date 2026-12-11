/* Firebase-free so the character sync rules stay testable. A baseline is the last cloud-confirmed
   state of the parent doc, held as JSON per top-level key; notes sync through a separate subdoc. */

export type KeyJson = Record<string, string>;

export const NOTES_KEY = 'notes';

/* Key-sorted, since Firestore can return map keys in another order than the mutators built them */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    const o = v as Record<string, unknown>;
    return Object.fromEntries(Object.keys(o).sort().map(k => [k, o[k]]));
  });
}

export function parentJson(state: object): KeyJson {
  const out: KeyJson = {};
  for (const [k, v] of Object.entries(state)) if (k !== NOTES_KEY) out[k] = stableJson(v);
  return out;
}

/* Every parent key when nothing is cloud-confirmed yet */
export function dirtyKeys(state: object, baseline: KeyJson | undefined): string[] {
  return Object.entries(state)
    .filter(([k, v]) => k !== NOTES_KEY && (!baseline || baseline[k] !== stableJson(v)))
    .map(([k]) => k);
}

export function notesDirty(notes: unknown, notesBaseline: string | undefined): boolean {
  return notesBaseline === undefined || notesBaseline !== stableJson(notes);
}

export interface SyncMeta {
  /* Undefined until a server read or a landed create: the cloud copy is unknown */
  baseline?: KeyJson;
  notesBaseline?: string;
  /* Created on this device and not yet known to be in the cloud */
  pendingCreate?: boolean;
  /* From before baselines with unsent edits: never pushed, the cloud copy wins on the first server read */
  legacy?: boolean;
  /* Set by that adoption until the Notebook subdoc has been read */
  legacyNotes?: boolean;
  /* The Notebook still lives on the cloud parent, so it goes to the subdoc even when clean */
  notesToSubdoc?: boolean;
}

export function isPending(state: { notes?: unknown }, meta: SyncMeta): boolean {
  return !!meta.pendingCreate || !meta.baseline || !!meta.notesToSubdoc
    || dirtyKeys(state, meta.baseline).length > 0
    || notesDirty(state.notes, meta.notesBaseline);
}

export interface RemoteMerge<T> {
  merged: T;
  baseline: KeyJson;
  changed: boolean;
}

type Keyed = { id: string };

/* Null unless every element is an object with a unique string id */
function byId(value: unknown): Map<string, Keyed> | null {
  if (!Array.isArray(value)) return null;
  const out = new Map<string, Keyed>();
  for (const el of value) {
    if (!el || typeof el !== 'object' || typeof (el as Keyed).id !== 'string' || out.has((el as Keyed).id)) return null;
    out.set((el as Keyed).id, el as Keyed);
  }
  return out;
}

/* Only items: a transfer removes the item, so keeping a concurrent edit would duplicate it */
const REMOVAL_WINS = new Set(['items']);

/* Per element: additions from either side stay, a one-sided change or removal wins, and both changed keeps local.
   A removal against a change wins only with removalWins; otherwise the changed element stays. */
export function mergeById(local: unknown, remote: unknown, base: unknown, removalWins = false): unknown[] | null {
  const l = byId(local);
  const r = byId(remote);
  const b = byId(base);
  if (!l || !r || !b) return null;
  const same = (x: Keyed | undefined, y: Keyed | undefined) => stableJson(x) === stableJson(y);
  const out: Keyed[] = [];
  for (const [id, le] of l) {
    const be = b.get(id);
    const re = r.get(id);
    if (!be) out.push(le);
    else if (re) out.push(same(le, be) ? re : le);
    else if (!removalWins && !same(le, be)) out.push(le);
  }
  /* Order follows local, with remote additions appended */
  for (const [id, re] of r) {
    if (l.has(id)) continue;
    const be = b.get(id);
    if (!be || (!removalWins && !same(re, be))) out.push(re);
  }
  return out;
}

/* One key, three ways: a side equal to the base takes the other, id-keyed arrays merge per element, and otherwise
   local wins. No base keeps local. */
export function mergeKey(key: string, local: unknown, remote: unknown, baseJson: string | undefined): unknown {
  if (baseJson === undefined) return local;
  const lj = stableJson(local);
  const rj = stableJson(remote);
  if (lj === baseJson) return remote;
  if (rj === baseJson || lj === rj) return local;
  return mergeById(local, remote, JSON.parse(baseJson), REMOVAL_WINS.has(key)) ?? local;
}

function mergeInto<T extends object>(local: T, remote: object, base: KeyJson | undefined, skip: (k: string) => boolean): RemoteMerge<T> {
  const merged: Record<string, unknown> = { ...(local as Record<string, unknown>) };
  const next: KeyJson = {};
  let changed = false;
  for (const [k, rv] of Object.entries(remote)) {
    if (k === NOTES_KEY || skip(k)) continue;
    const m = mergeKey(k, merged[k], rv, base?.[k]);
    if (stableJson(m) !== stableJson(merged[k])) {
      merged[k] = m;
      changed = true;
    }
    next[k] = stableJson(rv);
  }
  return { merged: merged as T, baseline: next, changed };
}

/* A clean key (local equals the baseline) takes the remote value; a dirty key keeps the local edit, except that
   id-keyed arrays merge per element. With no baseline every key keeps its local value. */
export function mergeRemote<T extends object>(local: T, remote: object, baseline: KeyJson | undefined): RemoteMerge<T> {
  const m = mergeInto(local, remote, baseline, () => false);
  return { ...m, baseline: { ...baseline, ...m.baseline } };
}

/* After a push committed, `after` is the server copy it left. Each key merges against the state that was sent, so an
   edit made meanwhile survives; keys whose baseline moved since the send are left to the newer snapshot. */
export function ackCommit<T extends object>(
  local: T, after: object, sentState: KeyJson, baseline: KeyJson | undefined, baselineAtSend: KeyJson | undefined,
): RemoteMerge<T> {
  const m = mergeInto(local, after, sentState, k => baseline?.[k] !== baselineAtSend?.[k]);
  return { ...m, baseline: { ...baseline, ...m.baseline } };
}

export function mergeRemoteNotes<N>(local: N, remote: N, notesBaseline: string | undefined): { notes: N; notesBaseline: string; changed: boolean } {
  const notes = mergeKey(NOTES_KEY, local, remote, notesBaseline) as N;
  return { notes, notesBaseline: stableJson(remote), changed: stableJson(notes) !== stableJson(local) };
}

/* Which Notebook moves to a missing subdoc from a cloud parent that holds notes. A local edit wins only when the
   parent is unchanged since the baseline; a conflict takes the parent once the local copy is backed up. */
export function parentNotesChoice(local: unknown, parent: unknown, notesBaseline: string | undefined): 'parent' | 'local' | 'conflict' {
  const lj = stableJson(local);
  const pj = stableJson(parent);
  if (notesBaseline === undefined || lj === notesBaseline || lj === pj) return 'parent';
  return pj === notesBaseline ? 'local' : 'conflict';
}

/* A Haven transfer's ack for the items key: an edit made meanwhile survives. Null once the baseline moved since the send,
   by content or by revision (a move back to the same list), since this older written list would bring back what came after. */
export function ackItemsKey(
  items: unknown[], baseline: KeyJson | undefined, written: unknown[], sent: string, baselineAtSend: string | undefined,
  rev: number, revAtSend: number,
): { items: unknown[]; baseline: KeyJson } | null {
  if (!baseline || baseline.items !== baselineAtSend || rev !== revAtSend) return null;
  return { items: mergeKey('items', items, written, sent) as unknown[], baseline: { ...baseline, items: stableJson(written) } };
}

/* Advances only keys whose baseline hasn't moved since the send, since a snapshot that landed first
   holds a value at least as new as the one sent */
export function ackPush(baseline: KeyJson | undefined, sent: KeyJson, baselineAtSend: KeyJson | undefined): KeyJson {
  const next: KeyJson = { ...baseline };
  for (const [k, v] of Object.entries(sent)) {
    if (baseline?.[k] === baselineAtSend?.[k]) next[k] = v;
  }
  return next;
}

/* Rows written before baselines existed carry a pendingSync flag instead */
export function migrateSyncMeta(meta: SyncMeta & { pendingSync?: boolean }, state: object): SyncMeta {
  if (meta.baseline || meta.pendingCreate || meta.legacy) {
    return {
      baseline: meta.baseline, notesBaseline: meta.notesBaseline, pendingCreate: !!meta.pendingCreate,
      legacy: !!meta.legacy, legacyNotes: !!meta.legacyNotes, notesToSubdoc: !!meta.notesToSubdoc,
    };
  }
  if (meta.pendingSync === true) {
    return { baseline: undefined, notesBaseline: undefined, pendingCreate: false, legacy: true, legacyNotes: false, notesToSubdoc: false };
  }
  return {
    baseline: parentJson(state), notesBaseline: stableJson((state as { notes?: unknown }).notes),
    pendingCreate: false, legacy: false, legacyNotes: false, notesToSubdoc: false,
  };
}

/* A legacy row takes the cloud parent wholesale; diverged means its old copy is worth keeping as a backup.
   Notes stay local unless the cloud parent still carries them, since the Notebook subdoc decides them later. */
export function adoptLegacy<T extends object>(local: T, remote: T, remoteHasNotes: boolean): { merged: T; baseline: KeyJson; diverged: boolean } {
  const baseline = parentJson(remote);
  const l = local as Record<string, unknown>;
  const merged = { ...remote, [NOTES_KEY]: remoteHasNotes ? (remote as Record<string, unknown>)[NOTES_KEY] : l[NOTES_KEY] } as T;
  const diverged = dirtyKeys(local, baseline).length > 0
    || (remoteHasNotes && stableJson(l[NOTES_KEY]) !== stableJson((remote as Record<string, unknown>)[NOTES_KEY]));
  return { merged, baseline, diverged };
}

/* One timer per dirty period: later triggers don't push it back, so a stream of snapshots can't starve the save */
export function onceTimer(fn: () => void, ms: number) {
  let t: ReturnType<typeof setTimeout> | null = null;
  return {
    schedule(): void {
      if (!t) t = setTimeout(() => { t = null; fn(); }, ms);
    },
    cancel(): void {
      if (t) { clearTimeout(t); t = null; }
    },
    get pending(): boolean { return t !== null; },
  };
}

const RETRY_DELAYS_MS = [5_000, 15_000, 60_000];
export function saveRetryDelay(attempt: number): number {
  return RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
}
