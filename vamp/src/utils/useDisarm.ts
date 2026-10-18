import { useEffect } from 'preact/hooks';
import type { Signal } from '@preact/signals';

/* Touch has no mouseleave, so an armed two-click button also stands down on its own. */
export function useDisarm(armed: Signal<boolean>, ms = 4000) {
  useEffect(() => {
    if (!armed.value) return;
    const t = setTimeout(() => { armed.value = false; }, ms);
    return () => clearTimeout(t);
  }, [armed.value]);
}
