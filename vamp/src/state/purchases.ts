import { character, updateCharacter, BLANK_CHARACTER, type CharacterState, type PendingUpgrade, type Purchase } from './character';
import {
  gameData, statCapFor, isExclusiveDiscipline, isHumanityGated, disciplineAccessCost, powerXPCost, startingXPPool,
  overBudgetProjectPowers, parseXPValue, projectPowerBudget, baaliGrantedBaneEntries, osirianFormerPool,
  osirianOverlapPool, computeGrantedDisciplineSlugs,
} from './derived';
import { FORMER_PLAYBOOK_EXCLUDED, HUMANITY_RIVAL } from './disciplineConfig';
import { extraAllowed } from './meritLimits';
import { creationMode } from './creation';
import { parsePrerequisites, prereqKey, prereqMet } from '../data/transforms';
import { STAT_NAMES, type StatName, type PrereqOption, type Discipline } from '../data/types';
import type { GameData } from '../data/loader';

const XP_CAP = 10;
const STAT_FLOOR = -1;

/* These BP 0 Playbooks can't raise BP with XP (blood-potency.md) */
export const BP_LOCKED_PLAYBOOKS = new Set(['Thin-Blood', 'Ghoul']);

/* XP, the change, and its ledger entry land in one write so a refund can't drift from the buy. */
function commit(cur: CharacterState, purchase: Purchase, patch: Partial<CharacterState>) {
  updateCharacter({ ...patch, xp: cur.xp - purchase.xpCost, purchases: [...cur.purchases, purchase] });
}

function queue(cur: CharacterState, upgrade: PendingUpgrade) {
  updateCharacter({ xp: cur.xp - upgrade.xpCost, pendingUpgrades: [...cur.pendingUpgrades, upgrade] });
}

export function buyAdvancedMove(name: string) {
  const cur = character.value;
  if (cur.xp < 5 || cur.advancedMoves.includes(name)) return;
  commit(cur, { id: crypto.randomUUID(), type: 'move', move: name, xpCost: 5 },
    { advancedMoves: [...cur.advancedMoves, name] });
}

export function buyStat(stat: StatName) {
  const cur = character.value;
  /* An unassigned Custom Archetype slot is NaN, which has nothing to raise */
  if (cur.xp < 8 || !Number.isFinite(cur.stats[stat]) || cur.stats[stat] >= statCapFor(cur.bp)) return;
  commit(cur, { id: crypto.randomUUID(), type: 'stat', stat, xpCost: 8 },
    { stats: { ...cur.stats, [stat]: cur.stats[stat] + 1 } });
}

export function buyBP(immediate: boolean) {
  const cur = character.value;
  const queued = cur.pendingUpgrades.filter(u => u.type === 'bp').length;
  if (cur.xp < 10 || cur.bp + queued >= 5 || cur.hunger !== 0 || BP_LOCKED_PLAYBOOKS.has(cur.playbook)) return;
  if (immediate) commit(cur, { id: crypto.randomUUID(), type: 'bp', xpCost: 10 }, { bp: cur.bp + 1 });
  else queue(cur, { id: crypto.randomUUID(), type: 'bp', xpCost: 10 });
}

export function buyDisciplineAccess(slug: string, immediate: boolean) {
  if (isExclusiveDiscipline(slug)) return;
  const cost = disciplineAccessCost(slug);
  const cur = character.value;
  if (cur.xp < cost || cur.unlockedDisciplines.includes(slug)
    || cur.pendingUpgrades.some(u => u.type === 'discipline-access' && u.slug === slug)) return;
  if (immediate) {
    commit(cur, { id: crypto.randomUUID(), type: 'discipline-access', slug, xpCost: cost },
      { unlockedDisciplines: [...cur.unlockedDisciplines, slug] });
  } else {
    queue(cur, { id: crypto.randomUUID(), type: 'discipline-access', slug, xpCost: cost });
  }
}

export function buyPower(powerName: string, level: number, disciplineSlug: string, immediate: boolean) {
  const cost = powerXPCost(level, disciplineSlug);
  const cur = character.value;
  if (cur.xp < cost || cur.knownPowers.includes(powerName)
    || cur.pendingUpgrades.some(u => u.type === 'discipline-power' && u.powerName === powerName)) return;
  if (immediate) {
    commit(cur, { id: crypto.randomUUID(), type: 'discipline-power', powerName, xpCost: cost },
      { knownPowers: [...cur.knownPowers, powerName] });
  } else {
    queue(cur, { id: crypto.randomUUID(), type: 'discipline-power', powerName, xpCost: cost });
  }
}

function disciplineName(slug: string | undefined, data: GameData | null): string {
  return data?.disciplines.find(d => d.slug === slug)?.name ?? slug ?? '';
}

export function buyMerit(name: string, xpCost: string) {
  const cur = character.value;
  const cost = parseXPValue(xpCost);
  if (cur.merits.some(m => m.name === name) || cost > cur.xp) return;
  commit(cur, { id: crypto.randomUUID(), type: 'merit', name, xpCost: cost }, { merits: [...cur.merits, { name, xpCost }] });
}

export function takeFlaw(name: string, xpGain: string, selection?: string) {
  const cur = character.value;
  if (cur.flaws.some(f => f.name === name)) return;
  const gained = Math.max(0, Math.min(parseXPValue(xpGain), XP_CAP - cur.xp));
  commit(cur, { id: crypto.randomUUID(), type: 'flaw', name, xpCost: -gained },
    { flaws: [...cur.flaws, { name, xpGain, ...(selection ? { selection } : {}) }] });
}

