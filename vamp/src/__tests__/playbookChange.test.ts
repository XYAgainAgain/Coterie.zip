import { describe, it, expect, afterEach } from 'vitest';
import { BLANK_CHARACTER, character, type CharacterState, type Purchase } from '../state/character';
import { gameData, computeGrantedDisciplineSlugs, brandNewOsirianFormer, osirianOverlapPool } from '../state/derived';
import { isOsirianSidegrade, playbookSwitchPatch, formerPlaybookPatch, xpStepRebase } from '../state/purchases';
import { getDisciplineConfig } from '../state/disciplineConfig';
import { stepComplete, xpStepSnapshotDue } from '../state/creation';
import type { GameData } from '../data/loader';
import type { Playbook, PredatorType } from '../data/types';

const disc = (name: string, powers: string[] = []) => ({
  name,
  slug: name.toLowerCase().replace(/\s+/g, '-'),
  powers: powers.map(p => ({ name: p, level: 1, body: '' })),
  projectPowers: [],
});

const link = (n: string) => `[**${n}**](../disciplines/${n.toLowerCase().replace(/\s+/g, '-')}.md)`;

const data = {
  disciplines: [
    disc('Celerity', ['Rapidity']), disc('Potence', ['Prowess']), disc('Presence', ['Awe', 'Daunt']),
    disc('Auspex', ['Heightened Senses']), disc('Fortitude'), disc('Blood Sorcery'), disc('Oblivion'),
    disc('Bardo', ['Calm Heart']), disc('Daimonion', ['Sense the Sin']),
    disc('Thin-Blood Alchemy', ['Far Reach']), disc('Melpominee', ['Missing Voice']),
    disc('Visceratika', ['Skin of the Chameleon']), disc('Protean'),
  ],
  playbooks: [
    { name: 'Brujah', category: 'clan', disciplines: `Choose 2 to start: ${link('Celerity')} | ${link('Potence')} | ${link('Presence')}` },
    { name: 'Toreador', category: 'clan', disciplines: `Choose 2 to start: ${link('Auspex')} | ${link('Celerity')} | ${link('Presence')}` },
    { name: 'Baali', category: 'clanless', disciplines: `You start with exclusive access to ${link('Daimonion')}. Choose 1 additional: ${link('Blood Sorcery')} | ${link('Oblivion')} | ${link('Presence')}` },
    { name: 'Daughter of Cacophony', category: 'clanless', disciplines: `You start with exclusive access to ${link('Melpominee')}. Choose 1 additional: ${link('Fortitude')} | ${link('Presence')}` },
    { name: 'Osirian', category: 'clanless', disciplines: `You start with exclusive access to ${link('Bardo')}. Choose a former [Playbook](creating-your-character.md#x) to represent your past bloodline and select 1 Discipline from its pool.` },
    { name: 'Thin-Blood', category: 'clanless', disciplines: `You have exclusive access to ${link('Thin-Blood Alchemy')}, you get another Discipline from your Predator Type.` },
    { name: 'Ghoul', category: 'clanless', disciplines: 'Choose 1 Discipline from those available to your patron.' },
    { name: 'Caitiff', category: 'clanless', disciplines: 'Choose any 2 Disciplines to start with.' },
    { name: 'Gargoyle', category: 'clanless', disciplines: `You start with exclusive access to ${link('Visceratika')}. Choose 1 additional: ${link('Potence')} | ${link('Protean')}` },
  ],
  predatorTypes: [{ name: 'Siren', discipline: 'Presence' }],
  ageBrackets: [
    { name: 'Semimortal', startingBloodPotency: 0, startingHumanity: '9' },
    { name: 'Fledgling', startingBloodPotency: 1, startingHumanity: '7–8' },
    { name: 'Neonate', startingBloodPotency: 2, startingHumanity: '6' },
  ],
  optionalExtras: {
    clanBaneVariants: [{ clan: 'Brujah', baneName: 'Violent Temper' }],
    folkloricBanes: [
      { baneName: 'Holy Water', xpGain: '+2 XP' }, { baneName: "Ding-Dong Don't", xpGain: '+2 XP' },
      { baneName: 'Holy Symbols', xpGain: '+2 XP' }, { baneName: 'Noxious Garlic', xpGain: '+1 XP' },
    ],
    merits: [
      { name: 'Allies', limit: '—', xpCost: '2' },
      { name: 'Tortured Artist', limit: 'Requires Toreador or Daughter of Cacophony', xpCost: '3' },
      { name: 'Vampiric Resilience', limit: 'Only Thin-Bloods', xpCost: '2' },
      { name: 'Unseemly Aura', limit: 'Only Ghouls', xpCost: '1' },
      { name: 'Fight or Flight', limit: '—', xpCost: '1' },
      { name: 'Soothed Beast', limit: 'Requires *Siren* or *Pursuer* Predator Type', xpCost: '1' },
    ],
    flaws: [
      { name: 'Enemy', limit: '—', xpGain: '+2' },
      { name: 'Inherited Bane', limit: '—', xpGain: '+2' },
      { name: 'Wretched Embrace', limit: 'Unavailable to anyone incapable of the Embrace', xpGain: '+2' },
      { name: 'Monstrous Reflection', limit: 'Baali Only', xpGain: '+2' },
      { name: 'Hollow Mirror', limit: 'Requires *Monstrous Reflection*', xpGain: '+1' },
      { name: 'Living in the Past', limit: 'BP 2+', xpGain: '+1' },
    ],
  },
} as unknown as GameData;

const pb = (name: string) => data.playbooks.find(p => p.name === name) as Playbook;
const allSlugs = data.disciplines.map(d => d.slug);

