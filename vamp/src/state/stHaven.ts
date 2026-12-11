/* ST-side Haven writes, apart from persistence.ts's because the ST isn't a member. Denial is caught, warned, and toasted. */
import { doc, runTransaction, serverTimestamp, FirestoreError } from 'firebase/firestore';
import { db } from '../firebase';
import { activeCoterie, coterieLoadGeneration, strandsHavenContents, HAVEN_CONTAINER_HOLDS_ITEMS } from './persistence';
import { stLiveCode } from './stState';
import { showToast, forceToast } from './toasts';
import { pickVerb } from '../data/gifts';
import { HAVEN_ID } from '../data/itemTags';
import type { Item, Gift } from '../data/types';
import type { CoterieMember } from './coterie';

const NOT_LIVE_MSG = "The Storyteller's table is reconnecting. Try again in a moment.";
const DENIED_MSG = 'Haven change denied: rules deploy pending, or you are no longer the Storyteller.';

/* One denial toast per burst of debounced per-field writes */
let lastDeniedToast = 0;
function onDenied(err: unknown): void {
  console.warn('[stHaven] write denied (rules pending, or ST status lost):', err);
  const now = Date.now();
  if (now - lastDeniedToast > 4000) {
    lastDeniedToast = now;
    showToast(DENIED_MSG, 'warning');
  }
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
      txn.update(ref, { havenItems: next, updatedAt: serverTimestamp() });
    });
    return wrote;
  } catch (err) {
    /* Only permission-denied gets the "rules pending" treatment; anything else is a real bug. */
    if (err instanceof FirestoreError && err.code === 'permission-denied') {
      onDenied(err);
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
      txn.update(ref, { members: updated, updatedAt: serverTimestamp() });
      wrote = true;
    });
    return wrote;
  } catch (err) {
    if (err instanceof FirestoreError && err.code === 'permission-denied') {
      console.warn('[stHaven] initiative write denied (rules pending, or ST status lost):', err);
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
      txn.update(ref, { havenItems: nextHaven, giftQueue: [...queue, gift], updatedAt: serverTimestamp() });
      sent = true;
    });
    if (gone) showToast(`${recipientName || 'That player'} is no longer in the Coterie; nothing was sent.`, 'warning');
    if (sent) forceToast(`Sent ${itemName} to ${recipientName || 'them'}.`, 'info');
    return sent;
  } catch (err) {
    if (err instanceof FirestoreError && err.code === 'permission-denied') {
      onDenied(err);
    } else {
      console.error('[stHaven] gift failed:', err);
      showToast('Could not send that item.', 'error');
    }
    return false;
  }
}
