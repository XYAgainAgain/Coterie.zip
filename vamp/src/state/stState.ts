import { computed, signal } from '@preact/signals';
import { doc, getDocFromServer, onSnapshot, runTransaction, type DocumentSnapshot } from 'firebase/firestore';
import { db, auth } from '../firebase';
import { debounce } from '../utils/debounce';
import { saveRetryDelay, stableJson, type KeyJson } from './charSync';
import {
  blankStState, coerceStState, shouldCommitStWrite, ST_GRID_VERSION, ST_SYNC_KEYS,
  stJson, stServerBaseline, stMigrationKeys, stDirtyKeys, stMergeKey, mergeStState,
  type StState, type StTile, type StNote, type StRollMode, type StSyncKey,
} from './stStateLogic';
import { defaultLayout, addTileInstance, removeTile, GRID_COLS } from './stCanvasLogic';
import type { InitiativeState } from './stInitiativeLogic';
import type { Clock } from './character';
import type { CustomTheme } from '../themes/customTheme';
import { showToast } from './toasts';
import { wStamp } from './writeStamp';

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

/* Per key, the last server-confirmed doc; a key whose local value differs is this device's unsent edit */
let stBaseline: KeyJson | null = null;
/* The last server-confirmed doc stores a key in an older format, so a push writes it back even when clean */
let stNeedsMigration = false;
/* One stale-version toast per load */
let warnedStale = false;
let stUnsub: (() => void) | null = null;
let stRetry: ReturnType<typeof setTimeout> | null = null;
let stRetryAttempt = 0;
/* True while a push is out; snapshots wait for its ack */
let pushing = false;
/* A snapshot that arrived while a push was out; applied after its ack, if it's newer than what the push read */
let heldSnap: { raw: Record<string, unknown> | null } | null = null;
let lastPush: Promise<void> = Promise.resolve();
/* The account that opened this load; reads, writes, and snapshots stop once another account signs in */
let stUid: string | null = null;
/* The load whose listener a permission error stopped, and the load that spent its one recovery */
let deniedGen = -1;
let recoveredGen = -1;
/* Notes open in an editor, whose drafts reach the store only on the editor's debounce */
const editingNotes = new Set<string>();

export function setStNoteEditing(id: string, editing: boolean): void {
  if (editing) editingNotes.add(id); else editingNotes.delete(id);
}

function errCode(err: unknown): string | undefined {
  return (err as { code?: string } | null)?.code;
}

function sameAccount(uid: string | null): boolean {
  return !!uid && auth.currentUser?.uid === uid;
}

function bound(gen: number): boolean {
  return gen === stLoadGen && sameAccount(stUid);
}

/* Server write times compared; true when unknown, since a merge with an older copy only flickers */
function newerWrite(a: Record<string, unknown> | null, b: Record<string, unknown> | null): boolean {
  const x = a?.updatedAt as { seconds?: number; nanoseconds?: number } | undefined;
  const y = b?.updatedAt as { seconds?: number; nanoseconds?: number } | undefined;
  if (typeof x?.seconds !== 'number' || typeof y?.seconds !== 'number') return true;
  return x.seconds !== y.seconds ? x.seconds > y.seconds : (x.nanoseconds ?? 0) > (y.nanoseconds ?? 0);
}

/* With the copy a push read, a held snapshot no newer than it is already covered by the ack */
function releaseHeld(readRaw: Record<string, unknown> | null): void {
  const held = heldSnap;
  heldSnap = null;
  if (held && (!readRaw || newerWrite(held.raw, readRaw))) applyRemote(held.raw);
}

function scheduleIfDirty(): void {
  const code = activeStCode.peek();
  if (!code || !stBaseline || stLoadedCode.peek() !== code) return;
  if (stNeedsMigration || stDirtyKeys(stState.peek(), stBaseline).length) scheduleWrite(code);
}

function setServerBaseline(raw: Record<string, unknown> | null): void {
  stBaseline = stServerBaseline(raw);
  stNeedsMigration = stMigrationKeys(raw).length > 0;
}

/* Clean keys take the remote value, dirty keys keep the local edit, and id-keyed lists merge per id */
function applyRemote(raw: Record<string, unknown> | null): void {
  if (!stBaseline) return;
  const base = stBaseline;
  const m = mergeStState(stState.peek(), coerceStState(raw), k => base[k], editingNotes);
  setServerBaseline(raw);
  if (raw) stDocExisted.value = true;
  if (m.changed) {
    stState.value = m.merged;
    scheduleIfDirty();
  }
}

/* Dirty keys only, each merged against the server copy inside a transaction, the same shape as the sheet's pushParent.
   Never queued offline: the online listener pushes instead. A permission error logs, and toasts only for a stale protocol. */
