import { vi } from 'vitest';
import type { Firestore } from 'firebase/firestore';
import { emulatorDb } from './emulator';

type Persistence = typeof import('../state/persistence');
type CharacterModule = typeof import('../state/character');
type Toasts = typeof import('../state/toasts');
type CoterieModule = typeof import('../state/coterie');
type StHaven = typeof import('../state/stHaven');
type StStateModule = typeof import('../state/stState');

export interface Device {
  uid: string;
  db: Firestore;
  idb: Map<string, unknown>;
  prefs: Map<string, unknown>;
  p: Persistence;
  ch: CharacterModule;
  co: CoterieModule;
  st: StHaven;
  sts: StStateModule;
  toasts: Toasts;
  /* The mocked auth; replacing currentUser acts as a sign-in from another tab, though db keeps its token */
  auth: { currentUser: { uid: string; email: string | null; emailVerified: boolean; isAnonymous: boolean } | null };
  /* Stops every live listener on path and delivers err to it, as the server does when rules start denying */
  failListener(path: string, err?: unknown): void;
  /* beforeTxn runs ahead of every transaction; insideTxnOnce and afterTxnOnce run inside the next attempt and after
     the next commit; onUpdateSent runs once as an updateDoc is issued, and afterUpdate delays its resolution;
     beforeSetDoc delays issuing every setDoc; beforeServerRead runs ahead of every getDocFromServer */
  hooks: {
    beforeTxn?: () => Promise<void>;
    insideTxnOnce?: () => Promise<void>;
    afterTxnOnce?: () => Promise<void>;
    onUpdateSent?: () => void;
    afterUpdate?: () => Promise<void>;
    beforeSetDoc?: () => Promise<void>;
    beforeServerRead?: (path: string) => Promise<void>;
  };
  /* False stops this tab hearing other tabs' row writes, like a missed BroadcastChannel message */
  hearsTabs: boolean;
  /* Transactions in this SDK bypass disableNetwork, so an offline device refuses them here */
  offline: boolean;
  txns: number;
  /* Metadata of every snapshot a persistence listener received, by doc path */
  snapshots: Array<{ path: string; hasPendingWrites: boolean; fromCache: boolean }>;
  toastText(): string[];
}

type TabListener = (store: string, key: string) => void;
/* Tabs sharing one IDB map hear each other's writes, as BroadcastChannel delivers them */
const tabBuses = new WeakMap<Map<string, unknown>, Set<TabListener>>();
const sharedPrefs = new WeakMap<Map<string, unknown>, Map<string, unknown>>();

/* A separate module graph per device: separate signals and Firestore client against the emulator. Devices passed the
   same idb Map are tabs of one browser. */