export function takeBane(baneName: string, xpGain: string) {
  const cur = character.value;
  if (cur.folkloricBanes.some(b => b.baneName === baneName)) return;
  const gained = Math.max(0, Math.min(parseXPValue(xpGain), XP_CAP - cur.xp));
  commit(cur, { id: crypto.randomUUID(), type: 'bane', name: baneName, xpCost: -gained },
    { folkloricBanes: [...cur.folkloricBanes, { baneName, xpGain, fromPlaybookBane: false }] });
}

export function takeBothBanes() {
  const cur = character.value;
  if (cur.baneChoice === 'both') return;
  const gained = Math.max(0, Math.min(5, XP_CAP - cur.xp));
  commit(cur, { id: crypto.randomUUID(), type: 'clan-bane', from: cur.baneChoice, xpCost: -gained }, { baneChoice: 'both' });
}

export function purchaseLabel(p: Purchase | PendingUpgrade, data: GameData | null): string {
  switch (p.type) {
    case 'move': return `Advanced ${p.move}`;
    case 'stat': return `${p.stat} +1`;
    case 'bp': return 'Blood Potency +1';
    case 'discipline-access': return `Unlock ${disciplineName(p.slug, data)}`;
    case 'discipline-power': return `Learn ${p.powerName}`;
    case 'merit': return `Merit: ${p.name}`;
    case 'flaw': return `Flaw: ${p.name}`;
    case 'bane': return `Bane: ${p.name}`;
    case 'clan-bane': return 'Both Clan Banes';
  }
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/* Queued Powers land at New Night regardless, so they count as dependents too */
function heldPowers(char: CharacterState): Set<string> {
  const queued = char.pendingUpgrades.flatMap(u => u.type === 'discipline-power' && u.powerName ? [u.powerName] : []);
  return new Set([...char.knownPowers, ...queued]);
}

/* Ghouls have no Predator Type, so a stale one on a Ghoul sheet grants nothing */
function ptDisciplineName(char: CharacterState, data: GameData): string | undefined {
  if (char.playbook === 'Ghoul') return undefined;
  return data.predatorTypes.find(pt => pt.name === char.predatorType)?.discipline;
}

/* Creation's extra free Power only applies when the Predator Type Discipline is also a Playbook option */
function ptOverlapsPlaybook(char: CharacterState, data: GameData, ptDisc: string): boolean {
  const slug = data.disciplines.find(d => sameName(d.name, ptDisc))?.slug;
  if (slug && osirianOverlapPool(char, data)?.includes(slug)) return true;
  const raw = data.playbooks.find(p => p.name === char.playbook)?.disciplines ?? '';
  if (/choose\s+any\s+\d+/i.test(raw)) return true;
  return [...raw.matchAll(/\[([^\]]+)\]\([^)]+\)/g)].some(m => sameName(m[1].replace(/\*\*/g, ''), ptDisc));
}

function availableSlugs(char: CharacterState, data: GameData): Set<string> {
  const slugs = new Set(char.unlockedDisciplines);
  const ptDisc = ptDisciplineName(char, data);
  const pt = ptDisc ? data.disciplines.find(d => sameName(d.name, ptDisc)) : undefined;
  if (pt) slugs.add(pt.slug);
  return slugs;
}

/* Held Powers left short once `lost` is gone: a prerequisite names it and no other option
   in that group still holds, given the post-refund Power keys and Discipline slugs. */
function stranded(data: GameData, held: Set<string>, powers: Set<string>, discs: Set<string>, lost: PrereqOption): string[] {
  const isLost = (o: PrereqOption) => o.type === lost.type && prereqKey(o.name) === prereqKey(lost.name);
  const has = (o: PrereqOption) => {
    if (o.type === 'power') return powers.has(prereqKey(o.name));
    const d = data.disciplines.find(x => prereqKey(x.name) === prereqKey(o.name));
    return !d || discs.has(d.slug);
  };
  return data.disciplines
    .flatMap(d => d.powers)
    .filter(pw => held.has(pw.name) && parsePrerequisites(pw.body)
      .some(r => r.type === 'anyOf' && r.options.some(isLost) && !prereqMet(r, has)))
    .map(pw => pw.name);
}

/* A pair whose item has its own "and" ("Daimonion and its Powers") takes the comma so it reads as two */
function list(names: string[]): string {
  if (names.length < 2 || (names.length === 2 && !names.some(n => n.includes(' and ')))) return names.join(' and ');
  return `${names.slice(0, -1).join(', ')}, and ${names.at(-1)}`;
}

