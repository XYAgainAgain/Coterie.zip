/* ST-side Haven writes, apart from persistence.ts's because the ST isn't a member. Denial is caught, warned, and toasted. */
import { doc, runTransaction, serverTimestamp, FirestoreError } from 'firebase/firestore';
import { db } from '../firebase';
import { activeCoterie, strandsHavenContents, HAVEN_CONTAINER_HOLDS_ITEMS } from './persistence';
import { showToast, forceToast } from './toasts';
import { pickVerb } from '../data/gifts';
import { HAVEN_ID } from '../data/itemTags';
import type { Item, Gift } from '../data/types';
import type { CoterieMember } from './coterie';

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

/* A null from mutate skips the write */
async function withCoterieHaven(mutate: (haven: Item[]) => Item[] | null): Promise<boolean> {
  const coterieId = activeCoterie.value;
  if (!coterieId) return false;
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
    return refused ? null : haven.map(i => (i.id === id ? { ...i, ...patch } : i));
  });
  if (refused) forceToast(HAVEN_CONTAINER_HOLDS_ITEMS, 'warning');
  return wrote;
}

/* Children spill up to its container (mirrors the member-side removeHavenItem) */
export function stRemoveHavenItem(id: string): Promise<boolean> {
  return withCoterieHaven(haven => {
    const target = haven.find(i => i.id === id);
    if (!target) return haven;
    const parent = target.containerId;
    return haven
      .filter(i => i.id !== id)
      .map(i => (i.containerId === id ? { ...i, containerId: parent } : i));
  });
}

export function stAdjustHavenItemQty(id: string, delta: number): Promise<boolean> {
  return withCoterieHaven(haven => haven.map(i => (i.id === id ? { ...i, qty: Math.max(1, i.qty + delta) } : i)));
}

/* null clears it. Denial only logs: Initiative is low-stakes. */
export async function stSetMemberInitiative(characterId: string, value: number | null): Promise<boolean> {
  const coterieId = activeCoterie.value;
  if (!coterieId) return false;
  const ref = doc(db, 'coteries', coterieId);
  try {
    await runTransaction(db, async (txn) => {
      const snap = await txn.get(ref);
      if (!snap.exists()) throw new Error('Coterie not found');
      const members: CoterieMember[] = snap.data().members ?? [];
      const idx = members.findIndex(m => m.characterId === characterId);
      if (idx < 0) return;
      const updated = [...members];
      const m = { ...updated[idx] };
      if (value === null) delete m.initiative; else m.initiative = value;
      updated[idx] = m;
      txn.update(ref, { members: updated, updatedAt: serverTimestamp() });
    });
    return true;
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
  const coterieId = activeCoterie.value;
  if (!coterieId) return false;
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
