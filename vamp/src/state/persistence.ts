import { signal, effect } from '@preact/signals';
import {
  collection, doc, getDoc, getDocs, setDoc, deleteDoc, deleteField,
  query, where, serverTimestamp, onSnapshot, runTransaction,
} from 'firebase/firestore';
import { db, auth, linkedEmail } from '../firebase';
import { character, type CharacterState, type Note, BLANK_CHARACTER, maxHPFor, moveItem, removeQtyFromItem, receiveItem, receiveItems, removeItems, freeContainerChildren } from './character';
import { consentMatchesSt, type StRosterEntry, type StRosterVitals } from './stRosterLogic';
import { normalizeHex } from '../themes/customTheme';
import { collectSubtree, isDescendant, isContainerItem } from '../data/itemTree';
import { planNotesReconcile } from './notesSync';
import { activeStConsent, activeStDeclined, kickVotePassed, type StConsent } from './storyteller';
import type { Item, ItemType, Gift } from '../data/types';
import { isEquippableType, STASH_ID, HAVEN_ID } from '../data/itemTags';
import { giftDisplayName, pickVerb, giftRecipientToast } from '../data/gifts';
import { forceToast } from './toasts';
import { coterieState, masqueradeClock, blankCoterie, coterieDirtyFields, clearCoterieDirty, masqueradeDirty, type CoterieOwnedField } from './coterie';
import type { CoterieState, CoterieMember } from './coterie';
import { buildMemberSummary, memberSummaryEqual } from './memberSummary';
import type { Clock } from './character';
import type { RollLogEntry } from '../dice/types';
import { flushRollOutcome } from '../dice/rollOutcome';
import { idbGet, idbPut, idbDelete, idbGetAll } from './idb';
import { showToast } from './toasts';
import { firestoreSafe } from './firestoreSafe';
import { smartQuotes } from '../utils/smartQuotes';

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

interface IDBCharacterRecord extends CharacterState {
  id: string;
  ownerId: string;
  coterieId: string | null;
  slug: string;
  public: boolean;
  schemaVersion: number;
  updatedAt: number;
  pendingSync: boolean;
  /* Offline mirror of the character-doc field; Firestore wins when online. */
  stConsent?: StConsent | null;
  stDeclined?: string | null;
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
    const containers = new Set(items.filter(isContainerItem).map(i => i.id));
    for (const it of items) {
      const cid = it.containerId;
      /* 'haven' is invalid here: Haven items live only in the Coterie doc. */
      const valid = cid === null || cid === 'stash'
        || (cid !== it.id && containers.has(cid));
      if (!valid) it.containerId = null;
      if (it.equipped && (it.containerId !== null || !isEquippableType(it.type as ItemType))) {
        it.equipped = false;
      }
    }
    clean.items = items;
  }
  return clean as unknown as CharacterState;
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

/* Anything but a Firestore Timestamp reads as 0. */
function fsTimestamp(data: Record<string, unknown>): number {
  const ts = data.updatedAt;
  if (ts && typeof (ts as any).toMillis === 'function') return (ts as any).toMillis();
  return 0;
}

export async function loadCharacterList(): Promise<CharacterSummary[]> {
  const uid = auth.currentUser?.uid;
  if (!uid) return [];

  let idbRecords: IDBCharacterRecord[] = [];
  try {
    const all = await idbGetAll<IDBCharacterRecord>('characters');
    idbRecords = all.filter(r => r.ownerId === uid);
  } catch (err) {
    if (!warnedLocalLoadFail) {
      warnedLocalLoadFail = true;
      showToast('Local storage unavailable; loading characters from the cloud only.', 'warning');
    }
    console.error('[Persist] IDB list failed:', err);
  }

  if (idbRecords.length > 0) {
    characterList.value = idbRecords.map(r =>
      toSummary(r.id, r as unknown as Record<string, unknown>),
    );
  }

  try {
    const q = query(collection(db, 'characters'), where('ownerId', '==', uid));
    const snap = await getDocs(q);

    const merged = new Map<string, { summary: CharacterSummary; updatedAt: number }>();

    for (const r of idbRecords) {
      merged.set(r.id, {
        summary: toSummary(r.id, r as unknown as Record<string, unknown>),
        updatedAt: r.updatedAt || 0,
      });
    }

    for (const d of snap.docs) {
      const data = d.data();
      const ts = fsTimestamp(data);
      const existing = merged.get(d.id);

      if (!existing || ts > existing.updatedAt) {
        merged.set(d.id, { summary: toSummary(d.id, data), updatedAt: ts });
      }

      if (!existing) {
        const state = stripMetadata(data);
        idbPut('characters', {
          ...state,
          id: d.id,
          ownerId: uid,
          coterieId: data.coterieId ?? null,
          slug: data.slug ?? '',
          public: data.public ?? false,
          schemaVersion: data.schemaVersion ?? 1,
          updatedAt: ts,
          pendingSync: false,
          stConsent: (data.stConsent as StConsent | null) ?? null,
          stDeclined: (data.stDeclined as string | null) ?? null,
        } satisfies IDBCharacterRecord).catch(() => {});
      }
    }

    const list = Array.from(merged.values()).map(e => e.summary);
    characterList.value = list;
    return list;
  } catch {
    return characterList.value;
  }
}

/* Per character, so a save finishing after a switch can't reset another sheet's baseline */
const lastSavedJson = new Map<string, string>();

/* Notes live in an owner-only subcollection, hidden from a consented ST who can read the parent. */
function withoutNotes(state: CharacterState): Omit<CharacterState, 'notes'> {
  const { notes, ...rest } = state;
  void notes;
  return rest;
}
function notesDoc(id: string) {
  return doc(db, 'characters', id, 'private', 'notes');
}
async function writeNotesSub(id: string, uid: string, notes: Note[]): Promise<void> {
  await setDoc(notesDoc(id), { ownerId: uid, notes: firestoreSafe(notes), updatedAt: serverTimestamp() });
}

/* Writes the sub before deleting the parent field, so a failed write can't lose notes.
   True only when the read hit the server and any sub write landed. */