/* Why a refund would leave the sheet in a state XP could never have bought, or null if it's safe. */
export function refundBlocker(char: CharacterState, p: Purchase, data: GameData | null, creating = false): string | null {
  switch (p.type) {
    case 'move':
      return char.advancedMoves.includes(p.move) ? null : `${p.move} is no longer Advanced.`;

    case 'stat':
      return char.stats[p.stat] > STAT_FLOOR ? null : `${p.stat} is already at its minimum.`;

    case 'bp': {
      if (char.bp < 1) return 'Blood Potency is already at 0.';
      const bp = char.bp - 1;
      const cap = statCapFor(bp);
      const over = STAT_NAMES.filter(s => char.stats[s] > cap);
      if (over.length) return `${list(over)} can't exceed +${cap} at BP ${bp}. Lower ${over.length > 1 ? 'them' : 'it'} first.`;
      if (!data) return 'Game data is still loading.';
      const held = heldPowers(char);
      const bpGated = data.disciplines.filter(d => !isHumanityGated(d.slug));
      const tooHigh = [
        ...bpGated.flatMap(d => d.powers).filter(pw => held.has(pw.name)),
        ...bpGated.flatMap(d => d.projectPowers).filter(pp => char.knownProjectPowers.includes(pp.name)),
      ].filter(x => x.level > bp).map(x => x.name);
      if (tooHigh.length) return `${list(tooHigh)} need${tooHigh.length > 1 ? '' : 's'} BP ${bp + 1}. Refund or remove ${tooHigh.length > 1 ? 'them' : 'it'} first.`;
      return creating ? creationAllowanceBlocker(char, bp, data) : null;
    }

    case 'discipline-access': {
      if (!char.unlockedDisciplines.includes(p.slug)) return 'That Discipline is no longer unlocked.';
      if (!data) return 'Game data is still loading.';
      const disc = data.disciplines.find(d => d.slug === p.slug);
      if (!disc) return null;
      const ptDisc = ptDisciplineName(char, data);
      if (ptDisc && sameName(ptDisc, disc.name)) return null;
      const held = heldPowers(char);
      const own = [
        ...disc.powers.filter(pw => held.has(pw.name)).map(pw => pw.name),
        ...disc.projectPowers.filter(pp => char.knownProjectPowers.includes(pp.name)).map(pp => pp.name),
      ];
      if (own.length) return `Refund or remove ${list(own)} first.`;
      const discs = availableSlugs(char, data);
      discs.delete(p.slug);
      const needsAccess = stranded(data, held, new Set(char.knownPowers.map(prereqKey)), discs,
        { type: 'discipline', name: disc.name });
      return needsAccess.length ? `${list(needsAccess)} require${needsAccess.length > 1 ? '' : 's'} ${disc.name} access.` : null;
    }

    case 'discipline-power': {
      if (!char.knownPowers.includes(p.powerName)) return `${p.powerName} is no longer known.`;
      if (!data) return 'Game data is still loading.';
      const held = heldPowers(char);
      const lostKey = prereqKey(p.powerName);
      /* Only learned Powers satisfy a prerequisite (as when buying), or a queued one could be refunded next */
      const powers = new Set(char.knownPowers.map(prereqKey).filter(k => k !== lostKey));
      const dependents = stranded(data, held, powers, availableSlugs(char, data),
        { type: 'power', name: p.powerName });
      return dependents.length ? `${list(dependents)} require${dependents.length > 1 ? '' : 's'} ${p.powerName}.` : null;
    }

    case 'merit':
    case 'flaw':
    case 'bane': {
      const held = p.type === 'merit' ? char.merits.some(m => m.name === p.name)
        : p.type === 'flaw' ? char.flaws.some(f => f.name === p.name)
        : char.folkloricBanes.some(b => b.baneName === p.name);
      if (!held) return `${p.name} is no longer taken.`;
      /* Undoing a Flaw or Bane takes its XP back, which may already be spent */
      return char.xp + p.xpCost < 0 ? `Dropping ${p.name} takes back ${-p.xpCost} XP, and you have ${char.xp}.` : null;
    }

    case 'clan-bane':
      if (char.baneChoice !== 'both') return 'Both Clan Banes are no longer taken.';
      return char.xp + p.xpCost < 0 ? `Dropping a Clan Bane takes back ${-p.xpCost} XP, and you have ${char.xp}.` : null;
  }
}

/* Merit, Flaw, and free Power allowances scale with BP during creation, so a refund
   can't leave more picked than the lower BP grants. */
function creationAllowanceBlocker(char: CharacterState, bp: number, data: GameData): string | null {
  const mf = char.merits.length + char.flaws.length;
  const mfCap = 2 + Math.max(1, bp);
  if (mf > mfCap) return `BP ${bp} allows ${mfCap} Merits and Flaws, and you have ${mf}. Drop ${mf - mfCap} first.`;
  const bought = new Set(char.purchases.flatMap(x => x.type === 'discipline-power' ? [x.powerName] : []));
  const ptDisc = ptDisciplineName(char, data);
  for (const disc of data.disciplines) {
    const isPt = !!ptDisc && sameName(ptDisc, disc.name);
    if (!isPt && !char.startingDisciplines.includes(disc.slug)) continue;
    /* Assumes the Predator Type overlap bonus whenever it could apply, erring toward allowing the refund */
    const limit = bp + (isPt ? 1 : 0);
    const free = disc.powers.filter(pw => char.knownPowers.includes(pw.name) && !bought.has(pw.name)).length;
    if (free > limit) return `${disc.name} has ${free} free Powers, and BP ${bp} allows ${limit}. Remove one first.`;
  }
  const overPP = overBudgetProjectPowers(data.disciplines, char.knownProjectPowers, char.knownPowers, bp);
  if (overPP) return `${overPP.name} has more free picks than BP ${bp} allows. Remove one first.`;
  return null;
}

function undoPatch(char: CharacterState, p: Purchase): Partial<CharacterState> {
  switch (p.type) {
    case 'move': return { advancedMoves: char.advancedMoves.filter(m => m !== p.move) };
    case 'stat': return { stats: { ...char.stats, [p.stat]: char.stats[p.stat] - 1 } };
    case 'bp': return { bp: char.bp - 1 };
    case 'discipline-access': return { unlockedDisciplines: char.unlockedDisciplines.filter(s => s !== p.slug) };
    case 'discipline-power': return { knownPowers: char.knownPowers.filter(n => n !== p.powerName) };
    case 'merit': return { merits: char.merits.filter(m => m.name !== p.name) };
    case 'flaw': return { flaws: char.flaws.filter(f => f.name !== p.name) };
    case 'bane': return { folkloricBanes: char.folkloricBanes.filter(b => b.baneName !== p.name) };
    case 'clan-bane': return { baneChoice: p.from };
  }
}

/* Refunds the logged buys a reset just wiped out, so their XP isn't stranded with nothing to show for it */
export function refundWiped(char: CharacterState, wiped: (p: Purchase) => boolean): Pick<CharacterState, 'purchases' | 'xp'> {
  const gone = char.purchases.filter(wiped).reduce((sum, p) => sum + p.xpCost, 0);
  return { purchases: char.purchases.filter(p => !wiped(p)), xp: Math.min(XP_CAP, char.xp + gone) };
}

