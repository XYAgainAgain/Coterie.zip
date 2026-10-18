import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ activeCharacterId: null as unknown as { value: string | null } }));
vi.mock('../state/persistence', async () => {
  const { signal: s } = await import('@preact/signals');
  mocks.activeCharacterId = s<string | null>(null);
  return { activeCharacterId: mocks.activeCharacterId };
});

import { BLANK_CHARACTER, character } from '../state/character';
import { creationStep } from '../state/creation';
import {
  ALL_GUIDE_STEPS, guideActive, guideStepIndex, currentGuideStep,
  startGuide, jumpToCreationStep, skipGuide,
} from '../state/guide';

const idxOf = (cs: string) => ALL_GUIDE_STEPS.findIndex(s => s.creationStep === cs);

beforeEach(() => {
  if (guideActive.value) skipGuide();
  character.value = { ...BLANK_CHARACTER, creationStep: 'name' } as typeof character.value;
  mocks.activeCharacterId.value = 'char-a';
});

describe('jumpToCreationStep', () => {
  it('moves the guide index with the sheet step', () => {
    startGuide();
    jumpToCreationStep('disciplines');
    expect(creationStep.value).toBe('disciplines');
    expect(guideStepIndex.value).toBe(idxOf('disciplines'));
    expect(currentGuideStep.value.creationStep).toBe('disciplines');
  });

  it('skips steps the Playbook makes irrelevant', () => {
    character.value = { ...character.value, playbook: 'Ghoul' };
    startGuide();
    jumpToCreationStep('age');
    expect(creationStep.value).toBe('disciplines');
    expect(guideStepIndex.value).toBe(idxOf('disciplines'));
  });

  it('only moves the sheet step when the guide is off', () => {
    jumpToCreationStep('convictions');
    expect(creationStep.value).toBe('convictions');
    expect(guideActive.value).toBe(false);
  });
});

describe('startGuide', () => {
  it('keeps the position when re-run for the same character', () => {
    startGuide();
    jumpToCreationStep('convictions');
    character.value = { ...character.value, creationStep: 'name' };
    startGuide();
    expect(guideStepIndex.value).toBe(idxOf('convictions'));
  });

  it('restarts from the saved step for a different character', () => {
    startGuide();
    jumpToCreationStep('convictions');
    mocks.activeCharacterId.value = 'char-b';
    character.value = { ...BLANK_CHARACTER, creationStep: 'age' } as typeof character.value;
    startGuide();
    expect(guideStepIndex.value).toBe(idxOf('age'));
  });
});