const make = (over: Partial<CharacterState> = {}): CharacterState =>
  ({ ...structuredClone(BLANK_CHARACTER), bp: 1, ageBracket: 'Fledgling', humanity: 8, ...over });

const sw = (char: CharacterState, to: string) => {
  const r = playbookSwitchPatch(char, to, data);
  return { ...r, next: { ...char, ...r.patch } };
};

const userBane = { baneName: 'Noxious Garlic', xpGain: '+1 XP', fromPlaybookBane: false };
const baaliBanes = ['Holy Water', "Ding-Dong Don't", 'Holy Symbols'].map(baneName => ({ baneName, xpGain: '+2 XP', fromPlaybookBane: true }));
const buy = (p: Record<string, unknown>) => ({ id: crypto.randomUUID(), ...p }) as unknown as Purchase;

afterEach(() => {
  gameData.value = null;
  character.value = structuredClone(BLANK_CHARACTER);
});

describe('isOsirianSidegrade', () => {
  it('lets only an existing vampire walk into the order', () => {
    expect(isOsirianSidegrade('Brujah', 'Osirian')).toBe(true);
    expect(isOsirianSidegrade('Baali', 'Osirian')).toBe(true);
    expect(isOsirianSidegrade('Thin-Blood', 'Osirian')).toBe(true);
    expect(isOsirianSidegrade('Ghoul', 'Osirian')).toBe(false);
    expect(isOsirianSidegrade('', 'Osirian')).toBe(false);
    expect(isOsirianSidegrade('Brujah', 'Toreador')).toBe(false);
  });
});

describe('ordinary switch', () => {
  const brujah = make({
    playbook: 'Brujah',
    archetypeName: 'Brute',
    stats: { Blood: 2, Shadow: 1, Resolve: 1, Demeanor: 0, Wits: -1 },
    predatorType: 'Siren',
    unlockedDisciplines: ['celerity', 'potence'],
    startingDisciplines: ['celerity', 'potence'],
    knownPowers: ['Rapidity', 'Prowess'],
    merits: [{ name: 'Allies', xpCost: '2' }],
    flaws: [{ name: 'Enemy', xpGain: '+2' }],
    folkloricBanes: [userBane],
    xp: 1,
    purchases: [
      buy({ id: 'stat', type: 'stat', stat: 'Blood', xpCost: 8 }),
      buy({ id: 'pow', type: 'discipline-power', powerName: 'Prowess', xpCost: 2 }),
      buy({ id: 'flaw', type: 'flaw', name: 'Enemy', xpCost: -2 }),
      buy({ id: 'move', type: 'move', move: 'Brawl', xpCost: 5 }),
    ],
    pendingUpgrades: [{ id: 'q', type: 'discipline-power', powerName: 'Awe', xpCost: 2 }],
  });

  it('resets the Playbook-bound picks and refunds their buys', () => {
    const { next } = sw(brujah, 'Toreador');
    /* Siren's Presence is a Toreador option, so with no Presence held there's nothing to keep */
    expect(next).toMatchObject({ playbook: 'Toreador', archetypeName: '', predatorType: 'Siren', unlockedDisciplines: [], knownPowers: [] });
    expect(next.stats).toEqual(BLANK_CHARACTER.stats);
    expect(next.pendingUpgrades).toEqual([]);
    /* 1 + 8 stat + 2 Power + 2 queued Power, capped */
    expect(next.xp).toBe(10);
    expect(sw({ ...brujah, xp: 0, purchases: brujah.purchases.slice(1) }, 'Toreador').next.xp).toBe(4);
  });

  it('keeps Merits, Flaws, and user Banes along with their ledger rows and XP', () => {
    const { next } = sw({ ...brujah, purchases: brujah.purchases.slice(2), pendingUpgrades: [] }, 'Toreador');
    expect(next.merits).toEqual(brujah.merits);
    expect(next.flaws).toEqual(brujah.flaws);
    expect(next.folkloricBanes).toEqual([userBane]);
    expect(next.purchases.map(p => p.id)).toEqual(['flaw', 'move']);
    expect(next.xp).toBe(1);
  });

  it('names everything it resets', () => {
    const { notice } = sw({ ...brujah, xpTriggers: [true, false] }, 'Toreador');
    expect(notice).toContain('stats');
    expect(notice).not.toContain('Predator Type');
    expect(notice).toContain('Disciplines (Celerity and Potence)');
    expect(notice).toContain('Powers');
    expect(notice).toContain('checked XP triggers');
    expect(notice).not.toContain('Merit');
    expect(notice).not.toContain('Allies');
  });

  it('grants the new Playbook and Predator Type Disciplines in the patch itself', () => {
    const { next } = sw(make({ playbook: 'Brujah', predatorType: 'Siren', unlockedDisciplines: ['celerity', 'presence'] }), 'Baali');
    expect(next.unlockedDisciplines).toEqual(['daimonion', 'presence']);
    expect(sw(make({ playbook: 'Brujah', predatorType: 'Siren' }), 'Thin-Blood').next.unlockedDisciplines)
      .toEqual(['thin-blood-alchemy', 'presence']);
  });

  it('keeps the Predator Type Discipline as a pick, with Powers its allowance still covers', () => {
    const held = make({ playbook: 'Brujah', predatorType: 'Siren', unlockedDisciplines: ['celerity', 'presence'], knownPowers: ['Awe', 'Rapidity'] });
    const { next, notice } = sw(held, 'Toreador');
    expect(next.unlockedDisciplines).toEqual(['presence']);
    expect(next.knownPowers).toEqual(['Awe']);
    expect(notice).toContain('Disciplines (Celerity)');
  });

  it('keeps a Custom spread and its stat buys, but drops the Predator Type for a Ghoul', () => {
    const custom = make({
      playbook: 'Brujah', archetypeName: 'Custom', predatorType: 'Siren', xp: 0,
      stats: { Blood: 3, Shadow: 1, Resolve: 1, Demeanor: 0, Wits: -1 },
      purchases: [buy({ id: 's', type: 'stat', stat: 'Blood', xpCost: 8 })],
    });
    const toreador = sw(custom, 'Toreador');
    expect(toreador.next).toMatchObject({ archetypeName: 'Custom', stats: custom.stats, xp: 0 });
    expect(toreador.next.purchases.map(p => p.id)).toEqual(['s']);
    const ghoul = sw(custom, 'Ghoul');
    expect(ghoul.next.predatorType).toBe('');
    expect(ghoul.notice).toContain('Predator Type');
  });

  it('skips the confirm when nothing is lost', () => {
    expect(sw(make(), 'Brujah').notice).toBeNull();
    expect(sw(make({ playbook: 'Brujah', merits: [{ name: 'Allies', xpCost: '2' }] }), 'Toreador').notice).toBeNull();
  });

  it('drops Both Clan Banes and takes back their XP, ledgered or pooled', () => {
    const ledgered = make({ playbook: 'Brujah', baneChoice: 'both', xp: 7, purchases: [buy({ type: 'clan-bane', from: 'standard', xpCost: -5 })] });
    const a = sw(ledgered, 'Toreador');
    expect(a.next).toMatchObject({ baneChoice: 'standard', purchases: [], xp: 2 });
    expect(a.notice).toContain('Both Clan Banes');
    expect(sw(make({ playbook: 'Brujah', baneChoice: 'both', xp: 7 }), 'Toreador').next.xp).toBe(2);
    expect(sw({ ...ledgered, xp: 3 }, 'Toreador').next.xp).toBe(0);
  });

  it('names a Ghoul patron left behind', () => {
    const ghoul = make({ playbook: 'Ghoul', ageBracket: 'Semimortal', bp: 0, ghoulPatron: { type: 'npc', bloodline: 'Brujah', bp: 2, vampUrl: '' } });
    const { next, notice } = sw(ghoul, 'Brujah');
    expect(next.ghoulPatron).toBeNull();
    expect(notice).toContain('Ghoul patron');
  });
});

