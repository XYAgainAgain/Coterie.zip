/* ST-side Haven writes, apart from persistence.ts's because the ST isn't a member. Denial is caught, warned, and toasted. */
import { doc, runTransaction, FirestoreError } from 'firebase/firestore';
import { db } from '../firebase';
import { activeCoterie, coterieLoadGeneration, strandsHavenContents, HAVEN_CONTAINER_HOLDS_ITEMS } from './persistence';
import { stLiveCode } from './stState';
import { showToast, forceToast } from './toasts';
import { wStamp, warnIfStaleBuild, holdsSeat } from './writeStamp';
import { pickVerb } from '../data/gifts';
import { HAVEN_ID } from '../data/itemTags';
import type { Item, Gift } from '../data/types';
import type { CoterieMember } from './coterie';

const NOT_LIVE_MSG = "The Storyteller's table is reconnecting. Try again in a moment.";
const DENIED_MSG = 'Haven change denied: rules deploy pending, or you are no longer the Storyteller.';

/* One denial toast per burst of debounced per-field writes */
let lastDeniedToast = 0;
function onDenied(err: unknown, code: string): void {
  console.warn('[stHaven] write denied (rules pending, or ST status lost):', err);
  void warnIfStaleBuild(err, code, holdsSeat).then(stale => {
    const now = Date.now();
    if (stale || now - lastDeniedToast <= 4000) return;
    lastDeniedToast = now;
    showToast(DENIED_MSG, 'warning');
  });
}

/* Null unless the live dashboard holds the shared context, so a swapped context can't take the ST's write */
export function liveCoterieId(): string | null {
  const c = activeCoterie.peek();
  return c && c === stLiveCode.peek() ? c : null;
}

export interface StWriteTarget { code: string; gen: number }

/* Captured when a write is queued, so it can't land in a Coterie the dashboard switched to since */
export function liveTarget(): StWriteTarget | null {
  const code = liveCoterieId();
  return code ? { code, gen: coterieLoadGeneration() } : null;
}

function stillLive(t: StWriteTarget): boolean {
  return liveCoterieId() === t.code && coterieLoadGeneration() === t.gen;
}

/* A null from mutate skips the write */
async function withCoterieHaven(mutate: (haven: Item[]) => Item[] | null): Promise<boolean> {
  const coterieId = liveCoterieId();
  if (!coterieId) { showToast(NOT_LIVE_MSG, 'warning'); return false; }
  const ref = doc(db, 'coteries', coterieId);
  try {
    let wrote = false;
    await runTransaction(db, async (txn) => {
      wrote = false;
      const snap = await txn.get(ref);
      if (!snap.exists()) throw new Error('Coterie not found');
      const next = mutate(snap.data().havenItems ?? []);
      if (!next) return;
      wrote = true;
      txn.update(ref, { havenItems: next, ...wStamp() });
    });
    return wrote;
  } catch (err) {
    /* Only permission-denied gets the "rules pending" treatment; anything else is a real bug. */
    if (err instanceof FirestoreError && err.code === 'permission-denied') {
      onDenied(err, coterieId);
    } else {
      console.error('[stHaven] write failed:', err);
      showToast('Could not save that Haven change.', 'error');
    }
    return false;
  }
}

export function stAddHavenItem(item: Item): Promise<boolean> {
  return withCoterieHaven(haven => [...haven, { ...item, containerId: HAVEN_ID, equipped: false }]);
}

export async function stUpdateHavenItem(id: string, patch: Partial<Omit<Item, 'id'>>): Promise<boolean> {
  let refused = false;
  const wrote = await withCoterieHaven(haven => {
    refused = strandsHavenContents(haven, id, patch);
    const target = haven.find(i => i.id === id);
    if (refused || !target) return null;
    const changed = (Object.keys(patch) as (keyof typeof patch)[])
      .some(k => JSON.stringify(target[k]) !== JSON.stringify(patch[k]));
    if (!changed) return null;
    return haven.map(i => (i.id === id ? { ...i, ...patch } : i));
  });
  if (refused) forceToast(HAVEN_CONTAINER_HOLDS_ITEMS, 'warning');
  return wrote;
}

/* Children spill up to its container (mirrors the member-side removeHavenItem) */
export function stRemoveHavenItem(id: string): Promise<boolean> {
  return withCoterieHaven(haven => {
    const target = haven.find(i => i.id === id);
    if (!target) return null;
    const parent = target.containerId;
    return haven
      .filter(i => i.id !== id)
      .map(i => (i.containerId === id ? { ...i, containerId: parent } : i));
  });
}

