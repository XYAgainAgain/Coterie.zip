import { signal, effect, batch } from '@preact/signals';
import {
  collection, doc, getDoc, getDocs, getDocFromServer, setDoc, deleteField,
  query, where, serverTimestamp, onSnapshot, runTransaction, Timestamp, type DocumentSnapshot, type Transaction,
} from 'firebase/firestore';
import { route } from 'preact-router';
import { db, auth, linkedEmail } from '../firebase';
import { character, type CharacterState, type Note, BLANK_CHARACTER, maxHPFor, moveItem, removeQtyFromItem, receiveItems, freeContainerChildren } from './character';
import { consentMatchesSt, type StRosterEntry, type StRosterVitals } from './stRosterLogic';
import { normalizeHex } from '../themes/customTheme';
import { collectSubtree, isDescendant, isContainerItem } from '../data/itemTree';
import { activeStConsent, activeStDeclined, kickVoteFields, declineKey, claimKey, consentOf, sameClaim, type StConsent } from './storyteller';
import { stDashboardActive } from './stState';
import { wStamp, consentStamp, warnIfStaleBuild, isDenied, isMemberOf, STALE_BUILD_MSG } from './writeStamp';
import type { Item, ItemType, Gift } from '../data/types';
import { isEquippableType, STASH_ID, HAVEN_ID } from '../data/itemTags';
import { giftDisplayName, pickVerb, giftRecipientToast } from '../data/gifts';
import { forceToast } from './toasts';
import { coterieState, masqueradeClock, blankCoterie, coterieDirtyFields, clearCoterieDirty, masqueradeDirty, mergeCoterieStats, changedCoterieStats, settleCoterieStats, pinStats, ROSTER_MAX, ROSTER_FULL_MSG, type CoterieOwnedField } from './coterie';
import type { CoterieState, CoterieMember } from './coterie';
import { buildMemberSummary, memberSummaryEqual } from './memberSummary';
import type { Clock } from './character';
import type { RollLogEntry } from '../dice/types';
import { flushRollOutcome } from '../dice/rollOutcome';
import { idbGet, idbPut, idbDelete, idbGetAll, idbUpdate, onIdbChange } from './idb';
import { showToast } from './toasts';
import { firestoreSafe } from './firestoreSafe';
import { smartQuotes } from '../utils/smartQuotes';
import {
  stableJson, parentJson, dirtyKeys, notesDirty, isPending, mergeRemote, mergeRemoteNotes, ackPush, ackCommit, ackItemsKey, mergeKey,
  migrateSyncMeta, saveRetryDelay, adoptLegacy, onceTimer, parentNotesChoice, NOTES_KEY, type KeyJson, type SyncMeta, type RemoteMerge,
} from './charSync';

const MAX_CHARACTERS_ANON = 2;
const MAX_CHARACTERS_LINKED = 12;

export function maxCharacters(): number {
  return (auth.currentUser?.email || linkedEmail.value) ? MAX_CHARACTERS_LINKED : MAX_CHARACTERS_ANON;
}

export function generateNameSlug(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    || 'unnamed';
}

/* 'st' is reserved: /vamp/{code}/st is the Storyteller dashboard route. */
function dedupeSlug(slug: string, ownCharacterId: string, members: Array<{ slug?: string; characterId?: string }>): string {
  const taken = new Set<string | undefined>(['st']);
  for (const m of members) {
    if (m.characterId !== ownCharacterId && m.slug) taken.add(m.slug);
  }
  if (!taken.has(slug)) return slug;
  for (let i = 2; i <= 99; i++) {
    const candidate = `${slug}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${slug}-${Date.now()}`;
}

export interface CharacterSummary {
  id: string;
  name: string;
  playbook: string;
  ageBracket: string;
  bp: number;
  portraitUrl: string | null;
}

/* One row per character: the state plus its cloud-confirmed baselines, written together */
interface IDBCharacterRecord extends CharacterState, SyncMeta {
  id: string;
  ownerId: string;
  coterieId: string | null;
  slug: string;
  public: boolean;
  schemaVersion: number;
  updatedAt: number;
  /* Read only to migrate rows from before baselines */
  pendingSync?: boolean;
  /* Offline mirror of the character-doc field; Firestore wins when online. */
  stConsent?: StConsent | null;
  stDeclined?: string | null;
  /* IDB prefs key of the backup taken when a legacy row adopted the cloud copy */
  recoveredAs?: string;
}

export const activeCharacterId = signal<string | null>(null);
export const characterList = signal<CharacterSummary[]>([]);
export const activeCoterie = signal<string | null>(null);

export function stripMetadata(data: Record<string, unknown>): CharacterState {
  const clean: Record<string, unknown> = {};
  for (const key of Object.keys(BLANK_CHARACTER) as (keyof CharacterState)[]) {
    clean[key] = key in data ? data[key] : structuredClone(BLANK_CHARACTER[key]);
  }
  if (Array.isArray(clean.touchstones)) {
    /* firestoreSafe nulls sparse slots; blank them in place since Convictions pair by index */
    clean.touchstones = (clean.touchstones as unknown[]).map(e => {
      const t = (e && typeof e === 'object' ? e : {}) as Record<string, unknown>;
      return {
        name: t.name ?? '',
        pronouns: t.pronouns ?? ['', ''],
        ageBracket: t.ageBracket ?? '',
        description: t.description ?? '',
      };
    });
  }
  if (Array.isArray(clean.xpTriggers)) {
    clean.xpTriggers = Array.from(clean.xpTriggers as unknown[], v => v === true);
  }
  if (clean.bio && typeof clean.bio === 'object') {
    clean.bio = { ...BLANK_CHARACTER.bio, ...(clean.bio as Record<string, unknown>) };
  }
  if (typeof clean.name === 'string') clean.name = smartQuotes(clean.name);
  /* Legacy portrait fields migrate only when portraits is absent: [] means all were deleted. */
  if (!Array.isArray(data.portraits)) {
    const legacyArr = data.portraitUrls as string[] | undefined;
    const legacySingle = data.portraitUrl as string | null;
    const urls = legacyArr?.length ? legacyArr : legacySingle ? [legacySingle] : [];
    clean.portraits = urls.map((u: string) => ({ url: u, x: 50, y: 50, scale: 1 }));
  }
  /* Heal dead containerIds and stale equip state so the UI never dereferences a missing container. */
  if (Array.isArray(clean.items)) {
    const items = (clean.items as unknown[])
      .filter((it): it is Record<string, unknown> => !!it && typeof it === 'object')
      .map(it => ({
        id: typeof it.id === 'string' ? it.id : crypto.randomUUID(),
        name: typeof it.name === 'string' ? it.name : '',
        type: typeof it.type === 'string' ? it.type : 'Miscellaneous',
        tags: Array.isArray(it.tags) ? it.tags.filter(t => t && typeof t === 'object') : [],
        description: typeof it.description === 'string' ? it.description : '',
        qty: typeof it.qty === 'number' && it.qty > 0 ? it.qty : 1,
        equipped: it.equipped === true,
        isContainer: it.isContainer === true,
        containerId: typeof it.containerId === 'string' ? it.containerId : null,
      })) as Item[];
    clean.items = healItems(items);
  }
  return clean as unknown as CharacterState;
}

/* Heals dead containerIds, nesting cycles, and stale equip state, so the UI never dereferences a missing container */
function healItems(source: Item[]): Item[] {
  const items = source.map(i => ({ ...i }));
  const byId = new Map(items.map(i => [i.id, i]));
  for (const it of items) {
    const cid = it.containerId;
    /* 'haven' is invalid here: Haven items live only in the Coterie doc. */
    const valid = cid === null || cid === 'stash'
      || (cid !== it.id && !!byId.get(cid) && isContainerItem(byId.get(cid)!));
    if (!valid) it.containerId = null;
  }
  /* Two devices' opposite moves can merge into a cycle, which hides both containers */
  for (const it of items) {
    const seen = new Set<string>();
    for (let cid = it.containerId; cid && byId.has(cid) && !seen.has(cid); cid = byId.get(cid)!.containerId) {
      if (cid === it.id) { it.containerId = null; break; }
      seen.add(cid);
    }
  }
  for (const it of items) {
    if (it.equipped && (it.containerId !== null || !isEquippableType(it.type as ItemType))) it.equipped = false;
  }
  return items;
}

/* Advisory only: reads tolerate absent fields and nothing branches on it. */
export const SCHEMA_VERSION = 2;

export { BLANK_CHARACTER };

function toSummary(id: string, data: Record<string, unknown>): CharacterSummary {
  return {
    id,
    name: smartQuotes((data.name as string) || 'Unnamed'),
    playbook: (data.playbook as string) || (data.clan as string) || '',
    ageBracket: (data.ageBracket as string) || '',
    bp: (data.bp as number) ?? 0,
    portraitUrl: Array.isArray(data.portraits)
      ? (data.portraits as any[])[0]?.url ?? null
      : (data.portraitUrls as string[] | undefined)?.[0] ?? (data.portraitUrl as string) ?? null,
  };
}

export async function loadCharacterList(): Promise<CharacterSummary[]> {
  const uid = auth.currentUser?.uid;
  if (!uid) return [];

  try {
    for (const r of await idbGetAll<IDBCharacterRecord>('characters')) {
      if (!rows.has(r.id)) rows.set(r.id, migrateRow(r));
    }
  } catch (err) {
    warnLocalLoad(err);
  }
  const local = [...rows.values()].filter(r => r.ownerId === uid && !deletedIds.has(r.id));
  if (local.length > 0) {
    characterList.value = local.map(r => toSummary(r.id, r as unknown as Record<string, unknown>));
  }

  try {
    const q = query(collection(db, 'characters'), where('ownerId', '==', uid));
    const snap = await getDocs(q);

    const merged = new Map<string, CharacterSummary>();
    for (const r of local) merged.set(r.id, toSummary(r.id, r as unknown as Record<string, unknown>));

    for (const d of snap.docs) {
      if (deletedIds.has(d.id)) continue;
      const data = d.data();
      const row = rows.get(d.id);
      /* The device copy wins only with unpushed edits */
      if (!row || row.legacy || !rowPending(row)) merged.set(d.id, toSummary(d.id, data));
      if (!row && !snap.metadata.fromCache) insertRow(rowFromCloud(d.id, uid, data));
    }

    const list = Array.from(merged.values());
    characterList.value = list;
    return list;
  } catch {
    return characterList.value;
  }
}

/* Write-through cache of the IDB rows. Every write is a read-modify-write of the stored row (another tab may have
   changed it), chained per character so an older write can't land over a newer one. */
const rows = new Map<string, IDBCharacterRecord>();
const rowReads = new Map<string, Promise<IDBCharacterRecord | undefined>>();
const rowWrites = new Map<string, Promise<void>>();
/* Writes queued per character; the cache takes the stored row only once the last of them lands */
const rowWritesQueued = new Map<string, number>();

function rowState(row: IDBCharacterRecord): CharacterState {
  const r = row as unknown as Record<string, unknown>;
  const s: Record<string, unknown> = {};
  for (const k of Object.keys(BLANK_CHARACTER) as (keyof CharacterState)[]) {
    s[k] = k in r ? r[k] : structuredClone(BLANK_CHARACTER[k]);
  }
  return s as unknown as CharacterState;
}

function rowPending(row: IDBCharacterRecord): boolean {
  return isPending(rowState(row), row);
}

/* Unreachable or held-legacy rows wait for the next load of that sheet; an unconfirmed delete waits for a server read */
function pushBlocked(id: string): boolean {
  return unreachableIds.has(id) || heldLegacy.has(id) || unresolvedDeletes.has(id);
}

/* State and baseline come from one normalized copy, so normalizing a clean row can't make it dirty */
export function migrateRow(rec: IDBCharacterRecord): IDBCharacterRecord {
  const { pendingSync, giftReceipts, ...rest } = rec as IDBCharacterRecord & { giftReceipts?: unknown };
  void giftReceipts;
  const state = stripMetadata(rec as unknown as Record<string, unknown>);
  const meta = migrateSyncMeta({ ...rec, pendingSync }, state);
  return { ...rest, ...state, ...meta, baseline: healBaseline(meta.baseline) };
}

/* Items heal on read, so a stored baseline of unhealed items would leave a clean row dirty */
function healBaseline(baseline: KeyJson | undefined): KeyJson | undefined {
  if (!baseline?.items) return baseline;
  try {
    const items = stableJson(stripMetadata({ items: JSON.parse(baseline.items) }).items);
    return items === baseline.items ? baseline : { ...baseline, items };
  } catch {
    return baseline;
  }
}

/* A cached copy is still a past cloud state, so it serves as the baseline until a server read moves it */
function rowFromCloud(id: string, uid: string, raw: Record<string, unknown>): IDBCharacterRecord {
  const state = stripMetadata(raw);
  return {
    ...state,
    id,
    ownerId: uid,
    coterieId: (raw.coterieId as string | null) ?? null,
    slug: (raw.slug as string) ?? '',
    public: (raw.public as boolean) ?? false,
    schemaVersion: (raw.schemaVersion as number) ?? 1,
    updatedAt: Date.now(),
    baseline: parentJson(state),
    /* The parent's notes field or the blank default, so the first Notebook read replaces it */
    notesBaseline: stableJson(state.notes),
    pendingCreate: false,
    stConsent: consentOf(raw.stConsent),
    stDeclined: (raw.stDeclined as string | null) ?? null,
  };
}

async function getRow(id: string): Promise<IDBCharacterRecord | undefined> {
  if (deletedIds.has(id)) return undefined;
  const cached = rows.get(id);
  if (cached) return cached;
  let read = rowReads.get(id);
  if (!read) {
    read = idbGet<IDBCharacterRecord>('characters', id)
      .then(rec => {
        /* A row write during the read is newer than the stored row */
        if (rec && !rows.has(id) && !deletedIds.has(id)) rows.set(id, migrateRow(rec));
        return rows.get(id);
      }, err => {
        warnLocalLoad(err);
        return rows.get(id);
      })
      .finally(() => rowReads.delete(id));
    rowReads.set(id, read);
  }
  return read;
}

/* The cache takes the result at once; fn runs again on the latest stored copy, so another tab's unsent edits survive.
   fn derives everything from its argument and returns null for no change. */
function updateRow(id: string, fn: (row: IDBCharacterRecord) => IDBCharacterRecord | null): void {
  const cached = rows.get(id);
  const next = cached ? fn(cached) : null;
  if (next) rows.set(id, next);
  queueRowWrite(id, () => idbUpdate<IDBCharacterRecord>('characters', id, stored => (stored ? fn(migrateRow(stored)) ?? undefined : undefined)));
}

function patchRow(id: string, patch: (row: IDBCharacterRecord) => Partial<IDBCharacterRecord>): void {
  updateRow(id, row => {
    const p = patch(row);
    return Object.keys(p).length ? { ...row, ...p } : null;
  });
}

/* A row this account already stored is kept and refreshes the cache, so a fresh cloud copy can't replace its unsent edits */
function insertRow(row: IDBCharacterRecord): void {
  rows.set(row.id, row);
  queueRowWrite(row.id, () => idbUpdate<IDBCharacterRecord>('characters', row.id, stored => (stored?.ownerId === row.ownerId ? undefined : row)));
}

/* Only the keys this tab changed, so a stale cache can't revert another tab's edit to a different key */
function writeLocalEdits(id: string, state: CharacterState): void {
  const row = rows.get(id);
  if (!row) return;
  const cur = rowState(row) as unknown as Record<string, unknown>;
  const edits: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(state)) if (stableJson(v) !== stableJson(cur[k])) edits[k] = v;
  if (Object.keys(edits).length === 0) return;
  updateRow(id, r => {
    const next = { ...r, ...edits, updatedAt: Date.now() };
    return { ...next, slug: generateNameSlug(next.name) };
  });
}

/* Edits still waiting on the autosave timer belong in any diff derived now */
function captureActive(id: string): void {
  if (activeCharacterId.peek() !== id) return;
  const row = rows.get(id);
  if (!row || row.ownerId !== auth.currentUser?.uid || deletedIds.has(id)) return;
  writeLocalEdits(id, character.peek());
}

function deleteRow(id: string): void {
  rows.delete(id);
  queueRowWrite(id, async () => { await idbDelete('characters', id); return undefined; });
}

/* Resolves with the stored row once the write lands, undefined if it failed */
function queueRowWrite(id: string, write: () => Promise<IDBCharacterRecord | undefined>, refresh = true): Promise<IDBCharacterRecord | undefined> {
  rowWritesQueued.set(id, (rowWritesQueued.get(id) ?? 0) + 1);
  const settle = (): number => {
    const left = (rowWritesQueued.get(id) ?? 1) - 1;
    if (left > 0) rowWritesQueued.set(id, left); else rowWritesQueued.delete(id);
    return left;
  };
  let result: IDBCharacterRecord | undefined;
  const next = (rowWrites.get(id) ?? Promise.resolve()).then(write).then(stored => {
    result = stored;
    if (settle() === 0 && stored && refresh) refreshRow(id, stored);
  }, err => {
    settle();
    if (!warnedLocalSaveFail) {
      warnedLocalSaveFail = true;
      showToast('Local save failed (browser storage may be blocked). Cloud sync is still active.', 'warning');
    }
    console.error('[Persist] IDB write failed:', err);
  });
  rowWrites.set(id, next);
  return next.then(() => result);
}

/* Storage first: fn runs only on the stored row, and the cache and sheet take what landed */
async function writeStoredRow(id: string, fn: (row: IDBCharacterRecord) => IDBCharacterRecord | null, follow: boolean): Promise<IDBCharacterRecord | undefined> {
  const write = () => idbUpdate<IDBCharacterRecord>('characters', id, s => (s ? fn(migrateRow(s)) ?? undefined : undefined));
  const stored = await queueRowWrite(id, write, false);
  if (stored) refreshRow(id, stored, follow);
  return stored;
}

