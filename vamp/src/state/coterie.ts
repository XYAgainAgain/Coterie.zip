import { signal } from '@preact/signals';
import type { Clock } from './character';
import type { CoterieStatName, StatName, Item, Gift } from '../data/types';
import type { RollLogEntry } from '../dice/types';

export interface CoterieMember {
  characterId: string;
  slug: string;
  name: string;
  pronouns: string;
  portraitUrl: string | null;
  ageBracket: string;
  bp: number;
  playbook: string;
  /* Optional: older docs lack them. Disciplines are raw slugs. */
  stats?: Record<StatName, number>;
  hunger?: number;
  humanity?: number;
  disciplines?: string[];
  convictions?: string[];
  /* Table-owned, not part of the published summary: player and ST both write it, so syncMemberToCoterie preserves it */
  initiative?: number;
}

export interface CoterieState {
  typeName: string;
  stats: Record<CoterieStatName, number>;
  havenDescription: string;
  havenPositives: string[];
  havenNegatives: string[];
  members: CoterieMember[];
  /* Externally owned from here down: each written by its own transaction, applied from every snapshot */
  havenItems: Item[];
  giftQueue: Gift[];
  diceRolls: RollLogEntry[];
  storytellerUid: string | null;
  /* The claim's server time in claimKey form; consents and declines name it, so a re-claimed seat asks again */
  stClaimId: string | null;
  /* Uids voting to remove the ST */
  stKickVotes: string[];
}

export function blankCoterie(): CoterieState {
  return {
    typeName: '',
    stats: { Clout: 0, Cohesion: 0, Charm: 0, Claim: 0, Currency: 0 },
    havenDescription: '',
    havenPositives: [],
    havenNegatives: [],
    members: [],
    havenItems: [],
    giftQueue: [],
    diceRolls: [],
    storytellerUid: null,
    stClaimId: null,
    stKickVotes: [],
  };
}

export const coterieState = signal<CoterieState>(blankCoterie());

/* Mirrors the roster cap in firestore.rules (ownRosterOnly), which can't loop past 16 entries */
export const ROSTER_MAX = 16;
export const ROSTER_FULL_MSG = `This Coterie is full: it holds at most ${ROSTER_MAX} characters.`;

/* Saved together by saveCoterie, from the dirty set */
export type CoterieOwnedField = 'typeName' | 'stats' | 'havenDescription' | 'havenPositives' | 'havenNegatives';

/* A marked field wins over snapshots until its save lands, so edits to different fields can't clobber */
export const coterieDirtyFields = signal<ReadonlySet<CoterieOwnedField>>(new Set());

export function markCoterieDirty(...fields: CoterieOwnedField[]) {
  const next = new Set(coterieDirtyFields.value);
  for (const f of fields) next.add(f);
  coterieDirtyFields.value = next;
}

/* No args clears everything */
export function clearCoterieDirty(fields?: CoterieOwnedField[]) {
  if (!fields) {
    if (coterieDirtyFields.value.size > 0) coterieDirtyFields.value = new Set();
    return;
  }
  if (fields.length === 0) return;
  const next = new Set(coterieDirtyFields.value);
  for (const f of fields) next.delete(f);
  coterieDirtyFields.value = next;
}

export function setCoterieType(name: string, stats: Record<CoterieStatName, number>) {
  coterieState.value = { ...coterieState.value, typeName: name, stats };
  markCoterieDirty('typeName', 'stats');
}

export function setHavenDescription(text: string) {
  coterieState.value = { ...coterieState.value, havenDescription: text };
  markCoterieDirty('havenDescription');
}

export function setHavenPicks(havenPositives: string[], havenNegatives: string[]) {
  coterieState.value = { ...coterieState.value, havenPositives, havenNegatives };
  markCoterieDirty('havenPositives', 'havenNegatives');
}

export const COTERIE_STAT_MIN = -3;
export const COTERIE_STAT_MAX = 3;

export function adjustCoterieStat(stat: CoterieStatName, delta: number) {
  const current = coterieState.value.stats[stat] ?? 0;
  const next = Math.max(COTERIE_STAT_MIN, Math.min(COTERIE_STAT_MAX, current + delta));
  /* A clamped no-op mustn't dirty the field and trigger a redundant save */
  if (next === current) return;
  coterieState.value = {
    ...coterieState.value,
    stats: { ...coterieState.value.stats, [stat]: next },
  };
  markCoterieDirty('stats');
}

type CoterieStats = Record<CoterieStatName, number>;

/* Per stat: one this device changed since the last snapshot keeps the local value, the rest take the remote.
   Returns `local` itself when nothing differs, so the dirty guard's ref check holds. */
export function mergeCoterieStats(local: CoterieStats, remote: CoterieStats, base: CoterieStats): CoterieStats {
  const out = { ...local };
  let same = true;
  for (const k of Object.keys(remote) as CoterieStatName[]) {
    if (local[k] !== base[k]) continue;
    if (out[k] !== remote[k]) { out[k] = remote[k]; same = false; }
  }
  return same ? local : out;
}

/* Only the stats this device changed, so a save can't overwrite another player's edit to a different stat */
export function changedCoterieStats(local: CoterieStats, base: CoterieStats): Partial<CoterieStats> {
  const out: Partial<CoterieStats> = {};
  for (const k of Object.keys(local) as CoterieStatName[]) if (local[k] !== base[k]) out[k] = local[k];
  return out;
}

/* A save's end: success makes the sent values the base, then the snapshot held meanwhile merges against it, so an edit
   made during the save stays pending even when it returns a stat to its old value. Mirrors ackCommit in charSync.ts. */
export function settleCoterieStats(
  local: CoterieStats, base: CoterieStats, sent: Partial<CoterieStats>, held: CoterieStats | null, ok: boolean,
): { stats: CoterieStats; base: CoterieStats } {
  const acked = ok ? { ...base, ...sent } : base;
  if (!held) return { stats: local, base: acked };
  return { stats: mergeCoterieStats(local, held, acked), base: held };
}

/* A snapshot's stats with the values a save committed laid over them, for a snapshot that may predate the commit */
export function pinStats(stats: CoterieStats, pinned: Partial<CoterieStats> | null | undefined): CoterieStats {
  return pinned && Object.keys(pinned).length ? { ...stats, ...pinned } : stats;
}

export const masqueradeClock = signal<Clock>({
  id: 'masquerade',
  name: 'The Masquerade',
  segments: 8,
  filled: 0,
});

/* Keeps a stale snapshot from reverting a local change before its save lands */
export const masqueradeDirty = signal(false);

export function fillMasquerade() {
  const c = masqueradeClock.value;
  if (c.filled >= c.segments) return;
  masqueradeDirty.value = true;
  masqueradeClock.value = { ...c, filled: c.filled + 1 };
}

export function unfillMasquerade() {
  const c = masqueradeClock.value;
  if (c.filled <= 0) return;
  masqueradeDirty.value = true;
  masqueradeClock.value = { ...c, filled: c.filled - 1 };
}