export function stAdjustHavenItemQty(id: string, delta: number): Promise<boolean> {
  return withCoterieHaven(haven => {
    const target = haven.find(i => i.id === id);
    if (!target || Math.max(1, target.qty + delta) === target.qty) return null;
    return haven.map(i => (i.id === id ? { ...i, qty: Math.max(1, i.qty + delta) } : i));
  });
}

/* null clears it; true once the saved value is `value`, false when it isn't (member gone, denied, target not live,
   superseded). Denial only logs. */
export async function stSetMemberInitiative(
  characterId: string, value: number | null, target = liveTarget(), wanted: () => boolean = () => true,
): Promise<boolean> {
  if (!target || !stillLive(target)) return false;
  const ref = doc(db, 'coteries', target.code);
  try {
    let wrote = false;
    await runTransaction(db, async (txn) => {
      wrote = false;
      const snap = await txn.get(ref);
      /* After the read, so a stalled attempt that reads a newer correction stands down instead of overwriting it */
      if (!stillLive(target) || !wanted()) return;
      if (!snap.exists()) throw new Error('Coterie not found');
      const members: CoterieMember[] = snap.data().members ?? [];
      const idx = members.findIndex(m => m.characterId === characterId);
      if (idx < 0) return;
      if ((members[idx].initiative ?? null) === value) { wrote = true; return; }
      const updated = [...members];
      const m = { ...updated[idx] };
      if (value === null) delete m.initiative; else m.initiative = value;
      updated[idx] = m;
      txn.update(ref, { members: updated, ...wStamp() });
      wrote = true;
    });
    return wrote;
  } catch (err) {
    if (err instanceof FirestoreError && err.code === 'permission-denied') {
      console.warn('[stHaven] initiative write denied (rules pending, or ST status lost):', err);
      void warnIfStaleBuild(err, target.code, holdsSeat);
    } else {
      console.error('[stHaven] initiative write failed:', err);
    }
    return false;
  }
}

/* Leaves havenItems and lands in giftQueue in ONE transaction, so it can't vanish;
   a sent container's children spill up to its parent. */
export async function stGiftHavenItem(itemId: string, toCharacterId: string, recipientName: string): Promise<boolean> {
  const coterieId = liveCoterieId();
  if (!coterieId) { showToast(NOT_LIVE_MSG, 'warning'); return false; }
  const ref = doc(db, 'coteries', coterieId);
  let itemName = '';
  try {
    let sent = false;
    let gone = false;
    await runTransaction(db, async (txn) => {
      /* Contention retries re-run this callback, so outcome flags reset every attempt */
      sent = false;
      gone = false;
      const snap = await txn.get(ref);
      if (!snap.exists()) throw new Error('Coterie not found');
      const members: CoterieMember[] = snap.data().members ?? [];
      if (!members.some(m => m.characterId === toCharacterId)) { gone = true; return; }
      const haven: Item[] = snap.data().havenItems ?? [];
      const queue: Gift[] = snap.data().giftQueue ?? [];
      const target = haven.find(i => i.id === itemId);
      if (!target) return; // already gone; treat as a no-op
      itemName = target.name || 'something';
      const parent = target.containerId;
      const nextHaven = haven
        .filter(i => i.id !== itemId)
        .map(i => (i.containerId === itemId ? { ...i, containerId: parent } : i));
      const gift: Gift = {
        id: crypto.randomUUID(),
        item: { ...target, equipped: false, containerId: null },
        fromCharacterId: '',
        fromDisplayName: 'the Storyteller',
        toCharacterId,
        verb: pickVerb(),
        createdAt: Date.now(),
      };
      txn.update(ref, { havenItems: nextHaven, giftQueue: [...queue, gift], ...wStamp() });
      sent = true;
    });
    if (gone) showToast(`${recipientName || 'That player'} is no longer in the Coterie; nothing was sent.`, 'warning');
    if (sent) forceToast(`Sent ${itemName} to ${recipientName || 'them'}.`, 'info');
    return sent;
  } catch (err) {
    if (err instanceof FirestoreError && err.code === 'permission-denied') {
      onDenied(err, coterieId);
    } else {
      console.error('[stHaven] gift failed:', err);
      showToast('Could not send that item.', 'error');
    }
    return false;
  }
}

/* Not instanceof FirestoreError, which fails across SDK module copies (the deep tests load one per device) */
function isDenied(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'permission-denied';
}

/* Mirrors stRemovalOnly in firestore.rules: each dropped entry costs the rules up to two of a write's ten document reads */
const MAX_DROPS_PER_WRITE = 4;