/* Takes another tab's stored changes; the open sheet adopts each changed key this tab hasn't edited since, and
   follows a changed association */
function refreshRow(id: string, stored: IDBCharacterRecord, follow = true): void {
  const old = rows.get(id);
  if (!old || deletedIds.has(id)) return;
  const fresh = migrateRow(stored);
  if (JSON.stringify(fresh) === JSON.stringify(old)) return;
  if (fresh.baseline?.items !== old.baseline?.items) bumpItemsRev(id);
  rows.set(id, fresh);
  if (activeCharacterId.peek() !== id) return;
  const live = character.peek() as unknown as Record<string, unknown>;
  const was = rowState(old) as unknown as Record<string, unknown>;
  const now = rowState(fresh) as unknown as Record<string, unknown>;
  let next: Record<string, unknown> | null = null;
  for (const [k, v] of Object.entries(now)) {
    const wj = stableJson(was[k]);
    if (stableJson(v) !== wj && stableJson(live[k]) === wj) (next ??= { ...live })[k] = v;
  }
  if (next) character.value = next as unknown as CharacterState;
  if (JSON.stringify(fresh.stConsent ?? null) !== JSON.stringify(old.stConsent ?? null)) activeStConsent.value = fresh.stConsent ?? null;
  if ((fresh.stDeclined ?? null) !== (old.stDeclined ?? null)) activeStDeclined.value = fresh.stDeclined ?? null;
  followAssociation(id, old.coterieId, fresh.coterieId, follow);
}

/* A leave or join from another device or tab moves the open sheet with it */
function followAssociation(id: string, from: string | null, to: string | null, switchContext: boolean): void {
  if (from === to || associationBusy.has(id) || activeCharacterId.peek() !== id) return;
  if (from) dropCoterieFromUrl(id, from);
  if (!switchContext || stDashboardActive.peek() || activeCoterie.peek() === to) return;
  if (to) {
    const gen = charLoadGen;
    void loadOwnCoterie(id, to, () => gen === charLoadGen && activeCharacterId.peek() === id);
  } else {
    resetCoterieContext();
  }
}

/* Another tab wrote a row; a write queued here refreshes the row when it lands instead */
function onOtherTabWrite(store: string, id: string): void {
  if (store !== 'characters' || !rows.has(id) || rowWritesQueued.has(id)) return;
  idbGet<IDBCharacterRecord>('characters', id).then(stored => {
    if (stored && !rowWritesQueued.has(id)) refreshRow(id, stored);
  }, () => {});
}

function warnLocalLoad(err: unknown): void {
  if (!warnedLocalLoadFail) {
    warnedLocalLoadFail = true;
    showToast('Local storage unavailable; loading characters from the cloud only.', 'warning');
  }
  console.error('[Persist] IDB read failed:', err);
}

/* Notes live in an owner-only subcollection, hidden from a consented ST who can read the parent. */
function withoutNotes(state: CharacterState): Omit<CharacterState, 'notes'> {
  const { notes, ...rest } = state;
  void notes;
  return rest;
}
function notesDoc(id: string) {
  return doc(db, 'characters', id, 'private', 'notes');
}

function errCode(err: unknown): string | undefined {
  return (err as { code?: string } | null)?.code;
}

type CloudRead = { kind: 'doc'; data: Record<string, unknown> } | { kind: 'missing' } | { kind: 'denied' };

/* Rules that predate the missing-doc read clause deny reading a missing character, so denied never proves it gone.
   Throws when the server can't be reached. */
async function readOwnDocFromServer(id: string): Promise<CloudRead> {
  try {
    const snap = await withDeadline(getDocFromServer(doc(db, 'characters', id)), NETWORK_DEADLINE_MS);
    return snap.exists() ? { kind: 'doc', data: snap.data() } : { kind: 'missing' };
  } catch (err) {
    const code = errCode(err);
    if (code === 'permission-denied') return { kind: 'denied' };
    if (code === 'not-found') return { kind: 'missing' };
    throw err;
  }
}

/* Session-scoped: the next load of the sheet tries again */
const unreachableIds = new Set<string>();
const heldLegacy = new Set<string>();
const warnedUnreachable = new Set<string>();

function markUnreachable(id: string): void {
  unreachableIds.add(id);
  pushQueue.delete(id);
  cancelSaveRetry(id);
  if (activeCharacterId.peek() === id) stopOwnCharacterWatch();
  console.warn(`[Sync] Character ${id} can't be read from the cloud; keeping the device copy and pausing its sync.`);
  if (!warnedUnreachable.has(id)) {
    warnedUnreachable.add(id);
    showToast("Vamp can't reach this character in the cloud right now. Your copy on this device is safe.", 'warning');
  }
}

/* Its local edits never had a cloud copy confirmed, so it neither pushes nor changes until the sheet loads again */
function holdLegacy(id: string, why: string): void {
  heldLegacy.add(id);
  pushQueue.delete(id);
  cancelSaveRetry(id);
  if (activeCharacterId.peek() === id) stopOwnCharacterWatch();
  console.warn(`[Sync] Character ${id} predates sync baselines and ${why}; leaving the device copy untouched.`);
}

let warnedRecovery = false;
let warnedUnbacked = false;
/* Keeps a legacy row's pre-adoption copy, since its unsent edits may never have reached the cloud. Null if the write failed. */
async function saveRecovery(row: IDBCharacterRecord, local: CharacterState): Promise<string | null> {
  const key = `recovered:${row.id}:${Date.now()}`;
  try {
    await idbPut('prefs', { ...row, ...local, recoveredAt: Date.now() }, key);
  } catch (err) {
    console.error(`[Sync] Backup of ${row.id} failed, so it keeps its device copy this session:`, err);
    if (!warnedUnbacked) {
      warnedUnbacked = true;
      showToast("Vamp couldn't sync this sheet this session. Your copy on this device is untouched.", 'warning');
    }
    return null;
  }
  console.info(`[Sync] Kept this device's earlier copy of ${row.id} in IndexedDB prefs under "${key}"`);
  if (!warnedRecovery) {
    warnedRecovery = true;
    showToast('Vamp updated how it saves. Edits on this device that never reached the cloud were kept as a backup.', 'warning');
  }
  return key;
}

/* Legacy notes on the cloud parent, from before the Notebook subdoc */
function parentNotesOf(raw: Record<string, unknown> | null): Note[] | undefined {
  if (!raw || !('notes' in raw)) return undefined;
  return Array.isArray(raw.notes) ? (raw.notes as Note[]) : [];
}

/* The baseline for a Notebook the server shows missing: a subdoc another device creates meanwhile merges in as additions */
const NO_NOTEBOOK = stableJson([]);

/* Notebooks whose cloud read failed. Their writes wait for a server read, so a blank local Notebook can't replace real notes. */
const notesUnreconciled = new Set<string>();

async function reconcileNotes(id: string, parentNotes: Note[] | undefined, isCurrent: () => boolean, fromServer = false): Promise<boolean> {
  let snap;
  try {
    snap = fromServer ? await withDeadline(getDocFromServer(notesDoc(id)), NETWORK_DEADLINE_MS) : await getDoc(notesDoc(id));
  } catch {
    if (!notesUnreconciled.has(id) && isCurrent()) showToast("Couldn't load your Notebook. Notebook changes will sync once it loads.", 'warning');
    notesUnreconciled.add(id);
    keepNotesRetry(id);
    return false;
  }
  notesUnreconciled.delete(id);
  /* A view holding unsent writes would acknowledge a Notebook edit the server may still refuse */
  if (!isCurrent() || snap.metadata.fromCache || snap.metadata.hasPendingWrites) return false;
  if (snap.exists()) {
    if (!await adoptNotes(id, (snap.data().notes as Note[]) ?? [])) return false;
    patchRow(id, r => (r.notesToSubdoc ? { notesToSubdoc: false } : {}));
    if (parentNotes !== undefined) {
      dropParentNotes(id);
    }
    return true;
  }
  if (parentNotes === undefined) {
    patchRow(id, () => ({ notesBaseline: NO_NOTEBOOK, legacyNotes: false }));
    return true;
  }
  return migrateParentNotes(id, parentNotes);
}

/* A server read on reconnect comes before anything pushes the Notebook */
async function retryNotesReads(): Promise<void> {
  for (const id of [...notesUnreconciled]) {
    if (!await retryNotesRead(id)) continue;
    const row = rows.get(id);
    if (row && !pushBlocked(id) && rowPending(row)) void requestPush(id);
  }
}

async function retryNotesRead(id: string): Promise<boolean> {
  if (deletedIds.has(id) || pushBlocked(id) || rows.get(id)?.ownerId !== auth.currentUser?.uid) return false;
  let parent: CloudRead;
  try { parent = await readOwnDocFromServer(id); } catch { return false; }
  /* A missing parent may be a create still racing this read */
  const parentNotes = parent.kind === 'doc' ? parentNotesOf(parent.data) : undefined;
  return reconcileNotes(id, parentNotes, () => !deletedIds.has(id), true);
}

/* The Notebook JSON each backup this session holds */
const backedUpNotes = new Map<string, string>();
const notesAdoptions = new Map<string, Promise<boolean>>();

/* False when a legacy Notebook couldn't be backed up, which holds the row */
async function adoptNotes(id: string, remote: Note[]): Promise<boolean> {
  const busy = notesAdoptions.get(id);
  if (busy && !await busy) return false;
  captureActive(id);
  const row = rows.get(id);
  if (!row || heldLegacy.has(id)) return false;
  if (row.legacyNotes) {
    const done = adoptLegacyNotes(id, remote).finally(() => notesAdoptions.delete(id));
    notesAdoptions.set(id, done);
    return done;
  }
  const m = mergeRemoteNotes(row.notes, remote, row.notesBaseline);
  updateRow(id, r => {
    const x = mergeRemoteNotes(r.notes, remote, r.notesBaseline);
    return { ...r, notes: x.notes, notesBaseline: x.notesBaseline };
  });
  if (activeCharacterId.peek() === id && m.changed) character.value = { ...character.peek(), notes: m.notes };
  return true;
}

/* Fire-and-forget so an offline write can't stall the push queue; the next load's reconcile redoes a failed one */
function dropParentNotes(id: string): void {
  const ref = doc(db, 'characters', id);
  void runTransaction(db, async (t) => {
    const snap = await t.get(ref);
    if (snap.exists() && 'notes' in snap.data()) t.update(ref, { notes: deleteField(), updatedAt: serverTimestamp() });
  }).catch(() => { /* retried on load */ });
}

/* Re-reads after each backup write, so an edit made during it is backed up too before the cloud copy replaces it */
async function adoptLegacyNotes(id: string, remote: Note[]): Promise<boolean> {
  const rj = stableJson(remote);
  let recoveredAs: string | undefined;
  for (;;) {
    captureActive(id);
    const row = rows.get(id);
    if (!row || deletedIds.has(id)) return false;
    if (!row.legacyNotes) return true;
    const json = stableJson(row.notes);
    if (json !== rj && backedUpNotes.get(id) !== json) {
      const key = await saveRecovery(row, rowState(row));
      if (!key) { holdLegacy(id, 'its backup failed'); return false; }
      recoveredAs = key;
      backedUpNotes.set(id, json);
      continue;
    }
    updateRow(id, r => {
      const nj = stableJson(r.notes);
      /* Another tab's adopted or unbacked Notebook merges as an edit */
      if (!r.legacyNotes || (nj !== rj && backedUpNotes.get(id) !== nj)) {
        const x = mergeRemoteNotes(r.notes, remote, r.legacyNotes ? rj : r.notesBaseline);
        return { ...r, notes: x.notes, notesBaseline: rj, legacyNotes: false, recoveredAs: recoveredAs ?? r.recoveredAs };
      }
      return { ...r, notes: remote, notesBaseline: rj, legacyNotes: false, recoveredAs: recoveredAs ?? r.recoveredAs };
    });
    if (activeCharacterId.peek() === id && json !== rj) character.value = { ...character.peek(), notes: remote };
    return true;
  }
}

/* The subdoc is missing and the cloud parent holds notes. A copy that loses a conflict is backed up first, and the
   parent's notes stay the baseline until the subdoc write lands, so a rerun before then keeps a newer local edit. */
async function migrateParentNotes(id: string, parentNotes: Note[]): Promise<boolean> {
  const takesParent = (r: IDBCharacterRecord): boolean => {
    const choice = parentNotesChoice(r.notes, parentNotes, r.notesBaseline);
    return choice === 'parent' || (choice === 'conflict' && backedUpNotes.get(id) === stableJson(r.notes));
  };
  let recoveredAs: string | undefined;
  for (;;) {
    captureActive(id);
    const row = rows.get(id);
    if (!row || deletedIds.has(id)) return false;
    const json = stableJson(row.notes);
    if (parentNotesChoice(row.notes, parentNotes, row.notesBaseline) === 'conflict' && backedUpNotes.get(id) !== json) {
      const key = await saveRecovery(row, rowState(row));
      if (!key) { holdLegacy(id, 'its Notebook backup failed'); return false; }
      recoveredAs = key;
      backedUpNotes.set(id, json);
      continue;
    }
    const taking = takesParent(row);
    updateRow(id, r => ({
      ...r, notes: takesParent(r) ? parentNotes : r.notes, notesBaseline: stableJson(parentNotes), notesToSubdoc: true,
      legacyNotes: false, recoveredAs: recoveredAs ?? r.recoveredAs,
    }));
    if (taking && activeCharacterId.peek() === id && json !== stableJson(parentNotes)) character.value = { ...character.peek(), notes: parentNotes };
    return true;
  }
}

/* activeCoterie must match the active character's Coterie: the roster sync keys on it. */
function resetCoterieContext(): void {
  stopCoterieListener();
  activeCoterie.value = null;
  coterieState.value = blankCoterie();
  clearCoterieDirty();
  masqueradeDirty.value = false;
  masqueradeClock.value = { id: 'masquerade', name: 'The Masquerade', segments: 8, filled: 0 };
}

/* Bumped per loadCharacter and on releaseOwnCharacter; a superseded load bails after each await. */
let charLoadGen = 0;
/* Join, leave, or Coterie create in flight: that write sets coterieId, so snapshots leave it alone */
const associationBusy = new Set<string>();

/* The character whose load ran to the end; a load released midway leaves the sheet needing a fresh one */
let readyCharId: string | null = null;
export function ownCharacterReady(id: string): boolean {
  return readyCharId === id && activeCharacterId.peek() === id;
}

/* Owner-sheet cleanup and viewer entry: a late owner load must not overwrite another sheet */
export function releaseOwnCharacter(): void {
  charLoadGen++;
  stopOwnCharacterWatch();
}

/* Batched, so autosave never sees one character's id with another's state */
function showRow(id: string, row: IDBCharacterRecord): void {
  pendCoterie(row.coterieId ?? null);
  batch(() => {
    character.value = rowState(row);
    activeCharacterId.value = id;
    activeStConsent.value = row.stConsent ?? null;
    activeStDeclined.value = row.stDeclined ?? null;
  });
}

export async function loadCharacter(id: string): Promise<void> {
  flushRollOutcome();
  const gen = ++charLoadGen;
  const isCurrent = () => gen === charLoadGen;
  readyCharId = null;
  /* Cancels the previous character's in-flight Coterie load */
  coterieLoadGen++;
  stopOwnCharacterWatch();
  const watchGen = ownWatchGen;
  unreachableIds.delete(id);
  heldLegacy.delete(id);
  const uid = auth.currentUser?.uid ?? '';

  let row = await getRow(id);
  if (!isCurrent()) return;
  /* Another account's row is ignored and left alone: it can't sync under this uid */
  if (row && row.ownerId !== uid) row = undefined;
  if (row) showRow(id, row);

  let raw: Record<string, unknown> | null = null;
  let fromServer = false;
  let absent: 'missing' | 'denied' | null = null;
  try {
    const snap = await getDoc(doc(db, 'characters', id));
    if (!isCurrent()) return;
    if (snap.exists()) {
      raw = snap.data();
      /* Like the listener, a view holding this device's unsent writes isn't cloud-confirmed */
      fromServer = !snap.metadata.fromCache && !snap.metadata.hasPendingWrites;
    } else if (!snap.metadata.fromCache) {
      absent = 'missing';
    }
  } catch (err) {
    if (!isCurrent()) return;
    const code = errCode(err);
    if (code === 'permission-denied') absent = 'denied';
    else if (code === 'not-found') absent = 'missing';
    /* Offline: the device copy stands */
    else if (!row) throw err;
  }

  if (absent) {
    if (!row) throw new Error(`Character ${id} not found`);
    /* A device-only character has no cloud doc until its push creates it; only a positive missing proves a deletion elsewhere */
    if (row.legacy) {
      holdLegacy(id, `its cloud copy is ${absent}`);
    } else if (!row.pendingCreate && absent === 'denied') {
      markUnreachable(id);
    } else if (!row.pendingCreate) {
      const message = dropDeletedCharacter(id);
      throw new Error(message);
    }
  }

  /* A readable doc another account owns is a public sheet, never an owner load; an old account's row stays untouched */
  if (raw && raw.ownerId !== uid) throw new Error(`Character ${id} not found`);

  if (raw && row) {
    if (fromServer) {
      applyServerDoc(id, raw, false);
      await legacyAdoptions.get(id);
      if (!isCurrent()) return;
    }
  } else if (raw) {
    insertRow(rowFromCloud(id, uid, raw));
    showRow(id, rows.get(id)!);
  }

  /* A legacy row's Notebook waits until its parent has adopted the cloud copy */
  const blocked = pushBlocked(id);
  const notesSynced = !blocked && !rows.get(id)?.legacy && await reconcileNotes(id, parentNotesOf(raw), isCurrent);
  if (!isCurrent()) return;
  const current = rows.get(id);
  const pending = !!current && rowPending(current);
  if (notesSynced && fromServer) console.info(`[Sync] ${character.value.name || 'Sheet'} ${pending ? 'loaded; local edits uploading' : 'synced with the cloud'}`);

  /* An unmount or switch during the load bumps the watch generation, so this never attaches stale */
  if (!blocked && watchGen === ownWatchGen) attachOwnCharacterListener(id, watchGen);
  if (pending && !blocked) void requestPush(id);
  await loadOwnCoterie(id, current?.coterieId ?? null, isCurrent);
  if (isCurrent()) readyCharId = id;
}

