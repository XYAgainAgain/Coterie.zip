import { describe, it, expect } from 'vitest';
import { smartQuotes } from '../utils/smartQuotes';

describe('smartQuotes', () => {
  it('opens a quote that starts a word and closes the rest', () => {
    expect(smartQuotes('"Lor" Loryetto')).toBe('“Lor” Loryetto');
    expect(smartQuotes('Andrusha "Moe" Petrov')).toBe('Andrusha “Moe” Petrov');
  });

  it('curls single quotes and apostrophes', () => {
    expect(smartQuotes("'Red' O'Brien")).toBe('‘Red’ O’Brien');
  });

  it('opens after brackets and dashes', () => {
    expect(smartQuotes('Vana ("the Sheriff")')).toBe('Vana (“the Sheriff”)');
    expect(smartQuotes('Moe—"the Knife"')).toBe('Moe—“the Knife”');
    expect(smartQuotes('Mara-"The Knife" Vale')).toBe('Mara-“The Knife” Vale');
  });

  it('leaves curly quotes and quote-free names alone', () => {
    expect(smartQuotes('“Lor” Loryetto')).toBe('“Lor” Loryetto');
    expect(smartQuotes('Alice')).toBe('Alice');
  });
});