describe('confirm coverage', () => {
  it('names a queued upgrade and asks when it only moves XP', () => {
    const c = make({ playbook: 'Brujah', xp: 0, pendingUpgrades: [{ id: 'q', type: 'discipline-access', slug: 'auspex', xpCost: 5 }] });
    const { next, notice } = sw(c, 'Toreador');
    expect(next).toMatchObject({ pendingUpgrades: [], xp: 5 });
    expect(notice).toContain('queued upgrades (Unlock Auspex)');
    expect(notice).toContain('XP goes from 0 to 5');
  });

  it('names a reset Clan Bane Variant by its Bane, side-grades included', () => {
    expect(sw(make({ playbook: 'Brujah', baneChoice: 'variant' }), 'Toreador').notice).toContain('Violent Temper Bane Variant');
    expect(sw(make({ playbook: 'Brujah', baneChoice: 'both', xp: 7 }), 'Toreador').notice).toContain('Both Clan Banes choice (with Violent Temper)');
    const side = sw(make({ playbook: 'Brujah', baneChoice: 'variant' }), 'Osirian');
    expect(side.next.baneChoice).toBe('standard');
    expect(side.notice).toContain('drops your Violent Temper Bane Variant');
  });
});

describe('switch edge cases', () => {
  it('judges Predator Type limits against the Predator Type a Ghoul loses', () => {
    const c = make({ playbook: 'Brujah', predatorType: 'Siren', merits: [{ name: 'Soothed Beast', xpCost: '1' }] });
    const ghoul = sw(c, 'Ghoul');
    expect(ghoul.next.merits).toEqual([]);
    expect(ghoul.notice).toContain('Soothed Beast');
    expect(sw(c, 'Toreador').next.merits).toEqual(c.merits);
  });

  it('refunds bought access to a Discipline the new Playbook grants, keeping the Discipline', () => {
    const c = make({
      playbook: 'Brujah', predatorType: 'Siren', xp: 0, unlockedDisciplines: ['celerity', 'potence', 'presence'],
      purchases: [buy({ id: 'a', type: 'discipline-access', slug: 'presence', xpCost: 4 })],
    });
    const { next } = sw(c, 'Gargoyle');
    expect(next.unlockedDisciplines).toEqual(['visceratika', 'presence']);
    expect(next).toMatchObject({ purchases: [], xp: 4 });
  });

  it('drops only the Predator Type picks past the new allowance, latest first', () => {
    const c = make({ playbook: 'Brujah', predatorType: 'Siren', unlockedDisciplines: ['celerity', 'presence'], knownPowers: ['Awe', 'Daunt', 'Rapidity'] });
    expect(sw(c, 'Toreador').next.knownPowers).toEqual(['Awe', 'Daunt']);
    const { next, notice } = sw(c, 'Gargoyle');
    expect(next.knownPowers).toEqual(['Awe']);
    expect(notice).toContain('Powers');
  });

  it('keeps a queued Power on the kept Predator Type Discipline', () => {
    const c = make({
      playbook: 'Brujah', predatorType: 'Siren', xp: 0, unlockedDisciplines: ['celerity', 'presence'], knownPowers: ['Awe'],
      pendingUpgrades: [
        { id: 'q', type: 'discipline-power', powerName: 'Daunt', xpCost: 2 },
        { id: 'r', type: 'discipline-power', powerName: 'Rapidity', xpCost: 2 },
      ],
    });
    const { next, notice } = sw(c, 'Toreador');
    expect(next.pendingUpgrades.map(u => u.id)).toEqual(['q']);
    expect(next.xp).toBe(2);
    expect(notice).toContain('queued upgrades (');
  });

  it("leaves a side-grade's Predator Type Discipline ungranted when its old Playbook offered it", () => {
    const siren = data.predatorTypes[0] as PredatorType;
    const granted = (c: CharacterState) => computeGrantedDisciplineSlugs(pb('Osirian'), siren, data, osirianOverlapPool(c, data));
    const brujah = sw(make({ playbook: 'Brujah', predatorType: 'Siren', unlockedDisciplines: ['celerity', 'potence'] }), 'Osirian').next;
    expect(granted(brujah).has('presence')).toBe(false);
    const thinBlood = sw(make({ playbook: 'Thin-Blood', predatorType: 'Siren', unlockedDisciplines: ['thin-blood-alchemy', 'presence'] }), 'Osirian').next;
    expect(granted(thinBlood).has('presence')).toBe(true);
  });

  it('asks before resetting a Humanity set by hand', () => {
    const tb = make({ playbook: 'Thin-Blood', ageBracket: 'Semimortal', bp: 0, humanity: 6 });
    expect(sw(tb, 'Ghoul').notice).toContain('Humanity');
    expect(sw({ ...tb, humanity: 9 }, 'Ghoul').notice).toBeNull();
  });

  it('ignores a stale Predator Type left on a Ghoul', () => {
    const { next, notice } = sw(make({ playbook: 'Ghoul', ageBracket: 'Semimortal', bp: 0, predatorType: 'Siren' }), 'Brujah');
    expect(next).toMatchObject({ predatorType: '', unlockedDisciplines: [] });
    expect(notice ?? '').not.toContain('Predator Type');
  });
});