let ownDocUnsub: (() => void) | null = null;
/* Bumped on every stop, so a superseded load or a pending re-attach never attaches */
let ownWatchGen = 0;
/* The doc read was denied (not created yet); the first landed push re-attaches */
let ownWatchPendingId: string | null = null;

export function stopOwnCharacterWatch(): void {
  ownWatchGen++;
  ownWatchPendingId = null;
  if (ownDocUnsub) { ownDocUnsub(); ownDocUnsub = null; }
}

/* For an owner sheet with its character loaded */
export function watchOwnCharacter(id: string): void {
  stopOwnCharacterWatch();
  if (activeCharacterId.peek() === id && !pushBlocked(id)) attachOwnCharacterListener(id, ownWatchGen);
}

function attachOwnCharacterListener(id: string, gen: number, retried = false): void {
  if (gen !== ownWatchGen || activeCharacterId.peek() !== id) return;
  if (ownDocUnsub) { ownDocUnsub(); ownDocUnsub = null; }
  /* A baseline exists only once the server has shown the doc */
  let seen = !!rows.get(id)?.baseline;
  /* Metadata changes included: the server confirming a cached snapshot changes only metadata */
  ownDocUnsub = onSnapshot(doc(db, 'characters', id), { includeMetadataChanges: true }, snap => {
    /* Local echoes and cache reads aren't cloud-confirmed, so they can't move the baseline */
    if (gen !== ownWatchGen || snap.metadata.hasPendingWrites || snap.metadata.fromCache) return;
    if (!snap.exists()) {
      /* A server answer: positive missing, which only a doc this device has seen can mean deletion */
      if (seen && !rows.get(id)?.pendingCreate) void confirmGone(id);
      return;
    }
    seen = true;
    applyServerDoc(id, snap.data(), true);
  }, err => {
    if (gen !== ownWatchGen) return;
    ownDocUnsub = null;
    const code = errCode(err);
    if (code === 'permission-denied' || code === 'not-found') {
      if (!seen && rows.get(id)?.pendingCreate) ownWatchPendingId = id;
      else void confirmGone(id).then(found => { if (found === 'present') attachOwnCharacterListener(id, gen, true); });
      return;
    }
    console.warn('[Sync] Character listener failed:', err);
    if (!retried) setTimeout(() => attachOwnCharacterListener(id, gen, true), 30_000);
  });
}

/* Parent writes in flight, counted, since a push and a Haven transfer can overlap; a server snapshot waits for the ack
   so the merge sees the advanced baseline */
const parentInFlight = new Map<string, number>();
function holdParent(id: string): void {
  parentInFlight.set(id, (parentInFlight.get(id) ?? 0) + 1);
}
function unholdParent(id: string): void {
  const n = (parentInFlight.get(id) ?? 1) - 1;
  if (n > 0) parentInFlight.set(id, n); else parentInFlight.delete(id);
}
const heldSnapshots = new Map<string, { raw: Record<string, unknown>; switchContext: boolean }>();

/* Bumped whenever this tab moves a sheet's items baseline, even to the same list, so a late Haven ack can tell */
const itemsBaselineRevs = new Map<string, number>();
const itemsRev = (id: string): number => itemsBaselineRevs.get(id) ?? 0;
function bumpItemsRev(id: string): void {
  itemsBaselineRevs.set(id, itemsRev(id) + 1);
}

/* A legacy row's adoption waits on its backup write; snapshots arriving meanwhile wait in heldSnapshots */
const legacyAdoptions = new Map<string, Promise<void>>();

/* Never writes Firestore: clean keys take the remote value, so only dirty keys are left to push */
function applyServerDoc(id: string, raw: Record<string, unknown>, switchContext: boolean): void {
  sheetSurvived(id);
  cancelReread(id);
  if (parentInFlight.has(id) || legacyAdoptions.has(id)) {
    const held = heldSnapshots.get(id);
    heldSnapshots.set(id, { raw, switchContext: switchContext || !!held?.switchContext });
    return;
  }
  const row = rows.get(id);
  if (!row || deletedIds.has(id) || heldLegacy.has(id)) return;
  if (row.legacy) {
    legacyAdoptions.set(id, adoptLegacyParent(id, raw, switchContext).finally(() => {
      legacyAdoptions.delete(id);
      releaseHeldSnapshot(id);
    }));
    return;
  }
  captureActive(id);
  commitServerDoc(id, raw, undefined, switchContext);
}

/* Re-reads after each backup write, so an edit made during it is backed up too before the cloud copy replaces it */
async function adoptLegacyParent(id: string, raw: Record<string, unknown>, switchContext: boolean): Promise<void> {
  const remote = stripMetadata(raw);
  const unbacked = (r: IDBCharacterRecord, backedUp: string | null): boolean => {
    const local = rowState(r);
    return adoptLegacy(local, remote, 'notes' in raw).diverged && stableJson(local) !== backedUp;
  };
  let recoveredAs: string | undefined;
  let backedUp: string | null = null;
  for (;;) {
    captureActive(id);
    await rowWrites.get(id);
    const row = rows.get(id);
    if (!row || deletedIds.has(id)) return;
    /* Another tab adopted it first, so this snapshot merges like any other */
    if (!row.legacy) { commitServerDoc(id, raw, recoveredAs, switchContext); return; }
    if (unbacked(row, backedUp)) {
      const local = rowState(row);
      const key = await saveRecovery(row, local);
      if (!key) { holdLegacy(id, 'its backup failed'); return; }
      recoveredAs = key;
      backedUp = stableJson(local);
      backedUpNotes.set(id, stableJson(local.notes));
      continue;
    }
    /* Checked inside the IDB transaction: another tab's edit the backup missed sends the loop back to back it up */
    let stale = false;
    const stored = await writeStoredRow(id, s => {
      if (s.legacy && unbacked(s, backedUp)) { stale = true; return null; }
      return serverRow(s, raw, remote, recoveredAs).next;
    }, switchContext);
    if (stale) continue;
    if (!stored) return;
    bumpItemsRev(id);
    /* A listener adoption has no push behind it; the load and push paths push after awaiting this */
    const now = rows.get(id);
    if (switchContext && now && !pushBlocked(id) && rowPending(now)) void requestPush(id);
    return;
  }
}

/* A legacy row takes the cloud copy wholesale; any other row merges it */
function mergeServerDoc(row: IDBCharacterRecord, remote: CharacterState, remoteHasNotes: boolean): RemoteMerge<CharacterState> {
  const local = rowState(row);
  let m: RemoteMerge<CharacterState>;
  if (row.legacy) {
    const a = adoptLegacy(local, remote, remoteHasNotes);
    m = { merged: a.merged, baseline: a.baseline, changed: stableJson(local) !== stableJson(a.merged) };
  } else {
    m = mergeRemote(local, remote, row.baseline);
  }
  return healMerged(m);
}

/* Two devices' item moves can merge into a dangling or cyclic container, so every merge heals */
function healMerged(m: RemoteMerge<CharacterState>): RemoteMerge<CharacterState> {
  const items = healItems(m.merged.items);
  return stableJson(items) === stableJson(m.merged.items) ? m : { ...m, merged: { ...m.merged, items }, changed: true };
}

function serverRow(
  row: IDBCharacterRecord, raw: Record<string, unknown>, remote: CharacterState, recoveredAs: string | undefined,
): { next: IDBCharacterRecord; m: RemoteMerge<CharacterState>; coterieMoved: boolean } {
  const m = mergeServerDoc(row, remote, 'notes' in raw);
  const next: IDBCharacterRecord = {
    ...row,
    ...m.merged,
    baseline: m.baseline,
    pendingCreate: false,
    legacy: false,
    legacyNotes: row.legacy || row.legacyNotes,
    recoveredAs: recoveredAs ?? row.recoveredAs,
    slug: (raw.slug as string) ?? row.slug,
    schemaVersion: (raw.schemaVersion as number) ?? row.schemaVersion,
    stConsent: consentOf(raw.stConsent),
    stDeclined: (raw.stDeclined as string | null) ?? null,
  };
  const remoteCoterie = (raw.coterieId as string | null) ?? null;
  const coterieMoved = remoteCoterie !== row.coterieId && !associationBusy.has(row.id);
  if (coterieMoved) {
    next.coterieId = remoteCoterie;
    next.public = (raw.public as boolean) ?? !!remoteCoterie;
  }
  return { next, m, coterieMoved };
}

/* The stored row re-derives the merge, so another tab's unsent edits to it survive the snapshot */
function commitServerDoc(id: string, raw: Record<string, unknown>, recoveredAs: string | undefined, switchContext: boolean): void {
  const row = rows.get(id);
  if (!row) return;
  const remote = stripMetadata(raw);
  const { next, m, coterieMoved } = serverRow(row, raw, remote, recoveredAs);
  bumpItemsRev(id);
  updateRow(id, base => {
    const n = base === row ? next : serverRow(base, raw, remote, recoveredAs).next;
    return JSON.stringify(n) === JSON.stringify(base) ? null : n;
  });
  if (activeCharacterId.peek() !== id) return;
  if (m.changed) character.value = m.merged;
  if (JSON.stringify(next.stConsent) !== JSON.stringify(activeStConsent.peek())) activeStConsent.value = next.stConsent ?? null;
  if (next.stDeclined !== activeStDeclined.peek()) activeStDeclined.value = next.stDeclined ?? null;
  if (coterieMoved) followAssociation(id, row.coterieId, next.coterieId, switchContext);
}

function releaseHeldSnapshot(id: string): void {
  const held = heldSnapshots.get(id);
  if (!held) return;
  heldSnapshots.delete(id);
  applyServerDoc(id, held.raw, held.switchContext);
}

type GoneCheck = 'present' | 'missing' | 'denied' | 'offline';

/* A refused write or listener decides by a server read: only a positive missing drops the row */
async function confirmGone(id: string): Promise<GoneCheck> {
  if (deletedIds.has(id)) return 'missing';
  let read: CloudRead;
  try { read = await readOwnDocFromServer(id); } catch { return 'offline'; }
  if (deletedIds.has(id)) return 'missing';
  if (read.kind === 'doc') return 'present';
  const row = rows.get(id);
  if (row?.legacy) holdLegacy(id, `its cloud copy is ${read.kind}`);
  else if (row?.pendingCreate) return 'offline';
  else if (read.kind === 'missing') dropDeletedCharacter(id);
  else markUnreachable(id);
  return read.kind;
}

/* Never recreated: another device deleted it, or this one's unconfirmed delete landed. Returns the toast shown. */
function dropDeletedCharacter(id: string): string {
  const message = unresolvedDeletes.delete(id) ? 'Your earlier delete of this character went through.' : 'This character was deleted on another device.';
  deletedIds.add(id);
  pushQueue.delete(id);
  cancelSaveRetry(id);
  deleteRow(id);
  dropConsentRevoke(id);
  characterList.value = characterList.value.filter(c => c.id !== id);
  showToast(message, 'warning');
  if (readyCharId === id) readyCharId = null;
  if (activeCharacterId.peek() === id) {
    releaseOwnCharacter();
    activeCharacterId.value = null;
    resetCoterieContext();
    route('/vamp/', true);
  }
  return message;
}

/* Deletes whose outcome stayed unknown. The row keeps saving locally; its pushes wait until a server read decides. */
const unresolvedDeletes = new Set<string>();

/* A server copy proves the sheet survived; a positive missing proves the delete landed */
async function checkUnresolvedDelete(id: string): Promise<void> {
  if (!unresolvedDeletes.has(id)) return;
  let read: CloudRead;
  try { read = await readOwnDocFromServer(id); } catch { return; }
  if (read.kind === 'doc') sheetSurvived(id);
  else if (read.kind === 'missing' && unresolvedDeletes.has(id)) dropDeletedCharacter(id);
}

function sheetSurvived(id: string): void {
  if (!unresolvedDeletes.delete(id)) return;
  const row = rows.get(id);
  if (row && !pushBlocked(id) && rowPending(row)) void requestPush(id);
  if (activeCharacterId.peek() === id && !ownDocUnsub && readyCharId === id) watchOwnCharacter(id);
}

function pendCoterie(coterieId: string | null): void {
  if (activeCoterie.value !== coterieId) resetCoterieContext();
}

/* A failed load leaves activeCoterie null, never the previous one; a deleted Coterie drops the association. */
async function loadOwnCoterie(charId: string, coterieId: string | null, isCurrent: () => boolean): Promise<void> {
  if (!isCurrent()) return;
  if (!coterieId) { resetCoterieContext(); return; }
  pendCoterie(coterieId);
  let result: 'loaded' | 'missing' | 'superseded' | 'failed';
  try {
    result = await loadCoterie(coterieId);
  } catch (err) {
    console.warn('[Persist] Coterie load failed:', err);
    result = 'failed';
  }
  if (!isCurrent() || result !== 'missing') return;
  try { await clearDeletedCoterie(charId, coterieId); } catch {}
}

/* Clears only while the parent still points at the deleted Coterie, so a join elsewhere survives */
async function clearDeletedCoterie(charId: string, coterieId: string): Promise<void> {
  const ref = doc(db, 'characters', charId);
  let cleared = false;
  await runTransaction(db, async (txn) => {
    cleared = false;
    const snap = await txn.get(ref);
    if (!snap.exists() || (snap.data().coterieId ?? null) !== coterieId) return;
    /* Transaction reads come from the server, so this confirms the Coterie is gone */
    if ((await txn.get(doc(db, 'coteries', coterieId))).exists()) return;
    txn.update(ref, { coterieId: null, public: false, updatedAt: serverTimestamp() });
    cleared = true;
  });
  if (!cleared) return;
  patchRow(charId, r => (r.coterieId === coterieId ? { coterieId: null, public: false } : {}));
  dropCoterieFromUrl(charId, coterieId);
}

/* A load that failed offline leaves no listener, so reconnect retries the active sheet's own association */
function retryOwnCoterie(): void {
  const id = activeCharacterId.peek();
  const coterieId = id ? rows.get(id)?.coterieId ?? null : null;
  if (!id || !coterieId || !ownCharacterReady(id) || stDashboardActive.peek()) return;
  if (activeCoterie.peek() !== null || loadingCoterieId !== null) return;
  const gen = charLoadGen;
  void loadOwnCoterie(id, coterieId, () => gen === charLoadGen && activeCharacterId.peek() === id);
}

/* Owner URLs name the Coterie, so a detached sheet falls back to its id; replaceState is invisible to preact-router */
function dropCoterieFromUrl(charId: string, coterieId: string): void {
  if (activeCharacterId.peek() !== charId || typeof history === 'undefined') return;
  const m = /^\/vamp\/([^/]+)\/([^/]+)\/?$/.exec(window.location?.pathname ?? '');
  if (!m || m[1].toUpperCase() !== coterieId.toUpperCase() || m[2] === 'st') return;
  history.replaceState(null, '', `/vamp/${charId}`);
}

/* Warn once per session; retries stay silent */
let warnedLocalSaveFail = false;
let warnedLocalLoadFail = false;
let warnedCloudSaveFail = false;

/* offline: the server couldn't be reached; failed: it refused the write */
type PushOutcome = 'idle' | 'sent' | 'offline' | 'failed' | 'gone';

/* Cloud writes run one character at a time, so each character has at most one push in flight */
const pushQueue = new Set<string>();
const pushWaiters = new Map<string, Array<() => void>>();
let draining = false;
let inFlight: { id: string; done: Promise<void> } | null = null;
const deletedIds = new Set<string>();

/* Resolves once a push that started after this call has finished */
function requestPush(id: string): Promise<void> {
  pushQueue.add(id);
  const done = new Promise<void>(resolve => {
    const list = pushWaiters.get(id) ?? [];
    list.push(resolve);
    pushWaiters.set(id, list);
  });
  void drainPushes();
  return done;
}

async function drainPushes(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    while (pushQueue.size > 0) {
      const id = pushQueue.values().next().value as string;
      pushQueue.delete(id);
      const waiters = pushWaiters.get(id) ?? [];
      pushWaiters.delete(id);
      const done = pushCharacter(id).catch(err => console.warn('[Persist] push failed:', err));
      inFlight = { id, done };
      await done;
      inFlight = null;
      for (const resolve of waiters) resolve();
    }
  } finally {
    draining = false;
  }
}