async function reconcileNotes(id: string, uid: string, cloudAuthoritative: boolean, parentHadNotes: boolean, isCurrent: () => boolean): Promise<boolean> {
  if (!uid) return false;
  let subExists = false;
  let subNotes: Note[] = [];
  let fromServer = false;
  try {
    const snap = await getDoc(notesDoc(id));
    fromServer = !snap.metadata.fromCache;
    if (snap.exists()) { subExists = true; subNotes = (snap.data().notes as Note[]) ?? []; }
  } catch {
    /* Unknown cloud notes: block sub writes so local notes can't clobber them. */
    notesUnreconciledId = id;
    if (isCurrent()) showToast("Couldn't load your Notebook. Notebook changes won't sync until you reload.", 'warning');
    return false;
  }
  if (notesUnreconciledId === id) notesUnreconciledId = null;
  if (!isCurrent()) return false;

  const plan = planNotesReconcile({ subExists, cloudAuthoritative, parentHasNotesField: parentHadNotes });

  if (plan.adoptSubNotes) {
    character.value = { ...character.value, notes: subNotes };
    lastSavedJson.set(id, JSON.stringify(character.value));
    try {
      const rec = await idbGet<IDBCharacterRecord>('characters', id);
      if (rec) await idbPut('characters', { ...rec, notes: subNotes });
    } catch {}
    if (!isCurrent()) return false;
  }
  if (plan.writeSub) {
    try { await writeNotesSub(id, uid, character.value.notes); }
    catch { return false; }
  }
  if (plan.deleteParentField) {
    try { await setDoc(doc(db, 'characters', id), { notes: deleteField(), updatedAt: serverTimestamp() }, { merge: true }); } catch {}
  }
  return fromServer;
}

/* activeCoterie must match the active character's Coterie: saveCharacter attaches it, so a stale one enrolls. */
function resetCoterieContext(): void {
  stopCoterieListener();
  unloadedCoterie = null;
  activeCoterie.value = null;
  coterieState.value = blankCoterie();
  clearCoterieDirty();
  masqueradeDirty.value = false;
  masqueradeClock.value = { id: 'masquerade', name: 'The Masquerade', segments: 8, filled: 0 };
}

/* Bumped per loadCharacter; a superseded load bails after each await. */
let charLoadGen = 0;
let notesUnreconciledId: string | null = null;
/* The active character's Coterie when its load failed: saves keep the association but skip roster sync. */
let unloadedCoterie: { charId: string; coterieId: string } | null = null;

export async function loadCharacter(id: string): Promise<void> {
  flushRollOutcome();
  const gen = ++charLoadGen;
  const isCurrent = () => gen === charLoadGen;
  /* Cancels the previous character's in-flight Coterie load */
  coterieLoadGen++;
  let idbTs = 0;
  let loaded = false;
  let localPending = false;
  let coterieId: string | null = null;
  let localNotes: Note[] | null = null;

  try {
    const rec = await idbGet<IDBCharacterRecord>('characters', id);
    if (!isCurrent()) return;
    if (rec) {
      pendCoterie(id, rec.coterieId ?? null);
      const state = stripMetadata(rec as unknown as Record<string, unknown>);
      localNotes = state.notes;
      lastSavedJson.set(id, JSON.stringify(state));
      character.value = state;
      activeCharacterId.value = id;
      idbTs = rec.updatedAt || 0;
      localPending = rec.pendingSync;
      coterieId = rec.coterieId;
      activeStConsent.value = rec.stConsent ?? null;
      activeStDeclined.value = rec.stDeclined ?? null;
      loaded = true;
    }
  } catch {}

  try {
    const snap = await getDoc(doc(db, 'characters', id));
    if (!isCurrent()) return;
    if (!snap.exists()) {
      if (!loaded) throw new Error(`Character ${id} not found`);
      await loadOwnCoterie(id, coterieId, isCurrent);
      return;
    }

    const raw = snap.data();
    const ts = fsTimestamp(raw);
    /* Only a pending local edit races timestamps (server time vs a possibly skewed device clock). */
    const fsFresher = !loaded || !localPending || ts > idbTs;
    const uid = auth.currentUser?.uid ?? '';

    /* Consent lives outside the autosaved blob, so Firestore always wins for it. */
    const consent = (raw.stConsent as StConsent | null) ?? null;
    activeStConsent.value = consent;
    const declined = (raw.stDeclined as string | null) ?? null;
    activeStDeclined.value = declined;

    if (fsFresher) {
      const state = stripMetadata(raw);
      /* The parent has no notes field; keep local notes until reconcileNotes picks a winner. */
      if (localNotes && !('notes' in raw)) state.notes = localNotes;
      lastSavedJson.set(id, JSON.stringify(state));
      coterieId = raw.coterieId ?? null;
      pendCoterie(id, coterieId);
      character.value = state;
      activeCharacterId.value = id;

      idbPut('characters', {
        ...state,
        id,
        ownerId: uid,
        coterieId,
        slug: raw.slug ?? '',
        public: raw.public ?? false,
        schemaVersion: raw.schemaVersion ?? 1,
        updatedAt: ts || Date.now(),
        pendingSync: false,
        stConsent: consent,
        stDeclined: declined,
      } satisfies IDBCharacterRecord).catch(() => {});
    }

    /* Same conflict rule as the parent-field overwrite above */
    const notesSynced = await reconcileNotes(id, uid, fsFresher || !localPending, 'notes' in raw, isCurrent);
    if (isCurrent() && notesSynced && !snap.metadata.fromCache) console.info(`[Sync] ${character.value.name || 'Sheet'} ${fsFresher ? 'synced with the cloud' : 'loaded; local edits uploading'}`);
  } catch (err) {
    if (!isCurrent()) return;
    if (!loaded) throw err;
  }

  await loadOwnCoterie(id, coterieId, isCurrent);
}

function pendCoterie(charId: string, coterieId: string | null): void {
  if (activeCoterie.value !== coterieId) resetCoterieContext();
  unloadedCoterie = coterieId && activeCoterie.value !== coterieId ? { charId, coterieId } : null;
}

