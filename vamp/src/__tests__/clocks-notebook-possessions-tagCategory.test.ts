import { describe, it, expect } from 'vitest';
import { tagCategoryFor } from '../components/PossessionsTab';
import { ITEM_TYPES } from '../data/types';
import tagData from '../../public/data/tags.json';

const knownCategories = new Set(tagData.entries.flatMap(t => t.categories));

describe('tagCategoryFor', () => {
  it('maps every item type to a category the tag data actually uses', () => {
    for (const type of ITEM_TYPES) expect(knownCategories).toContain(tagCategoryFor(type));
  });

  it('keeps the mass nouns singular', () => {
    expect(tagCategoryFor('Tech')).toBe('Tech');
    expect(tagCategoryFor('Intel')).toBe('Intel');
    expect(tagCategoryFor('Weapon')).toBe('Weapons');
    expect(tagCategoryFor('Miscellaneous')).toBe('Misc.');
  });
});
