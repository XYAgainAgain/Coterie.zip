import { signal } from '@preact/signals';
import type { StatName, Item } from '../data/types';
import { canEquip, STASH_ID, HAVEN_ID } from '../data/itemTags';
import { isContainerItem, isDescendant } from '../data/itemTree';
import type { CustomTheme } from '../themes/customTheme';

export interface Debt {
  id: string;
  who: string;
  text: string;
  direction: 'owed' | 'owe';
  state: 'empty' | 'slashed' | 'filled';
}

export interface Modifier {
  id: string;
  type: 'forward' | 'ongoing' | 'hold' | 'advantage' | 'disadvantage';
  value: number;
  target: string | null;
  source: string;
  spendOn?: string;
  stats?: StatName[];
}

export interface Touchstone {
  name: string;
  pronouns: [string, string];
  ageBracket: string;
  description: string;
}

export interface Clock {
  id: string;
  name: string;
  segments: 4 | 6 | 8;
  filled: number;
  condition?: string;
}

export interface Note {
  id: string;
  title: string;
  body: string;
}

export const MANUAL_SOURCE = '(manual)';
export const BLOOD_SURGE_SOURCE = 'Blood Surge';
export const MAX_HOLD_COUNTERS = 3;

export interface Bio {
  apparentAge: string;
  vampiricAge: string;
  pronouns: [string, string];
  height: string;
  weight: string;
  style: string;
  occupation: string;
}

export interface GhoulPatron {
  type: 'npc' | 'pc';
  bloodline: string;
  bp: number;
  vampUrl: string;
}

export interface Portrait {
  url: string;
  x: number; /* object-position %, default 50 */
  y: number;
  scale: number; /* default 1 */
}

export interface PendingUpgrade {
  id: string;
  type: 'bp' | 'discipline-access' | 'discipline-power';
  slug?: string;
  powerName?: string;
  xpCost: number;
}

/* An immediate XP buy, refundable until New Night; queued buys refund through pendingUpgrades */
export type Purchase = { id: string; xpCost: number } & (
  | { type: 'move'; move: string }
  | { type: 'stat'; stat: StatName }
  | { type: 'bp' }
  | { type: 'discipline-access'; slug: string }
  | { type: 'discipline-power'; powerName: string }
  /* Flaws and Banes grant XP, so cost is negative: what actually landed under the cap */
  | { type: 'merit' | 'flaw' | 'bane'; name: string }
  /* Grants XP like a Flaw; from is what an undo restores */
  | { type: 'clan-bane'; from: 'standard' | 'variant' }
);

export interface CharacterState {
  name: string;
  portraits: Portrait[];
  playbook: string;
  predatorType: string;
  ageBracket: string;
  bio: Bio;
  archetypeName: string;
  /* Shown only while the Custom Archetype is active */
  customArchetypeName: string;
  customArchetypeTagline: string;
  stats: Record<StatName, number>;
  unlockedDisciplines: string[];
  startingDisciplines: string[];
  knownPowers: string[];
  knownProjectPowers: string[];
  advancedMoves: string[];
  pendingUpgrades: PendingUpgrade[];
  purchases: Purchase[];
  bp: number;
  hunger: number;
  humanity: number;
  stains: number;
  harm: { superficial: number; aggravated: number };
  xp: number;
  xpTriggers: boolean[];
  debts: Debt[];
  modifiers: Modifier[];
  convictions: string[];
  touchstones: Touchstone[];
  merits: { name: string; xpCost: string; selection?: string }[];
  flaws: { name: string; xpGain: string; selection?: string }[];
  folkloricBanes: { baneName: string; xpGain: string; fromPlaybookBane: boolean }[];
  baneChoice: 'standard' | 'variant' | 'both';
  ghoulPatron: GhoulPatron | null;
  /* An Osirian's past bloodline: a side-grade keeps its Disciplines, a new Osirian picks 1 from it */
  formerPlaybook: string;
  osirianSidegrade: boolean;
  /* null = the device theme */
  customTheme: CustomTheme | null;
  creationComplete: boolean;
  creationStep: string;
  tourComplete: boolean;
  clocks: Clock[];
  notes: Note[];
  initiative: string;
  combatNotes: string;
  /* Remaining = BP − this; resets on New Night */
  bloodSurgesUsed: number;
  /* Spent at will this scene; resets on New Scene */
  bloodSurgeAdvantages: number;
  /* Quick Heal is 1/scene; absent on old docs = false */
  quickHealUsedThisScene?: boolean;
  /* Absent on old docs = expanded */
  bioCollapsed?: boolean;
  items: Item[];
}

