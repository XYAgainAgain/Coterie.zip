const nodeEnv = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env;
if (!nodeEnv.FIRESTORE_EMULATOR_HOST) throw new Error('Deep tests run only under the Firestore emulator: npm run test:deep');

const store = new Map<string, string>();
const g = globalThis as Record<string, unknown>;
g.localStorage = {
  get length() { return store.size; },
  key: (i: number) => [...store.keys()][i] ?? null,
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); },
  clear: () => store.clear(),
};
const win = Object.assign(new EventTarget(), { location: { href: 'http://localhost/vamp/', pathname: '/vamp/' } });
g.window = win;
g.history = { replaceState: (_state: unknown, _title: string, url: string) => { win.location.pathname = url; } };
Object.defineProperty(globalThis.navigator, 'onLine', { value: true, configurable: true, writable: true });
