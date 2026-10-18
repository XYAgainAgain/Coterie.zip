import { describe, it, expect, afterEach } from 'vitest';
import { BLANK_CHARACTER, character, type CharacterState } from '../state/character';
import { levelLockReason, getPowerStatus } from '../state/derived';
import { refundBlocker } from '../state/purchases';
import type { GameData } from '../data/loader';

const power = (name: string, level: number) => ({ name, level, tags: [], body: '' });

const setChar = (over: Partial<CharacterState>) => {
  character.value = { ...structuredClone(BLANK_CHARACTER), ...over };
};

afterEach(() => { character.value = structuredClone(BLANK_CHARACTER); });

describe('levelLockReason', () => {
  it('gates Daimonion on low Humanity: L1 at 6 or lower down to L5 at 2 or lower', () => {
    expect(levelLockReason('daimonion', 1, 6, 0)).toBeNull();
    expect(levelLockReason('daimonion', 1, 7, 5)).toMatch(/Humanity 6 or lower/);
    expect(levelLockReason('daimonion', 5, 2, 0)).toBeNull();
    expect(levelLockReason('daimonion', 5, 3, 5)).toMatch(/Humanity 2 or lower/);
  });

  it('gates Bardo on high Humanity: L1 at 5 or higher up to L5 at 9 or higher', () => {
    expect(levelLockReason('bardo', 1, 5, 0)).toBeNull();
    expect(levelLockReason('bardo', 1, 4, 5)).toMatch(/Humanity 5 or higher/);
    expect(levelLockReason('bardo', 5, 9, 0)).toBeNull();
    expect(levelLockReason('bardo', 5, 8, 5)).toMatch(/Humanity 9 or higher/);
  });

  it('keeps the BP gate for every other Discipline', () => {
    expect(levelLockReason('dominate', 3, 1, 3)).toBeNull();
    expect(levelLockReason('dominate', 3, 1, 2)).toMatch(/Requires BP 3/);
  });
});

describe('getPowerStatus', () => {
  it('ignores BP for Humanity-gated Powers', () => {
    setChar({ bp: 1, humanity: 3 });
    expect(getPowerStatus(power('Balefire Ignition', 3), 'daimonion').status).toBe('available');
    setChar({ bp: 5, humanity: 6 });
    expect(getPowerStatus(power('Balefire Ignition', 3), 'daimonion').status).toBe('locked');
  });

  it('keeps a known Power learned but out of reach past its threshold', () => {
    setChar({ bp: 2, humanity: 4, knownPowers: ['Exuberance'] });
    const entry = getPowerStatus(power('Exuberance', 3), 'bardo');
    expect(entry.status).toBe('known');
    expect(entry.lockReason).toMatch(/Humanity 7 or higher/);
    setChar({ bp: 2, humanity: 8, knownPowers: ['Exuberance'] });
    expect(getPowerStatus(power('Exuberance', 3), 'bardo').lockReason).toBeNull();
  });

  it('keeps a known Power learned but out of reach once BP drops below it', () => {
    setChar({ bp: 1, knownPowers: ['Mesmerize'] });
    const entry = getPowerStatus(power('Mesmerize', 2), 'dominate');
    expect(entry.status).toBe('known');
    expect(entry.lockReason).toMatch(/Requires BP 2/);
    setChar({ bp: 2, knownPowers: ['Mesmerize'] });
    expect(getPowerStatus(power('Mesmerize', 2), 'dominate').lockReason).toBeNull();
  });
});

describe('BP refunds', () => {
  it('ignore Humanity-gated Powers, which never depended on BP', () => {
    const data = {
      disciplines: [{ name: 'Daimonion', slug: 'daimonion', powers: [power('Hell Warden', 4)], projectPowers: [] }],
      predatorTypes: [],
      playbooks: [],
    } as unknown as GameData;
    setChar({ bp: 2, humanity: 3, knownPowers: ['Hell Warden'] });
    expect(refundBlocker(character.value, { id: 'x', type: 'bp', xpCost: 10 }, data)).toBeNull();
  });
});
