// Phase 5 Pass 3: local persistence, startup restore and push-revision decisions.
// Pure helpers (storage-injectable) so the App lifecycle can be regression-tested without a DOM.
//
// Invariants:
// - Every local mutation is persisted as an encrypted cache entry with dirty: true and the
//   last CLOUD-CONFIRMED baseRevision unchanged.
// - The cache is only marked clean / baseRevision advanced AFTER the Firestore transaction succeeds.
// - A normal push always uses the local baseRevision as expectedBaseRevision (CAS is never bypassed).

import { decryptBackup, encryptBackup } from "../engine/backup";
import type { EngineStateSnapshot, InvestorAccount } from "../engine/types";
import { panMatchesInvestor } from "../engine/hash";
import {
  loadLocalEncryptedCache,
  saveLocalEncryptedCache,
  sha256Hex,
  type LocalEncryptedCache,
} from "./firebaseSync";

export const LOCAL_VAULT_KEY_STORAGE = "ipoTracker.v2.localVaultKey";

/** Cache entry written after a local mutation: dirty, baseRevision = last cloud-confirmed revision. */
export function buildDirtyLocalCache(params: {
  previous: LocalEncryptedCache | null;
  baseRevision: number;
  deviceId: string;
  updatedAt: string;
  encryptedPayload: string;
  checksumSha256: string;
}): LocalEncryptedCache {
  return {
    revision: params.previous?.revision ?? params.baseRevision,
    baseRevision: params.baseRevision,
    dirty: true,
    deviceId: params.deviceId,
    updatedAt: params.updatedAt,
    encryptedPayload: params.encryptedPayload,
    checksumSha256: params.checksumSha256,
  };
}

/** Cache entry written when a cloud write is ATTEMPTED (push started / queued offline): still dirty. */
export function buildPendingPushCache(params: {
  baseRevision: number;
  attemptedRevision: number;
  deviceId: string;
  updatedAt: string;
  encryptedPayload: string;
  checksumSha256: string;
}): LocalEncryptedCache {
  return {
    revision: params.attemptedRevision,
    baseRevision: params.baseRevision,
    dirty: true,
    deviceId: params.deviceId,
    updatedAt: params.updatedAt,
    encryptedPayload: params.encryptedPayload,
    checksumSha256: params.checksumSha256,
  };
}

/** Cache entry written only AFTER the Firestore transaction (or outbox flush) succeeded. */
export function buildCleanLocalCache(params: {
  confirmedRevision: number;
  deviceId: string;
  updatedAt: string;
  encryptedPayload: string;
  checksumSha256: string;
}): LocalEncryptedCache {
  return {
    revision: params.confirmedRevision,
    baseRevision: params.confirmedRevision,
    dirty: false,
    deviceId: params.deviceId,
    updatedAt: params.updatedAt,
    encryptedPayload: params.encryptedPayload,
    checksumSha256: params.checksumSha256,
  };
}

export async function encryptSnapshotForLocalCache(
  snapshot: EngineStateSnapshot,
  passphrase: string,
  nowIso: string
): Promise<{ encryptedPayload: string; checksumSha256: string }> {
  const envelope = await encryptBackup(snapshot, passphrase, nowIso);
  const encryptedPayload = JSON.stringify(envelope);
  const checksumSha256 = await sha256Hex(encryptedPayload);
  return { encryptedPayload, checksumSha256 };
}

/** Decrypts and integrity-checks a cached local snapshot (throws on wrong passphrase / tampering). */
export async function decryptLocalCacheSnapshot(
  cache: LocalEncryptedCache,
  passphrase: string
): Promise<EngineStateSnapshot> {
  if (cache.checksumSha256) {
    const actual = await sha256Hex(cache.encryptedPayload);
    if (actual !== cache.checksumSha256) {
      throw new Error("Local encrypted cache integrity check failed (SHA-256 checksum mismatch).");
    }
  }
  return decryptBackup(cache.encryptedPayload, passphrase);
}

export interface PushRevisionPlan {
  allowed: boolean;
  expectedBaseRevision: number;
  nextRevision: number;
  reason?: string;
}

/**
 * Revision plan for a cloud push.
 * - Normal push ("Sync Now"): expectedBaseRevision is ALWAYS the local baseRevision; the write is
 *   localBaseRevision + 1. If the cloud differs from the local base, the push is refused so the user
 *   resolves it explicitly (a newer cloud revision is never silently adopted as the CAS base).
 * - Explicit "Keep Local" conflict resolution (forceOverride): the user chose to overwrite the cloud,
 *   so the CAS base is the cloud revision the user saw, and the write is cloud revision + 1.
 */