describe('XP-step re-base', () => {
  it('keeps a held Advanced Move charged through a switch and re-pick', () => {
    const brujah = make({
      playbook: 'Brujah', ageBracket: 'Neonate', bp: 2, unlockedDisciplines: ['celerity', 'potence'],
      startingDisciplines: ['celerity', 'potence'], flaws: [{ name: 'Enemy', xpGain: '+2' }],
      advancedMoves: ['Brawl'], xp: 1, purchases: [buy({ id: 'brawl', type: 'move', move: 'Brawl', xpCost: 5 })],
    });
    const switched = sw(brujah, 'Toreador').next;
    expect(switched.startingDisciplines).toEqual([]);
    const repicked = { ...switched, unlockedDisciplines: ['auspex', 'celerity'] };
    const rebased = { ...repicked, ...xpStepRebase(repicked) };
    expect(rebased.advancedMoves).toEqual(['Brawl']);
    expect(rebased.purchases.map(p => p.id)).toEqual(['brawl']);
    /* Pool 4 + 2 Enemy − 5 Brawl */
    expect(rebased.xp).toBe(1);
    expect(rebased.startingDisciplines).toEqual(['auspex', 'celerity']);
  });

  it('keeps a held BP buy charged, folds Flaw rows into the pool, and clears rows for what is gone', () => {
    const c = make({
      playbook: 'Toreador', bp: 2, unlockedDisciplines: ['auspex'],
      flaws: [{ name: 'Enemy', xpGain: '+2' }],
      folkloricBanes: [userBane], baneChoice: 'both', xp: 0,
      purchases: [
        buy({ id: 'bp', type: 'bp', xpCost: 10 }),
        buy({ id: 'e', type: 'flaw', name: 'Enemy', xpCost: -2 }),
        buy({ id: 'gone', type: 'discipline-power', powerName: 'Heightened Senses', xpCost: 2 }),
      ],
    });
    const r = xpStepRebase(c);
    expect(r.purchases.map(p => p.id)).toEqual(['bp']);
    /* Pool min(10, 4 + 2 + 1 + 5) − 10 BP */
    expect(r.xp).toBe(0);
    expect(xpStepRebase({ ...c, purchases: [] }).xp).toBe(10);
  });

  it('keeps queued upgrades charged', () => {
    const c = make({
      playbook: 'Toreador', bp: 2, unlockedDisciplines: ['auspex'], flaws: [{ name: 'Enemy', xpGain: '+2' }],
      pendingUpgrades: [{ id: 'q', type: 'discipline-power', powerName: 'Heightened Senses', xpCost: 2 }],
    });
    const r = xpStepRebase(c);
    expect(r.pendingUpgrades.map(u => u.id)).toEqual(['q']);
    expect(r.xp).toBe(4);
  });
});