/* Every logged buy undone, latest first, for re-bases that restart the XP pool: the XP goes
   back into the pool, so what it bought has to go too. */
export function undoAllPurchases(char: CharacterState): Partial<CharacterState> {
  let cur = char;
  for (const p of [...char.purchases].reverse()) cur = { ...cur, ...undoPatch(cur, p) };
  return {
    stats: cur.stats, bp: cur.bp, advancedMoves: cur.advancedMoves,
    unlockedDisciplines: cur.unlockedDisciplines, knownPowers: cur.knownPowers,
    merits: cur.merits, flaws: cur.flaws, folkloricBanes: cur.folkloricBanes, baneChoice: cur.baneChoice,
    purchases: [], pendingUpgrades: [],
  };
}

/* A re-based creation pool, less what held Merits cost, since they're bought from it */
export function rebasedXP(char: CharacterState): number {
  return startingXPPool(char) - char.merits.reduce((sum, m) => sum + parseXPValue(m.xpCost), 0);
}

/* What a re-base dropped and why, for the toast: a Power or Ritual names whatever it needed */
export type FitDrop =
  | { name: string; kind: 'power' | 'merit' | 'flaw'; reason: 'bp' | 'xp' }
  | { name: string; kind: 'power'; reason: 'prereq'; needs: string };

/* After an Age Bracket re-base in creation, drops the free picks its BP can't hold, latest first,
   so the change always lands. Merits go before Flaws since dropping one frees XP. */
export function fitToBracket(char: CharacterState, data: GameData | null): { patch: Partial<CharacterState>; drops: FitDrop[] } {
  const drops: FitDrop[] = [];
  let knownPowers = char.knownPowers;
  let knownProjectPowers = char.knownProjectPowers;
  if (data) {
    const discBP = char.playbook === 'Ghoul' && char.bp === 0 ? 1 : char.bp;
    const ptDisc = ptDisciplineName(char, data);
    const lost = new Map<string, string | null>();
    for (const disc of data.disciplines) {
      const gated = isHumanityGated(disc.slug);
      let bonus = ptDisc && sameName(ptDisc, disc.name) && ptOverlapsPlaybook(char, data, ptDisc) ? 1 : 0;
      const levels = new Set<number>();
      let kept = 0;
      for (const name of char.knownPowers) {
        const pw = disc.powers.find(x => x.name === name);
        if (!pw) continue;
        if (!gated && pw.level > discBP) lost.set(name, null);
        else if (!levels.has(pw.level) && kept < discBP) { levels.add(pw.level); kept++; }
        else if (bonus) bonus--;
        else lost.set(name, null);
      }
    }
    const held = new Set(char.knownPowers.filter(n => !lost.has(n)));
    const discs = availableSlugs(char, data);
    for (const queue = [...lost.keys()]; queue.length;) {
      const gone = queue.pop()!;
      for (const name of stranded(data, held, new Set([...held].map(prereqKey)), discs, { type: 'power', name: gone })) {
        held.delete(name);
        lost.set(name, gone);
        queue.push(name);
      }
    }
    knownPowers = char.knownPowers.filter(n => held.has(n));
    for (const name of char.knownPowers) {
      if (!lost.has(name)) continue;
      const needs = lost.get(name);
      drops.push(needs ? { name, kind: 'power', reason: 'prereq', needs } : { name, kind: 'power', reason: 'bp' });
    }

    const lostPP = new Set<string>();
    for (const disc of data.disciplines) {
      const gated = isHumanityGated(disc.slug);
      const budget = projectPowerBudget(disc, knownPowers, discBP);
      let kept = 0;
      for (const name of char.knownProjectPowers) {
        const pp = (disc.projectPowers ?? []).find(x => x.name === name);
        if (!pp) continue;
        if ((!gated && pp.level > discBP) || kept >= budget) lostPP.add(name);
        else kept++;
      }
    }
    knownProjectPowers = char.knownProjectPowers.filter(n => !lostPP.has(n));
    for (const name of char.knownProjectPowers) if (lostPP.has(name)) drops.push({ name, kind: 'power', reason: 'bp' });
  }

  const merits = [...char.merits];
  const flaws = [...char.flaws];
  const mfCap = 2 + Math.max(1, char.bp);
  while (merits.length + flaws.length > mfCap) {
    drops.push(merits.length
      ? { name: merits.pop()!.name, kind: 'merit', reason: 'bp' }
      : { name: flaws.pop()!.name, kind: 'flaw', reason: 'bp' });
  }
  let xp = rebasedXP({ ...char, merits, flaws });
  while (xp < 0 && merits.length) {
    drops.push({ name: merits.pop()!.name, kind: 'merit', reason: 'xp' });
    xp = rebasedXP({ ...char, merits, flaws });
  }

  return { patch: { knownPowers, knownProjectPowers, merits, flaws, xp }, drops };
}

/* Edit-mode Remove needs the Discipline emptied first, queued Powers included, so nothing strands. */
export function disciplineRemoveBlocker(char: CharacterState, slug: string, data: GameData | null): string | null {
  const disc = data?.disciplines.find(d => d.slug === slug);
  if (!disc) return null;
  const held = heldPowers(char);
  const hasAny = disc.powers.some(pw => held.has(pw.name))
    || (disc.projectPowers ?? []).some(pp => char.knownProjectPowers.includes(pp.name));
  return hasAny ? 'Remove all Powers first' : null;
}

/* A Discipline bought tonight refunds through its log entry; one added by hand just leaves. */
export function removeDiscipline(slug: string): string | null {
  const cur = character.value;
  const blocker = disciplineRemoveBlocker(cur, slug, gameData.value);
  if (blocker) return blocker;
  const bought = cur.purchases.find(p => p.type === 'discipline-access' && p.slug === slug);
  if (bought) return refundPurchase(bought.id);
  updateCharacter({ unlockedDisciplines: cur.unlockedDisciplines.filter(s => s !== slug) });
  return null;
}