async function pushStState(job: PushJob): Promise<void> {
  const { code, gen } = job;
  /* A load or reset since the schedule leaves the captured state to send; otherwise the current one is newer */
  const current = gen === stLoadGen && !!stBaseline;
  const local = current ? stState.peek() : job.local;
  const atSend = current ? stBaseline! : job.atSend;
  const keys = new Set<StSyncKey>(stDirtyKeys(local, atSend));
  const { uid } = job;
  if (!sameAccount(uid) || (keys.size === 0 && !(current && stNeedsMigration))) return;
  const sent = stJson(local);
  const ref = stDoc(code);
  let after = local;
  let readRaw: Record<string, unknown> | null = null;
  pushing = true;
  try {
    await runTransaction(db, async (t) => {
      const snap = await t.get(ref);
      /* Retries rerun this, and the write would go out under whichever account is signed in */
      if (!sameAccount(uid)) throw Object.assign(new Error('account changed'), { code: 'aborted' });
      readRaw = snap.exists() ? snap.data() : null;
      const remote = coerceStState(readRaw);
      const remoteBase = stServerBaseline(readRaw);
      const migrate = new Set(stMigrationKeys(readRaw));
      const out: StState = { ...remote };
      const fields: Record<string, unknown> = {};
      for (const k of ST_SYNC_KEYS) {
        if (!keys.has(k) && !migrate.has(k)) continue;
        const v = stMergeKey(k, local[k], remote[k], atSend[k]);
        (out as unknown as Record<string, unknown>)[k] = v;
        if (migrate.has(k) || stableJson(v) !== remoteBase[k]) fields[k] = v;
      }
      after = out;
      if (Object.keys(fields).length === 0) return;
      /* JSON round-trip strips undefined keys, which Firestore rejects; update replaces each map whole */
      const stamp = { gridVersion: ST_GRID_VERSION, ownerUid: uid, ...wStamp() };
      if (readRaw) t.update(ref, { ...JSON.parse(JSON.stringify(fields)), ...stamp });
      else t.set(ref, { ...JSON.parse(JSON.stringify(out)), ...stamp });
    });
    stRetryAttempt = 0;
  } catch (err) {
    pushing = false;
    console.warn('[stState] write failed:', err);
    /* Nothing was written, so a snapshot held meanwhile applies as is */
    releaseHeld(null);
    if (gen !== stLoadGen || !sameAccount(uid)) return;
    if (errCode(err) === 'permission-denied') void warnIfStale(code, gen, uid);
    else if (!stRetry) {
      stRetry = setTimeout(() => { stRetry = null; scheduleIfDirty(); scheduleWrite.flush(); }, saveRetryDelay(stRetryAttempt++));
    }
    return;
  }
  pushing = false;
  if (gen !== stLoadGen) { releaseHeld(null); return; }
  ackPush(after, sent, atSend);
  /* The push wrote back any key the doc it read stored in an older format */
  stNeedsMigration = false;
  releaseHeld(readRaw);
  if (stDirtyKeys(stState.peek(), stBaseline!).length) scheduleWrite(code);
}

/* A refusal while this account holds the seat means the rules expect a newer write protocol, or the doc's ownerUid isn't this Storyteller's */
async function warnIfStale(code: string, gen: number, uid: string): Promise<void> {
  if (warnedStale) return;
  try {
    const seat = await getDocFromServer(doc(db, 'coteries', code));
    if (gen !== stLoadGen || warnedStale || !sameAccount(uid) || seat.data()?.storytellerUid !== uid) return;
  } catch {
    return;
  }
  warnedStale = true;
  showToast("This dashboard is out of date, so the server refused its changes. Reload to get the latest Vamp.", 'error');
}

/* Keys whose baseline moved since the send are left to the newer snapshot; the rest merge the written copy against
   what was sent, so an edit made meanwhile survives */
function ackPush(after: StState, sent: KeyJson, atSend: KeyJson): void {
  const base = stBaseline;
  if (!base) return;
  const settled = (k: StSyncKey) => base[k] === atSend[k];
  const m = mergeStState(stState.peek(), after, k => (settled(k) ? sent[k] : undefined), editingNotes);
  const afterJson = stJson(after);
  const next: KeyJson = { ...base };
  for (const k of ST_SYNC_KEYS) if (settled(k)) next[k] = afterJson[k];
  stBaseline = next;
  if (m.changed) stState.value = m.merged;
}

interface PushJob { code: string; gen: number; uid: string; local: StState; atSend: KeyJson }

/* The guard runs at schedule time, so a flush right before a reset or a Coterie switch still sends that dashboard's edits.
   Pushes run one at a time. */
function writeStState(code: string): void {
  if (!stUid) return;
  /* Another account's session would write these edits under its uid */
  if (!sameAccount(stUid)) { resetStState(); return; }
  if (!navigator.onLine) return;
  if (!shouldCommitStWrite(code, activeStCode.value) || stLoadedCode.value !== code || !stBaseline) return;
  const job: PushJob = { code, gen: stLoadGen, uid: stUid, local: stState.peek(), atSend: stBaseline };
  lastPush = lastPush.then(() => pushStState(job));
}

const scheduleWrite = debounce((code: string) => { writeStState(code); }, 3000);

/* Bumped per load and per reset, so only the newest load's read publishes */
let stLoadGen = 0;

function stopStListener(): void {
  stUnsub?.();
  stUnsub = null;
  heldSnap = null;
  if (stRetry) { clearTimeout(stRetry); stRetry = null; }
  stRetryAttempt = 0;
}

