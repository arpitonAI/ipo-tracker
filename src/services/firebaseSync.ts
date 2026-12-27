// Production Firebase Auth (Google Sign-In) + End-to-End Encrypted Multi-Device Firestore Sync.
// - Free Spark plan only (no Cloud Functions).
// - All investor/application/ledger data is encrypted client-side with WebCrypto
//   PBKDF2-SHA256 (210k iterations) + AES-256-GCM + canonical AAD (version: 2) before leaving the device.
// - Strict Compare-and-Swap (CAS) transactional writes (runTransaction) prevent silent multi-device overwrites.
// - Offline encrypted cache + persistent pending-sync outbox + explicit conflict guard.

import { initializeApp, getApps, type FirebaseApp } from "firebase/app";
import {
  GoogleAuthProvider,
  browserLocalPersistence,
  browserPopupRedirectResolver,
  getAuth,
  getRedirectResult,
  indexedDBLocalPersistence,
  initializeAuth,
  onAuthStateChanged,
  signInWithPopup,
  signOut as fbSignOut,
  type Auth,
  type User,
} from "firebase/auth";
import {
  doc,
  getDoc,
  getFirestore,
  initializeFirestore,
  onSnapshot,
  persistentLocalCache,
  persistentMultipleTabManager,
  runTransaction,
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
export const MAX_VAULT_ENCRYPTED_PAYLOAD_BYTES = 900_000;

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
  | "PULL_CLOUD_AUTO" // Cloud ahead & local has no unsynced changes and is linked to prior cloud revision
  | "PUSH_LOCAL" // Local has unsynced changes & cloud matches baseRevision (or cloud empty)
  | "CONFLICT"; // Both diverged OR unlinked local data (baseRevision === 0) meets existing cloud vault

export class SyncConflictError extends Error {
  public readonly expectedBaseRevision: number;
  public readonly actualCloudRevision: number;
  public readonly cloudDoc: CloudVaultDocument | null;

  constructor(
    expectedBaseRevision: number,
    actualCloudRevision: number,
    cloudDoc: CloudVaultDocument | null
  ) {
    super(
      `Cloud sync conflict: expected base revision ${expectedBaseRevision}, but cloud is at revision ${actualCloudRevision}. Resolve by choosing Keep Cloud, Keep Local, or Export Local Backup First.`
    );
    this.name = "SyncConflictError";
    this.expectedBaseRevision = expectedBaseRevision;
    this.actualCloudRevision = actualCloudRevision;
    this.cloudDoc = cloudDoc;
  }
}

/**
 * Pure, deterministic multi-device sync decision engine.
 * Guarantees:
 * - A fresh/empty device NEVER overwrites newer cloud data.
 * - Unlinked local data (hasLocalData && baseRevision === 0) NEVER gets silently wiped when cloud exists.
 * - Diverged revisions always surface an explicit user conflict guard.
 */
export function evaluateSyncAction(local: LocalSyncMeta, cloud: CloudSyncMeta): SyncDecision {
  if (!cloud.exists) {
    return local.hasLocalData ? "PUSH_LOCAL" : "NOOP_IN_SYNC";
  }
  if (!local.hasLocalData) {
    return "PULL_CLOUD_REQUIRED";
  }
  // Gemini P0-2: Unlinked local history (never synced with cloud, baseRevision === 0)
  // must NEVER be silently overwritten by PULL_CLOUD_AUTO even when dirty === false.
  if (local.baseRevision === 0) {
    return "CONFLICT";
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
  expectedBaseRevision: number;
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

export interface TransactionalVaultStore {
  runTransaction<T>(
    fn: (tx: {
      get(uid: string): Promise<CloudVaultDocument | null>;
      set(uid: string, doc: CloudVaultDocument): void;
    }) => Promise<T>
  ): Promise<T>;
}

export function getOrCreateDeviceId(storage?: Pick<Storage, "getItem" | "setItem">): string {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (store) {
    try {
      const existing = store.getItem(DEVICE_ID_KEY);
      if (existing && existing.length >= 4 && existing.length <= 128) return existing;
      const generated = `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      store.setItem(DEVICE_ID_KEY, generated);
      return generated;
    } catch {
      return `dev-${Date.now().toString(36)}`;
    }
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

export function assertVaultPayloadWithinLimit(encryptedPayload: string): void {
  const byteLength = new TextEncoder().encode(encryptedPayload).length;
  if (encryptedPayload.length > MAX_VAULT_ENCRYPTED_PAYLOAD_BYTES || byteLength > MAX_VAULT_ENCRYPTED_PAYLOAD_BYTES) {
    throw new Error(
      `Encrypted cloud vault payload (${byteLength} bytes) exceeds the 900 KB (${MAX_VAULT_ENCRYPTED_PAYLOAD_BYTES} bytes) Firestore envelope limit. Export a local encrypted backup file (.json) and archive older closed IPO records before syncing.`
    );
  }
}

export async function buildCloudVaultDocument(params: {
  snapshot: EngineStateSnapshot;
  passphrase: string;
  revision: number;
  deviceId: string;
  nowIso?: string;
}): Promise<CloudVaultDocument> {
  if (!Number.isSafeInteger(params.revision) || params.revision < 1) {
    throw new Error(`Cloud vault revision must be a positive integer >= 1 (got ${String(params.revision)}).`);
  }
  const updatedAt = params.nowIso ?? new Date().toISOString();
  const envelope = await encryptBackup(params.snapshot, params.passphrase, updatedAt);
  const encryptedPayload = JSON.stringify(envelope);
  assertVaultPayloadWithinLimit(encryptedPayload);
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
  if (!/^[0-9a-f]{64}$/.test(vaultDoc.checksumSha256)) {
    throw new Error("Cloud vault integrity check failed (invalid SHA-256 hex checksum format).");
  }
  const actualHash = await sha256Hex(vaultDoc.encryptedPayload);
  if (actualHash !== vaultDoc.checksumSha256) {
    throw new Error("Cloud vault integrity check failed (SHA-256 checksum mismatch).");
  }
  return decryptBackup(vaultDoc.encryptedPayload, passphrase);
}

// ---------------------------------------------------------------------------
// Offline Outbox & Encrypted Local Cache helpers (storage-injectable & quota-safe)
// ---------------------------------------------------------------------------

export function saveOfflineOutbox(
  item: OfflineOutboxItem,
  storage?: Pick<Storage, "setItem">
): boolean {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!store) return false;
  try {
    store.setItem(LOCAL_OUTBOX_KEY, JSON.stringify(item));
    return true;
  } catch {
    // Gracefully handle QuotaExceededError (e.g. iOS Safari Private Mode / full storage)
    return false;
  }
}

export function loadOfflineOutbox(
  storage?: Pick<Storage, "getItem">
): OfflineOutboxItem | null {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!store) return null;
  try {
    const raw = store.getItem(LOCAL_OUTBOX_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<OfflineOutboxItem>;
    if (!parsed?.uid || !parsed?.vaultDoc?.encryptedPayload) return null;
    const expectedBaseRevision =
      typeof parsed.expectedBaseRevision === "number" && Number.isSafeInteger(parsed.expectedBaseRevision) && parsed.expectedBaseRevision >= 0
        ? parsed.expectedBaseRevision
        : Math.max(0, (parsed.vaultDoc.revision ?? 1) - 1);
    return {
      uid: parsed.uid,
      vaultDoc: parsed.vaultDoc,
      expectedBaseRevision,
      queuedAt: typeof parsed.queuedAt === "string" ? parsed.queuedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function clearOfflineOutbox(storage?: Pick<Storage, "removeItem">): void {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!store) return;
  try {
    store.removeItem(LOCAL_OUTBOX_KEY);
  } catch {
    // Ignore storage removal errors
  }
}

export function saveLocalEncryptedCache(
  cache: LocalEncryptedCache,
  storage?: Pick<Storage, "setItem">
): boolean {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!store) return false;
  try {
    store.setItem(LOCAL_CACHE_KEY, JSON.stringify(cache));
    return true;
  } catch {
    // Gracefully handle QuotaExceededError
    return false;
  }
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
// Strict Transactional Compare-and-Swap (CAS) Vault Writer
// ---------------------------------------------------------------------------

export async function compareAndSwapCloudVault(
  store: TransactionalVaultStore,
  uid: string,
  vaultDoc: CloudVaultDocument,
  expectedBaseRevision: number = vaultDoc.revision - 1
): Promise<void> {
  if (!Number.isSafeInteger(expectedBaseRevision) || expectedBaseRevision < 0) {
    throw new Error(`Invalid expectedBaseRevision: ${String(expectedBaseRevision)}`);
  }
  if (vaultDoc.revision !== expectedBaseRevision + 1) {
    throw new Error(
      `Strict CAS violation: vaultDoc.revision (${vaultDoc.revision}) must equal expectedBaseRevision + 1 (${expectedBaseRevision + 1}).`
    );
  }
  assertVaultPayloadWithinLimit(vaultDoc.encryptedPayload);

  await store.runTransaction(async (tx) => {
    const existing = await tx.get(uid);
    const actualRev = existing ? existing.revision : 0;
    if (actualRev !== expectedBaseRevision) {
      throw new SyncConflictError(expectedBaseRevision, actualRev, existing);
    }
    tx.set(uid, vaultDoc);
  });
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
    try {
      authInstance = initializeAuth(appInstance, {
        persistence: [indexedDBLocalPersistence, browserLocalPersistence],
        popupRedirectResolver: browserPopupRedirectResolver,
      });
    } catch {
      authInstance = getAuth(appInstance);
    }
  }
  if (!dbInstance) {
    try {
      dbInstance = initializeFirestore(appInstance, {
        localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
      });
    } catch {
      dbInstance = getFirestore(appInstance);
    }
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

  // Pass 4 (Gemini P0-6): always use the popup, including iOS Safari / mobile.
  // The app is served from arpitonai.github.io while authDomain is *.firebaseapp.com, and
  // partitioned third-party storage breaks signInWithRedirect across those origins.
  try {
    const cred = await signInWithPopup(auth, provider);
    return cred.user;
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code ?? "";
    if (code === "auth/popup-blocked") {
      throw new Error("Sign-in popup was blocked. Allow popups for this site and tap again.");
    }
    if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") {
      throw new Error("Google sign-in was cancelled before it finished. Tap Sign in to try again.");
    }
    throw err;
  }
}

export async function completeRedirectSignIn(): Promise<User | null> {
  const { auth } = getFirebaseClients();
  try {
    const res = await getRedirectResult(auth);
    return res?.user ?? null;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Google redirect sign-in failed (${msg}). Check authorized domains or Safari tracking settings and retry.`
    );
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

/**
 * Atomic compare-and-swap vault write using Firestore runTransaction().
 * Reads existing users/{uid}/vault/v2_state, verifies revision === expectedBaseRevision,
 * and writes revision = expectedBaseRevision + 1. Throws SyncConflictError on divergence.
 */
export async function pushCloudVault(
  uid: string,
  vaultDoc: CloudVaultDocument,
  expectedBaseRevision: number = vaultDoc.revision - 1
): Promise<void> {
  const { db } = getFirebaseClients();
  const firestoreStore: TransactionalVaultStore = {
    runTransaction: (fn) =>
      runTransaction(db, async (tx) => {
        const ref = doc(db, "users", uid, VAULT_COLLECTION, VAULT_DOC_ID);
        return fn({
          get: async () => {
            const snap = await tx.get(ref);
            return snap.exists() ? (snap.data() as CloudVaultDocument) : null;
          },
          set: (_u, d) => {
            tx.set(ref, d);
          },
        });
      }),
  };
  await compareAndSwapCloudVault(firestoreStore, uid, vaultDoc, expectedBaseRevision);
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
 * Flushes any queued offline vault write once the device is back online using strict CAS.
 * Preserves the outbox item intact if SyncConflictError or any upload error occurs.
 */
export async function flushOfflineOutbox(
  uid: string,
  uploader: (uid: string, doc: CloudVaultDocument, expectedBaseRevision: number) => Promise<void> = pushCloudVault,
  storage?: Pick<Storage, "getItem" | "removeItem">
): Promise<{ flushed: boolean; revision?: number; checksumSha256?: string }> {
  const pending = loadOfflineOutbox(storage);
  if (!pending || pending.uid !== uid) return { flushed: false };
  await uploader(uid, pending.vaultDoc, pending.expectedBaseRevision);
  clearOfflineOutbox(storage);
  // Pass 4: return the uploaded payload checksum so the caller can detect newer offline edits.
  return { flushed: true, revision: pending.vaultDoc.revision, checksumSha256: pending.vaultDoc.checksumSha256 };
}
