/* Recolors a base theme from one accent hex through inline --_* overrides on <html>. */

export type ThemeBase = 'night' | 'sunset' | 'abyss';
export type EyeAnim = 'heartbeat' | 'shimmer' | 'dilate' | 'glow' | 'breathe' | 'blink';

export interface CustomTheme {
  base: ThemeBase;
  accent: string;
  /* null clears it: the merge save keeps an omitted key's old value */
  accent2?: string | null;
  /* Default on */
  accentB?: boolean;
  eyeAnim: EyeAnim;
  /* Absent means on. Off keeps the palette but shows the device theme, viewers included; /st ignores it. */
  active?: boolean;
  /* Dice fields are defaulted on read */
  diceFont?: string;
  diceMetalness?: number;
}

export const DICE_FONTS = [
  { id: 'Metamorphous, serif', label: 'Metamorphous' },
  { id: '"IM Fell English SC", serif', label: 'IM Fell' },
  { id: 'Sinistre, fantasy', label: 'Sinistre' },
] as const;

export const DEFAULT_DICE_FONT = 'Metamorphous, serif';
export const DEFAULT_DICE_METALNESS = 0.3;

/* Accepts #rrggbb, rrggbb, #rgb, or rgb; returns canonical #rrggbb or null. */
export function normalizeHex(input: string): string | null {
  const raw = input.trim().replace(/^#/, '').toLowerCase();
  if (/^[0-9a-f]{6}$/.test(raw)) return `#${raw}`;
  if (/^[0-9a-f]{3}$/.test(raw)) return `#${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}`;
  return null;
}

function hexToHsl(hex: string): [number, number, number] {
  const raw = hex.replace('#', '');
  const r = parseInt(raw.slice(0, 2), 16) / 255;
  const g = parseInt(raw.slice(2, 4), 16) / 255;
  const b = parseInt(raw.slice(4, 6), 16) / 255;

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, Math.round(l * 100)];

  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;
  return [Math.round(h * 360), Math.round(s * 100), Math.round(l * 100)];
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const hsl = (h: number, s: number, l: number) => `hsl(${h}, ${s}%, ${l}%)`;
const hsla = (h: number, s: number, l: number, a: number) => `hsla(${h}, ${s}%, ${l}%, ${a})`;

/* Keeps lightness and crushes saturation to a faint wash, so near-neutral colors stay neutral */
function reHue(hex: string, accentHue: number): string {
  const [, s, l] = hexToHsl(hex);
  return hsl(accentHue, clamp(Math.round(s * 0.3), 3, 10), l);
}

function hslToHex(h: number, s: number, l: number): string {
  s /= 100; l /= 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  const to = (x: number) => Math.round(x * 255).toString(16).padStart(2, '0');
  return `#${to(f(0))}${to(f(8))}${to(f(4))}`;
}

/* WCAG 2.1; ported from RainyDesk's theme engine */
function relativeLuminance(hex: string): number {
  const raw = (normalizeHex(hex) ?? '#000000').replace('#', '');
  const lin = (c: number) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
  return 0.2126 * lin(parseInt(raw.slice(0, 2), 16)) + 0.7152 * lin(parseInt(raw.slice(2, 4), 16)) + 0.0722 * lin(parseInt(raw.slice(4, 6), 16));
}

function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a), lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export type HarmonyType = 'complementary' | 'analogous' | 'triadic' | 'split-complementary';
const HARMONY_OFFSETS: Record<HarmonyType, number[]> = {
  complementary: [180],
  analogous: [30, -30],
  triadic: [120, 240],
  'split-complementary': [150, 210],
};