/* The parent and the Notebook push separately, so neither ack waits on the other */
async function pushCharacter(id: string): Promise<void> {
  const uid = auth.currentUser?.uid;
  /* Never hands the SDK a write to queue offline: it would land on reconnect over whatever changed meanwhile.
     The online sweep pushes instead. */
  if (!uid || !navigator.onLine || !await getRow(id)) return;
  captureActive(id);
  const row = rows.get(id);
  if (!row || row.ownerId !== uid || deletedIds.has(id) || pushBlocked(id)) return;

  if (activeCharacterId.peek() === id && row.coterieId && activeCoterie.peek() === row.coterieId) {
    await syncMemberToCoterie(id, rowState(row), row.coterieId, row.slug);
  }

  let parent: PushOutcome;
  let notes: PushOutcome;
  /* The Notebook rule needs the parent doc, and a legacy row's Notebook waits for the parent's adoption */
  if (!rows.get(id)?.baseline) {
    parent = await pushParent(id, uid);
    notes = parent === 'sent' || parent === 'idle' ? await pushNotes(id, uid) : 'idle';
  } else {
    [parent, notes] = await Promise.all([pushParent(id, uid), pushNotes(id, uid)]);
  }
  if (deletedIds.has(id) || pushBlocked(id)) return;
  if (parent === 'gone' || notes === 'gone') {
    const found = await confirmGone(id);
    if (found === 'missing' || found === 'denied') return;
    /* The doc is there, so the refusal was about the write itself */
    if (parent === 'gone') parent = 'failed';
    if (notes === 'gone') notes = 'failed';
  }
  if ((parent === 'failed' || notes === 'failed') && !warnedCloudSaveFail) {
    warnedCloudSaveFail = true;
    showToast("Cloud save failed: your changes are saved on this device only, so others won't see them yet.", 'warning');
  }
  if (parent === 'failed' || notes === 'failed' || parent === 'offline' || notes === 'offline') {
    scheduleSaveRetry(id);
    return;
  }
  if (notesUnreconciled.has(id)) keepNotesRetry(id);
  else cancelSaveRetry(id);
  const now = rows.get(id);
  /* An edit made while the write was out has no other trigger once the ack advances the baseline */
  if ((parent === 'sent' || notes === 'sent') && now && rowPending(now)) pushQueue.add(id);
}

async function pushParent(id: string, uid: string): Promise<PushOutcome> {
  let row = rows.get(id);
  if (!row) return 'idle';
  if (!row.baseline) {
    let read: CloudRead;
    try { read = await readOwnDocFromServer(id); } catch { return 'offline'; }
    row = rows.get(id);
    if (!row || deletedIds.has(id)) return 'idle';
    if (read.kind === 'doc') {
      applyServerDoc(id, read.data, false);
      await legacyAdoptions.get(id);
    } else if (row.pendingCreate) {
      /* Denied too: rules without the missing-doc read clause refuse reading a doc not created yet */
      captureActive(id);
      return createParent(id, uid, rows.get(id)!);
    } else if (row.legacy) {
      holdLegacy(id, `its cloud copy is ${read.kind}`);
      return 'idle';
    } else {
      return 'gone';
    }
  }

  captureActive(id);
  row = rows.get(id);
  if (!row?.baseline) return 'idle';
  const state = rowState(row);
  const keys = dirtyKeys(state, row.baseline);
  if (keys.length === 0) return 'idle';
  const s = state as unknown as Record<string, unknown>;
  const sentState = parentJson(state);
  const atSend = row.baseline;
  const ref = doc(db, 'characters', id);
  let readRaw: Record<string, unknown> = {};
  let fields: Record<string, unknown> = {};
  let after: Record<string, unknown> = {};

  holdParent(id);
  let outcome: PushOutcome;
  try {
    /* Dirty keys only, each merged against the server copy, so a key another device changed stays theirs unless this
       one edited it too */
    await runTransaction(db, async (t) => {
      const snap = await t.get(ref);
      if (!snap.exists()) throw Object.assign(new Error('Character missing'), { code: 'not-found' });
      readRaw = snap.data();
      after = stripMetadata(readRaw) as unknown as Record<string, unknown>;
      fields = {};
      for (const k of keys) {
        let v = mergeKey(k, s[k], after[k], atSend[k]);
        if (k === 'items') v = healItems(v as Item[]);
        if (stableJson(v) !== stableJson(after[k])) fields[k] = v;
        after[k] = v;
      }
      if (Object.keys(fields).length === 0) return;
      if ('name' in fields) fields.slug = generateNameSlug(fields.name as string);
      t.update(ref, { ...firestoreSafe(fields), updatedAt: serverTimestamp() });
    });
    outcome = 'sent';
  } catch (err) {
    outcome = pushFailure(err);
    if (outcome === 'failed') console.warn('[Persist] Firestore save failed; edit kept locally:', err);
  }
  unholdParent(id);
  if (outcome === 'sent') ackParent(id, readRaw, fields, after, sentState, atSend);
  releaseHeldSnapshot(id);
  return outcome;
}

/* The sheet takes the server copy the push left */
function ackParent(
  id: string, readRaw: Record<string, unknown>, fields: Record<string, unknown>, after: Record<string, unknown>,
  sentState: KeyJson, atSend: KeyJson,
): void {
  captureActive(id);
  const row = rows.get(id);
  if (!row) return;
  const ack = (r: IDBCharacterRecord) => healMerged(ackCommit(rowState(r), after, sentState, r.baseline, atSend));
  const m = ack(row);
  if (row.baseline?.items === atSend.items) bumpItemsRev(id);
  updateRow(id, r => {
    const x = r === row ? m : ack(r);
    return { ...r, ...x.merged, baseline: x.baseline };
  });
  if (activeCharacterId.peek() === id && m.changed) character.value = m.merged;
  settleHeld(id, readRaw, fields);
}

/* A snapshot held meanwhile that the write's read already covered is replaced by the written copy, or it would roll the
   written keys back until their echo; an unclear order rereads */
function settleHeld(id: string, readRaw: Record<string, unknown>, fields: Record<string, unknown>): void {
  const held = heldSnapshots.get(id);
  if (!held) return;
  const order = writeOrder(held.raw.updatedAt, readRaw.updatedAt);
  if (order < 0 || (order === 0 && sameVersion(held.raw, readRaw))) {
    heldSnapshots.set(id, { raw: { ...readRaw, ...fields }, switchContext: held.switchContext });
  } else if (order === 0) {
    heldSnapshots.delete(id);
    void rereadParent(id, held.switchContext);
  }
}

/* Server write times: 0 when equal or either is missing, since a write that skips updatedAt keeps the old one */
function writeOrder(a: unknown, b: unknown): number {
  const x = a as { seconds?: unknown; nanoseconds?: number } | null | undefined;
  const y = b as { seconds?: unknown; nanoseconds?: number } | null | undefined;
  if (typeof x?.seconds !== 'number' || typeof y?.seconds !== 'number') return 0;
  return Math.sign(x.seconds !== y.seconds ? x.seconds - y.seconds : (x.nanoseconds ?? 0) - (y.nanoseconds ?? 0));
}

function sameVersion(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const { updatedAt: _a, ...x } = a;
  const { updatedAt: _b, ...y } = b;
  return stableJson(x) === stableJson(y);
}

/* A failed read retries on the save backoff until it lands or a newer snapshot arrives */
const rereadRetries = new Map<string, ReturnType<typeof setTimeout>>();
async function rereadParent(id: string, switchContext: boolean, attempt = 0): Promise<void> {
  let read: CloudRead;
  try {
    read = await readOwnDocFromServer(id);
  } catch {
    if (deletedIds.has(id) || !rows.has(id) || rereadRetries.has(id)) return;
    rereadRetries.set(id, setTimeout(() => {
      rereadRetries.delete(id);
      void rereadParent(id, switchContext, attempt + 1);
    }, saveRetryDelay(attempt)));
    return;
  }
  if (read.kind === 'doc' && !deletedIds.has(id)) applyServerDoc(id, read.data, switchContext);
}

function cancelReread(id: string): void {
  const t = rereadRetries.get(id);
  if (t) { clearTimeout(t); rereadRetries.delete(id); }
}

/* A transaction, so the create can't wait in the offline queue and stall every sheet's push. The create rule needs
   ownerId, name, schemaVersion, and createdAt. */
async function createParent(id: string, uid: string, row: IDBCharacterRecord): Promise<PushOutcome> {
  const state = rowState(row);
  const sent = parentJson(state);
  const ref = doc(db, 'characters', id);
  const data = {
    ...firestoreSafe(withoutNotes(state)),
    ownerId: uid,
    coterieId: row.coterieId,
    slug: generateNameSlug(state.name),
    public: !!row.coterieId,
    schemaVersion: row.schemaVersion,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  let landed = null as Record<string, unknown> | null;
  let read = false;
  try {
    await runTransaction(db, async (t) => {
      const snap = await t.get(ref);
      read = true;
      landed = snap.exists() ? snap.data() : null;
      if (!landed) t.set(ref, data);
    });
  } catch (err) {
    let failure = err;
    /* Rules without the missing-doc read clause deny the read; an own doc is readable under both, so this one is missing */
    if (!read && errCode(err) === 'permission-denied') {
      try { await runTransaction(db, async (t) => { t.set(ref, data); }); failure = null; } catch (e) { failure = e; }
    }
    if (failure) {
      if (pushFailure(failure) === 'offline') return 'offline';
      console.warn('[Persist] Firestore create failed; character kept locally:', failure);
      return 'failed';
    }
  }
  /* An earlier create landed without its ack: the cloud copy merges like a server read, and dirty keys push next */
  if (landed) applyServerDoc(id, landed, false);
  else {
    bumpItemsRev(id);
    patchRow(id, cur => ({ baseline: ackPush(cur.baseline, sent, undefined), pendingCreate: false }));
  }
  if (ownWatchPendingId === id && activeCharacterId.peek() === id) {
    ownWatchPendingId = null;
    attachOwnCharacterListener(id, ownWatchGen);
  }
  return 'sent';
}

/* A transaction merges against the cloud Notebook, like the parent push */
async function pushNotes(id: string, uid: string): Promise<PushOutcome> {
  if (notesUnreconciled.has(id)) return 'idle';
  let row = rows.get(id);
  if (!row || row.legacy) return 'idle';
  if (row.notesBaseline === undefined) {
    let remote: Note[] | null;
    try {
      const snap = await withDeadline(getDocFromServer(notesDoc(id)), NETWORK_DEADLINE_MS);
      if (snap.metadata.hasPendingWrites) return 'offline';
      remote = snap.exists() ? ((snap.data().notes as Note[]) ?? []) : null;
    } catch (err) {
      return errCode(err) === 'permission-denied' ? 'gone' : 'offline';
    }
    if (remote) {
      if (!await adoptNotes(id, remote)) return 'idle';
    } else {
      patchRow(id, r => ({ legacyNotes: false, notesBaseline: r.notesBaseline ?? NO_NOTEBOOK }));
    }
    row = rows.get(id);
    if (!row || deletedIds.has(id)) return 'idle';
  }
  captureActive(id);
  row = rows.get(id);
  if (!row) return 'idle';
  const toSubdoc = !!row.notesToSubdoc;
  if (!toSubdoc && !notesDirty(row.notes, row.notesBaseline)) return 'idle';
  const local = row.notes;
  const sent = stableJson(local);
  const atSend = row.notesBaseline;
  let written = local;
  try {
    await runTransaction(db, async (t) => {
      const snap = await t.get(notesDoc(id));
      const remote = snap.exists() ? ((snap.data().notes as Note[]) ?? []) : null;
      written = remote ? mergeKey(NOTES_KEY, local, remote, atSend) as Note[] : local;
      if (remote && stableJson(written) === stableJson(remote)) return;
      t.set(notesDoc(id), { ownerId: uid, notes: firestoreSafe(written), updatedAt: serverTimestamp() });
    });
  } catch (err) {
    const outcome = pushFailure(err);
    if (outcome === 'failed') console.warn('[Persist] Notebook save failed; kept locally:', err);
    return outcome;
  }
  captureActive(id);
  const now = rows.get(id);
  const ack = (r: IDBCharacterRecord): Partial<IDBCharacterRecord> => (r.notesBaseline === atSend
    ? { notes: mergeKey(NOTES_KEY, r.notes, written, sent) as Note[], notesBaseline: stableJson(written), notesToSubdoc: false }
    : { notesToSubdoc: false });
  const notes = now && ack(now).notes;
  patchRow(id, ack);
  if (notes && activeCharacterId.peek() === id && stableJson(notes) !== stableJson(now!.notes)) character.value = { ...character.peek(), notes };
  if (toSubdoc) {
    dropParentNotes(id);
  }
  return 'sent';
}

/* The Notebook rule refuses a write under a missing parent, and a transaction fails offline by design */
function pushFailure(err: unknown): PushOutcome {
  const code = errCode(err);
  if (code === 'permission-denied' || code === 'not-found') return 'gone';
  if (code === 'unavailable' || code === 'deadline-exceeded') return 'offline';
  return 'failed';
}

/* Per character, active or not; a landed push, a delete, or an undone edit ends it */
const saveRetries = new Map<string, { attempt: number; timer: ReturnType<typeof setTimeout> | null }>();

function scheduleSaveRetry(id: string): void {
  const prev = saveRetries.get(id);
  const attempt = prev?.attempt ?? 0;
  if (prev?.timer) clearTimeout(prev.timer);
  const entry = { attempt: attempt + 1, timer: null as ReturnType<typeof setTimeout> | null };
  entry.timer = setTimeout(() => { entry.timer = null; void retrySave(id); }, saveRetryDelay(attempt));
  saveRetries.set(id, entry);
}

/* No id cancels every retry */
function cancelSaveRetry(id?: string): void {
  for (const [key, entry] of saveRetries) {
    if (id !== undefined && key !== id) continue;
    if (entry.timer) clearTimeout(entry.timer);
    saveRetries.delete(key);
  }
}

/* Re-derives the diff at retry time from the live sheet, so an undone edit sends nothing */
async function retrySave(id: string): Promise<void> {
  await checkUnresolvedDelete(id);
  if (unresolvedDeletes.has(id)) { scheduleSaveRetry(id); return; }
  if (notesUnreconciled.has(id) && navigator.onLine) await retryNotesRead(id);
  captureActive(id);
  const row = rows.get(id);
  if (!auth.currentUser?.uid || deletedIds.has(id) || pushBlocked(id) || !row || row.ownerId !== auth.currentUser.uid) {
    cancelSaveRetry(id);
    return;
  }
  const unread = notesUnreconciled.has(id);
  /* Offline, the online sweep rereads it */
  if (unread && !navigator.onLine) { cancelSaveRetry(id); return; }
  if (rowPending(row)) await requestPush(id);
  else if (unread) keepNotesRetry(id);
  else cancelSaveRetry(id);
}

/* The browser can stay online through a failed Notebook read, so the save retry rereads it until one lands */
function keepNotesRetry(id: string): void {
  if (!saveRetries.get(id)?.timer) scheduleSaveRetry(id);
}

async function saveCharacter(snapshotId?: string, snapshotState?: CharacterState): Promise<void> {
  const id = snapshotId ?? activeCharacterId.value;
  const state = snapshotState ?? character.value;
  const uid = auth.currentUser?.uid;
  if (!id || !uid || deletedIds.has(id)) return;

  await getRow(id);
  const row = rows.get(id);
  if (!row || row.ownerId !== uid || deletedIds.has(id)) return;
  writeLocalEdits(id, state);
  const saved = rows.get(id)!;
  /* The retry's server read lets an unconfirmed delete's pushes resume */
  if (unresolvedDeletes.has(id) && !saveRetries.has(id)) scheduleSaveRetry(id);
  if (pushBlocked(id)) return;
  if (rowPending(saved)) {
    await requestPush(id);
  } else if (!notesUnreconciled.has(id)) {
    cancelSaveRetry(id);
  }
}

function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('deadline')), ms);
    p.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
  });
}

async function countOwnIdbCharacters(uid: string): Promise<number> {
  const all = await idbGetAll<IDBCharacterRecord>('characters');
  return all.filter(r => r.ownerId === uid).length;
}

export async function createCharacter(initial: Partial<CharacterState> = {}): Promise<string> {
  flushRollOutcome();
  const uid = auth.currentUser?.uid;
  if (!uid) throw new Error('Not authenticated');

  /* Firestore count and auth email, not IDB or the signal, so DevTools can't lift the cap */
  const isLinked = !!auth.currentUser?.email;
  const cap = isLinked ? MAX_CHARACTERS_LINKED : MAX_CHARACTERS_ANON;
  let count: number;
  if (!navigator.onLine) {
    count = await countOwnIdbCharacters(uid);
  } else {
    try {
      const q = query(collection(db, 'characters'), where('ownerId', '==', uid));
      /* Offline getDocs can stall, then answer from a possibly empty cache */
      const snap = await withDeadline(getDocs(q), 5000);
      count = snap.metadata.fromCache ? Math.max(snap.size, await countOwnIdbCharacters(uid)) : snap.size;
    } catch {
      count = await countOwnIdbCharacters(uid);
    }
  }
  if (count >= cap) {
    throw new Error(
      !isLinked
        ? `Anonymous users can create up to ${MAX_CHARACTERS_ANON} characters. Link your email to unlock ${MAX_CHARACTERS_LINKED}!`
        : `Character limit reached (${MAX_CHARACTERS_LINKED}), sorry!`,
    );
  }

  const state: CharacterState = { ...BLANK_CHARACTER, ...initial };
  const ref = doc(collection(db, 'characters'));
  insertRow({
    ...state,
    id: ref.id,
    ownerId: uid,
    coterieId: null,
    slug: generateNameSlug(state.name),
    public: false,
    schemaVersion: SCHEMA_VERSION,
    updatedAt: Date.now(),
    baseline: undefined,
    notesBaseline: undefined,
    pendingCreate: true,
    stConsent: null,
    stDeclined: null,
  });

  stopOwnCharacterWatch();
  character.value = state;
  activeCharacterId.value = ref.id;
  activeStConsent.value = null;
  activeStDeclined.value = null;
  resetCoterieContext();
  readyCharId = ref.id;
  /* Not awaited: offline, the push waits for a connection; the retry and the online and boot sweeps finish it */
  void requestPush(ref.id);
  return ref.id;
}

export class OfflineDeleteError extends Error {}
const NETWORK_DEADLINE_MS = 8000;
/* A transaction retries a few times with backoff before it gives up */
const TXN_SETTLE_MS = 60_000;
const OFFLINE_DELETE = "You're offline. Delete this character when you're back online.";

/* A server read under a deadline proves the connection before anything changes, since a sent delete can't be recalled.
   Null means no cloud copy. */