export const NOTEBOOK_HELP_ID = '1998';

const NOTEBOOK_HELP_BODY = `# Notebook Help

Your Notebook tab is a scratchpad for anything you want to track during a ***Coterie*** session. Notes support **markdown formatting**, so you can keep things organized and import/export at will. Here's a guide!

***DOUBLE-CLICK ME TO EDIT!***

## Quick Reference

| You Type | You Get |
|--------|--------|
| \`#\`, \`##\`, \`###\`, or \`####\` | headers 1–4 (higher number = smaller text) |
| \`\`*1 asterisk*\`\` | *italic* |
| \`**2 asterisks**\` | **bold** |
| \`***3 asterisks***\` | ***bold italics*** |
| \`~~2 tildes~~\` | ~~strikethrough~~ |
| \`- hyphen w/ space\` | • bulleted lists (I faked this one lol) |
| \`1. number w/ period & space\` | 1. numbered lists |
| \`\` \\\`tilde ticks\\\` \`\` | \`inline code\` |
| \`> right arrow w/ space\` | blockquote |
| \`---\` | horizontal divider |

### Lists

As above, use bullet lists for loose notes:

- Talk to someone about something
- Check if that thing is still a *major problem*
- ~~Mount tablet on inside of coffin lid~~ Bad idea

Numbered lists for plans or sequences (you can indent with spaces too):

1. Scope out the warehouse
   1. Bring binoculars
   2. Pick up some explosives
2. Decide whether to tell the Coterie
3. Drink blood and go to bed

### Blockquotes

Use blockquotes for dramatic moments, ridiculous quotes, or things you want to remember:

> "Some motherfuckers are always trying to ice-skate uphill." —Blade, *Blade (1998)*

---

#### Tips

- **This reference note resets when you click New Session.** Your other notes are safe, private, and synced to this character. You can mess around in this one as much as you want!
- Create separate notes for *NPCs*, **locations**, or ***session logs*** (or whatever). Use the notebook however works best for you.
- Keep session notes concise & evocative. You can delete old stuff, but once it's gone, it's **gone!**`;

export const NOTEBOOK_HELP_NOTE: Note = {
  id: NOTEBOOK_HELP_ID,
  title: 'Notebook Help',
  body: NOTEBOOK_HELP_BODY,
};

/* Also stripMetadata's field whitelist (absent keys drop on load); here so the default signal avoids an import cycle */
export const BLANK_CHARACTER: CharacterState = {
  name: '',
  portraits: [],
  playbook: '',
  predatorType: '',
  ageBracket: '',
  bio: { apparentAge: '', vampiricAge: '', pronouns: ['', ''], height: '', weight: '', style: '', occupation: '' },
  archetypeName: '',
  customArchetypeName: '',
  customArchetypeTagline: '',
  stats: { Blood: 0, Shadow: 0, Resolve: 0, Demeanor: 0, Wits: 0 },
  unlockedDisciplines: [],
  startingDisciplines: [],
  knownPowers: [],
  knownProjectPowers: [],
  advancedMoves: [],
  pendingUpgrades: [],
  purchases: [],
  bp: 0,
  hunger: 0,
  humanity: 7,
  stains: 0,
  harm: { superficial: 0, aggravated: 0 },
  xp: 0,
  xpTriggers: [],
  debts: [],
  modifiers: [],
  convictions: [''],
  touchstones: [{ name: '', pronouns: ['', ''], ageBracket: '', description: '' }],
  merits: [],
  flaws: [],
  folkloricBanes: [],
  baneChoice: 'standard',
  ghoulPatron: null,
  formerPlaybook: '',
  osirianSidegrade: false,
  customTheme: null,
  creationComplete: false,
  creationStep: 'name',
  tourComplete: false,
  clocks: [],
  notes: [{ ...NOTEBOOK_HELP_NOTE }],
  initiative: '',
  combatNotes: '',
  bloodSurgesUsed: 0,
  bloodSurgeAdvantages: 0,
  quickHealUsedThisScene: false,
  bioCollapsed: false,
  items: [],
};

