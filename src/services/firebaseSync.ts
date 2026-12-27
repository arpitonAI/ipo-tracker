// Production Firebase Auth (Google Sign-In) + End-to-End Encrypted Multi-Device Firestore Sync.
// - Free Spark plan only (no Cloud Functions).
// - All investor/application/ledger data is encrypted client-side with WebCrypto
//   PBKDF2-SHA256 (210k iterations) + AES-256-GCM + canonical AAD (version: 2) before leaving the device.
// - Offline encrypted cache + persistent pending-sync outbox + explicit conflict guard
//   (never auto-overwrites cloud data with empty local state on a fresh device).

import { initializeApp, getApps, type FirebaseApp } from "firebase/app";
import {
  GoogleAuthProvider,
  browserLocalPersistence,
  browserPopupRedirectResolver,
  getRedirectResult,
  indexedDBLocalPersistence,
  initializeAuth,
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
  signOut as fbSignOut,
  type Auth,
  type User,
} from "firebase/auth";
import {
  doc,
  getDoc,
  initializeFirestore,
  onSnapshot,
  persistentLocalCache,
  persistentMultipleTabManager,
  setDoc,
  type Firestore,
  type Unsubscribe,
} from "firebase/firestore";
import { decryptBackup, encryptBackup } from "../engine/backup";
import type { EngineStateSnapshot } from "../engine/types";
import { FIREBASE_CONFIG } from "./firebaseConfig";

export const VAULT_COLLECTION = "vault";
export const VAULT_DOC_ID = "v2_state";
export const LOCAL_CACHE_KEY = "ipoTracker.v2.vaultCache";
export const LOCAL_OUTBOX_KEY = "ipoTracker.v2.outbox";
export const DEVICE_ID_KEY = "ipoTracker.v2.deviceId";

export type SyncStatus =
  | "signed_out"
  | "locked_needs_passphrase"
  | "syncing"
  | "synced"
  | "pending_offline"
  | "conflict"
  | "error";

export interface VaultSummaryCounts {
  ipoCount: number;
  investorCount: number;
  applicationCount: number;
  eventCount: number;
}

export interface CloudVaultDocument {
  schemaVersion: 2;
  revision: number;
  deviceId: string;
  updatedAt: string;
  encryptedPayload: string;
  checksumSha256: string;
  summary: VaultSummaryCounts;
}

export interface LocalSyncMeta {
  hasLocalData: boolean;
  baseRevision: number;
  dirty: boolean;
  deviceId: string;
  updatedAt: string;
}

export interface CloudSyncMeta {
  exists: boolean;
  revision: number;
  deviceId: string;
  updatedAt: string;
}

export type SyncDecision =
  | "NOOP_IN_SYNC"
  | "PULL_CLOUD_REQUIRED" // Fresh/empty local device & cloud exists -> MUST pull, NEVER overwrite cloud!
  | "PULL_CLOUD_AUTO" // Cloud ahead & local has no unsynced changes
  | "PUSH_LOCAL" // Local has unsynced changes & cloud matches baseRevision (or cloud empty)
  | "CONFLICT"; // Both local dirty AND cloud revision advanced beyond baseRevision

/**
 * Pure, deterministic multi-device sync decision engine.
 * Guarantees a fresh/empty device NEVER overwrites newer cloud data, and diverged
 * revisions always surface an explicit user conflict guard.
 */
export function evaluateSyncAction(local: LocalSyncMeta, cloud: CloudSyncMeta): SyncDecision {
  if (!cloud.exists) {
    return local.hasLocalData ? "PUSH_LOCAL" : "NOOP_IN_SYNC";
  }
  if (!local.hasLocalData) {
    return "PULL_CLOUD_REQUIRED";
  }
  if (cloud.revision > local.baseRevision) {
    return local.dirty ? "CONFLICT" : "PULL_CLOUD_AUTO";
  }
  if (local.dirty) {
    return "PUSH_LOCAL";
  }
  return "NOOP_IN_SYNC";
}

export interface OfflineOutboxItem {
  uid: string;
  vaultDoc: CloudVaultDocument;
  queuedAt: string;
}

