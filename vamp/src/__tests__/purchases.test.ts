import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { BLANK_CHARACTER, character, newNight, type CharacterState } from '../state/character';
import { gameData } from '../state/derived';
import {
  buyAdvancedMove, buyStat, buyBP, buyDisciplineAccess, buyPower,
  refundPurchase, refundBlocker, refundOverflow, refundWiped, wipedByPlaybookChange,
  undoAllPurchases, fitToBracket, buyMerit, takeFlaw, takeBane, takeBothBanes,
} from '../state/purchases';
import { creationMode } from '../state/creation';
import type { GameData } from '../data/loader';

const power = (name: string, level: number, body = '') => ({ name, level, tags: [], body });

const data = {
  disciplines: [
    {
      name: 'Dominate', slug: 'dominate', powers: [
        power('Cloud Memory', 1),
        power('Compel', 1),
        power('Mesmerize', 2),
        power('Forgetful Mind', 3, '*(Requires: Mesmerize)*'),
      ], projectPowers: [],
    },
    {
      name: 'Blood Sorcery', slug: 'blood-sorcery', powers: [power('Corrosive Vitae', 1)],
      projectPowers: [{ name: 'Wake with Evening\'s Freshness', level: 1, tags: [], requirements: null, body: '', type: 'ritual' }],
    },
    { name: 'Auspex', slug: 'auspex', powers: [power('Heightened Senses', 1)], projectPowers: [] },
    { name: 'Obfuscate', slug: 'obfuscate', powers: [power('Fata Morgana', 1, '*(Requires: Auspex access)*')], projectPowers: [] },
  ],
  predatorTypes: [{ name: 'Siren', discipline: 'Dominate' }],
  playbooks: [{ name: 'Brujah', disciplines: '[Dominate](d.md)', category: 'clan' }],
} as unknown as GameData;

const updateXP = (xp: number) => { character.value = { ...character.value, xp }; };

const setChar = (over: Partial<CharacterState> = {}) => {
  character.value = { ...structuredClone(BLANK_CHARACTER), playbook: 'Brujah', bp: 1, xp: 10, ...over };
};

beforeEach(() => {
  gameData.value = data;
  setChar();
});

afterEach(() => {
  gameData.value = null;
  character.value = structuredClone(BLANK_CHARACTER);
});

describe('buying', () => {
  it('logs an immediate buy in the same write as the XP and the change', () => {
    buyAdvancedMove('Hunt');
    const c = character.value;
    expect(c.xp).toBe(5);
    expect(c.advancedMoves).toEqual(['Hunt']);
    expect(c.purchases).toMatchObject([{ type: 'move', move: 'Hunt', xpCost: 5 }]);
  });

  it('refuses unaffordable or duplicate buys', () => {
    buyAdvancedMove('Hunt');
    buyAdvancedMove('Hunt');
    expect(character.value.xp).toBe(5);
    setChar({ xp: 7 });
    buyStat('Blood');
    expect(character.value.stats.Blood).toBe(0);
    expect(character.value.purchases).toEqual([]);
  });

  it('refuses a stat at its BP cap', () => {
    setChar({ stats: { ...BLANK_CHARACTER.stats, Blood: 3 } });
    buyStat('Blood');
    expect(character.value.stats.Blood).toBe(3);
  });

  it('queues deferred buys without logging them as immediate purchases', () => {
    buyBP(false);
    const c = character.value;
    expect(c.bp).toBe(1);
    expect(c.xp).toBe(0);
    expect(c.pendingUpgrades).toMatchObject([{ type: 'bp', xpCost: 10 }]);
    expect(c.purchases).toEqual([]);
  });

  it('never double-charges a Power already known or queued', () => {
    buyPower('Cloud Memory', 1, 'dominate', true);
    buyPower('Cloud Memory', 1, 'dominate', true);
    expect(character.value.xp).toBe(8);
    buyPower('Mesmerize', 2, 'dominate', false);
    buyPower('Mesmerize', 2, 'dominate', false);
    expect(character.value.xp).toBe(5);
  });

  it('writes no undefined keys, which Firestore rejects', () => {
    buyDisciplineAccess('auspex', true);
    buyDisciplineAccess('obfuscate', false);
    const entries = [...character.value.purchases, ...character.value.pendingUpgrades];
    for (const e of entries) expect(Object.values(e)).not.toContain(undefined);
  });
});

