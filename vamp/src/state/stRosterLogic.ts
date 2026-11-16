/* Pure core for the Storyteller roster; the Firestore reads live in persistence.ts */
import type { StatName } from '../data/types';
import type { Clock, Debt } from './character';

export interface RosterTouchstone {
  name: string;
  description: string;
}

export interface StRosterVitals {
  hunger: number;
  humanity: number;
  harm: { superficial: number; aggravated: number };
  maxHP: number;
  stats: Record<StatName, number>;
  disciplines: string[]; /* raw slugs; the card maps them to names */
  convictions: string[];
  /* Paired by index with convictions; a missing entry = no Touchstone yet */
  touchstones: RosterTouchstone[];
}

/* Identity comes from the published member summary; vitals, theme accent, clocks, and debts only from a consented member */
export interface StRosterEntry {
  characterId: string;
  slug: string;
  name: string;
  pronouns: string;
  portraitUrl: string | null;
  playbook: string;
  ageBracket: string;
  consented: boolean;
  vitals: StRosterVitals | null;
  /* null = no custom theme, or locked */
  themeAccent: string | null;
  clocks: Clock[];
  debts: Debt[];
}

export function isStorytellerOf(storytellerUid: string | null | undefined, uid: string | null | undefined): boolean {
  return !!uid && !!storytellerUid && storytellerUid === uid;
}

export function consentMatchesSt(consentUid: string | null | undefined, stUid: string | null | undefined): boolean {
  return !!stUid && !!consentUid && consentUid === stUid;
}

export function partitionByConsent(entries: StRosterEntry[]): { consented: StRosterEntry[]; locked: StRosterEntry[] } {
  const consented: StRosterEntry[] = [];
  const locked: StRosterEntry[] = [];
  for (const e of entries) (e.consented ? consented : locked).push(e);
  return { consented, locked };
}

export function disciplineName(slug: string, disciplines: readonly { slug: string; name: string }[] | null | undefined): string {
  return disciplines?.find(d => d.slug === slug)?.name ?? slug;
}

/* From the ST's POV: 'owed' = owed TO the character, 'owe' = the character owes someone */
export function partitionDebts(debts: Debt[]): { owed: Debt[]; owe: Debt[] } {
  const owed: Debt[] = [];
  const owe: Debt[] = [];
  for (const d of debts) (d.direction === 'owed' ? owed : owe).push(d);
  return { owed, owe };
}

/* Locked members (null vitals, no debts) never appear */
export function rosterDebtGroups(
  entries: StRosterEntry[],
): { characterId: string; name: string; owed: Debt[]; owe: Debt[] }[] {
  return entries
    .filter(e => e.consented && e.debts.length > 0)
    .map(e => ({ characterId: e.characterId, name: e.name, ...partitionDebts(e.debts) }));
}
