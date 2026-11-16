export type ResultTier = 'fanged' | 'failure' | 'mixed' | 'success' | 'crit';

export type RollMode = 'standard' | 'fast' | 'no3d';

export type Theme = 'night' | 'sunset' | 'abyss';

export interface RollResult {
  dice: number[];
  total: number;
  timestamp: number;
}

export interface MoveRollResult extends RollResult {
  kept: number[];
  dropped: number[];
  stat: string;
  modifier: number;
  tier: ResultTier;
  context: string;
}

/* Structured pieces, not markup, so a Storyteller pass can blank dice and total.
   Optional keys are omitted, never undefined (Firestore). */
export interface RollLogEntry {
  id: string;
  who: string;          /* character name */
  characterId: string;  /* for "You" vs name at render */
  ts: number;
  kept: number[];
  dropped: number[];
  statName: string;     /* '' for raw rolls and checks */
  statValue: number;
  forwardMod: number;
  ongoingMod: number;
  hungerMod?: number;   /* Hunger 3+ penalty; absent or 0 when waived */
  baneMod?: number;     /* Inner Song on Wits; 0 when two sixes waive it */
  total: number;
  tier?: ResultTier;    /* absent for raw rolls */
  label?: string;       /* 'Hunger Check' | 'Remorse' | 'Quick Heal' | 'Blood Surge' | '3d6' */
  outcome?: string;     /* compact result for checks: 'Resisted', '+1 Hunger', etc. */
  secret?: boolean;     /* no data written; renders as "Storyteller rolled something." */
}

export interface DiceConfig {
  rollMode: RollMode;
  theme: Theme;
  autoHideDelay: number;
  soundEnabled: boolean;
  hapticEnabled: boolean;
  masterVolume: number;
}

export const DEFAULT_CONFIG: DiceConfig = {
  rollMode: 'standard',
  theme: 'night',
  autoHideDelay: 2500,
  soundEnabled: true,
  hapticEnabled: false,
  masterVolume: 0.8,
};

/* Kept dice are post-Advantage/Disadvantage */
export function classifyRoll(total: number, kept: number[]): ResultTier {
  if (kept.length === 2 && kept.every(d => d === 1)) return 'fanged';
  if (total >= 12) return 'crit';
  if (total >= 10) return 'success';
  if (total >= 7) return 'mixed';
  return 'failure';
}
