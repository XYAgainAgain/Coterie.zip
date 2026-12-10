import { describe, it, expect, vi, beforeEach } from 'vitest';
import { character, addModifier, BLOOD_SURGE_SOURCE } from '../state/character';
import { banePenalty } from '../state/derived';

const dice = { next: [3, 4] };
vi.mock('../dice/DiceFairness', () => ({
  rollD6: () => 1,
  rollMultipleD6: () => [...dice.next],
  rollWithAdvantage: () => ({ kept: [...dice.next], dropped: [1] }),
  rollWithDisadvantage: () => ({ kept: [...dice.next], dropped: [6] }),
}));
vi.mock('../dice/rollLog', () => ({ recordRoll: () => {} }));
vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));

describe('Inner Song Bane (Daughter of Cacophony)', () => {
  beforeEach(() => {
    character.value = { ...character.value, playbook: 'Daughter of Cacophony', bp: 3, hunger: 0, modifiers: [] };
  });

  it('penalizes by BP with a floor of 1, only for that Playbook', () => {
    expect(banePenalty.value).toBe(-3);
    character.value = { ...character.value, bp: 0 };
    expect(banePenalty.value).toBe(-1);
    character.value = { ...character.value, playbook: 'Toreador' };
    expect(banePenalty.value).toBe(0);
  });

  it('applies to Wits only, lifts on two sixes, and skips bare rolls', async () => {
    const { rollMove } = await import('../dice/rollMove');
    expect(rollMove('Wits').baneMod).toBe(-3);
    expect(rollMove('Blood').baneMod).toBe(0);
    expect(rollMove('Wits', { bare: true }).baneMod).toBe(0);
    dice.next = [6, 6];
    const r = rollMove('Wits');
    expect(r.baneMod).toBe(0);
    expect(r.result.total).toBe(12 + character.value.stats.Wits);
  });
});

describe('forced rolls', () => {
  it('leave an armed Blood Surge and the bank untouched; a plain roll spends it', async () => {
    const { rollMove } = await import('../dice/rollMove');
    character.value = { ...character.value, playbook: 'Toreador', modifiers: [], bloodSurgeAdvantages: 2 };
    addModifier({ type: 'advantage', target: null, source: BLOOD_SURGE_SOURCE });
    expect(rollMove('Blood', { forced: 'advantage' }).advantage).toBe('advantage');
    expect(character.value.modifiers).toHaveLength(1);
    expect(character.value.bloodSurgeAdvantages).toBe(2);
    rollMove('Blood');
    expect(character.value.modifiers).toEqual([]);
  });
});
