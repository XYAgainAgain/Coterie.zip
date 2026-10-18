import { character, updateCharacter, type CharacterState, type PendingUpgrade, type Purchase } from './character';
import {
  gameData, statCapFor, isExclusiveDiscipline, isHumanityGated, disciplineAccessCost, powerXPCost, startingXPPool,
  overBudgetProjectPowers, parseXPValue, projectPowerBudget,
} from './derived';
import { creationMode } from './creation';
import { parsePrerequisites, prereqKey, prereqMet } from '../data/transforms';
import { STAT_NAMES, type StatName, type PrereqOption } from '../data/types';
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

function list(names: string[]): string {
  return names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')}, and ${names.at(-1)}`;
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

/* After an Age Bracket re-base, drops the free picks its BP can't hold, latest first, and
   names them so the change always lands. Merits go before Flaws since dropping one frees XP. */
export function fitToBracket(char: CharacterState, data: GameData | null): { patch: Partial<CharacterState>; notice: string | null } {
  const dropped: string[] = [];
  let knownPowers = char.knownPowers;
  let knownProjectPowers = char.knownProjectPowers;
  if (data) {
    const discBP = char.playbook === 'Ghoul' && char.bp === 0 ? 1 : char.bp;
    const lost = new Set<string>();
    for (const disc of data.disciplines) {
      const gated = isHumanityGated(disc.slug);
      const levels = new Set<number>();
      for (const name of char.knownPowers) {
        const pw = disc.powers.find(x => x.name === name);
        if (!pw) continue;
        /* One free Power per reachable level, as creation picks them */
        if ((!gated && pw.level > discBP) || levels.has(pw.level) || levels.size >= discBP) lost.add(name);
        else levels.add(pw.level);
      }
    }
    const held = new Set(char.knownPowers.filter(n => !lost.has(n)));
    const discs = availableSlugs(char, data);
    for (const queue = [...lost]; queue.length;) {
      const gone = queue.pop()!;
      for (const name of stranded(data, held, new Set([...held].map(prereqKey)), discs, { type: 'power', name: gone })) {
        held.delete(name);
        lost.add(name);
        queue.push(name);
      }
    }
    knownPowers = char.knownPowers.filter(n => held.has(n));
    dropped.push(...char.knownPowers.filter(n => lost.has(n)));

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
    dropped.push(...char.knownProjectPowers.filter(n => lostPP.has(n)));
  }

  const merits = [...char.merits];
  const flaws = [...char.flaws];
  const mfCap = 2 + Math.max(1, char.bp);
  while (merits.length + flaws.length > mfCap) dropped.push((merits.length ? merits.pop()! : flaws.pop()!).name);
  let xp = rebasedXP({ ...char, merits, flaws });
  while (xp < 0 && merits.length) {
    dropped.push(merits.pop()!.name);
    xp = rebasedXP({ ...char, merits, flaws });
  }

  return {
    patch: { knownPowers, knownProjectPowers, merits, flaws, xp },
    notice: dropped.length ? `BP ${char.bp} can't hold ${list(dropped)}, so ${dropped.length > 1 ? 'they were' : 'it was'} dropped.` : null,
  };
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

/* An Archetype pick rewrites every stat; a Playbook change also resets every Discipline and Power */
export const isStatBuy = (p: Purchase) => p.type === 'stat';
export const wipedByPlaybookChange = (p: Purchase) =>
  p.type === 'stat' || p.type === 'discipline-access' || p.type === 'discipline-power';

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
