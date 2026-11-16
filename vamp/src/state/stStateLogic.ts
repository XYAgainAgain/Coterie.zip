/* Pure core for the stState doc; Firestore I/O lives in stState.ts */
import type { CustomTheme, ThemeBase, EyeAnim } from '../themes/customTheme';
import type { Clock } from './character';
import { coerceInitiative, blankInitiative, type InitiativeState } from './stInitiativeLogic';

export interface StTile {
  id: string;
  col: number;
  row: number;
  colSpan: number;
  rowSpan: number;
  /* Occupies only its header row for collision; keeps the stored spans for restore. Omitted when false. */
  min?: boolean;
}

/* Bump when the row unit changes so stored layouts migrate on load (v1 9rem rows, v2 4.5rem) */
export const ST_GRID_VERSION = 2;

/* Its tile's id is `notes:{id}` */
export interface StNote {
  id: string;
  text: string;
}

/* The note a legacy string doc migrates into; fixed, so the migration is idempotent */
export const LEGACY_NOTE_ID = 'legacy';
/* Paired with the day-one notes tile */
export const DEFAULT_NOTE_ID = 'default';

/* Public posts as normal, Secret posts a data-free "rolled something" entry, Hidden posts nothing */
export type StRollMode = 'public' | 'secret' | 'hidden';
const ST_ROLL_MODES: StRollMode[] = ['public', 'secret', 'hidden'];

/* `theme` reskins only the /st route (see StDashboard) */
export interface StState {
  layout: StTile[];
  notes: StNote[];
  initiative: InitiativeState;
  clocks: Clock[];
  gridVersion: number;
  theme: CustomTheme | null;
  stRollMode: StRollMode;
}

export function blankStState(): StState {
  return { layout: [], notes: [], initiative: blankInitiative(), clocks: [], gridVersion: ST_GRID_VERSION, theme: null, stRollMode: 'public' };
}

/* Closing a note tile keeps the note; this list is how the ST reopens one */
export function tilelessNotes(notes: StNote[], layout: StTile[]): { id: string; title: string }[] {
  const open = new Set(layout.filter(t => t.id.startsWith('notes:')).map(t => t.id.slice('notes:'.length)));
  return notes.filter(n => !open.has(n.id)).map(n => ({ id: n.id, title: noteTitle(n.text) || 'ST Notes' }));
}

/* First markdown heading, scanned per line so a mid-paragraph `#` never counts.
   Blank falls back to "ST Notes" at the call site. */
export function noteTitle(text: string): string {
  for (const line of text.split('\n')) {
    const m = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
    if (m) return m[1].trim();
  }
  return '';
}

const CLOCK_SEGMENTS = [4, 6, 8];

/* Segments must be 4/6/8; fill clamps. Mirrors the Clock shape ClockDisplay consumes. */
function coerceClock(raw: unknown): Clock | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.id !== 'string' || !c.id) return null;
  const segments = CLOCK_SEGMENTS.includes(c.segments as number) ? (c.segments as 4 | 6 | 8) : 4;
  const filled = typeof c.filled === 'number' && Number.isFinite(c.filled)
    ? Math.max(0, Math.min(Math.trunc(c.filled), segments))
    : 0;
  const out: Clock = { id: c.id, name: typeof c.name === 'string' ? c.name : '', segments, filled };
  if (typeof c.condition === 'string' && c.condition) out.condition = c.condition;
  return out;
}

function coerceStClocks(raw: unknown): Clock[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(coerceClock).filter((c): c is Clock => c !== null);
}

/* Migrates the legacy single string to a one-note list; idempotent */
function coerceStNotes(raw: unknown): StNote[] {
  if (typeof raw === 'string') {
    return raw.trim() ? [{ id: LEGACY_NOTE_ID, text: raw }] : [];
  }
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((n): n is Record<string, unknown> => !!n && typeof n === 'object')
    .map(n => ({ id: typeof n.id === 'string' ? n.id : '', text: typeof n.text === 'string' ? n.text : '' }))
    .filter(n => n.id !== '');
}

function toInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
}

const THEME_BASES = ['night', 'sunset', 'abyss'];
const EYE_ANIMS = ['heartbeat', 'shimmer', 'dilate', 'glow', 'breathe', 'blink'];

/* Needs a known base and a string accent. Mirrors CustomTheme in themes/customTheme.ts. */
function coerceStTheme(raw: unknown): CustomTheme | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const t = raw as Record<string, unknown>;
  if (typeof t.base !== 'string' || !THEME_BASES.includes(t.base)) return null;
  if (typeof t.accent !== 'string') return null;
  const out: CustomTheme = {
    base: t.base as ThemeBase,
    accent: t.accent,
    eyeAnim: typeof t.eyeAnim === 'string' && EYE_ANIMS.includes(t.eyeAnim) ? (t.eyeAnim as EyeAnim) : 'heartbeat',
  };
  if (typeof t.accent2 === 'string') out.accent2 = t.accent2;
  if (typeof t.accentB === 'boolean') out.accentB = t.accentB;
  if (typeof t.diceFont === 'string') out.diceFont = t.diceFont;
  if (typeof t.diceMetalness === 'number' && Number.isFinite(t.diceMetalness)) out.diceMetalness = t.diceMetalness;
  return out;
}

/* Tolerates old and empty docs and migrates the row grid up to ST_GRID_VERSION */
export function coerceStState(data: Record<string, unknown> | null | undefined): StState {
  if (!data) return blankStState();
  const version = toInt(data.gridVersion, 1);
  const rawLayout = Array.isArray(data.layout) ? data.layout : [];
  let layout: StTile[] = rawLayout
    .filter((t): t is Record<string, unknown> => !!t && typeof t === 'object')
    .map(t => {
      /* The old singleton notes tile becomes the legacy note's tile */
      const rawId = typeof t.id === 'string' ? t.id : '';
      const id = rawId === 'notes' ? `notes:${LEGACY_NOTE_ID}` : rawId;
      const base: StTile = {
        id,
        col: toInt(t.col, 0),
        row: toInt(t.row, 0),
        colSpan: Math.max(1, toInt(t.colSpan, 1)),
        rowSpan: Math.max(1, toInt(t.rowSpan, 1)),
      };
      /* Stored only when true, so clean tiles round-trip without the key */
      return t.min === true ? { ...base, min: true } : base;
    })
    .filter(t => t.id !== '');
  /* Halving the row unit doubles spans and remaps anchors to the same visual place */
  if (version < 2) {
    layout = layout.map(t => ({
      ...t,
      row: Math.max(1, (t.row - 1) * 2 + 1),
      rowSpan: t.rowSpan * 2,
    }));
  }
  let notes = coerceStNotes(data.notes);
  /* A legacy notes tile needs a backing note even when the old string was empty */
  const hasLegacyTile = layout.some(t => t.id === `notes:${LEGACY_NOTE_ID}`);
  if (hasLegacyTile && !notes.some(n => n.id === LEGACY_NOTE_ID)) {
    notes = [{ id: LEGACY_NOTE_ID, text: '' }, ...notes];
  }
  return {
    layout,
    notes,
    initiative: coerceInitiative(data.initiative),
    clocks: coerceStClocks(data.clocks),
    gridVersion: ST_GRID_VERSION,
    theme: coerceStTheme(data.theme),
    stRollMode: ST_ROLL_MODES.includes(data.stRollMode as StRollMode) ? (data.stRollMode as StRollMode) : 'public',
  };
}

/* Mirrors the sheet's activeCharacterId guard: a slow save can't stomp a Coterie the ST switched to */
export function shouldCommitStWrite(intendedCode: string | null, activeCode: string | null): boolean {
  return intendedCode !== null && intendedCode === activeCode;
}