/* A failed load leaves activeCoterie null, never the previous one; a deleted Coterie drops the association. */
async function loadOwnCoterie(charId: string, coterieId: string | null, isCurrent: () => boolean): Promise<void> {
  if (!isCurrent()) return;
  if (!coterieId) { resetCoterieContext(); return; }
  pendCoterie(charId, coterieId);
  let result: 'loaded' | 'missing' | 'superseded' | 'failed';
  try {
    result = await loadCoterie(coterieId);
  } catch (err) {
    console.warn('[Persist] Coterie load failed:', err);
    result = 'failed';
  }
  /* Superseded: another caller (ST dashboard, newer load) owns the context */
  if (!isCurrent() || result === 'superseded') return;
  if (result === 'failed') unloadedCoterie = { charId, coterieId };
}

/* Warn once per session; retries stay silent */
let warnedLocalSaveFail = false;
let warnedLocalLoadFail = false;
let warnedCloudSaveFail = false;
let lastSaveStamp = 0;

async function saveCharacter(
  snapshotId?: string,
  snapshotState?: CharacterState,
  snapshotCoterie?: string | null,
): Promise<void> {
  const id = snapshotId ?? activeCharacterId.value;
  const state = snapshotState ?? character.value;
  const loadedCoterie = snapshotCoterie ?? activeCoterie.value;
  const coterieId = loadedCoterie
    ?? (unloadedCoterie && unloadedCoterie.charId === id ? unloadedCoterie.coterieId : null);
  const uid = auth.currentUser?.uid;
  if (!id || !uid) return;

  const json = JSON.stringify(state);
  if (json === lastSavedJson.get(id)) return;

  const newSlug = generateNameSlug(state.name);
  /* Unique per save: the completion check below matches its record by this stamp */
  const stamp = lastSaveStamp = Math.max(Date.now(), lastSaveStamp + 1);
  try {
    const existing = await idbGet<IDBCharacterRecord>('characters', id);
    await idbPut('characters', {
      ...state,
      id,
      ownerId: uid,
      coterieId,
      slug: newSlug,
      public: existing?.public ?? !!coterieId,
      schemaVersion: existing?.schemaVersion ?? 1,
      updatedAt: stamp,
      pendingSync: true,
      stConsent: existing?.stConsent ?? null,
      stDeclined: existing?.stDeclined ?? null,
    } satisfies IDBCharacterRecord);
  } catch (err) {
    if (!warnedLocalSaveFail) {
      warnedLocalSaveFail = true;
      showToast('Local save failed (browser storage may be blocked). Cloud sync is still active.', 'warning');
    }
    console.error('[Persist] IDB save failed:', err);
  }

  if (loadedCoterie) await syncMemberToCoterie(id, state, loadedCoterie, newSlug);

  try {
    await setDoc(doc(db, 'characters', id), {
      ...firestoreSafe(withoutNotes(state)),
      ownerId: uid,
      coterieId,
      slug: newSlug,
      public: !!coterieId,
      updatedAt: serverTimestamp(),
    }, { merge: true });
    if (notesUnreconciledId !== id) await writeNotesSub(id, uid, state.notes);

    /* Advance only once the cloud has it, so leave-time flushes retry a failed write */
    lastSavedJson.set(id, json);

    try {
      const rec = await idbGet<IDBCharacterRecord>('characters', id);
      /* A newer overlapping save owns the record; clearing its flag would hide an unsynced edit */
      if (rec?.pendingSync && rec.updatedAt === stamp) {
        await idbPut('characters', { ...rec, pendingSync: false });
      }
    } catch {}
  } catch (err) {
    /* Offline writes wait rather than reject, so this is a backend refusal; the edit stays pendingSync. */
    console.warn('[Persist] Firestore save failed; edit kept locally:', err);
    if (!warnedCloudSaveFail) {
      warnedCloudSaveFail = true;
      showToast("Cloud save failed: your changes are saved on this device only, so others won't see them yet.", 'warning');
    }
  }
}