async function getOwnCharacterDocOnline(id: string): Promise<Record<string, unknown> | null> {
  if (!navigator.onLine) throw new OfflineDeleteError(OFFLINE_DELETE);
  try {
    /* The user asked for the delete, so an unreadable doc counts as already gone */
    const read = await readOwnDocFromServer(id);
    return read.kind === 'doc' ? read.data : null;
  } catch (err) {
    if (errCode(err) === 'unavailable' || (err as Error).message === 'deadline') throw new OfflineDeleteError(OFFLINE_DELETE);
    throw err;
  }
}

function waitForOnline(): Promise<void> {
  if (navigator.onLine) return Promise.resolve();
  return new Promise(resolve => window.addEventListener('online', () => resolve(), { once: true }));
}

type DeleteOutcome = 'deleted' | 'kept' | 'unknown';

/* An unanswered commit can land later, so a missing doc proves the delete at any time, but a present doc proves it
   failed only once the transaction has settled. Denied proves neither, so it ends as unknown. */
async function settleDelete(id: string, txn: Promise<void>, hadParent: boolean): Promise<DeleteOutcome> {
  let settled = null as boolean | null;
  const done = txn.then(() => { settled = true; }, () => { settled = false; });
  if (!hadParent) {
    await withDeadline(done, TXN_SETTLE_MS).catch(() => {});
    return settled === null ? 'unknown' : settled ? 'deleted' : 'kept';
  }
  const end = Date.now() + TXN_SETTLE_MS;
  let warned = false;
  for (;;) {
    if (settled === true) return 'deleted';
    if (!navigator.onLine && !warned) {
      warned = true;
      showToast('Waiting for a connection to confirm the delete.', 'warning');
    }
    await waitForOnline();
    try {
      const read = await readOwnDocFromServer(id);
      if (read.kind === 'missing') return 'deleted';
      if (settled === false) return read.kind === 'doc' ? 'kept' : 'unknown';
    } catch {}
    if (Date.now() > end) return 'unknown';
    await Promise.race([done, new Promise(r => setTimeout(r, 5000))]);
  }
}

/* Lets the character's pushes resume after a delete that didn't happen */
function undoDeleteHold(id: string): void {
  deletedIds.delete(id);
  const r = rows.get(id);
  if (r && rowPending(r)) void requestPush(id);
}

export async function deleteCharacter(id: string): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid) throw new Error('Not authenticated');
  const cloud = await getOwnCharacterDocOnline(id);
  await getRow(id);

  /* Holds every push for this character until the outcome is known, so nothing recreates the doc */
  deletedIds.add(id);
  pushQueue.delete(id);
  cancelSaveRetry(id);
  /* A create still out could land after the transaction, so the delete waits for it or doesn't happen */
  if (inFlight?.id === id && !await withDeadline(inFlight.done, NETWORK_DEADLINE_MS).then(() => true, () => false)) {
    undoDeleteHold(id);
    throw new OfflineDeleteError(OFFLINE_DELETE);
  }

  let deletedCoterie = false;
  let coterieId: string | null = null;
  let sawParent = false;
  const charRef = doc(db, 'characters', id);
  /* Parent, Notebook, and roster change commit together or not at all */
  const txn = runTransaction(db, async (t) => {
    deletedCoterie = false;
    /* Always read, since a create can land after the preflight. Rules without the missing-doc clause deny it for a missing doc. */
    let ps: DocumentSnapshot | null = null;
    try {
      ps = await t.get(charRef);
    } catch (err) {
      if (errCode(err) !== 'permission-denied') throw err;
    }
    sawParent = !!ps?.exists();
    /* A move since the preflight lands here; a doc deleted elsewhere had its roster cleaned there */
    const cid = sawParent ? ((ps!.data()?.coterieId as string | null | undefined) ?? null) : null;
    coterieId = cid;
    const coterieRef = cid ? doc(db, 'coteries', cid) : null;
    const cs = coterieRef ? await t.get(coterieRef) : null;
    /* An account the Storyteller removed drops only a leftover entry of this sheet, which a removal cut short leaves */
    if (coterieRef && cs?.exists() && !((cs.data().memberUids as string[]) ?? []).includes(uid)) {
      const members: CoterieMember[] = cs.data().members ?? [];
      if (members.some(m => m.characterId === id)) {
        t.update(coterieRef, { members: members.filter(m => m.characterId !== id), ...wStamp() });
      }
    } else if (coterieRef && cs?.exists()) {
      const data = cs.data();
      const uids: string[] = data.memberUids ?? [];
      const members: CoterieMember[] = data.members ?? [];
      const keepUid = await ownsOtherRosterSheet(t, uid, id, members);
      const remaining = keepUid ? uids : uids.filter(u => u !== uid);
      if (remaining.length === 0) {
        t.delete(coterieRef);
        deletedCoterie = true;
      } else {
        /* Drop the roster entry too, or it lingers as a phantom member */
        t.update(coterieRef, {
          memberUids: remaining,
          members: members.filter(m => m.characterId !== id),
          ...kickVoteFields(data.storytellerUid, data.stKickVotes, remaining, uid),
          ...wStamp(),
        });
      }
    }
    /* Rules deny deleting a missing doc */
    if (sawParent) t.delete(charRef);
    t.delete(notesDoc(id));
  });

  let outcome: DeleteOutcome;
  try {
    await withDeadline(txn, NETWORK_DEADLINE_MS);
    outcome = 'deleted';
  } catch (err) {
    void warnIfStaleBuild(err, coterieId);
    outcome = await settleDelete(id, txn, !!cloud || sawParent);
  }
  if (outcome === 'kept') {
    undoDeleteHold(id);
    throw new Error('Delete failed');
  }
  /* The row stays and keeps saving here, but pushes wait for a server read, so neither outcome is lost or recreated */
  if (outcome === 'unknown') {
    deletedIds.delete(id);
    unresolvedDeletes.add(id);
    scheduleSaveRetry(id);
    void txn.then(() => { if (unresolvedDeletes.has(id)) dropDeletedCharacter(id); }, () => {});
    throw new Error('Delete unconfirmed');
  }

  if (deletedCoterie && activeCoterie.value === coterieId) {
    stopCoterieListener();
    activeCoterie.value = null;
  }
  deleteRow(id);
  dropConsentRevoke(id);
  if (activeCharacterId.value === id) activeCharacterId.value = null;
  await loadCharacterList();
}

/* Every account-owned row with unpushed work, active or not; a row with an unknown cloud copy reads it first */
async function syncPending(): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid) return;

  const ids = new Set(rows.keys());
  try {
    for (const rec of await idbGetAll<IDBCharacterRecord>('characters')) if (rec.ownerId === uid) ids.add(rec.id);
  } catch {}

  for (const id of ids) {
    const row = await getRow(id);
    if (row && row.ownerId === uid && !pushBlocked(id) && rowPending(row)) void requestPush(id);
  }
}

function onOnline(): void {
  for (const id of unresolvedDeletes) void checkUnresolvedDelete(id);
  void syncPending();
  void retryNotesReads();
  retryOwnCoterie();
  processGiftQueue();
  const coterieId = activeCoterie.peek();
  if (coterieId && lastCoterieData) checkRemoved(coterieId, lastCoterieData);
}

/* Dropping the uid while another of the account's sheets is on the roster locks it out. Roster sheets are public, so
   the transaction reads each owner, and a sheet that joins after any earlier read still counts. */
async function ownsOtherRosterSheet(t: Transaction, uid: string, charId: string, members: CoterieMember[]): Promise<boolean> {
  for (const m of members) {
    if (m.characterId === charId) continue;
    try {
      const s = await t.get(doc(db, 'characters', m.characterId));
      if (s.exists() && s.data().ownerId === uid) return true;
    } catch (err) {
      if (errCode(err) !== 'permission-denied') throw err;
    }
  }
  return false;
}

/* Association fields never ride the autosave diff: create, join, leave, and a deleted Coterie write them in transactions */
function setRowCoterie(charId: string, coterieId: string | null): void {
  patchRow(charId, () => ({ coterieId, public: !!coterieId }));
}

async function syncMemberToCoterie(
  characterId: string,
  state: CharacterState,
  coterieId: string,
  slug: string,
): Promise<void> {
  try {
    /* Each write costs ~1 read per online player; slug is excluded since the roster holds the deduped form */
    const current = coterieState.value.members.find(m => m.characterId === characterId);
    if (memberSummaryEqual(current, buildMemberSummary(state))) return;

    const coterieRef = doc(db, 'coteries', coterieId);

    await runTransaction(db, async (txn) => {
      const coterieSnap = await txn.get(coterieRef);
      if (!coterieSnap.exists()) return;
      const members: CoterieMember[] = coterieSnap.data().members ?? [];
      /* Only an update, so a stale context can't re-enroll a character that left elsewhere */
      if (!members.some(m => m.characterId === characterId)) return;
      txn.update(coterieRef, {
        members: withRosterEntry(members, characterId, state, slug),
        ...wStamp(),
      });
    });
  } catch (err) {
    void warnIfStaleBuild(err, coterieId);
  }
}

/* The roster with this sheet's entry replaced or appended */
function withRosterEntry(members: CoterieMember[], characterId: string, state: CharacterState, slug: string): CoterieMember[] {
  const entry: CoterieMember = { characterId, slug: dedupeSlug(slug, characterId, members), ...buildMemberSummary(state) };
  const idx = members.findIndex(m => m.characterId === characterId);
  /* Initiative is table-owned (ST and SceneTools write it), so carry it through this write */
  const prevInit = idx >= 0 ? members[idx].initiative : undefined;
  if (prevInit !== undefined) entry.initiative = prevInit;
  const updated = [...members];
  if (idx >= 0) updated[idx] = entry; else updated.push(entry);
  return updated;
}

const charSaveTimer = onceTimer(() => { void saveCharacter(); }, 2000);
let coterieSaveTimer: ReturnType<typeof setTimeout> | null = null;
let charDisposer: (() => void) | null = null;
let coterieDisposer: (() => void) | null = null;
let coterieSaveRetry: ReturnType<typeof setTimeout> | null = null;
let coterieSaveFailures = 0;
let coterieSaving = false;
let coterieSaveQueued = false;
const MAX_COTERIE_SAVE_RETRIES = 5;

let idbChangeOff: (() => void) | null = null;

export function startAutoSave(): void {
  syncPending();
  void retryConsentRevokes();
  window.removeEventListener('online', onOnline);
  window.addEventListener('online', onOnline);
  idbChangeOff ??= onIdbChange(onOtherTabWrite);

  if (!charDisposer) {
    charDisposer = effect(() => {
      void character.value;
      const id = activeCharacterId.value;
      if (!id) return;
      charSaveTimer.schedule();
    });
  }

  if (!coterieDisposer) {
    coterieDisposer = effect(() => {
      void coterieState.value;
      void masqueradeClock.value;
      const id = activeCoterie.value;
      if (!id) return;
      /* Local edits only: saving on any signal change loops write→snapshot→write across tabs */
      if (coterieDirtyFields.value.size === 0 && !masqueradeDirty.value) return;
      /* Schedule once: resetting the timer lets busy roster snapshots starve the save */
      if (!coterieSaveTimer) {
        coterieSaveTimer = setTimeout(() => { coterieSaveTimer = null; saveCoterie(); }, 2000);
      }
    });
  }
}

export function stopAutoSave(): void {
  window.removeEventListener('online', onOnline);
  idbChangeOff?.();
  idbChangeOff = null;
  charSaveTimer.cancel();
  if (coterieSaveTimer) { clearTimeout(coterieSaveTimer); coterieSaveTimer = null; }
  if (coterieSaveRetry) { clearTimeout(coterieSaveRetry); coterieSaveRetry = null; }
  coterieSaveFailures = 0;
  cancelSaveRetry();
  if (charDisposer) { charDisposer(); charDisposer = null; }
  if (coterieDisposer) { coterieDisposer(); coterieDisposer = null; }
}

export async function flushSave(): Promise<void> {
  charSaveTimer.cancel();
  const id = activeCharacterId.peek();
  await saveCharacter(id ?? undefined, character.peek());
}

export function flushCoterieSave(): void {
  if (coterieSaveTimer) { clearTimeout(coterieSaveTimer); coterieSaveTimer = null; }
  void saveCoterie();
}

/* Debounced fields register here so pagehide pushes their drafts into the stores before saving */
const leaveFlushes = new Set<() => void>();
export function onLeaveFlush(flush: () => void): () => void {
  leaveFlushes.add(flush);
  return () => { leaveFlushes.delete(flush); };
}

/* Flushes debounced edits on tab close; pagehide fires on mobile, unlike beforeunload. */
window.addEventListener('pagehide', () => {
  flushRollOutcome();
  for (const flush of leaveFlushes) flush();
  void flushSave();
  flushCoterieSave();
});

/* /vamp/{code}/{slug} → character; owners skip the membership gate */
export async function resolveCoterieCharacter(
  rawCoterieCode: string,
  charSlug: string,
): Promise<{ characterId: string; isOwner: boolean }> {
  const uid = auth.currentUser?.uid;
  if (!uid) throw new Error('Not authenticated');

  const coterieCode = rawCoterieCode.trim().toUpperCase();
  const coterieSnap = await getDoc(doc(db, 'coteries', coterieCode));
  if (!coterieSnap.exists()) throw new Error(`Coterie "${coterieCode}" not found`);

  const coterieData = coterieSnap.data();
  const members: CoterieMember[] = coterieData.members ?? [];
  const member = members.find(m => m.slug === charSlug);
  if (!member) throw new Error(`No character "${charSlug}" found in this Coterie`);

  const charSnap = await getDoc(doc(db, 'characters', member.characterId));
  if (!charSnap.exists()) throw new Error('Character document not found');

  const isOwner = charSnap.data().ownerId === uid;
  if (!isOwner) {
    /* Consent, not ST status, admits a Storyteller; membership admits everyone else, an ST who plays here included. */
    const isMember = (coterieData.memberUids as string[] ?? []).includes(uid);
    const isStoryteller = (coterieData.storytellerUid ?? null) === uid;
    const stConsented = isStoryteller
      && consentMatchesSt(charSnap.data().stConsent as StConsent | undefined, uid, coterieData.stClaimId);
    if (!isMember && !stConsented) {
      throw new Error("Sorry, you don't have permission to peek at this sheet! Try another coffin.");
    }
  }

  return { characterId: member.characterId, isOwner };
}

export async function loadCharacterForViewing(
  rawCoterieCode: string,
  charSlug: string,
): Promise<{ state: CharacterState; coterieId: string; isOwner: boolean }> {
  const uid = auth.currentUser?.uid;
  if (!uid) throw new Error('Not authenticated');

  const coterieCode = rawCoterieCode.trim().toUpperCase();
  const coterieSnap = await getDoc(doc(db, 'coteries', coterieCode));
  if (!coterieSnap.exists()) throw new Error(`Coterie "${coterieCode}" not found`);

  const coterieData = coterieSnap.data();
  const members: CoterieMember[] = coterieData.members ?? [];
  const member = members.find(m => m.slug === charSlug);
  if (!member) throw new Error(`No character "${charSlug}" found in this Coterie`);

  const charSnap = await getDoc(doc(db, 'characters', member.characterId));
  if (!charSnap.exists()) throw new Error('Character document not found');

  const raw = charSnap.data();
  const isOwner = raw.ownerId === uid;
  /* Same gate as resolveCoterieCharacter */
  if (!isOwner) {
    const isMember = (coterieData.memberUids as string[] ?? []).includes(uid);
    const stConsented = (coterieData.storytellerUid ?? null) === uid
      && consentMatchesSt(raw.stConsent as StConsent | undefined, uid, coterieData.stClaimId);
    if (!isMember && !stConsented) {
      throw new Error("Sorry, you don't have permission to peek at this sheet! Try another coffin.");
    }
  }
  const state = stripMetadata(raw);

  return { state, coterieId: coterieCode, isOwner };
}

export async function loadCharacterPublic(
  charId: string,
): Promise<{ state: CharacterState; isOwner: boolean; coterieId: string | null }> {
  const uid = auth.currentUser?.uid;
  if (!uid) throw new Error('Not authenticated');

  const charSnap = await getDoc(doc(db, 'characters', charId));
  if (!charSnap.exists()) throw new Error('Character not found');

  const raw = charSnap.data();
  const state = stripMetadata(raw);
  const isOwner = raw.ownerId === uid;
  const coterieId: string | null = (raw.coterieId as string) ?? null;

  return { state, isOwner, coterieId };
}

let coterieUnsub: (() => void) | null = null;
let coterieListenerRetry: ReturnType<typeof setTimeout> | null = null;

const NO_DIRTY_FIELDS: ReadonlySet<CoterieOwnedField> = new Set();
const BLANK_COTERIE_STATS = (): CoterieState['stats'] => ({ Clout: 0, Cohesion: 0, Charm: 0, Claim: 0, Currency: 0 });
/* The last applied server stats: a stat that differs from it is this device's unsaved edit */
let coterieStatsBase: CoterieState['stats'] = BLANK_COTERIE_STATS();
/* A stats save in flight; the stats of a snapshot that lands meanwhile wait for its outcome */
let statsFlight: { sent: Partial<CoterieState['stats']>; held: { stats: CoterieState['stats']; at: unknown } | null } | null = null;
/* Stats a save committed, kept over every snapshot until one written after the save's read (so one that includes the
   commit) applies */
let statsAcked: { values: Partial<CoterieState['stats']>; readAt: unknown } | null = null;

function pinAcked(stats: CoterieState['stats'], at: unknown): CoterieState['stats'] {
  if (statsAcked && writeOrder(at, statsAcked.readAt) > 0) statsAcked = null;
  return pinStats(stats, statsAcked?.values);
}

/* Older entries carry straight quotes */
const curlNames = <T extends { name: string }>(members: T[]): T[] =>
  members.map(m => (m.name ? { ...m, name: smartQuotes(m.name) } : m));

