import { computed, signal, effect } from '@preact/signals';
import { character, maxHPFor, BLOOD_SURGE_SOURCE, type CharacterState } from './character';
import { tagNumber } from '../data/itemTags';
import { parseHuntingStat, parsePrerequisites, prereqKey, prereqMet } from '../data/transforms';
import type {
  StatName, Playbook, PredatorType, Discipline,
  Power, Prerequisite, PrereqOption, AgeBracket, ProjectPower,
} from '../data/types';
import type { GameData } from '../data/loader';
import { EXCLUSIVE_DISCIPLINES, FORMER_PLAYBOOK_EXCLUDED, formerDisciplinePool, getDisciplineConfig } from './disciplineConfig';

export const gameData = signal<GameData | null>(null);

export const currentPlaybook = computed<Playbook | null>(() => {
  const data = gameData.value;
  if (!data) return null;
  return data.playbooks.find(p => p.name === character.value.playbook) ?? null;
});

/* Ghouls have no Predator Type, so a stale one on a Ghoul sheet never grants anything */
export const currentPredatorType = computed<PredatorType | null>(() => {
  const data = gameData.value;
  if (!data || character.value.playbook === 'Ghoul') return null;
  return data.predatorTypes.find(p => p.name === character.value.predatorType) ?? null;
});

export const currentAgeBracket = computed<AgeBracket | null>(() => {
  const data = gameData.value;
  if (!data) return null;
  return data.ageBrackets.find(a => a.name === character.value.ageBracket) ?? null;
});

export const huntingStat = computed<StatName | null>(() => {
  const pt = currentPredatorType.value;
  if (!pt) return null;
  return parseHuntingStat(pt.huntingStat);
});

/* A brand-new Osirian's chosen former Playbook, null while unchosen; undefined for anyone
   else, side-grades included, since their kept Disciplines need no pick */
export function brandNewOsirianFormer(char: CharacterState, data: GameData | null): Playbook | null | undefined {
  if (char.playbook !== 'Osirian' || char.osirianSidegrade) return undefined;
  if (FORMER_PLAYBOOK_EXCLUDED.has(char.formerPlaybook)) return null;
  return data?.playbooks.find(p => p.name === char.formerPlaybook) ?? null;
}

/* The pool a brand-new Osirian picks its 1 Discipline from, or undefined when there's none */
export function osirianFormerPool(char: CharacterState, data: GameData | null): string[] | undefined {
  const former = brandNewOsirianFormer(char, data);
  return former && data ? formerDisciplinePool(former, data.disciplines.map(d => d.slug)) : undefined;
}

/* Disciplines an Osirian's past bloodline adds to its options when judging Predator Type overlap:
   a side-grade's whole old option list, a brand-new Osirian's former pool */
export function osirianOverlapPool(char: CharacterState, data: GameData | null): string[] | undefined {
  if (!char.osirianSidegrade || char.playbook !== 'Osirian') return osirianFormerPool(char, data);
  const former = data?.playbooks.find(p => p.name === char.formerPlaybook);
  return former ? getDisciplineConfig(former, data!.disciplines.map(d => d.slug)).options.map(o => o.slug) : undefined;
}

/* Disciplines auto-granted by Playbook text (e.g. "granted", "exclusive access") */
export const grantedDisciplineSlugs = computed<Set<string>>(() =>
  computeGrantedDisciplineSlugs(currentPlaybook.value, currentPredatorType.value, gameData.value,
    osirianOverlapPool(character.value, gameData.value)),
);

export function computeGrantedDisciplineSlugs(
  pb: Playbook | null, pt: PredatorType | null, data: GameData | null, formerPool?: string[],
): Set<string> {
  if (!pb || !data) return new Set();

  const granted = new Set<string>();
  const slugify = (name: string) => name.toLowerCase().replace(/\s+/g, '-');
  const raw = pb.disciplines;

  /* Extract linked discipline names */
  const linkedNames: string[] = [];
  for (const match of raw.matchAll(/\[([^\]]+)\]\([^)]+\)/g)) {
    linkedNames.push(match[1].replace(/\*\*/g, ''));
  }

  if (pb.name === 'Thin-Blood') {
    granted.add(slugify('Thin-Blood Alchemy'));
  } else if (/granted|automatically\s+receive|exclusive\s+access/i.test(raw) && linkedNames.length >= 1) {
    granted.add(slugify(linkedNames[0]));
  }

  /* PT discipline counts as granted if it doesn't overlap with Playbook options */
  if (pt && pb.name !== 'Ghoul') {
    const ptDisc = data.disciplines.find(
      d => d.name.toLowerCase() === pt.discipline.toLowerCase()
    );
    if (ptDisc) {
      const pbOptionSlugs = [...linkedNames.map(n => slugify(n)), ...(formerPool ?? [])];
      /* Mirrors getDisciplineConfig: "Choose any N" or no linked names means every Discipline is an option */
      const optionsAreAll = pb.name !== 'Thin-Blood'
        && (/choose\s+any\s+\d+/i.test(raw) || linkedNames.length === 0);
      if (!optionsAreAll && !pbOptionSlugs.includes(ptDisc.slug)) {
        granted.add(ptDisc.slug);
      }
    }
  }

  return granted;
}