export async function createCharacter(initial: Partial<CharacterState> = {}): Promise<string> {
  flushRollOutcome();
  const uid = auth.currentUser?.uid;
  if (!uid) throw new Error('Not authenticated');

  /* Firestore count and auth email, not IDB or the signal, so DevTools can't lift the cap */
  const isLinked = !!auth.currentUser?.email;
  const cap = isLinked ? MAX_CHARACTERS_LINKED : MAX_CHARACTERS_ANON;
  let count: number;
  try {
    const q = query(collection(db, 'characters'), where('ownerId', '==', uid));
    const snap = await getDocs(q);
    count = snap.size;
  } catch {
    const all = await idbGetAll<IDBCharacterRecord>('characters');
    count = all.filter(r => r.ownerId === uid).length;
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
  const slug = generateNameSlug(state.name);

  const record: IDBCharacterRecord = {
    ...state,
    id: ref.id,
    ownerId: uid,
    coterieId: null,
    slug,
    public: false,
    schemaVersion: SCHEMA_VERSION,
    updatedAt: Date.now(),
    pendingSync: true,
  };

  await idbPut('characters', record);

  try {
    await setDoc(ref, {
      ...firestoreSafe(withoutNotes(state)),
      ownerId: uid,
      slug,
      public: false,
      schemaVersion: SCHEMA_VERSION,
      coterieId: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await writeNotesSub(ref.id, uid, state.notes);
    await idbPut('characters', { ...record, pendingSync: false, updatedAt: Date.now() });
  } catch (err) {
    console.warn('[Persist] Firestore create failed; character kept locally:', err);
  }

  lastSavedJson.set(ref.id, JSON.stringify(state));
  character.value = state;
  activeCharacterId.value = ref.id;
  activeStConsent.value = null;
  activeStDeclined.value = null;
  resetCoterieContext();
  return ref.id;
}

/* The rules check the stored owner, so a never-created doc reads permission-denied; null means no cloud copy. */
async function getOwnCharacterDoc(id: string) {
  try {
    return await getDoc(doc(db, 'characters', id));
  } catch (err) {
    if ((err as { code?: string }).code === 'permission-denied') return null;
    throw err;
  }
}

export async function deleteCharacter(id: string): Promise<void> {
  const uid = auth.currentUser?.uid;
  /* Undefined on other failures (offline), so the cloud delete is still attempted */
  const charSnap = await getOwnCharacterDoc(id).catch(() => undefined);

  /* IDB first, so offline-created characters still leave their Coterie */
  try {
    const idbRec = await idbGet<IDBCharacterRecord>('characters', id);
    const coterieId = idbRec?.coterieId ?? (charSnap?.data()?.coterieId as string | null);
    if (coterieId && uid) {
      const keepUid = await ownsOtherMemberCharacter(uid, coterieId, id);
      /* Unknown membership: touch nothing, or the Coterie could vanish under another of the user's characters */
      if (keepUid === null) throw new Error('membership check failed');
      const ref = doc(db, 'coteries', coterieId);
      let deletedCoterie = false;
      await runTransaction(db, async (txn) => {
        deletedCoterie = false;
        const snap = await txn.get(ref);
        if (!snap.exists()) return;
        const uids: string[] = snap.data().memberUids ?? [];
        if (uids.length <= 1 && !keepUid) {
          txn.delete(ref);
          deletedCoterie = true;
        } else {
          /* Drop the roster entry too, or it lingers as a phantom member */
          const members: CoterieMember[] = snap.data().members ?? [];
          txn.update(ref, {
            memberUids: keepUid ? uids : uids.filter(u => u !== uid),
            members: members.filter(m => m.characterId !== id),
            updatedAt: serverTimestamp(),
          });
        }
      });
      if (deletedCoterie && activeCoterie.value === coterieId) {
        stopCoterieListener();
        activeCoterie.value = null;
      }
    }
  } catch {}

  /* Cloud first, unguarded, so a failure leaves notes and local intact; rules deny deleting a missing doc. */
  if (charSnap !== null && charSnap?.exists() !== false) await deleteDoc(doc(db, 'characters', id));
  /* Subcollections don't cascade on parent delete */
  try { await deleteDoc(notesDoc(id)); } catch {}
  try { await idbDelete('characters', id); } catch {}
  if (activeCharacterId.value === id) {
    activeCharacterId.value = null;
  }
  await loadCharacterList();
}

async function syncPending(): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid) return;

  let records: IDBCharacterRecord[];
  try {
    records = await idbGetAll<IDBCharacterRecord>('characters');
  } catch { return; }

  const pending = records.filter(r => r.pendingSync && r.ownerId === uid);
  for (const rec of pending) {
    try {
      /* Same rule as loadCharacter: a newer cloud copy wins, so leave this pending for it to resolve */
      const cloud = await getOwnCharacterDoc(rec.id);
      if (cloud?.exists() && fsTimestamp(cloud.data()) > (rec.updatedAt || 0)) continue;
      /* Re-read so a save that landed during the read isn't overwritten by this older copy */
      const latest = await idbGet<IDBCharacterRecord>('characters', rec.id);
      if (!latest?.pendingSync || latest.updatedAt !== rec.updatedAt) continue;
      const state = stripMetadata(rec as unknown as Record<string, unknown>);
      await setDoc(doc(db, 'characters', rec.id), {
        ...firestoreSafe(withoutNotes(state)),
        ownerId: uid,
        coterieId: rec.coterieId,
        slug: rec.slug,
        public: rec.public,
        schemaVersion: rec.schemaVersion,
        updatedAt: serverTimestamp(),
      }, { merge: true });
      await writeNotesSub(rec.id, uid, state.notes);
      const current = await idbGet<IDBCharacterRecord>('characters', rec.id);
      if (current?.pendingSync && current.updatedAt === rec.updatedAt) {
        await idbPut('characters', { ...current, pendingSync: false });
      }
    } catch (err) {
      console.warn('[Persist] pending sync failed for', rec.id, err);
    }
  }
}

/* Dropping the uid while another of the user's characters remains locks them out; null on a failed query. */
async function ownsOtherMemberCharacter(uid: string, coterieId: string, excludeCharId: string): Promise<boolean | null> {
  try {
    const q = query(
      collection(db, 'characters'),
      where('ownerId', '==', uid),
      where('coterieId', '==', coterieId),
    );
    const snap = await getDocs(q);
    return snap.docs.some(d => d.id !== excludeCharId);
  } catch {
    return null;
  }
}

async function setCharacterCoterie(charId: string, coterieId: string | null): Promise<void> {
  await setDoc(doc(db, 'characters', charId), {
    coterieId,
    public: !!coterieId,
    updatedAt: serverTimestamp(),
  }, { merge: true });
  try {
    const rec = await idbGet<IDBCharacterRecord>('characters', charId);
    if (rec) await idbPut('characters', { ...rec, coterieId, public: !!coterieId, updatedAt: Date.now() });
  } catch {}
}

async function syncMemberToCoterie(
  characterId: string,
  state: CharacterState,
  coterieId: string,
  slug: string,
): Promise<void> {
  try {
    const summary = buildMemberSummary(state);

    /* Each write costs ~1 read per online player; slug is excluded since the roster holds the deduped form */
    const current = coterieState.value.members.find(m => m.characterId === characterId);
    if (memberSummaryEqual(current, summary)) return;

    const coterieRef = doc(db, 'coteries', coterieId);

    await runTransaction(db, async (txn) => {
      const coterieSnap = await txn.get(coterieRef);
      if (!coterieSnap.exists()) return;

      const data = coterieSnap.data();
      const members: CoterieMember[] = data.members ?? [];

      const dedupedSlug = dedupeSlug(slug, characterId, members);

      const idx = members.findIndex(m => m.characterId === characterId);
      const entry: CoterieMember = { characterId, slug: dedupedSlug, ...summary };
      /* Initiative is table-owned (ST and SceneTools write it), so carry it through this write */
      const prevInit = idx >= 0 ? members[idx].initiative : undefined;
      if (prevInit !== undefined) entry.initiative = prevInit;

      const updated = [...members];
      if (idx >= 0) {
        updated[idx] = entry;
      } else {
        updated.push(entry);
      }

      txn.update(coterieRef, {
        members: updated,
        updatedAt: serverTimestamp(),
      });
    });
  } catch {}
}

let charSaveTimer: ReturnType<typeof setTimeout> | null = null;
let coterieSaveTimer: ReturnType<typeof setTimeout> | null = null;
let charDisposer: (() => void) | null = null;
let coterieDisposer: (() => void) | null = null;
let coterieSaveRetry: ReturnType<typeof setTimeout> | null = null;
let coterieSaveFailures = 0;
let coterieSaving = false;
let coterieSaveQueued = false;
const MAX_COTERIE_SAVE_RETRIES = 5;

export function startAutoSave(): void {
  syncPending();

  if (!charDisposer) {
    charDisposer = effect(() => {
      void character.value;
      const id = activeCharacterId.value;
      if (!id) return;
      if (charSaveTimer) clearTimeout(charSaveTimer);
      charSaveTimer = setTimeout(() => { saveCharacter(); }, 2000);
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
  if (charSaveTimer) { clearTimeout(charSaveTimer); charSaveTimer = null; }
  if (coterieSaveTimer) { clearTimeout(coterieSaveTimer); coterieSaveTimer = null; }
  if (coterieSaveRetry) { clearTimeout(coterieSaveRetry); coterieSaveRetry = null; }
  coterieSaveFailures = 0;
  if (charDisposer) { charDisposer(); charDisposer = null; }
  if (coterieDisposer) { coterieDisposer(); coterieDisposer = null; }
}

export async function flushSave(): Promise<void> {
  if (charSaveTimer) { clearTimeout(charSaveTimer); charSaveTimer = null; }
  const id = activeCharacterId.peek();
  const state = character.peek();
  const coterie = activeCoterie.peek();
  await saveCharacter(id ?? undefined, state, coterie);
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
    const consentUid = (charSnap.data().stConsent as StConsent | undefined)?.uid;
    const stConsented = isStoryteller && consentMatchesSt(consentUid, uid);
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
      && consentMatchesSt((raw.stConsent as StConsent | undefined)?.uid, uid);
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

/* Older entries carry straight quotes */
const curlNames = <T extends { name: string }>(members: T[]): T[] =>
  members.map(m => (m.name ? { ...m, name: smartQuotes(m.name) } : m));

function applyCoterie(data: Record<string, unknown>, dirty: ReadonlySet<CoterieOwnedField> = NO_DIRTY_FIELDS) {
  const members = curlNames((data.members as CoterieState['members']) ?? []);
  const havenItems = (data.havenItems as Item[]) ?? [];
  const giftQueue = (data.giftQueue as Gift[]) ?? [];
  const diceRolls = (data.diceRolls as RollLogEntry[]) ?? [];
  const storytellerUid = (data.storytellerUid as string | null) ?? null;
  const stKickVotes = (data.stKickVotes as string[]) ?? [];
  /* The Clock applies unless our increment is in flight, so a stale snapshot can't revert it */
  if (data.masqueradeClock && !masqueradeDirty.value) {
    masqueradeClock.value = data.masqueradeClock as Clock;
  }
  /* A dirty field keeps its exact ref: saveCoterie's ref-equality guard-clear depends on it */
  const cur = coterieState.value;
  coterieState.value = {
    typeName: dirty.has('typeName') ? cur.typeName : ((data.typeName as string) ?? ''),
    stats: dirty.has('stats') ? cur.stats
      : ((data.stats as CoterieState['stats']) ?? { Clout: 0, Cohesion: 0, Charm: 0, Claim: 0, Currency: 0 }),
    havenDescription: dirty.has('havenDescription') ? cur.havenDescription : ((data.havenDescription as string) ?? ''),
    havenPositives: dirty.has('havenPositives') ? cur.havenPositives : ((data.havenPositives as string[]) ?? []),
    havenNegatives: dirty.has('havenNegatives') ? cur.havenNegatives : ((data.havenNegatives as string[]) ?? []),
    members,
    havenItems,
    giftQueue,
    diceRolls,
    storytellerUid,
    stKickVotes,
  };
  processGiftQueue();
}

/* Local add before remove, so a mid-claim crash re-claims harmlessly. The commit's own snapshot
   re-enters here; `claiming` plus the idempotent removal end that loop, not the echo-skip. */
let claiming = false;
function processGiftQueue(): void {
  if (claiming) return;
  const mine = activeCharacterId.value;
  const coterieId = activeCoterie.value;
  if (!mine || !coterieId) return;
  const pending = coterieState.value.giftQueue.filter(g => g.toCharacterId === mine);
  if (pending.length === 0) return;
  claiming = true;
  (async () => {
    try { for (const gift of pending) await claimGift(gift, coterieId); }
    finally { claiming = false; }
  })();
}

async function claimGift(gift: Gift, coterieId: string): Promise<void> {
  receiveItem({ ...gift.item, id: gift.id, equipped: false, containerId: null });
  const ref = doc(db, 'coteries', coterieId);
  let won = false;
  try {
    await runTransaction(db, async (txn) => {
      const snap = await txn.get(ref);
      if (!snap.exists()) return;
      const queue: Gift[] = snap.data().giftQueue ?? [];
      if (!queue.some(g => g.id === gift.id)) return;
      won = true;
      txn.update(ref, { giftQueue: queue.filter(g => g.id !== gift.id), updatedAt: serverTimestamp() });
    });
  } catch { return; }
  if (won) forceToast(giftRecipientToast(gift), 'success', 'Incoming!');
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
      txn.update(ref, { giftQueue: [...queue, gift], updatedAt: serverTimestamp() });
    });
  } catch {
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

export async function depositToHaven(itemId: string, target: string = HAVEN_ID): Promise<boolean> {
  const coterieId = activeCoterie.value;
  if (!coterieId) return false;
  const subtree = collectSubtree(character.value.items, itemId);
  if (subtree.length === 0) return false;

  try {
    const ref = doc(db, 'coteries', coterieId);
    await runTransaction(db, async (txn) => {
      const snap = await txn.get(ref);
      if (!snap.exists()) throw new Error('Coterie not found');
      const haven: Item[] = snap.data().havenItems ?? [];
      /* A room deleted mid-deposit falls back to the root instead of orphaning the subtree */
      const root = (target !== HAVEN_ID && !haven.some(i => i.id === target && isContainerItem(i))) ? HAVEN_ID : target;
      const payload: Item[] = subtree.map(it =>
        it.id === itemId
          ? { ...it, equipped: false, containerId: root }
          : { ...it, equipped: false },
      );
      /* A double-triggered deposit can't duplicate the subtree */
      const existing = new Set(haven.map(i => i.id));
      const fresh = payload.filter(p => !existing.has(p.id));
      txn.update(ref, { havenItems: [...haven, ...fresh], updatedAt: serverTimestamp() });
    });
  } catch {
    forceToast('Could not reach the Haven right now. Try again?', 'warning');
    return false;
  }

  removeItems(new Set(subtree.map(i => i.id)));
  return true;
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
      txn.update(ref, { members: updated, updatedAt: serverTimestamp() });
    });
  } catch { /* Low-stakes, silent */ }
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
      txn.update(ref, { diceRolls: [entry, ...rolls].slice(0, 50), updatedAt: serverTimestamp() });
      return true;
    });
  } catch (err) {
    console.warn('[Dice] Coterie roll write failed:', err);
    return false;
  }
}

