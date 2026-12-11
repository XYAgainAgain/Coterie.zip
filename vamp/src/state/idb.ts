const DB_NAME = 'vamp-db';
const DB_VERSION = 2;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;

  const promise: Promise<IDBDatabase> = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    const forget = () => { if (dbPromise === promise) dbPromise = null; };

    req.onupgradeneeded = () => {
      try {
        const db = req.result;
        if (!db.objectStoreNames.contains('characters')) {
          db.createObjectStore('characters', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('prefs')) {
          db.createObjectStore('prefs');
        }
        if (!db.objectStoreNames.contains('gamedata')) {
          db.createObjectStore('gamedata');
        }
      } catch (e) {
        dbPromise = null;
        reject(e);
      }
    };

    req.onsuccess = () => {
      const db = req.result;
      /* Yield to a newer tab's upgrade, and drop a dead connection so the next call reopens */
      db.onversionchange = () => { db.close(); forget(); };
      db.onclose = forget;
      resolve(db);
    };
    req.onblocked = () => {
      dbPromise = null;
      /* The request stays alive and may still succeed later; close that orphan connection */
      req.onsuccess = () => req.result.close();
      reject(new Error('Database upgrade blocked — close other Vamp tabs and reload'));
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });

  dbPromise = promise;
  return promise;
}

type StoreName = 'characters' | 'prefs' | 'gamedata';

export async function idbGet<T = unknown>(store: StoreName, key: string): Promise<T | undefined> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error);
  });
}

export async function idbPut<T>(store: StoreName, value: T, key?: string): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    key !== undefined
      ? tx.objectStore(store).put(value, key)
      : tx.objectStore(store).put(value);
    tx.oncomplete = () => { resolve(); announce(store, key ?? (value as { id?: string }).id ?? ''); };
    tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
    tx.onerror = () => reject(tx.error);
  });
}

export async function idbDelete(store: StoreName, key: string): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key);
    tx.oncomplete = () => { resolve(); announce(store, key); };
    tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
    tx.onerror = () => reject(tx.error);
  });
}

/* Read and write in one readwrite transaction, so a write from another tab can't land between them.
   fn must be synchronous; undefined skips the write. Resolves with the stored value afterward. */
export async function idbUpdate<T>(store: StoreName, key: string, fn: (current: T | undefined) => T | undefined): Promise<T | undefined> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    const os = tx.objectStore(store);
    let result: T | undefined;
    let wrote = false;
    const req = os.get(key);
    req.onsuccess = () => {
      const current = req.result as T | undefined;
      try {
        const next = fn(current);
        result = next ?? current;
        if (next !== undefined) {
          wrote = true;
          os.keyPath === null ? os.put(next, key) : os.put(next);
        }
      } catch (err) {
        tx.abort();
        reject(err);
      }
    };
    tx.oncomplete = () => { resolve(result); if (wrote) announce(store, key); };
    tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
    tx.onerror = () => reject(tx.error);
  });
}

let channel: BroadcastChannel | null = null;
const changeListeners = new Set<(store: StoreName, key: string) => void>();

function announce(store: StoreName, key: string): void {
  channel?.postMessage({ store, key });
}

/* Other tabs' committed writes; a tab never hears its own */
export function onIdbChange(listener: (store: StoreName, key: string) => void): () => void {
  if (!channel && typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel(DB_NAME);
    channel.onmessage = (e: MessageEvent<{ store: StoreName; key: string }>) => {
      for (const l of changeListeners) l(e.data.store, e.data.key);
    };
  }
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
    if (changeListeners.size === 0 && channel) { channel.close(); channel = null; }
  };
}

export async function idbGetAll<T = unknown>(store: StoreName): Promise<T[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result as T[]);
    req.onerror = () => reject(req.error);
  });
}

export async function idbCount(store: StoreName): Promise<number> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).count();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