function applyCoterie(data: Record<string, unknown>, dirty: ReadonlySet<CoterieOwnedField> = NO_DIRTY_FIELDS) {
  const members = curlNames((data.members as CoterieState['members']) ?? []);
  const havenItems = (data.havenItems as Item[]) ?? [];
  const giftQueue = (data.giftQueue as Gift[]) ?? [];
  const diceRolls = (data.diceRolls as RollLogEntry[]) ?? [];
  const storytellerUid = (data.storytellerUid as string | null) ?? null;
  const stClaimId = claimKey(data.stClaimId);
  const stKickVotes = (data.stKickVotes as string[]) ?? [];
  const remoteStats = { ...BLANK_COTERIE_STATS(), ...((data.stats as CoterieState['stats']) ?? {}) };
  /* The Clock applies unless our increment is in flight, so a stale snapshot can't revert it */
  if (data.masqueradeClock && !masqueradeDirty.value) {
    masqueradeClock.value = data.masqueradeClock as Clock;
  }
  /* A dirty field keeps its exact ref: saveCoterie's ref-equality guard-clear depends on it */
  const cur = coterieState.value;
  let stats = remoteStats;
  if (statsFlight) {
    statsFlight.held = { stats: remoteStats, at: data.updatedAt };
    stats = cur.stats;
  } else {
    const remote = pinAcked(remoteStats, data.updatedAt);
    stats = dirty.has('stats') ? mergeCoterieStats(cur.stats, remote, coterieStatsBase) : remote;
    coterieStatsBase = remote;
  }
  coterieState.value = {
    typeName: dirty.has('typeName') ? cur.typeName : ((data.typeName as string) ?? ''),
    stats,
    havenDescription: dirty.has('havenDescription') ? cur.havenDescription : ((data.havenDescription as string) ?? ''),
    havenPositives: dirty.has('havenPositives') ? cur.havenPositives : ((data.havenPositives as string[]) ?? []),
    havenNegatives: dirty.has('havenNegatives') ? cur.havenNegatives : ((data.havenNegatives as string[]) ?? []),
    members,
    havenItems,
    giftQueue,
    diceRolls,
    storytellerUid,
    stClaimId,
    stKickVotes,
  };
  processGiftQueue();
}

/* readAt: the doc version the save's transaction read, which a snapshot must be newer than to include the commit */
function settleStats(flight: NonNullable<typeof statsFlight>, ok: boolean, readAt?: unknown): void {
  if (statsFlight !== flight) return;
  statsFlight = null;
  if (ok && readAt != null) statsAcked = { values: { ...statsAcked?.values, ...flight.sent }, readAt };
  const cur = coterieState.peek();
  const held = flight.held ? pinAcked(flight.held.stats, flight.held.at) : null;
  const r = settleCoterieStats(cur.stats, coterieStatsBase, flight.sent, held, ok);
  coterieStatsBase = r.base;
  if (r.stats !== cur.stats) coterieState.value = { ...cur, stats: r.stats };
}

/* Only gifts the claim transaction removed are added, so none lands twice. A failed claim retries on the next
   Coterie snapshot or on reconnect; a crash between the commit and the local add loses that gift. */
let claiming = false;
let claimAgain = false;
/* Bumped by stopCoterieListener, so a claim hung on the old Coterie can't block or clear a newer one */
let claimGen = 0;
function processGiftQueue(): void {
  const mine = activeCharacterId.peek();
  const coterieId = activeCoterie.peek();
  if (!mine || !coterieId || !coterieState.peek().giftQueue.some(g => g.toCharacterId === mine)) return;
  if (claiming) { claimAgain = true; return; }
  claiming = true;
  claimAgain = false;
  const gen = claimGen;
  void claimGifts(coterieId, mine).finally(() => {
    if (gen !== claimGen) return;
    claiming = false;
    if (claimAgain) processGiftQueue();
  });
}

async function claimGifts(coterieId: string, charId: string): Promise<void> {
  const ref = doc(db, 'coteries', coterieId);
  let won: Gift[] = [];
  try {
    await runTransaction(db, async (txn) => {
      won = [];
      const snap = await txn.get(ref);
      if (!snap.exists()) return;
      const queue: Gift[] = snap.data().giftQueue ?? [];
      won = queue.filter(g => g.toCharacterId === charId);
      if (won.length) txn.update(ref, { giftQueue: queue.filter(g => g.toCharacterId !== charId), ...wStamp() });
    });
  } catch (err) {
    console.warn('[Gifts] Claim failed; it retries on the next Coterie update or reconnect:', err);
    void warnIfStaleBuild(err, coterieId);
    return;
  }
  if (won.length === 0) return;
  /* The item takes the gift id: two partial gifts from one stack share the source item's id */
  const items: Item[] = won.map(g => ({ ...g.item, id: g.id, equipped: false, containerId: null }));
  if (activeCharacterId.peek() === charId) {
    receiveItems(items);
    captureActive(charId);
  } else {
    const fresh = (r: IDBCharacterRecord) => items.filter(i => !r.items.some(x => x.id === i.id));
    const row = rows.get(charId);
    if (row && fresh(row).length) {
      patchRow(charId, r => (fresh(r).length ? { items: [...r.items, ...fresh(r)] } : {}));
      void requestPush(charId);
    }
  }
  for (const g of won) forceToast(giftRecipientToast(g), 'success', 'Incoming!');
}

export function clampGiftQty(amount: number, stackQty: number): number {
  const n = Number.isFinite(amount) ? Math.floor(amount) : 1;
  return Math.max(1, Math.min(n, stackQty));
}

/* Blocks a duplicate click while the gift write is in flight */
const givingItems = new Set<string>();

/* The stack shrinks only after the gift write lands, so a failed write can't vanish it */
export async function giveItem(itemId: string, toCharacterId: string, amount: number): Promise<void> {
  const coterieId = activeCoterie.value;
  const fromId = activeCharacterId.value;
  if (!coterieId || !fromId) return;
  if (givingItems.has(itemId)) return;
  const item = character.value.items.find(i => i.id === itemId);
  if (!item) return;
  const qty = clampGiftQty(amount, item.qty);

  const gift: Gift = {
    id: crypto.randomUUID(),
    item: { ...item, qty, equipped: false, containerId: null },
    fromCharacterId: fromId,
    fromDisplayName: giftDisplayName(character.value.name),
    toCharacterId,
    verb: pickVerb(),
    createdAt: Date.now(),
  };

  givingItems.add(itemId);
  try {
    const ref = doc(db, 'coteries', coterieId);
    await runTransaction(db, async (txn) => {
      const snap = await txn.get(ref);
      if (!snap.exists()) throw new Error('Coterie not found');
      const queue: Gift[] = snap.data().giftQueue ?? [];
      txn.update(ref, { giftQueue: [...queue, gift], ...wStamp() });
    });
  } catch (err) {
    void warnIfStaleBuild(err, coterieId);
    forceToast('Could not hand that over right now. Try again?', 'warning');
    return;
  } finally {
    givingItems.delete(itemId);
  }

  /* Free a departing container's children first; a partial stack keeps its bag */
  const current = character.value.items.find(i => i.id === itemId);
  if (current && isContainerItem(current) && qty >= current.qty) freeContainerChildren(itemId);
  removeQtyFromItem(itemId, qty);
  const recipient = coterieState.value.members.find(m => m.characterId === toCharacterId)?.name ?? 'them';
  forceToast(`Gave ${qty > 1 ? `${qty}× ` : ''}your ${item.name} to ${recipient}.`, 'info');
}

export function locationStore(target: string | null): 'char' | 'haven' {
  if (target === null || target === STASH_ID) return 'char';
  if (target === HAVEN_ID) return 'haven';
  if (character.value.items.some(i => i.id === target)) return 'char';
  if (coterieState.value.havenItems.some(i => i.id === target)) return 'haven';
  return 'char';
}

/* Every item move goes through here; true only once the move lands, so callers can toast honestly */
export async function relocate(itemId: string, target: string | null): Promise<boolean> {
  const inChar = character.value.items.some(i => i.id === itemId);
  const inHaven = !inChar && coterieState.value.havenItems.some(i => i.id === itemId);
  if (!inChar && !inHaven) return false;
  const dest = locationStore(target);
  if (inChar) {
    if (dest === 'char') { moveItem(itemId, target); return true; }
    return depositToHaven(itemId, target as string);
  }
  if (dest === 'haven') return moveHavenItem(itemId, target as string);
  return withdrawFromHaven(itemId, target);
}

type HavenStep = (haven: Item[], items: Item[]) => { haven: Item[]; items: Item[] } | null;

/* The Haven and the sheet's items commit in one transaction, the items merged against the server sheet like a push, so a
   crash between the stores can't duplicate or lose a subtree. Throws for a sheet with no cloud baseline; false on a no-op. */
async function havenTransfer(coterieId: string, charId: string, step: HavenStep): Promise<boolean> {
  await getRow(charId);
  captureActive(charId);
  const row = rows.get(charId);
  const atSend = row?.baseline;
  if (!row || !atSend || pushBlocked(charId) || deletedIds.has(charId)) throw new Error('Sheet not synced');
  const local = rowState(row).items;
  const sent = stableJson(local);
  const revAtSend = itemsRev(charId);
  const coterieRef = doc(db, 'coteries', coterieId);
  const charRef = doc(db, 'characters', charId);
  let written: Item[] | null = null;
  let readRaw: Record<string, unknown> = {};
  let reread = false;
  /* Sheet snapshots wait for the ack, as for a push, so a newer one can't be merged under the older written list */
  holdParent(charId);
  try {
    await runTransaction(db, async (t) => {
      written = null;
      const cs = await t.get(coterieRef);
      const ps = await t.get(charRef);
      if (!cs.exists() || !ps.exists()) throw new Error('Coterie or sheet missing');
      readRaw = ps.data();
      const merged = healItems(mergeKey('items', local, stripMetadata(readRaw).items, atSend.items) as Item[]);
      const next = step(cs.data().havenItems ?? [], merged);
      if (!next) return;
      written = healItems(next.items);
      t.update(coterieRef, { havenItems: next.haven, ...wStamp() });
      t.update(charRef, { items: firestoreSafe(written), updatedAt: serverTimestamp() });
    });
    if (written) {
      if (ackItems(charId, written, sent, atSend.items, revAtSend)) settleHeld(charId, readRaw, { items: written });
      /* A snapshot held since a newer ack is at least that new; with none, only a server read is */
      else reread = !heldSnapshots.has(charId);
    }
  } finally {
    unholdParent(charId);
    releaseHeldSnapshot(charId);
  }
  if (reread) void rereadParent(charId, false);
  return !!written;
}

/* Like ackParent for the items key alone; false when ackItemsKey skips it */
function ackItems(id: string, written: Item[], sent: string, baselineAtSend: string | undefined, revAtSend: number): boolean {
  captureActive(id);
  const rev = itemsRev(id);
  const ack = (r: IDBCharacterRecord) => ackItemsKey(r.items, r.baseline, written, sent, baselineAtSend, rev, revAtSend);
  const row = rows.get(id);
  const acked = !!row && !!ack(row);
  if (!acked) return false;
  bumpItemsRev(id);
  updateRow(id, r => {
    const x = ack(r);
    return x ? { ...r, items: healItems(x.items as Item[]), baseline: x.baseline } : null;
  });
  const items = rows.get(id)?.items;
  if (items && activeCharacterId.peek() === id && stableJson(items) !== stableJson(character.peek().items)) {
    character.value = { ...character.peek(), items };
  }
  return acked;
}

export async function depositToHaven(itemId: string, target: string = HAVEN_ID): Promise<boolean> {
  const coterieId = activeCoterie.value;
  const charId = activeCharacterId.value;
  if (!coterieId || !charId || !character.value.items.some(i => i.id === itemId)) return false;

  try {
    return await havenTransfer(coterieId, charId, (haven, items) => {
      /* Gone from the merged sheet means another device moved it first */
      const subtree = collectSubtree(items, itemId);
      if (subtree.length === 0) return null;
      /* A room deleted mid-deposit falls back to the root instead of orphaning the subtree */
      const root = (target !== HAVEN_ID && !haven.some(i => i.id === target && isContainerItem(i))) ? HAVEN_ID : target;
      const payload: Item[] = subtree.map(it =>
        it.id === itemId
          ? { ...it, equipped: false, containerId: root }
          : { ...it, equipped: false },
      );
      /* A double-triggered deposit can't duplicate the subtree */
      const existing = new Set(haven.map(i => i.id));
      const ids = new Set(subtree.map(i => i.id));
      return { haven: [...haven, ...payload.filter(p => !existing.has(p.id))], items: items.filter(i => !ids.has(i.id)) };
    });
  } catch (err) {
    void warnIfStaleBuild(err, coterieId);
    forceToast('Could not reach the Haven right now. Try again?', 'warning');
    return false;
  }
}

export async function setMyInitiative(value: number | null): Promise<void> {
  const coterieId = activeCoterie.value;
  const charId = activeCharacterId.value;
  if (!coterieId || !charId) return;
  const ref = doc(db, 'coteries', coterieId);
  try {
    await runTransaction(db, async (txn) => {
      const snap = await txn.get(ref);
      if (!snap.exists()) return;
      const members: CoterieMember[] = snap.data().members ?? [];
      const idx = members.findIndex(m => m.characterId === charId);
      if (idx < 0) return;
      const updated = [...members];
      const m = { ...updated[idx] };
      if (value === null) delete m.initiative; else m.initiative = value;
      updated[idx] = m;
      txn.update(ref, { members: updated, ...wStamp() });
    });
  } catch (err) {
    void warnIfStaleBuild(err, coterieId);
  }
}

/* false when the roll didn't land */
export async function appendCoterieRoll(entry: RollLogEntry, coterieId = activeCoterie.value): Promise<boolean> {
  if (!coterieId) return false;
  try {
    const ref = doc(db, 'coteries', coterieId);
    return await runTransaction(db, async (txn) => {
      const snap = await txn.get(ref);
      if (!snap.exists()) return false;
      const rolls: RollLogEntry[] = snap.data().diceRolls ?? [];
      txn.update(ref, { diceRolls: [entry, ...rolls].slice(0, 50), ...wStamp() });
      return true;
    });
  } catch (err) {
    console.warn('[Dice] Coterie roll write failed:', err);
    void warnIfStaleBuild(err, coterieId);
    return false;
  }
}

/* Idempotent: a stale click finds nothing, so two members can't both grab it */
export async function withdrawFromHaven(havenItemId: string, target: string | null = null): Promise<boolean> {
  const coterieId = activeCoterie.value;
  const charId = activeCharacterId.value;
  if (!coterieId || !charId) return false;

  try {
    return await havenTransfer(coterieId, charId, (haven, items) => {
      const subtree = collectSubtree(haven, havenItemId);
      if (subtree.length === 0) return null;
      let root = target;
      if (root !== null && root !== STASH_ID) {
        const dest = items.find(i => i.id === root);
        if (!dest || !isContainerItem(dest)) root = null;
      }
      const ids = new Set(subtree.map(i => i.id));
      const have = new Set(items.map(i => i.id));
      const payload = subtree
        .filter(it => !have.has(it.id))
        .map(it => (it.id === havenItemId ? { ...it, equipped: false, containerId: root } : { ...it, equipped: false }));
      return { haven: haven.filter(i => !ids.has(i.id)), items: [...items, ...payload] };
    });
  } catch (err) {
    void warnIfStaleBuild(err, coterieId);
    forceToast('Could not reach the Haven right now. Try again?', 'warning');
    return false;
  }
}

/* The subtree follows because children point at the item id */
export async function moveHavenItem(id: string, target: string): Promise<boolean> {
  const coterieId = activeCoterie.value;
  if (!coterieId) return false;
  const ref = doc(db, 'coteries', coterieId);
  let moved = false;
  try {
    await runTransaction(db, async (txn) => {
      moved = false;
      const snap = await txn.get(ref);
      if (!snap.exists()) return;
      const haven: Item[] = snap.data().havenItems ?? [];
      const item = haven.find(i => i.id === id);
      if (!item) return;
      if (target !== HAVEN_ID) {
        if (target === id || isDescendant(haven, id, target)) return;
        const dest = haven.find(i => i.id === target);
        if (!dest || !isContainerItem(dest)) return;
      }
      moved = true;
      txn.update(ref, {
        havenItems: haven.map(i => i.id === id ? { ...i, containerId: target, equipped: false } : i),
        ...wStamp(),
      });
    });
  } catch (err) {
    void warnIfStaleBuild(err, coterieId);
    forceToast('Could not move that Haven item right now. Try again?', 'warning');
    return false;
  }
  return moved;
}

export function strandsHavenContents(haven: Item[], id: string, patch: Partial<Omit<Item, 'id'>>): boolean {
  const item = haven.find(i => i.id === id);
  return !!item && isContainerItem(item) && !isContainerItem({ ...item, ...patch }) && haven.some(i => i.containerId === id);
}

export const HAVEN_CONTAINER_HOLDS_ITEMS = 'That container holds items now, so it stays a container.';

/* Transaction, since havenItems is externally owned and never dirty-gated */
export async function updateHavenItem(id: string, patch: Partial<Omit<Item, 'id'>>): Promise<void> {
  const coterieId = activeCoterie.value;
  if (!coterieId) return;
  const ref = doc(db, 'coteries', coterieId);
  let refused = false;
  try {
    await runTransaction(db, async (txn) => {
      refused = false;
      const snap = await txn.get(ref);
      if (!snap.exists()) return;
      const haven: Item[] = snap.data().havenItems ?? [];
      if (strandsHavenContents(haven, id, patch)) { refused = true; return; }
      txn.update(ref, { havenItems: haven.map(i => (i.id === id ? { ...i, ...patch } : i)), ...wStamp() });
    });
  } catch (err) {
    void warnIfStaleBuild(err, coterieId);
    forceToast('Could not update that Haven item right now. Try again?', 'warning');
    return;
  }
  if (refused) forceToast(HAVEN_CONTAINER_HOLDS_ITEMS, 'warning');
}