export const character = signal<CharacterState>(structuredClone(BLANK_CHARACTER));

export function updateCharacter(patch: Partial<CharacterState>) {
  character.value = { ...character.value, ...patch };
}

export function setPortraitCrop(index: number, crop: { x: number; y: number; scale: number }) {
  const portraits = character.value.portraits.map((p, i) => (i === index ? { ...p, ...crop } : p));
  character.value = { ...character.value, portraits };
}

export function setCustomTheme(ct: CustomTheme | null) {
  character.value = { ...character.value, customTheme: ct };
}

/* No-ops once the theme is cleared, so a stale edit can't resurrect it; enabling goes through setCustomTheme */
export function patchCustomTheme(patch: Partial<CustomTheme>) {
  const current = character.value.customTheme;
  if (!current) return;
  character.value = { ...character.value, customTheme: { ...current, ...patch } };
}

export function setStats(stats: Record<StatName, number>) {
  character.value = { ...character.value, stats };
}

export function adjustStat(stat: StatName, delta: number, cap: number) {
  const next = { ...character.value.stats };
  next[stat] = Math.max(-1, Math.min(cap, next[stat] + delta));
  character.value = { ...character.value, stats: next };
}

export function learnPower(powerName: string) {
  if (character.value.knownPowers.includes(powerName)) return;
  character.value = {
    ...character.value,
    knownPowers: [...character.value.knownPowers, powerName],
  };
}

export function unlearnPower(powerName: string) {
  character.value = {
    ...character.value,
    knownPowers: character.value.knownPowers.filter(p => p !== powerName),
  };
}

export function learnProjectPower(name: string) {
  if (character.value.knownProjectPowers.includes(name)) return;
  character.value = {
    ...character.value,
    knownProjectPowers: [...character.value.knownProjectPowers, name],
  };
}

export function unlearnProjectPower(name: string) {
  character.value = {
    ...character.value,
    knownProjectPowers: character.value.knownProjectPowers.filter(n => n !== name),
  };
}

export function setHunger(hunger: number) {
  character.value = { ...character.value, hunger: Math.max(0, Math.min(5, hunger)) };
}

/* Lowering BP re-clamps Harm to the new track */
export function setBP(bp: number) {
  const next = { ...character.value, bp: Math.max(0, Math.min(5, bp)) };
  next.harm = clampHarm(next, next.harm.superficial, next.harm.aggravated);
  character.value = next;
}

export function setXP(xp: number) {
  character.value = { ...character.value, xp: Math.max(0, Math.min(10, xp)) };
}

export function setHumanity(humanity: number, stains: number) {
  const h = Math.max(0, Math.min(10, humanity));
  /* Stains fill the track right of Humanity */
  character.value = {
    ...character.value,
    humanity: h,
    stains: Math.max(0, Math.min(10 - h, stains)),
  };
}

export const BP_HP: Record<number, number> = { 0: 6, 1: 6, 2: 9, 3: 12, 4: 15, 5: 18 };

/* Fortitude's Resilience Perk, automatic with access */
export function fortitudeBonusHP(char: CharacterState): number {
  const hasFortitude = char.unlockedDisciplines.includes('fortitude')
    || char.startingDisciplines.includes('fortitude');
  return hasFortitude ? Math.max(1, char.bp) : 0;
}

export function maxHPFor(char: CharacterState): number {
  return (BP_HP[char.bp] ?? 6) + fortitudeBonusHP(char);
}

function clampHarm(char: CharacterState, superficial: number, aggravated: number): CharacterState['harm'] {
  const hp = maxHPFor(char);
  const agg = Math.min(Math.max(0, aggravated), hp);
  const sup = Math.min(Math.max(0, superficial), hp - agg);
  return { superficial: sup, aggravated: agg };
}

