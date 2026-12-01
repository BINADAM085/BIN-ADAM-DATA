import { initializeApp } from 'firebase/app';
import {
  browserLocalPersistence,
  browserSessionPersistence,
  getAuth,
  GoogleAuthProvider,
  indexedDBLocalPersistence,
  inMemoryPersistence,
  setPersistence,
} from 'firebase/auth';
import { doc, getDocFromServer, getFirestore } from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

export type FirebasePersistenceMode = 'indexeddb' | 'local' | 'session' | 'memory' | 'unknown';

const app = initializeApp(firebaseConfig);
export const configuredFirebaseProjectId = firebaseConfig.projectId;
export const configuredFirebaseAuthDomain = firebaseConfig.authDomain;
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

let activePersistenceMode: FirebasePersistenceMode = 'unknown';

export function getSessionPersistenceMode(): FirebasePersistenceMode {
  return activePersistenceMode;
}

async function initAuthPersistence(): Promise<FirebasePersistenceMode> {
  if (typeof window === 'undefined') {
    activePersistenceMode = 'memory';
    return activePersistenceMode;
  }
  const candidates: Array<{ mode: FirebasePersistenceMode; persistence: typeof indexedDBLocalPersistence }> = [
    { mode: 'indexeddb', persistence: indexedDBLocalPersistence },
    { mode: 'local', persistence: browserLocalPersistence },
    { mode: 'session', persistence: browserSessionPersistence },
    { mode: 'memory', persistence: inMemoryPersistence },
  ];
  for (const candidate of candidates) {
    try {
      await setPersistence(auth, candidate.persistence);
      activePersistenceMode = candidate.mode;
      return activePersistenceMode;
    } catch {
      // Try next supported persistence backend (e.g., strict third-party iframe storage)
    }
  }
  activePersistenceMode = 'unknown';
  return activePersistenceMode;
}

export const sessionPersistenceReady: Promise<FirebasePersistenceMode> = initAuthPersistence();

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid ?? null,
      email: auth.currentUser?.email ?? null,
      emailVerified: auth.currentUser?.emailVerified ?? null,
      isAnonymous: auth.currentUser?.isAnonymous ?? null,
      tenantId: auth.currentUser?.tenantId ?? null,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

void testConnection();