export function planPushRevisions(params: {
  forceOverride: boolean;
  localBaseRevision: number;
  cloudRevision: number | null;
  cloudExists: boolean;
}): PushRevisionPlan {
  const localBase = Math.max(0, params.localBaseRevision);
  const cloudRev = params.cloudExists ? Math.max(0, params.cloudRevision ?? 0) : 0;
  if (params.forceOverride) {
    return { allowed: true, expectedBaseRevision: cloudRev, nextRevision: cloudRev + 1 };
  }
  if (params.cloudExists && cloudRev !== localBase) {
    return {
      allowed: false,
      expectedBaseRevision: localBase,
      nextRevision: localBase + 1,
      reason:
        cloudRev > localBase
          ? "Cloud is at rev " + cloudRev + " while this device is based on rev " + localBase +
            ". Pull the cloud copy or resolve the conflict explicitly; nothing was overwritten."
          : "Cloud is at rev " + cloudRev + ", behind this device's base rev " + localBase + ". Nothing was overwritten.",
    };
  }
  if (!params.cloudExists && localBase > 0) {
    return {
      allowed: false,
      expectedBaseRevision: localBase,
      nextRevision: localBase + 1,
      reason: "No cloud vault is visible yet for this account. Nothing was overwritten.",
    };
  }
  return { allowed: true, expectedBaseRevision: localBase, nextRevision: localBase + 1 };
}

/** Outbox flush should run on startup when signed in and the browser is already online. */
export function shouldFlushOutboxOnStartup(params: { signedIn: boolean; online: boolean; hasOutbox: boolean }): boolean {
  return params.signedIn && params.online && params.hasOutbox;
}

/**
 * Device-local vault key: a random 256-bit secret generated on this device and kept in localStorage,
 * used ONLY to encrypt the local cache so edits survive reloads even before a vault passphrase is
 * entered. It never leaves the device and is not a substitute for the passphrase-protected cloud
 * vault or exported backups. Anyone with access to this browser profile can read it, exactly like
 * the existing v1 localStorage data.
 */
export function getOrCreateLocalVaultKey(storage?: Pick<Storage, "getItem" | "setItem">): string | null {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!store) return null;
  try {
    const existing = store.getItem(LOCAL_VAULT_KEY_STORAGE);
    if (existing && existing.length >= 32) return existing;
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    const key = Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    store.setItem(LOCAL_VAULT_KEY_STORAGE, key);
    return key;
  } catch {
    return null;
  }
}

export function readLocalVaultKey(storage?: Pick<Storage, "getItem">): string | null {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!store) return null;
  try {
    const existing = store.getItem(LOCAL_VAULT_KEY_STORAGE);
    return existing && existing.length >= 32 ? existing : null;
  } catch {
    return null;
  }
}

export function markLocalDeviceKeyPayload(encryptedPayload: string): string {
  const env = JSON.parse(encryptedPayload) as Record<string, unknown>;
  env.localDeviceKey = true;
  return JSON.stringify(env);
}

export function isLocalDeviceKeyPayload(encryptedPayload: string): boolean {
  try {
    return (JSON.parse(encryptedPayload) as { localDeviceKey?: boolean }).localDeviceKey === true;
  } catch {
    return false;
  }
}

export function hasSavedPansInSnapshot(snapshot: EngineStateSnapshot): boolean {
  return Boolean(snapshot.panVault && Object.keys(snapshot.panVault.pans).length > 0);
}

/** Returns a clone of the snapshot with panVault stripped. Used defensively on every device-key path. */
export function stripPanVaultFromSnapshot(snapshot: EngineStateSnapshot): EngineStateSnapshot {
  const copy = structuredClone(snapshot);
  delete copy.panVault;
  return copy;
}

export function isCachePassphraseProtected(storage?: Pick<Storage, "getItem">): boolean {
  const existing = loadLocalEncryptedCache(storage);
  return Boolean(existing && !isLocalDeviceKeyPayload(existing.encryptedPayload));
}

/**
 * Gemini Guardrail #1 + ChatGPT Q1:
 * Whenever saved PANs exist OR the local cache is passphrase-protected, auto-lock and sign-out
 * must clear in-memory engine state + panVault + passphrase and engage the blocking .vault-gate.
 */
export function shouldRequirePassphraseOnLockOrSignOut(params: {
  hasSavedPans: boolean;
  storage?: Pick<Storage, "getItem">;
}): boolean {
  return params.hasSavedPans || isCachePassphraseProtected(params.storage);
}