/* A Discipline the old PT auto-granted leaves with it (Powers included) unless the new PT or
   the Playbook still grants it; a Discipline the player picked is never touched. */
export function predatorTypeChangePatch(newPtName: string): Partial<CharacterState> {
  const patch: Partial<CharacterState> = { predatorType: newPtName };
  const data = gameData.value;
  const pb = currentPlaybook.value;
  const c = character.value;
  if (!data || !pb || newPtName === c.predatorType) return patch;

  const pool = osirianOverlapPool(c, data);
  const oldGranted = computeGrantedDisciplineSlugs(pb, currentPredatorType.value, data, pool);
  const newPt = data.predatorTypes.find(p => p.name === newPtName) ?? null;
  const newGranted = computeGrantedDisciplineSlugs(pb, newPt, data, pool);
  const dropped = [...oldGranted].filter(s => !newGranted.has(s));
  if (dropped.length === 0) return patch;

  const unlocked = c.unlockedDisciplines.filter(s => !dropped.includes(s));
  const keptDiscs = data.disciplines.filter(d => unlocked.includes(d.slug));
  const droppedDiscs = data.disciplines.filter(d => dropped.includes(d.slug));
  const keptPowers = new Set(keptDiscs.flatMap(d => d.powers.map(p => p.name)));
  const keptPP = new Set(keptDiscs.flatMap(d => (d.projectPowers ?? []).map(p => p.name)));
  const droppedPowers = new Set(droppedDiscs.flatMap(d => d.powers.map(p => p.name)));
  const droppedPP = new Set(droppedDiscs.flatMap(d => (d.projectPowers ?? []).map(p => p.name)));
  const lost = (name: string | undefined) => !!name && droppedPowers.has(name) && !keptPowers.has(name);
  /* Queued or bought-tonight Powers leaving with the Discipline refund their XP */
  const lostUpgrades = c.pendingUpgrades.filter(u => u.type === 'discipline-power' && lost(u.powerName));
  const lostBuys = c.purchases.filter(p => p.type === 'discipline-power' && lost(p.powerName));
  const refund = [...lostUpgrades, ...lostBuys].reduce((sum, x) => sum + x.xpCost, 0);
  return {
    ...patch,
    unlockedDisciplines: unlocked,
    knownPowers: c.knownPowers.filter(n => !lost(n)),
    knownProjectPowers: c.knownProjectPowers.filter(n => !droppedPP.has(n) || keptPP.has(n)),
    ...(refund > 0 ? {
      pendingUpgrades: c.pendingUpgrades.filter(u => !lostUpgrades.includes(u)),
      purchases: c.purchases.filter(p => !lostBuys.includes(p)),
      xp: Math.min(10, c.xp + refund),
    } : {}),
  };
}

/* All Discipline slugs listed on the Playbook text + PT Discipline = "starting" for XP cost */
export const startingDisciplineSlugs = computed<Set<string>>(() => {
  const pb = currentPlaybook.value;
  const pt = currentPredatorType.value;
  const data = gameData.value;
  if (!pb || !data) return new Set();

  const slugify = (name: string) => name.toLowerCase().replace(/\s+/g, '-');
  const slugs = new Set<string>();

  /* Extract all linked Discipline names from Playbook text */
  const allSlugs = data.disciplines.map(d => d.slug);
  for (const match of pb.disciplines.matchAll(/\[([^\]]+)\]\([^)]+\)/g)) {
    const name = match[1].replace(/\*\*/g, '');
    const slug = slugify(name);
    if (allSlugs.includes(slug)) slugs.add(slug);
  }

  /* Caitiff "Choose any 2": their creation picks are starting Disciplines */
  if (/choose\s+any\s+\d+/i.test(pb.disciplines)) {
    for (const s of character.value.startingDisciplines) slugs.add(s);
  }

  /* PT Discipline also counts as starting */
  if (pt && pb.name !== 'Ghoul') {
    const ptDisc = data.disciplines.find(
      d => d.name.toLowerCase() === pt.discipline.toLowerCase()
    );
    if (ptDisc) slugs.add(ptDisc.slug);
  }

  return slugs;
});

