import { describe, it, expect } from 'vitest';
import {
  consentValid, needsConsentDecision, shouldPromptConsent, kickVotePassed, kickVoteFields, declineKey, declinedSeat,
  claimKey, sameClaim, consentOf, type StConsent,
} from '../state/storyteller';

const c = (uid: string, claimId?: string): StConsent => ({ uid, approvedAt: 0, ...(claimId ? { claimId } : {}) });

describe('consentValid', () => {
  it('holds for the same ST and claim', () => {
    expect(consentValid(c('st1', 'k1'), 'st1', 'k1')).toBe(true);
  });
  it('fails with no consent or no ST', () => {
    expect(consentValid(null, 'st1', 'k1')).toBe(false);
    expect(consentValid(c('st1'), null, null)).toBe(false);
  });
  it('fails for a different ST', () => {
    expect(consentValid(c('st1', 'k1'), 'st2', 'k1')).toBe(false);
  });
  it('fails for the same ST after a re-claim', () => {
    expect(consentValid(c('st1', 'k1'), 'st1', 'k2')).toBe(false);
    expect(consentValid(c('st1'), 'st1', 'k2')).toBe(false);
    expect(consentValid(c('st1', 'k1'), 'st1', null)).toBe(false);
  });
  it('treats a missing claim id on both sides as a match', () => {
    expect(consentValid(c('st1'), 'st1', null)).toBe(true);
    expect(consentValid(c('st1'), 'st1', undefined)).toBe(true);
    expect(consentValid({ uid: 'st1', claimId: null, approvedAt: 0 }, 'st1', undefined)).toBe(true);
  });
});

describe('server-issued claim ids', () => {
  const ts = { seconds: 1765400000, nanoseconds: 123456000 };
  it('keys a Timestamp losslessly, from the class or a plain copy', () => {
    expect(claimKey(ts)).toBe('1765400000.123456000');
    expect(claimKey({ ...ts, nanoseconds: 7 })).toBe('1765400000.000000007');
    expect(claimKey({ ...ts, toMillis: () => 0 })).toBe(claimKey(ts));
    expect(claimKey(null)).toBeNull();
    expect(claimKey({ seconds: 1 })).toBeNull();
  });
  it('matches a stored Timestamp against the local key, and missing against missing', () => {
    expect(sameClaim(ts, claimKey(ts))).toBe(true);
    expect(sameClaim(ts, { ...ts, nanoseconds: 124000000 })).toBe(false);
    expect(sameClaim(undefined, null)).toBe(true);
    expect(consentValid(consentOf({ uid: 'st1', claimId: ts, approvedAt: 5 }), 'st1', ts)).toBe(true);
  });
  it('reads a cloud consent into local form', () => {
    expect(consentOf({ uid: 'st1', claimId: ts, approvedAt: 5 })).toEqual({ uid: 'st1', claimId: claimKey(ts), approvedAt: 5 });
    expect(consentOf({ uid: 'st1', approvedAt: 5 })).toEqual({ uid: 'st1', claimId: null, approvedAt: 5 });
    expect(consentOf(null)).toBeNull();
  });
  it('declines a claim by its key', () => {
    expect(declineKey('st1', ts)).toBe(`st1#${claimKey(ts)}`);
    expect(declinedSeat(declineKey('st1', claimKey(ts)), 'st1', ts)).toBe(true);
  });
});

describe('needsConsentDecision', () => {
  it('needs one for a seat with no matching consent', () => {
    expect(needsConsentDecision(null, 'st1', 'k1')).toBe(true);
    expect(needsConsentDecision(c('st1', 'k1'), 'st2', 'k9')).toBe(true);
    expect(needsConsentDecision(c('st1', 'k1'), 'st1', 'k2')).toBe(true);
  });
  it('needs none with a matching consent or an empty seat', () => {
    expect(needsConsentDecision(c('st1', 'k1'), 'st1', 'k1')).toBe(false);
    expect(needsConsentDecision(null, null, null)).toBe(false);
  });
});

describe('shouldPromptConsent', () => {
  it('prompts for a seat never decided', () => {
    expect(shouldPromptConsent(null, null, 'st1', 'k1')).toBe(true);
  });
  it('stays quiet for a declined claim, and asks again after a re-claim', () => {
    expect(shouldPromptConsent(null, declineKey('st1', 'k1'), 'st1', 'k1')).toBe(false);
    expect(shouldPromptConsent(null, declineKey('st1', 'k1'), 'st1', 'k2')).toBe(true);
    expect(shouldPromptConsent(null, declineKey('st1', 'k1'), 'st2', 'k1')).toBe(true);
  });
  it('reads a decline stored as a bare uid as one for a seat with no claim id', () => {
    expect(shouldPromptConsent(null, 'st1', 'st1', null)).toBe(false);
    expect(shouldPromptConsent(null, 'st1', 'st1', 'k1')).toBe(true);
    expect(declinedSeat('st1', 'st1', undefined)).toBe(true);
  });
  it('stays quiet once consented or with no seat', () => {
    expect(shouldPromptConsent(c('st1', 'k1'), null, 'st1', 'k1')).toBe(false);
    expect(shouldPromptConsent(null, 'st1', null, null)).toBe(false);
  });
});

describe('kickVotePassed', () => {
  it('needs every member', () => {
    expect(kickVotePassed(['a', 'b'], ['a', 'b'])).toBe(true);
    expect(kickVotePassed(['a'], ['a', 'b'])).toBe(false);
  });
  it('ignores departed voters', () => {
    expect(kickVotePassed(['a', 'ghost'], ['a', 'b'])).toBe(false);
    expect(kickVotePassed(['a', 'ghost'], ['a'])).toBe(true);
  });
  it('never passes with no members', () => {
    expect(kickVotePassed([], [])).toBe(false);
    expect(kickVotePassed(null, ['a'])).toBe(false);
    expect(kickVotePassed(['a'], null)).toBe(false);
  });
});

describe('kickVoteFields', () => {
  it('adds and rescinds only the caller, pruning departed votes', () => {
    expect(kickVoteFields('st', ['ghost'], ['a', 'b'], 'a', true)).toEqual({ stKickVotes: ['a'] });
    expect(kickVoteFields('st', ['a', 'b'], ['a', 'b', 'c'], 'a', false)).toEqual({ stKickVotes: ['b'] });
  });
  it('clears the seat on the last vote', () => {
    expect(kickVoteFields('st', ['b'], ['a', 'b'], 'a', true)).toEqual({ storytellerUid: null, stClaimId: null, stKickVotes: [] });
  });
  it('clears the seat when the last holdout leaves', () => {
    expect(kickVoteFields('st', ['b', 'c'], ['b', 'c'], 'a')).toEqual({ storytellerUid: null, stClaimId: null, stKickVotes: [] });
    expect(kickVoteFields('st', ['b'], ['b', 'c'], 'a')).toEqual({ stKickVotes: ['b'] });
  });
  it("keeps a staying caller's vote and drops a departing one's", () => {
    expect(kickVoteFields('st', ['a'], ['a', 'b'], 'a')).toEqual({ stKickVotes: ['a'] });
    expect(kickVoteFields('st', ['a'], ['b', 'c'], 'a')).toEqual({ stKickVotes: [] });
  });
  it('never clears an empty seat', () => {
    expect(kickVoteFields(null, ['a'], ['a'], 'a', true)).toEqual({ stKickVotes: ['a'] });
  });
});