describe('Bardo and Daimonion on every path', () => {
  it('Gangrel-like Clan → Osirian ends with Bardo', () => {
    expect(sw(make({ playbook: 'Brujah', unlockedDisciplines: ['celerity', 'potence'] }), 'Osirian').next.unlockedDisciplines)
      .toEqual(['bardo', 'celerity', 'potence']);
  });

  it('Baali → Osirian ends with Bardo and no Daimonion, even before Daimonion was granted', () => {
    expect(sw(make({ playbook: 'Baali', unlockedDisciplines: ['daimonion', 'oblivion'] }), 'Osirian').next.unlockedDisciplines)
      .toEqual(['bardo', 'oblivion']);
    expect(sw(make({ playbook: 'Baali', unlockedDisciplines: ['oblivion'] }), 'Osirian').next.unlockedDisciplines)
      .toEqual(['bardo', 'oblivion']);
  });

  it('Osirian → Baali ends with Daimonion and no Bardo, from either kind of Osirian', () => {
    const side = make({ playbook: 'Osirian', osirianSidegrade: true, formerPlaybook: 'Brujah', unlockedDisciplines: ['bardo', 'celerity'], knownPowers: ['Calm Heart'] });
    const fresh = make({ playbook: 'Osirian', formerPlaybook: 'Brujah', unlockedDisciplines: ['bardo', 'potence'] });
    for (const c of [side, fresh]) {
      const { next } = sw(c, 'Baali');
      expect(next.unlockedDisciplines).toEqual(['daimonion']);
      expect(next.knownPowers).toEqual([]);
    }
  });

  it('a brand-new Osirian (Ghoul → Osirian) starts with Bardo alone', () => {
    const ghoul = make({ playbook: 'Ghoul', ageBracket: 'Semimortal', bp: 0, unlockedDisciplines: ['potence'] });
    expect(sw(ghoul, 'Osirian').next.unlockedDisciplines).toEqual(['bardo']);
  });
});

describe('when to ask', () => {
  const fresh = () => ({ ...structuredClone(BLANK_CHARACTER), name: 'Fresh' });

  it.each(['Brujah', 'Ghoul', 'Thin-Blood', 'Baali'])('a fresh character picking %s gets no confirm', (to) => {
    expect(sw(fresh(), to).notice).toBeNull();
  });

  it('a chosen Age Bracket reset by entering Semimortal asks', () => {
    const { notice } = sw({ ...fresh(), playbook: 'Brujah', ageBracket: 'Fledgling', bp: 1, humanity: 8, xp: 2 }, 'Ghoul');
    expect(notice).toContain('Age Bracket');
  });

  it('XP going down asks; XP going up does not', () => {
    expect(sw(make({ playbook: 'Brujah', baneChoice: 'both', xp: 7 }), 'Toreador').notice).not.toBeNull();
    expect(sw(make({ playbook: 'Brujah', xp: 2 }), 'Baali').notice).toBeNull();
  });
});

describe('XP-step snapshot timing', () => {
  const due = (over: Partial<CharacterState>) => {
    gameData.value = data;
    character.value = make(over);
    return xpStepSnapshotDue(character.value);
  };

  it('waits for a Caitiff second pick', () => {
    expect(due({ playbook: 'Caitiff', unlockedDisciplines: ['potence'] })).toBe(false);
    expect(due({ playbook: 'Caitiff', unlockedDisciplines: ['potence', 'auspex'] })).toBe(true);
  });

  it('waits past Baali granted Daimonion for the extra pick', () => {
    expect(due({ playbook: 'Baali', unlockedDisciplines: ['daimonion'] })).toBe(false);
    expect(due({ playbook: 'Baali', unlockedDisciplines: ['daimonion', 'oblivion'] })).toBe(true);
  });

  it('runs at once for a Thin-Blood, and never over an existing snapshot such as a side-grade', () => {
    expect(due({ playbook: 'Thin-Blood', unlockedDisciplines: ['thin-blood-alchemy'] })).toBe(true);
    const side = sw(make({ playbook: 'Brujah', unlockedDisciplines: ['celerity'] }), 'Osirian').next;
    expect(due(side)).toBe(false);
  });
});

describe('Merits and Flaws against the new Playbook', () => {
  it('drops what the new Playbook forbids, settling ledger and pool XP', () => {
    const toreador = make({
      playbook: 'Toreador',
      merits: [{ name: 'Allies', xpCost: '2' }, { name: 'Tortured Artist', xpCost: '3' }],
      flaws: [{ name: 'Inherited Bane', xpGain: '+2', selection: 'Brujah' }, { name: 'Enemy', xpGain: '+2' }],
      xp: 4,
      purchases: [buy({ id: 'ta', type: 'merit', name: 'Tortured Artist', xpCost: 3 })],
    });
    const { next, notice } = sw(toreador, 'Brujah');
    expect(next.merits.map(m => m.name)).toEqual(['Allies']);
    expect(next.flaws.map(f => f.name)).toEqual(['Enemy']);
    expect(next.purchases).toEqual([]);
    /* +3 ledgered Merit back, −2 pooled Flaw gone */
    expect(next.xp).toBe(5);
    expect(notice).toContain("can't keep Tortured Artist and Inherited Bane as a Brujah");
  });

  it('keeps a sub-selection the new Playbook still offers', () => {
    const c = make({ playbook: 'Toreador', flaws: [{ name: 'Inherited Bane', xpGain: '+2', selection: 'Ventrue' }] });
    expect(sw(c, 'Brujah').next.flaws).toEqual(c.flaws);
  });

  it('cascades through item prerequisites and drops a hand-taken Bane the new Playbook grants', () => {
    const baali = make({
      playbook: 'Baali',
      flaws: [{ name: 'Monstrous Reflection', xpGain: '+2' }, { name: 'Hollow Mirror', xpGain: '+1' }],
      folkloricBanes: [...baaliBanes, userBane],
      xp: 8,
    });
    const { next, notice } = sw(baali, 'Brujah');
    expect(next.flaws).toEqual([]);
    expect(next.folkloricBanes).toEqual([userBane]);
    expect(notice).toContain('Monstrous Reflection and Hollow Mirror');
    expect(notice).toContain('Baali Banes');
    /* Pool 2 + 3 Flaws + 1 user Bane + 3 halved granted = 9 → 3 */
    expect(next.xp).toBe(2);

    const garlicHolder = make({ playbook: 'Brujah', folkloricBanes: [{ baneName: 'Holy Water', xpGain: '+2 XP', fromPlaybookBane: false }], xp: 4 });
    const toBaali = sw(garlicHolder, 'Baali');
    expect(toBaali.next.folkloricBanes).toEqual(baaliBanes);
    expect(toBaali.notice).toContain("can't keep Holy Water");
  });

  it("leaves alone an entry that was already illegal before the switch", () => {
    const c = make({ playbook: 'Brujah', merits: [{ name: 'Tortured Artist', xpCost: '3' }] });
    expect(sw(c, 'Ventrue').next.merits).toEqual(c.merits);
  });
});

