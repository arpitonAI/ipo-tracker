// Test-only Firebase Auth mock (aliased in vitest.config.ts). Signed-out state, no network, no IndexedDB.
export class GoogleAuthProvider {
  setCustomParameters(): void {}
}
export const browserLocalPersistence = { type: "LOCAL" };
export const indexedDBLocalPersistence = { type: "LOCAL" };
export const browserPopupRedirectResolver = {};

export type User = { uid: string; email: string | null; displayName: string | null };
export type Auth = { currentUser: User | null; app?: unknown };

const authInstance: Auth = { currentUser: null };

export function initializeAuth(app?: unknown): Auth {
  authInstance.app = app;
  return authInstance;
}
export function getAuth(): Auth {
  return authInstance;
}
export async function getRedirectResult(): Promise<null> {
  return null;
}
export async function signInWithPopup(): Promise<{ user: User | null }> {
  return { user: null };
}
export async function signOut(): Promise<void> {
  authInstance.currentUser = null;
}
export function onAuthStateChanged(_auth: Auth, cb: (user: User | null) => void): () => void {
  cb(null);
  return () => {};
}