export async function makeDevice(uid: string, idb = new Map<string, unknown>(), email: string | null = null): Promise<Device> {
  vi.resetModules();
  const db = emulatorDb(uid, email ? { email, email_verified: true } : {});
  const hooks: Device['hooks'] = {};
  const snapshots: Device['snapshots'] = [];
  const auth: Device['auth'] = { currentUser: { uid, email, emailVerified: !!email, isAnonymous: !email } };
  const listeners = new Set<{ path: string; stop: () => void; fail: (err: unknown) => void }>();
  vi.doMock('../firebase', () => ({
    db,
    auth,
    linkedEmail: { value: null },
  }));
  const prefs = sharedPrefs.get(idb) ?? new Map<string, unknown>();
  sharedPrefs.set(idb, prefs);
  const storeOf = (store: string) => (store === 'characters' ? idb : prefs);
  const bus = tabBuses.get(idb) ?? new Set<TabListener>();
  tabBuses.set(idb, bus);
  const mine = new Set<TabListener>();
  const announce = (store: string, key: string) => {
    for (const l of bus) if (!mine.has(l)) queueMicrotask(() => l(store, key));
  };
  const flags = { hearsTabs: true, offline: false, txns: 0 };
  vi.doMock('../state/idb', () => ({
    idbGet: async (store: string, key: string) => structuredClone(storeOf(store).get(key)),
    idbPut: async (store: string, value: { id: string }, key?: string) => {
      const k = store === 'characters' ? value.id : key!;
      storeOf(store).set(k, structuredClone(value));
      announce(store, k);
    },
    idbDelete: async (store: string, key: string) => { storeOf(store).delete(key); announce(store, key); },
    idbGetAll: async (store: string) => [...storeOf(store).values()].map(v => structuredClone(v)),
    idbCount: async (store: string) => storeOf(store).size,
    idbUpdate: async (store: string, key: string, fn: (cur: unknown) => unknown) => {
      const cur = structuredClone(storeOf(store).get(key));
      const next = fn(cur);
      if (next === undefined) return cur;
      storeOf(store).set(key, structuredClone(next));
      announce(store, key);
      return structuredClone(next);
    },
    onIdbChange: (listener: TabListener) => {
      const l: TabListener = (store, key) => { if (flags.hearsTabs) listener(store, key); };
      mine.add(l);
      bus.add(l);
      return () => { mine.delete(l); bus.delete(l); };
    },
  }));
  vi.doMock('firebase/firestore', async (importOriginal) => {
    const real = await importOriginal<typeof import('firebase/firestore')>();
    return {
      ...real,
      onSnapshot: (ref: { path: string }, ...rest: unknown[]) => {
        const i = rest.findIndex(a => typeof a === 'function');
        const next = rest[i] as (snap: { metadata: { hasPendingWrites: boolean; fromCache: boolean } }) => void;
        const onError = typeof rest[i + 1] === 'function' ? rest[i + 1] as (err: unknown) => void : undefined;
        rest[i] = (snap: { metadata: { hasPendingWrites: boolean; fromCache: boolean } }) => {
          snapshots.push({ path: ref.path, hasPendingWrites: snap.metadata.hasPendingWrites, fromCache: snap.metadata.fromCache });
          next(snap);
        };
        const unsub = (real.onSnapshot as (...a: unknown[]) => () => void)(ref, ...rest);
        const entry = { path: ref.path, stop: unsub, fail: (err: unknown) => onError?.(err) };
        listeners.add(entry);
        return () => { listeners.delete(entry); unsub(); };
      },
      setDoc: async (...args: Parameters<typeof real.setDoc>) => {
        await hooks.beforeSetDoc?.();
        return (real.setDoc as (...a: unknown[]) => Promise<void>)(...args);
      },
      updateDoc: async (...args: Parameters<typeof real.updateDoc>) => {
        const sent = real.updateDoc(...args);
        const onSent = hooks.onUpdateSent;
        hooks.onUpdateSent = undefined;
        onSent?.();
        await sent;
        await hooks.afterUpdate?.();
      },
      getDocFromServer: async (...args: Parameters<typeof real.getDocFromServer>) => {
        await hooks.beforeServerRead?.((args[0] as { path: string }).path);
        return real.getDocFromServer(...args);
      },
      runTransaction: async (...args: Parameters<typeof real.runTransaction>) => {
        flags.txns++;
        await hooks.beforeTxn?.();
        if (flags.offline) throw Object.assign(new Error('offline'), { code: 'unavailable' });
        const [txDb, fn, opts] = args;
        const result = await real.runTransaction(txDb, async t => {
          const out = await fn(t);
          const inside = hooks.insideTxnOnce;
          hooks.insideTxnOnce = undefined;
          await inside?.();
          return out;
        }, opts);
        const after = hooks.afterTxnOnce;
        hooks.afterTxnOnce = undefined;
        await after?.();
        return result;
      },
    };
  });
  const p = await import('../state/persistence');
  const ch = await import('../state/character');
  const toasts = await import('../state/toasts');
  const co = await import('../state/coterie');
  const st = await import('../state/stHaven');
  const sts = await import('../state/stState');
  return {
    uid, db, idb, prefs, p, ch, co, st, sts, toasts, hooks, snapshots, auth,
    failListener(path: string, err: unknown = Object.assign(new Error('denied'), { code: 'permission-denied' })) {
      for (const l of [...listeners]) {
        if (l.path !== path) continue;
        listeners.delete(l);
        l.stop();
        l.fail(err);
      }
    },
    get hearsTabs() { return flags.hearsTabs; },
    set hearsTabs(v: boolean) { flags.hearsTabs = v; },
    get offline() { return flags.offline; },
    set offline(v: boolean) { flags.offline = v; },
    get txns() { return flags.txns; },
    toastText: () => toasts.toasts.value.map(t => String(t.message)),
  };
}

export async function waitFor(check: () => boolean, label: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`);
    await new Promise(r => setTimeout(r, 50));
  }
}

export function release(...devices: Device[]): void {
  for (const d of devices) {
    d.p.stopAutoSave();
    d.p.stopOwnCharacterWatch();
    d.p.stopCoterieListener();
    d.sts.resetStState();
  }
}