/* Finishes a removal cut short: drops entries whose sheet is gone or whose owner holds no seat in memberUids, four per
   write. A sheet this account can't read is left alone, since its owner may be a member. */
export async function stFinishRemovals(): Promise<void> {
  const coterieId = liveCoterieId();
  if (!coterieId) return;
  const ref = doc(db, 'coteries', coterieId);
  try {
    for (let more = true; more;) {
      more = false;
      await runTransaction(db, async (txn) => {
        more = false;
        const snap = await txn.get(ref);
        if (!snap.exists()) return;
        const data = snap.data();
        const uids: string[] = data.memberUids ?? [];
        const members: CoterieMember[] = data.members ?? [];
        const stale = new Set<string>();
        for (const m of members) {
          try {
            const s = await txn.get(doc(db, 'characters', m.characterId));
            if (!s.exists() || !uids.includes(s.data().ownerId as string)) stale.add(m.characterId);
          } catch (err) {
            if (!isDenied(err)) throw err;
          }
        }
        if (stale.size === 0) return;
        const now = new Set([...stale].slice(0, MAX_DROPS_PER_WRITE));
        txn.update(ref, { members: members.filter(m => !now.has(m.characterId)), ...wStamp() });
        more = stale.size > MAX_DROPS_PER_WRITE;
      });
    }
  } catch (err) {
    console.warn('[stHaven] finishing an earlier removal failed:', err);
    void warnIfStaleBuild(err, coterieId, holdsSeat);
  }
}

/* Drops the player's uid, every roster entry their account owns (each public sheet's ownerId), and their kick vote; their
   client then detaches the sheet. The uid goes in the first write, and entries past one write's cap follow. */
export async function stRemoveMember(characterId: string, name: string): Promise<boolean> {
  const coterieId = liveCoterieId();
  if (!coterieId) { showToast(NOT_LIVE_MSG, 'warning'); return false; }
  const ref = doc(db, 'coteries', coterieId);
  try {
    let removed = false;
    let last = false;
    /* Undefined until the first write lands, then the removed account (null when the sheet's owner is unknown) */
    let owner: string | null | undefined;
    for (let more = true; more;) {
      let wrote = false;
      let who: string | null = null;
      await runTransaction(db, async (txn) => {
        wrote = false;
        more = false;
        last = false;
        const snap = await txn.get(ref);
        if (!snap.exists()) throw new Error('Coterie not found');
        const data = snap.data();
        const members: CoterieMember[] = data.members ?? [];
        if (owner === undefined && !members.some(m => m.characterId === characterId)) return;
        const owners = new Map<string, string | null>();
        for (const m of members) {
          try {
            const s = await txn.get(doc(db, 'characters', m.characterId));
            owners.set(m.characterId, s.exists() ? (s.data().ownerId as string) ?? null : null);
          } catch (err) {
            if (!isDenied(err)) throw err;
            owners.set(m.characterId, null);
          }
        }
        who = owner === undefined ? owners.get(characterId) ?? null : owner;
        const uids: string[] = data.memberUids ?? [];
        const memberUids = who ? uids.filter(u => u !== who) : uids;
        /* Coterie delete needs a member, so the last player leaves by themselves */
        if (memberUids.length === 0) { last = true; return; }
        const goes = members.filter(m => m.characterId === characterId || (!!who && owners.get(m.characterId) === who));
        if (goes.length === 0) return;
        const now = new Set(goes.slice(0, MAX_DROPS_PER_WRITE).map(m => m.characterId));
        txn.update(ref, {
          memberUids,
          members: members.filter(m => !now.has(m.characterId)),
          stKickVotes: ((data.stKickVotes as string[]) ?? []).filter(v => memberUids.includes(v)),
          ...wStamp(),
        });
        wrote = true;
        more = goes.length > MAX_DROPS_PER_WRITE;
      });
      if (!wrote) break;
      removed = true;
      owner = who;
    }
    if (last) showToast(`${name || 'That player'} is the last player here, so only they can leave.`, 'warning');
    if (removed) forceToast(`Removed ${name || 'them'} from the Coterie.`, 'info');
    return removed;
  } catch (err) {
    if (isDenied(err)) {
      console.warn('[stHaven] member removal denied:', err);
      if (!await warnIfStaleBuild(err, coterieId, holdsSeat)) {
        showToast('Removal denied: rules deploy pending, or you are no longer the Storyteller.', 'warning');
      }
    } else {
      console.error('[stHaven] member removal failed:', err);
      showToast('Could not remove that player.', 'error');
    }
    return false;
  }
}