/**
 * Persists the current engine snapshot to the local encrypted cache as dirty.
 * Enforces the No-Downgrade Rule (Gemini Guardrail #1 + ChatGPT Q1):
 * - Full PANs (panVault) are NEVER written to device-key storage.
 * - Once panVault is non-empty OR the existing local cache is passphrase-protected, device-key
 *   fallback is strictly forbidden (throws instead of silently downgrading or wiping PANs).
 * - On any permitted device-key write, panVault is defensively stripped before encryption.
 */
export async function persistLocalMutation(params: {
  snapshot: EngineStateSnapshot;
  passphrase: string;
  deviceKey: boolean;
  baseRevision: number;
  deviceId: string;
  nowIso: string;
  forbidDeviceKeyFallback?: boolean;
  storage?: Pick<Storage, "getItem" | "setItem">;
}): Promise<boolean> {
  const previous = loadLocalEncryptedCache(params.storage);
  const previousWasPassphraseProtected = Boolean(previous && !isLocalDeviceKeyPayload(previous.encryptedPayload));
  const snapshotHasPans = hasSavedPansInSnapshot(params.snapshot);

  if (params.deviceKey && (snapshotHasPans || previousWasPassphraseProtected || params.forbidDeviceKeyFallback)) {
    throw new Error(
      "Vault passphrase required: saved PANs and passphrase-protected vaults cannot fall back to device-key storage."
    );
  }

  const snapshotToEncrypt = params.deviceKey ? stripPanVaultFromSnapshot(params.snapshot) : params.snapshot;
  let enc = await encryptSnapshotForLocalCache(snapshotToEncrypt, params.passphrase, params.nowIso);
  if (params.deviceKey) {
    const marked = markLocalDeviceKeyPayload(enc.encryptedPayload);
    enc = { encryptedPayload: marked, checksumSha256: await sha256Hex(marked) };
  }
  return saveLocalEncryptedCache(
    buildDirtyLocalCache({
      previous,
      baseRevision: params.baseRevision,
      deviceId: params.deviceId,
      updatedAt: params.nowIso,
      ...enc,
    }),
    params.storage
  );
}

// ---- Phase 5 Pass 4: startup ordering and outbox flush decisions ----

export type LocalRestoreState = "pending" | "done";

/**
 * The automatic startup IPO feed refresh may run only after the local vault restore has finished
 * AND no passphrase-locked local vault is still waiting to be unlocked.
 */
export function canRunAutomaticFeedRefresh(params: {
  restoreState: LocalRestoreState;
  restoreNeeded: boolean;
}): boolean {
  return params.restoreState === "done" && !params.restoreNeeded;
}

/**
 * A replacement local snapshot may be persisted only when the saved vault is not awaiting restore.
 * While restore is pending (or a locked vault awaits its passphrase) the original cache is preserved.
 */
export function canPersistLocalSnapshot(params: {
  restoreState: LocalRestoreState;
  restoreNeeded: boolean;
}): boolean {
  return params.restoreState === "done" && !params.restoreNeeded;
}

/**
 * Pass 5 (ChatGPT P1): edits are locked while the startup local restore is still pending OR a
 * passphrase-locked local vault is waiting to be unlocked. Every mutation entry point in App.tsx
 * checks this before touching the engine.
 */
export function isVaultLockedForEdits(params: {
  restoreState: LocalRestoreState;
  restoreNeeded: boolean;
}): boolean {
  return params.restoreNeeded || params.restoreState !== "done";
}

/**
 * After an offline outbox flush, the device stays dirty unless the latest local cache payload is
 * exactly the payload that was uploaded. Offline edits made after the queued item keep the same
 * revision, so only the checksum can tell them apart.
 */
export function outboxFlushLeavesDirty(params: {
  cachedChecksumSha256: string | null;
  flushedChecksumSha256: string | null;
}): boolean {
  if (!params.cachedChecksumSha256) return false;
  if (!params.flushedChecksumSha256) return true;
  return params.cachedChecksumSha256 !== params.flushedChecksumSha256;
}

export interface LockWipeTarget {
  abortActiveRun: () => void;
  closeChecker: () => void;
  clearPendingV1Pans: () => void;
  clearInvestorForm: () => void;
  clearInvestorPassphraseInput: () => void;
  clearSyncPassphrase: () => void;
  clearLocalRestorePassphrase: () => void;
  clearBackupPassphrase: () => void;
  clearRestorePassphrase: () => void;
  clearV1CloudPasscode: () => void;
  hideRevealedIds: () => void;
  hasSavedPans: () => boolean;
  wipeEngineAndPanVault: () => void;
  engageVaultGate: () => void;
  setAppLocked: () => void;
  storage?: Pick<Storage, "getItem">;
}

