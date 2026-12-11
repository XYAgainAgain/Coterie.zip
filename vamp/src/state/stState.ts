import { computed, signal } from '@preact/signals';
import { doc, getDoc, setDoc, serverTimestamp } from 'firebase/firestore';
import { db, auth } from '../firebase';
import { debounce } from '../utils/debounce';
import {
  blankStState, coerceStState, shouldCommitStWrite, ST_GRID_VERSION,
  type StState, type StTile, type StNote, type StRollMode,
} from './stStateLogic';
import { defaultLayout, addTileInstance, removeTile, GRID_COLS } from './stCanvasLogic';
import type { InitiativeState } from './stInitiativeLogic';
import type { Clock } from './character';
import type { CustomTheme } from '../themes/customTheme';

export { blankStState, type StState, type StTile };

/* Guards debounced writes against a Coterie switch */
export const activeStCode = signal<string | null>(null);
export const stState = signal<StState>(blankStState());

/* Lets the global header show the ST controls without parsing the URL; StDashboard owns it */
export const stDashboardActive = signal(false);

/* The code whose shared Coterie context the dashboard holds; null while it re-acquires or is closed */
export const stLiveCode = signal<string | null>(null);

/* Tells a first-ever visit (seed) from a deliberately emptied canvas */
export const stDocExisted = signal(false);

/* Set only by a successful read for the current load: merge writes replace layout, notes, clocks,
   and initiative wholesale, so an edit or save before the read lands would erase the real doc. */
const stLoadedCode = signal<string | null>(null);

/* Private edits and writes are open only once this load's read has landed */
export const stReady = computed(() => activeStCode.value !== null && stLoadedCode.value === activeStCode.value);

function stDoc(code: string) {
  return doc(db, 'stState', code);
}

/* A permission error (rules pending, ST status lost) must not crash or toast */
async function writeStState(code: string): Promise<void> {
  if (!auth.currentUser?.uid) return;
  if (!shouldCommitStWrite(code, activeStCode.value) || stLoadedCode.value !== code) return;
  const { layout, notes, initiative, clocks, theme, stRollMode } = stState.value;
  /* JSON round-trip strips undefined theme keys, which setDoc rejects */
  const themePayload = theme ? JSON.parse(JSON.stringify(theme)) : null;
  try {
    await setDoc(stDoc(code), { layout, notes, initiative, clocks, theme: themePayload, stRollMode, gridVersion: ST_GRID_VERSION, updatedAt: serverTimestamp() }, { merge: true });
  } catch (err) {
    /* Denial is an expected state, so log instead of toasting */
    console.warn('[stState] write failed:', err);
  }
}

const scheduleWrite = debounce((code: string) => { void writeStState(code); }, 3000);

/* Bumped per load and per reset, so only the newest load's read publishes */
let stLoadGen = 0;

/* Read right after starting loadStState, it names that load */
export function stLoadGeneration(): number {
  return stLoadGen;
}

/* A missing doc yields a blank canvas; a failed read blocks every write. Sets the guard code before any await. */
export async function loadStState(rawCode: string): Promise<'loaded' | 'denied' | 'failed'> {
  const code = rawCode.trim().toUpperCase();
  const gen = ++stLoadGen;
  scheduleWrite.flush();
  activeStCode.value = code;
  stLoadedCode.value = null;
  let loaded = blankStState();
  let existed = false;
  let result: 'loaded' | 'denied' | 'failed' = 'loaded';
  try {
    const snap = await getDoc(stDoc(code));
    existed = snap.exists();
    if (existed) loaded = coerceStState(snap.data());
  } catch (err) {
    console.warn('[stState] read failed:', err);
    result = (err as { code?: string })?.code === 'permission-denied' ? 'denied' : 'failed';
  }
  if (gen === stLoadGen) {
    stState.value = loaded;
    stDocExisted.value = existed;
    stLoadedCode.value = result === 'loaded' ? code : null;
  }
  return result;
}

export function setStLayout(layout: StTile[]): void {
  if (!stReady.peek()) return;
  const cur = stState.value.layout;
  if (layout === cur || JSON.stringify(layout) === JSON.stringify(cur)) return;
  stState.value = { ...stState.value, layout };
  const code = activeStCode.value;
  if (code) scheduleWrite(code);
}

function commit(next: StState): void {
  if (!stReady.peek()) return;
  stState.value = next;
  const code = activeStCode.value;
  if (code) scheduleWrite(code);
}

export function seedStDefaults(): void {
  const cur = stState.value;
  if (cur.layout.length > 0 || !stReady.peek()) return;
  const noteId = cur.notes[0]?.id ?? crypto.randomUUID();
  const notes: StNote[] = cur.notes.length ? cur.notes : [{ id: noteId, text: '' }];
  commit({ ...cur, notes, layout: defaultLayout(noteId) });
}

export function updateStNote(id: string, text: string): void {
  commit({ ...stState.value, notes: stState.value.notes.map(n => (n.id === id ? { ...n, text } : n)) });
}

/* Returns the new note id so the caller can open its editor */
export function addStNote(): string {
  const id = crypto.randomUUID();
  const cur = stState.value;
  commit({
    ...cur,
    notes: [...cur.notes, { id, text: '' }],
    layout: addTileInstance(cur.layout, 'notes', `notes:${id}`, GRID_COLS),
  });
  return id;
}

export function removeStNote(id: string): void {
  const cur = stState.value;
  commit({
    ...cur,
    notes: cur.notes.filter(n => n.id !== id),
    layout: removeTile(cur.layout, `notes:${id}`),
  });
}

export function closeNoteTile(id: string): void {
  const cur = stState.value;
  commit({ ...cur, layout: removeTile(cur.layout, `notes:${id}`) });
}

export function reopenNoteTile(id: string): void {
  const cur = stState.value;
  commit({ ...cur, layout: addTileInstance(cur.layout, 'notes', `notes:${id}`, GRID_COLS) });
}

export function setStInitiative(initiative: InitiativeState): void {
  commit({ ...stState.value, initiative });
}

export function setStClocks(clocks: Clock[]): void {
  commit({ ...stState.value, clocks });
}

export function setStRollMode(mode: StRollMode): void {
  commit({ ...stState.value, stRollMode: mode });
}

/* Mirrors character.setCustomTheme */
export function setStTheme(theme: CustomTheme | null): void {
  if (!stReady.peek()) return;
  stState.value = { ...stState.value, theme };
  const code = activeStCode.value;
  if (code) scheduleWrite(code);
}

/* No-op when no theme is set; mirrors patchCustomTheme */
export function patchStTheme(patch: Partial<CustomTheme>): void {
  const current = stState.value.theme;
  if (!current || !stReady.peek()) return;
  stState.value = { ...stState.value, theme: { ...current, ...patch } };
  const code = activeStCode.value;
  if (code) scheduleWrite(code);
}

export function flushStState(): void {
  scheduleWrite.flush();
}

/* With a generation, resets only while that load is the newest, so an outgoing page can't blank a newer one */
export function resetStState(gen?: number): void {
  if (gen !== undefined && gen !== stLoadGen) return;
  stLoadGen++;
  scheduleWrite.cancel();
  activeStCode.value = null;
  stState.value = blankStState();
  stDocExisted.value = false;
  stLoadedCode.value = null;
}

/* Unmount cleanup never runs on tab close, so pagehide flushes the 3s debounce (as persistence.ts does) */
window.addEventListener('pagehide', () => { flushStState(); });