/* An Archetype pick rewrites every stat, so stat buys go with it; wipedByPlaybookChange adds Discipline buys */
export const isStatBuy = (p: Purchase) => p.type === 'stat';
export const wipedByPlaybookChange = (p: Purchase) =>
  p.type === 'stat' || p.type === 'discipline-access' || p.type === 'discipline-power';

export const SEMIMORTAL_PLAYBOOKS = new Set(['Ghoul', 'Thin-Blood']);

/* Everything an Age Bracket pick cascades into: BP, Humanity, and a fresh XP pool (less held
   Merit costs), which undoes every buy since its XP goes back in */
export function ageBracketPatch(
  char: CharacterState,
  bracket: { name: string; startingBloodPotency: number; startingHumanity: string },
): Partial<CharacterState> {
  const h = bracket.startingHumanity.split(/[^0-9]+/).map(Number).filter(n => !isNaN(n));
  const bp = bracket.startingBloodPotency;
  const undone = { ...char, ...undoAllPurchases(char), bp };
  return {
    ...undoAllPurchases(char),
    ageBracket: bracket.name,
    bp,
    xp: rebasedXP(undone),
    humanity: h.length > 0 ? Math.max(...h) : 7,
  };
}

/* Osirians never Embrace, so only an existing vampire can walk away from a bloodline into the order */
export const isOsirianSidegrade = (from: string, to: string) =>
  to === 'Osirian' && !!from && !FORMER_PLAYBOOK_EXCLUDED.has(from);

/* Strips Disciplines along with their Powers, Project Powers, and any buys or queued buys for them */
function withoutDisciplines(char: CharacterState, slugs: Set<string>, data: GameData): Partial<CharacterState> {
  const keptPowers = new Set(data.disciplines
    .filter(d => !slugs.has(d.slug) && char.unlockedDisciplines.includes(d.slug))
    .flatMap(d => d.powers.map(p => p.name)));
  const gone = data.disciplines.filter(d => slugs.has(d.slug));
  const powers = new Set(gone.flatMap(d => d.powers.map(p => p.name)).filter(n => !keptPowers.has(n)));
  const pps = new Set(gone.flatMap(d => (d.projectPowers ?? []).map(p => p.name)));
  const lost = (x: Purchase | PendingUpgrade) =>
    (x.type === 'discipline-access' && slugs.has(x.slug ?? ''))
    || (x.type === 'discipline-power' && powers.has(x.powerName ?? ''));
  return {
    unlockedDisciplines: char.unlockedDisciplines.filter(s => !slugs.has(s)),
    startingDisciplines: char.startingDisciplines.filter(s => !slugs.has(s)),
    knownPowers: char.knownPowers.filter(n => !powers.has(n)),
    knownProjectPowers: char.knownProjectPowers.filter(n => !pps.has(n)),
    purchases: char.purchases.filter(p => !lost(p)),
    pendingUpgrades: char.pendingUpgrades.filter(u => !lost(u)),
  };
}

/* XP back from every ledger buy or queued buy `next` no longer holds; a taken-back gain is negative */
function ledgerReturn(char: CharacterState, next: CharacterState): number {
  return char.purchases.filter(p => !next.purchases.includes(p)).reduce((sum, p) => sum + p.xpCost, 0)
    + char.pendingUpgrades.filter(u => !next.pendingUpgrades.includes(u)).reduce((sum, u) => sum + u.xpCost, 0);
}

const clampXP = (xp: number) => Math.min(XP_CAP, Math.max(0, xp));

/* The Predator Type Discipline's free picks survive a switch as far as BP and the new Playbook's
   overlap bonus hold them, latest dropped first, like fitToBracket; bought and queued ones stay unless stranded */
function ptPicksKept(char: CharacterState, to: string, ptDisc: Discipline | undefined, unlocked: string[], data: GameData | null) {
  if (!ptDisc || !data) return { powers: new Set<string>(), projectPowers: new Set<string>(), queued: new Set<string>() };
  const onDisc = (name: string) => ptDisc.powers.find(pw => pw.name === name);
  const bought = new Set(char.purchases.flatMap(p => p.type === 'discipline-power' ? [p.powerName] : []));
  const queued = char.pendingUpgrades.flatMap(u => u.type === 'discipline-power' && u.powerName && onDisc(u.powerName) ? [u.powerName] : []);
  let bonus = ptOverlapsPlaybook({ ...char, playbook: to }, data, ptDisc.name) ? 1 : 0;
  const keep = new Set(queued);
  const levels = new Set<number>();
  const dropped: string[] = [];
  for (const name of char.knownPowers) {
    const pw = onDisc(name);
    if (!pw) continue;
    if (bought.has(name)) keep.add(name);
    else if (!levels.has(pw.level) && levels.size < char.bp) { levels.add(pw.level); keep.add(name); }
    else if (bonus) { bonus--; keep.add(name); }
    else dropped.push(name);
  }
  const discs = new Set(unlocked);
  while (dropped.length) {
    const gone = dropped.pop()!;
    for (const name of stranded(data, keep, new Set([...keep].map(prereqKey)), discs, { type: 'power', name: gone })) {
      keep.delete(name);
      dropped.push(name);
    }
  }
  const powers = new Set(char.knownPowers.filter(n => keep.has(n)));
  const pps = new Set((ptDisc.projectPowers ?? []).map(pp => pp.name));
  return {
    powers,
    projectPowers: new Set(char.knownProjectPowers.filter(n => pps.has(n))
      .slice(0, powers.size ? projectPowerBudget(ptDisc, [...powers], char.bp) : 0)),
    queued: new Set(queued.filter(n => keep.has(n))),
  };
}

