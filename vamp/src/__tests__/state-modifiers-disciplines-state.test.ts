import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  BLANK_CHARACTER, BLOOD_SURGE_SOURCE, character, addModifier, adjustModifierValue, quickToggleAdvantage,
  quickToggleDisadvantage, quickAdjustForward, clearCheckDiceMode, cycleDebtState, reorderNotes, setItemQty,
  newNight, type CharacterState,
} from '../state/character';
import {
  gameData, universalForwardTotal, conditionalTotals, predatorTypeChangePatch,
} from '../state/derived';
import { disciplineRemoveBlocker, removeDiscipline, refundBlocker } from '../state/purchases';
import { parsePrerequisites, resolveSnippetTokens, type SnippetContext } from '../data/transforms';
import type { GameData } from '../data/loader';

const power = (name: string, level: number, body = '') => ({ name, level, tags: [], body });
const ritual = (name: string) => ({ name, level: 1, tags: [], requirements: null, body: '', type: 'ritual' });

const data = {
  disciplines: [
    { name: 'Dominate', slug: 'dominate', powers: [power('Cloud Memory', 1), power('Compel', 1)], projectPowers: [] },
    {
      name: 'Blood Sorcery', slug: 'blood-sorcery', powers: [power('Corrosive Vitae', 1), power('Natural Ritualist', 1)],
      projectPowers: [ritual('Rite A'), ritual('Rite B'), ritual('Rite C')],
    },
    { name: 'Auspex', slug: 'auspex', powers: [power('Heightened Senses', 1)], projectPowers: [] },
  ],
  predatorTypes: [
    { name: 'Siren', discipline: 'Auspex' },
    { name: 'Alleycat', discipline: 'Dominate' },
  ],
  playbooks: [{ name: 'Brujah', disciplines: 'Choose 2: [Dominate](d.md) | [Blood Sorcery](b.md)', category: 'clan' }],
} as unknown as GameData;

const setChar = (over: Partial<CharacterState> = {}) => {
  character.value = { ...structuredClone(BLANK_CHARACTER), playbook: 'Brujah', bp: 1, xp: 5, ...over };
};

beforeEach(() => {
  gameData.value = data;
  setChar();
});

afterEach(() => {
  gameData.value = null;
  character.value = structuredClone(BLANK_CHARACTER);
});

describe('modifiers', () => {
  it('drops a Forward that steps to 0 in the popover', () => {
    addModifier({ type: 'forward', value: 1, target: null, source: 'cover' });
    adjustModifierValue(character.value.modifiers[0].id, -1);
    expect(character.value.modifiers).toEqual([]);
  });

  it('keeps stat-gated modifiers out of the universal total and lists them per stat', () => {
    addModifier({ type: 'forward', value: 2, target: null, source: 'cover', stats: ['Blood'] });
    expect(universalForwardTotal.value).toBe(0);
    expect(conditionalTotals.value).toEqual([{ target: 'Blood', total: 2 }]);
    quickAdjustForward(1);
    expect(character.value.modifiers.find(m => m.stats)?.value).toBe(2);
    expect(universalForwardTotal.value).toBe(1);
  });

  it('lets the arrows clear an Advantage from any source', () => {
    addModifier({ type: 'advantage', target: null, source: 'cover' });
    quickToggleAdvantage();
    expect(character.value.modifiers).toEqual([]);
  });

  it('cancels an armed surge back to the bank before setting Disadvantage', () => {
    setChar({ bloodSurgeAdvantages: 1 });
    addModifier({ type: 'advantage', target: null, source: BLOOD_SURGE_SOURCE });
    quickToggleDisadvantage();
    expect(character.value.modifiers).toEqual([]);
    expect(character.value.bloodSurgeAdvantages).toBe(2);
    quickToggleDisadvantage();
    expect(character.value.modifiers.map(m => m.type)).toEqual(['disadvantage']);
  });

  it('spends manual dice mode on a check but leaves an armed surge', () => {
    addModifier({ type: 'advantage', target: null, source: BLOOD_SURGE_SOURCE });
    addModifier({ type: 'advantage', target: null, source: 'cover' });
    addModifier({ type: 'disadvantage', target: null, source: 'wound' });
    clearCheckDiceMode();
    expect(character.value.modifiers.map(m => m.source)).toEqual([BLOOD_SURGE_SOURCE]);
  });
});