/* Server-confirmed snapshots only: cache reads and local echoes can't move the baseline */
function attachStListener(code: string, gen: number, retried = false): void {
  stUnsub = onSnapshot(stDoc(code), { includeMetadataChanges: true }, snap => {
    if (!bound(gen) || snap.metadata.fromCache || snap.metadata.hasPendingWrites) return;
    const raw = snap.exists() ? snap.data() : null;
    if (pushing) { heldSnap = { raw }; return; }
    applyRemote(raw);
  }, err => {
    if (gen !== stLoadGen) return;
    stUnsub = null;
    console.warn('[stState] listener failed:', err);
    if (errCode(err) === 'permission-denied') {
      deniedGen = gen;
      void recoverStListener();
    } else if (!retried) {
      setTimeout(() => { if (gen === stLoadGen) attachStListener(code, gen, true); }, 30_000);
    }
  });
}

/* Denied while seated means a doc whose ownerUid isn't this Storyteller's: delete it unread, then re-read, since another device on this account may have seeded it.
   A transaction fails offline, where deleteDoc would queue and hang. */
async function guardedRead(code: string, gen: number): Promise<DocumentSnapshot> {
  try {
    return await getDocFromServer(stDoc(code));
  } catch (err) {
    if (errCode(err) !== 'permission-denied' || !bound(gen)) throw err;
    await runTransaction(db, async t => {
      if (!bound(gen)) throw err;
      t.delete(stDoc(code));
    }).catch(() => {});
    if (!bound(gen)) throw err;
    return getDocFromServer(stDoc(code));
  }
}

/* A step-down and quick re-claim denies the listener without the dashboard seeing the vacancy, so it re-reads once per load, while this account holds the seat */
export async function recoverStListener(): Promise<void> {
  const gen = stLoadGen;
  const code = activeStCode.peek();
  if (!code || deniedGen !== gen || recoveredGen === gen || stLoadedCode.peek() !== code || !bound(gen)) return;
  try {
    const seat = await getDocFromServer(doc(db, 'coteries', code));
    if (!bound(gen) || deniedGen !== gen || recoveredGen === gen || seat.data()?.storytellerUid !== stUid) return;
    recoveredGen = gen;
    const snap = await guardedRead(code, gen);
    if (!bound(gen) || stUnsub) return;
    const raw = snap.exists() ? snap.data() : null;
    if (pushing) heldSnap = { raw }; else applyRemote(raw);
    deniedGen = -1;
    attachStListener(code, gen);
  } catch (err) {
    console.warn('[stState] listener recovery failed:', err);
  }
}

/* Read right after starting loadStState, it names that load */
export function stLoadGeneration(): number {
  return stLoadGen;
}

/* A missing doc yields a blank canvas; a failed read blocks every write. Sets the guard code before any await. */
export async function loadStState(rawCode: string): Promise<'loaded' | 'denied' | 'failed'> {
  const code = rawCode.trim().toUpperCase();
  scheduleWrite.flush();
  const gen = ++stLoadGen;
  stopStListener();
  stUid = auth.currentUser?.uid ?? null;
  activeStCode.value = code;
  stLoadedCode.value = null;
  let loaded = blankStState();
  let raw: Record<string, unknown> | null = null;
  let existed = false;
  let result: 'loaded' | 'denied' | 'failed' = 'loaded';
  /* Server-confirmed only: a cached copy as the baseline would let the first push erase newer server edits */
  try {
    const snap = await guardedRead(code, gen);
    existed = snap.exists();
    if (existed) {
      raw = snap.data() ?? null;
      loaded = coerceStState(raw);
    }
  } catch (err) {
    console.warn('[stState] read failed:', err);
    result = (err as { code?: string })?.code === 'permission-denied' ? 'denied' : 'failed';
  }
  if (result === 'loaded' && gen === stLoadGen && !sameAccount(stUid)) {
    result = 'failed';
    loaded = blankStState();
    existed = false;
  }
  if (gen === stLoadGen) {
    stState.value = loaded;
    stDocExisted.value = existed;
    stLoadedCode.value = result === 'loaded' ? code : null;
    if (result === 'loaded') {
      setServerBaseline(raw);
      warnedStale = false;
      attachStListener(code, gen);
    }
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

/* Resolves once every push started so far has settled */
export function flushStState(): Promise<void> {
  scheduleWrite.flush();
  return lastPush;
}

/* With a generation, resets only while that load is the newest, so an outgoing page can't blank a newer one */
export function resetStState(gen?: number): void {
  if (gen !== undefined && gen !== stLoadGen) return;
  stLoadGen++;
  scheduleWrite.cancel();
  stopStListener();
  stBaseline = null;
  stNeedsMigration = false;
  stUid = null;
  activeStCode.value = null;
  stState.value = blankStState();
  stDocExisted.value = false;
  stLoadedCode.value = null;
}

/* Unmount cleanup never runs on tab close, so pagehide flushes the 3s debounce (as persistence.ts does) */
window.addEventListener('pagehide', () => { void flushStState(); });
window.addEventListener('online', () => { scheduleIfDirty(); });