export interface PlaybookSwitch {
  patch: Partial<CharacterState>;
  /* Confirm text naming everything lost; null when nothing is */
  notice: string | null;
  sidegrade: boolean;
}

/* The whole Playbook switch: a side-grade into Osirian keeps every pick, anything else re-creates
   the Playbook-bound parts. Merits and Flaws stay unless the new Playbook makes them illegal. */
export function playbookSwitchPatch(char: CharacterState, to: string, data: GameData | null): PlaybookSwitch {
  const sidegrade = isOsirianSidegrade(char.playbook, to);
  const lost: string[] = [];
  let next: CharacterState;
  let rivalName = '';

  if (sidegrade) {
    next = {
      ...char,
      playbook: 'Osirian',
      formerPlaybook: char.playbook,
      osirianSidegrade: true,
      baneChoice: 'standard',
      xpTriggers: [],
      ghoulPatron: null,
      folkloricBanes: char.folkloricBanes.filter(b => !b.fromPlaybookBane),
      purchases: char.purchases.filter(p => p.type !== 'clan-bane'),
    };
    const rival = HUMANITY_RIVAL.Osirian;
    if (data && char.unlockedDisciplines.includes(rival)) {
      const stripped = { ...next, ...withoutDisciplines(next, new Set([rival]), data) };
      const queued = next.pendingUpgrades.filter(u => !stripped.pendingUpgrades.includes(u));
      next = stripped;
      rivalName = disciplineName(rival, data);
      lost.push(`${rivalName} and its Powers`);
      if (queued.length) lost.push(`queued upgrades (${list(queued.map(u => purchaseLabel(u, data)))})`);
    }
    const withBardo = (slugs: string[]) => slugs.includes('bardo') ? slugs : ['bardo', ...slugs];
    /* An empty snapshot would re-run the XP step's re-base and fold the kept Merit and Flaw rows away */
    next = {
      ...next,
      unlockedDisciplines: withBardo(next.unlockedDisciplines),
      startingDisciplines: withBardo(next.startingDisciplines.length ? next.startingDisciplines : next.unlockedDisciplines),
    };
  } else {
    /* Archetypes and Playbook Discipline picks belong to the Playbook; a Custom spread and the Predator
       Type (with its Discipline picks, as far as they fit) don't (a Ghoul has no Predator Type) */
    const keepStats = char.archetypeName === 'Custom';
    const oldPT = char.playbook === 'Ghoul' ? '' : char.predatorType;
    const predatorType = to === 'Ghoul' ? '' : oldPT;
    const pt = data?.predatorTypes.find(p => p.name === predatorType) ?? null;
    const newPb = data?.playbooks.find(p => p.name === to) ?? null;
    const granted = computeGrantedDisciplineSlugs(newPb, pt, data);
    const ptDisc = pt ? data?.disciplines.find(d => sameName(d.name, pt.discipline)) : undefined;
    const keepPtDisc = !!ptDisc && !granted.has(ptDisc.slug) && char.unlockedDisciplines.includes(ptDisc.slug);
    const unlocked = [...granted, ...(keepPtDisc ? [ptDisc!.slug] : [])];
    const { powers: keptPowers, projectPowers: keptPP, queued: keptQueued } =
      ptPicksKept(char, to, ptDisc && unlocked.includes(ptDisc.slug) ? ptDisc : undefined, unlocked, data);
    const banes = to === 'Baali' ? baaliGrantedBaneEntries(data) : [];
    next = {
      ...char,
      playbook: to,
      formerPlaybook: '',
      osirianSidegrade: false,
      ...(keepStats ? {} : { archetypeName: '', stats: { ...BLANK_CHARACTER.stats } }),
      predatorType,
      unlockedDisciplines: unlocked,
      startingDisciplines: [],
      knownPowers: char.knownPowers.filter(n => keptPowers.has(n)),
      knownProjectPowers: char.knownProjectPowers.filter(n => keptPP.has(n)),
      purchases: char.purchases.filter(p => !(p.type === 'clan-bane'
        || (p.type === 'stat' && !keepStats)
        || (p.type === 'discipline-access' && (!unlocked.includes(p.slug) || granted.has(p.slug)))
        || (p.type === 'discipline-power' && !keptPowers.has(p.powerName)))),
      pendingUpgrades: char.pendingUpgrades.filter(u => u.type === 'bp' || keptQueued.has(u.powerName ?? '')),
      xpTriggers: [],
      baneChoice: 'standard',
      ghoulPatron: to === 'Ghoul' ? char.ghoulPatron : null,
      folkloricBanes: [...char.folkloricBanes.filter(b => !b.fromPlaybookBane), ...banes],
    };
    if (!keepStats && (char.archetypeName || STAT_NAMES.some(s => char.stats[s] !== 0))) lost.push('stats');
    if (oldPT && !predatorType) lost.push('Predator Type');
    const goneDiscs = char.unlockedDisciplines.filter(s => !unlocked.includes(s));
    if (goneDiscs.length) lost.push(`Disciplines (${list(goneDiscs.map(s => disciplineName(s, data)))})`);
    if (char.knownPowers.some(n => !keptPowers.has(n))) lost.push('Powers');
    if (char.knownProjectPowers.some(n => !keptPP.has(n))) lost.push('Project Powers');
    const queued = char.pendingUpgrades.filter(u => !next.pendingUpgrades.includes(u));
    if (queued.length) lost.push(`queued upgrades (${list(queued.map(u => purchaseLabel(u, data)))})`);
  }
  const variant = data?.optionalExtras?.clanBaneVariants.find(v => v.clan === char.playbook)?.baneName;
  if (char.baneChoice === 'variant') lost.push(variant ? `${variant} Bane Variant` : 'Clan Bane Variant');
  if (char.baneChoice === 'both') lost.push(`Both Clan Banes choice${variant ? ` (with ${variant})` : ''}`);
  if (char.folkloricBanes.some(b => b.fromPlaybookBane)) lost.push(`${char.playbook} Banes`);
  if (char.xpTriggers.some(Boolean)) lost.push('checked XP triggers');
  if (char.ghoulPatron && !next.ghoulPatron) lost.push('Ghoul patron');

  const semimortal = data?.ageBrackets.find(b => b.name === 'Semimortal');
  const entering = !sidegrade && SEMIMORTAL_PLAYBOOKS.has(to) && !!semimortal;
  const leaving = !sidegrade && !SEMIMORTAL_PLAYBOOKS.has(to) && char.ageBracket === 'Semimortal';

  /* Only what the new Playbook changes is judged, so Discipline picks still being remade can't
     cost an entry; one already illegal before the switch isn't its doing. */
  const dropped: string[] = [];
  const probeBp = entering ? semimortal!.startingBloodPotency : char.bp;
  const breaks = (kind: 'merit' | 'flaw', e: { name: string; selection?: string }, probe: CharacterState) =>
    extraAllowed(kind, e, char, data) && !extraAllowed(kind, e, probe, data);
  /* A Bane the new Playbook grants replaces the same one taken by hand */
  const clashing = next.folkloricBanes.filter(b => !b.fromPlaybookBane
    && next.folkloricBanes.some(g => g.fromPlaybookBane && g.baneName === b.baneName));
  dropped.push(...clashing.map(b => b.baneName));
  let { merits, flaws } = next;
  for (let changed = true; changed;) {
    const probe = {
      ...char, playbook: next.playbook, predatorType: next.predatorType, baneChoice: next.baneChoice,
      bp: probeBp, merits, flaws, folkloricBanes: next.folkloricBanes,
    };
    const m = merits.filter(e => !breaks('merit', e, probe));
    const f = flaws.filter(e => !breaks('flaw', e, probe));
    dropped.push(...merits.filter(e => !m.includes(e)).map(e => e.name), ...flaws.filter(e => !f.includes(e)).map(e => e.name));
    changed = m.length !== merits.length || f.length !== flaws.length;
    merits = m;
    flaws = f;
  }
  const goneMerits = next.merits.filter(e => !merits.includes(e));
  const goneFlaws = new Set(next.flaws.filter(e => !flaws.includes(e)).map(e => e.name));
  const goneBanes = new Set(clashing.map(b => b.baneName));
  next = {
    ...next,
    merits,
    flaws,
    folkloricBanes: next.folkloricBanes.filter(b => b.fromPlaybookBane || !goneBanes.has(b.baneName)),
    purchases: next.purchases.filter(p => !(
      (p.type === 'merit' && goneMerits.some(e => e.name === p.name))
      || (p.type === 'flaw' && goneFlaws.has(p.name))
      || (p.type === 'bane' && goneBanes.has(p.name)))),
  };

  /* Ledgered gains and spends settle through ledgerReturn; the rest came from the creation
     pool, so Merits refund their cost and Flaw, Bane, and Clan Bane XP leaves with the pool */
  const ledgered = new Set(char.purchases.flatMap(p =>
    p.type === 'merit' || p.type === 'flaw' || p.type === 'bane' ? [`${p.type}:${p.name}`] : []));
  const clanBuy = char.purchases.find(p => p.type === 'clan-bane');
  const poolOf = (c: CharacterState, baneChoice: CharacterState['baneChoice']) => startingXPPool({
    ...c,
    bp: char.bp,
    baneChoice,
    flaws: c.flaws.filter(f => !ledgered.has(`flaw:${f.name}`)),
    folkloricBanes: c.folkloricBanes.filter(b => b.fromPlaybookBane || !ledgered.has(`bane:${b.baneName}`)),
  });
  const meritRefund = goneMerits.filter(e => !ledgered.has(`merit:${e.name}`))
    .reduce((sum, e) => sum + parseXPValue(e.xpCost), 0);
  const fromChoice = clanBuy?.type === 'clan-bane' ? clanBuy.from : char.baneChoice;
  next.xp = clampXP(char.xp + ledgerReturn(char, next) + meritRefund
    + poolOf(next, next.baneChoice) - poolOf(char, fromChoice));

  /* Entering or leaving Semimortal re-bases the pool. Kept Merits, Flaws, and Banes fold into it,
     so their ledger rows go without being undone; every other buy is undone. */
  const undone: string[] = [];
  if (entering || leaving) {
    const held = (p: Purchase) =>
      (p.type === 'merit' && next.merits.some(e => e.name === p.name))
      || (p.type === 'flaw' && next.flaws.some(e => e.name === p.name))
      || (p.type === 'bane' && next.folkloricBanes.some(b => b.baneName === p.name));
    const base = { ...next, purchases: next.purchases.filter(p => !held(p)) };
    undone.push(...[...base.purchases, ...base.pendingUpgrades].map(p => purchaseLabel(p, data)));
    if (entering) {
      const rebased = { ...base, ...ageBracketPatch(base, semimortal!) };
      const fit = fitToBracket(rebased, data);
      next = { ...rebased, ...fit.patch };
      dropped.push(...fit.drops.map(d => d.name));
    } else {
      next = {
        ...base, ...undoAllPurchases(base),
        ageBracket: '', bp: BLANK_CHARACTER.bp, xp: BLANK_CHARACTER.xp, humanity: BLANK_CHARACTER.humanity,
      };
    }
    next.xp = clampXP(next.xp);
  }
  const reset = [
    ...(next.ageBracket !== char.ageBracket ? ['Age Bracket'] : []),
    ...(next.bp !== char.bp ? ['Blood Potency'] : []),
    ...(next.humanity !== char.humanity ? ['Humanity'] : []),
  ];

  const sentences: string[] = [];
  if (sidegrade) {
    const except = rivalName ? ` except ${rivalName}` : '';
    const kept = [
      'Age Bracket', 'Blood Potency', 'Humanity', ...(next.xp === char.xp ? ['XP'] : []), 'stats',
      ...(char.predatorType ? ['Predator Type'] : []),
      ...(next.unlockedDisciplines.length ? [`Disciplines${except}`] : []),
      ...(next.knownPowers.length ? [`Powers${rivalName ? ` except ${rivalName}'s` : ''}`] : []),
      ...(next.merits.length ? [goneMerits.length ? 'other Merits' : 'Merits'] : []),
      ...(next.flaws.length ? [goneFlaws.size ? 'other Flaws' : 'Flaws'] : []),
    ];
    sentences.push(`Becoming Osirian is a conscious departure from ${char.playbook}: you keep your ${list(kept)}.`);
    if (lost.length) sentences.push(`It drops your ${list(lost)}.`);
  } else {
    if (lost.length) sentences.push(`Switching to ${to || 'no Playbook'} resets your ${list(lost)}.`);
    if (reset.length) sentences.push(`Your ${list(reset)} reset${entering ? ' to Semimortal' : ''}.`);
    if (undone.length) sentences.push(`XP buys undone: ${list(undone)}.`);
  }
  if (next.xp !== char.xp) sentences.push(`XP goes from ${char.xp} to ${next.xp}.`);
  if (dropped.length) {
    const as = to ? ` as ${/^[AEIOU]/.test(to) ? 'an' : 'a'} ${to}` : '';
    sentences.push(`You can't keep ${list(dropped)}${as}, so ${dropped.length > 1 ? 'they go' : 'it goes'} too.`);
  }
  /* Defaults moving or XP rising costs nothing, so only a real loss, a chosen Age Bracket, or a
     BP or Humanity set away from its default asks */
  const ageLost = !!char.ageBracket && next.ageBracket !== char.ageBracket;
  const moved = (k: 'bp' | 'humanity') => next[k] !== char[k] && char[k] !== BLANK_CHARACTER[k];
  const needsAsk = sidegrade || ageLost || next.xp < char.xp || moved('bp') || moved('humanity')
    || lost.length > 0 || undone.length > 0 || dropped.length > 0;

  const patch: Partial<CharacterState> = {};
  for (const key of Object.keys(next) as (keyof CharacterState)[]) {
    if (JSON.stringify(next[key]) !== JSON.stringify(char[key])) (patch as Record<string, unknown>)[key] = next[key];
  }
  return { patch, notice: needsAsk ? sentences.join(' ') : null, sidegrade };
}

/* A new former Playbook re-opens a brand-new Osirian's 1 pick, so the old pool's
   Disciplines leave unless they were bought with XP */
export function formerPlaybookPatch(char: CharacterState, former: string, data: GameData | null): Partial<CharacterState> {
  if (!data || former === char.formerPlaybook) return { formerPlaybook: former };
  const pool = new Set(osirianFormerPool(char, data) ?? []);
  const bought = new Set(char.purchases.flatMap(p => p.type === 'discipline-access' ? [p.slug] : []));
  const drop = new Set(char.unlockedDisciplines.filter(s => pool.has(s) && !bought.has(s)));
  const stripped = withoutDisciplines(char, drop, data);
  return { ...stripped, formerPlaybook: former, xp: clampXP(char.xp + ledgerReturn(char, { ...char, ...stripped })) };
}

/* The XP step's fresh creation pool. Merit, Flaw, and Bane rows fold into it; buys still held
   stay on the ledger and are charged against it, so a re-base never makes them free. */
export function xpStepRebase(char: CharacterState): Pick<CharacterState, 'startingDisciplines' | 'xp' | 'purchases' | 'pendingUpgrades'> {
  const held = (p: Purchase) => {
    switch (p.type) {
      case 'move': return char.advancedMoves.includes(p.move);
      case 'stat': return Number.isFinite(char.stats[p.stat]);
      case 'bp': return char.bp > 0;
      case 'discipline-access': return char.unlockedDisciplines.includes(p.slug);
      case 'discipline-power': return char.knownPowers.includes(p.powerName);
      default: return false;
    }
  };
  const purchases = char.purchases.filter(held);
  const charged = [...purchases, ...char.pendingUpgrades].reduce((sum, p) => sum + p.xpCost, 0);
  return {
    startingDisciplines: [...char.unlockedDisciplines],
    purchases,
    pendingUpgrades: char.pendingUpgrades,
    xp: clampXP(rebasedXP(char) - charged),
  };
}

/* XP a refund would burn against the 10 XP hard cap */
export function refundOverflow(xp: number, cost: number): number {
  return Math.max(0, xp + cost - XP_CAP);
}

/* Returns the blocker message when the refund is refused, null on success. */
export function refundPurchase(id: string): string | null {
  const cur = character.value;
  const p = cur.purchases.find(x => x.id === id);
  if (!p) return null;
  const creating = creationMode.value;
  const blocker = refundBlocker(cur, p, gameData.value, creating);
  if (blocker) return blocker;
  const undo = undoPatch(cur, p);
  /* Creation XP is pool minus spent, and a BP refund can shrink the pool, so keep spent honest.
     Merits, Flaws, Banes, and Both Clan Banes only enter the ledger in play, so they skip the pool. */
  const xp = creating && p.type !== 'merit' && p.type !== 'flaw' && p.type !== 'bane' && p.type !== 'clan-bane'
    ? startingXPPool({ ...cur, ...undo }) - (startingXPPool(cur) - cur.xp - p.xpCost)
    : cur.xp + p.xpCost;
  updateCharacter({
    ...undo,
    xp: Math.min(XP_CAP, Math.max(0, xp)),
    purchases: cur.purchases.filter(x => x.id !== id),
  });
  return null;
}