export function isExclusiveDiscipline(slug: string): boolean {
  return EXCLUSIVE_DISCIPLINES.has(slug);
}

export function disciplineAccessCost(slug: string): number {
  const isStarting = startingDisciplineSlugs.value.has(slug);
  const base = isStarting ? 3 : 5;
  const char = character.value;
  if (char.playbook === 'Caitiff' && !isStarting) {
    return base + Math.max(1, char.bp);
  }
  return base;
}

export function powerXPCost(level: number, disciplineSlug: string): number {
  const base = 1 + level;
  const char = character.value;
  const isStarting = startingDisciplineSlugs.value.has(disciplineSlug);
  if (char.playbook === 'Caitiff' && !isStarting) {
    return base + Math.max(1, char.bp);
  }
  return base;
}

/* For range values like "1–5", returns the minimum; for fixed values like "3", returns 3 */
export function parseXPValue(str: string): number {
  const range = str.match(/(\d+)\s*[–\-]\s*(\d+)/);
  if (range) return parseInt(range[1], 10);
  return parseInt(str.replace(/[^0-9]/g, ''), 10) || 0;
}

/* Baali Holy Repulsion: 3 mandatory Folkloric Banes at half their combined XP (+3, not +6) */
export const BAALI_GRANTED_BANE_NAMES = ['Holy Water', "Ding-Dong Don't", 'Holy Symbols'];

export function baaliGrantedBaneEntries(data: GameData | null = gameData.value): CharacterState['folkloricBanes'] {
  const all = data?.optionalExtras?.folkloricBanes ?? [];
  return BAALI_GRANTED_BANE_NAMES.map(name => ({
    baneName: name,
    xpGain: all.find(b => b.baneName === name)?.xpGain ?? '+0 XP',
    fromPlaybookBane: true,
  }));
}

/* Halved XP contribution of auto-granted Banes (entries keep their real xpGain) */
export function grantedBaneXP(banes: CharacterState['folkloricBanes']): number {
  const full = banes.filter(b => b.fromPlaybookBane)
    .reduce((sum, b) => sum + parseXPValue(b.xpGain), 0);
  return Math.floor(full / 2);
}

/* Order-independent starting-XP pool: BP grant + Flaw/Bane/Both-Bane gains, capped at 10.
   Single source of truth for creation XP; handlers derive spendable XP as pool − already-spent. */
export function startingXPPool(char: CharacterState): number {
  const bpBase = Math.max(1, char.bp) * 2;
  const flawXP = char.flaws.reduce((sum, f) => sum + parseXPValue(f.xpGain), 0);
  const baneXP = char.folkloricBanes.filter(b => !b.fromPlaybookBane)
    .reduce((sum, b) => sum + parseXPValue(b.xpGain), 0) + grantedBaneXP(char.folkloricBanes);
  const variantXP = char.baneChoice === 'both' ? 5 : 0;
  return Math.min(10, bpBase + flawXP + baneXP + variantXP);
}

export function xpRange(str: string): [number, number] | null {
  const m = str.match(/(\d+)\s*[–\-]\s*(\d+)/);
  if (!m) return null;
  return [parseInt(m[1], 10), parseInt(m[2], 10)];
}

export const availableDisciplines = computed<string[]>(() => {
  const data = gameData.value;
  const pt = currentPredatorType.value;
  const char = character.value;
  if (!data) return [];

  const slugs = new Set(char.unlockedDisciplines);

  if (pt) {
    const ptDisc = data.disciplines.find(
      d => d.name.toLowerCase() === pt.discipline.toLowerCase()
    );
    if (ptDisc) slugs.add(ptDisc.slug);
  }

  return [...slugs];
});

export const accessibleDisciplineData = computed<Discipline[]>(() => {
  const data = gameData.value;
  const slugs = availableDisciplines.value;
  if (!data) return [];
  return data.disciplines.filter(d => slugs.includes(d.slug));
});

const BP_STAT_CAP: Record<number, number> = { 0: 3, 1: 3, 2: 3, 3: 4, 4: 5, 5: 5 };

