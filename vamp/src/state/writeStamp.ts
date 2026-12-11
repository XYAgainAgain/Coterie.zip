import { doc, getDocFromServer, serverTimestamp } from 'firebase/firestore';
import { db, auth } from '../firebase';
import { showToast } from './toasts';

/* Every Coterie and stState write carries it; the rules refuse a write without the commit time there */
export function wStamp(): { wAt: ReturnType<typeof serverTimestamp>; updatedAt: ReturnType<typeof serverTimestamp> } {
  return { wAt: serverTimestamp(), updatedAt: serverTimestamp() };
}

/* Consent and decline writes carry it; the rules refuse one without it */
export function consentStamp(): { consentAt: ReturnType<typeof serverTimestamp>; updatedAt: ReturnType<typeof serverTimestamp> } {
  return { consentAt: serverTimestamp(), updatedAt: serverTimestamp() };
}

export const STALE_BUILD_MSG = 'The server refused this change, so this Vamp may be out of date. Reload to get the latest Vamp.';

export function isDenied(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'permission-denied';
}

let warnedStale = false;

/* A refusal while this account holds its place (`holds`, on a server read of the Coterie) means the rules expect a newer
   write protocol. Toasts once per page. */
export async function warnIfStaleBuild(
  err: unknown, code: string | null | undefined, holds: (data: Record<string, unknown>, uid: string) => boolean = isMemberOf,
): Promise<boolean> {
  const uid = auth.currentUser?.uid;
  if (warnedStale || !code || !uid || !isDenied(err)) return false;
  try {
    const snap = await getDocFromServer(doc(db, 'coteries', code));
    if (!snap.exists() || !holds(snap.data(), uid) || warnedStale) return false;
  } catch {
    return false;
  }
  warnedStale = true;
  showToast(STALE_BUILD_MSG, 'error');
  return true;
}

export function isMemberOf(data: Record<string, unknown>, uid: string): boolean {
  return ((data.memberUids as string[] | undefined) ?? []).includes(uid);
}

export function holdsSeat(data: Record<string, unknown>, uid: string): boolean {
  return data.storytellerUid === uid;
}
