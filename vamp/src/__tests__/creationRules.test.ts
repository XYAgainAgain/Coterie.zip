import { describe, it, expect, afterEach } from 'vitest';
import { BLANK_CHARACTER, character } from '../state/character';
import { computeGrantedDisciplineSlugs, predatorTypeChangePatch, gameData } from '../state/derived';
import { completeConvictionPairs } from '../state/creation';
import type { GameData } from '../data/loader';
import type { Playbook, PredatorType } from '../data/types';

const disc = (name: string, powers: string[] = []) => ({
  name,
  slug: name.toLowerCase().replace(/\s+/g, '-'),
  powers: powers.map(p => ({ name: p })),
  projectPowers: [],
});

const data = {
  disciplines: [
    disc('Animalism', ['Sense the Beast']),
    disc('Auspex', ['Heightened Senses']),
    disc('Dominate', ['Cloud Memory']),
    disc('Obfuscate', ['Cloak of Shadows']),
  ],
  predatorTypes: [
    { name: 'Alleycat', discipline: 'Auspex' },
    { name: 'Siren', discipline: 'Dominate' },
  ],
  playbooks: [
    { name: 'Caitiff', disciplines: 'Choose any 2 Disciplines', category: 'clanless' },
    { name: 'Nosferatu', disciplines: 'Choose 2: [Animalism](a.md), [Obfuscate](o.md)', category: 'clan' },
  ],
} as unknown as GameData;

const pb = (name: string) => data.playbooks.find(p => p.name === name) as Playbook;
const pt = (name: string) => data.predatorTypes.find(p => p.name === name) as PredatorType;

afterEach(() => {
  gameData.value = null;
  character.value = { ...BLANK_CHARACTER };
});

describe('computeGrantedDisciplineSlugs', () => {
  it('treats the PT Discipline as a regular option for "Choose any" Playbooks', () => {
    expect(computeGrantedDisciplineSlugs(pb('Caitiff'), pt('Alleycat'), data).has('auspex')).toBe(false);
  });

  it('grants a PT Discipline outside a linked Playbook list', () => {
    expect(computeGrantedDisciplineSlugs(pb('Nosferatu'), pt('Alleycat'), data).has('auspex')).toBe(true);
  });
});

describe('predatorTypeChangePatch', () => {
  it('drops the old PT-granted Discipline and its Powers', () => {
    gameData.value = data;
    character.value = {
      ...BLANK_CHARACTER,
      playbook: 'Nosferatu',
      predatorType: 'Alleycat',
      unlockedDisciplines: ['animalism', 'obfuscate', 'auspex'],
      knownPowers: ['Sense the Beast', 'Heightened Senses'],
    };
    const patch = predatorTypeChangePatch('Siren');
    expect(patch.predatorType).toBe('Siren');
    expect(patch.unlockedDisciplines).toEqual(['animalism', 'obfuscate']);
    expect(patch.knownPowers).toEqual(['Sense the Beast']);
  });

  it('keeps a PT Discipline the Caitiff picked themselves', () => {
    gameData.value = data;
    character.value = {
      ...BLANK_CHARACTER,
      playbook: 'Caitiff',
      predatorType: 'Alleycat',
      unlockedDisciplines: ['auspex', 'dominate'],
    };
    expect(predatorTypeChangePatch('')).toEqual({ predatorType: '' });
  });
});

describe('completeConvictionPairs', () => {
  const ts = (name: string) => ({ name, pronouns: ['', ''] as [string, string], ageBracket: '', description: '' });

  it('counts only Convictions with a Touchstone at the same index', () => {
    expect(completeConvictionPairs({
      convictions: ['Never kill', 'Always pay debts', ''],
      touchstones: [ts('Ana'), ts(''), ts('Bo')],
    })).toBe(1);
  });

  it('counts two complete pairs', () => {
    expect(completeConvictionPairs({
      convictions: ['Never kill', 'Always pay debts'],
      touchstones: [ts('Ana'), ts('Bo')],
    })).toBe(2);
  });
});