export function setHarm(superficial: number, aggravated: number) {
  character.value = {
    ...character.value,
    harm: clampHarm(character.value, superficial, aggravated),
  };
}

export interface StainOutcome {
  humanity: number;
  stains: number;
  lostHumanity: boolean;
}

/* Stains cost 1 Humanity at 5 or a full track, whichever first; extras roll toward the next loss */
export function applyStain(humanity: number, stains: number, count = 1): StainOutcome {
  const threshold = (hum: number) => Math.max(1, Math.min(5, 10 - hum));
  let h = humanity;
  let s = stains + count;
  while (s >= threshold(h)) {
    s -= threshold(h);
    h = Math.max(0, h - 1);
  }
  return { humanity: h, stains: s, lostHumanity: h < humanity || s < stains + count };
}

export interface RemorseOutcome {
  humanity: number;
  stains: number;
  safe: boolean;
}

/* Roll strictly over your Stains to hold Humanity, else lose 1. Either way, Stains clear. */
export function resolveRemorse(humanity: number, stains: number, roll: number): RemorseOutcome {
  const safe = roll > stains;
  return { humanity: safe ? humanity : Math.max(0, humanity - 1), stains: 0, safe };
}

export function superficialHealAmount(bp: number): number {
  return Math.max(1, bp);
}

export function aggravatedHealAmount(bp: number): number {
  return 1 + bp;
}

export interface SlumberHealOutcome {
  superficial: number;
  aggravated: number;
  superficialHealed: number;
  aggravatedHealed: number;
}

/* hungerAtBed is the Hunger slept at, before the wake +1 */
export function slumberHeal(
  harm: { superficial: number; aggravated: number },
  bp: number,
  hungerAtBed: number,
  fedLastNight: boolean,
): SlumberHealOutcome {
  let superficial = harm.superficial;
  let aggravated = harm.aggravated;
  let superficialHealed = 0;
  let aggravatedHealed = 0;

  if (fedLastNight) {
    superficialHealed = superficial;
    superficial = 0;
  }
  if (hungerAtBed <= 2) {
    const next = Math.max(0, aggravated - aggravatedHealAmount(bp));
    aggravatedHealed = aggravated - next;
    aggravated = next;
  }
  return { superficial, aggravated, superficialHealed, aggravatedHealed };
}

export function fireXPTrigger(index: number) {
  const prev = character.value.xpTriggers;
  if (prev[index]) return;
  /* Dense on purpose: a sparse slot reads as undefined, which Firestore can't store */
  const triggers = Array.from({ length: Math.max(prev.length, index + 1) }, (_, i) => prev[i] === true);
  triggers[index] = true;
  character.value = {
    ...character.value,
    xpTriggers: triggers,
    xp: Math.min(character.value.xp + 1, 10),
  };
}

export function addClock(name: string, segments: 4 | 6 | 8, condition?: string) {
  const clock: Clock = {
    id: crypto.randomUUID(),
    name,
    segments,
    filled: 0,
    ...(condition ? { condition } : {}),
  };
  character.value = {
    ...character.value,
    clocks: [...character.value.clocks, clock],
  };
}

export function removeClock(id: string) {
  character.value = {
    ...character.value,
    clocks: character.value.clocks.filter(c => c.id !== id),
  };
}

export function fillClockSegment(id: string) {
  character.value = {
    ...character.value,
    clocks: character.value.clocks.map(c =>
      c.id === id && c.filled < c.segments
        ? { ...c, filled: c.filled + 1 }
        : c
    ),
  };
}

export function unfillClockSegment(id: string) {
  character.value = {
    ...character.value,
    clocks: character.value.clocks.map(c =>
      c.id === id && c.filled > 0
        ? { ...c, filled: c.filled - 1 }
        : c
    ),
  };
}

