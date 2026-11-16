/* Pure core for the Storyteller canvas (no Firebase, no DOM): free placement on anchored cells, no overlaps */
import type { StTile } from './stStateLogic';
import { DEFAULT_NOTE_ID } from './stStateLogic';

export type StTileType = 'prompts' | 'notes' | 'haven' | 'clocks' | 'rolllog' | 'quickref' | 'initiative' | 'debts';

export interface StTileMeta {
  type: StTileType;
  label: string;
  minColSpan: number;
  defColSpan: number;
  defRowSpan: number;
}

/* Singletons use their type as id; notes ids are `notes:{noteId}`.
   Row spans are authored at the 4.5rem grid (ST_GRID_VERSION 2). */
export const ST_TILES: readonly StTileMeta[] = [
  { type: 'prompts', label: 'Moves Reference', minColSpan: 3, defColSpan: 4, defRowSpan: 4 },
  { type: 'notes', label: 'ST Notes', minColSpan: 2, defColSpan: 4, defRowSpan: 2 },
  { type: 'haven', label: 'Haven', minColSpan: 3, defColSpan: 4, defRowSpan: 2 },
  { type: 'clocks', label: 'All Clocks', minColSpan: 3, defColSpan: 8, defRowSpan: 2 },
  { type: 'initiative', label: 'Initiative', minColSpan: 2, defColSpan: 3, defRowSpan: 4 },
  { type: 'debts', label: 'Debt Tracker', minColSpan: 3, defColSpan: 5, defRowSpan: 4 },
  { type: 'rolllog', label: 'Roll Log', minColSpan: 2, defColSpan: 4, defRowSpan: 4 },
  { type: 'quickref', label: 'Quick Ref', minColSpan: 3, defColSpan: 4, defRowSpan: 6 },
];

const DEFAULT_TILES: readonly StTileType[] = ['prompts', 'notes', 'haven', 'clocks'];

export const GRID_COLS = 12;
export const GRID_COLS_NARROW = 8;

const META = new Map(ST_TILES.map(m => [m.type, m] as const));

export function tileType(id: string): string {
  const i = id.indexOf(':');
  return i === -1 ? id : id.slice(0, i);
}

export function tileMeta(idOrType: string): StTileMeta | undefined {
  return META.get(tileType(idOrType) as StTileType);
}

export function isStTileType(id: string): boolean {
  return META.has(tileType(id) as StTileType);
}

/* Capped at the grid, so a wide tile clamps in the narrow reflow */
export function minColSpanFor(idOrType: string, cols: number): number {
  const m = META.get(tileType(idOrType) as StTileType);
  return Math.min(cols, Math.max(1, m?.minColSpan ?? 1));
}

export function clampColSpan(idOrType: string, span: number, cols: number): number {
  const lo = minColSpanFor(idOrType, cols);
  return Math.max(lo, Math.min(cols, Math.round(span)));
}

/* No upper cap: tiles grow as tall as the ST wants */
export function clampRowSpan(span: number): number {
  return Math.max(1, Math.round(span));
}

/* Every collision and sizer calc reads height here; rowSpan stays stored for restore */
export function effRowSpan(t: StTile): number {
  return t.min ? 1 : t.rowSpan;
}

export function overlaps(a: StTile, b: StTile): boolean {
  return a.col < b.col + b.colSpan && b.col < a.col + a.colSpan
    && a.row < b.row + effRowSpan(b) && b.row < a.row + effRowSpan(a);
}

function rectFits(tiles: StTile[], id: string, col: number, row: number, w: number, h: number, cols: number): boolean {
  if (col < 1 || row < 1 || col + w - 1 > cols) return false;
  const probe: StTile = { id, col, row, colSpan: w, rowSpan: h };
  return tiles.every(t => t.id === id || !overlaps(probe, t));
}

export function fitsAt(tiles: StTile[], id: string, col: number, row: number, cols: number): boolean {
  const t = tiles.find(x => x.id === id);
  return !!t && rectFits(tiles, id, col, row, t.colSpan, effRowSpan(t), cols);
}

function firstFreeSpot(tiles: StTile[], w: number, h: number, cols: number): { col: number; row: number } {
  for (let row = 1; row < 10000; row++) {
    for (let col = 1; col + w - 1 <= cols; col++) {
      if (rectFits(tiles, '\0', col, row, w, h, cols)) return { col, row };
    }
  }
  return { col: 1, row: 1 };
}

/* Seed layout and narrow reflow only. Backfills gaps a wider later tile leaves; emits 1-based col/row. */
export function packLayout(tiles: StTile[], cols: number): StTile[] {
  const occ: boolean[][] = [];
  const row = (r: number) => {
    while (occ.length <= r) occ.push(new Array(cols).fill(false));
    return occ[r];
  };
  const fits = (r: number, c: number, w: number, h: number): boolean => {
    if (c + w > cols) return false;
    for (let dr = 0; dr < h; dr++) {
      const line = row(r + dr);
      for (let dc = 0; dc < w; dc++) if (line[c + dc]) return false;
    }
    return true;
  };

  return tiles.map(t => {
    const w = clampColSpan(t.id, t.colSpan, cols);
    const fullH = clampRowSpan(t.rowSpan);
    const h = t.min ? 1 : fullH; // stored span survives for restore
    let pr = 0, pc = 0, done = false;
    for (let r = 0; !done; r++) {
      for (let c = 0; c + w <= cols; c++) {
        if (fits(r, c, w, h)) { pr = r; pc = c; done = true; break; }
      }
      if (r > 1000) { done = true; } // guard against a degenerate span
    }
    for (let dr = 0; dr < h; dr++) {
      const line = row(pr + dr);
      for (let dc = 0; dc < w; dc++) line[pc + dc] = true;
    }
    const placed: StTile = { id: t.id, col: pc + 1, row: pr + 1, colSpan: w, rowSpan: fullH };
    if (t.min) placed.min = true;
    return placed;
  });
}