describe('Bardo and Daimonion', () => {
  const baali = make({
    playbook: 'Baali',
    unlockedDisciplines: ['daimonion', 'oblivion'],
    startingDisciplines: ['daimonion', 'oblivion'],
    knownPowers: ['Sense the Sin'],
    folkloricBanes: [...baaliBanes, userBane],
    flaws: [{ name: 'Monstrous Reflection', xpGain: '+2' }, { name: 'Enemy', xpGain: '+2' }],
    xp: 2,
    purchases: [buy({ id: 'sin', type: 'discipline-power', powerName: 'Sense the Sin', xpCost: 2 })],
  });

  it('Baali → Osirian side-grades but drops Daimonion, its Powers, and Baali-only picks', () => {
    const { next, notice, sidegrade } = sw(baali, 'Osirian');
    expect(sidegrade).toBe(true);
    expect(next.unlockedDisciplines).toEqual(['bardo', 'oblivion']);
    expect(next.startingDisciplines).toEqual(['bardo', 'oblivion']);
    expect(next.knownPowers).toEqual([]);
    expect(next.purchases).toEqual([]);
    expect(next.flaws.map(f => f.name)).toEqual(['Enemy']);
    expect(next.folkloricBanes).toEqual([userBane]);
    expect(next).toMatchObject({ formerPlaybook: 'Baali', osirianSidegrade: true, ageBracket: 'Fledgling', bp: 1, humanity: 8 });
    /* 2 + 2 refunded Power; pool 2+4+1+3 = 10 → 2+2+1 = 5 */
    expect(next.xp).toBe(0);
    expect(notice).toContain('Daimonion and its Powers, and Baali Banes');
    expect(notice).not.toContain('queued');
    expect(notice).toContain('keep your Age Bracket, Blood Potency, Humanity, stats, Disciplines except Daimonion, and other Flaws.');
    expect(notice).toContain('Baali Banes');
    expect(notice).toContain('Monstrous Reflection');
  });

  it('names a queued Daimonion Power the side-grade removes, and refunds it', () => {
    const queuer = { ...baali, purchases: [], knownPowers: [], pendingUpgrades: [{ id: 'q', type: 'discipline-power' as const, powerName: 'Sense the Sin', xpCost: 2 }] };
    const { next, notice } = sw(queuer, 'Osirian');
    expect(next.pendingUpgrades).toEqual([]);
    expect(notice).toContain('queued upgrades (Learn Sense the Sin)');
  });

  it('Osirian → Baali drops Bardo and names it', () => {
    const osirian = make({ playbook: 'Osirian', formerPlaybook: 'Brujah', osirianSidegrade: true, unlockedDisciplines: ['bardo', 'potence'], knownPowers: ['Calm Heart', 'Prowess'], xp: 1 });
    const { next, notice, sidegrade } = sw(osirian, 'Baali');
    expect(sidegrade).toBe(false);
    expect(next.unlockedDisciplines).not.toContain('bardo');
    expect(next.knownPowers).toEqual([]);
    expect(next).toMatchObject({ formerPlaybook: '', osirianSidegrade: false });
    expect(next.folkloricBanes).toEqual(baaliBanes);
    expect(next.xp).toBe(4);
    expect(notice).toContain('Disciplines (Bardo and Potence)');
  });
});