/* Lightness goes opposite the first accent's, then nudges apart for visible distinction */
function harmonize(accent: string, harmony: HarmonyType, jitter: boolean): string {
  const [h, s, l] = hexToHsl(normalizeHex(accent) ?? accent);
  const offs = HARMONY_OFFSETS[harmony];
  const offset = jitter ? offs[Math.floor(Math.random() * offs.length)] : offs[0];
  const h2 = (h + offset + (jitter ? Math.round((Math.random() - 0.5) * 16) : 0) + 360) % 360;
  const s2 = clamp(jitter ? s + Math.round((Math.random() - 0.5) * 20) : s, 50, 85);
  let l2 = l > 55 ? clamp(l - 24, 38, 56) : clamp(l + 24, 46, 70);
  let out = hslToHex(h2, s2, l2);
  for (let i = 0; i < 4 && contrastRatio(out, hslToHex(h, s, l)) < 1.7; i++) {
    l2 = l2 > 50 ? l2 - 7 : l2 + 7;
    out = hslToHex(h2, s2, l2);
  }
  return out;
}

/* Split-complement, deterministic per accent */
export function autoAccentB(accent: string): string {
  return harmonize(accent, 'split-complementary', false);
}

export function randomContrastHex(accent: string): string {
  const rules = Object.keys(HARMONY_OFFSETS) as HarmonyType[];
  return harmonize(accent, rules[Math.floor(Math.random() * rules.length)], true);
}

export function randomAccent(): string {
  return hslToHex(Math.floor(Math.random() * 360), 55 + Math.floor(Math.random() * 30), 45 + Math.floor(Math.random() * 18));
}

/* Night is omitted: it stays neutral grey */
const BG_RECIPE: Record<'sunset' | 'abyss', Record<string, string>> = {
  sunset: {
    '--_bg-primary': '#2B2E4A',
    '--_bg-secondary': '#343760',
    '--_bg-elevated': '#3d4170',
    '--_bg-sunken': '#222540',
  },
  abyss: {
    '--_bg-primary': '#070707',
    '--_bg-secondary': '#0f0d14',
    '--_bg-elevated': '#1A1030',
    '--_bg-sunken': '#040404',
  },
};

/* Glass panel [lightness %, alpha] per base */
const GLASS_RECIPE: Record<'sunset' | 'abyss', [number, number]> = {
  sunset: [15, 0.82],
  abyss: [6, 0.85],
};

/* Every injectable token, so clearing removes exactly these */
const OVERRIDE_KEYS = [
  '--_accent', '--_accent-hover', '--_accent-subtle', '--_primary',
  '--_accent-2', '--_accent-2-subtle', '--_glow-2',
  '--_glow', '--_glow-bright', '--_text-accent', '--_border-accent', '--_glass-border',
  '--_bg-primary', '--_bg-secondary', '--_bg-elevated', '--_bg-sunken', '--_glass-bg',
  '--_dice-body', '--_dice-numeral', '--_dice-font', '--_dice-metalness',
] as const;

/* Also the fallback for a corrupt stored accent */
export const BASE_DEFAULT_ACCENT: Record<ThemeBase, string> = {
  night: '#cc3333',
  sunset: '#E84545',
  abyss: '#A88BFF',
};

/* Stored themes, another owner's included, are untrusted */
function sanitize(ct: CustomTheme): CustomTheme {
  const metal = typeof ct.diceMetalness === 'number' && Number.isFinite(ct.diceMetalness)
    ? clamp(ct.diceMetalness, 0, 1) : undefined;
  const base: ThemeBase = ct.base === 'night' || ct.base === 'sunset' || ct.base === 'abyss' ? ct.base : 'night';
  return {
    ...ct,
    base,
    accent: normalizeHex(typeof ct.accent === 'string' ? ct.accent : '') ?? BASE_DEFAULT_ACCENT[base],
    accent2: typeof ct.accent2 === 'string' ? ct.accent2 : undefined,
    diceFont: typeof ct.diceFont === 'string' ? ct.diceFont : undefined,
    diceMetalness: metal,
  };
}

