import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { h } from 'preact';
import { render, fireEvent, cleanup, act } from '@testing-library/preact';

vi.mock('../state/persistence', async () => {
  const { signal: s } = await import('@preact/signals');
  return {
    activeCoterie: s(null),
    activeCharacterId: s('char-a'),
    setMyInitiative: vi.fn(),
    onLeaveFlush: () => () => {},
  };
});

import { BLANK_CHARACTER, character } from '../state/character';
import { NotebookTab, NOTE_DRAG_TYPE } from '../components/NotebookTab';
import { SceneTools } from '../components/SceneTools';

beforeEach(() => {
  character.value = {
    ...BLANK_CHARACTER,
    xpTriggers: [true, true, false],
    notes: [
      { id: 'n1', title: 'One', body: 'first' },
      { id: 'n2', title: 'Two', body: 'second' },
    ],
  } as typeof character.value;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('NotebookTab drag highlight', () => {
  /* jsdom has no DragEvent, and a plain Event drops relatedTarget */
  const dragLeave = (from: Element, to: Element) =>
    from.dispatchEvent(new MouseEvent('dragleave', { bubbles: true, relatedTarget: to }));
  const card = (c: Element) => c.querySelector<HTMLElement>('.vamp-note[data-note-id="n2"]')!;

  it('ignores drags that are not notes', async () => {
    const { container } = render(h(NotebookTab, null));
    await act(() => { fireEvent.dragOver(card(container), { dataTransfer: { types: ['Files'] } }); });
    expect(card(container).classList.contains('vamp-note--drag-over')).toBe(false);
  });

  it('stays lit while the pointer crosses onto a child', async () => {
    const { container } = render(h(NotebookTab, null));
    const el = card(container);
    const child = el.querySelector<HTMLElement>('.vamp-note__title')!;
    await act(() => { fireEvent.dragOver(el, { dataTransfer: { types: [NOTE_DRAG_TYPE] } }); });
    expect(el.classList.contains('vamp-note--drag-over')).toBe(true);
    await act(() => { dragLeave(el, child); });
    expect(el.classList.contains('vamp-note--drag-over')).toBe(true);
    await act(() => { dragLeave(child, document.body); });
    expect(el.classList.contains('vamp-note--drag-over')).toBe(false);
  });
});

describe('SceneTools New Session', () => {
  it('arms on the first click and runs on the second', async () => {
    const { getByText } = render(h(SceneTools, null));
    await act(() => { fireEvent.click(getByText('New Session')); });
    expect(character.value.xpTriggers).toEqual([true, true, false]);
    const armed = getByText('Sure?');
    expect(armed.getAttribute('aria-label')).toMatch(/^Confirm/);
    await act(() => { fireEvent.click(armed); });
    expect(character.value.xpTriggers).toEqual([false, false, false]);
    expect(getByText('New Session')).toBeTruthy();
  });

  it('stands down on blur and after the timeout', async () => {
    vi.useFakeTimers();
    const { getByText, queryByText } = render(h(SceneTools, null));
    await act(() => { fireEvent.click(getByText('New Session')); });
    await act(() => { fireEvent.blur(getByText('Sure?')); });
    expect(queryByText('Sure?')).toBeNull();
    await act(() => { fireEvent.click(getByText('New Session')); });
    await act(() => { vi.advanceTimersByTime(4000); });
    expect(queryByText('Sure?')).toBeNull();
    expect(character.value.xpTriggers).toEqual([true, true, false]);
  });
});