export function addModifier(mod: Omit<Modifier, 'id' | 'value'> & { value?: number }) {
  if (mod.type === 'hold') {
    const holdCount = character.value.modifiers.filter(m => m.type === 'hold').length;
    if (holdCount >= MAX_HOLD_COUNTERS) return;
  }
  const full: Modifier = {
    id: crypto.randomUUID(),
    type: mod.type,
    value: mod.value ?? (mod.type === 'advantage' || mod.type === 'disadvantage' ? 0 : 1),
    target: mod.target,
    source: mod.source,
    ...(mod.spendOn ? { spendOn: mod.spendOn } : {}),
    ...(mod.stats && mod.stats.length ? { stats: mod.stats } : {}),
  };
  character.value = {
    ...character.value,
    modifiers: [...character.value.modifiers, full],
  };
}

export function removeModifier(id: string) {
  character.value = {
    ...character.value,
    modifiers: character.value.modifiers.filter(m => m.id !== id),
  };
}

/* A Forward/Ongoing that reaches 0 leaves the list, as with the bar's quick steppers. */
export function adjustModifierValue(id: string, delta: number) {
  const updated: Modifier[] = [];
  for (const m of character.value.modifiers) {
    if (m.id !== id) { updated.push(m); continue; }
    if (m.type === 'advantage' || m.type === 'disadvantage') { updated.push(m); continue; }
    const next = m.type === 'hold'
      ? Math.max(0, m.value + delta)
      : Math.max(-5, Math.min(5, m.value + delta));
    if (m.type === 'hold' ? next <= 0 : next === 0) continue;
    updated.push({ ...m, value: next });
  }
  character.value = { ...character.value, modifiers: updated };
}

export function clearForwards(rolledStat?: StatName) {
  character.value = {
    ...character.value,
    modifiers: character.value.modifiers.filter(m => {
      if (m.type !== 'forward') return true;
      if (!rolledStat || !m.stats) return false;
      return !m.stats.includes(rolledStat);
    }),
  };
}

export function clearHolds() {
  character.value = {
    ...character.value,
    modifiers: character.value.modifiers.filter(m => m.type !== 'hold'),
  };
}

/* The rules forbid re-activating until the previous surge is spent or expires */
export function bloodSurgeActive(): boolean {
  const char = character.value;
  return char.bloodSurgeAdvantages > 0
    || char.modifiers.some(m => m.type === 'advantage' && m.source === BLOOD_SURGE_SOURCE);
}

export function bankBloodSurge(amount: number) {
  character.value = {
    ...character.value,
    bloodSurgeAdvantages: amount,
    bloodSurgesUsed: character.value.bloodSurgesUsed + 1,
  };
}

/* Banks BP advantages and arms one more on the next roll (BP+1 total) */
export function bloodSurge(bp: number) {
  bankBloodSurge(bp);
  addModifier({ type: 'advantage', target: null, source: BLOOD_SURGE_SOURCE });
}

/* One-shot, consumed when the roll fires */
export function armBloodSurge() {
  const char = character.value;
  if (char.bloodSurgeAdvantages <= 0) return;
  if (char.modifiers.some(m => m.type === 'advantage' && m.source === BLOOD_SURGE_SOURCE)) return;
  character.value = { ...char, bloodSurgeAdvantages: char.bloodSurgeAdvantages - 1 };
  addModifier({ type: 'advantage', target: null, source: BLOOD_SURGE_SOURCE });
}

/* Disarming refunds the banked advantage */
export function toggleBloodSurge() {
  const char = character.value;
  const armed = char.modifiers.some(m => m.type === 'advantage' && m.source === BLOOD_SURGE_SOURCE);
  if (!armed) { armBloodSurge(); return; }
  character.value = {
    ...char,
    bloodSurgeAdvantages: char.bloodSurgeAdvantages + 1,
    modifiers: char.modifiers.filter(m => !(m.type === 'advantage' && m.source === BLOOD_SURGE_SOURCE)),
  };
}

/* One-shot like Forward; also consumes an armed surge */
export function clearDiceMode() {
  character.value = {
    ...character.value,
    modifiers: character.value.modifiers.filter(m => m.type !== 'advantage' && m.type !== 'disadvantage'),
  };
}