describe('Osirian side-grade', () => {
  it('from a Clan Playbook keeps every pick and the ledger, asking first', () => {
    const brujah = make({
      playbook: 'Brujah', archetypeName: 'Brute', predatorType: 'Siren',
      stats: { Blood: 2, Shadow: 1, Resolve: 1, Demeanor: 0, Wits: -1 },
      unlockedDisciplines: ['celerity', 'potence'], knownPowers: ['Rapidity'],
      merits: [{ name: 'Allies', xpCost: '2' }], xp: 3,
      purchases: [buy({ id: 's', type: 'stat', stat: 'Blood', xpCost: 8 })],
    });
    const { next, notice, patch } = sw(brujah, 'Osirian');
    expect(next).toMatchObject({ playbook: 'Osirian', formerPlaybook: 'Brujah', osirianSidegrade: true, xp: 3, archetypeName: 'Brute', predatorType: 'Siren' });
    expect(next.unlockedDisciplines).toEqual(['bardo', 'celerity', 'potence']);
    expect(next.knownPowers).toEqual(['Rapidity']);
    expect(next.merits).toEqual(brujah.merits);
    expect(next.purchases.map(p => p.id)).toEqual(['s']);
    /* An empty snapshot would let the XP step re-base the kept ledger */
    expect(next.startingDisciplines).toEqual(['bardo', 'celerity', 'potence']);
    expect(patch).not.toHaveProperty('stats');
    expect(notice).toContain('Becoming Osirian is a conscious departure from Brujah');
    expect(notice).not.toContain('side-grade');
    expect(notice).toContain('keep your Age Bracket, Blood Potency, Humanity, XP');
  });

  it('from Daughter of Cacophony keeps Melpominee', () => {
    const doc = make({ playbook: 'Daughter of Cacophony', unlockedDisciplines: ['melpominee', 'presence'], knownPowers: ['Missing Voice'] });
    expect(sw(doc, 'Osirian').next.unlockedDisciplines).toEqual(['bardo', 'melpominee', 'presence']);
  });

  it('from Thin-Blood resets nothing: Semimortal, BP, XP, Humanity, and picks all stay', () => {
    const tb = make({
      playbook: 'Thin-Blood', ageBracket: 'Semimortal', bp: 0, humanity: 9, xp: 4,
      unlockedDisciplines: ['thin-blood-alchemy', 'presence'], knownPowers: ['Far Reach'],
      merits: [{ name: 'Allies', xpCost: '2' }],
      purchases: [buy({ id: 'm', type: 'move', move: 'Brawl', xpCost: 5 })],
    });
    const { patch, next, notice, sidegrade } = sw(tb, 'Osirian');
    expect(sidegrade).toBe(true);
    for (const key of ['ageBracket', 'bp', 'xp', 'humanity', 'knownPowers', 'merits', 'purchases']) {
      expect(patch).not.toHaveProperty(key);
    }
    expect(next.unlockedDisciplines).toEqual(['bardo', 'thin-blood-alchemy', 'presence']);
    expect(next.formerPlaybook).toBe('Thin-Blood');
    expect(notice).toContain('keep your Age Bracket, Blood Potency, Humanity, XP');
  });

  it('from Thin-Blood still drops a Thin-Blood-only Merit and refunds it', () => {
    const tb = make({ playbook: 'Thin-Blood', ageBracket: 'Semimortal', bp: 0, xp: 1, merits: [{ name: 'Vampiric Resilience', xpCost: '2' }] });
    const { next, notice } = sw(tb, 'Osirian');
    expect(next.merits).toEqual([]);
    expect(next.xp).toBe(3);
    expect(next.ageBracket).toBe('Semimortal');
    expect(notice).toContain("can't keep Vampiric Resilience as an Osirian");
    expect(notice).not.toContain('Merits');
  });

  it('drops a Flaw for anyone able to Embrace', () => {
    const c = make({ playbook: 'Brujah', flaws: [{ name: 'Wretched Embrace', xpGain: '+2' }], xp: 4 });
    const { next } = sw(c, 'Osirian');
    expect(next.flaws).toEqual([]);
    expect(next.xp).toBe(2);
  });
});

describe('Semimortal', () => {
  it('Ghoul → Osirian is an ordinary switch that leaves Semimortal and resets', () => {
    const ghoul = make({
      playbook: 'Ghoul', ageBracket: 'Semimortal', bp: 0, humanity: 9, xp: 3,
      unlockedDisciplines: ['potence'], ghoulPatron: { type: 'npc', bloodline: 'Brujah', bp: 2, vampUrl: '' },
      merits: [{ name: 'Allies', xpCost: '2' }, { name: 'Unseemly Aura', xpCost: '1' }],
      purchases: [buy({ id: 'm', type: 'move', move: 'Brawl', xpCost: 5 }), buy({ id: 'a', type: 'merit', name: 'Allies', xpCost: 2 })],
    });
    const { next, notice, sidegrade } = sw(ghoul, 'Osirian');
    expect(sidegrade).toBe(false);
    expect(next).toMatchObject({
      playbook: 'Osirian', formerPlaybook: '', osirianSidegrade: false,
      ageBracket: '', bp: 0, humanity: BLANK_CHARACTER.humanity, xp: 0, purchases: [], advancedMoves: [],
    });
    expect(next.merits.map(m => m.name)).toEqual(['Allies']);
    expect(notice).toContain('Age Bracket');
    expect(notice).toContain('Humanity');
    expect(notice).toContain('XP buys undone: Advanced Brawl');
    expect(notice).toContain('Unseemly Aura');
  });

  it('entering Semimortal re-bases the pool, folds in kept extras, and drops what BP 0 forbids', () => {
    const neonate = make({
      playbook: 'Brujah', ageBracket: 'Neonate', bp: 2, humanity: 6, xp: 1,
      advancedMoves: ['Brawl'],
      merits: [{ name: 'Allies', xpCost: '2' }],
      flaws: [{ name: 'Enemy', xpGain: '+2' }, { name: 'Living in the Past', xpGain: '+1' }],
      purchases: [buy({ id: 'm', type: 'move', move: 'Brawl', xpCost: 5 }), buy({ id: 'e', type: 'flaw', name: 'Enemy', xpCost: -2 })],
    });
    const { next, notice } = sw(neonate, 'Thin-Blood');
    expect(next).toMatchObject({ ageBracket: 'Semimortal', bp: 0, humanity: 9, advancedMoves: [], purchases: [] });
    expect(next.merits).toEqual(neonate.merits);
    expect(next.flaws.map(f => f.name)).toEqual(['Enemy']);
    /* Pool 2 + 2 Enemy − 2 Allies */
    expect(next.xp).toBe(2);
    expect(notice).toContain('Age Bracket, Blood Potency, and Humanity reset to Semimortal');
    expect(notice).toContain('Living in the Past');
  });

  it('a Ghoul → Thin-Blood switch stays Semimortal', () => {
    const ghoul = make({ playbook: 'Ghoul', ageBracket: 'Semimortal', bp: 0, humanity: 9, xp: 2 });
    expect(sw(ghoul, 'Thin-Blood').next).toMatchObject({ ageBracket: 'Semimortal', bp: 0, humanity: 9 });
  });
});