export const maxHP = computed(() => maxHPFor(character.value));
export function statCapFor(bp: number): number {
  return BP_STAT_CAP[bp] ?? 3;
}
export const statCap = computed(() => statCapFor(character.value.bp));

export interface ArmorBreakdown {
  total: number;
  vsAggravated: number; /* portion that also blunts Aggravated Harm (Stone Hide) */
}

/* Non-item Armor sources, keyed by the Playbook perk that grants them. Extensible:
   add a perk name → amount/vsAggravated function. */
const ARMOR_PERKS: Record<string, (char: CharacterState) => { amount: number; vsAggravated: boolean }> = {
  'Stone Hide': (char) => ({ amount: Math.max(1, char.bp), vsAggravated: true }),
};

/* Derived Armor: equipped items' N-Armor plus any granting perk. Surfaced in the
   loadout strip and as shield pips; never auto-subtracted (application stays a fiction call). */
export const totalArmor = computed<ArmorBreakdown>(() => {
  const char = character.value;
  let total = 0;
  let vsAggravated = 0;
  for (const it of char.items) {
    if (!it.equipped) continue;
    for (const t of it.tags) total += tagNumber(t, 'N-Armor');
  }
  const perks = currentPlaybook.value?.perks ?? [];
  for (const [name, fn] of Object.entries(ARMOR_PERKS)) {
    if (!perks.some(p => p.name === name)) continue;
    const src = fn(char);
    total += src.amount;
    if (src.vsAggravated) vsAggravated += src.amount;
  }
  return { total, vsAggravated };
});

export type PowerStatus = 'known' | 'pending' | 'available' | 'locked';

export interface PowerWithStatus {
  power: Power;
  status: PowerStatus;
  lockReason: string | null;
  prerequisites: Prerequisite[];
}

export const isHumanityGated = (slug: string) => slug === 'daimonion' || slug === 'bardo';

/* Daimonion levels need low Humanity and Bardo levels need high Humanity, in place of BP */
export function levelLockReason(slug: string, level: number, humanity: number, discBP: number): string | null {
  if (slug === 'daimonion') {
    const max = 7 - level;
    return humanity <= max ? null : `Requires Humanity ${max} or lower (current: ${humanity})`;
  }
  if (slug === 'bardo') {
    const min = 4 + level;
    return humanity >= min ? null : `Requires Humanity ${min} or higher (current: ${humanity})`;
  }
  return level > discBP ? `Requires BP ${level} (current: ${discBP})` : null;
}

/* Ghouls treat their BP as 1 for Discipline access per Playbook rules */
export const effectiveDisciplineBP = computed(() => {
  const char = character.value;
  if (char.playbook === 'Ghoul' && char.bp === 0) return 1;
  return char.bp;
});

function prereqLockReason(options: PrereqOption[]): string {
  if (options.every(o => o.type === 'power')) return `Requires known Power: ${options.map(o => o.name).join(' or ')}`;
  return `Requires ${options.map(o => o.type === 'discipline' ? `${o.name} access` : o.name).join(' or ')}`;
}

export function getPowerStatus(power: Power, disciplineSlug: string): PowerWithStatus {
  const char = character.value;
  const prereqs = parsePrerequisites(power.body);
  const discBP = effectiveDisciplineBP.value;

  if (char.knownPowers.includes(power.name)) {
    /* Past its BP or Humanity threshold a Power stays learned but can't be used */
    const dormant = levelLockReason(disciplineSlug, power.level, char.humanity, discBP);
    return { power, status: 'known', lockReason: dormant, prerequisites: prereqs };
  }

  if (char.pendingUpgrades.some(u => u.type === 'discipline-power' && u.powerName === power.name)) {
    return { power, status: 'pending', lockReason: null, prerequisites: prereqs };
  }

  const levelLock = levelLockReason(disciplineSlug, power.level, char.humanity, discBP);
  if (levelLock) {
    return {
      power,
      status: 'locked',
      lockReason: levelLock,
      prerequisites: prereqs,
    };
  }

  const known = new Set(char.knownPowers.map(prereqKey));
  const has = (o: PrereqOption) => {
    if (o.type === 'power') return known.has(prereqKey(o.name));
    const disc = gameData.value?.disciplines.find(d => prereqKey(d.name) === prereqKey(o.name));
    return !disc || availableDisciplines.value.includes(disc.slug);
  };
  const unmet = prereqs.find(r => !prereqMet(r, has));
  if (unmet?.type === 'anyOf') {
    return { power, status: 'locked', lockReason: prereqLockReason(unmet.options), prerequisites: prereqs };
  }

  return { power, status: 'available', lockReason: null, prerequisites: prereqs };
}

