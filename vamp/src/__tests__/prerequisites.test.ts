import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { parsePrerequisites, prereqKey } from '../data/transforms';
import { BLANK_CHARACTER, character, type CharacterState } from '../state/character';
import { gameData, getPowerStatus } from '../state/derived';
import type { GameData } from '../data/loader';

const req = (inner: string) => `*(Requires: ${inner})*\n\n**When you...**`;
const power = (name: string) => ({ type: 'power', name });
const access = (name: string) => ({ type: 'discipline', name });

describe('parsePrerequisites', () => {
  it('reads a single Power, bold or plain', () => {
    expect(parsePrerequisites(req('**Blink**'))).toEqual([{ type: 'anyOf', options: [power('Blink')] }]);
    expect(parsePrerequisites(req('Mesmerize'))).toEqual([{ type: 'anyOf', options: [power('Mesmerize')] }]);
  });

  it('reads a single Discipline access', () => {
    expect(parsePrerequisites(req('Auspex access'))).toEqual([{ type: 'anyOf', options: [access('Auspex')] }]);
    expect(parsePrerequisites(req('Blood Sorcery access'))).toEqual([{ type: 'anyOf', options: [access('Blood Sorcery')] }]);
  });

  it("Lethe's Call: either Power", () => {
    const expected = [{ type: 'anyOf', options: [power('Cloud Memory'), power('The Forgetful Mind')] }];
    expect(parsePrerequisites(req('**Cloud Memory** or **The Forgetful Mind**'))).toEqual(expected);
    expect(parsePrerequisites(req('Cloud Memory or The Forgetful Mind'))).toEqual(expected);
  });

  it('Mask of Isolation: access and a Power', () => {
    const expected = [
      { type: 'anyOf', options: [access('Dominate')] },
      { type: 'anyOf', options: [power('Mask of a Thousand Faces')] },
    ];
    expect(parsePrerequisites(req('Dominate access, **Mask of a Thousand Faces**'))).toEqual(expected);
    expect(parsePrerequisites(req('Dominate access, Mask of a Thousand Faces'))).toEqual(expected);
  });

  it('Crown of the Lost Clan: access plus a nightly condition that never gates', () => {
    expect(parsePrerequisites(req('Oblivion access and your **Dark Sacrament** dedicated to the Outer Dark that night'))).toEqual([
      { type: 'anyOf', options: [access('Oblivion')] },
      { type: 'condition', text: 'your Dark Sacrament dedicated to the Outer Dark that night' },
    ]);
  });

  it('Unburdening the Bestial Soul: a Power and access', () => {
    expect(parsePrerequisites(req('**Panacea**, Dominate access'))).toEqual([
      { type: 'anyOf', options: [power('Panacea')] },
      { type: 'anyOf', options: [access('Dominate')] },
    ]);
  });

  it('Fleshcrafting: a Power plus access', () => {
    expect(parsePrerequisites(req('**Vicissitude** + Dominate access'))).toEqual([
      { type: 'anyOf', options: [power('Vicissitude')] },
      { type: 'anyOf', options: [access('Dominate')] },
    ]);
  });

  it('treats lowercase prose as a condition', () => {
    expect(parsePrerequisites(req('your entire Coterie to be present'))).toEqual([
      { type: 'condition', text: 'your entire Coterie to be present' },
    ]);
  });

  it('never splits a bold name that contains a separator word', () => {
    expect(parsePrerequisites(req('**Hale and Sound** or **Blink**'))).toEqual([
      { type: 'anyOf', options: [power('Hale and Sound'), power('Blink')] },
    ]);
  });

  it('returns nothing without a Requires line', () => {
    expect(parsePrerequisites('**When you...** roll +Wits.')).toEqual([]);
  });

  it('matches names case-insensitively, ignoring a leading The/A/An', () => {
    expect(prereqKey('The Forgetful Mind')).toBe(prereqKey('forgetful mind'));
    expect(prereqKey('A Peaceful Meander')).toBe('peaceful meander');
    expect(prereqKey('Theft of Vitae')).toBe('theft of vitae');
  });
});