/* Children spill up to the removed item's location, so contents are never destroyed */
export async function removeHavenItem(id: string): Promise<boolean> {
  const coterieId = activeCoterie.value;
  if (!coterieId) return false;
  const ref = doc(db, 'coteries', coterieId);
  let dropped = false;
  try {
    await runTransaction(db, async (txn) => {
      dropped = false;
      const snap = await txn.get(ref);
      if (!snap.exists()) return;
      const haven: Item[] = snap.data().havenItems ?? [];
      const removed = haven.find(i => i.id === id);
      if (!removed) return;
      const fallback = removed.containerId ?? HAVEN_ID;
      const next = haven
        .filter(i => i.id !== id)
        .map(i => i.containerId === id ? { ...i, containerId: fallback } : i);
      dropped = true;
      txn.update(ref, { havenItems: next, ...wStamp() });
    });
  } catch (err) {
    void warnIfStaleBuild(err, coterieId);
    forceToast('Could not remove that Haven item right now. Try again?', 'warning');
    return false;
  }
  return dropped;
}

/* Relative qty change resolved inside the transaction, so rapid clicks can't lose updates. */
export async function adjustHavenItemQty(id: string, delta: number): Promise<void> {
  const coterieId = activeCoterie.value;
  if (!coterieId) return;
  const ref = doc(db, 'coteries', coterieId);
  try {
    await runTransaction(db, async (txn) => {
      const snap = await txn.get(ref);
      if (!snap.exists()) return;
      const haven: Item[] = snap.data().havenItems ?? [];
      txn.update(ref, { havenItems: haven.map(i => (i.id === id ? { ...i, qty: Math.max(1, i.qty + delta) } : i)), ...wStamp() });
    });
  } catch (err) {
    void warnIfStaleBuild(err, coterieId);
    forceToast('Could not update quantity right now. Try again?', 'warning');
  }
}

/* Bumped per loadCoterie and on every stop, so a superseded load never attaches a listener. */
let coterieLoadGen = 0;

/* The Coterie a load is fetching, so a teardown scoped to another Coterie leaves that load alone */
let loadingCoterieId: string | null = null;
/* The last applied server data, so metadata-only snapshots don't re-apply it */
let lastCoterieJson: string | null = null;
let lastCoterieData: Record<string, unknown> | null = null;

export async function loadCoterie(coterieId: string): Promise<'loaded' | 'missing' | 'superseded'> {
  const gen = ++coterieLoadGen;
  loadingCoterieId = coterieId;
  if (coterieUnsub) { coterieUnsub(); coterieUnsub = null; }
  if (coterieListenerRetry) { clearTimeout(coterieListenerRetry); coterieListenerRetry = null; }

  /* Unsaved edits belong to the previous Coterie */
  clearCoterieDirty();
  masqueradeDirty.value = false;
  statsFlight = null;
  statsAcked = null;

  let snap;
  try {
    snap = await getDoc(doc(db, 'coteries', coterieId));
  } catch (err) {
    if (gen === coterieLoadGen) {
      loadingCoterieId = null;
      resetCoterieContext();
    }
    throw err;
  }
  if (gen !== coterieLoadGen) return 'superseded';
  loadingCoterieId = null;
  if (!snap.exists()) {
    resetCoterieContext();
    /* Offline, getDoc answers from the cache, and only the server can say a Coterie is gone */
    if (snap.metadata.fromCache) throw new Error("Couldn't reach the Coterie. Check your connection and try again.");
    return 'missing';
  }
  const data = snap.data();
  /* Code first: applyCoterie's gift claims read activeCoterie */
  batch(() => {
    activeCoterie.value = coterieId;
    applyCoterie(data);
  });
  lastCoterieJson = stableJson(data);
  lastCoterieData = data;

  attachCoterieListener(coterieId, gen, false);
  if (!snap.metadata.fromCache) checkRemoved(coterieId, data);
  return 'loaded';
}

function onCoterieSnapshot(coterieId: string, gen: number, snap: DocumentSnapshot): void {
  if (gen !== coterieLoadGen) return;
  if (!snap.exists()) {
    if (!snap.metadata.fromCache) dropDeletedCoterie(coterieId);
    return;
  }
  /* Skip local write echoes */
  if (snap.metadata.hasPendingWrites) return;
  const data = snap.data();
  const json = stableJson(data);
  /* Unchanged data gets a claim pass and a detach pass too, since a failed one retries on any snapshot */
  if (json === lastCoterieJson) {
    processGiftQueue();
    if (!snap.metadata.fromCache) checkRemoved(coterieId, data);
    return;
  }
  lastCoterieJson = json;
  lastCoterieData = data;
  applyCoterie(data, coterieDirtyFields.value);
  checkRemoved(coterieId, data);
}

let coterieResync: Promise<void> | null = null;
/* A denied listener can drop the other listeners' snapshot of the same commit, and getDocFromServer can answer from
   that stalled view, so this reads through a transaction */
function resyncCoterie(): void {
  const coterieId = activeCoterie.peek();
  if (!coterieId || coterieResync) return;
  const gen = coterieLoadGen;
  const ref = doc(db, 'coteries', coterieId);
  coterieResync = runTransaction(db, t => t.get(ref))
    .then(snap => onCoterieSnapshot(coterieId, gen, snap), err => console.warn('[CoterieSync] resync failed:', err))
    .finally(() => { coterieResync = null; });
}

/* Firestore ends a listener on error, so retry once; a second failure tells the user */
function attachCoterieListener(coterieId: string, gen: number, retried: boolean): void {
  /* Metadata changes included: the server confirming a cached missing doc changes only metadata */
  coterieUnsub = onSnapshot(doc(db, 'coteries', coterieId), { includeMetadataChanges: true }, snap => onCoterieSnapshot(coterieId, gen, snap), err => {
    console.warn('[CoterieSync] listener failed:', err);
    if (gen !== coterieLoadGen) return;
    coterieUnsub = null;
    if (retried) {
      showToast('Lost the live connection to your Coterie. Reload to see updates from the others.', 'warning');
      return;
    }
    coterieListenerRetry = setTimeout(() => {
      coterieListenerRetry = null;
      if (gen === coterieLoadGen && activeCoterie.value === coterieId) attachCoterieListener(coterieId, gen, true);
    }, 30_000);
  });
}

/* A join, leave, or delete in flight on this sheet clears the association and toasts by itself */
function dropDeletedCoterie(coterieId: string): void {
  resetCoterieContext();
  const charId = activeCharacterId.peek();
  if (!charId || associationBusy.has(charId) || deletedIds.has(charId)) return;
  if (rows.get(charId)?.coterieId !== coterieId) return;
  clearDeletedCoterie(charId, coterieId).catch(() => {});
  if (!stDashboardActive.peek()) showToast('Your Coterie no longer exists.', 'warning');
}

/* Read right after starting loadCoterie, it names that load */
export function coterieLoadGeneration(): number {
  return coterieLoadGen;
}

/* With a generation, stops only while that load owns the listener or the in-flight load,
   so an outgoing page can't cancel a newer load of the same Coterie */
export function stopCoterieListener(gen?: number) {
  if (gen !== undefined && gen !== coterieLoadGen) return;
  coterieLoadGen++;
  loadingCoterieId = null;
  lastCoterieJson = null;
  lastCoterieData = null;
  statsFlight = null;
  statsAcked = null;
  if (coterieUnsub) { coterieUnsub(); coterieUnsub = null; }
  if (coterieListenerRetry) { clearTimeout(coterieListenerRetry); coterieListenerRetry = null; }
  claimGen++;
  claiming = false;
  claimAgain = false;
}

export async function saveCoterie(): Promise<void> {
  const id = activeCoterie.value;
  const uid = auth.currentUser?.uid;
  if (!id || !uid) return;
  /* One write at a time, rerun once if an edit lands mid-write; overlap double-counts failures */
  if (coterieSaving) { coterieSaveQueued = true; return; }

  /* Dirty fields only, so a stale field never overwrites another client's write */
  const dirtyAtWrite = coterieDirtyFields.value;
  const writeClock = masqueradeDirty.value;
  if (dirtyAtWrite.size === 0 && !writeClock) return;

  const c = coterieState.value;
  const clockAtWrite = masqueradeClock.value;
  const fields: Record<string, unknown> = wStamp();
  const stamp = Object.keys(fields).length;
  for (const f of dirtyAtWrite) if (f !== 'stats') fields[f] = c[f];
  /* Per-stat field paths, so the other players' stats stay theirs */
  const sent = dirtyAtWrite.has('stats') ? changedCoterieStats(c.stats, coterieStatsBase) : {};
  for (const [k, v] of Object.entries(sent)) fields[`stats.${k}`] = v;
  if (writeClock) fields.masqueradeClock = clockAtWrite;
  if (Object.keys(fields).length === stamp) {
    clearCoterieDirty(['stats']);
    return;
  }
  const flight = Object.keys(sent).length ? { sent, held: null } : null;
  statsFlight = flight;
  coterieSaving = true;
  const ref = doc(db, 'coteries', id);
  let readAt: unknown;
  try {
    /* A transaction, so its read dates the commit for settleStats */
    await runTransaction(db, async (t) => {
      const snap = await t.get(ref);
      if (!snap.exists()) throw new Error('Coterie not found');
      readAt = snap.data().updatedAt;
      t.update(ref, fields);
    });
    coterieSaveFailures = 0;
    if (coterieSaveRetry) { clearTimeout(coterieSaveRetry); coterieSaveRetry = null; }
    /* Only fields unchanged mid-write clear (ref equality; every mutation replaces the object) */
    const now = coterieState.value;
    clearCoterieDirty([...dirtyAtWrite].filter(f => now[f] === c[f]));
    if (writeClock && masqueradeClock.value === clockAtWrite) masqueradeDirty.value = false;
    if (flight) settleStats(flight, true, readAt);
  } catch (err) {
    if (flight) settleStats(flight, false);
    console.error('[Coterie] saveCoterie failed:', err);
    void warnIfStaleBuild(err, id);
    /* Offline only waits; otherwise a stuck-dirty client ignores snapshots, so give up after repeated failures */
    const offline = !navigator.onLine || errCode(err) === 'unavailable';
    if (offline || coterieSaveFailures < MAX_COTERIE_SAVE_RETRIES) {
      if (!offline) coterieSaveFailures++;
      if (!coterieSaveRetry) {
        coterieSaveRetry = setTimeout(() => { coterieSaveRetry = null; saveCoterie(); }, 3000);
      }
    } else {
      coterieSaveFailures = 0;
      clearCoterieDirty();
      masqueradeDirty.value = false;
      showToast("Couldn't save your Coterie changes after several tries, so they were discarded. Check your connection and try again.", 'error');
    }
  } finally {
    coterieSaving = false;
    if (coterieSaveQueued) { coterieSaveQueued = false; saveCoterie(); }
  }
}

const LOBBY_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

async function generateLobbyCode(): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const bytes = crypto.getRandomValues(new Uint8Array(5));
    const code = Array.from(bytes, b => LOBBY_CHARS[b % LOBBY_CHARS.length]).join('');
    const existing = await getDoc(doc(db, 'coteries', code));
    if (!existing.exists()) return code;
  }
  throw new Error('Could not generate a unique lobby code after 10 attempts');
}

export async function createCoterie(initial: Partial<CoterieState> = {}): Promise<string> {
  const uid = auth.currentUser?.uid;
  if (!uid) throw new Error('Not authenticated');

  const state: CoterieState = { ...blankCoterie(), ...initial };

  const code = await generateLobbyCode();
  const ref = doc(db, 'coteries', code);
  const defaultClock: Clock = { id: 'masquerade', name: 'The Masquerade', segments: 8, filled: 0 };

  /* Without the load, the creator never gets live updates */
  const charId = activeCharacterId.value;
  const sheet = character.value;
  if (charId) associationBusy.add(charId);
  try {
    if (charId) {
      pendCoterie(code);
      await landCreate(charId);
    }
    const charRef = charId ? doc(db, 'characters', charId) : null;
    /* The Coterie, its first roster entry, and the sheet's association commit together */
    await runTransaction(db, async (t) => {
      if ((await t.get(ref)).exists()) throw new Error('That Coterie code was just taken. Try again.');
      if (charRef && !(await t.get(charRef)).exists()) throw new Error(NOT_IN_CLOUD);
      t.set(ref, {
        ...state,
        members: charId ? withRosterEntry([], charId, sheet, generateNameSlug(sheet.name)) : [],
        masqueradeClock: defaultClock,
        memberUids: [uid],
        createdAt: serverTimestamp(),
        ...wStamp(),
      });
      if (charRef) t.update(charRef, { coterieId: code, public: true, updatedAt: serverTimestamp() });
    }).catch(err => {
      if (isDenied(err)) throw new Error(STALE_BUILD_MSG);
      throw err;
    });
    if (charId) setRowCoterie(charId, code);
    await loadCoterie(code);
  } catch (err) {
    /* The panel reports no Coterie, so the roster sync must not target it either */
    if (activeCoterie.value !== code) resetCoterieContext();
    throw err;
  } finally {
    if (charId) associationBusy.delete(charId);
  }

  return code;
}

const NOT_IN_CLOUD = "This character hasn't reached the cloud yet. Check your connection and try again.";

/* The roster rule reads the sheet's owner from its doc, so a sheet still waiting on its create can't be enrolled yet */
async function landCreate(charId: string): Promise<void> {
  if ((await getRow(charId))?.pendingCreate) await requestPush(charId);
}

export async function joinCoterie(rawCode: string): Promise<void> {
  const uid = auth.currentUser?.uid;
  const charId = activeCharacterId.value;
  /* Snapshotted: the join finishes for this character even if another one loads mid-join */
  const state = character.value;
  if (!uid || !charId) return;

  const coterieId = rawCode.trim().toUpperCase();
  const ref = doc(db, 'coteries', coterieId);
  const charRef = doc(db, 'characters', charId);
  associationBusy.add(charId);
  try {
    await landCreate(charId);
    const slug = generateNameSlug(state.name);
    /* The uid, the roster entry, and the sheet's association commit together, so a join can't leave a member with no
       roster entry. The sheet must be in the cloud, since the roster rule reads its owner. */
    await runTransaction(db, async (txn) => {
      const snap = await txn.get(ref);
      if (!snap.exists()) throw new Error(`No Coterie found with code "${coterieId}"`);
      if (!(await txn.get(charRef)).exists()) throw new Error(NOT_IN_CLOUD);
      const data = snap.data();
      const uids: string[] = data.memberUids ?? [];
      const members: CoterieMember[] = data.members ?? [];
      if (members.length >= ROSTER_MAX && !members.some(m => m.characterId === charId)) throw new Error(ROSTER_FULL_MSG);
      txn.update(ref, {
        memberUids: uids.includes(uid) ? uids : [...uids, uid],
        members: withRosterEntry(members, charId, state, slug),
        joinSheet: charId,
        ...wStamp(),
      });
      txn.update(charRef, { coterieId, public: true, updatedAt: serverTimestamp() });
    }).catch(err => {
      if (isDenied(err)) throw new Error(STALE_BUILD_MSG);
      throw err;
    });
    setRowCoterie(charId, coterieId);

    activeCoterie.value = coterieId;
    const result = await loadCoterie(coterieId);
    if (result === 'missing') throw new Error(`No Coterie found with code "${coterieId}"`);
    /* A sheet load that raced the join resets the context without the association, so load it again */
    if (activeCharacterId.peek() === charId && activeCoterie.peek() !== coterieId) {
      const gen = charLoadGen;
      await loadOwnCoterie(charId, coterieId, () => gen === charLoadGen && activeCharacterId.peek() === charId);
    }
  } finally {
    associationBusy.delete(charId);
  }
}

/* Deletes the Coterie if this was its last member; the character can rejoin by code */
export async function leaveCoterie(): Promise<void> {
  const uid = auth.currentUser?.uid;
  const coterieId = activeCoterie.value;
  const charId = activeCharacterId.value;
  if (!uid || !coterieId || !charId) return;

  /* A thrown transaction leaves local state intact for handleLeave to toast */
  const ref = doc(db, 'coteries', coterieId);
  associationBusy.add(charId);
  try {
    /* The roster and the character's association change together, so neither outlives the other */
    await runTransaction(db, async (txn) => {
      const snap = await txn.get(ref);
      const data = snap.exists() ? snap.data() : null;
      const members: CoterieMember[] = data?.members ?? [];
      if (data && !((data.memberUids as string[]) ?? []).includes(uid)) {
        /* The Storyteller removed this account; a removal cut short leaves this sheet's entry for it to drop */
        if (members.some(m => m.characterId === charId)) {
          txn.update(ref, { members: members.filter(m => m.characterId !== charId), ...wStamp() });
        }
      } else if (data) {
        const uids: string[] = data.memberUids ?? [];
        const keepUid = await ownsOtherRosterSheet(txn, uid, charId, members);
        const remaining = keepUid ? uids : uids.filter(u => u !== uid);
        if (remaining.length === 0) {
          txn.delete(ref);
        } else {
          /* The leaver may have been the last holdout, so the remaining votes can clear the seat here */
          txn.update(ref, {
            memberUids: remaining,
            members: members.filter(m => m.characterId !== charId),
            ...kickVoteFields(data.storytellerUid, data.stKickVotes, remaining, uid),
            ...wStamp(),
          });
        }
      }
      txn.update(doc(db, 'characters', charId), { coterieId: null, public: false, updatedAt: serverTimestamp() });
    }).catch(err => {
      if (isDenied(err)) throw new Error(STALE_BUILD_MSG);
      throw err;
    });
    setRowCoterie(charId, null);
    dropCoterieFromUrl(charId, coterieId);
  } finally {
    associationBusy.delete(charId);
  }

  resetCoterieContext();
  activeStConsent.value = null;
  activeStDeclined.value = null;
  await revokeAfterLeave(charId, uid);
}