/* The notes tile carries the seeded note's id (see seedStDefaults) */
export function defaultLayout(noteId: string = DEFAULT_NOTE_ID): StTile[] {
  const seed: StTile[] = DEFAULT_TILES.map(type => {
    const m = META.get(type)!;
    const id = type === 'notes' ? `notes:${noteId}` : type;
    return { id, col: 0, row: 0, colSpan: m.defColSpan, rowSpan: m.defRowSpan };
  });
  return packLayout(seed, GRID_COLS);
}

export function presentTypes(tiles: StTile[]): Set<string> {
  return new Set(tiles.map(t => t.id));
}

/* Notes are always addable, through addTileInstance (see AddTilePicker) */
export function addableTypes(tiles: StTile[]): StTileType[] {
  const have = presentTypes(tiles);
  return ST_TILES.map(m => m.type).filter(t => t !== 'notes' && !have.has(t));
}

export function addTile(tiles: StTile[], type: StTileType, cols: number): StTile[] {
  return addTileInstance(tiles, type, type, cols);
}

export function addTileInstance(tiles: StTile[], type: StTileType, id: string, cols: number): StTile[] {
  if (!META.has(type) || presentTypes(tiles).has(id)) return tiles;
  const m = META.get(type)!;
  const w = clampColSpan(type, m.defColSpan, cols);
  const h = clampRowSpan(m.defRowSpan);
  const { col, row } = firstFreeSpot(tiles, w, h, cols);
  return [...tiles, { id, col, row, colSpan: w, rowSpan: h }];
}

/* The rest keep their anchors (no repack) */
export function removeTile(tiles: StTile[], id: string): StTile[] {
  const next = tiles.filter(t => t.id !== id);
  return next.length === tiles.length ? tiles : next;
}

/* While minimized its rows read as free, so restore re-checks and relocates if blocked */
export function toggleMinimize(tiles: StTile[], id: string, cols: number): StTile[] {
  const t = tiles.find(x => x.id === id);
  if (!t) return tiles;
  if (!t.min) return tiles.map(x => (x.id === id ? { ...x, min: true } : x));

  const { min, ...rest } = t;
  const restored = { ...rest, colSpan: Math.min(rest.colSpan, cols) };
  const others = tiles.map(x => (x.id === id ? restored : x));
  if (rectFits(others, id, t.col, t.row, restored.colSpan, t.rowSpan, cols)) {
    return others;
  }
  const { col, row } = firstFreeSpot(tiles.filter(x => x.id !== id), restored.colSpan, t.rowSpan, cols);
  return tiles.map(x => (x.id === id ? { ...restored, col, row } : x));
}

/* Returns the input unchanged when the target is occupied; the caller snaps back */
export function moveTile(tiles: StTile[], id: string, col: number, row: number, cols: number): StTile[] {
  const t = tiles.find(x => x.id === id);
  if (!t) return tiles;
  const c = Math.max(1, Math.min(Math.round(col), cols - t.colSpan + 1));
  const r = Math.max(1, Math.round(row));
  if (c === t.col && r === t.row) return tiles;
  if (!rectFits(tiles, id, c, r, t.colSpan, effRowSpan(t), cols)) return tiles;
  return tiles.map(x => x.id === id ? { ...x, col: c, row: r } : x);
}

/* Growth shrinks to clear neighbors: collisions clamp, never push */
export function resizeTile(tiles: StTile[], id: string, colSpan: number, rowSpan: number, cols: number): StTile[] {
  const t = tiles.find(x => x.id === id);
  if (!t) return tiles;
  const minW = minColSpanFor(id, cols);
  let w = clampColSpan(id, colSpan, cols);
  let h = clampRowSpan(rowSpan);
  while (w > minW && !rectFits(tiles, id, t.col, t.row, w, t.rowSpan, cols)) w--;
  while (h > 1 && !rectFits(tiles, id, t.col, t.row, w, h, cols)) h--;
  if (w === t.colSpan && h === t.rowSpan) return tiles;
  if (!rectFits(tiles, id, t.col, t.row, w, h, cols)) return tiles;
  return tiles.map(x => x.id === id ? { ...x, colSpan: w, rowSpan: h } : x);
}

export function layoutRows(tiles: StTile[]): number {
  return tiles.reduce((max, t) => Math.max(max, t.row - 1 + effRowSpan(t)), 0);
}

/* The 12→8 reflow; display-only */
export function reflowLayout(tiles: StTile[], cols: number): StTile[] {
  return packLayout(tiles, cols);
}
