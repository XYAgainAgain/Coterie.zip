import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { h } from 'preact';
import { render, fireEvent, cleanup, act } from '@testing-library/preact';
import { character, updateCharacter, type Portrait } from '../state/character';
import { editMode } from '../state/ui';
import { PortraitEditor, mergePortraitDrafts, portraitsFromUrls } from '../components/PortraitEditor';
import { shortcutLetter } from '../components/SheetShortcuts';

const p = (url: string, x = 50): Portrait => ({ url, x, y: 50, scale: 1 });

describe('mergePortraitDrafts', () => {
  it('is a no-op when the incoming list is the form\'s own save', () => {
    expect(mergePortraitDrafts(['a', 'b', 'c'], ['a', 'c', ''], ['a', 'c'])).toEqual(['a', 'c']);
  });

  it('keeps an unsaved form row when the store changes underneath', () => {
    expect(mergePortraitDrafts(['a'], ['a', 'x', ''], ['a', 'z'])).toEqual(['a', 'z', 'x']);
  });

  it('keeps a form-side removal over a stale incoming list', () => {
    expect(mergePortraitDrafts(['a', 'b'], ['a', ''], ['a', 'b', 'z'])).toEqual(['a', 'z']);
  });

  it('keeps a still-invalid row after a partial save of the good ones', () => {
    expect(mergePortraitDrafts(['a'], ['a', 'b', 'bad', ''], ['a', 'b'])).toEqual(['a', 'b', 'bad']);
  });
});

describe('portraitsFromUrls', () => {
  it('preserves existing crops and centers new URLs', () => {
    expect(portraitsFromUrls(['b', '', 'n'], [p('a'), p('b', 10)])).toEqual([p('b', 10), p('n')]);
  });
});

describe('shortcutLetter', () => {
  it('uses the printed letter on Latin layouts', () => {
    expect(shortcutLetter({ key: 'S', code: 'KeyS' })).toBe('s');
    expect(shortcutLetter({ key: 'a', code: 'KeyQ' })).toBe('a');
  });

  it('falls back to the physical key on non-Latin layouts', () => {
    expect(shortcutLetter({ key: 'ד', code: 'KeyS' })).toBe('s');
  });

  it('passes non-letter keys through', () => {
    expect(shortcutLetter({ key: 'Enter', code: 'Enter' })).toBe('enter');
  });
});

describe('PortraitEditor remove button', () => {
  function Harness() {
    return h(PortraitEditor, { portraits: character.value.portraits, name: 'Test' });
  }

  beforeEach(() => {
    updateCharacter({ portraits: [p('https://a.test/1.png'), p('https://a.test/2.png', 20), p('https://a.test/3.png')] });
    editMode.value = true;
  });

  afterEach(() => {
    cleanup();
    editMode.value = false;
  });

  it('removes the portrait from the character immediately', async () => {
    const { getByLabelText, queryByDisplayValue } = render(h(Harness, null));
    await act(() => { fireEvent.click(getByLabelText('Remove image 2')); });
    expect(character.value.portraits.map(x => x.url)).toEqual(['https://a.test/1.png', 'https://a.test/3.png']);
    expect(queryByDisplayValue('https://a.test/2.png')).toBeNull();
    expect(queryByDisplayValue('https://a.test/3.png')).not.toBeNull();
  });

  it('removes the stored portrait even after its row was edited', async () => {
    const { getByLabelText, getByDisplayValue } = render(h(Harness, null));
    await act(() => { fireEvent.input(getByDisplayValue('https://a.test/2.png'), { target: { value: 'https://a.test/new.png' } }); });
    await act(() => { fireEvent.click(getByLabelText('Remove image 2')); });
    expect(character.value.portraits.map(x => x.url)).toEqual(['https://a.test/1.png', 'https://a.test/3.png']);
  });
});

describe('PortraitEditor slideshow', () => {
  beforeEach(() => { vi.useFakeTimers(); });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('fades out the img already on screen instead of handing it the next portrait', async () => {
    const portraits = [p('https://a.test/1.png'), { ...p('https://a.test/2.png', 20), scale: 2 }];
    const { container } = render(h(PortraitEditor, { portraits, name: 'Test' }));
    const shown = container.querySelector('img');
    await act(async () => { await vi.advanceTimersByTimeAsync(59_000); });
    const [incoming, outgoing] = container.querySelectorAll('img');
    expect(outgoing).toBe(shown);
    expect(outgoing.getAttribute('src')).toBe('https://a.test/1.png');
    expect(outgoing.classList.contains('vamp-identity__portrait-img--outgoing')).toBe(true);
    expect(incoming.getAttribute('src')).toBe('https://a.test/2.png');
    expect(incoming.getAttribute('style')).toContain('scale(2)');
  });
});
