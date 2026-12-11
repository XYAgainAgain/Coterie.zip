/* Pure core for Initiative: PCs roll, NPCs and hazards act between them per TPR */

/* TPR isn't stored: it's the count of this opponent's entries in `turns` */
export interface OpponentEntry {
  id: string;
  name: string;
  color: number;
}

/* Clamps below every PC, so a PC who joins later still lands above the bottom opponents */
export const BOTTOM_SLOT = 1000;

/* `slot` = PC rows above it; array order breaks same-slot ties and fixes each entry's T-number */
export interface TurnEntry {
  id: string;
  opponentId: string;
  slot: number;
}

/* `current` (a LadderRow.key) follows its combatant through reorders; `turn` is the index fallback. `round` starts at 1. */
export interface InitiativeState {
  opponents: OpponentEntry[];
  turns: TurnEntry[];
  turn: number;
  round: number;
  current?: string;
}

/* `initiative` null = unset; `accent` null = no custom theme, so the row takes a neutral accent */
export interface PcLadderInput {
  characterId: string;
  name: string;
  initiative: number | null;
  portraitUrl?: string | null;
  accent?: string | null;
}

/* `rawName` is the opponent's name as typed, for the edit field; `baseName` is the trimmed display form */
export type LadderRow =
  | { kind: 'pc'; key: string; characterId: string; name: string; initiative: number | null; portraitUrl: string | null; accent: string | null }
  | { kind: 'npc'; key: string; turnId: string; opponentId: string; name: string; rawName: string; baseName: string; badge: string; tpr: number; color: string };

export const MAX_TPR = 20;

/* 1–MAX_TPR; junk floors to 1 */
export function clampTpr(tpr: unknown): number {
  const n = typeof tpr === 'number' && Number.isFinite(tpr) ? Math.trunc(tpr) : 1;
  return Math.max(1, Math.min(MAX_TPR, n || 1));
}

export function blankInitiative(): InitiativeState {
  return { opponents: [], turns: [], turn: 0, round: 1 };
}

function toInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object';
}

/* Golden-angle hues stay separated at any count; fixed lightness and chroma keep them readable on every theme */
const HUE_SEED = 25;
const GOLDEN_ANGLE = 137.508;
export function opponentColor(index: number): string {
  const hue = ((HUE_SEED + index * GOLDEN_ANGLE) % 360 + 360) % 360;
  return `oklch(0.72 0.14 ${hue.toFixed(1)})`;
}

/* Smallest unused index, so colors get reused after a removal */
function nextColorIndex(opponents: OpponentEntry[]): number {
  const used = new Set(opponents.map(o => o.color));
  let i = 0;
  while (used.has(i)) i++;
  return i;
}

