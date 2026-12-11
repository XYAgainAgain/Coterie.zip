/* ST-side Masquerade Clock writes; coterie.ts's fill/unfillMasquerade is member-facing. Denial is caught, warned, and toasted. */
import { doc, runTransaction, FirestoreError } from 'firebase/firestore';
import { db } from '../firebase';
import { liveCoterieId } from './stHaven';
import { showToast } from './toasts';
import { wStamp, warnIfStaleBuild, holdsSeat } from './writeStamp';
import type { Clock } from './character';

const DENIED_MSG = 'Masquerade change denied: rules deploy pending, or you are no longer the Storyteller.';
const DEFAULT_CLOCK: Clock = { id: 'masquerade', name: 'The Masquerade', segments: 8, filled: 0 };

/* One denial toast per burst of rapid clicks */
let lastDeniedToast = 0;
function onDenied(err: unknown, code: string): void {
  console.warn('[stMasquerade] write denied (rules pending, or ST status lost):', err);
  void warnIfStaleBuild(err, code, holdsSeat).then(stale => {
    const now = Date.now();
    if (stale || now - lastDeniedToast <= 4000) return;
    lastDeniedToast = now;
    showToast(DENIED_MSG, 'warning');
  });
}

async function nudge(delta: 1 | -1): Promise<boolean> {
  const coterieId = liveCoterieId();
  if (!coterieId) return false;
  const ref = doc(db, 'coteries', coterieId);
  try {
    await runTransaction(db, async (txn) => {
      const snap = await txn.get(ref);
      if (!snap.exists()) throw new Error('Coterie not found');
      const clock = (snap.data().masqueradeClock ?? DEFAULT_CLOCK) as Clock;
      const filled = Math.max(0, Math.min(clock.segments, clock.filled + delta));
      if (filled === clock.filled) return; // already at a rail
      txn.update(ref, { masqueradeClock: { ...clock, filled }, ...wStamp() });
    });
    return true;
  } catch (err) {
    if (err instanceof FirestoreError && err.code === 'permission-denied') {
      onDenied(err, coterieId);
    } else {
      console.error('[stMasquerade] write failed:', err);
      showToast('Could not update the Masquerade Clock.', 'error');
    }
    return false;
  }
}

export function stFillMasquerade(): Promise<boolean> { return nudge(1); }
export function stUnfillMasquerade(): Promise<boolean> { return nudge(-1); }
