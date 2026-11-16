import { signal } from '@preact/signals';
import { doc, getDoc, setDoc, serverTimestamp } from 'firebase/firestore';
import { db, auth } from '../firebase';
import { debounce } from '../utils/debounce';
import { showToast } from './toasts';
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

/* Tells a first-ever visit (seed) from a deliberately emptied canvas */
export const stDocExisted = signal(false);

/* A transient read failure must not seed or save: merge writes replace layout, notes, clocks,
   and initiative wholesale. A denied read stays a usable blank. */
let readFailed = false;

function stDoc(code: string) {
  return doc(db, 'stState', code);
}

/* A permission error (rules pending, ST status lost) must not crash or toast */
async function writeStState(code: string): Promise<void> {
  if (!auth.currentUser?.uid) return;
  if (!shouldCommitStWrite(code, activeStCode.value) || readFailed) return;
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

/* A missing doc or denied read yields a blank canvas. Sets the guard code before any await. */
export async function loadStState(rawCode: string): Promise<StState> {
  const code = rawCode.trim().toUpperCase();
  activeStCode.value = code;
  readFailed = false;
  let loaded = blankStState();
  let existed = false;
  let failed = false;
  try {
    const snap = await getDoc(stDoc(code));
    existed = snap.exists();
    if (existed) loaded = coerceStState(snap.data());
  } catch (err) {
    console.warn('[stState] read failed:', err);
    failed = (err as { code?: string })?.code !== 'permission-denied';
  }
  if (activeStCode.value === code) {
    stState.value = loaded;
    stDocExisted.value = existed;
    readFailed = failed;
    if (failed) showToast("Couldn't load your Storyteller dashboard. Changes won't save until you reload.", 'error');
  }
  return loaded;
}

export function setStLayout(layout: StTile[]): void {
  stState.value = { ...stState.value, layout };
  const code = activeStCode.value;
  if (code) scheduleWrite(code);
}

function commit(next: StState): void {
  stState.value = next;
  const code = activeStCode.value;
  if (code) scheduleWrite(code);
}

export function seedStDefaults(): void {
  const cur = stState.value;
  if (cur.layout.length > 0 || readFailed) return;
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
  stState.value = { ...stState.value, theme };
  const code = activeStCode.value;
  if (code) scheduleWrite(code);
}

/* No-op when no theme is set; mirrors patchCustomTheme */
export function patchStTheme(patch: Partial<CustomTheme>): void {
  const current = stState.value.theme;
  if (!current) return;
  stState.value = { ...stState.value, theme: { ...current, ...patch } };
  const code = activeStCode.value;
  if (code) scheduleWrite(code);
}

export function flushStState(): void {
  scheduleWrite.flush();
}

export function resetStState(): void {
  scheduleWrite.cancel();
  activeStCode.value = null;
  stState.value = blankStState();
  stDocExisted.value = false;
  readFailed = false;
}

/* Unmount cleanup never runs on tab close, so pagehide flushes the 3s debounce (as persistence.ts does) */
window.addEventListener('pagehide', () => { flushStState(); });