/* 0 → A, 25 → Z, 26 → AA */
function suffixLetter(i: number): string {
  let out = '';
  i += 1;
  while (i > 0) {
    const rem = (i - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    i = Math.floor((i - 1) / 26);
  }
  return out;
}

/* Opponent id → ' A', ' B', …; empty for unique names. Case-insensitive, letters in array order. */
function suffixes(opponents: OpponentEntry[]): Map<string, string> {
  const groups = new Map<string, string[]>();
  for (const o of opponents) {
    const key = (o.name.trim() || 'Opponent').toLowerCase();
    const ids = groups.get(key);
    if (ids) ids.push(o.id);
    else groups.set(key, [o.id]);
  }
  const out = new Map<string, string>();
  for (const ids of groups.values()) {
    if (ids.length < 2) { out.set(ids[0], ''); continue; }
    ids.forEach((id, i) => out.set(id, ` ${suffixLetter(i)}`));
  }
  return out;
}

/* Highest first, unset last; stable, so ties keep roster order */
function sortPcs(pcs: PcLadderInput[]): PcLadderInput[] {
  return pcs
    .map((p, i) => [p, i] as const)
    .sort((a, b) => {
      const av = a[0].initiative, bv = b[0].initiative;
      if (av === null && bv === null) return a[1] - b[1];
      if (av === null) return 1;
      if (bv === null) return -1;
      return bv - av || a[1] - b[1];
    })
    .map(([p]) => p);
}

/* Slots clamp to the live PC count. T1..TN number in ladder order, suppressed for single-turn opponents. */
export function mergeLadder(pcs: PcLadderInput[], state: InitiativeState): LadderRow[] {
  const sorted = sortPcs(pcs);
  const oppById = new Map(state.opponents.map(o => [o.id, o] as const));
  const suffix = suffixes(state.opponents);
  const totals = new Map<string, number>();
  for (const t of state.turns) totals.set(t.opponentId, (totals.get(t.opponentId) ?? 0) + 1);
  const ordinals = new Map<string, number>();
  const clampedSlot = (t: TurnEntry) => Math.max(0, Math.min(t.slot, sorted.length));
  const rows: LadderRow[] = [];
  for (let i = 0; i <= sorted.length; i++) {
    for (const t of state.turns) {
      if (clampedSlot(t) !== i) continue;
      const opp = oppById.get(t.opponentId);
      if (!opp) continue;
      const ord = (ordinals.get(opp.id) ?? 0) + 1;
      ordinals.set(opp.id, ord);
      const total = totals.get(opp.id) ?? 1;
      const baseName = opp.name.trim() || 'Opponent';
      const letter = (suffix.get(opp.id) ?? '').trim();
      const turn = total > 1 ? `T${ord}` : '';
      const badge = [letter, turn].filter(Boolean).join(' · ');
      const display = baseName + (letter ? ` ${letter}` : '') + (turn ? ` (${turn})` : '');
      rows.push({
        kind: 'npc', key: `npc:${t.id}`, turnId: t.id, opponentId: opp.id,
        name: display, rawName: opp.name, baseName, badge, tpr: total, color: opponentColor(opp.color),
      });
    }
    if (i < sorted.length) {
      const p = sorted[i];
      rows.push({ kind: 'pc', key: `pc:${p.characterId}`, characterId: p.characterId, name: p.name, initiative: p.initiative, portraitUrl: p.portraitUrl ?? null, accent: p.accent ?? null });
    }
  }
  return rows;
}

export function addOpponent(state: InitiativeState, name: string, tpr: number): InitiativeState {
  const id = crypto.randomUUID();
  const count = clampTpr(tpr);
  const slot = BOTTOM_SLOT;
  const opponent: OpponentEntry = { id, name: name.trim(), color: nextColorIndex(state.opponents) };
  const turns: TurnEntry[] = Array.from({ length: count }, () => ({ id: crypto.randomUUID(), opponentId: id, slot }));
  return { ...state, opponents: [...state.opponents, opponent], turns: [...state.turns, ...turns] };
}

export function renameOpponent(state: InitiativeState, id: string, name: string): InitiativeState {
  return { ...state, opponents: state.opponents.map(o => (o.id === id ? { ...o, name } : o)) };
}

/* Surviving turns keep slot and order; growth appends at the bottom, shrink drops the highest T-numbers */
export function setOpponentTpr(state: InitiativeState, id: string, tpr: number): InitiativeState {
  const count = clampTpr(tpr);
  const mine = state.turns.filter(t => t.opponentId === id);
  if (!mine.length || mine.length === count) return state;
  if (count < mine.length) {
    const keep = new Set(mine.slice(0, count).map(t => t.id));
    return { ...state, turns: state.turns.filter(t => t.opponentId !== id || keep.has(t.id)) };
  }
  const added: TurnEntry[] = Array.from({ length: count - mine.length }, () => ({ id: crypto.randomUUID(), opponentId: id, slot: BOTTOM_SLOT }));
  return { ...state, turns: [...state.turns, ...added] };
}

export function removeOpponent(state: InitiativeState, id: string): InitiativeState {
  const opponents = state.opponents.filter(o => o.id !== id);
  if (opponents.length === state.opponents.length) return state;
  return { ...state, opponents, turns: state.turns.filter(t => t.opponentId !== id) };
}

/* Only the moved entry gets a new slot; the rest keep theirs, since a slot clamped by a missing PC must survive its return */
export function setTurnPosition(state: InitiativeState, pcs: PcLadderInput[], turnId: string, insertIndex: number): InitiativeState {
  const merged = mergeLadder(pcs, state);
  const draggedIdx = merged.findIndex(r => r.kind === 'npc' && r.turnId === turnId);
  if (draggedIdx < 0) return state;
  const dragged = merged[draggedIdx];
  const without = merged.filter((_, i) => i !== draggedIdx);
  const at = Math.max(0, Math.min(Math.trunc(insertIndex), without.length));
  without.splice(at, 0, dragged);

  const byId = new Map(state.turns.map(t => [t.id, t] as const));
  let pcsBefore = 0;
  const turns: TurnEntry[] = [];
  for (const row of without) {
    if (row.kind === 'pc') { pcsBefore++; continue; }
    const t = byId.get(row.turnId);
    if (!t) continue;
    turns.push(t.id === turnId ? { ...t, slot: pcsBefore >= pcs.length ? BOTTOM_SLOT : pcsBefore } : t);
  }
  return { ...state, turns };
}

/* The `current` row when it still exists, else `turn` clamped. `keys`: merged row keys in order. */
export function resolveTurn(state: InitiativeState, count: number, keys?: string[]): number {
  if (keys && state.current) {
    const i = keys.indexOf(state.current);
    if (i >= 0) return i;
  }
  return count > 0 ? Math.max(0, Math.min(state.turn, count - 1)) : 0;
}

function withCurrent(state: InitiativeState, key: string | undefined): InitiativeState {
  const { current: _drop, ...rest } = state;
  return key ? { ...rest, current: key } : rest;
}

/* Wrapping past the last row starts a new round */
export function nextTurn(state: InitiativeState, count: number, keys?: string[]): InitiativeState {
  if (count <= 0) return state;
  const nt = resolveTurn(state, count, keys) + 1;
  if (nt >= count) return withCurrent({ ...state, turn: 0, round: state.round + 1 }, keys?.[0]);
  return withCurrent({ ...state, turn: nt }, keys?.[nt]);
}

/* Wrapping before the first row rewinds the round, floored at 1 */
export function prevTurn(state: InitiativeState, count: number, keys?: string[]): InitiativeState {
  if (count <= 0) return state;
  const pt = resolveTurn(state, count, keys) - 1;
  if (pt < 0) return withCurrent({ ...state, turn: count - 1, round: Math.max(1, state.round - 1) }, keys?.[count - 1]);
  return withCurrent({ ...state, turn: pt }, keys?.[pt]);
}

/* The highlighted combatant stays highlighted; if it was removed, the row now at its old index is */
export function keepCurrent(prev: InitiativeState, next: InitiativeState, pcs: PcLadderInput[]): InitiativeState {
  const before = mergeLadder(pcs, prev);
  if (!before.length) return next;
  const idx = resolveTurn(prev, before.length, before.map(r => r.key));
  const key = before[idx].key;
  const after = mergeLadder(pcs, next);
  if (!after.length) return withCurrent({ ...next, turn: 0 }, undefined);
  let at = after.findIndex(r => r.key === key);
  if (at < 0) at = Math.min(idx, after.length - 1);
  return withCurrent({ ...next, turn: at }, after[at].key);
}

/* Ids from opponent and ordinal, so every device and re-read derives the same turns and a merge by id keeps one copy */
function derivedTurnId(opponentId: string, ordinal: number): string {
  return `${opponentId}#${ordinal}`;
}

/* A partial doc can't hide an opponent: any with no turns gets a bottom-slot entry */
function ensureTurns(opponents: OpponentEntry[], turns: TurnEntry[]): TurnEntry[] {
  const have = new Set(turns.map(t => t.opponentId));
  const patched = [...turns];
  for (const o of opponents) {
    if (!have.has(o.id)) patched.push({ id: derivedTurnId(o.id, 0), opponentId: o.id, slot: BOTTOM_SLOT });
  }
  return patched;
}

/* True for the pre-turn-entry model, which coerceInitiative migrates */
export function legacyInitiative(raw: unknown): boolean {
  return isObj(raw) && !Array.isArray(raw) && !Array.isArray(raw.opponents)
    && (Array.isArray(raw.npcs) || Array.isArray(raw.entries));
}

export function coerceInitiative(raw: unknown): InitiativeState {
  if (!isObj(raw) || Array.isArray(raw)) return blankInitiative();
  const r = raw;
  const turn = Math.max(0, toInt(r.turn, 0));
  const round = Math.max(1, toInt(r.round, 1));
  const current = typeof r.current === 'string' && r.current ? r.current : undefined;

  /* Current shape; drops id-less and orphaned rows, and each opponent's turns past MAX_TPR */
  if (Array.isArray(r.opponents)) {
    const opponents: OpponentEntry[] = r.opponents
      .filter(isObj)
      .map((o, i) => ({
        id: typeof o.id === 'string' ? o.id : '',
        name: typeof o.name === 'string' ? o.name : '',
        color: Math.max(0, toInt(o.color, i)),
      }))
      .filter(o => o.id !== '');
    const validIds = new Set(opponents.map(o => o.id));
    const rawTurns = Array.isArray(r.turns) ? r.turns : [];
    const perOpp = new Map<string, number>();
    const turns: TurnEntry[] = rawTurns
      .filter(isObj)
      .map(t => ({
        id: typeof t.id === 'string' ? t.id : '',
        opponentId: typeof t.opponentId === 'string' ? t.opponentId : '',
        slot: Math.max(0, toInt(t.slot, 0)),
      }))
      .filter(t => t.id !== '' && validIds.has(t.opponentId))
      .filter(t => {
        const n = (perOpp.get(t.opponentId) ?? 0) + 1;
        perOpp.set(t.opponentId, n);
        return n <= MAX_TPR;
      });
    return withCurrent({ opponents, turns: ensureTurns(opponents, turns), turn, round }, current);
  }

  /* Pre-turn-entry {npcs} model: each NPC's `tpr` entries sit at its old slot */
  if (Array.isArray(r.npcs)) {
    const opponents: OpponentEntry[] = [];
    const turns: TurnEntry[] = [];
    r.npcs
      .filter(isObj)
      .forEach((n, i) => {
        const id = typeof n.id === 'string' ? n.id : '';
        if (!id) return;
        const count = clampTpr(n.tpr);
        const slot = Math.max(0, toInt(n.slot, 0));
        opponents.push({ id, name: typeof n.name === 'string' ? n.name : '', color: i });
        for (let k = 0; k < count; k++) turns.push({ id: derivedTurnId(id, k), opponentId: id, slot });
      });
    return { opponents, turns, turn, round };
  }

  /* Oldest {entries} model: one single-turn opponent per entry */
  if (Array.isArray(r.entries)) {
    const opponents: OpponentEntry[] = [];
    const turns: TurnEntry[] = [];
    r.entries
      .filter(isObj)
      .forEach((e, i) => {
        const id = typeof e.id === 'string' ? e.id : '';
        if (!id) return;
        opponents.push({ id, name: typeof e.name === 'string' ? e.name : '', color: i });
        turns.push({ id: derivedTurnId(id, 0), opponentId: id, slot: 0 });
      });
    return { opponents, turns, turn, round };
  }

  return { opponents: [], turns: [], turn, round };
}
