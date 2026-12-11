/* Pure core for the stState doc; Firestore I/O lives in stState.ts */
import type { CustomTheme, ThemeBase, EyeAnim } from '../themes/customTheme';
import type { Clock } from './character';
import { coerceInitiative, blankInitiative, legacyInitiative, type InitiativeState } from './stInitiativeLogic';
import { mergeById, mergeKey, stableJson, type KeyJson } from './charSync';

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

/* The fields two devices merge; gridVersion rides along with every write */
export const ST_SYNC_KEYS = ['layout', 'notes', 'initiative', 'clocks', 'theme', 'stRollMode'] as const;
export type StSyncKey = typeof ST_SYNC_KEYS[number];

export function stJson(state: StState): KeyJson {
  const out: KeyJson = {};
  for (const k of ST_SYNC_KEYS) out[k] = stableJson(state[k]);
  return out;
}

/* Per key, from the coerced doc (the same normalized form the local state takes); a missing doc reads as blank */
export function stServerBaseline(raw: Record<string, unknown> | null | undefined): KeyJson {
  return stJson(coerceStState(raw));
}

/* Keys stored in an older format, which the next push writes back even when unchanged. Layout must go with any write,
   since every write stamps the current gridVersion. */
export function stMigrationKeys(raw: Record<string, unknown> | null | undefined): StSyncKey[] {
  const out: StSyncKey[] = [];
  if (raw && toInt(raw.gridVersion, 1) < ST_GRID_VERSION) out.push('layout');
  if (raw && typeof raw.notes === 'string') out.push('notes');
  if (raw && legacyInitiative(raw.initiative)) out.push('initiative');
  return out;
}

export function stDirtyKeys(state: StState, baseline: KeyJson): StSyncKey[] {
  return ST_SYNC_KEYS.filter(k => stableJson(state[k]) !== baseline[k]);
}

/* Both sides changed it: opponents and turns merge by id, each pointer field (turn, round, current) takes the side
   that moved it (local when both did), and turns of a removed opponent drop */
function mergeInitiative(local: InitiativeState, remote: InitiativeState, base: InitiativeState): InitiativeState {
  const opponents = (mergeById(local.opponents, remote.opponents, base.opponents) ?? local.opponents) as InitiativeState['opponents'];
  const ids = new Set(opponents.map(o => o.id));
  const turns = ((mergeById(local.turns, remote.turns, base.turns) ?? local.turns) as InitiativeState['turns'])
    .filter(t => ids.has(t.opponentId));
  const pick = <K extends 'turn' | 'round' | 'current'>(k: K): InitiativeState[K] => (local[k] === base[k] ? remote[k] : local[k]);
  const out: InitiativeState = { ...local, opponents, turns, turn: pick('turn'), round: pick('round') };
  const current = pick('current');
  if (current === undefined) delete out.current; else out.current = current;
  return out;
}

/* charSync's three-way merge, plus a per-id merge inside initiative */
export function stMergeKey(key: StSyncKey, local: unknown, remote: unknown, baseJson: string | undefined): unknown {
  if (key === 'initiative' && baseJson !== undefined) {
    const lj = stableJson(local);
    const rj = stableJson(remote);
    if (lj === baseJson) return remote;
    if (rj === baseJson || lj === rj) return local;
    return mergeInitiative(local as InitiativeState, remote as InitiativeState, coerceInitiative(JSON.parse(baseJson)));
  }
  return mergeKey(key, local, remote, baseJson);
}

/* Each key merges against `base(key)`; keys it answers undefined for are left alone. A note open in an editor (and its
   tile) survives a remote delete, so the draft has somewhere to land. */
export function mergeStState(
  local: StState, remote: StState, base: (k: StSyncKey) => string | undefined, editing: ReadonlySet<string> = new Set(),
): { merged: StState; changed: boolean } {
  const merged: StState = { ...local };
  const m = merged as unknown as Record<StSyncKey, unknown>;
  for (const k of ST_SYNC_KEYS) {
    const b = base(k);
    if (b !== undefined) m[k] = stMergeKey(k, local[k], remote[k], b);
  }
  for (const id of editing) {
    const note = local.notes.find(n => n.id === id);
    if (note && !merged.notes.some(n => n.id === id)) merged.notes = [...merged.notes, note];
    const tile = local.layout.find(t => t.id === `notes:${id}`);
    if (tile && !merged.layout.some(t => t.id === tile.id)) merged.layout = [...merged.layout, tile];
  }
  return { merged, changed: stableJson(merged) !== stableJson(local) };
}