describe('brand-new Osirian', () => {
  it('offers Bardo plus exactly 1 pick from the former Playbook', () => {
    const cfg = getDisciplineConfig(pb('Osirian'), allSlugs, null, pb('Brujah'));
    expect(cfg.options).toEqual([
      { slug: 'bardo', exclusive: true, granted: true },
      ...['celerity', 'potence', 'presence'].map(slug => ({ slug, exclusive: false, granted: false })),
    ]);
    expect(cfg.maxPicks - cfg.options.filter(o => o.granted).length).toBe(1);
    expect(cfg.minRequired).toBe(2);
  });

  it('never offers Daimonion, and keeps a former exclusive otherwise', () => {
    const slugs = (former: string) => getDisciplineConfig(pb('Osirian'), allSlugs, null, pb(former)).options.map(o => o.slug);
    expect(slugs('Baali')).toEqual(['bardo', 'blood-sorcery', 'oblivion', 'presence']);
    expect(slugs('Thin-Blood')).toEqual(['bardo', 'thin-blood-alchemy']);
    expect(slugs('Daughter of Cacophony')).toEqual(['bardo', 'melpominee', 'fortitude', 'presence']);
    expect(slugs('Caitiff')).toEqual(['bardo', 'celerity', 'potence', 'presence', 'auspex', 'fortitude', 'blood-sorcery', 'oblivion', 'protean']);
  });

  it('gives a Caitiff every Discipline except the exclusives', () => {
    const cfg = getDisciplineConfig(pb('Caitiff'), allSlugs);
    expect(cfg.options.map(o => o.slug)).toEqual(['celerity', 'potence', 'presence', 'auspex', 'fortitude', 'blood-sorcery', 'oblivion', 'protean']);
  });

  it("offers a former Playbook's own exclusive, as a Gargoyle keeps Visceratika", () => {
    const cfg = getDisciplineConfig(pb('Osirian'), allSlugs, null, pb('Gargoyle'));
    expect(cfg.options.filter(o => !o.granted).map(o => o.slug)).toEqual(['visceratika', 'potence', 'protean']);
  });

  it('a side-grade gets plain Bardo with its old Disciplines kept outside the options', () => {
    const cfg = getDisciplineConfig(pb('Osirian'), allSlugs);
    expect(cfg.options.map(o => o.slug)).toEqual(['bardo']);
    expect(cfg.maxPicks).toBe(1);
  });

  it('tells a brand-new Osirian from a side-grade', () => {
    expect(brandNewOsirianFormer(make({ playbook: 'Brujah' }), data)).toBeUndefined();
    expect(brandNewOsirianFormer(make({ playbook: 'Osirian', osirianSidegrade: true, formerPlaybook: 'Brujah' }), data)).toBeUndefined();
    expect(brandNewOsirianFormer(make({ playbook: 'Osirian' }), data)).toBeNull();
    expect(brandNewOsirianFormer(make({ playbook: 'Osirian', formerPlaybook: 'Ghoul' }), data)).toBeNull();
    expect(brandNewOsirianFormer(make({ playbook: 'Osirian', formerPlaybook: 'Brujah' }), data)?.name).toBe('Brujah');
  });

  it("doesn't grant a Predator Type Discipline the former pool offers", () => {
    const siren = data.predatorTypes[0] as PredatorType;
    expect(computeGrantedDisciplineSlugs(pb('Osirian'), siren, data, ['celerity', 'potence', 'presence']).has('presence')).toBe(false);
    expect(computeGrantedDisciplineSlugs(pb('Osirian'), siren, data).has('presence')).toBe(true);
  });

  it('completes the Discipline step only with a pick from the pool', () => {
    gameData.value = data;
    character.value = make({ playbook: 'Osirian', unlockedDisciplines: ['bardo'] });
    expect(stepComplete.value.disciplines).toBe(false);
    character.value = make({ playbook: 'Osirian', formerPlaybook: 'Brujah', unlockedDisciplines: ['bardo'] });
    expect(stepComplete.value.disciplines).toBe(false);
    character.value = make({ playbook: 'Osirian', formerPlaybook: 'Brujah', unlockedDisciplines: ['bardo', 'potence'] });
    expect(stepComplete.value.disciplines).toBe(true);
    character.value = make({ playbook: 'Osirian', osirianSidegrade: true, formerPlaybook: 'Brujah', unlockedDisciplines: ['bardo'] });
    expect(stepComplete.value.disciplines).toBe(true);
  });

  it('re-picking the former Playbook drops the old pick and refunds its bought Powers', () => {
    const c = make({
      playbook: 'Osirian', formerPlaybook: 'Brujah', unlockedDisciplines: ['bardo', 'potence'],
      knownPowers: ['Calm Heart', 'Prowess'], xp: 1,
      purchases: [buy({ id: 'p', type: 'discipline-power', powerName: 'Prowess', xpCost: 2 })],
    });
    const next = { ...c, ...formerPlaybookPatch(c, 'Toreador', data) };
    expect(next).toMatchObject({ formerPlaybook: 'Toreador', unlockedDisciplines: ['bardo'], knownPowers: ['Calm Heart'], purchases: [], xp: 3 });
  });

  it('the side-grade sets the former Playbook, and leaving Osirian clears it', () => {
    expect(sw(make({ playbook: 'Toreador' }), 'Osirian').next.formerPlaybook).toBe('Toreador');
    const os = make({ playbook: 'Osirian', formerPlaybook: 'Toreador', osirianSidegrade: true });
    expect(sw(os, 'Brujah').next).toMatchObject({ formerPlaybook: '', osirianSidegrade: false });
  });
});