describe('refunding', () => {
  it('reverses each kind of buy and returns its XP', () => {
    setChar({ bp: 2, xp: 10, unlockedDisciplines: ['dominate'] });
    buyStat('Wits');
    const statId = character.value.purchases[0].id;
    expect(refundPurchase(statId)).toBeNull();
    expect(character.value.stats.Wits).toBe(0);
    expect(character.value.xp).toBe(10);

    buyPower('Mesmerize', 2, 'dominate', true);
    expect(refundPurchase(character.value.purchases[0].id)).toBeNull();
    expect(character.value.knownPowers).toEqual([]);
    expect(character.value.purchases).toEqual([]);
  });

  it('clamps at 10 XP and reports the overflow', () => {
    buyAdvancedMove('Hunt');
    character.value = { ...character.value, xp: 8 };
    expect(refundOverflow(8, 5)).toBe(3);
    refundPurchase(character.value.purchases[0].id);
    expect(character.value.xp).toBe(10);
  });

  it('blocks a Power refund while another known Power requires it', () => {
    setChar({ bp: 3, unlockedDisciplines: ['dominate'], knownPowers: ['Forgetful Mind'] });
    buyPower('Mesmerize', 2, 'dominate', true);
    const p = character.value.purchases[0];
    expect(refundBlocker(character.value, p, data)).toMatch(/Forgetful Mind requires Mesmerize/);
    expect(refundPurchase(p.id)).not.toBeNull();
    expect(character.value.knownPowers).toContain('Mesmerize');
  });

  it('blocks a Discipline access refund while its Powers, Rituals, or dependents remain', () => {
    buyDisciplineAccess('blood-sorcery', true);
    const p = character.value.purchases[0];
    character.value = { ...character.value, knownProjectPowers: ['Wake with Evening\'s Freshness'] };
    expect(refundBlocker(character.value, p, data)).toMatch(/Wake with Evening's Freshness/);

    setChar({ xp: 10 });
    buyDisciplineAccess('auspex', true);
    const a = character.value.purchases[0];
    character.value = { ...character.value, knownPowers: ['Fata Morgana'] };
    expect(refundBlocker(character.value, a, data)).toMatch(/requires Auspex access/);
  });

  it('counts Powers queued for New Night as dependents', () => {
    setChar({ bp: 3, unlockedDisciplines: ['dominate'] });
    buyPower('Mesmerize', 2, 'dominate', true);
    const p = character.value.purchases[0];
    buyPower('Forgetful Mind', 3, 'dominate', false);
    expect(refundBlocker(character.value, p, data)).toMatch(/Forgetful Mind requires Mesmerize/);

    setChar({ xp: 10 });
    buyDisciplineAccess('auspex', true);
    const a = character.value.purchases[0];
    buyPower('Fata Morgana', 1, 'obfuscate', false);
    expect(refundBlocker(character.value, a, data)).toMatch(/Fata Morgana requires Auspex access/);
  });

  it('allows an access refund when the Predator Type still grants the Discipline', () => {
    setChar({ predatorType: 'Siren', knownPowers: ['Cloud Memory'] });
    buyDisciplineAccess('dominate', true);
    expect(refundBlocker(character.value, character.value.purchases[0], data)).toBeNull();
  });

  it('blocks a BP refund that would strand a stat or Power above the lower BP', () => {
    setChar({ bp: 2, xp: 10, hunger: 0 });
    buyBP(true);
    const p = character.value.purchases[0];
    character.value = { ...character.value, stats: { ...character.value.stats, Blood: 4 } };
    expect(refundBlocker(character.value, p, data)).toMatch(/Blood can't exceed \+3 at BP 2/);

    character.value = { ...character.value, stats: { ...BLANK_CHARACTER.stats }, knownPowers: ['Forgetful Mind'] };
    expect(refundBlocker(character.value, p, data)).toMatch(/Forgetful Mind needs BP 3/);

    character.value = { ...character.value, knownPowers: [] };
    expect(refundPurchase(p.id)).toBeNull();
    expect(character.value.bp).toBe(2);
  });

  it('blocks a refund whose effect is already gone', () => {
    buyAdvancedMove('Hunt');
    const p = character.value.purchases[0];
    character.value = { ...character.value, advancedMoves: [] };
    expect(refundPurchase(p.id)).toMatch(/no longer Advanced/);
    expect(character.value.xp).toBe(5);
  });
});

describe('refunding against compound prerequisites', () => {
  const orData = {
    disciplines: [
      {
        name: 'Dominate', slug: 'dominate', powers: [
          power('Cloud Memory', 1),
          power('The Forgetful Mind', 1),
          power('Lethe\'s Call', 1, '*(Requires: **Cloud Memory** or **The Forgetful Mind**)*'),
        ], projectPowers: [],
      },
      {
        name: 'Protean', slug: 'protean', powers: [
          power('Vicissitude', 1),
          power('Fleshcrafting', 1, '*(Requires: **Vicissitude** + Dominate access)*'),
        ], projectPowers: [],
      },
      { name: 'Auspex', slug: 'auspex', powers: [], projectPowers: [] },
      { name: 'Obfuscate', slug: 'obfuscate', powers: [power('Seer\'s Veil', 1, '*(Requires: Auspex access or Dominate access)*')], projectPowers: [] },
    ],
    predatorTypes: [{ name: 'Siren', discipline: 'Dominate' }],
    playbooks: [{ name: 'Brujah', disciplines: '[Dominate](d.md)', category: 'clan' }],
  } as unknown as GameData;

  beforeEach(() => { gameData.value = orData; });

  it('lets one option of an either-or go while the other is held', () => {
    setChar({ unlockedDisciplines: ['dominate'], knownPowers: ['Lethe\'s Call', 'The Forgetful Mind'] });
    buyPower('Cloud Memory', 1, 'dominate', true);
    const p = character.value.purchases[0];
    expect(refundBlocker(character.value, p, orData)).toBeNull();

    character.value = { ...character.value, knownPowers: ['Lethe\'s Call', 'Cloud Memory'] };
    expect(refundBlocker(character.value, p, orData)).toMatch(/Lethe's Call requires Cloud Memory/);
  });

  it('does not let a queued alternative stand in, since it could be refunded next', () => {
    setChar({ unlockedDisciplines: ['dominate'], knownPowers: ['Lethe\'s Call'] });
    buyPower('Cloud Memory', 1, 'dominate', true);
    const p = character.value.purchases[0];
    buyPower('The Forgetful Mind', 1, 'dominate', false);
    expect(refundBlocker(character.value, p, orData)).toMatch(/Lethe's Call requires Cloud Memory/);
  });

  it('blocks each half of an all-of requirement', () => {
    setChar({ unlockedDisciplines: ['protean'], knownPowers: ['Fleshcrafting'] });
    buyDisciplineAccess('dominate', true);
    const a = character.value.purchases[0];
    buyPower('Vicissitude', 1, 'protean', true);
    const v = character.value.purchases[1];
    expect(refundBlocker(character.value, a, orData)).toMatch(/Fleshcrafting requires Dominate access/);
    expect(refundBlocker(character.value, v, orData)).toMatch(/Fleshcrafting requires Vicissitude/);
  });

  it('lets one Discipline of an either-or go while the other stays available', () => {
    setChar({ unlockedDisciplines: ['obfuscate'], knownPowers: ['Seer\'s Veil'] });
    buyDisciplineAccess('auspex', true);
    const a = character.value.purchases[0];
    expect(refundBlocker(character.value, a, orData)).toMatch(/Seer's Veil requires Auspex access/);
    character.value = { ...character.value, predatorType: 'Siren' };
    expect(refundBlocker(character.value, a, orData)).toBeNull();
  });
});

describe('locking in', () => {
  it('New Night ends the refund window', () => {
    buyAdvancedMove('Hunt');
    newNight();
    expect(character.value.purchases).toEqual([]);
    expect(character.value.advancedMoves).toEqual(['Hunt']);
  });

  it('a reset refunds the buys it wiped and keeps the rest refundable', () => {
    setChar({ bp: 2, xp: 10 });
    buyAdvancedMove('Hunt');
    setChar({ ...character.value, xp: 9 });
    buyStat('Blood');
    const patch = refundWiped(character.value, wipedByPlaybookChange);
    expect(patch.purchases.map(p => p.type)).toEqual(['move']);
    expect(patch.xp).toBe(9);
  });
});

describe('creation', () => {
  afterEach(() => { creationMode.value = false; });

  it('keeps pool math honest when a BP refund shrinks the starting pool', () => {
    creationMode.value = true;
    const flaw = (xpGain: string) => ({ name: xpGain, xpGain });
    setChar({ bp: 3, xp: 10, hunger: 0, flaws: [flaw('+2 XP'), flaw('+2 XP')] });
    buyBP(true);
    character.value = { ...character.value, flaws: [flaw('+2 XP')] };
    refundPurchase(character.value.purchases[0].id);
    expect(character.value.bp).toBe(3);
    expect(character.value.xp).toBe(8);
  });

  it('blocks a BP refund that would leave too many Merits and Flaws or free Powers', () => {
    creationMode.value = true;
    setChar({ bp: 2, xp: 10, hunger: 0, startingDisciplines: ['dominate'], unlockedDisciplines: ['dominate'] });
    buyBP(true);
    const p = character.value.purchases[0];
    const merit = (name: string) => ({ name, xpCost: '1' });
    character.value = { ...character.value, merits: ['A', 'B', 'C', 'D', 'E'].map(merit) };
    expect(refundBlocker(character.value, p, data, true)).toMatch(/allows 4 Merits and Flaws/);

    character.value = { ...character.value, merits: [], knownPowers: ['Cloud Memory', 'Compel', 'Mesmerize'] };
    expect(refundBlocker(character.value, p, data, true)).toMatch(/Dominate has 3 free Powers/);
    expect(refundBlocker(character.value, p, data, false)).toBeNull();
  });

  it('blocks a BP refund that would strand a Ritual above the lower BP', () => {
    setChar({ bp: 0, xp: 10, hunger: 0 });
    buyBP(true);
    character.value = { ...character.value, knownProjectPowers: ['Wake with Evening\'s Freshness'] };
    expect(refundBlocker(character.value, character.value.purchases[0], data)).toMatch(/needs BP 1/);
  });
});

describe('Age Bracket re-base', () => {
  it('undoes everything the logged buys bought', () => {
    setChar({
      stats: { ...BLANK_CHARACTER.stats, Blood: 2 }, advancedMoves: ['Feed'],
      unlockedDisciplines: ['dominate', 'auspex'], knownPowers: ['Compel', 'Heightened Senses'],
      purchases: [
        { id: 'a', type: 'stat', stat: 'Blood', xpCost: 8 },
        { id: 'b', type: 'move', move: 'Feed', xpCost: 5 },
        { id: 'c', type: 'discipline-access', slug: 'auspex', xpCost: 5 },
        { id: 'd', type: 'discipline-power', powerName: 'Heightened Senses', xpCost: 2 },
        { id: 'e', type: 'flaw', name: 'Prey Exclusion', xpCost: -2 },
      ],
      flaws: [{ name: 'Prey Exclusion', xpGain: '2' }],
    });
    const undone = undoAllPurchases(character.value);
    expect(undone.stats?.Blood).toBe(1);
    expect(undone.advancedMoves).not.toContain('Feed');
    expect(undone.unlockedDisciplines).not.toContain('auspex');
    expect(undone.knownPowers).toEqual(['Compel']);
    expect(undone.unlockedDisciplines).toEqual(['dominate']);
    expect(undone.flaws).toEqual([]);
    expect(undone.purchases).toEqual([]);
  });

  it('drops free Powers the lower BP cannot hold and names them', () => {
    setChar({ bp: 1, unlockedDisciplines: ['dominate'], knownPowers: ['Compel', 'Mesmerize'] });
    const { patch, drops } = fitToBracket(character.value, data);
    expect(patch.knownPowers).toEqual(['Compel']);
    expect(drops).toEqual([{ name: 'Mesmerize', kind: 'power', reason: 'bp' }]);
  });

  it("keeps a Predator Type Discipline's bonus Power", () => {
    setChar({ bp: 1, unlockedDisciplines: ['dominate'], knownPowers: ['Compel', 'Cloud Memory'] });
    expect(fitToBracket(character.value, data).patch.knownPowers).toEqual(['Compel']);
    setChar({ bp: 1, predatorType: 'Siren', unlockedDisciplines: ['dominate'], knownPowers: ['Compel', 'Cloud Memory'] });
    expect(fitToBracket(character.value, data).patch.knownPowers).toEqual(['Compel', 'Cloud Memory']);
  });

  it("gives no bonus Power when the Predator Type Discipline isn't a Playbook option", () => {
    const apart = structuredClone(data);
    apart.playbooks[0].disciplines = '[Auspex](a.md)';
    setChar({ bp: 1, predatorType: 'Siren', unlockedDisciplines: ['dominate', 'auspex'], knownPowers: ['Compel', 'Cloud Memory'] });
    expect(fitToBracket(character.value, apart).patch.knownPowers).toEqual(['Compel']);
  });

  it('keeps one free Power per level, earliest first, and drops what required the rest', () => {
    const dupData = structuredClone(data);
    dupData.disciplines[0].powers.push(power('Entrancement', 2));
    setChar({ bp: 3, unlockedDisciplines: ['dominate'], knownPowers: ['Compel', 'Entrancement', 'Mesmerize', 'Forgetful Mind'] });
    const { patch, drops } = fitToBracket(character.value, dupData);
    expect(patch.knownPowers).toEqual(['Compel', 'Entrancement']);
    expect(drops).toEqual([
      { name: 'Mesmerize', kind: 'power', reason: 'bp' },
      { name: 'Forgetful Mind', kind: 'power', reason: 'prereq', needs: 'Mesmerize' },
    ]);
  });

  it('drops Rituals above the lower BP', () => {
    setChar({ bp: 0, unlockedDisciplines: ['blood-sorcery'], knownProjectPowers: ["Wake with Evening's Freshness"] });
    expect(fitToBracket(character.value, data).patch.knownProjectPowers).toEqual([]);
  });

  it('drops Merits before Flaws past the cap, and charges kept Merits to the fresh pool', () => {
    setChar({
      bp: 1,
      merits: [{ name: 'Iron Gullet', xpCost: '3' }, { name: 'Haven', xpCost: '2' }],
      flaws: [{ name: 'Prey Exclusion', xpGain: '2' }, { name: 'Dark Secret', xpGain: '1' }],
    });
    const { patch, drops } = fitToBracket(character.value, data);
    expect(patch.merits).toEqual([{ name: 'Iron Gullet', xpCost: '3' }]);
    expect(patch.flaws).toHaveLength(2);
    expect(patch.xp).toBe(2);
    expect(drops).toEqual([{ name: 'Haven', kind: 'merit', reason: 'bp' }]);
  });

  it('drops Merits the fresh pool cannot pay for', () => {
    setChar({ bp: 1, merits: [{ name: 'Iron Gullet', xpCost: '3' }] });
    const { patch, drops } = fitToBracket(character.value, data);
    expect(patch.merits).toEqual([]);
    expect(patch.xp).toBe(2);
    expect(drops).toEqual([{ name: 'Iron Gullet', kind: 'merit', reason: 'xp' }]);
  });

  it('leaves a sheet that already fits alone', () => {
    setChar({ bp: 2, unlockedDisciplines: ['dominate'], knownPowers: ['Compel', 'Mesmerize'] });
    expect(fitToBracket(character.value, data).drops).toEqual([]);
  });
});

describe('Both Clan Banes in play', () => {
  it('grants 5 XP and undoes back to the earlier Bane', () => {
    setChar({ xp: 3, baneChoice: 'variant' });
    takeBothBanes();
    expect(character.value.baneChoice).toBe('both');
    expect(character.value.xp).toBe(8);
    expect(refundPurchase(character.value.purchases[0].id)).toBeNull();
    expect(character.value.baneChoice).toBe('variant');
    expect(character.value.xp).toBe(3);
  });

  it("won't undo once the XP is spent", () => {
    setChar({ xp: 0 });
    takeBothBanes();
    updateXP(2);
    expect(refundBlocker(character.value, character.value.purchases[0], data)).toMatch(/takes back 5 XP/);
  });

  it('is undone by an Age Bracket re-base', () => {
    setChar({ xp: 0 });
    takeBothBanes();
    expect(undoAllPurchases(character.value).baneChoice).toBe('standard');
  });
});

describe('Merits, Flaws, and Banes in play', () => {
  it('buys a Merit with XP and refunds it until New Night', () => {
    setChar({ xp: 5 });
    buyMerit('Iron Gullet', '3');
    expect(character.value.xp).toBe(2);
    expect(character.value.merits).toEqual([{ name: 'Iron Gullet', xpCost: '3' }]);
    expect(refundPurchase(character.value.purchases[0].id)).toBeNull();
    expect(character.value.xp).toBe(5);
    expect(character.value.merits).toEqual([]);
  });

  it('logs only the XP a Flaw actually gave under the cap', () => {
    setChar({ xp: 9 });
    takeFlaw('Prey Exclusion', '2');
    expect(character.value.xp).toBe(10);
    expect(character.value.purchases[0].xpCost).toBe(-1);
  });

  it("won't undo a Flaw or Bane whose XP is already spent", () => {
    setChar({ xp: 2 });
    takeBane('Running Water', '3');
    updateXP(1);
    const p = character.value.purchases[0];
    expect(refundBlocker(character.value, p, data)).toMatch(/takes back 3 XP/);
    updateXP(3);
    expect(refundPurchase(p.id)).toBeNull();
    expect(character.value.xp).toBe(0);
    expect(character.value.folkloricBanes).toEqual([]);
  });
});
