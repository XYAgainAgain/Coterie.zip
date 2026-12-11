import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { doc, deleteDoc, deleteField, getDocFromServer, setDoc, updateDoc, disableNetwork, enableNetwork, serverTimestamp, Timestamp } from 'firebase/firestore';
import { clearFirestore, closeAll, emulatorDb, loadRules } from './emulator';
import { makeDevice, waitFor, release, type Device } from './device';
import currentRules from '../../../firestore.rules?raw';
import rulesBefore from './fixtures/firestore.before.rules?raw';
import type { Gift, Item } from '../data/types';
import type { StRosterEntry } from '../state/stRosterLogic';
import { claimKey } from '../state/storyteller';

let devices: Device[] = [];
async function device(uid = 'alice', idb?: Map<string, unknown>, email: string | null = null): Promise<Device> {
  const d = await makeDevice(uid, idb, email);
  devices.push(d);
  return d;
}

async function cloudDoc(path: string[], uid = 'alice', db = emulatorDb(uid)): Promise<Record<string, unknown> | null> {
  try {
    const snap = await getDocFromServer(doc(db, path[0], ...path.slice(1)));
    return snap.exists() ? snap.data() : null;
  } catch (err) {
    if ((err as { code?: string }).code === 'permission-denied') return null;
    throw err;
  }
}

/* The cloud copy once check passes, or the last one read after ms */
async function cloudWhen(path: string[], check: (data: Record<string, unknown> | null) => boolean, ms = 10_000): Promise<Record<string, unknown> | null> {
  const end = Date.now() + ms;
  const db = emulatorDb('alice');
  for (;;) {
    const data = await cloudDoc(path, 'alice', db);
    if (check(data) || Date.now() > end) return data;
    await new Promise(r => setTimeout(r, 100));
  }
}

async function ownSheet(uid = 'alice', name = 'Ana'): Promise<{ a: Device; id: string }> {
  const a = await device(uid);
  const id = await a.p.createCharacter({ name });
  await a.p.flushSave();
  await waitFor(() => !!a.idb.get(id) && !(a.idb.get(id) as { pendingCreate?: boolean }).pendingCreate, 'create to land');
  await a.p.loadCharacter(id);
  return { a, id };
}