const pw = (name: string, level: number, body = '') => ({ name, level, tags: [], body });

const data = {
  disciplines: [
    {
      name: 'Dominate', slug: 'dominate', powers: [
        pw('Cloud Memory', 1),
        pw('The Forgetful Mind', 1),
        pw("Lethe's Call", 1, req('**Cloud Memory** or **The Forgetful Mind**')),
      ], projectPowers: [],
    },
    {
      name: 'Protean', slug: 'protean', powers: [
        pw('Vicissitude', 1),
        pw('Fleshcrafting', 1, req('**Vicissitude** + Dominate access')),
      ], projectPowers: [],
    },
    { name: 'Oblivion', slug: 'oblivion', powers: [], projectPowers: [] },
    {
      name: 'Daimonion', slug: 'daimonion', powers: [
        pw('Crown of the Lost Clan', 1, req('Oblivion access and your **Dark Sacrament** dedicated to the Outer Dark that night')),
      ], projectPowers: [],
    },
    {
      name: 'Bardo', slug: 'bardo', powers: [pw('Rebirth', 1, req('your entire Coterie to be present'))], projectPowers: [],
    },
  ],
  predatorTypes: [{ name: 'Siren', discipline: 'Oblivion' }],
  playbooks: [],
} as unknown as GameData;

const find = (name: string) => data.disciplines.flatMap(d => d.powers).find(p => p.name === name)!;
const status = (name: string, slug: string) => getPowerStatus(find(name), slug);

const setChar = (over: Partial<CharacterState> = {}) => {
  character.value = { ...structuredClone(BLANK_CHARACTER), playbook: 'Brujah', bp: 5, ...over };
};

describe('getPowerStatus prerequisites', () => {
  beforeEach(() => { gameData.value = data; setChar(); });
  afterEach(() => { gameData.value = null; character.value = structuredClone(BLANK_CHARACTER); });

  it("unlocks Lethe's Call with either Power, matched loosely", () => {
    expect(status("Lethe's Call", 'dominate')).toMatchObject({
      status: 'locked', lockReason: 'Requires known Power: Cloud Memory or The Forgetful Mind',
    });
    setChar({ knownPowers: ['Cloud Memory'] });
    expect(status("Lethe's Call", 'dominate').status).toBe('available');
    setChar({ knownPowers: ['forgetful mind'] });
    expect(status("Lethe's Call", 'dominate').status).toBe('available');
  });

  it('locks Fleshcrafting until both the Power and the access are held', () => {
    setChar({ knownPowers: ['Vicissitude'] });
    expect(status('Fleshcrafting', 'protean')).toMatchObject({ status: 'locked', lockReason: 'Requires Dominate access' });
    setChar({ unlockedDisciplines: ['dominate'] });
    expect(status('Fleshcrafting', 'protean')).toMatchObject({ status: 'locked', lockReason: 'Requires known Power: Vicissitude' });
    setChar({ knownPowers: ['Vicissitude'], unlockedDisciplines: ['dominate'] });
    expect(status('Fleshcrafting', 'protean').status).toBe('available');
  });

  it('unlocks Crown of the Lost Clan on Oblivion access alone, a Predator Type grant included', () => {
    setChar({ humanity: 1 });
    expect(status('Crown of the Lost Clan', 'daimonion')).toMatchObject({ status: 'locked', lockReason: 'Requires Oblivion access' });
    setChar({ humanity: 1, predatorType: 'Siren' });
    expect(status('Crown of the Lost Clan', 'daimonion').status).toBe('available');
  });

  it('never locks on a condition alone', () => {
    setChar({ humanity: 10 });
    expect(status('Rebirth', 'bardo').status).toBe('available');
  });
});