describe('sheet state guards', () => {
  it('treats an unknown debt state as empty in both directions', () => {
    setChar({ debts: [{ id: 'd', who: 'x', text: '', direction: 'owe', state: 'bogus' as never }] });
    cycleDebtState('d', false);
    expect(character.value.debts[0].state).toBe('slashed');
    setChar({ debts: [{ id: 'd', who: 'x', text: '', direction: 'owe', state: 'bogus' as never }] });
    cycleDebtState('d', true);
    expect(character.value.debts[0].state).toBe('filled');
  });

  it('ignores a stale note drag index', () => {
    const before = character.value.notes;
    reorderNotes(5, 0);
    expect(character.value.notes).toEqual(before);
  });

  it('ignores a non-numeric quantity', () => {
    setChar({ items: [{ id: 'i', name: 'Knife', type: 'gear', tags: [], description: '', qty: 2, equipped: false, isContainer: false, containerId: null } as never] });
    setItemQty('i', NaN);
    expect(character.value.items[0].qty).toBe(2);
  });

  it('refunds a queued BP upgrade that lands on BP 5', () => {
    setChar({ bp: 5, xp: 0, pendingUpgrades: [{ id: 'u', type: 'bp', xpCost: 10 }] });
    newNight();
    expect(character.value.bp).toBe(5);
    expect(character.value.xp).toBe(10);
  });
});

describe('Predator Type change', () => {
  it('refunds queued and bought Powers of a Discipline the old type granted', () => {
    setChar({
      predatorType: 'Siren', xp: 2, unlockedDisciplines: ['auspex'],
      knownPowers: ['Heightened Senses'],
      purchases: [{ id: 'p', type: 'discipline-power', powerName: 'Heightened Senses', xpCost: 2 }],
      pendingUpgrades: [{ id: 'u', type: 'discipline-power', powerName: 'Cloud Memory', xpCost: 2 }],
    });
    const patch = predatorTypeChangePatch('Alleycat');
    expect(patch.knownPowers).toEqual([]);
    expect(patch.purchases).toEqual([]);
    expect(patch.pendingUpgrades).toHaveLength(1);
    expect(patch.xp).toBe(4);
  });
});

describe('Discipline removal', () => {
  it('blocks while a Ritual or queued Power remains', () => {
    setChar({ unlockedDisciplines: ['blood-sorcery'], knownProjectPowers: ['Rite A'] });
    expect(disciplineRemoveBlocker(character.value, 'blood-sorcery', data)).not.toBeNull();
    setChar({ unlockedDisciplines: ['blood-sorcery'], pendingUpgrades: [{ id: 'u', type: 'discipline-power', powerName: 'Corrosive Vitae', xpCost: 2 }] });
    expect(removeDiscipline('blood-sorcery')).not.toBeNull();
    expect(character.value.unlockedDisciplines).toEqual(['blood-sorcery']);
  });

  it('refunds an access bought tonight and drops its log entry', () => {
    setChar({
      xp: 0, unlockedDisciplines: ['auspex'],
      purchases: [{ id: 'p', type: 'discipline-access', slug: 'auspex', xpCost: 5 }],
    });
    expect(removeDiscipline('auspex')).toBeNull();
    expect(character.value.unlockedDisciplines).toEqual([]);
    expect(character.value.purchases).toEqual([]);
    expect(character.value.xp).toBe(5);
  });

  it('refuses a creation BP refund that would leave Rituals over budget', () => {
    setChar({
      bp: 2, unlockedDisciplines: ['blood-sorcery'], knownProjectPowers: ['Rite A', 'Rite B'],
      purchases: [{ id: 'b', type: 'bp', xpCost: 10 }],
    });
    expect(refundBlocker(character.value, character.value.purchases[0], data, true)).toMatch(/Blood Sorcery/);
  });
});

describe('parsePrerequisites', () => {
  const req = (inner: string) => `*(Requires: ${inner})*`;

  it('keeps an access gate that follows a condition', () => {
    expect(parsePrerequisites(req('your entire Coterie to be present and Oblivion access'))).toEqual([
      { type: 'condition', text: 'your entire Coterie to be present' },
      { type: 'anyOf', options: [{ type: 'discipline', name: 'Oblivion' }] },
    ]);
  });

  it('keeps prose with its own "and" as one condition', () => {
    expect(parsePrerequisites(req('a willing vessel and a quiet room'))).toEqual([
      { type: 'condition', text: 'a willing vessel and a quiet room' },
    ]);
  });
});

describe('resolveSnippetTokens', () => {
  const ctx = { blood: -3, shadow: 2 } as SnippetContext;

  it('lets a written sign carry the value sign', () => {
    expect(resolveSnippetTokens('+{{blood}}', ctx)).toBe('**-3**');
    expect(resolveSnippetTokens('+{{shadow}}', ctx)).toBe('**+2**');
    expect(resolveSnippetTokens('−{{shadow}}', ctx)).toBe('**−2**');
    expect(resolveSnippetTokens('-{{blood}}', ctx)).toBe('**+3**');
  });
});
