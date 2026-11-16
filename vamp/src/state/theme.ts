import { signal } from '@preact/signals';
import { sweepThemes } from './themeSweep';

/* Device-tier, in localStorage; the per-character custom palette overlays it, so this never holds "custom" */

export const THEMES = ['sunset', 'night', 'abyss'] as const;
export type Theme = typeof THEMES[number];

function loadTheme(): Theme {
  try {
    const stored = localStorage.getItem('vamp-theme');
    if (stored && THEMES.includes(stored as Theme)) return stored as Theme;
  } catch { /* localStorage blocked */ }
  return 'night';
}

export const theme = signal<Theme>(loadTheme());

/* A custom palette's lifecycle effect overrides data-theme, then restores this on clear */
document.documentElement.setAttribute('data-theme', theme.value);

export function setDeviceTheme(t: Theme): void {
  sweepThemes();
  theme.value = t;
  document.documentElement.setAttribute('data-theme', t);
  try { localStorage.setItem('vamp-theme', t); } catch { /* noop */ }
}
