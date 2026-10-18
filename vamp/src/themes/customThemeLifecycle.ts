import { computed, effect } from '@preact/signals';
import { character, patchCustomTheme } from '../state/character';
import { activeCharacterId } from '../state/persistence';
import { viewingOtherSheet } from '../state/ui';
import { theme } from '../state/theme';
import { stDashboardActive } from '../state/stState';
import { applyCustomTheme, clearCustomTheme } from './customTheme';

/* The eye is on the custom position for your own open sheet (the localStorage device theme
   only ever holds one of the three real themes). Read from the character, so it persists. */
export const customThemeActive = computed(() => {
  const ct = character.value.customTheme;
  return !!ct && ct.active !== false && !!activeCharacterId.value && !viewingOtherSheet.value;
});

export function setCustomThemeActive(on: boolean): void {
  patchCustomTheme({ active: on });
}

/* Ties character.customTheme to the DOM. Runs on every mutation, so apply/clear guard their
   own DOM writes (see customTheme.ts). */

let started = false;

export function initCustomThemeLifecycle(): void {
  if (started) return;
  started = true;

  effect(() => {
    /* The /st route owns its own palette (StDashboard applies stState.theme), so stay out of
       its way — otherwise a blank character would clear the ST theme out from under it. */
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