/* Leaving revokes consent; the ST can't clear other players' consent, so do our own here.
   Queued before the write, so a hung or refused revoke retries on the next boot. */
async function revokeAfterLeave(charId: string, uid: string): Promise<void> {
  const entry = queueConsentRevoke(charId, uid);
  const revoked = revokeConsent(charId, entry.at).then(() => { dropConsentRevoke(charId, entry.value); return true; }, () => false);
  if (!await withDeadline(revoked, NETWORK_DEADLINE_MS).catch(() => false)) {
    showToast("Couldn't remove your Storyteller's access yet. Vamp will keep trying.", 'warning');
  }
}

const detaching = new Set<string>();

/* The Storyteller removed this account: its uid is gone, but only the owner can clear the sheet's association (and drop
   an entry a removal cut short left), so this client does, and follows it like a leave seen from another device */
function checkRemoved(coterieId: string, data: Record<string, unknown>): void {
  const uid = auth.currentUser?.uid;
  const charId = activeCharacterId.peek();
  if (!uid || !charId || detaching.has(charId) || associationBusy.has(charId) || deletedIds.has(charId)) return;
  if (stDashboardActive.peek() || rows.get(charId)?.coterieId !== coterieId) return;
  if (((data.memberUids as string[]) ?? []).includes(uid)) return;
  detaching.add(charId);
  void detachRemoved(charId, coterieId, uid)
    .catch(err => {
      console.warn('[CoterieSync] detach after removal failed:', err);
      void warnIfStaleBuild(err, coterieId, (d, u) => !isMemberOf(d, u));
    })
    .finally(() => detaching.delete(charId));
}

async function detachRemoved(charId: string, coterieId: string, uid: string): Promise<void> {
  const ref = doc(db, 'characters', charId);
  let cleared = false;
  await runTransaction(db, async (txn) => {
    cleared = false;
    const snap = await txn.get(ref);
    if (!snap.exists() || (snap.data().coterieId ?? null) !== coterieId) return;
    const coterieRef = doc(db, 'coteries', coterieId);
    const cs = await txn.get(coterieRef);
    if (cs.exists()) {
      const data = cs.data();
      if (((data.memberUids as string[]) ?? []).includes(uid)) return;
      const members: CoterieMember[] = data.members ?? [];
      if (members.some(m => m.characterId === charId)) {
        txn.update(coterieRef, { members: members.filter(m => m.characterId !== charId), ...wStamp() });
      }
    }
    txn.update(ref, { coterieId: null, public: false, updatedAt: serverTimestamp() });
    cleared = true;
  });
  if (!cleared) return;
  setRowCoterie(charId, null);
  followAssociation(charId, coterieId, null, true);
  if (activeCharacterId.peek() === charId) {
    activeStConsent.value = null;
    activeStDeclined.value = null;
  }
  showToast('The Storyteller removed this character from the Coterie.', 'warning');
  await revokeAfterLeave(charId, uid);
}

const REVOKE_KEY_PREFIX = 'vamp-consent-revoke:';

/* Value is `uid|queuedAt` */
function queueConsentRevoke(charId: string, uid: string): { value: string; at: number } {
  const at = Date.now();
  const value = `${uid}|${at}`;
  try { localStorage.setItem(REVOKE_KEY_PREFIX + charId, value); } catch {}
  return { value, at };
}

/* With a value, drops the entry only if no newer leave has replaced it */
function dropConsentRevoke(charId: string, value?: string): void {
  try {
    const key = REVOKE_KEY_PREFIX + charId;
    if (value === undefined || localStorage.getItem(key) === value) localStorage.removeItem(key);
  } catch {}
}

/* One transaction reads and clears, so an approval landing between them survives.
   A consent approved after the leave was queued is a fresh decision and stays. */
async function revokeConsent(charId: string, queuedAt: number): Promise<void> {
  const ref = doc(db, 'characters', charId);
  let cleared = false;
  await runTransaction(db, async (txn) => {
    cleared = false;
    const snap = await txn.get(ref);
    if (!snap.exists()) return;
    const consent = snap.data().stConsent as StConsent | undefined;
    if (consent && consent.approvedAt > queuedAt) return;
    txn.update(ref, { stConsent: deleteField(), stDeclined: deleteField(), ...consentStamp() });
    cleared = true;
  });
  if (!cleared) return;
  if (activeCharacterId.value === charId) {
    activeStConsent.value = null;
    activeStDeclined.value = null;
  }
  await getRow(charId);
  patchRow(charId, () => ({ stConsent: null, stDeclined: null }));
}

async function retryConsentRevokes(): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid) return;
  const queued: Array<{ id: string; at: number; value: string }> = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      const value = key?.startsWith(REVOKE_KEY_PREFIX) ? localStorage.getItem(key) : null;
      const [owner, at] = value?.split('|') ?? [];
      if (key && value && owner === uid) queued.push({ id: key.slice(REVOKE_KEY_PREFIX.length), at: Number(at) || 0, value });
    }
  } catch { return; }
  for (const { id, at, value } of queued) {
    try {
      await revokeConsent(id, at);
      dropConsentRevoke(id, value);
    } catch (err) {
      /* Denied means the doc is gone or another account's, so retrying can't help */
      if (errCode(err) === 'permission-denied') dropConsentRevoke(id, value);
    }
  }
}

/* The Firestore rules enforce the same server-side */
function isEmailVerified(): boolean {
  return auth.currentUser?.emailVerified === true;
}

export const SEAT_RULES_PENDING = "The server refused the seat change, so this Vamp may be out of date, or the server not ready for it yet. Reload to get the latest Vamp, or try again in a few minutes.";

/* Writes only the seat fields, never roster or stats. The claim id is the server's commit time, so a returning ST can't
   reuse an old one and every player is asked again; the seat's own holder keeps the current one. */
export async function claimStoryteller(rawCode: string): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid) throw new Error('Not authenticated');
  if (!isEmailVerified()) throw new Error('Storytellers must link a verified email first.');

  const code = rawCode.trim().toUpperCase();
  const ref = doc(db, 'coteries', code);
  try {
    await runTransaction(db, async (txn) => {
      const snap = await txn.get(ref);
      if (!snap.exists()) throw new Error(`No Coterie found with code "${code}"`);
      const current = (snap.data().storytellerUid as string | null) ?? null;
      if (current === uid) return;
      if (current) throw new Error('This Coterie already has a Storyteller.');
      txn.update(ref, { storytellerUid: uid, stClaimId: serverTimestamp(), stKickVotes: [], ...wStamp() });
    });
  } catch (err) {
    /* Rules from before claim ids refuse the claim id itself */
    if (errCode(err) === 'permission-denied') throw new Error(SEAT_RULES_PENDING);
    throw err;
  }
}

/* Clears the seat only while expectedUid holds it, so a stale step-down can't unseat a newer ST.
   The cleared seat then invalidates every player's consent. */
export async function clearStoryteller(rawCode: string, expectedUid = auth.currentUser?.uid): Promise<void> {
  if (!auth.currentUser?.uid || !expectedUid) throw new Error('Not authenticated');
  const ref = doc(db, 'coteries', rawCode.trim().toUpperCase());
  const stepDown = (fields: Record<string, unknown>) => runTransaction(db, async (txn) => {
    const snap = await txn.get(ref);
    if (!snap.exists() || snap.data().storytellerUid !== expectedUid) return;
    txn.update(ref, { updatedAt: serverTimestamp(), ...fields, storytellerUid: null });
  });
  try {
    await stepDown({ stClaimId: null, stKickVotes: [], ...wStamp() });
  } catch (err) {
    /* Rules from before claim ids accept only the seat itself, with no stamp; the next claim resets the rest */
    if (errCode(err) !== 'permission-denied') throw err;
    await stepDown({}).catch(e => {
      throw isDenied(e) ? new Error(SEAT_RULES_PENDING) : e;
    });
  }
}

/* The exact Timestamp the rules compare against the seat's stClaimId */
function claimTimestamp(key: string | null): Timestamp | string | null {
  const m = key?.match(/^(-?\d+)\.(\d{9})$/);
  return m ? new Timestamp(Number(m[1]), Number(m[2])) : key;
}

/* A refusal naming the seat's current claim means the rules expect a newer write protocol */
async function writeConsent(charId: string, fields: Record<string, unknown>, stUid: string, claimId: unknown): Promise<void> {
  try {
    await setDoc(doc(db, 'characters', charId), { ...fields, ...consentStamp() }, { merge: true });
  } catch (err) {
    void warnIfStaleBuild(err, rows.get(charId)?.coterieId, d => d.storytellerUid === stUid && sameClaim(d.stClaimId, claimId));
    throw err;
  }
}

/* stConsent sits outside the autosaved blob; it is the dashboard opt-in and the rules boundary for non-public sheets.
   The rules refuse a consent naming another claim of the seat. */
export async function setStConsent(charId: string, stUid: string, claimId: unknown): Promise<void> {
  if (!auth.currentUser?.uid) return;
  const consent: StConsent = { uid: stUid, claimId: claimKey(claimId), approvedAt: Date.now() };
  const stored = { ...consent, claimId: claimTimestamp(consent.claimId ?? null) };
  /* Signal only after the write lands; approving wipes any decline so a rejoin re-prompts.
     The charId guard keeps a slow write off a switched-to character. */
  await writeConsent(charId, { stConsent: stored, stDeclined: deleteField() }, stUid, claimId);
  dropConsentRevoke(charId);
  if (activeCharacterId.value === charId) {
    activeStConsent.value = consent;
    activeStDeclined.value = null;
  }
  await getRow(charId);
  patchRow(charId, () => ({ stConsent: consent, stDeclined: null }));
}

/* No more prompts for this claim of the seat; write-then-signal, like setStConsent */
export async function setStDeclined(charId: string, stUid: string, claimId: unknown): Promise<void> {
  if (!auth.currentUser?.uid) return;
  const declined = declineKey(stUid, claimId);
  await writeConsent(charId, { stDeclined: declined }, stUid, claimId);
  if (activeCharacterId.value === charId) activeStDeclined.value = declined;
  await getRow(charId);
  patchRow(charId, () => ({ stDeclined: declined }));
}

/* Unanimity is tallied inside the transaction against live memberUids, blocking double-kicks and membership races */
export async function castStKickVote(rescind = false): Promise<void> {
  const uid = auth.currentUser?.uid;
  const coterieId = activeCoterie.value;
  if (!uid || !coterieId) return;
  const ref = doc(db, 'coteries', coterieId);
  try {
    await runTransaction(db, async (txn) => {
      const snap = await txn.get(ref);
      if (!snap.exists()) return;
      const data = snap.data();
      if (!data.storytellerUid) return;
      txn.update(ref, { ...kickVoteFields(data.storytellerUid, data.stKickVotes, data.memberUids ?? [], uid, !rescind), ...wStamp() });
    });
  } catch (err) {
    void warnIfStaleBuild(err, coterieId);
    forceToast('Could not record your vote right now. Try again?', 'warning');
  }
}

export interface StClaimStatus {
  code: string;
  typeName: string;
  memberCount: number;
  consented: number;
  isStoryteller: boolean;
}

/* Coterie characters are public-readable, so only a stConsent naming this uid and the seat's claim counts, not read success */
export async function getStClaimStatus(rawCode: string): Promise<StClaimStatus | null> {
  const uid = auth.currentUser?.uid;
  if (!uid) return null;
  const code = rawCode.trim().toUpperCase();
  const snap = await getDoc(doc(db, 'coteries', code));
  if (!snap.exists()) return null;
  return claimStatusOf(code, snap.data(), uid);
}

async function claimStatusOf(code: string, data: Record<string, unknown>, uid: string): Promise<StClaimStatus> {
  const members = (data.members as CoterieMember[] | undefined) ?? [];
  const isStoryteller = (data.storytellerUid ?? null) === uid;
  let consented = 0;
  if (isStoryteller) {
    const reads = await Promise.allSettled(members.map(m => getDoc(doc(db, 'characters', m.characterId))));
    consented = reads.filter(r =>
      r.status === 'fulfilled' && r.value.exists()
      && consentMatchesSt(r.value.data().stConsent as StConsent | undefined, uid, data.stClaimId),
    ).length;
  }
  return { code, typeName: (data.typeName as string) ?? '', memberCount: members.length, consented, isStoryteller };
}

/* The join code is a read capability by design; the caller enforces storytellerUid == uid */
export async function readStorytellerGate(rawCode: string): Promise<{
  exists: boolean; storytellerUid: string | null; typeName: string; members: CoterieMember[];
}> {
  const code = rawCode.trim().toUpperCase();
  const snap = await getDoc(doc(db, 'coteries', code));
  if (!snap.exists()) return { exists: false, storytellerUid: null, typeName: '', members: [] };
  const data = snap.data();
  return {
    exists: true,
    storytellerUid: (data.storytellerUid as string | null) ?? null,
    typeName: (data.typeName as string) ?? '',
    members: curlNames((data.members as CoterieMember[]) ?? []),
  };
}

/* Un-consented, missing, or unreadable members get identity only, so no gated data reaches the dashboard */
function rosterEntryFor(m: CoterieMember, stUid: string, stClaimId: string | null, data: Record<string, unknown> | null): StRosterEntry {
  const identity = {
    characterId: m.characterId,
    slug: m.slug,
    name: m.name || 'Unnamed',
    pronouns: m.pronouns,
    portraitUrl: m.portraitUrl ?? null,
    playbook: m.playbook,
    ageBracket: m.ageBracket,
  };
  const locked: StRosterEntry = { ...identity, consented: false, vitals: null, themeAccent: null, clocks: [], debts: [] };
  if (!data) return locked;
  if (!consentMatchesSt(data.stConsent as StConsent | undefined, stUid, stClaimId)) return locked;
  const state = stripMetadata(data);
  /* Pair before dropping empties so convictions and Touchstones stay aligned */
  const pairs = state.convictions
    .map((c, i) => ({ conviction: c, touchstone: state.touchstones[i] }))
    .filter(p => p.conviction.trim());
  const vitals: StRosterVitals = {
    hunger: state.hunger,
    humanity: state.humanity,
    harm: { ...state.harm },
    maxHP: maxHPFor(state),
    stats: { ...state.stats },
    disciplines: [...state.unlockedDisciplines],
    convictions: pairs.map(p => p.conviction),
    touchstones: pairs.map(p => ({ name: p.touchstone?.name ?? '', description: p.touchstone?.description ?? '' })),
  };
  const themeAccent = state.customTheme?.accent ? normalizeHex(state.customTheme.accent) : null;
  return { ...identity, consented: true, vitals, themeAccent, clocks: [...state.clocks], debts: [...state.debts] };
}

/* onChange fires once every member has answered, then only when an entry changes. A denied read locks that member for
   good (a member who left went private) and resyncs the Coterie; any other failure re-attaches once. */
export function subscribeStRoster(
  members: CoterieMember[],
  stUid: string,
  stClaimId: string | null,
  onChange: (roster: StRosterEntry[]) => void,
): () => void {
  const entries: StRosterEntry[] = members.map(m => rosterEntryFor(m, stUid, stClaimId, null));
  const ready = new Set<number>();
  const unsubs: (() => void)[] = [];
  const timers: ReturnType<typeof setTimeout>[] = [];
  let stopped = false;
  const update = (i: number, entry: StRosterEntry) => {
    const first = !ready.has(i);
    const changed = JSON.stringify(entry) !== JSON.stringify(entries[i]);
    entries[i] = entry;
    ready.add(i);
    if ((first || changed) && ready.size === members.length) onChange([...entries]);
  };
  const attach = (m: CoterieMember, i: number, retried: boolean) => {
    unsubs[i] = onSnapshot(
      doc(db, 'characters', m.characterId),
      snap => update(i, rosterEntryFor(m, stUid, stClaimId, snap.exists() ? snap.data() : null)),
      err => {
        console.warn('[ST] roster listener failed for', m.characterId, err);
        unsubs[i]?.();
        update(i, rosterEntryFor(m, stUid, stClaimId, null));
        if (stopped) return;
        if (errCode(err) === 'permission-denied') resyncCoterie();
        else if (!retried) timers.push(setTimeout(() => { if (!stopped) attach(m, i, true); }, 30_000));
      },
    );
  };
  members.forEach((m, i) => attach(m, i, false));
  if (members.length === 0) onChange([]);
  return () => {
    stopped = true;
    for (const t of timers) clearTimeout(t);
    for (const u of unsubs) u();
  };
}

/* The storytellerUid query roams to fresh devices and its snapshots supply the seated chronicles.
   Remembered codes are read too unless seatedOnly; on query failure they are all that remains. */
export async function loadMyChronicles(localCodes: string[], seatedOnly = false): Promise<StClaimStatus[]> {
  const uid = auth.currentUser?.uid;
  if (!uid) return [];
  const pending: Promise<StClaimStatus | null>[] = [];
  const seated = new Set<string>();
  let queried = false;
  try {
    const qs = await getDocs(query(collection(db, 'coteries'), where('storytellerUid', '==', uid)));
    qs.forEach(d => { seated.add(d.id); pending.push(claimStatusOf(d.id, d.data(), uid)); });
    queried = true;
  } catch (err) {
    console.warn('[ST] chronicles query failed; using remembered codes only:', err);
  }
  if (!queried || !seatedOnly) {
    for (const c of new Set(localCodes.map(c => c.trim().toUpperCase()).filter(Boolean))) {
      if (!seated.has(c)) pending.push(getStClaimStatus(c));
    }
  }
  const results = await Promise.allSettled(pending);
  const out: StClaimStatus[] = [];
  for (const r of results) if (r.status === 'fulfilled' && r.value?.isStoryteller) out.push(r.value);
  return out;
}
