import { describe, it, expect, afterEach } from 'vitest';
import { BLANK_CHARACTER, character } from '../state/character';
import { activeCharacterId } from '../state/persistence';
import { viewingOtherSheet } from '../state/ui';
import { cycleTheme } from '../state/themeCycle';
import { customThemeActive } from '../themes/customThemeLifecycle';
import type { CustomTheme } from '../themes/customTheme';

/* jsdom has no matchMedia; the theme sweep checks reduced motion through it */
Object.defineProperty(window, 'matchMedia', {
  configurable: true,
  value: (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} }),
});

const ct = (over: Partial<CustomTheme> = {}): CustomTheme => ({ base: 'night', accent: '#cc3333', eyeAnim: 'heartbeat', ...over });

afterEach(() => {
  character.value = structuredClone(BLANK_CHARACTER);
  activeCharacterId.value = null;
  viewingOtherSheet.value = false;
});

describe('custom theme position', () => {
  it('starts on custom for older themes saved without the flag', () => {
    character.value = { ...structuredClone(BLANK_CHARACTER), customTheme: ct() };
    activeCharacterId.value = 'c1';
    expect(customThemeActive.value).toBe(true);
  });

  it('saves leaving custom on the character, so reopening the sheet stays off it', () => {
    character.value = { ...structuredClone(BLANK_CHARACTER), customTheme: ct() };
    activeCharacterId.value = 'c1';
    cycleTheme();
    expect(character.value.customTheme?.active).toBe(false);
    activeCharacterId.value = null;
    character.value = structuredClone(character.value);
    activeCharacterId.value = 'c1';
    expect(customThemeActive.value).toBe(false);
  });

  it('is never on while viewing another sheet', () => {
    character.value = { ...structuredClone(BLANK_CHARACTER), customTheme: ct({ active: true }) };
    activeCharacterId.value = 'c1';
    viewingOtherSheet.value = true;
    expect(customThemeActive.value).toBe(false);
  });
});