function derivePalette(input: CustomTheme): Record<string, string> {
  const ct = sanitize(input);
  const accent = ct.accent;
  const [h, s, l] = hexToHsl(accent);
  const dual = ct.accentB !== false;
  const accent2 = dual ? (normalizeHex(ct.accent2 ?? '') ?? autoAccentB(accent)) : accent;
  const [h2, s2, l2] = hexToHsl(accent2);

  const palette: Record<string, string> = {
    '--_accent': accent,
    '--_accent-hover': hsl(h, s, clamp(l + 15, 0, 80)),
    '--_accent-subtle': hsla(h, s, l, 0.15),
    /* Glow base and hunger-mid */
    '--_primary': hsl(h, clamp(s + 5, 0, 100), clamp(l - 15, 8, 100)),
    '--_glow': hsl(h, s, l),
    '--_glow-bright': hsl(h, s, clamp(l + 15, 0, 80)),
    '--_text-accent': hsl(h, clamp(s, 0, 70), clamp(l + 25, 55, 85)),
    '--_border-accent': hsla(h, s, l, 0.3),
    '--_glass-border': hsla(h, s, l, 0.15),
    '--_dice-body': accent,
    '--_dice-numeral': l > 55 ? hsl(h2, clamp(s2, 40, 90), 26) : hsl(h2, clamp(s2, 40, 90), 74),
    '--_dice-font': ct.diceFont ?? DEFAULT_DICE_FONT,
    '--_dice-metalness': String(ct.diceMetalness ?? DEFAULT_DICE_METALNESS),
  };

  if (dual) {
    palette['--_accent-2'] = accent2;
    palette['--_accent-2-subtle'] = hsla(h2, s2, l2, 0.15);
    palette['--_glow-2'] = hsl(h2, s2, clamp(l2 + 15, 0, 80));
  }

  if (ct.base !== 'night') {
    const recipe = BG_RECIPE[ct.base];
    for (const [key, hex] of Object.entries(recipe)) palette[key] = reHue(hex, h);
    const [glassL, glassA] = GLASS_RECIPE[ct.base];
    palette['--_glass-bg'] = hsla(h, clamp(Math.round(s * 0.3), 4, 12), glassL, glassA);
  }

  return palette;
}

/* Runs on every character mutation, so writes are guarded: even an unchanged write spins the dice engine's MutationObserver. */
export function applyCustomTheme(input: CustomTheme): void {
  const ct = sanitize(input);
  const root = document.documentElement;
  let styleChanged = false;
  let dataThemeChanged = false;
  if (root.getAttribute('data-theme') !== ct.base) { root.setAttribute('data-theme', ct.base); dataThemeChanged = true; }
  if (ct.accentB !== false) { if (!root.hasAttribute('data-accent-b')) root.setAttribute('data-accent-b', ''); }
  else root.removeAttribute('data-accent-b');
  const palette = derivePalette(ct);
  /* The full key set, so a token missing from this palette (bg tints on Night) gets removed */
  for (const key of OVERRIDE_KEYS) {
    const value = palette[key];
    if (value === undefined) {
      if (root.style.getPropertyValue(key)) { root.style.removeProperty(key); styleChanged = true; }
    } else if (root.style.getPropertyValue(key) !== value) {
      root.style.setProperty(key, value);
      styleChanged = true;
    }
  }
  notifyDiceTheme(styleChanged, dataThemeChanged);
}

export function clearCustomTheme(deviceTheme: string): void {
  const root = document.documentElement;
  let styleChanged = false;
  for (const key of OVERRIDE_KEYS) {
    if (root.style.getPropertyValue(key)) { root.style.removeProperty(key); styleChanged = true; }
  }
  let dataThemeChanged = false;
  root.removeAttribute('data-accent-b');
  if (root.getAttribute('data-theme') !== deviceTheme) { root.setAttribute('data-theme', deviceTheme); dataThemeChanged = true; }
  notifyDiceTheme(styleChanged, dataThemeChanged);
}

/* The dice engine re-skins on data-theme by itself, so the event is only for style-only changes; otherwise it double-skins. */
function notifyDiceTheme(styleChanged: boolean, dataThemeChanged: boolean): void {
  if (styleChanged && !dataThemeChanged) window.dispatchEvent(new Event('vamp-dice-theme'));
}