/* Idempotent: a stale click finds nothing, so two members can't both grab it */
export async function withdrawFromHaven(havenItemId: string, target: string | null = null): Promise<boolean> {
  const coterieId = activeCoterie.value;
  if (!coterieId) return false;

  let root = target;
  if (root !== null && root !== STASH_ID) {
    const dest = character.value.items.find(i => i.id === root);
    if (!dest || !isContainerItem(dest)) root = null;
  }

  const ref = doc(db, 'coteries', coterieId);
  let taken: Item[] = [];
  try {
    await runTransaction(db, async (txn) => {
      taken = []; // reset per attempt: Firestore reruns this callback on retry
      const snap = await txn.get(ref);
      if (!snap.exists()) return;
      const haven: Item[] = snap.data().havenItems ?? [];
      const subtree = collectSubtree(haven, havenItemId);
      if (subtree.length === 0) return;
      taken = subtree;
      const ids = new Set(subtree.map(i => i.id));
      txn.update(ref, { havenItems: haven.filter(i => !ids.has(i.id)), updatedAt: serverTimestamp() });
    });
  } catch {
    forceToast('Could not reach the Haven right now. Try again?', 'warning');
    return false;
  }
  if (taken.length === 0) return false;
  const payload = taken.map(it =>
    it.id === havenItemId
      ? { ...it, equipped: false, containerId: root }
      : { ...it, equipped: false },
  );
  receiveItems(payload);
  return true;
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
        updatedAt: serverTimestamp(),
      });
    });
  } catch {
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
      txn.update(ref, { havenItems: haven.map(i => (i.id === id ? { ...i, ...patch } : i)), updatedAt: serverTimestamp() });
    });
  } catch {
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
      txn.update(ref, { havenItems: next, updatedAt: serverTimestamp() });
    });
  } catch {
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
      txn.update(ref, { havenItems: haven.map(i => (i.id === id ? { ...i, qty: Math.max(1, i.qty + delta) } : i)), updatedAt: serverTimestamp() });
    });
  } catch {
    forceToast('Could not update quantity right now. Try again?', 'warning');
  }
}

