import { describe, it, expect, vi } from 'vitest';
import { onActivateKey } from '../components/right-panel/MovesPanel';

function press(key: string, fromChild = false) {
  const bar = document.createElement('div');
  const child = document.createElement('button');
  bar.appendChild(child);
  const activate = vi.fn();
  bar.addEventListener('keydown', onActivateKey(activate));
  const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  (fromChild ? child : bar).dispatchEvent(e);
  return { activate, prevented: e.defaultPrevented };
}

describe('onActivateKey', () => {
  it('activates on Enter and Space, preventing the default scroll', () => {
    for (const key of ['Enter', ' ']) {
      const { activate, prevented } = press(key);
      expect(activate).toHaveBeenCalledOnce();
      expect(prevented).toBe(true);
    }
  });

  it('ignores other keys', () => {
    expect(press('a').activate).not.toHaveBeenCalled();
  });

  it('ignores keys bubbling up from a nested control', () => {
    const { activate, prevented } = press('Enter', true);
    expect(activate).not.toHaveBeenCalled();
    expect(prevented).toBe(false);
  });
});