/* Free creation picks of a Discipline's Project Powers: BP, plus 2 Rituals for Natural Ritualist */
export function projectPowerBudget(disc: Discipline, knownPowers: string[], bp: number): number {
  const ritualBonus = disc.projectPowers?.[0]?.type === 'ritual' && knownPowers.includes('Natural Ritualist') ? 2 : 0;
  return bp + ritualBonus;
}

/* First Discipline whose known Project Powers would exceed that budget, or null */
export function overBudgetProjectPowers(
  disciplines: Discipline[], knownProjectPowers: string[], knownPowers: string[], bp: number,
): Discipline | null {
  return disciplines.find(d => (d.projectPowers ?? []).filter(pp => knownProjectPowers.includes(pp.name)).length
    > projectPowerBudget(d, knownPowers, bp)) ?? null;
}

export interface ProjectPowerWithStatus {
  pp: ProjectPower;
  status: 'known' | 'available' | 'locked';
  lockReason: string | null;
}

/* Project Powers (Rituals/Ceremonies/etc.) gate on Discipline level only.
   Their "Requirements" are fictional ingredients, not mechanical prereqs, so
   parsePrerequisites is intentionally not run here. No XP-cost pending state. */
export function getProjectPowerStatus(pp: ProjectPower): ProjectPowerWithStatus {
  const char = character.value;
  const discBP = effectiveDisciplineBP.value;

  if (char.knownProjectPowers.includes(pp.name)) {
    return { pp, status: 'known', lockReason: pp.level > discBP ? `Requires BP ${pp.level} (current: ${discBP})` : null };
  }
  if (pp.level > discBP) {
    return { pp, status: 'locked', lockReason: `Requires BP ${pp.level} (current: ${discBP})` };
  }
  return { pp, status: 'available', lockReason: null };
}

export interface MoveStatEntry {
  statName: StatName;
  moves: { name: string; altStat?: StatName }[];
}

function higherOf(a: StatName, b: StatName, stats: Record<StatName, number>): StatName {
  return stats[a] >= stats[b] ? a : b;
}

export const moveStatMap = computed<MoveStatEntry[]>(() => {
  const data = gameData.value;
  const hunt = huntingStat.value;
  const stats = character.value.stats;
  if (!data) return [];

  const map: Record<StatName, { name: string; altStat?: StatName }[]> = {
    Blood: [],
    Shadow: [],
    Resolve: [],
    Demeanor: [],
    Wits: [],
  };

  /* Fixed single-stat Moves */
  map.Blood.push({ name: 'Dirty Your Claws' });
  map.Blood.push({ name: 'Feed' });
  map.Shadow.push({ name: 'Slip Away' });
  map.Resolve.push({ name: 'Stay Chill' });
  map.Resolve.push({ name: 'Protect the Coterie' });

  /* "Use higher" Moves: placed under whichever stat the character has higher */
  const repoStat = higherOf('Blood', 'Shadow', stats);
  const repoAlt: StatName = repoStat === 'Blood' ? 'Shadow' : 'Blood';
  map[repoStat].push({ name: 'Reposition', altStat: repoAlt });

  const dvStat = higherOf('Wits', 'Demeanor', stats);
  const dvAlt: StatName = dvStat === 'Wits' ? 'Demeanor' : 'Wits';
  map[dvStat].push({ name: 'Discern Vibes', altStat: dvAlt });

  const ctsStat = higherOf('Wits', 'Blood', stats);
  const ctsAlt: StatName = ctsStat === 'Wits' ? 'Blood' : 'Wits';
  map[ctsStat].push({ name: 'Catch the Scent', altStat: ctsAlt });

  /* Hunt: placed under Predator Type's hunting stat, or falls to "Other" if None */
  if (hunt) {
    map[hunt].push({ name: 'Hunt' });
  }

  return Object.entries(map).map(([statName, moves]) => ({
    statName: statName as StatName,
    moves,
  }));
});

const BLOODLINE_IMG_RE = /!\[.*?\]\(\.\.\/(assets\/images\/vtm\/bloodlines\/[\w-]+\.webp)\)/;

export const currentBloodlineUrl = computed<string | null>(() => {
  const pb = currentPlaybook.value;
  if (!pb) return null;
  const match = pb.whatAreYou.match(BLOODLINE_IMG_RE);
  if (match) return `/${match[1]}`;
  return null;
});

