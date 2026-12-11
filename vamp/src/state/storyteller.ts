import { signal } from '@preact/signals';

/* The dashboard opt-in, and the rules boundary only for non-public sheets; a dedicated doc field, never the autosaved CharacterState */
export interface StConsent {
  uid: string;
  approvedAt: number;
}

export const activeStConsent = signal<StConsent | null>(null);

/* A new storytellerUid invalidates prior consent with no server wipe: the uid just stops matching */
export function consentValid(consent: StConsent | null | undefined, storytellerUid: string | null | undefined): boolean {
  return !!consent && !!storytellerUid && consent.uid === storytellerUid;
}

export function needsConsentDecision(consent: StConsent | null | undefined, storytellerUid: string | null | undefined): boolean {
  return !!storytellerUid && !consentValid(consent, storytellerUid);
}

/* null = never declined. Persisted on the character doc so a NOPE doesn't re-prompt on every load or device. */
export const activeStDeclined = signal<string | null>(null);

/* A new ST's uid stops matching the declined one, so it re-prompts */
export function shouldPromptConsent(
  consent: StConsent | null | undefined,
  declinedUid: string | null | undefined,
  storytellerUid: string | null | undefined,
): boolean {
  return needsConsentDecision(consent, storytellerUid) && declinedUid !== storytellerUid;
}

/* Departed members' votes are ignored, so a membership change can only tighten the bar */
export function kickVotePassed(votes: string[] | null | undefined, memberUids: string[] | null | undefined): boolean {
  if (!memberUids || memberUids.length === 0) return false;
  const cast = new Set(votes ?? []);
  return memberUids.every(uid => cast.has(uid));
}