export interface LocalEncryptedCache {
  revision: number;
  baseRevision: number;
  dirty: boolean;
  deviceId: string;
  updatedAt: string;
  encryptedPayload: string;
  checksumSha256: string;
}

export function getOrCreateDeviceId(storage?: Pick<Storage, "getItem" | "setItem">): string {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (store) {
    const existing = store.getItem(DEVICE_ID_KEY);
    if (existing && existing.length >= 4 && existing.length <= 128) return existing;
    const generated = `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    store.setItem(DEVICE_ID_KEY, generated);
    return generated;
  }
  return `dev-${Date.now().toString(36)}`;
}

export async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function summarizeSnapshot(snapshot: EngineStateSnapshot): VaultSummaryCounts {
  return {
    ipoCount: snapshot.ipos.length,
    investorCount: snapshot.investors.length,
    applicationCount: snapshot.applications.length,
    eventCount: snapshot.capitalEvents.length,
  };
}

export async function buildCloudVaultDocument(params: {
  snapshot: EngineStateSnapshot;
  passphrase: string;
  revision: number;
  deviceId: string;
  nowIso?: string;
}): Promise<CloudVaultDocument> {
  const updatedAt = params.nowIso ?? new Date().toISOString();
  const envelope = await encryptBackup(params.snapshot, params.passphrase, updatedAt);
  const encryptedPayload = JSON.stringify(envelope);
  const checksumSha256 = await sha256Hex(encryptedPayload);
  return {
    schemaVersion: 2,
    revision: params.revision,
    deviceId: params.deviceId,
    updatedAt,
    encryptedPayload,
    checksumSha256,
    summary: summarizeSnapshot(params.snapshot),
  };
}

export async function decryptCloudVaultDocument(
  vaultDoc: CloudVaultDocument,
  passphrase: string
): Promise<EngineStateSnapshot> {
  if (vaultDoc.schemaVersion !== 2) {
    throw new Error(`Unsupported cloud vault schema version: ${String(vaultDoc.schemaVersion)}`);
  }
  const actualHash = await sha256Hex(vaultDoc.encryptedPayload);
  if (actualHash !== vaultDoc.checksumSha256) {
    throw new Error("Cloud vault integrity check failed (SHA-256 checksum mismatch).");
  }
  return decryptBackup(vaultDoc.encryptedPayload, passphrase);
}

// ---------------------------------------------------------------------------
// Offline Outbox & Encrypted Local Cache helpers (storage-injectable for tests)
// ---------------------------------------------------------------------------

export function saveOfflineOutbox(
  item: OfflineOutboxItem,
  storage?: Pick<Storage, "setItem">
): void {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!store) return;
  store.setItem(LOCAL_OUTBOX_KEY, JSON.stringify(item));
}

export function loadOfflineOutbox(
  storage?: Pick<Storage, "getItem">
): OfflineOutboxItem | null {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!store) return null;
  try {
    const raw = store.getItem(LOCAL_OUTBOX_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as OfflineOutboxItem;
    if (!parsed?.uid || !parsed?.vaultDoc?.encryptedPayload) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function clearOfflineOutbox(storage?: Pick<Storage, "removeItem">): void {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!store) return;
  store.removeItem(LOCAL_OUTBOX_KEY);
}

export function saveLocalEncryptedCache(
  cache: LocalEncryptedCache,
  storage?: Pick<Storage, "setItem">
): void {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!store) return;
  store.setItem(LOCAL_CACHE_KEY, JSON.stringify(cache));
}

export function loadLocalEncryptedCache(
  storage?: Pick<Storage, "getItem">
): LocalEncryptedCache | null {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!store) return null;
  try {
    const raw = store.getItem(LOCAL_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as LocalEncryptedCache;
    if (typeof parsed?.revision !== "number" || typeof parsed?.encryptedPayload !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Lazy Firebase Singleton (safe in browser & non-DOM Vitest environments)
// ---------------------------------------------------------------------------

let appInstance: FirebaseApp | null = null;
let authInstance: Auth | null = null;
let dbInstance: Firestore | null = null;

export function getFirebaseClients(): { app: FirebaseApp; auth: Auth; db: Firestore } {
  if (!appInstance) {
    appInstance = getApps().length ? getApps()[0]! : initializeApp(FIREBASE_CONFIG);
  }
  if (!authInstance) {
    authInstance = initializeAuth(appInstance, {
      persistence: [indexedDBLocalPersistence, browserLocalPersistence],
      popupRedirectResolver: browserPopupRedirectResolver,
    });
  }
  if (!dbInstance) {
    dbInstance = initializeFirestore(appInstance, {
      localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
    });
  }
  return { app: appInstance, auth: authInstance, db: dbInstance };
}

export function isLikelyMobileSafari(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return /iPhone|iPad|iPod/i.test(ua) && /Safari/i.test(ua) && !/CriOS|FxiOS/i.test(ua);
}

export async function signInWithGoogle(): Promise<User | null> {
  const { auth } = getFirebaseClients();
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });

  // Mobile Safari blocks popups or loses popup window handles; use redirect cleanly.
  if (isLikelyMobileSafari()) {
    await signInWithRedirect(auth, provider);
    return null;
  }

  try {
    const cred = await signInWithPopup(auth, provider);
    return cred.user;
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code ?? "";
    if (
      code === "auth/popup-blocked" ||
      code === "auth/operation-not-supported-in-this-environment" ||
      code === "auth/cancelled-popup-request"
    ) {
      await signInWithRedirect(auth, provider);
      return null;
    }
    throw err;
  }
}

export async function completeRedirectSignIn(): Promise<User | null> {
  try {
    const { auth } = getFirebaseClients();
    const res = await getRedirectResult(auth);
    return res?.user ?? null;
  } catch {
    return null;
  }
}

export async function signOutFromGoogle(): Promise<void> {
  const { auth } = getFirebaseClients();
  await fbSignOut(auth);
}

export async function getFirebaseIdToken(): Promise<string | null> {
  const { auth } = getFirebaseClients();
  const user = auth.currentUser;
  if (!user) return null;
  return user.getIdToken();
}

export function subscribeAuth(cb: (user: User | null) => void): Unsubscribe {
  const { auth } = getFirebaseClients();
  return onAuthStateChanged(auth, cb);
}

export async function fetchCloudVault(uid: string): Promise<CloudVaultDocument | null> {
  const { db } = getFirebaseClients();
  const ref = doc(db, "users", uid, VAULT_COLLECTION, VAULT_DOC_ID);
  const snap = await getDoc(ref);
  if (!snap.exists()) return null;
  return snap.data() as CloudVaultDocument;
}

export async function pushCloudVault(uid: string, vaultDoc: CloudVaultDocument): Promise<void> {
  const { db } = getFirebaseClients();
  const ref = doc(db, "users", uid, VAULT_COLLECTION, VAULT_DOC_ID);
  await setDoc(ref, vaultDoc);
}

export function subscribeCloudVault(
  uid: string,
  onDoc: (vaultDoc: CloudVaultDocument | null, fromCache: boolean) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const { db } = getFirebaseClients();
  const ref = doc(db, "users", uid, VAULT_COLLECTION, VAULT_DOC_ID);
  return onSnapshot(
    ref,
    (snap) => {
      onDoc(snap.exists() ? (snap.data() as CloudVaultDocument) : null, snap.metadata.fromCache);
    },
    (err) => onError(err)
  );
}

/**
 * Flushes any queued offline vault write once the device is back online.
 * Accepts an injectable uploader for unit testing.
 */
export async function flushOfflineOutbox(
  uid: string,
  uploader: (uid: string, doc: CloudVaultDocument) => Promise<void> = pushCloudVault,
  storage?: Pick<Storage, "getItem" | "removeItem">
): Promise<{ flushed: boolean; revision?: number }> {
  const pending = loadOfflineOutbox(storage);
  if (!pending || pending.uid !== uid) return { flushed: false };
  await uploader(uid, pending.vaultDoc);
  clearOfflineOutbox(storage);
  return { flushed: true, revision: pending.vaultDoc.revision };
}