async function sharedSheet(): Promise<{ a: Device; b: Device; id: string }> {
  const { a, id } = await ownSheet();
  const b = await device();
  await b.p.loadCharacter(id);
  return { a, b, id };
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/* The write stamp every current client sends to Coterie and stState docs */
const w = () => ({ wAt: serverTimestamp() });

function edit(d: Device, patch: Record<string, unknown>): void {
  d.ch.character.value = { ...d.ch.character.value, ...patch };
}

async function goOffline(d: Device): Promise<void> {
  await disableNetwork(d.db);
  d.offline = true;
}

async function goOnline(d: Device): Promise<void> {
  await enableNetwork(d.db);
  d.offline = false;
}

beforeEach(async () => {
  await clearFirestore();
  localStorage.clear();
  window.location.pathname = '/vamp/';
});

afterEach(async () => {
  release(...devices);
  devices = [];
  await closeAll();
});

describe('two devices on one sheet', () => {
  it('lands a remote-only edit and pushes only the local diff (finding 2)', async () => {
    const { a, b, id } = await sharedSheet();
    edit(b, { hunger: 2 });
    edit(a, { harm: { superficial: 3, aggravated: 0 } });
    await a.p.flushSave();
    await waitFor(() => b.ch.character.value.harm.superficial === 3, 'b to receive harm');
    await b.p.flushSave();

    const cloud = await cloudDoc(['characters', id]);
    expect(cloud).toMatchObject({ hunger: 2, harm: { superficial: 3, aggravated: 0 } });
    await waitFor(() => a.ch.character.value.hunger === 2, 'a to receive hunger');
    expect(a.ch.character.value.harm.superficial).toBe(3);
  });

  it('applies a remote edit that lands while this device is offline, then pushes its own', async () => {
    const { a, b, id } = await sharedSheet();
    await goOffline(b);
    edit(b, { hunger: 4 });
    await b.p.flushSave();
    edit(a, { stains: 2 });
    await a.p.flushSave();
    await goOnline(b);
    await b.p.flushSave();
    await waitFor(() => b.ch.character.value.stains === 2, 'b to take the remote stains');
    expect(await cloudDoc(['characters', id])).toMatchObject({ hunger: 4, stains: 2 });
  });

  it('applies a remote edit that lands while this device has a push out', async () => {
    const { a, b, id } = await sharedSheet();
    b.hooks.afterTxnOnce = async () => {
      edit(a, { stains: 2 });
      await a.p.flushSave();
      await sleep(1000);
    };
    edit(b, { hunger: 4 });
    await b.p.flushSave();
    await waitFor(() => b.ch.character.value.stains === 2, 'b to take the remote stains');
    expect(b.ch.character.value.hunger).toBe(4);
    expect(await cloudDoc(['characters', id])).toMatchObject({ hunger: 4, stains: 2 });
  });

  it('gets the server confirmation of a cached snapshot, which changes only metadata (finding 8)', async () => {
    const { b, id } = await sharedSheet();
    const path = `characters/${id}`;
    await waitFor(() => b.snapshots.some(s => s.path === path && !s.hasPendingWrites && !s.fromCache), 'a confirmed snapshot', 3000);
  });

  it('keeps an undo made while the write was out, with the confirming snapshot ahead of the ack (finding 4)', async () => {
    const { b, id } = await sharedSheet();
    b.hooks.afterTxnOnce = async () => {
      edit(b, { hunger: 0 });
      await sleep(800);
    };
    edit(b, { hunger: 2 });
    await b.p.flushSave();
    expect(b.ch.character.value.hunger).toBe(0);
    await b.p.flushSave();
    expect(await cloudDoc(['characters', id])).toMatchObject({ hunger: 0 });
  });

  it('a sheet edit never overwrites newer Notebook content (finding b)', async () => {
    const { a, b, id } = await sharedSheet();
    const notes = [{ id: 'n1', title: 'From B', body: '' }];
    edit(b, { notes });
    await b.p.flushSave();
    edit(a, { hunger: 3 });
    await a.p.flushSave();
    const sub = await cloudDoc(['characters', id, 'private', 'notes']);
    expect(sub?.notes).toEqual(notes);
  });

  it('drops a sheet deleted on the other device and never recreates it', async () => {
    const { a, b, id } = await sharedSheet();
    await b.p.deleteCharacter(id);
    await waitFor(() => a.p.activeCharacterId.value === null, 'a to drop the sheet');
    expect(a.toastText()).toContain('This character was deleted on another device.');
    expect(a.idb.has(id)).toBe(false);
    await a.p.flushSave();
    expect(await cloudDoc(['characters', id])).toBeNull();
  });
});

describe('Coterie association (finding 5)', () => {
  it('a leave on one device detaches the other', async () => {
    const { a, b, id } = await sharedSheet();
    const code = await a.p.createCoterie();
    await waitFor(() => b.p.activeCoterie.value === code, 'b to join the context');
    window.location.pathname = `/vamp/${code}/ana`;
    await b.p.leaveCoterie();
    await waitFor(() => a.p.activeCoterie.value === null, 'a to leave the context');
    expect((a.idb.get(id) as { coterieId: string | null }).coterieId).toBeNull();
    expect(window.location.pathname).toBe(`/vamp/${id}`);
  });

  it('a Coterie deleted elsewhere resets the context and drops the association', async () => {
    const { a, b, id } = await sharedSheet();
    const code = await a.p.createCoterie();
    await waitFor(() => b.p.activeCoterie.value === code, 'b to join the context');
    await deleteDoc(doc(emulatorDb('alice'), 'coteries', code));
    for (const d of [a, b]) {
      await waitFor(() => d.p.activeCoterie.value === null, 'the context to reset');
      await waitFor(() => (d.idb.get(id) as { coterieId: string | null }).coterieId === null, 'the association to drop');
    }
    await new Promise(r => setTimeout(r, 500));
    /* The other device's association write can detach a device before the deleted-Coterie snapshot reaches it */
    const toasts = [a, b].map(d => d.toastText().filter(t => t === 'Your Coterie no longer exists.').length);
    expect(Math.max(...toasts)).toBe(1);
    expect(await cloudDoc(['characters', id])).toMatchObject({ coterieId: null, public: false });
  });

  it("a stale device's save never restores the association or the roster entry", async () => {
    const { a, b, id } = await sharedSheet();
    const code = await a.p.createCoterie();
    await waitFor(() => b.p.activeCoterie.value === code, 'b to join the context');
    a.p.stopOwnCharacterWatch();
    await b.p.leaveCoterie();
    edit(a, { name: 'Ana Renamed', hunger: 5 });
    await a.p.flushSave();

    const cloud = await cloudDoc(['characters', id]);
    expect(cloud).toMatchObject({ coterieId: null, public: false, hunger: 5 });
    const coterie = await cloudDoc(['coteries', code]);
    const members = (coterie?.members as Array<{ characterId: string }> | undefined) ?? [];
    expect(members.some(m => m.characterId === id)).toBe(false);
  });
});

describe('delete (finding 1)', () => {
  it('removes the parent, the Notebook, and the roster entry together', async () => {
    const { a, id } = await sharedSheet();
    const code = await a.p.createCoterie();
    await a.p.deleteCharacter(id);
    expect(await cloudDoc(['characters', id])).toBeNull();
    expect(await cloudDoc(['characters', id, 'private', 'notes'])).toBeNull();
    expect(await cloudDoc(['coteries', code])).toBeNull();
  });

  /* Transactions in this SDK bypass disableNetwork, so a commit whose result is withheld stands in for a lost answer */
  it('reports a delete whose commit landed unanswered only once a server read confirms it', async () => {
    const { b, id } = await sharedSheet();
    const code = await b.p.createCoterie();
    let answer: (() => void) | null = null;
    b.hooks.afterTxnOnce = () => new Promise<void>(r => { answer = r; });
    let settled = false;
    const del = b.p.deleteCharacter(id).then(() => 'deleted', () => 'kept').finally(() => { settled = true; });
    await waitFor(() => answer !== null, 'the commit to land');
    expect(await cloudDoc(['characters', id])).toBeNull();
    await sleep(6_000);
    expect(settled).toBe(false);
    await waitFor(() => settled, 'the server read to confirm the delete', 8_000);
    expect(await del).toBe('deleted');
    expect(b.toastText()).not.toContain("You're offline. Delete this character when you're back online.");
    expect(await cloudDoc(['coteries', code])).toBeNull();
    answer!();
    edit(b, { hunger: 4 });
    await b.p.flushSave();
    expect(await cloudDoc(['characters', id])).toBeNull();
  }, 30_000);
});

describe('viewer isolation (finding 7)', () => {
  it('a late owner load never overwrites the viewer sheet', async () => {
    const { b, id } = await sharedSheet();
    const viewed = { ...b.ch.BLANK_CHARACTER, name: 'Someone Else' };
    const load = b.p.loadCharacter(id);
    b.p.releaseOwnCharacter();
    b.p.activeCharacterId.value = null;
    b.ch.character.value = viewed;
    await load;
    expect(b.ch.character.value.name).toBe('Someone Else');
    expect(b.p.activeCharacterId.value).toBeNull();
  });
});

describe('Storyteller consent revoke (finding 9)', () => {
  async function consentedSheet() {
    const { a, id } = await sharedSheet();
    await a.p.setStConsent(id, 'st-user', null);
    return { a, id };
  }

  it('a queued revoke never clears an approval newer than the leave', async () => {
    const { a, id } = await consentedSheet();
    localStorage.setItem(`vamp-consent-revoke:${id}`, `alice|${Date.now() - 60_000}`);
    a.p.startAutoSave();
    await waitFor(() => localStorage.getItem(`vamp-consent-revoke:${id}`) === null, 'queue entry to drop');
    expect((await cloudDoc(['characters', id]))?.stConsent).toMatchObject({ uid: 'st-user' });
  });

  it('a queued revoke clears an older approval', async () => {
    const { a, id } = await consentedSheet();
    localStorage.setItem(`vamp-consent-revoke:${id}`, `alice|${Date.now() + 60_000}`);
    a.p.startAutoSave();
    await waitFor(() => localStorage.getItem(`vamp-consent-revoke:${id}`) === null, 'queue entry to drop');
    expect((await cloudDoc(['characters', id]))?.stConsent).toBeUndefined();
  });

  it('an approval landing mid-revoke survives, and a re-queued leave stays queued', async () => {
    const { a, id } = await consentedSheet();
    const key = `vamp-consent-revoke:${id}`;
    const queuedAt = Date.now() + 60_000;
    localStorage.setItem(key, `alice|${queuedAt}`);
    const other = emulatorDb('alice');
    a.hooks.insideTxnOnce = async () => {
      await setDoc(doc(other, 'characters', id), { stConsent: { uid: 'st-user', approvedAt: queuedAt + 1 }, consentAt: serverTimestamp(), updatedAt: serverTimestamp() }, { merge: true });
      localStorage.setItem(key, `alice|${queuedAt + 5}`);
    };
    a.p.startAutoSave();
    await waitFor(() => a.hooks.insideTxnOnce === undefined, 'the revoke to run');
    await new Promise(r => setTimeout(r, 1500));
    expect((await cloudDoc(['characters', id]))?.stConsent).toMatchObject({ approvedAt: queuedAt + 1 });
    expect(localStorage.getItem(key)).toBe(`alice|${queuedAt + 5}`);
  });
});

function legacyRow(row: unknown, patch: Record<string, unknown>): Map<string, unknown> {
  const legacy: Record<string, unknown> = { ...(row as Record<string, unknown>), ...patch, pendingSync: true };
  delete legacy.baseline; delete legacy.notesBaseline; delete legacy.pendingCreate; delete legacy.legacy; delete legacy.legacyNotes;
  return new Map<string, unknown>([[legacy.id as string, legacy]]);
}

describe('rows from before baselines (findings 11 and 12)', () => {
  it('a pending old row adopts the cloud copy and keeps its own copy as a backup', async () => {
    const { a, id } = await ownSheet();
    await updateDoc(doc(emulatorDb('alice'), 'characters', id), { stains: 3, hunger: 1 });
    const c = await device('alice', legacyRow(a.idb.get(id), { hunger: 4, stains: 0 }));
    c.p.startAutoSave();
    await waitFor(() => !!(c.idb.get(id) as { baseline?: unknown }).baseline, 'baseline adoption');
    await sleep(500);
    expect(await cloudDoc(['characters', id])).toMatchObject({ hunger: 1, stains: 3 });
    expect(c.idb.get(id)).toMatchObject({ hunger: 1, stains: 3, legacy: false, pendingCreate: false });
    const backups = [...c.prefs.entries()].filter(([k]) => k.startsWith(`recovered:${id}:`));
    expect(backups).toHaveLength(1);
    expect(backups[0][1]).toMatchObject({ hunger: 4, stains: 0 });
    expect(c.toastText()).toContain('Vamp updated how it saves. Edits on this device that never reached the cloud were kept as a backup.');
  });

  it('a pending old row with no cloud copy is neither created nor dropped', async () => {
    const { a, id } = await ownSheet();
    const row = a.idb.get(id);
    await a.p.deleteCharacter(id);
    const c = await device('alice', legacyRow(row, { hunger: 4 }));
    c.p.startAutoSave();
    await sleep(1500);
    await c.p.loadCharacter(id);
    await c.p.flushSave();
    expect(await cloudDoc(['characters', id])).toBeNull();
    expect(c.idb.get(id)).toMatchObject({ hunger: 4, pendingSync: true });
    expect(c.idb.get(id)).not.toHaveProperty('baseline');
  });
});

describe('missing versus denied', () => {
  it('the rules read a missing character as missing and still deny an existing one', async () => {
    const alice = emulatorDb('alice');
    expect((await getDocFromServer(doc(alice, 'characters', 'nobody'))).exists()).toBe(false);
    await setDoc(doc(emulatorDb('bob'), 'characters', 'bobs'), { ownerId: 'bob', name: 'B', schemaVersion: 2, createdAt: serverTimestamp() });
    await expect(getDocFromServer(doc(alice, 'characters', 'bobs'))).rejects.toMatchObject({ code: 'permission-denied' });
  });

  it('the Notebook rule refuses a write under a missing parent', async () => {
    const alice = emulatorDb('alice');
    await expect(setDoc(doc(alice, 'characters', 'gone', 'private', 'notes'), { ownerId: 'alice', notes: [] }))
      .rejects.toMatchObject({ code: 'permission-denied' });
    await setDoc(doc(alice, 'characters', 'here'), { ownerId: 'alice', name: 'A', schemaVersion: 2, createdAt: serverTimestamp() });
    await setDoc(doc(alice, 'characters', 'here', 'private', 'notes'), { ownerId: 'alice', notes: [] });
  });

  it("an old client's merge save can't recreate a deleted sheet, and still updates a live one", async () => {
    const { a, id } = await ownSheet();
    const alice = emulatorDb('alice');
    const oldSave = { name: 'Ana', ownerId: 'alice', schemaVersion: 2, coterieId: null, slug: 'ana', public: false, hunger: 3, updatedAt: serverTimestamp() };
    await setDoc(doc(alice, 'characters', id), oldSave, { merge: true });
    expect(await cloudDoc(['characters', id])).toMatchObject({ hunger: 3 });
    await a.p.deleteCharacter(id);
    await expect(setDoc(doc(alice, 'characters', id), oldSave, { merge: true })).rejects.toMatchObject({ code: 'permission-denied' });
    expect(await cloudDoc(['characters', id])).toBeNull();
  });

  it('a denied read never drops the row, pushes, or listens', async () => {
    const { a, id } = await ownSheet();
    const row = { ...(a.idb.get(id) as Record<string, unknown>), id: 'bobs' };
    await setDoc(doc(emulatorDb('bob'), 'characters', 'bobs'), { ownerId: 'bob', name: 'Bob', schemaVersion: 2, hunger: 1, createdAt: serverTimestamp() });
    const c = await device('alice', new Map([['bobs', row]]));
    await c.p.loadCharacter('bobs');
    expect(c.p.activeCharacterId.value).toBe('bobs');
    expect(c.toastText()).toContain("Vamp can't reach this character in the cloud right now. Your copy on this device is safe.");
    edit(c, { hunger: 5 });
    await c.p.flushSave();
    expect(c.idb.get('bobs')).toMatchObject({ hunger: 5 });
    expect(c.snapshots.some(s => s.path === 'characters/bobs')).toBe(false);
    expect(await cloudDoc(['characters', 'bobs'], 'bob')).toMatchObject({ hunger: 1, ownerId: 'bob' });
  });

  it('under the rules before the missing-doc clause, a sheet deleted elsewhere stays on this device', async () => {
    const { a, b, id } = await sharedSheet();
    await loadRules(rulesBefore);
    try {
      await b.p.deleteCharacter(id);
      await waitFor(() => a.toastText().includes("Vamp can't reach this character in the cloud right now. Your copy on this device is safe."), 'the unreachable toast');
      expect(a.idb.has(id)).toBe(true);
      expect(a.p.activeCharacterId.value).toBe(id);
      expect(a.toastText()).not.toContain('This character was deleted on another device.');
    } finally {
      await loadRules(currentRules);
    }
  });
});

describe('sweeps and retries', () => {
  it('an offline creation lands on reconnect without its sheet being active', async () => {
    const a = await device();
    a.p.startAutoSave();
    await goOffline(a);
    const id = await a.p.createCharacter({ name: 'Offline' });
    await sleep(1000);
    a.p.releaseOwnCharacter();
    a.p.activeCharacterId.value = null;
    await goOnline(a);
    window.dispatchEvent(new Event('online'));
    await waitFor(() => (a.idb.get(id) as { pendingCreate?: boolean }).pendingCreate === false, 'the create to land', 2500);
    expect(await cloudDoc(['characters', id])).toMatchObject({ name: 'Offline', ownerId: 'alice' });
  });
});

describe('Coterie cleanup races', () => {
  it('a delete cleans the Coterie the server names when the sheet moves mid-delete', async () => {
    const { a, b, id } = await sharedSheet();
    const first = await a.p.createCoterie();
    await waitFor(() => b.p.activeCoterie.value === first, 'b to join the context');
    const { a: carol } = await ownSheet('carol', 'Cara');
    await carol.p.joinCoterie(first);
    const { a: dave } = await ownSheet('dave', 'Dev');
    const second = await dave.p.createCoterie();
    a.p.stopOwnCharacterWatch();
    let firstBefore: Record<string, unknown> | null = null;
    a.hooks.beforeTxn = async () => {
      a.hooks.beforeTxn = undefined;
      await b.p.leaveCoterie();
      await b.p.joinCoterie(second);
      firstBefore = await cloudDoc(['coteries', first], 'carol');
    };

    await a.p.deleteCharacter(id);
    expect(a.hooks.beforeTxn).toBeUndefined();
    const secondAfter = await cloudDoc(['coteries', second], 'dave');
    const members = (secondAfter?.members as Array<{ characterId: string }>).map(m => m.characterId);
    expect(members).not.toContain(id);
    expect(secondAfter?.memberUids).not.toContain('alice');
    const before = firstBefore as Record<string, unknown> | null;
    expect(await cloudDoc(['coteries', first], 'carol')).toMatchObject({ members: before?.members, memberUids: before?.memberUids });
  });

  it('a deleted Coterie never clears an association made elsewhere since', async () => {
    const { a, id } = await ownSheet();
    const first = await a.p.createCoterie();
    const other = emulatorDb('alice');
    await setDoc(doc(other, 'coteries', 'FRESH'), { ...w(), memberUids: ['alice'], members: [] });
    a.p.stopOwnCharacterWatch();
    await updateDoc(doc(other, 'characters', id), { coterieId: 'FRESH', public: true });
    await deleteDoc(doc(other, 'coteries', first));
    await waitFor(() => a.p.activeCoterie.value === null, 'the context to reset');
    await sleep(1000);
    expect(await cloudDoc(['characters', id])).toMatchObject({ coterieId: 'FRESH', public: true });
  });

  it('the Coterie listener gets metadata-only changes without re-applying, and a deletion seen on reconnect resets', async () => {
    const { a, id } = await ownSheet();
    const code = await a.p.createCoterie();
    const path = `coteries/${code}`;
    const state = a.co.coterieState.value;
    await disableNetwork(a.db);
    await waitFor(() => a.snapshots.some(s => s.path === path && s.fromCache), 'an offline metadata snapshot');
    expect(a.co.coterieState.value).toBe(state);
    await deleteDoc(doc(emulatorDb('alice'), 'coteries', code));
    await enableNetwork(a.db);
    await waitFor(() => a.p.activeCoterie.value === null, 'the context to reset');
    await waitFor(() => (a.idb.get(id) as { coterieId: string | null }).coterieId === null, 'the association to drop');
  });
});

function testGift(toCharacterId: string, id: string): Gift {
  const item: Item = {
    id: `item-${id}`, name: 'Knife', type: 'Weapon' as Item['type'], tags: [], description: '', qty: 1,
    equipped: false, isContainer: false, containerId: null,
  };
  return { id, item, fromCharacterId: 'st', fromDisplayName: 'The ST', toCharacterId, verb: 'slid', createdAt: Date.now() };
}

describe('gift claims', () => {
  it('a gift claimed by two devices on one sheet lands once under its gift id', async () => {
    const { a, b, id } = await sharedSheet();
    const code = await a.p.createCoterie();
    await waitFor(() => b.p.activeCoterie.value === code, 'b to join the context');
    const gift = testGift(id, 'g-won');
    await updateDoc(doc(emulatorDb('alice'), 'coteries', code), { ...w(), giftQueue: [gift] });
    await waitFor(() => [a, b].some(d => d.ch.character.value.items.some(i => i.id === gift.id)), 'the gift to land');
    await a.p.flushSave();
    await b.p.flushSave();
    await waitFor(() => [a, b].every(d => d.ch.character.value.items.some(i => i.id === gift.id)), 'both devices to hold it');
    await a.p.flushSave();
    await b.p.flushSave();
    const items = ((await cloudDoc(['characters', id]))?.items as Item[]).filter(i => i.id === gift.id);
    expect(items).toHaveLength(1);
    for (const d of [a, b]) expect(d.ch.character.value.items.filter(i => i.id === gift.id)).toHaveLength(1);
    expect((await cloudDoc(['coteries', code]))?.giftQueue).toEqual([]);
  });

  it('a claim that failed retries on reconnect', async () => {
    const { a, id } = await ownSheet();
    const code = await a.p.createCoterie();
    a.p.startAutoSave();
    let refused = false;
    a.hooks.beforeTxn = async () => {
      a.hooks.beforeTxn = undefined;
      refused = true;
      throw Object.assign(new Error('offline'), { code: 'unavailable' });
    };
    const gift = testGift(id, 'g-retry');
    await updateDoc(doc(emulatorDb('alice'), 'coteries', code), { ...w(), giftQueue: [gift] });
    await waitFor(() => refused, 'the claim to fail');
    await sleep(500);
    expect(a.ch.character.value.items.some(i => i.id === gift.id)).toBe(false);
    window.dispatchEvent(new Event('online'));
    await waitFor(() => a.ch.character.value.items.some(i => i.id === gift.id), 'the retried claim to land');
    expect((await cloudDoc(['coteries', code]))?.giftQueue).toEqual([]);
  });

  it("a gift to a departed member stays queued through the Storyteller's Haven writes", async () => {
    const { a, id } = await ownSheet();
    const code = await a.p.createCoterie();
    release(a);
    const departed = testGift('departed', 'g-departed');
    await updateDoc(doc(emulatorDb('alice'), 'coteries', code), { ...w(), giftQueue: [departed], havenItems: [{ ...departed.item, id: 'lamp', name: 'Lamp', containerId: 'haven' }] });
    const st = await device('st', undefined, 'st@coterie.invalid');
    await st.p.claimStoryteller(code);
    expect(await st.p.loadCoterie(code)).toBe('loaded');
    st.sts.stLiveCode.value = code;
    expect(await st.st.stAddHavenItem({ ...departed.item, id: 'rope', name: 'Rope' })).toBe(true);
    expect(await st.st.stGiftHavenItem('lamp', id, 'Ana')).toBe(true);
    const coterie = await cloudDoc(['coteries', code]);
    const queue = coterie?.giftQueue as Gift[];
    expect(queue.map(g => g.toCharacterId).sort()).toEqual(['departed', id].sort());
    expect((coterie?.havenItems as Item[]).map(i => i.id)).toEqual(['rope']);
  });
});

describe('two tabs on one IndexedDB', () => {
  async function twoTabs() {
    const shared = new Map<string, unknown>();
    const a = await device('alice', shared);
    const id = await a.p.createCharacter({ name: 'Ana' });
    await a.p.flushSave();
    await waitFor(() => (shared.get(id) as { pendingCreate?: boolean }).pendingCreate === false, 'create to land');
    await a.p.loadCharacter(id);
    const b = await device('alice', shared);
    await b.p.loadCharacter(id);
    return { a, b, id, shared };
  }
  const stored = (shared: Map<string, unknown>, id: string) => shared.get(id) as Record<string, unknown> & { baseline: Record<string, string> };

  it("a snapshot applied in one tab keeps the other tab's offline edit", async () => {
    const { a, b, id, shared } = await twoTabs();
    await goOffline(a);
    edit(a, { hunger: 4 });
    void a.p.flushSave();
    await waitFor(() => stored(shared, id).hunger === 4, 'the offline edit to be stored');
    const c = await device();
    await c.p.loadCharacter(id);
    edit(c, { stains: 2 });
    await c.p.flushSave();
    await waitFor(() => b.ch.character.value.stains === 2, 'b to take the remote stains');
    await waitFor(() => stored(shared, id).stains === 2, 'the snapshot to be stored');
    expect(stored(shared, id).hunger).toBe(4);
    expect(JSON.parse(stored(shared, id).baseline.hunger)).not.toBe(4);
    await waitFor(() => b.ch.character.value.hunger === 4, "b to adopt the other tab's edit");
    await b.p.flushSave();
    expect(await cloudDoc(['characters', id])).toMatchObject({ hunger: 4, stains: 2 });
  });

  it("an idle tab takes the other tab's stored edit, and its own save keeps it", async () => {
    const { a, b, id, shared } = await twoTabs();
    b.p.startAutoSave();
    await goOffline(a);
    edit(a, { humanity: 5 });
    void a.p.flushSave();
    await waitFor(() => b.ch.character.value.humanity === 5, "b to hear the other tab's write");
    edit(b, { stains: 1 });
    await b.p.flushSave();
    expect(stored(shared, id)).toMatchObject({ humanity: 5, stains: 1 });
    expect(await cloudDoc(['characters', id])).toMatchObject({ humanity: 5, stains: 1 });
  });
});

describe('id-keyed arrays across devices', () => {
  it('a gift claimed on one device survives an unsaved inventory edit on the other', async () => {
    const { a, b, id } = await sharedSheet();
    const code = await a.p.createCoterie();
    await waitFor(() => b.p.activeCoterie.value === code, 'b to join the context');
    b.p.stopCoterieListener();
    const knife = { ...testGift(id, 'x').item, id: 'own-knife' };
    edit(a, { items: [knife] });
    await a.p.flushSave();
    await waitFor(() => b.ch.character.value.items.some(i => i.id === 'own-knife'), 'b to hold the knife');
    edit(b, { items: b.ch.character.value.items.map(i => (i.id === 'own-knife' ? { ...i, qty: 3 } : i)) });
    const gift = testGift(id, 'g-claimed');
    await updateDoc(doc(emulatorDb('alice'), 'coteries', code), { ...w(), giftQueue: [gift] });
    await waitFor(() => a.ch.character.value.items.some(i => i.id === gift.id), 'a to claim the gift');
    await a.p.flushSave();
    await waitFor(() => b.ch.character.value.items.some(i => i.id === gift.id), 'b to merge the gift');
    await b.p.flushSave();
    const items = (await cloudDoc(['characters', id]))?.items as Item[];
    expect(items.map(i => [i.id, i.qty])).toEqual([['own-knife', 3], ['g-claimed', 1]]);
  });
});

describe('delete races', () => {
  it('a delete waits for a create still out and removes it once it lands', async () => {
    const a = await device();
    let land!: () => void;
    const held = new Promise<void>(r => { land = r; });
    let issued = false;
    a.hooks.insideTxnOnce = async () => { issued = true; await held; };
    const id = await a.p.createCharacter({ name: 'Racer' });
    await waitFor(() => issued, 'the create to be issued');
    const del = a.p.deleteCharacter(id);
    await sleep(500);
    land();
    await del;
    expect(await cloudDoc(['characters', id])).toBeNull();
    expect(a.idb.has(id)).toBe(false);
  });

  it('under the rules before the missing-doc clause, a sheet never created still deletes', async () => {
    await loadRules(rulesBefore);
    try {
      const a = await device();
      a.hooks.beforeTxn = async () => { throw Object.assign(new Error('refused'), { code: 'permission-denied' }); };
      const id = await a.p.createCharacter({ name: 'Never' });
      await a.p.flushSave();
      a.hooks.beforeTxn = undefined;
      await a.p.deleteCharacter(id);
      expect(a.idb.has(id)).toBe(false);
    } finally {
      await loadRules(currentRules);
    }
  });

  it('under the rules before the missing-doc clause, a new sheet still lands', async () => {
    await loadRules(rulesBefore);
    try {
      const a = await device();
      const id = await a.p.createCharacter({ name: 'Old Rules' });
      await a.p.flushSave();
      expect(await cloudWhen(['characters', id], c => !!c)).toMatchObject({ name: 'Old Rules', ownerId: 'alice' });
    } finally {
      await loadRules(currentRules);
    }
  });

  it("a delete drops the account's uid when its other sheet left the Coterie after the preflight", async () => {
    const { a, id } = await ownSheet();
    const code = await a.p.createCoterie();
    const b = await device();
    const other = await b.p.createCharacter({ name: 'Bea' });
    await b.p.flushSave();
    await waitFor(() => (b.idb.get(other) as { pendingCreate?: boolean }).pendingCreate === false, 'the second create to land');
    await b.p.loadCharacter(other);
    await b.p.joinCoterie(code);
    a.p.stopOwnCharacterWatch();
    a.hooks.beforeTxn = async () => {
      a.hooks.beforeTxn = undefined;
      await b.p.leaveCoterie();
    };
    await a.p.deleteCharacter(id);
    expect(a.hooks.beforeTxn).toBeUndefined();
    expect(await cloudDoc(['coteries', code])).toBeNull();
  });
});

describe('legacy Notebook on the cloud parent', () => {
  const newer = [{ id: 'p1', title: 'Newer', body: 'From the parent' }];
  async function parentNotesSheet(patch: Record<string, unknown> = {}) {
    const { a, id } = await ownSheet();
    const row = { ...(a.idb.get(id) as Record<string, unknown>), ...patch };
    release(a);
    const alice = emulatorDb('alice');
    await deleteDoc(doc(alice, 'characters', id, 'private', 'notes'));
    await updateDoc(doc(alice, 'characters', id), { notes: newer });
    const c = await device('alice', new Map([[id, row]]));
    await c.p.loadCharacter(id);
    await c.p.flushSave();
    return { c, id };
  }

  it('a clean device Notebook takes the parent notes into the subdoc', async () => {
    const { c, id } = await parentNotesSheet();
    expect(c.ch.character.value.notes).toEqual(newer);
    expect((await cloudDoc(['characters', id, 'private', 'notes']))?.notes).toEqual(newer);
    expect(await cloudDoc(['characters', id])).not.toHaveProperty('notes');
    expect([...c.prefs.keys()].some(k => k.startsWith('recovered:'))).toBe(false);
  });

  it('a diverged device Notebook is backed up before the parent notes migrate', async () => {
    const mine = [{ id: 'm1', title: 'Mine', body: '' }];
    const { c, id } = await parentNotesSheet({ notes: mine });
    expect(c.ch.character.value.notes).toEqual(newer);
    expect((await cloudDoc(['characters', id, 'private', 'notes']))?.notes).toEqual(newer);
    /* The backup delays the migration, so the parent's notes clear in a push after flushSave returns */
    for (let i = 0; i < 100 && (await cloudDoc(['characters', id]))?.notes; i++) await sleep(100);
    expect(await cloudDoc(['characters', id])).not.toHaveProperty('notes');
    const backups = [...c.prefs.entries()].filter(([k]) => k.startsWith(`recovered:${id}:`));
    expect(backups).toHaveLength(1);
    expect(backups[0][1]).toMatchObject({ notes: mine });
  });
});

describe('pushes against the server copy', () => {
  it('an offline inventory add never erases a gift claimed on the other device', async () => {
    const { a, b, id } = await sharedSheet();
    const code = await a.p.createCoterie();
    await waitFor(() => b.p.activeCoterie.value === code, 'b to join the context');
    b.p.stopCoterieListener();
    b.p.startAutoSave();
    await goOffline(b);
    const rope = { ...testGift(id, 'x').item, id: 'b-rope', name: 'Rope' };
    edit(b, { items: [rope] });
    void b.p.flushSave();
    await waitFor(() => (b.idb.get(id) as { items: Item[] }).items.some(i => i.id === rope.id), 'the offline add to be stored');
    const gift = testGift(id, 'g-kept');
    await updateDoc(doc(emulatorDb('alice'), 'coteries', code), { ...w(), giftQueue: [gift] });
    await waitFor(() => a.ch.character.value.items.some(i => i.id === gift.id), 'a to claim the gift');
    await a.p.flushSave();
    expect(((await cloudDoc(['characters', id]))?.items as Item[]).map(i => i.id)).toEqual([gift.id]);
    await goOnline(b);
    window.dispatchEvent(new Event('online'));
    const both = (items: Item[] | undefined) => !!items && [rope.id, gift.id].every(x => items.some(i => i.id === x));
    const cloud = await cloudWhen(['characters', id], c => both(c?.items as Item[]));
    expect((cloud?.items as Item[]).map(i => i.id).sort()).toEqual([gift.id, rope.id].sort());
    await waitFor(() => [a, b].every(d => both(d.ch.character.value.items)), 'both devices to hold both');
    await sleep(2500);
    const txns = a.txns + b.txns;
    await sleep(3000);
    expect(a.txns + b.txns).toBe(txns);
  });

  it('a delete left unconfirmed keeps saving on the device and pushes once the sheet reads back', async () => {
    const { a, id } = await ownSheet();
    a.p.startAutoSave();
    const denied = async () => { throw Object.assign(new Error('denied'), { code: 'permission-denied' }); };
    a.hooks.beforeTxn = async () => {
      a.hooks.beforeTxn = undefined;
      a.hooks.beforeServerRead = denied;
      throw Object.assign(new Error('offline'), { code: 'unavailable' });
    };
    await expect(a.p.deleteCharacter(id)).rejects.toThrow('Delete unconfirmed');
    a.hooks.beforeServerRead = undefined;
    edit(a, { hunger: 4 });
    await a.p.flushSave();
    expect(a.idb.get(id)).toMatchObject({ hunger: 4 });
    await sleep(500);
    expect((await cloudDoc(['characters', id]))?.hunger).not.toBe(4);
    window.dispatchEvent(new Event('online'));
    expect((await cloudWhen(['characters', id], c => c?.hunger === 4))?.hunger).toBe(4);
    expect(a.p.activeCharacterId.value).toBe(id);
  });

  it('two devices that both saw no Notebook keep both first notes', async () => {
    const { a, b, id } = await sharedSheet();
    edit(a, { notes: [] });
    await a.p.flushSave();
    await b.p.loadCharacter(id);
    await deleteDoc(doc(emulatorDb('alice'), 'characters', id, 'private', 'notes'));
    b.offline = true;
    await b.p.loadCharacter(id);
    expect(b.idb.get(id)).toMatchObject({ notes: [], notesBaseline: '[]' });
    const fromA = { id: 'n-a', title: 'From A', body: '' };
    const fromB = { id: 'n-b', title: 'From B', body: '' };
    edit(a, { notes: [fromA] });
    await a.p.flushSave();
    expect((await cloudDoc(['characters', id, 'private', 'notes']))?.notes).toEqual([fromA]);
    b.offline = false;
    edit(b, { notes: [fromB] });
    await b.p.flushSave();
    const ids = ((await cloudDoc(['characters', id, 'private', 'notes']))?.notes as Array<{ id: string }>).map(n => n.id);
    expect(ids.sort()).toEqual(['n-a', 'n-b']);
    expect(b.ch.character.value.notes.map(n => n.id).sort()).toEqual(['n-a', 'n-b']);
  });

  it('a create whose ack was lost merges the landed copy instead of writing it again', async () => {
    const a = await device();
    /* Rules before the missing-doc clause deny the pre-read, so the create transaction is what finds the landed doc */
    a.hooks.beforeServerRead = async path => {
      if (/^characters\/[^/]+$/.test(path)) throw Object.assign(new Error('denied'), { code: 'permission-denied' });
    };
    a.hooks.afterTxnOnce = async () => { throw Object.assign(new Error('lost'), { code: 'unavailable' }); };
    const id = await a.p.createCharacter({ name: 'Lost Ack' });
    const landed = await cloudWhen(['characters', id], c => !!c);
    expect(landed).toMatchObject({ name: 'Lost Ack' });
    edit(a, { hunger: 3 });
    await a.p.flushSave();
    const cloud = await cloudWhen(['characters', id], c => c?.hunger === 3);
    expect(cloud).toMatchObject({ name: 'Lost Ack', hunger: 3 });
    expect(cloud?.createdAt).toEqual(landed?.createdAt);
    expect(a.idb.get(id)).toMatchObject({ pendingCreate: false });
    a.hooks.beforeServerRead = undefined;
  });
});

describe('two tabs on one association', () => {
  it("a tab follows the other tab's join and leave, Coterie and URL included", async () => {
    const shared = new Map<string, unknown>();
    const a = await device('alice', shared);
    const id = await a.p.createCharacter({ name: 'Ana' });
    await a.p.flushSave();
    await waitFor(() => (shared.get(id) as { pendingCreate?: boolean }).pendingCreate === false, 'create to land');
    await a.p.loadCharacter(id);
    const b = await device('alice', shared);
    await b.p.loadCharacter(id);
    b.p.stopOwnCharacterWatch();
    b.p.startAutoSave();

    const code = await a.p.createCoterie();
    await waitFor(() => b.p.activeCoterie.value === code, 'b to follow the join');
    const { a: carol } = await ownSheet('carol', 'Cara');
    await carol.p.joinCoterie(code);
    b.hearsTabs = false;
    await a.p.leaveCoterie();
    await sleep(200);
    window.location.pathname = `/vamp/${code}/ana`;
    b.hearsTabs = true;
    edit(a, { stains: 1 });
    await a.p.flushSave();
    await waitFor(() => b.p.activeCoterie.value === null, 'b to follow the leave');
    expect(window.location.pathname).toBe(`/vamp/${id}`);
  });
});

describe('Storyteller roster', () => {
  it('a member leaving never stalls the Storyteller', async () => {
    const { a, id } = await ownSheet();
    const code = await a.p.createCoterie();
    const { a: bob, id: bobId } = await ownSheet('bob', 'Bo');
    await bob.p.joinCoterie(code);
    const st = await device('st', undefined, 'st@coterie.invalid');
    await st.p.claimStoryteller(code);
    const claim = (await cloudDoc(['coteries', code]))?.stClaimId as string;
    await a.p.setStConsent(id, 'st', claim);
    await bob.p.setStConsent(bobId, 'st', claim);
    expect(await st.p.loadCoterie(code)).toBe('loaded');
    let roster: StRosterEntry[] = [];
    const stop = st.p.subscribeStRoster(st.co.coterieState.value.members, 'st', claim, r => { roster = r; });
    try {
      await waitFor(() => roster.length === 2 && roster.every(e => e.consented), 'both cards');
      await bob.p.leaveCoterie();
      await waitFor(() => roster.find(e => e.characterId === bobId)?.consented === false, 'the departed card to lock');
      await waitFor(() => st.co.coterieState.value.members.length === 1, 'the Storyteller to see the leave');
      edit(a, { hunger: 3 });
      await a.p.flushSave();
      await waitFor(() => roster.find(e => e.characterId === id)?.vitals?.hunger === 3, "the remaining member's card to update");
      await updateDoc(doc(emulatorDb('alice'), 'coteries', code), { ...w(), typeName: 'After' });
      await waitFor(() => st.co.coterieState.value.typeName === 'After', 'the Coterie listener to keep running');
    } finally {
      stop();
    }
  });
});

const ST_EMAIL = 'st@coterie.invalid';

/* Alice and Bob in one Coterie, each through the app */
async function table() {
  const { a, id } = await ownSheet();
  const code = await a.p.createCoterie();
  const { a: bob, id: bobId } = await ownSheet('bob', 'Bo');
  await bob.p.joinCoterie(code);
  return { a, id, bob, bobId, code };
}

async function seat(code: string, uid = 'st', email = ST_EMAIL): Promise<Device> {
  const st = await device(uid, undefined, email);
  await st.p.claimStoryteller(code);
  return st;
}

/* A dashboard doc in an older format, which only the earlier rules accept */
async function legacyStState(code: string, data: Record<string, unknown>): Promise<void> {
  await loadRules(rulesBefore);
  try {
    await setDoc(doc(emulatorDb('st', { email: ST_EMAIL, email_verified: true }), 'stState', code), data);
  } finally {
    await loadRules(currentRules);
  }
}

const denied = { code: 'permission-denied' };
const coterieRef = (uid: string, code: string, email?: string) =>
  doc(emulatorDb(uid, email ? { email, email_verified: true } : {}), 'coteries', code);

describe('the Storyteller seat and the vote', () => {
  it('no single member clears the seat, forges votes, or takes the seat unverified', async () => {
    const { code } = await table();
    await seat(code);
    const bob = coterieRef('bob', code);
    await expect(updateDoc(bob, { ...w(), storytellerUid: null, stClaimId: null })).rejects.toMatchObject(denied);
    await expect(updateDoc(bob, { ...w(), stClaimId: 'forged' })).rejects.toMatchObject(denied);
    await expect(updateDoc(bob, { ...w(), stKickVotes: ['alice', 'bob'] })).rejects.toMatchObject(denied);
    await expect(updateDoc(bob, { ...w(), storytellerUid: null, stClaimId: null, stKickVotes: [] })).rejects.toMatchObject(denied);
    await updateDoc(bob, { ...w(), stKickVotes: ['bob'] });
    await expect(updateDoc(bob, { ...w(), storytellerUid: 'bob' })).rejects.toMatchObject(denied);
    await expect(updateDoc(coterieRef('st', code, ST_EMAIL), { ...w(), stKickVotes: [] })).rejects.toMatchObject(denied);
    expect(await cloudDoc(['coteries', code])).toMatchObject({ storytellerUid: 'st', stKickVotes: ['bob'] });

    const { code: open } = await table();
    await expect(updateDoc(coterieRef('bob', open), { ...w(), storytellerUid: 'bob', stClaimId: 'x', stKickVotes: [] })).rejects.toMatchObject(denied);
    await expect(updateDoc(coterieRef('bob', open, 'bob@coterie.invalid'), { ...w(), storytellerUid: 'bob', stKickVotes: [] })).rejects.toMatchObject(denied);
    await expect(setDoc(doc(emulatorDb('mallory'), 'coteries', 'SEIZE'), { ...w(), memberUids: ['mallory'], storytellerUid: 'mallory' })).rejects.toMatchObject(denied);
  });

  it('the unanimous vote clears the seat and its claim', async () => {
    const { a, bob, code } = await table();
    await seat(code);
    await a.p.castStKickVote();
    expect(await cloudDoc(['coteries', code])).toMatchObject({ storytellerUid: 'st', stKickVotes: ['alice'] });
    await waitFor(() => bob.co.coterieState.value.stKickVotes.length === 1, 'bob to see the vote');
    await bob.p.castStKickVote();
    expect(await cloudDoc(['coteries', code])).toMatchObject({ storytellerUid: null, stClaimId: null, stKickVotes: [] });
  });

  it('a leave by the last holdout completes the vote', async () => {
    const { a, bob, code } = await table();
    await seat(code);
    await a.p.castStKickVote();
    await bob.p.leaveCoterie();
    expect(await cloudDoc(['coteries', code])).toMatchObject({ storytellerUid: null, stClaimId: null, memberUids: ['alice'] });
  });

  it('a re-claimed seat starts with no consent: the old one stops granting read, stops counting, and is refused', async () => {
    const { a, id, code } = await table();
    const st = await seat(code);
    await waitFor(() => a.co.coterieState.value.stClaimId !== null, 'alice to see the claim');
    const first = a.co.coterieState.value.stClaimId;
    const firstStamp = (await cloudDoc(['coteries', code]))?.stClaimId;
    expect(claimKey(firstStamp)).toBe(first);
    await a.p.setStConsent(id, 'st', first);
    await updateDoc(doc(emulatorDb('alice'), 'characters', id), { public: false });
    const stDb = emulatorDb('st', { email: ST_EMAIL, email_verified: true });
    expect((await getDocFromServer(doc(stDb, 'characters', id))).exists()).toBe(true);
    expect((await st.p.getStClaimStatus(code))?.consented).toBe(1);

    await st.p.clearStoryteller(code);
    const stRef = coterieRef('st', code, ST_EMAIL);
    await expect(updateDoc(stRef, { ...w(), storytellerUid: 'st', stClaimId: firstStamp, stKickVotes: [] })).rejects.toMatchObject(denied);
    await expect(updateDoc(stRef, { ...w(), storytellerUid: 'st', stClaimId: 'mine', stKickVotes: [] })).rejects.toMatchObject(denied);
    await st.p.claimStoryteller(code);
    const second = claimKey((await cloudDoc(['coteries', code]))?.stClaimId);
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
    await expect(getDocFromServer(doc(stDb, 'characters', id))).rejects.toMatchObject(denied);
    expect((await st.p.getStClaimStatus(code))?.consented).toBe(0);
    await waitFor(() => a.co.coterieState.value.stClaimId === second, 'alice to see the new claim');
    await expect(a.p.setStConsent(id, 'st', first)).rejects.toMatchObject(denied);
    await a.p.setStDeclined(id, 'st', second);
    await a.p.setStConsent(id, 'st', second);
    expect((await getDocFromServer(doc(stDb, 'characters', id))).exists()).toBe(true);
  });
});

describe('Coterie membership is the Storyteller\'s', () => {
  it("a member can't remove another member's uid or edit another's roster entry", async () => {
    const { bobId, code } = await table();
    const alice = coterieRef('alice', code);
    await expect(updateDoc(alice, { ...w(), memberUids: ['alice'] })).rejects.toMatchObject(denied);
    const members = (await cloudDoc(['coteries', code]))?.members as Array<Record<string, unknown>>;
    await expect(updateDoc(alice, { ...w(), members: members.filter(m => m.characterId !== bobId) })).rejects.toMatchObject(denied);
    await expect(updateDoc(alice, { ...w(), members: members.map(m => (m.characterId === bobId ? { ...m, name: 'Mud' } : m)) })).rejects.toMatchObject(denied);
    await expect(updateDoc(alice, { ...w(), members: [...members, { ...members[0], characterId: bobId, name: 'Fake' }] })).rejects.toMatchObject(denied);
    expect(await cloudDoc(['coteries', code])).toMatchObject({ memberUids: ['alice', 'bob'], members });
  });

  it('join and leave still work with no Storyteller and with one', async () => {
    const { code } = await table();
    const { a: carol, id: carolId } = await ownSheet('carol', 'Cara');
    await carol.p.joinCoterie(code);
    let cot = await cloudDoc(['coteries', code]);
    expect(cot?.memberUids).toContain('carol');
    expect((cot?.members as Array<{ characterId: string }>).some(m => m.characterId === carolId)).toBe(true);
    await carol.p.leaveCoterie();
    cot = await cloudDoc(['coteries', code]);
    expect(cot?.memberUids).not.toContain('carol');
    await seat(code);
    await carol.p.loadCharacter(carolId);
    await carol.p.joinCoterie(code);
    expect((await cloudDoc(['coteries', code]))?.memberUids).toContain('carol');
    await carol.p.leaveCoterie();
    expect((await cloudDoc(['coteries', code]))?.memberUids).not.toContain('carol');
  });

  it('the Storyteller removes a member, and the removed sheet detaches', async () => {
    const { bob, bobId, code } = await table();
    const st = await seat(code);
    expect(await st.p.loadCoterie(code)).toBe('loaded');
    st.sts.stLiveCode.value = code;
    window.location.pathname = `/vamp/${code}/bo`;
    expect(await st.st.stRemoveMember(bobId, 'Bo')).toBe(true);
    const cot = await cloudDoc(['coteries', code]);
    expect(cot?.memberUids).toEqual(['alice']);
    expect((cot?.members as Array<{ characterId: string }>).map(m => m.characterId)).not.toContain(bobId);
    await waitFor(() => bob.p.activeCoterie.value === null, 'bob to leave the context');
    await waitFor(() => (bob.idb.get(bobId) as { coterieId: string | null }).coterieId === null, 'the association to drop');
    expect(await cloudDoc(['characters', bobId], 'bob')).toMatchObject({ coterieId: null, public: false });
    expect(bob.toastText()).toContain('The Storyteller removed this character from the Coterie.');
    expect(window.location.pathname).toBe(`/vamp/${bobId}`);
  });

  it("members' shared writes still land: roster, stats, Haven, Clock, gifts, dice, initiative", async () => {
    const { a, id, bob, bobId, code } = await table();
    a.p.startAutoSave();
    edit(a, { hunger: 3 });
    await a.p.flushSave();
    await waitFor(() => bob.co.coterieState.value.members.find(m => m.characterId === id)?.hunger === 3, 'the roster summary');
    a.co.adjustCoterieStat('Clout', 1);
    a.co.fillMasquerade();
    a.p.flushCoterieSave();
    await a.p.setMyInitiative(7);
    const knife = { ...testGift(id, 'x').item, id: 'knife' };
    const lamp = { ...testGift(id, 'x').item, id: 'lamp', name: 'Lamp' };
    edit(a, { items: [knife, lamp] });
    await a.p.flushSave();
    expect(await a.p.depositToHaven('lamp')).toBe(true);
    await a.p.giveItem('knife', bobId, 1);
    expect(await a.p.appendCoterieRoll({ id: 'r1' } as never)).toBe(true);
    const cot = await cloudWhen(['coteries', code], c => (c?.stats as { Clout: number })?.Clout === 1);
    expect(cot).toMatchObject({ stats: { Clout: 1 }, masqueradeClock: { filled: 1 } });
    expect((cot?.members as Array<{ characterId: string; initiative?: number }>).find(m => m.characterId === id)?.initiative).toBe(7);
    expect((cot?.havenItems as Item[]).map(i => i.id)).toEqual(['lamp']);
    await waitFor(() => bob.ch.character.value.items.some(i => i.name === 'Knife'), 'bob to claim the gift');
    expect((cot?.diceRolls as Array<{ id: string }>)[0].id).toBe('r1');
  });
});

describe('leftovers', () => {
  it('two players editing different Coterie stats keep both', async () => {
    const { a, bob, code } = await table();
    a.co.adjustCoterieStat('Clout', 2);
    bob.co.adjustCoterieStat('Charm', -1);
    a.p.flushCoterieSave();
    bob.p.flushCoterieSave();
    const cot = await cloudWhen(['coteries', code], c => {
      const s = c?.stats as Record<string, number> | undefined;
      return s?.Clout === 2 && s?.Charm === -1;
    });
    expect(cot?.stats).toMatchObject({ Clout: 2, Charm: -1 });
    await waitFor(() => a.co.coterieState.value.stats.Charm === -1 && bob.co.coterieState.value.stats.Clout === 2, 'both to converge');
  });

  it('a Haven deposit and withdraw move the item in both stores at once, and a lost answer still lands once', async () => {
    const { a, id, code } = await table();
    const lamp = { ...testGift(id, 'x').item, id: 'lamp', name: 'Lamp' };
    edit(a, { items: [lamp] });
    await a.p.flushSave();
    expect(await a.p.depositToHaven('lamp')).toBe(true);
    expect(((await cloudDoc(['characters', id]))?.items as Item[]).map(i => i.id)).toEqual([]);
    expect(((await cloudDoc(['coteries', code]))?.havenItems as Item[]).map(i => i.id)).toEqual(['lamp']);
    expect(a.ch.character.value.items).toEqual([]);

    a.hooks.afterTxnOnce = async () => { throw Object.assign(new Error('lost'), { code: 'unavailable' }); };
    expect(await a.p.withdrawFromHaven('lamp')).toBe(false);
    expect(((await cloudDoc(['characters', id]))?.items as Item[]).map(i => i.id)).toEqual(['lamp']);
    expect(((await cloudDoc(['coteries', code]))?.havenItems as Item[])).toEqual([]);
    await waitFor(() => a.ch.character.value.items.some(i => i.id === 'lamp'), 'the sheet to take the landed withdraw');
    await a.p.flushSave();
    expect(((await cloudDoc(['characters', id]))?.items as Item[]).filter(i => i.id === 'lamp')).toHaveLength(1);
  });
});

describe('stState on two devices', () => {
  async function twoDashboards() {
    const { code } = await table();
    const s1 = await seat(code);
    const s2 = await device('st', undefined, ST_EMAIL);
    expect(await s1.sts.loadStState(code)).toBe('loaded');
    expect(await s2.sts.loadStState(code)).toBe('loaded');
    s1.sts.seedStDefaults();
    await s1.sts.flushStState();
    await waitFor(() => s2.sts.stState.value.layout.length > 0, 'the seeded layout to reach the second device');
    return { s1, s2, code };
  }
  const tileIds = (s: { layout: Array<{ id: string }> }) => s.layout.map(t => t.id);

  it('different notes and tiles on each device both survive', async () => {
    const { s1, s2, code } = await twoDashboards();
    const n1 = s1.sts.addStNote();
    const n2 = s2.sts.addStNote();
    s1.sts.updateStNote(n1, 'one');
    s2.sts.updateStNote(n2, 'two');
    await s1.sts.flushStState();
    await s2.sts.flushStState();
    const cloud = await cloudDoc(['stState', code], 'st', emulatorDb('st', { email: ST_EMAIL, email_verified: true }));
    expect((cloud?.notes as Array<{ id: string }>).map(n => n.id)).toEqual(expect.arrayContaining([n1, n2]));
    expect(tileIds(cloud as never)).toEqual(expect.arrayContaining([`notes:${n1}`, `notes:${n2}`]));
    for (const d of [s1, s2]) {
      await waitFor(() => [n1, n2].every(n => d.sts.stState.value.notes.some(x => x.id === n)), 'both notes on each device');
      expect(tileIds(d.sts.stState.value)).toEqual(expect.arrayContaining([`notes:${n1}`, `notes:${n2}`]));
    }
  });

  it('the same field takes the last push', async () => {
    const { s1, s2, code } = await twoDashboards();
    s1.sts.setStRollMode('secret');
    s2.sts.setStRollMode('hidden');
    await s1.sts.flushStState();
    await s2.sts.flushStState();
    const cloud = await cloudDoc(['stState', code], 'st', emulatorDb('st', { email: ST_EMAIL, email_verified: true }));
    expect(cloud?.stRollMode).toBe('hidden');
    await waitFor(() => s1.sts.stState.value.stRollMode === 'hidden', 'the first device to converge');
  });

  it('a note open in an editor survives a remote delete', async () => {
    const { s1, s2 } = await twoDashboards();
    const n = s1.sts.addStNote();
    await s1.sts.flushStState();
    await waitFor(() => s2.sts.stState.value.notes.some(x => x.id === n), 'the note to reach the second device');
    s1.sts.setStNoteEditing(n, true);
    s2.sts.removeStNote(n);
    await s2.sts.flushStState();
    await sleep(1000);
    expect(s1.sts.stState.value.notes.some(x => x.id === n)).toBe(true);
    s1.sts.updateStNote(n, 'draft');
    s1.sts.setStNoteEditing(n, false);
    await s1.sts.flushStState();
    await waitFor(() => s2.sts.stState.value.notes.find(x => x.id === n)?.text === 'draft', 'the draft to land');
  });
});

describe('the dashboard belongs to the Storyteller who wrote it', () => {
  const ST2_EMAIL = 'st2@coterie.invalid';
  const stDb = () => emulatorDb('st', { email: ST_EMAIL, email_verified: true });
  const st2Db = () => emulatorDb('st2', { email: ST2_EMAIL, email_verified: true });
  const noteTexts = (d: Device) => d.sts.stState.value.notes.map(n => n.text);

  it("a new Storyteller can't read the last one's dashboard and starts blank; the last one gets theirs back only if it was never replaced", async () => {
    const { code } = await table();
    const a = await seat(code);
    expect(await a.sts.loadStState(code)).toBe('loaded');
    a.sts.seedStDefaults();
    a.sts.updateStNote(a.sts.stState.value.notes[0].id, 'secret');
    await a.sts.flushStState();
    expect((await cloudDoc(['stState', code], 'st', stDb()))?.ownerUid).toBe('st');
    await a.p.clearStoryteller(code);
    expect(await a.sts.loadStState(code)).toBe('denied');

    const b = await seat(code, 'st2', ST2_EMAIL);
    const ref = doc(st2Db(), 'stState', code);
    await expect(getDocFromServer(ref)).rejects.toMatchObject(denied);
    await expect(setDoc(ref, { ...w(), ownerUid: 'st2' }, { merge: true })).rejects.toMatchObject(denied);
    await expect(updateDoc(ref, { ...w(), ownerUid: 'st2', notes: [] })).rejects.toMatchObject(denied);
    for (const other of [emulatorDb('bob'), emulatorDb('alice', { email: 'a@coterie.invalid', email_verified: true }), stDb()]) {
      await expect(getDocFromServer(doc(other, 'stState', code))).rejects.toMatchObject(denied);
      await expect(deleteDoc(doc(other, 'stState', code))).rejects.toMatchObject(denied);
    }

    /* The new Storyteller never opened the dashboard, so the old one's doc is still there */
    await b.p.clearStoryteller(code);
    await a.p.claimStoryteller(code);
    expect(await a.sts.loadStState(code)).toBe('loaded');
    expect(noteTexts(a)).toEqual(['secret']);
    await a.p.clearStoryteller(code);

    await b.p.claimStoryteller(code);
    expect(await b.sts.loadStState(code)).toBe('loaded');
    expect(b.sts.stState.value.notes).toEqual([]);
    expect(b.sts.stState.value.layout).toEqual([]);
    expect(b.sts.stDocExisted.value).toBe(false);
    b.sts.seedStDefaults();
    b.sts.updateStNote(b.sts.stState.value.notes[0].id, 'mine');
    await b.sts.flushStState();
    expect(await cloudDoc(['stState', code], 'st2', st2Db())).toMatchObject({ ownerUid: 'st2', notes: [{ text: 'mine' }] });
    await expect(deleteDoc(ref)).rejects.toMatchObject(denied);

    await b.p.clearStoryteller(code);
    await a.p.claimStoryteller(code);
    await expect(getDocFromServer(doc(stDb(), 'stState', code))).rejects.toMatchObject(denied);
    expect(await a.sts.loadStState(code)).toBe('loaded');
    expect(a.sts.stState.value.notes).toEqual([]);
    expect(a.sts.stDocExisted.value).toBe(false);
  });

  it('a doc without ownerUid belongs to nobody, so the seated Storyteller clears it unread and starts blank', async () => {
    const { code } = await table();
    const a = await seat(code);
    await legacyStState(code, { gridVersion: 2, layout: [], notes: [{ id: 'n', text: 'old' }], updatedAt: serverTimestamp() });
    await expect(getDocFromServer(doc(stDb(), 'stState', code))).rejects.toMatchObject(denied);
    await expect(deleteDoc(doc(emulatorDb('bob'), 'stState', code))).rejects.toMatchObject(denied);
    expect(await a.sts.loadStState(code)).toBe('loaded');
    expect(a.sts.stState.value.notes).toEqual([]);
    expect(a.sts.stDocExisted.value).toBe(false);
    a.sts.seedStDefaults();
    a.sts.setStRollMode('secret');
    await a.sts.flushStState();
    expect(await cloudDoc(['stState', code], 'st', stDb())).toMatchObject({ ownerUid: 'st', stRollMode: 'secret' });
  });

  it('a sign-in to another account stops a queued save and resets the dashboard', async () => {
    const { code } = await table();
    const a = await seat(code);
    expect(await a.sts.loadStState(code)).toBe('loaded');
    a.sts.seedStDefaults();
    const id = a.sts.stState.value.notes[0].id;
    a.sts.updateStNote(id, 'mine');
    await a.sts.flushStState();
    const saved = await cloudDoc(['stState', code], 'st', stDb());
    const other = { uid: 'st2', email: ST2_EMAIL, emailVerified: true, isAnonymous: false };

    a.sts.updateStNote(id, 'unsaved');
    a.hooks.beforeTxn = async () => { a.auth.currentUser = other; a.hooks.beforeTxn = undefined; };
    const txns = a.txns;
    await a.sts.flushStState();
    expect(a.txns).toBe(txns + 1);
    expect(await cloudDoc(['stState', code], 'st', stDb())).toEqual(saved);

    a.sts.updateStNote(id, 'later');
    await a.sts.flushStState();
    expect(a.txns).toBe(txns + 1);
    expect(a.sts.activeStCode.value).toBeNull();
    expect(a.sts.stState.value.notes).toEqual([]);
    expect(await cloudDoc(['stState', code], 'st', stDb())).toEqual(saved);
  });

  it('a listener denied across a quick step-down and re-claim re-reads once and hears the other device again', async () => {
    const { code } = await table();
    const a = await seat(code);
    expect(await a.sts.loadStState(code)).toBe('loaded');
    a.sts.seedStDefaults();
    const id = a.sts.stState.value.notes[0].id;
    a.sts.updateStNote(id, 'one');
    await a.sts.flushStState();
    const path = `stState/${code}`;
    const heard = () => a.snapshots.filter(s => s.path === path).length;

    await a.p.clearStoryteller(code);
    await a.p.claimStoryteller(code);
    const before = heard();
    a.failListener(path);
    await waitFor(() => heard() > before, 'the listener to re-attach');

    const b = await device('st', undefined, ST_EMAIL);
    expect(await b.sts.loadStState(code)).toBe('loaded');
    b.sts.updateStNote(id, 'two');
    await b.sts.flushStState();
    await waitFor(() => noteTexts(a)[0] === 'two', "the other device's edit");

    a.failListener(path);
    const after = heard();
    await a.sts.recoverStListener();
    await sleep(300);
    expect(heard()).toBe(after);
  });
});

describe('the Storyteller keeps out of membership', () => {
  it("the Storyteller's roster writes drop only leaving owners' entries and change only initiative", async () => {
    const { id, bobId, code } = await table();
    await setDoc(doc(emulatorDb('carol'), 'characters', 'carols'), { name: 'Cara', ownerId: 'carol', schemaVersion: 2, createdAt: serverTimestamp() });
    await seat(code);
    const st = coterieRef('st', code, ST_EMAIL);
    const members = (await cloudDoc(['coteries', code]))?.members as Array<Record<string, unknown>>;
    const alien = { ...members[0], characterId: 'carols', name: 'Cara' };
    await expect(updateDoc(st, { ...w(), members: [...members, alien] })).rejects.toMatchObject(denied);
    await expect(updateDoc(st, { ...w(), members: members.map(m => (m.characterId === bobId ? { ...m, name: 'Mud' } : m)) })).rejects.toMatchObject(denied);
    await expect(updateDoc(st, { ...w(), members: [] })).rejects.toMatchObject(denied);
    await expect(updateDoc(st, { ...w(), members: members.filter(m => m.characterId !== bobId) })).rejects.toMatchObject(denied);
    await expect(updateDoc(st, { ...w(), memberUids: [], members: [] })).rejects.toMatchObject(denied);
    await expect(updateDoc(st, { ...w(), memberUids: ['alice', 'bob', 'carol'] })).rejects.toMatchObject(denied);
    await updateDoc(st, { ...w(), members: members.map(m => (m.characterId === id ? { ...m, initiative: 9 } : m)) });
    expect((await cloudDoc(['coteries', code]))?.memberUids).toEqual(['alice', 'bob']);
  });

  it('a removal larger than one write allows still takes every sheet the account owns', async () => {
    const { bobId, code } = await table();
    const bobDb = emulatorDb('bob');
    const base = ((await cloudDoc(['coteries', code]))?.members as Array<Record<string, unknown>>).find(m => m.characterId === bobId)!;
    for (let i = 0; i < 5; i++) {
      await setDoc(doc(bobDb, 'characters', `bob${i}`), { name: `Bo ${i}`, ownerId: 'bob', schemaVersion: 2, createdAt: serverTimestamp(), coterieId: code, public: true });
      const now = (await cloudDoc(['coteries', code]))?.members as Array<Record<string, unknown>>;
      await updateDoc(doc(bobDb, 'coteries', code), { ...w(), members: [...now, { ...base, characterId: `bob${i}`, slug: `bo-${i}` }] });
    }
    const st = await seat(code);
    expect(await st.p.loadCoterie(code)).toBe('loaded');
    st.sts.stLiveCode.value = code;
    expect(await st.st.stRemoveMember(bobId, 'Bo')).toBe(true);
    const cot = await cloudDoc(['coteries', code]);
    expect(cot?.memberUids).toEqual(['alice']);
    expect((cot?.members as Array<{ characterId: string }>).map(m => m.characterId)).toHaveLength(1);
  });
});

describe('valid membership states', () => {
  it('a create names only its maker, with an empty or own roster and no votes', async () => {
    const { a, id } = await ownSheet();
    const db = emulatorDb('alice');
    const entry = { characterId: id, slug: 'ana', name: 'Ana' };
    await expect(setDoc(doc(db, 'coteries', 'C1'), { ...w(), memberUids: ['alice', 'bob'], members: [] })).rejects.toMatchObject(denied);
    await expect(setDoc(doc(db, 'coteries', 'C2'), { ...w(), memberUids: ['alice'], members: [], stKickVotes: ['alice'] })).rejects.toMatchObject(denied);
    await expect(setDoc(doc(db, 'coteries', 'C3'), { ...w(), memberUids: ['alice'], members: [{ ...entry, characterId: 'nobody' }] })).rejects.toMatchObject(denied);
    await expect(setDoc(doc(db, 'coteries', 'C4'), { ...w(), memberUids: ['alice'], members: [entry, entry] })).rejects.toMatchObject(denied);
    await setDoc(doc(db, 'coteries', 'C5'), { ...w(), memberUids: ['alice'], members: [entry] });
    await setDoc(doc(db, 'coteries', 'C6'), { ...w(), memberUids: ['alice'], members: [] });
    expect(await a.p.createCoterie()).toEqual(expect.any(String));
  });

  it('an update never lists a uid or a sheet twice, and the final vote adds no one', async () => {
    const { bobId, code } = await table();
    await seat(code);
    const bob = coterieRef('bob', code);
    const members = (await cloudDoc(['coteries', code]))?.members as Array<Record<string, unknown>>;
    const mine = members.find(m => m.characterId === bobId)!;
    await expect(updateDoc(bob, { ...w(), memberUids: ['alice', 'bob', 'bob'] })).rejects.toMatchObject(denied);
    await expect(updateDoc(bob, { ...w(), members: [...members, mine] })).rejects.toMatchObject(denied);
    await expect(updateDoc(bob, { ...w(), members: [...members, { ...mine, name: 'Bo Again' }] })).rejects.toMatchObject(denied);
    await updateDoc(bob, { ...w(), stKickVotes: ['bob'] });
    await expect(updateDoc(coterieRef('alice', code), { ...w(),
      memberUids: ['alice', 'bob', 'mallory'], storytellerUid: null, stClaimId: null, stKickVotes: [],
    })).rejects.toMatchObject(denied);
    expect(await cloudDoc(['coteries', code])).toMatchObject({ memberUids: ['alice', 'bob'], storytellerUid: 'st' });
  });

  it('a join commits the uid, the roster entry, and the association together, or none of them', async () => {
    const { code } = await table();
    const { a: carol, id: carolId } = await ownSheet('carol', 'Cara');
    carol.p.stopOwnCharacterWatch();
    await deleteDoc(doc(emulatorDb('carol'), 'characters', carolId));
    await expect(carol.p.joinCoterie(code)).rejects.toThrow("hasn't reached the cloud");
    expect((await cloudDoc(['coteries', code]))?.memberUids).toEqual(['alice', 'bob']);

    const { a: dee, id: deeId } = await ownSheet('dee', 'Dee');
    await dee.p.joinCoterie(code);
    const cot = await cloudDoc(['coteries', code]);
    expect(cot?.memberUids).toContain('dee');
    expect((cot?.members as Array<{ characterId: string }>).some(m => m.characterId === deeId)).toBe(true);
    expect(await cloudDoc(['characters', deeId], 'dee')).toMatchObject({ coterieId: code, public: true });
  });
});

describe('a removed sheet whose detach failed', () => {
  async function removedWithFailedDetach() {
    const { bob, bobId, code } = await table();
    const st = await seat(code);
    expect(await st.p.loadCoterie(code)).toBe('loaded');
    st.sts.stLiveCode.value = code;
    let failed = false;
    bob.hooks.beforeTxn = async () => {
      if (failed) return;
      failed = true;
      throw Object.assign(new Error('lost'), { code: 'unavailable' });
    };
    expect(await st.st.stRemoveMember(bobId, 'Bo')).toBe(true);
    await waitFor(() => failed, 'the detach to fail');
    await sleep(300);
    expect(await cloudDoc(['characters', bobId], 'bob')).toMatchObject({ coterieId: code });
    return { bob, bobId, code };
  }

  it('retries on reconnect', async () => {
    const { bob, bobId } = await removedWithFailedDetach();
    bob.p.startAutoSave();
    window.dispatchEvent(new Event('online'));
    await waitFor(() => bob.p.activeCoterie.value === null, 'bob to leave the context');
    expect(await cloudDoc(['characters', bobId], 'bob')).toMatchObject({ coterieId: null, public: false });
  });

  it('a leave still finishes, writing only the sheet', async () => {
    const { bob, bobId, code } = await removedWithFailedDetach();
    await bob.p.leaveCoterie();
    expect(await cloudDoc(['characters', bobId], 'bob')).toMatchObject({ coterieId: null, public: false });
    expect((await cloudDoc(['coteries', code]))?.memberUids).toEqual(['alice']);
  });
});

describe('consent and the dashboard protocol across versions', () => {
  it("an older client's consent and decline are refused, a current consent naming no claim fits a seat from before claim ids, and any revoke lands", async () => {
    const { a, id, code } = await table();
    const sheet = doc(emulatorDb('alice'), 'characters', id);
    /* The previous client's setStConsent and setStDeclined writes */
    const oldConsent = () => setDoc(sheet, { stConsent: { uid: 'st', approvedAt: Date.now() }, stDeclined: deleteField(), updatedAt: serverTimestamp() }, { merge: true });
    const oldDecline = () => setDoc(sheet, { stDeclined: 'st', updatedAt: serverTimestamp() }, { merge: true });
    await loadRules(rulesBefore);
    try {
      await updateDoc(coterieRef('st', code, ST_EMAIL), { storytellerUid: 'st' });
    } finally {
      await loadRules(currentRules);
    }
    await expect(oldConsent()).rejects.toMatchObject(denied);
    await expect(oldDecline()).rejects.toMatchObject(denied);
    await a.p.setStConsent(id, 'st', null);
    expect((await cloudDoc(['characters', id]))?.stConsent).toMatchObject({ uid: 'st' });
    await expect(oldConsent()).rejects.toMatchObject(denied);
    await expect(oldDecline()).rejects.toMatchObject(denied);
    await expect(setDoc(sheet, { stDeclined: 'st', consentAt: Timestamp.now() }, { merge: true })).rejects.toMatchObject(denied);
    await setDoc(sheet, { stConsent: deleteField(), stDeclined: deleteField(), updatedAt: serverTimestamp() }, { merge: true });
    await setDoc(sheet, { hunger: 2 }, { merge: true });
    expect((await cloudDoc(['characters', id]))?.stConsent).toBeUndefined();
  });

  it('under the rules before claim ids, a join and leave work, a claim fails with a clear message, and a step-down and removal degrade', async () => {
    const { bobId, code } = await table();
    const { a: carol } = await ownSheet('carol', 'Cara');
    const st = await device('st', undefined, ST_EMAIL);
    await loadRules(rulesBefore);
    try {
      await carol.p.joinCoterie(code);
      expect((await cloudDoc(['coteries', code]))?.memberUids).toEqual(['alice', 'bob', 'carol']);
      await carol.p.leaveCoterie();
      expect((await cloudDoc(['coteries', code]))?.memberUids).toEqual(['alice', 'bob']);
      await expect(st.p.claimStoryteller(code)).rejects.toThrow(st.p.SEAT_RULES_PENDING);
      expect((await cloudDoc(['coteries', code]))?.storytellerUid ?? null).toBeNull();
      await updateDoc(coterieRef('st', code, ST_EMAIL), { storytellerUid: 'st' });
      expect(await st.p.loadCoterie(code)).toBe('loaded');
      st.sts.stLiveCode.value = code;
      expect(await st.st.stRemoveMember(bobId, 'Bo')).toBe(false);
      await waitFor(() => st.toastText().some(t => t.includes('Reload to get the latest Vamp')), 'the denial toast');
      await st.p.clearStoryteller(code);
      expect((await cloudDoc(['coteries', code]))?.storytellerUid).toBeNull();
    } finally {
      await loadRules(currentRules);
    }
  });

  it("an older dashboard's merge save is refused once a current one wrote, and a refused current one says to reload", async () => {
    const { code } = await table();
    const s1 = await seat(code);
    const stDb = emulatorDb('st', { email: ST_EMAIL, email_verified: true });
    expect(await s1.sts.loadStState(code)).toBe('loaded');
    s1.sts.seedStDefaults();
    await s1.sts.flushStState();
    expect((await cloudDoc(['stState', code], 'st', stDb))?.wAt).toBeTruthy();
    /* The previous client's writeStState write */
    await expect(setDoc(doc(stDb, 'stState', code), {
      layout: [], notes: [], initiative: { opponents: [], turns: [], turn: 0, round: 1 }, clocks: [], theme: null,
      stRollMode: 'public', gridVersion: 2, updatedAt: serverTimestamp(),
    }, { merge: true })).rejects.toMatchObject(denied);
    await expect(setDoc(doc(stDb, 'stState', code), { notes: [], wAt: Timestamp.now() }, { merge: true })).rejects.toMatchObject(denied);
    const own = "request.resource.data.get('ownerUid', null) == request.auth.uid;";
    const newer = currentRules.replace(own, `${own.slice(0, -1)} && request.resource.data.get('v', 0) == 3;`);
    expect(newer).not.toBe(currentRules);
    await loadRules(newer);
    try {
      s1.sts.setStRollMode('secret');
      await s1.sts.flushStState();
      await waitFor(() => s1.toastText().some(t => t.includes('Reload to get the latest Vamp')), 'the reload toast');
    } finally {
      await loadRules(currentRules);
    }
  });

  it('a dashboard read answered from the cache keeps writes closed', async () => {
    const { code } = await table();
    const s1 = await seat(code);
    expect(await s1.sts.loadStState(code)).toBe('loaded');
    await goOffline(s1);
    expect(await s1.sts.loadStState(code)).toBe('failed');
    expect(s1.sts.stReady.value).toBe(false);
    await goOnline(s1);
  });
});

describe('merges that kept a stale value', () => {
  it('a Coterie stat set back during its save keeps the newer value', async () => {
    const { a, code } = await table();
    a.co.adjustCoterieStat('Clout', 1);
    a.p.flushCoterieSave();
    a.co.adjustCoterieStat('Clout', -1);
    a.p.flushCoterieSave();
    await sleep(1500);
    expect(((await cloudDoc(['coteries', code]))?.stats as Record<string, number>).Clout).toBe(0);
    expect(a.co.coterieState.value.stats.Clout).toBe(0);
  });

  it("the turn pointer one dashboard moved survives the other's opponent rename", async () => {
    const { code } = await table();
    const s1 = await seat(code);
    const s2 = await device('st', undefined, ST_EMAIL);
    expect(await s1.sts.loadStState(code)).toBe('loaded');
    expect(await s2.sts.loadStState(code)).toBe('loaded');
    s1.sts.setStInitiative({ opponents: [{ id: 'o1', name: 'Ghoul', color: 0 }], turns: [{ id: 't1', opponentId: 'o1', slot: 1 }], turn: 0, round: 1 });
    await s1.sts.flushStState();
    await waitFor(() => s2.sts.stState.value.initiative.opponents.length === 1, 'the opponent to reach the second dashboard');
    s1.sts.setStInitiative({ ...s1.sts.stState.value.initiative, turn: 1, round: 2 });
    const ini = s2.sts.stState.value.initiative;
    s2.sts.setStInitiative({ ...ini, opponents: [{ ...ini.opponents[0], name: 'Renfield' }] });
    await s1.sts.flushStState();
    await s2.sts.flushStState();
    const cloud = await cloudDoc(['stState', code], 'st', emulatorDb('st', { email: ST_EMAIL, email_verified: true }));
    expect(cloud?.initiative).toMatchObject({ turn: 1, round: 2, opponents: [{ name: 'Renfield' }] });
  });

  it('a stale dashboard on a legacy doc merges its note with the migrated one', async () => {
    const { code } = await table();
    const s1 = await seat(code);
    const s2 = await device('st', undefined, ST_EMAIL);
    const stDb = emulatorDb('st', { email: ST_EMAIL, email_verified: true });
    await legacyStState(code, { gridVersion: 1, notes: 'old notes', layout: [], ownerUid: 'st' });
    expect(await s1.sts.loadStState(code)).toBe('loaded');
    expect(await s2.sts.loadStState(code)).toBe('loaded');
    const n2 = s2.sts.addStNote();
    const n1 = s1.sts.addStNote();
    await s1.sts.flushStState();
    await s2.sts.flushStState();
    const cloud = await cloudDoc(['stState', code], 'st', stDb);
    expect((cloud?.notes as Array<{ id: string }>).map(n => n.id)).toEqual(expect.arrayContaining(['legacy', n1, n2]));
  });

  it('a late Haven ack never brings back an item a newer sheet snapshot removed', async () => {
    const { a, id } = await table();
    const lamp = { ...testGift(id, 'x').item, id: 'lamp', name: 'Lamp' };
    edit(a, { items: [lamp] });
    await a.p.flushSave();
    expect(await a.p.depositToHaven('lamp')).toBe(true);
    a.hooks.afterTxnOnce = async () => {
      await updateDoc(doc(emulatorDb('alice'), 'characters', id), { items: [], updatedAt: serverTimestamp() });
      await sleep(500);
    };
    expect(await a.p.withdrawFromHaven('lamp')).toBe(true);
    await sleep(300);
    expect(a.ch.character.value.items).toEqual([]);
    await a.p.flushSave();
    expect((await cloudDoc(['characters', id]))?.items).toEqual([]);
  });
});

describe('the write stamp', () => {
  it("an older client's Coterie writes are refused once a current client wrote: stats, Haven, join", async () => {
    const { id, code } = await table();
    const cot = await cloudDoc(['coteries', code]);
    expect(cot?.wAt).toBeTruthy();
    const alice = coterieRef('alice', code);
    /* The previous client's saveCoterie, depositToHaven, and first joinCoterie writes */
    await expect(setDoc(alice, { stats: { Clout: 2, Cohesion: 0, Charm: 0, Claim: 0, Currency: 0 }, updatedAt: serverTimestamp() }, { merge: true }))
      .rejects.toMatchObject(denied);
    await expect(updateDoc(alice, { havenItems: [{ ...testGift(id, 'x').item, id: 'lamp' }], updatedAt: serverTimestamp() }))
      .rejects.toMatchObject(denied);
    await ownSheet('carol', 'Cara');
    await expect(updateDoc(coterieRef('carol', code), { memberUids: ['alice', 'bob', 'carol'], updatedAt: serverTimestamp() }))
      .rejects.toMatchObject(denied);
    await expect(updateDoc(alice, { typeName: 'Forged', wAt: cot?.wAt })).rejects.toMatchObject(denied);
    await expect(updateDoc(alice, { typeName: 'Forged', wAt: Timestamp.now() })).rejects.toMatchObject(denied);
    await updateDoc(alice, { ...w(), typeName: 'Current' });
    expect(await cloudDoc(['coteries', code])).toMatchObject({ typeName: 'Current', memberUids: ['alice', 'bob'], havenItems: [] });
  });

  it('a join needs the roster entry and the association in the same commit', async () => {
    const { code } = await table();
    const { id: carolId } = await ownSheet('carol', 'Cara');
    const carol = coterieRef('carol', code);
    const entry = { characterId: carolId, slug: 'cara', name: 'Cara' };
    const members = (await cloudDoc(['coteries', code]))?.members as Array<Record<string, unknown>>;
    await expect(updateDoc(carol, { ...w(), memberUids: ['alice', 'bob', 'carol'] })).rejects.toMatchObject(denied);
    await expect(updateDoc(carol, { ...w(), memberUids: ['alice', 'bob', 'carol'], members: [...members, entry] })).rejects.toMatchObject(denied);
  });

  it('an undo made during a stats save survives a snapshot from before the commit', async () => {
    const { a, code } = await table();
    const path = `coteries/${code}`;
    let fed = false;
    a.hooks.beforeTxn = async () => {
      if (fed) return;
      fed = true;
      const seen = a.snapshots.filter(x => x.path === path).length;
      await updateDoc(coterieRef('bob', code), { ...w(), 'stats.Cohesion': 2 });
      await waitFor(() => a.snapshots.filter(x => x.path === path).length > seen, "bob's snapshot to reach alice mid-save");
    };
    a.hooks.afterTxnOnce = async () => { a.co.adjustCoterieStat('Clout', -1); };
    a.co.adjustCoterieStat('Clout', 1);
    a.p.flushCoterieSave();
    await cloudWhen(['coteries', code], c => (c?.stats as Record<string, number>)?.Clout === 1);
    await sleep(300);
    a.p.flushCoterieSave();
    const cot = await cloudWhen(['coteries', code], c => (c?.stats as Record<string, number>)?.Clout === 0);
    expect(cot?.stats).toMatchObject({ Clout: 0, Cohesion: 2 });
    await sleep(1000);
    expect(a.co.coterieState.value.stats).toMatchObject({ Clout: 0, Cohesion: 2 });
  });

  it('overlapping Haven transfers never bring back an item another device removed', async () => {
    const { a, id } = await table();
    const lamp = { ...testGift(id, 'x').item, id: 'lamp', name: 'Lamp' };
    const knife = { ...testGift(id, 'x').item, id: 'knife', name: 'Knife' };
    edit(a, { items: [lamp, knife] });
    await a.p.flushSave();
    expect(await a.p.depositToHaven('lamp')).toBe(true);
    /* The withdrawal's answer waits while the other device drops the lamp and this tab's later deposit lands first */
    a.hooks.afterTxnOnce = async () => {
      await updateDoc(doc(emulatorDb('alice'), 'characters', id), { items: [knife], updatedAt: serverTimestamp() });
      expect(await a.p.depositToHaven('knife')).toBe(true);
    };
    expect(await a.p.withdrawFromHaven('lamp')).toBe(true);
    await sleep(500);
    expect(a.ch.character.value.items).toEqual([]);
    expect((a.idb.get(id) as { items: Item[] }).items).toEqual([]);
    await a.p.flushSave();
    expect((await cloudDoc(['characters', id]))?.items).toEqual([]);
  });

  it('two dashboards on a legacy initiative doc keep one copy of each turn', async () => {
    const { code } = await table();
    const s1 = await seat(code);
    const s2 = await device('st', undefined, ST_EMAIL);
    const stDb = emulatorDb('st', { email: ST_EMAIL, email_verified: true });
    await legacyStState(code, { gridVersion: 2, layout: [], initiative: { npcs: [{ id: 'n1', name: 'Ghoul', tpr: 2, slot: 0 }], turn: 0, round: 1 }, ownerUid: 'st' });
    expect(await s1.sts.loadStState(code)).toBe('loaded');
    expect(await s2.sts.loadStState(code)).toBe('loaded');
    expect(s1.sts.stState.value.initiative.turns.map(t => t.id)).toEqual(s2.sts.stState.value.initiative.turns.map(t => t.id));
    s1.sts.setStInitiative({ ...s1.sts.stState.value.initiative, round: 2 });
    const ini = s2.sts.stState.value.initiative;
    s2.sts.setStInitiative({ ...ini, opponents: [{ ...ini.opponents[0], name: 'Renfield' }] });
    await s1.sts.flushStState();
    await s2.sts.flushStState();
    const cloud = await cloudDoc(['stState', code], 'st', stDb);
    expect(cloud?.initiative).toMatchObject({ round: 2, opponents: [{ id: 'n1', name: 'Renfield' }] });
    expect((cloud?.initiative as { turns: unknown[] }).turns).toHaveLength(2);
    await waitFor(() => s1.sts.stState.value.initiative.opponents[0]?.name === 'Renfield', 'the rename to reach the first dashboard');
    expect(s1.sts.stState.value.initiative.turns).toHaveLength(2);
  });

  it('a removal cut short is finished by the removed sheet and by the next dashboard load', async () => {
    const { bob, bobId, code } = await table();
    const bobDb = emulatorDb('bob');
    const bobCot = doc(bobDb, 'coteries', code);
    const roster = async () => (await cloudDoc(['coteries', code]))?.members as Array<Record<string, unknown>>;
    const mine = (await roster()).find(m => m.characterId === bobId)!;
    for (let i = 0; i < 5; i++) {
      await setDoc(doc(bobDb, 'characters', `bob${i}`), { name: `Bo ${i}`, ownerId: 'bob', schemaVersion: 2, createdAt: serverTimestamp(), coterieId: code, public: true });
      await updateDoc(bobCot, { ...w(), members: [...await roster(), { ...mine, characterId: `bob${i}`, slug: `bo-${i}` }] });
    }
    /* The active sheet's entry goes last, so the first write of the removal leaves it */
    await updateDoc(bobCot, { ...w(), members: (await roster()).filter(m => m.characterId !== bobId) });
    await updateDoc(bobCot, { ...w(), members: [...await roster(), mine] });
    const st = await seat(code);
    expect(await st.p.loadCoterie(code)).toBe('loaded');
    st.sts.stLiveCode.value = code;
    let txns = 0;
    st.hooks.beforeTxn = async () => {
      if (++txns === 2) throw Object.assign(new Error('lost'), { code: 'unavailable' });
    };
    await st.st.stRemoveMember(bobId, 'Bo');
    st.hooks.beforeTxn = undefined;
    expect((await cloudDoc(['coteries', code]))?.memberUids).toEqual(['alice']);

    await waitFor(() => bob.p.activeCoterie.value === null, 'the removed sheet to detach');
    expect(await cloudDoc(['characters', bobId], 'bob')).toMatchObject({ coterieId: null, public: false });
    const left = await roster();
    expect(left.map(m => m.characterId)).toHaveLength(2);
    expect(left.map(m => m.characterId)).toContain('bob4');
    const alices = left.find(m => m.characterId !== 'bob4')!;
    await expect(updateDoc(bobCot, { ...w(), members: [left.find(m => m.characterId === 'bob4')] })).rejects.toMatchObject(denied);
    await expect(updateDoc(bobCot, { ...w(), memberUids: ['alice', 'bob'], members: [alices] })).rejects.toMatchObject(denied);

    await st.st.stFinishRemovals();
    expect((await roster()).map(m => m.characterId)).toEqual([alices.characterId]);
  });

  /* A removal that dropped bob's uid but not his entry, with his own detach failing until unblocked */
  async function cutShort() {
    const { bob, bobId, code } = await table();
    await seat(code);
    let blocked = true;
    bob.hooks.beforeTxn = async () => {
      if (blocked) throw Object.assign(new Error('lost'), { code: 'unavailable' });
    };
    await updateDoc(coterieRef('st', code, ST_EMAIL), { ...w(), memberUids: ['alice'] });
    await sleep(500);
    const ids = async () => ((await cloudDoc(['coteries', code]))?.members as Array<{ characterId: string }>).map(m => m.characterId);
    expect(await ids()).toContain(bobId);
    return { bob, bobId, ids, unblock: () => { blocked = false; } };
  }

  it('a leave by a sheet a cut-short removal left drops its entry', async () => {
    const { bob, bobId, ids, unblock } = await cutShort();
    unblock();
    await bob.p.leaveCoterie();
    expect(await ids()).not.toContain(bobId);
    expect(await cloudDoc(['characters', bobId], 'bob')).toMatchObject({ coterieId: null, public: false });
  });

  it('a delete of a sheet a cut-short removal left drops its entry', async () => {
    const { bob, bobId, ids, unblock } = await cutShort();
    unblock();
    await bob.p.deleteCharacter(bobId);
    expect(await ids()).not.toContain(bobId);
    expect(await cloudDoc(['characters', bobId], 'bob')).toBeNull();
  });

  it('a Coterie is created with its first roster entry and the association together, or not at all', async () => {
    /* Every lobby code comes out AAAAA */
    const random = vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(arr => {
      if (arr instanceof Uint8Array) arr.fill(0);
      return arr;
    });
    try {
      const { a, id } = await ownSheet();
      a.p.stopOwnCharacterWatch();
      await deleteDoc(doc(emulatorDb('alice'), 'characters', id));
      await expect(a.p.createCoterie()).rejects.toThrow("hasn't reached the cloud");
      expect(await cloudDoc(['coteries', 'AAAAA'])).toBeNull();
      expect(a.p.activeCoterie.value).toBeNull();

      const { a: dee, id: deeId } = await ownSheet('dee', 'Dee');
      expect(await dee.p.createCoterie()).toBe('AAAAA');
      const cot = await cloudDoc(['coteries', 'AAAAA'], 'dee');
      expect(cot).toMatchObject({ memberUids: ['dee'] });
      expect((cot?.members as Array<{ characterId: string }>).map(m => m.characterId)).toEqual([deeId]);
      expect(await cloudDoc(['characters', deeId], 'dee')).toMatchObject({ coterieId: 'AAAAA', public: true });
    } finally {
      random.mockRestore();
    }
  });

  it('the roster takes a 16th sheet, refuses a 17th with a readable message, and still edits a larger roster', async () => {
    const { a, id, code } = await table();
    const pad = (i: number) => ({ characterId: `pad${i}`, slug: `pad-${i}`, name: `Pad ${i}` });
    const withPads = async (n: number) => {
      const members = ((await cloudDoc(['coteries', code]))?.members as Array<Record<string, unknown>>).filter(m => !String(m.characterId).startsWith('pad'));
      await loadRules(rulesBefore);
      try {
        await updateDoc(coterieRef('alice', code), { members: [...members, ...Array.from({ length: n }, (_, i) => pad(i))] });
      } finally {
        await loadRules(currentRules);
      }
    };
    await withPads(13);
    const { a: carol } = await ownSheet('carol', 'Cara');
    await carol.p.joinCoterie(code);
    expect(((await cloudDoc(['coteries', code]))?.members as unknown[]).length).toBe(16);
    const { a: dee } = await ownSheet('dee', 'Dee');
    await expect(dee.p.joinCoterie(code)).rejects.toThrow(dee.co.ROSTER_FULL_MSG);
    expect((await cloudDoc(['coteries', code]))?.memberUids).toEqual(['alice', 'bob', 'carol']);
    await setDoc(doc(emulatorDb('alice'), 'characters', 'alice2'), { name: 'Ann', ownerId: 'alice', schemaVersion: 2, createdAt: serverTimestamp() });
    const full = (await cloudDoc(['coteries', code]))?.members as Array<Record<string, unknown>>;
    await expect(updateDoc(coterieRef('alice', code), { ...w(), members: [...full, { ...pad(0), characterId: 'alice2' }] })).rejects.toMatchObject(denied);

    await withPads(15);
    const big = (await cloudDoc(['coteries', code]))?.members as Array<Record<string, unknown>>;
    expect(big.length).toBeGreaterThan(16);
    await updateDoc(coterieRef('alice', code), { ...w(), members: big.map(m => (m.characterId === id ? { ...m, name: 'Ana Prime' } : m)) });
    await carol.p.leaveCoterie();
    expect((await cloudDoc(['coteries', code]))?.memberUids).toEqual(['alice', 'bob']);
    expect(a.p.activeCoterie.value).toBe(code);
  });

  it('a late Haven ack never brings an item back after a newer ack returned the baseline to the same list', async () => {
    const { a, id } = await table();
    const lamp = { ...testGift(id, 'x').item, id: 'lamp', name: 'Lamp' };
    const knife = { ...testGift(id, 'x').item, id: 'knife', name: 'Knife' };
    edit(a, { items: [lamp] });
    await a.p.flushSave();
    expect(await a.p.depositToHaven('lamp')).toBe(true);
    await sleep(500);
    /* No listener, so no held snapshot covers the late ack: only a server read can */
    a.p.stopOwnCharacterWatch();
    edit(a, { items: [knife] });
    a.hooks.afterTxnOnce = async () => {
      await updateDoc(doc(emulatorDb('alice'), 'characters', id), { items: [knife], updatedAt: serverTimestamp() });
      expect(await a.p.depositToHaven('knife')).toBe(true);
    };
    expect(await a.p.withdrawFromHaven('lamp')).toBe(true);
    await waitFor(() => a.ch.character.value.items.length === 0, 'the sheet to read back empty', 3_000);
    await sleep(300);
    expect(a.ch.character.value.items).toEqual([]);
    expect((a.idb.get(id) as { items: Item[] }).items).toEqual([]);
  });

  it('a removed account rejoins with the roster entry a cut-short removal left', async () => {
    const { bob, bobId, ids, unblock } = await cutShort();
    const code = bob.p.activeCoterie.value!;
    unblock();
    await bob.p.joinCoterie(code);
    expect((await cloudDoc(['coteries', code]))?.memberUids).toEqual(['alice', 'bob']);
    expect((await ids()).filter(c => c === bobId)).toHaveLength(1);
    expect(await cloudDoc(['characters', bobId], 'bob')).toMatchObject({ coterieId: code, public: true });
    const carol = coterieRef('carol', code);
    const { id: carolId } = await ownSheet('carol', 'Cara');
    const members = (await cloudDoc(['coteries', code]))?.members;
    await expect(updateDoc(carol, { ...w(), memberUids: ['alice', 'bob', 'carol'], joinSheet: bobId })).rejects.toMatchObject(denied);
    await expect(updateDoc(carol, { ...w(), memberUids: ['alice', 'bob', 'carol'], joinSheet: carolId, members })).rejects.toMatchObject(denied);
  });
});