/**
 * Gemini P0-2 + ChatGPT P1:
 * Single lock/sign-out handler used by the idle timer, both manual lock buttons, and Google
 * sign-out. Unconditionally aborts any active run and clears every parent-level plaintext PAN,
 * passphrase, and passcode draft (even when no saved PANs exist). When saved PANs or a
 * passphrase-protected cache exist, wipes the in-memory engine + panVault and engages .vault-gate.
 */
export function performVaultLockOrSignOut(
  reason: "autolock" | "signout",
  target: LockWipeTarget
): boolean {
  target.abortActiveRun();
  target.closeChecker();
  target.clearPendingV1Pans();
  target.clearInvestorForm();
  target.clearInvestorPassphraseInput();
  target.clearSyncPassphrase();
  target.clearLocalRestorePassphrase();
  target.clearBackupPassphrase();
  target.clearRestorePassphrase();
  target.clearV1CloudPasscode();
  target.hideRevealedIds();

  if (shouldRequirePassphraseOnLockOrSignOut({ hasSavedPans: target.hasSavedPans(), storage: target.storage })) {
    target.wipeEngineAndPanVault();
    target.engageVaultGate();
    return true;
  }
  if (reason === "autolock") {
    target.setAppLocked();
  }
  return false;
}

/**
 * Gemini P0-3:
 * When restoring an encrypted .json backup that contains saved PANs (or while a passphrase-protected
 * local cache exists or no active sync passphrase is set), promote the valid restorePassphrase into
 * the active syncPassphrase BEFORE persisting so commitLocalMutation() saves under passphrase encryption.
 */
export function resolvePostBackupRestorePassphrase(params: {
  currentSyncPassphrase: string;
  restorePassphrase: string;
  restoredHasSavedPans: boolean;
  minLength: number;
  storage?: Pick<Storage, "getItem">;
}): { nextSyncPassphrase: string; shouldUpdate: boolean } {
  const restoreValid = params.restorePassphrase.length >= params.minLength;
  const currentValid = params.currentSyncPassphrase.length >= params.minLength;
  const needsPassphrase = params.restoredHasSavedPans || isCachePassphraseProtected(params.storage);
  if (restoreValid && (!currentValid || needsPassphrase)) {
    return { nextSyncPassphrase: params.restorePassphrase, shouldUpdate: true };
  }
  return { nextSyncPassphrase: params.currentSyncPassphrase, shouldUpdate: false };
}

export interface VerifiedPanPersistenceResult {
  verified: boolean;
  reason?: string;
}

/**
 * ChatGPT P1 + Gemini P1-1:
 * Verifies that encrypted local persistence succeeded, reloads the newly written local cache,
 * decrypts it with the active vault passphrase, and confirms EVERY expected recovered PAN is
 * present under its exact investor ID and passes panMatchesInvestor().
 * Plaintext legacy v1 cleanup may ONLY be offered when this returns { verified: true }.
 */
export async function verifyEncryptedPanPersistence(params: {
  persistOk: boolean;
  expectedPans: Record<string, string>;
  investors: InvestorAccount[];
  passphrase: string;
  storage?: Pick<Storage, "getItem">;
}): Promise<VerifiedPanPersistenceResult> {
  if (!params.persistOk) {
    return { verified: false, reason: "Encrypted local vault save failed." };
  }
  const cache = loadLocalEncryptedCache(params.storage);
  if (!cache) {
    return { verified: false, reason: "Encrypted local cache could not be reloaded after save." };
  }
  if (isLocalDeviceKeyPayload(cache.encryptedPayload)) {
    return { verified: false, reason: "Local cache is not passphrase-protected." };
  }
  let decrypted: EngineStateSnapshot;
  try {
    decrypted = await decryptLocalCacheSnapshot(cache, params.passphrase);
  } catch {
    return { verified: false, reason: "Reloaded local cache could not be decrypted with the active vault passphrase." };
  }
  const savedPans = decrypted.panVault?.pans ?? {};
  const investorById = new Map(params.investors.map((inv) => [inv.id, inv]));
  for (const [invId, expectedPan] of Object.entries(params.expectedPans)) {
    const saved = savedPans[invId];
    if (!saved || saved.trim().toUpperCase() !== expectedPan.trim().toUpperCase()) {
      return {
        verified: false,
        reason: `Recovered PAN for investor ${invId} was missing or mismatched in the reloaded cache.`,
      };
    }
    const inv = investorById.get(invId);
    if (!inv) {
      return { verified: false, reason: `Investor ${invId} not found during read-back verification.` };
    }
    const check = panMatchesInvestor(saved, { maskedPan: inv.maskedPan, panHash: inv.panHash });
    if (!check.ok) {
      return {
        verified: false,
        reason: `Reloaded PAN for investor ${invId} failed identity check: ${check.reason ?? "mismatch"}.`,
      };
    }
  }
  return { verified: true };
}