/* Single-die checks spend the manual dice mode but never an armed surge, which they can't use. */
export function clearCheckDiceMode() {
  character.value = {
    ...character.value,
    modifiers: character.value.modifiers.filter(m =>
      m.type !== 'disadvantage' && !(m.type === 'advantage' && m.source !== BLOOD_SURGE_SOURCE)),
  };
}

export function newScene() {
  character.value = {
    ...character.value,
    modifiers: character.value.modifiers.filter(m =>
      m.type !== 'forward' && m.type !== 'hold'
      && !(m.type === 'advantage' && m.source === BLOOD_SURGE_SOURCE)
    ),
    bloodSurgeAdvantages: 0,
    quickHealUsedThisScene: false,
    initiative: '',
    combatNotes: '',
  };
}

function quickAdjustUniversal(type: 'forward' | 'ongoing', delta: number) {
  const mods = character.value.modifiers;
  const existing = mods.find(m => m.type === type && m.source === MANUAL_SOURCE && !m.target && !m.stats);
  if (existing) {
    const next = Math.max(-5, Math.min(5, existing.value + delta));
    if (next === 0) {
      removeModifier(existing.id);
    } else {
      character.value = {
        ...character.value,
        modifiers: mods.map(m => m.id === existing.id ? { ...m, value: next } : m),
      };
    }
  } else if (delta !== 0) {
    addModifier({ type, value: Math.max(-5, Math.min(5, delta)), target: null, source: MANUAL_SOURCE });
  }
}

export function quickAdjustForward(delta: number) { quickAdjustUniversal('forward', delta); }
export function quickAdjustOngoing(delta: number) { quickAdjustUniversal('ongoing', delta); }

export function quickAddHold() {
  const holdCount = character.value.modifiers.filter(m => m.type === 'hold').length;
  if (holdCount >= MAX_HOLD_COUNTERS) return;
  addModifier({ type: 'hold', value: 1, target: null, source: MANUAL_SOURCE });
}

/* An armed surge goes back to the bank */
function clearDiceSide(type: 'advantage' | 'disadvantage') {
  const char = character.value;
  const surgeArmed = type === 'advantage'
    && char.modifiers.some(m => m.type === 'advantage' && m.source === BLOOD_SURGE_SOURCE);
  character.value = {
    ...char,
    bloodSurgeAdvantages: char.bloodSurgeAdvantages + (surgeArmed ? 1 : 0),
    modifiers: char.modifiers.filter(m => m.type !== type),
  };
}

// A standing opposite (any source) cancels to Flat first, so one click never jumps across
function quickToggleEither(self: 'advantage' | 'disadvantage', other: 'advantage' | 'disadvantage') {
  const mods = character.value.modifiers;
  if (mods.some(m => m.type === other)) { clearDiceSide(other); return; }
  if (mods.some(m => m.type === self)) { clearDiceSide(self); return; }
  addModifier({ type: self, target: null, source: MANUAL_SOURCE });
}

export function quickToggleAdvantage() { quickToggleEither('advantage', 'disadvantage'); }

export function addDebt(direction: 'owed' | 'owe', who: string, text: string) {
  character.value = {
    ...character.value,
    debts: [...character.value.debts, { id: crypto.randomUUID(), who, text, direction, state: 'empty' }],
  };
}

export function removeDebt(id: string) {
  character.value = {
    ...character.value,
    debts: character.value.debts.filter(d => d.id !== id),
  };
}

export function updateDebt(id: string, patch: Partial<Pick<Debt, 'who' | 'text'>>) {
  character.value = {
    ...character.value,
    debts: character.value.debts.map(d =>
      d.id === id ? { ...d, ...patch } : d
    ),
  };
}

export function cycleDebtState(id: string, reverse: boolean) {
  const cycle: Debt['state'][] = ['empty', 'slashed', 'filled'];
  character.value = {
    ...character.value,
    debts: character.value.debts.map(d => {
      if (d.id !== id) return d;
      /* An unknown state reads as empty, the same baseline in both directions */
      const idx = Math.max(0, cycle.indexOf(d.state));
      const next = reverse
        ? cycle[(idx - 1 + cycle.length) % cycle.length]
        : cycle[(idx + 1) % cycle.length];
      return { ...d, state: next };
    }),
  };
}

