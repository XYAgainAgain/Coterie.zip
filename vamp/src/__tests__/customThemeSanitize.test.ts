import { describe, it, expect } from 'vitest';
import { applyCustomTheme, clearCustomTheme, type CustomTheme } from '../themes/customTheme';
import { isTypingContext } from '../utils/isTypingContext';

describe('applyCustomTheme with bad stored data', () => {
  it('tolerates unknown base, non-hex accents, and out-of-range metalness', () => {
    const bad = { base: 'neon', accent: 'red', accent2: 'blue', eyeAnim: 'glow', diceMetalness: 9 } as unknown as CustomTheme;
    expect(() => applyCustomTheme(bad)).not.toThrow();
    const style = document.documentElement.style;
    expect(style.getPropertyValue('--_accent')).toBe('#cc3333');
    expect(style.getPropertyValue('--_dice-metalness')).toBe('1');
    expect(style.getPropertyValue('--_accent-2')).not.toContain('NaN');
    clearCustomTheme('night');
  });
});

describe('isTypingContext', () => {
  const el = (html: string) => {
    const d = document.createElement('div');
    d.innerHTML = html;
    return d.firstElementChild as HTMLElement;
  };
  it('counts text inputs and textbox roles, not sliders or checkboxes', () => {
    expect(isTypingContext(el('<input type="text">'))).toBe(true);
    expect(isTypingContext(el('<input>'))).toBe(true);
    expect(isTypingContext(el('<div role="textbox"></div>'))).toBe(true);
    expect(isTypingContext(el('<input type="range">'))).toBe(false);
    expect(isTypingContext(el('<input type="checkbox">'))).toBe(false);
  });
});
