import { signal } from '@preact/signals';

/* The dashboard opt-in, and the rules boundary only for non-public sheets; a dedicated doc field, never the autosaved CharacterState.
   claimId is the claimKey form, absent on consents given before claim ids existed. */
export interface StConsent {
  uid: string;
  claimId?: string | null;
  approvedAt: number;
}

export const activeStConsent = signal<StConsent | null>(null);

/* A claim id is the server Timestamp of the claim. Lossless (whole nanoseconds), so it round-trips to the exact Timestamp
   the rules compare; snapshots give the class, IndexedDB a plain copy, and a string passes through. */
export function claimKey(v: unknown): string | null {
  if (typeof v === 'string') return v;
  const t = v as { seconds?: unknown; nanoseconds?: unknown } | null | undefined;
  if (typeof t?.seconds !== 'number' || typeof t.nanoseconds !== 'number') return null;
  return `${t.seconds}.${String(t.nanoseconds).padStart(9, '0')}`;
}

/* Missing on both sides matches, so seats and consents from before claim ids keep working */
export function sameClaim(a: unknown, b: unknown): boolean {
  return claimKey(a) === claimKey(b);
}

/* A cloud stConsent field in local form */
export function consentOf(raw: unknown): StConsent | null {
  const c = raw as { uid?: unknown; claimId?: unknown; approvedAt?: unknown } | null | undefined;
  if (typeof c?.uid !== 'string') return null;
  return { uid: c.uid, claimId: claimKey(c.claimId), approvedAt: typeof c.approvedAt === 'number' ? c.approvedAt : 0 };
}

/* A new storytellerUid or a re-claim invalidates prior consent with no server wipe: it just stops matching */
export function consentValid(
  consent: StConsent | null | undefined, storytellerUid: string | null | undefined, stClaimId: unknown,
): boolean {
  return !!consent && !!storytellerUid && consent.uid === storytellerUid && sameClaim(consent.claimId, stClaimId);
}

export function needsConsentDecision(
  consent: StConsent | null | undefined, storytellerUid: string | null | undefined, stClaimId: unknown,
): boolean {
  return !!storytellerUid && !consentValid(consent, storytellerUid, stClaimId);
}

/* null = never declined. Persisted on the character doc so a NOPE doesn't re-prompt on every load or device. */
export const activeStDeclined = signal<string | null>(null);

/* The stored decline: the ST's uid, plus the claim id when the seat has one (a bare uid is a decline from before claim ids) */
export function declineKey(storytellerUid: string, stClaimId: unknown): string {
  const key = claimKey(stClaimId);
  return key ? `${storytellerUid}#${key}` : storytellerUid;
}

export function declinedSeat(
  declined: string | null | undefined, storytellerUid: string | null | undefined, stClaimId: unknown,
): boolean {
  return !!storytellerUid && declined === declineKey(storytellerUid, stClaimId);
}

/* A new ST or a re-claim stops matching the stored decline, so it re-prompts */
export function shouldPromptConsent(
  consent: StConsent | null | undefined,
  declined: string | null | undefined,
  storytellerUid: string | null | undefined,
  stClaimId: unknown,
): boolean {
  return needsConsentDecision(consent, storytellerUid, stClaimId) && !declinedSeat(declined, storytellerUid, stClaimId);
}

/* Departed members' votes are ignored, so a membership change can only tighten the bar */
export function kickVotePassed(votes: string[] | null | undefined, memberUids: string[] | null | undefined): boolean {
  if (!memberUids || memberUids.length === 0) return false;
  const cast = new Set(votes ?? []);
  return memberUids.every(uid => cast.has(uid));
}

/* The vote fields for a write that leaves memberUids as given: departed votes drop, `vote` sets or clears the caller's
   (undefined keeps it), and a passing tally clears the seat. Mirrors finalKickVote in firestore.rules. */
export function kickVoteFields(
  storytellerUid: string | null | undefined, prior: string[] | null | undefined, memberUids: string[], uid: string, vote?: boolean,
): { stKickVotes: string[]; storytellerUid?: null; stClaimId?: null } {
  const had = (prior ?? []).includes(uid);
  const votes = (prior ?? []).filter(v => memberUids.includes(v) && v !== uid);
  if ((vote ?? had) && memberUids.includes(uid)) votes.push(uid);
  if (storytellerUid && kickVotePassed(votes, memberUids)) return { storytellerUid: null, stClaimId: null, stKickVotes: [] };
  return { stKickVotes: votes };
}
