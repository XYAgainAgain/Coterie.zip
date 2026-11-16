import { computed, effect } from '@preact/signals';
import { character, patchCustomTheme } from '../state/character';
import { activeCharacterId } from '../state/persistence';
import { viewingOtherSheet } from '../state/ui';
import { theme } from '../state/theme';
import { stDashboardActive } from '../state/stState';
import { applyCustomTheme, clearCustomTheme } from './customTheme';

/* Read from the character, since the localStorage device theme holds only the three real themes */
export const customThemeActive = computed(() => {
  const ct = character.value.customTheme;
  return !!ct && ct.active !== false && !!activeCharacterId.value && !viewingOtherSheet.value;
});

export function setCustomThemeActive(on: boolean): void {
  patchCustomTheme({ active: on });
}

let started = false;

export function initCustomThemeLifecycle(): void {
  if (started) return;
  started = true;

  effect(() => {
    /* StDashboard applies the /st palette; a blank character here would clear it */
    if (stDashboardActive.value) return;
    const ct = character.value.customTheme;
    /* A viewed sheet shows the owner's palette whenever the owner has it on */
    const show = customThemeActive.value || (viewingOtherSheet.value && !!ct && ct.active !== false);
    if (show && ct) {
      applyCustomTheme(ct);
    } else {
      clearCustomTheme(theme.value);
    }
  });
}