/* Bumped per loadCoterie and on every stop, so a superseded load never attaches a listener. */
let coterieLoadGen = 0;

export async function loadCoterie(coterieId: string): Promise<'loaded' | 'missing' | 'superseded'> {
  const gen = ++coterieLoadGen;
  if (coterieUnsub) { coterieUnsub(); coterieUnsub = null; }
  if (coterieListenerRetry) { clearTimeout(coterieListenerRetry); coterieListenerRetry = null; }

  /* Unsaved edits belong to the previous Coterie */
  clearCoterieDirty();
  masqueradeDirty.value = false;

  let snap;
  try {
    snap = await getDoc(doc(db, 'coteries', coterieId));
  } catch (err) {
    if (gen === coterieLoadGen) resetCoterieContext();
    throw err;
  }
  if (gen !== coterieLoadGen) return 'superseded';
  if (!snap.exists()) { resetCoterieContext(); return 'missing'; }
  applyCoterie(snap.data());
  activeCoterie.value = coterieId;
  unloadedCoterie = null;

  attachCoterieListener(coterieId, gen, false);
  return 'loaded';
}

/* Firestore ends a listener on error, so retry once; a second failure tells the user */
function attachCoterieListener(coterieId: string, gen: number, retried: boolean): void {
  coterieUnsub = onSnapshot(doc(db, 'coteries', coterieId), snap => {
    /* Skip local write echoes */
    if (!snap.exists() || snap.metadata.hasPendingWrites) return;
    applyCoterie(snap.data(), coterieDirtyFields.value);
  }, err => {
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

export function stopCoterieListener() {
  coterieLoadGen++;
  if (coterieUnsub) { coterieUnsub(); coterieUnsub = null; }
  if (coterieListenerRetry) { clearTimeout(coterieListenerRetry); coterieListenerRetry = null; }
  /* A hung transaction on the old Coterie must not block gift claims after a switch */
  claiming = false;
}

export async function saveCoterie(): Promise<void> {
  const id = activeCoterie.value;
  const uid = auth.currentUser?.uid;
  if (!id || !uid) return;
  /* One write at a time, rerun once if an edit lands mid-write; overlap double-counts failures */
  if (coterieSaving) { coterieSaveQueued = true; return; }

  /* Dirty fields only, so a stale field never overwrites another client's write; roster, Haven, and rolls use transactions */
  const dirtyAtWrite = coterieDirtyFields.value;
  const writeClock = masqueradeDirty.value;
  if (dirtyAtWrite.size === 0 && !writeClock) return;
  coterieSaving = true;

  const c = coterieState.value;
  const clockAtWrite = masqueradeClock.value;
  const payload: Record<string, unknown> = { updatedAt: serverTimestamp() };
  for (const f of dirtyAtWrite) payload[f] = c[f];
  if (writeClock) payload.masqueradeClock = clockAtWrite;
  try {
    await setDoc(doc(db, 'coteries', id), payload, { merge: true });
    coterieSaveFailures = 0;
    if (coterieSaveRetry) { clearTimeout(coterieSaveRetry); coterieSaveRetry = null; }
    /* Only fields unchanged mid-write clear (ref equality; every mutation replaces the object) */
    const now = coterieState.value;
    clearCoterieDirty([...dirtyAtWrite].filter(f => now[f] === c[f]));
    if (writeClock && masqueradeClock.value === clockAtWrite) masqueradeDirty.value = false;
  } catch (err) {
    /* A stuck-dirty client ignores snapshots, so give up after repeated failures and let sync recover */
    console.error('[Coterie] saveCoterie failed:', err);
    if (coterieSaveFailures < MAX_COTERIE_SAVE_RETRIES) {
      coterieSaveFailures++;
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

  await setDoc(ref, {
    ...state,
    masqueradeClock: defaultClock,
    memberUids: [uid],
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  /* Without the load, the creator never gets live updates */
  const charId = activeCharacterId.value;
  try {
    if (charId) {
      /* Saves landing before the load finishes keep the new association */
      pendCoterie(charId, code);
      const slug = generateNameSlug(character.value.name);
      await syncMemberToCoterie(charId, character.value, code, slug);
      await setCharacterCoterie(charId, code);
    }
    await loadCoterie(code);
  } catch (err) {
    /* The panel reports no Coterie, so the pending association must not reach a save either */
    if (activeCoterie.value !== code) resetCoterieContext();
    throw err;
  }

  return code;
}

export async function joinCoterie(rawCode: string): Promise<void> {
  const uid = auth.currentUser?.uid;
  const charId = activeCharacterId.value;
  /* Snapshotted: the join finishes for this character even if another one loads mid-join */
  const state = character.value;
  if (!uid || !charId) return;

  const coterieId = rawCode.trim().toUpperCase();
  const ref = doc(db, 'coteries', coterieId);
  await runTransaction(db, async (txn) => {
    const snap = await txn.get(ref);
    if (!snap.exists()) throw new Error(`No Coterie found with code "${coterieId}"`);
    const uids: string[] = snap.data().memberUids ?? [];
    if (!uids.includes(uid)) {
      txn.update(ref, { memberUids: [...uids, uid], updatedAt: serverTimestamp() });
    }
  });

  activeCoterie.value = coterieId;
  const result = await loadCoterie(coterieId);
  if (result === 'missing') throw new Error(`No Coterie found with code "${coterieId}"`);

  /* Explicit writes: saveCharacter dedups on state JSON, which a bare join leaves unchanged */
  const slug = generateNameSlug(state.name);
  await syncMemberToCoterie(charId, state, coterieId, slug);
  await setCharacterCoterie(charId, coterieId);
}

/* Deletes the Coterie if this was its last member; the character can rejoin by code */
export async function leaveCoterie(): Promise<void> {
  const uid = auth.currentUser?.uid;
  const coterieId = activeCoterie.value;
  const charId = activeCharacterId.value;
  if (!uid || !coterieId || !charId) return;

  /* A thrown transaction leaves local state intact for handleLeave to toast */
  /* Unknown membership keeps the uid (rejoin recovers); queries can't run inside a client transaction */
  const keepUid = (await ownsOtherMemberCharacter(uid, coterieId, charId)) ?? true;
  const ref = doc(db, 'coteries', coterieId);
  await runTransaction(db, async (txn) => {
    const snap = await txn.get(ref);
    if (!snap.exists()) return;
    const uids: string[] = snap.data().memberUids ?? [];
    if (uids.length <= 1 && !keepUid) {
      txn.delete(ref);
    } else {
      const members: CoterieMember[] = snap.data().members ?? [];
      txn.update(ref, {
        memberUids: keepUid ? uids : uids.filter(u => u !== uid),
        members: members.filter(m => m.characterId !== charId),
        updatedAt: serverTimestamp(),
      });
    }
  });

  /* Reset first so a debounced save can't re-enroll; if the write fails, the forced next save clears coterieId */
  resetCoterieContext();
  activeStConsent.value = null;
  activeStDeclined.value = null;

  try {
    await setCharacterCoterie(charId, null);
  } catch (err) {
    lastSavedJson.delete(charId);
    throw err;
  }

  /* Leaving revokes consent; the ST can't clear other players' consent, so do our own here. */
  try { await clearStConsent(charId); } catch {}
}

/* The Firestore rules enforce the same server-side */
function isEmailVerified(): boolean {
  return auth.currentUser?.emailVerified === true;
}

/* Writes only storytellerUid, never roster or stats */
export async function claimStoryteller(rawCode: string): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid) throw new Error('Not authenticated');
  if (!isEmailVerified()) throw new Error('Storytellers must link a verified email first.');

  const code = rawCode.trim().toUpperCase();
  const ref = doc(db, 'coteries', code);
  const snap = await getDoc(ref);
  if (!snap.exists()) throw new Error(`No Coterie found with code "${code}"`);
  const current = (snap.data().storytellerUid as string | null) ?? null;
  if (current && current !== uid) throw new Error('This Coterie already has a Storyteller.');

  await setDoc(ref, { storytellerUid: uid, updatedAt: serverTimestamp() }, { merge: true });
}

/* Step down or kick; the uid mismatch then invalidates every player's consent */
export async function clearStoryteller(rawCode: string): Promise<void> {
  if (!auth.currentUser?.uid) throw new Error('Not authenticated');
  const code = rawCode.trim().toUpperCase();
  await setDoc(doc(db, 'coteries', code), { storytellerUid: null, updatedAt: serverTimestamp() }, { merge: true });
}

/* stConsent, outside the autosaved blob, is the security boundary for ST sheet access */
export async function setStConsent(charId: string, stUid: string): Promise<void> {
  if (!auth.currentUser?.uid) return;
  const consent: StConsent = { uid: stUid, approvedAt: Date.now() };
  /* Signal only after the write lands; approving wipes any decline so a rejoin re-prompts.
     The charId guard keeps a slow write off a switched-to character. */
  await setDoc(doc(db, 'characters', charId), { stConsent: consent, stDeclined: deleteField(), updatedAt: serverTimestamp() }, { merge: true });
  if (activeCharacterId.value === charId) {
    activeStConsent.value = consent;
    activeStDeclined.value = null;
  }
  try {
    const rec = await idbGet<IDBCharacterRecord>('characters', charId);
    if (rec) await idbPut('characters', { ...rec, stConsent: consent, stDeclined: null });
  } catch {}
}

/* Deleting the field makes the rules read it as null */
export async function clearStConsent(charId: string): Promise<void> {
  if (!auth.currentUser?.uid) return;
  await setDoc(doc(db, 'characters', charId), { stConsent: deleteField(), stDeclined: deleteField(), updatedAt: serverTimestamp() }, { merge: true });
  if (activeCharacterId.value === charId) {
    activeStConsent.value = null;
    activeStDeclined.value = null;
  }
  try {
    const rec = await idbGet<IDBCharacterRecord>('characters', charId);
    if (rec) await idbPut('characters', { ...rec, stConsent: null, stDeclined: null });
  } catch {}
}

/* No more prompts for this ST; write-then-signal, like setStConsent */
export async function setStDeclined(charId: string, stUid: string): Promise<void> {
  if (!auth.currentUser?.uid) return;
  await setDoc(doc(db, 'characters', charId), { stDeclined: stUid, updatedAt: serverTimestamp() }, { merge: true });
  if (activeCharacterId.value === charId) activeStDeclined.value = stUid;
  try {
    const rec = await idbGet<IDBCharacterRecord>('characters', charId);
    if (rec) await idbPut('characters', { ...rec, stDeclined: stUid });
  } catch {}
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
      const memberUids: string[] = data.memberUids ?? [];
      const prior: string[] = data.stKickVotes ?? [];
      /* Departed members' votes drop at every write */
      const votes = prior.filter(v => memberUids.includes(v) && v !== uid);
      if (!rescind) votes.push(uid);
      if (kickVotePassed(votes, memberUids)) {
        txn.update(ref, { storytellerUid: null, stKickVotes: [], updatedAt: serverTimestamp() });
      } else {
        txn.update(ref, { stKickVotes: votes, updatedAt: serverTimestamp() });
      }
    });
  } catch {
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

/* Coterie characters are public-readable, so only a stConsent naming this uid counts, not read success */
export async function getStClaimStatus(rawCode: string): Promise<StClaimStatus | null> {
  const uid = auth.currentUser?.uid;
  if (!uid) return null;
  const code = rawCode.trim().toUpperCase();
  const snap = await getDoc(doc(db, 'coteries', code));
  if (!snap.exists()) return null;
  const data = snap.data();
  const members: CoterieMember[] = data.members ?? [];
  const isStoryteller = (data.storytellerUid ?? null) === uid;
  let consented = 0;
  if (isStoryteller) {
    const reads = await Promise.allSettled(members.map(m => getDoc(doc(db, 'characters', m.characterId))));
    consented = reads.filter(r =>
      r.status === 'fulfilled' && r.value.exists() && (r.value.data().stConsent as StConsent | undefined)?.uid === uid,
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
function rosterEntryFor(m: CoterieMember, stUid: string, data: Record<string, unknown> | null): StRosterEntry {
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
  const consentUid = (data.stConsent as StConsent | undefined)?.uid;
  if (!consentMatchesSt(consentUid, stUid)) return locked;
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

/* onChange fires once every member has answered, then per update; a denied read locks that member */
export function subscribeStRoster(
  members: CoterieMember[],
  stUid: string,
  onChange: (roster: StRosterEntry[]) => void,
): () => void {
  const entries: StRosterEntry[] = members.map(m => rosterEntryFor(m, stUid, null));
  const ready = new Set<number>();
  const emit = () => { if (ready.size === members.length) onChange([...entries]); };
  const unsubs: (() => void)[] = [];
  const timers: ReturnType<typeof setTimeout>[] = [];
  let stopped = false;
  /* One retry per failed listener, so a transient denial doesn't lock a card until reload */
  const attach = (m: CoterieMember, i: number, retried: boolean) => {
    unsubs[i] = onSnapshot(
      doc(db, 'characters', m.characterId),
      snap => {
        entries[i] = rosterEntryFor(m, stUid, snap.exists() ? snap.data() : null);
        ready.add(i);
        emit();
      },
      err => {
        console.warn('[ST] roster listener failed for', m.characterId, err);
        entries[i] = rosterEntryFor(m, stUid, null);
        ready.add(i);
        emit();
        if (!retried && !stopped) timers.push(setTimeout(() => { if (!stopped) attach(m, i, true); }, 30_000));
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

/* The storytellerUid query roams to fresh devices; on failure only the local codes remain */
export async function loadMyChronicles(localCodes: string[]): Promise<StClaimStatus[]> {
  const uid = auth.currentUser?.uid;
  if (!uid) return [];
  const codes = new Set(localCodes.map(c => c.trim().toUpperCase()).filter(Boolean));
  try {
    const qs = await getDocs(query(collection(db, 'coteries'), where('storytellerUid', '==', uid)));
    qs.forEach(d => codes.add(d.id));
  } catch (err) {
    console.warn('[ST] chronicles query failed; using remembered codes only:', err);
  }
  const results = await Promise.allSettled([...codes].map(c => getStClaimStatus(c)));
  const out: StClaimStatus[] = [];
  for (const r of results) if (r.status === 'fulfilled' && r.value?.isStoryteller) out.push(r.value);
  return out;
}