export function quickToggleDisadvantage() { quickToggleEither('disadvantage', 'advantage'); }


export function removePendingUpgrade(id: string) {
  const upgrade = character.value.pendingUpgrades.find(u => u.id === id);
  if (!upgrade) return;
  character.value = {
    ...character.value,
    xp: Math.min(10, Math.max(0, character.value.xp + upgrade.xpCost)),
    pendingUpgrades: character.value.pendingUpgrades.filter(u => u.id !== id),
  };
}

function applyPendingUpgrades() {
  const pending = character.value.pendingUpgrades;
  if (pending.length === 0) return;

  let newBP = character.value.bp;
  const newDisciplines = [...character.value.unlockedDisciplines];
  const newPowers = [...character.value.knownPowers];
  /* An upgrade the sheet already has (BP maxed, access or Power added by hand) refunds its XP */
  let refund = 0;

  for (const u of pending) {
    if (u.type === 'bp' && newBP < 5) {
      newBP += 1;
    } else if (u.type === 'discipline-access' && u.slug && !newDisciplines.includes(u.slug)) {
      newDisciplines.push(u.slug);
    } else if (u.type === 'discipline-power' && u.powerName && !newPowers.includes(u.powerName)) {
      newPowers.push(u.powerName);
    } else {
      refund += u.xpCost;
    }
  }

  character.value = {
    ...character.value,
    xp: Math.min(10, character.value.xp + refund),
    bp: newBP,
    unlockedDisciplines: newDisciplines,
    knownPowers: newPowers,
    pendingUpgrades: [],
  };
}

export function newNight(fedLastNight = false): SlumberHealOutcome {
  /* Healing uses the BP and Hunger slept with, not BP a pending upgrade grants on waking */
  const { harm: harmAtBed, bp: bpAtBed, hunger: hungerAtBed } = character.value;
  applyPendingUpgrades();
  const heal = slumberHeal(harmAtBed, bpAtBed, hungerAtBed, fedLastNight);
  character.value = {
    ...character.value,
    hunger: Math.min(5, hungerAtBed + 1),
    harm: { superficial: heal.superficial, aggravated: heal.aggravated },
    purchases: [],
    bloodSurgesUsed: 0,
    bloodSurgeAdvantages: 0,
    quickHealUsedThisScene: false,
    modifiers: character.value.modifiers.filter(m => !(m.type === 'advantage' && m.source === BLOOD_SURGE_SOURCE)),
  };
  return heal;
}

export function newSession() {
  const notes = character.value.notes.map(n =>
    n.id === NOTEBOOK_HELP_ID ? { ...NOTEBOOK_HELP_NOTE } : n,
  );
  if (!notes.some(n => n.id === NOTEBOOK_HELP_ID)) {
    notes.unshift({ ...NOTEBOOK_HELP_NOTE });
  }
  character.value = {
    ...character.value,
    xpTriggers: Array.from(character.value.xpTriggers, () => false),
    notes,
  };
}

export function addNote(title: string, body: string) {
  character.value = {
    ...character.value,
    notes: [...character.value.notes, { id: crypto.randomUUID(), title, body }],
  };
}

export function removeNote(id: string) {
  character.value = {
    ...character.value,
    notes: character.value.notes.filter(n => n.id !== id),
  };
}

export function updateNote(id: string, patch: Partial<Pick<Note, 'title' | 'body'>>) {
  character.value = {
    ...character.value,
    notes: character.value.notes.map(n =>
      n.id === id ? { ...n, ...patch } : n
    ),
  };
}

export function reorderNotes(fromIndex: number, toIndex: number) {
  const notes = [...character.value.notes];
  /* A drag index can go stale when a sync or delete lands mid-drag */
  if (fromIndex < 0 || fromIndex >= notes.length || toIndex < 0 || toIndex >= notes.length) return;
  const [moved] = notes.splice(fromIndex, 1);
  notes.splice(toIndex, 0, moved);
  character.value = { ...character.value, notes };
}

