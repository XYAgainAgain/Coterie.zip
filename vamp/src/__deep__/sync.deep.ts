import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { doc, deleteDoc, getDocFromServer, setDoc, updateDoc, disableNetwork, enableNetwork, serverTimestamp } from 'firebase/firestore';
import { clearFirestore, closeAll, emulatorDb, loadRules } from './emulator';
import { makeDevice, waitFor, release, type Device } from './device';
import currentRules from '../../../firestore.rules?raw';
import rulesBefore from './fixtures/firestore.before.rules?raw';
import type { Gift, Item } from '../data/types';
import type { StRosterEntry } from '../state/stRosterLogic';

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
    await a.p.setStConsent(id, 'st-user');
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
      await setDoc(doc(other, 'characters', id), { stConsent: { uid: 'st-user', approvedAt: queuedAt + 1 }, updatedAt: serverTimestamp() }, { merge: true });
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
    await setDoc(doc(other, 'coteries', 'FRESH'), { memberUids: ['alice'], members: [] });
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
    await updateDoc(doc(emulatorDb('alice'), 'coteries', code), { giftQueue: [gift] });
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
    await updateDoc(doc(emulatorDb('alice'), 'coteries', code), { giftQueue: [gift] });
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
    await updateDoc(doc(emulatorDb('alice'), 'coteries', code), { giftQueue: [departed], havenItems: [{ ...departed.item, id: 'lamp', name: 'Lamp', containerId: 'haven' }] });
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

describe('two tabs on one IndexedDB (round 5, finding 1)', () => {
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

describe('id-keyed arrays across devices (round 5, finding 2)', () => {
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
    await updateDoc(doc(emulatorDb('alice'), 'coteries', code), { giftQueue: [gift] });
    await waitFor(() => a.ch.character.value.items.some(i => i.id === gift.id), 'a to claim the gift');
    await a.p.flushSave();
    await waitFor(() => b.ch.character.value.items.some(i => i.id === gift.id), 'b to merge the gift');
    await b.p.flushSave();
    const items = (await cloudDoc(['characters', id]))?.items as Item[];
    expect(items.map(i => [i.id, i.qty])).toEqual([['own-knife', 3], ['g-claimed', 1]]);
  });
});

describe('delete races (round 5, findings 3 and 5)', () => {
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

describe('legacy Notebook on the cloud parent (round 5, finding 4)', () => {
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
    expect(await cloudDoc(['characters', id])).not.toHaveProperty('notes');
    const backups = [...c.prefs.entries()].filter(([k]) => k.startsWith(`recovered:${id}:`));
    expect(backups).toHaveLength(1);
    expect(backups[0][1]).toMatchObject({ notes: mine });
  });
});

describe('pushes against the server copy (round 6)', () => {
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
    await updateDoc(doc(emulatorDb('alice'), 'coteries', code), { giftQueue: [gift] });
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

describe('two tabs on one association (round 6)', () => {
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

describe('Storyteller roster (round 6)', () => {
  it('a member leaving never stalls the Storyteller', async () => {
    const { a, id } = await ownSheet();
    const code = await a.p.createCoterie();
    const { a: bob, id: bobId } = await ownSheet('bob', 'Bo');
    await bob.p.joinCoterie(code);
    const st = await device('st', undefined, 'st@coterie.invalid');
    await st.p.claimStoryteller(code);
    await a.p.setStConsent(id, 'st');
    await bob.p.setStConsent(bobId, 'st');
    expect(await st.p.loadCoterie(code)).toBe('loaded');
    let roster: StRosterEntry[] = [];
    const stop = st.p.subscribeStRoster(st.co.coterieState.value.members, 'st', r => { roster = r; });
    try {
      await waitFor(() => roster.length === 2 && roster.every(e => e.consented), 'both cards');
      await bob.p.leaveCoterie();
      await waitFor(() => roster.find(e => e.characterId === bobId)?.consented === false, 'the departed card to lock');
      await waitFor(() => st.co.coterieState.value.members.length === 1, 'the Storyteller to see the leave');
      edit(a, { hunger: 3 });
      await a.p.flushSave();
      await waitFor(() => roster.find(e => e.characterId === id)?.vitals?.hunger === 3, "the remaining member's card to update");
      await updateDoc(doc(emulatorDb('alice'), 'coteries', code), { typeName: 'After' });
      await waitFor(() => st.co.coterieState.value.typeName === 'After', 'the Coterie listener to keep running');
    } finally {
      stop();
    }
  });
});
