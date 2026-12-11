import { initializeApp, deleteApp, type FirebaseApp } from 'firebase/app';
import { initializeFirestore, connectFirestoreEmulator, terminate, type Firestore } from 'firebase/firestore';

const nodeEnv = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env;
export const PROJECT_ID = 'demo-vamp';
if (!PROJECT_ID.startsWith('demo-')) throw new Error('Deep tests must target a demo- project');

const [HOST, PORT] = (nodeEnv.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080').split(':');
let appCount = 0;
const live: Array<{ app: FirebaseApp; db: Firestore }> = [];

export function emulatorDb(uid: string, claims: { email?: string; email_verified?: boolean } = {}): Firestore {
  const app = initializeApp({ projectId: PROJECT_ID, apiKey: 'demo-key' }, `device-${++appCount}`);
  const db = initializeFirestore(app, { ignoreUndefinedProperties: true });
  connectFirestoreEmulator(db, HOST, Number(PORT), { mockUserToken: { user_id: uid, ...claims } });
  live.push({ app, db });
  return db;
}

/* Replaces the emulator's rules, the same call @firebase/rules-unit-testing makes */
export async function loadRules(content: string): Promise<void> {
  const res = await fetch(`http://${HOST}:${PORT}/emulator/v1/projects/${PROJECT_ID}:securityRules`, {
    method: 'PUT',
    body: JSON.stringify({ rules: { files: [{ name: 'firestore.rules', content }] } }),
  });
  if (!res.ok) throw new Error(`Emulator rules load failed: ${res.status} ${await res.text()}`);
}

export async function clearFirestore(): Promise<void> {
  const res = await fetch(`http://${HOST}:${PORT}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`, { method: 'DELETE' });
  if (!res.ok) throw new Error(`Emulator clear failed: ${res.status}`);
}

export async function closeAll(): Promise<void> {
  for (const { app, db } of live.splice(0)) {
    await terminate(db).catch(() => {});
    await deleteApp(app).catch(() => {});
  }
}