function setItems(items: Item[]) {
  character.value = { ...character.value, items };
}

export function addItem(init: Partial<Item> & { name: string; type: Item['type'] }): string {
  const id = crypto.randomUUID();
  const item: Item = {
    id,
    name: init.name,
    type: init.type,
    tags: init.tags ?? [],
    description: init.description ?? '',
    qty: init.qty ?? 1,
    equipped: init.equipped ?? false,
    isContainer: init.isContainer ?? false,
    containerId: init.containerId ?? null,
  };
  setItems([...character.value.items, item]);
  return id;
}

/* A patch can't leave a stowed or non-equippable item equipped */
export function updateItem(id: string, patch: Partial<Omit<Item, 'id'>>) {
  setItems(character.value.items.map(i => {
    if (i.id !== id) return i;
    const next = { ...i, ...patch };
    if (next.equipped && !canEquip(next)) next.equipped = false;
    return next;
  }));
}

/* Children move up to the container's location rather than orphaning */
export function removeItem(id: string) {
  const items = character.value.items;
  const removed = items.find(i => i.id === id);
  let next = items.filter(i => i.id !== id);
  if (removed && isContainerItem(removed)) {
    next = next.map(i => (i.containerId === id ? { ...i, containerId: removed.containerId ?? null } : i));
  }
  setItems(next);
}

export function moveItem(id: string, target: string | null) {
  const items = character.value.items;
  const item = items.find(i => i.id === id);
  if (!item) return;

  /* Haven moves go through depositToHaven, since Haven items live in the Coterie doc */
  if (target === HAVEN_ID) return;
  if (target !== null && target !== STASH_ID) {
    if (target === id || isDescendant(items, id, target!)) return;
    const dest = items.find(i => i.id === target);
    if (!dest || !isContainerItem(dest)) return;
  }

  setItems(items.map(i =>
    i.id === id
      ? { ...i, containerId: target, equipped: target === null ? i.equipped : false }
      : i,
  ));
}

export function setItemQty(id: string, qty: number) {
  if (!Number.isFinite(qty)) return;
  const q = Math.max(1, Math.floor(qty));
  setItems(character.value.items.map(i => (i.id === id ? { ...i, qty: q } : i)));
}

/* Children move to where the container lived, so Stash contents don't leak to Carried */
export function setItemContainer(id: string, isContainer: boolean) {
  let next = character.value.items.map(i => (i.id === id ? { ...i, isContainer } : i));
  if (!isContainer) {
    const fallback = next.find(i => i.id === id)?.containerId ?? null;
    next = next.map(i => (i.containerId === id ? { ...i, containerId: fallback } : i));
  }
  setItems(next);
}

export function toggleEquip(id: string) {
  setItems(character.value.items.map(i => {
    if (i.id !== id || !canEquip(i)) return i;
    return { ...i, equipped: !i.equipped };
  }));
}

export function removeQtyFromItem(id: string, amount: number) {
  setItems(character.value.items.flatMap(i => {
    if (i.id !== id) return [i];
    const left = i.qty - amount;
    return left > 0 ? [{ ...i, qty: left }] : [];
  }));
}

/* Idempotent on id, so a re-claim from a stale queue no-ops */
export function receiveItem(item: Item) {
  if (character.value.items.some(i => i.id === item.id)) return;
  setItems([...character.value.items, item]);
}

/* Called before a gifted container leaves, so its contents don't strand */
export function freeContainerChildren(containerId: string) {
  const items = character.value.items;
  const fallback = items.find(i => i.id === containerId)?.containerId ?? null;
  setItems(items.map(i => i.containerId === containerId ? { ...i, containerId: fallback } : i));
}

export function receiveItems(incoming: Item[]) {
  const have = new Set(character.value.items.map(i => i.id));
  const fresh = incoming.filter(i => !have.has(i.id));
  if (fresh.length) setItems([...character.value.items, ...fresh]);
}

export function removeItems(ids: Set<string>) {
  setItems(character.value.items.filter(i => !ids.has(i.id)));
}