export const snippetMap = computed<Map<string, string>>(() => {
  const data = gameData.value;
  if (!data) return new Map();
  const map = new Map<string, string>();
  for (const s of data.snippets) {
    map.set(`${s.type}/${s.name}`, s.snippet);
  }
  return map;
});

export function getSnippet(type: string, name: string): string | null {
  return snippetMap.value.get(`${type}/${name}`) ?? null;
}

export type AdvantageState = 'advantage' | 'disadvantage' | 'flat';

export const netAdvantage = computed<AdvantageState>(() => {
  const mods = character.value.modifiers;
  const hasAdv = mods.some(m => m.type === 'advantage');
  const hasDisadv = mods.some(m => m.type === 'disadvantage');
  if (hasAdv && hasDisadv) return 'flat';
  if (hasAdv) return 'advantage';
  if (hasDisadv) return 'disadvantage';
  return 'flat';
});

/* Advantage for Hunger/Remorse/Quick-Heal checks: Blood Surge advantages never apply (rules). */
export const checkAdvantage = computed<AdvantageState>(() => {
  const mods = character.value.modifiers;
  const hasAdv = mods.some(m => m.type === 'advantage' && m.source !== BLOOD_SURGE_SOURCE);
  const hasDisadv = mods.some(m => m.type === 'disadvantage');
  if (hasAdv && hasDisadv) return 'flat';
  if (hasAdv) return 'advantage';
  if (hasDisadv) return 'disadvantage';
  return 'flat';
});

/* Stat-gated modifiers only reach those stats' rolls, so they count as conditional, not universal */
export const universalForwardTotal = computed(() =>
  character.value.modifiers
    .filter(m => m.type === 'forward' && !m.target && !m.stats)
    .reduce((sum, m) => sum + m.value, 0)
);

export const universalOngoingTotal = computed(() =>
  character.value.modifiers
    .filter(m => m.type === 'ongoing' && !m.target && !m.stats)
    .reduce((sum, m) => sum + m.value, 0)
);

export const universalTotal = computed(() =>
  universalForwardTotal.value + universalOngoingTotal.value
);

export interface ConditionalTotal {
  target: string;
  total: number;
}

export const conditionalTotals = computed<ConditionalTotal[]>(() => {
  const mods = character.value.modifiers;
  const base = universalTotal.value;
  const targetMap = new Map<string, number>();
  for (const m of mods) {
    if (m.type !== 'forward' && m.type !== 'ongoing') continue;
    for (const key of m.target ? [m.target] : m.stats ?? []) {
      targetMap.set(key, (targetMap.get(key) ?? 0) + m.value);
    }
  }
  return [...targetMap.entries()].map(([target, extra]) => ({
    target,
    total: base + extra,
  }));
});

/* hunger.md: −1 at 3 Hunger, −2 at 4+, except Hunt/Feed-type rolls. Only the player knows
   which rolls chase blood, so feedingRoll (one-shot, cleared per stat roll) waives it. */
export const hungerPenalty = computed(() => {
  const h = character.value.hunger;
  return h >= 4 ? -2 : h >= 3 ? -1 : 0;
});
export const feedingRoll = signal(false);
export function toggleFeedingRoll() { feedingRoll.value = !feedingRoll.value; }
/* The pill hides at Hunger < 3, so an armed waiver must not linger invisibly until Hunger climbs back. */
effect(() => { if (hungerPenalty.value === 0) feedingRoll.value = false; });

/* daughter-of-cacophony.md Bane (Inner Song): Ongoing −BP (min 1) to Wits rolls; rollMove waives it on two sixes. */
export const banePenalty = computed(() => {
  const c = character.value;
  return c.playbook === 'Daughter of Cacophony' ? -Math.max(1, c.bp) : 0;
});

export const holdCounters = computed(() =>
  character.value.modifiers.filter(m => m.type === 'hold')
);

export const bloodSurgesRemaining = computed(() =>
  Math.max(0, character.value.bp - character.value.bloodSurgesUsed)
);

export const bloodSurgeArmed = computed(() =>
  character.value.modifiers.some(m => m.type === 'advantage' && m.source === BLOOD_SURGE_SOURCE)
);

export const otherMoves = computed<string[]>(() => {
  const data = gameData.value;
  if (!data) return [];

  const mapped = new Set<string>();
  for (const entry of moveStatMap.value) {
    for (const m of entry.moves) mapped.add(m.name);
  }

  return data.basicMoves
    .map(m => m.name)
    .filter(name => !mapped.has(name));
});
