/**
 * Production App Vault, Sync & Migration Orchestration Flows
 * ----------------------------------------------------------
 * Extracted directly from App.tsx so every passphrase-bearing App operation
 * (backup restore, local restore, cloud push, cloud pull, investor PAN save,
 * vault-password save) and every cache-invalidating vault replacement
 * (migration, backup restore, local restore, cloud pull) is executed identically
 * in production UI and in behavioral integration tests.
 */
import type { CapitalLedgerEngine } from "../engine/ledger";
import { checkPan } from "../engine/idFormats";
import { duplicatePanMessage, findDuplicateInvestorPan } from "../engine/investorRows";
import { decryptBackup } from "../engine/backup";
import type { InvestorAccount, PanVault } from "../engine/types";
import {
  isValidPan,
  normalizePan,
  maskPan,
  computePanHash,
} from "../engine/hash";
import { migrateV1ToV2 } from "../engine/migrate";
import {
  buildCleanLocalCache,
  buildPendingPushCache,
  decryptLocalCacheSnapshot,
  resolvePostBackupRestorePassphrase,
} from "./localState";
import {
  buildCloudVaultDocument,
  decryptCloudVaultDocument,
  SyncConflictError,
  type CloudVaultDocument,
  type LocalEncryptedCache,
} from "./firebaseSync";
import type { RememberedPassphraseController } from "./rememberedPassphrase";

export interface AppBackupRestoreResult {
  ok: boolean;
  error?: string;
  updatedSyncPassphrase?: string;
  remembered?: boolean;
}

export async function runAppBackupRestoreFlow(params: {
  raw: string;
  restorePassphrase: string;
  currentSyncPassphrase: string;
  minPassphraseLength: number;
  engine: CapitalLedgerEngine;
  rememberController: RememberedPassphraseController;
  onClearAllotmentCache: () => void;
  onAfterStateRestored?: () => void;
}): Promise<AppBackupRestoreResult> {
  if (!params.raw.trim()) {
    return { ok: false, error: "Choose a backup .json file or paste its contents first." };
  }
  try {
    const snapshot = await decryptBackup(params.raw, params.restorePassphrase);
    params.engine.restoreState(snapshot);
    params.onClearAllotmentCache();
    const passPlan = resolvePostBackupRestorePassphrase({
      currentSyncPassphrase: params.currentSyncPassphrase,
      restorePassphrase: params.restorePassphrase,
      restoredHasSavedPans: params.engine.hasSavedPans(),
      minLength: params.minPassphraseLength,
    });
    const activePassForRemember = passPlan.shouldUpdate
      ? passPlan.nextSyncPassphrase
      : params.currentSyncPassphrase;
    let remembered = false;
    if (activePassForRemember.length >= params.minPassphraseLength) {
      remembered = await params.rememberController.persistIfEnabled(activePassForRemember);
    }
    params.onAfterStateRestored?.();
    return {
      ok: true,
      updatedSyncPassphrase: passPlan.shouldUpdate ? passPlan.nextSyncPassphrase : undefined,
      remembered,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Restore failed." };
  }
}

export interface AppLocalRestoreResult {
  ok: boolean;
  error?: string;
  promotedSyncPassphrase?: string;
  remembered?: boolean;
}

export async function runAppLocalRestoreFlow(params: {
  cached: LocalEncryptedCache;
  passphrase: string;
  currentSyncPassphrase: string;
  minPassphraseLength: number;
  engine: CapitalLedgerEngine;
  rememberController: RememberedPassphraseController;
  onClearAllotmentCache: () => void;
}): Promise<AppLocalRestoreResult> {
  try {
    const snap = await decryptLocalCacheSnapshot(params.cached, params.passphrase);
    params.engine.restoreState(snap);
    params.onClearAllotmentCache();
    let promotedSyncPassphrase: string | undefined;
    let remembered = false;
    if (params.passphrase.length >= params.minPassphraseLength) {
      if (!params.currentSyncPassphrase) {
        promotedSyncPassphrase = params.passphrase;
      }
      remembered = await params.rememberController.persistIfEnabled(params.passphrase);
    }
    return { ok: true, promotedSyncPassphrase, remembered };
  } catch {
    return {
      ok: false,
      error: "Could not decrypt the saved data on this device. Check the vault passphrase.",
    };
  }
}

export interface AppCloudPushResult {
  ok: boolean;
  mode?: "synced" | "pending_offline";
  conflict?: { expectedBaseRevision: number; actualCloudRevision: number };
  error?: string;
  vaultDoc?: CloudVaultDocument;
  cacheSaved?: boolean;
  remembered?: boolean;
}

export async function runAppCloudPushFlow(params: {
  uid: string;
  engine: CapitalLedgerEngine;
  passphrase: string;
  nextRevision: number;
  expectedBaseRevision: number;
  currentBaseRevision: number;
  deviceId: string;
  nowIso: string;
  isOnline: boolean;
  awaitPendingLocalPersist?: () => Promise<void>;
  saveLocalCacheFn: (rec: LocalEncryptedCache) => boolean;
  saveOfflineOutboxFn: (item: {
    uid: string;
    vaultDoc: CloudVaultDocument;
    expectedBaseRevision: number;
    queuedAt: string;
  }) => boolean;
  pushCloudVaultFn: (
    uid: string,
    vaultDoc: CloudVaultDocument,
    expectedBaseRevision: number
  ) => Promise<void>;
  rememberController: RememberedPassphraseController;
}): Promise<AppCloudPushResult> {
  try {
    const vaultDoc = await buildCloudVaultDocument({
      snapshot: params.engine.exportState(),
      passphrase: params.passphrase,
      revision: params.nextRevision,
      deviceId: params.deviceId,
      nowIso: params.nowIso,
    });
    if (params.awaitPendingLocalPersist) {
      await params.awaitPendingLocalPersist();
    }
    const cacheSaved = params.saveLocalCacheFn(
      buildPendingPushCache({
        baseRevision: params.currentBaseRevision,
        attemptedRevision: vaultDoc.revision,
        deviceId: params.deviceId,
        updatedAt: vaultDoc.updatedAt,
        encryptedPayload: vaultDoc.encryptedPayload,
        checksumSha256: vaultDoc.checksumSha256,
      })
    );
    if (!params.isOnline) {
      const queued = params.saveOfflineOutboxFn({
        uid: params.uid,
        vaultDoc,
        expectedBaseRevision: params.expectedBaseRevision,
        queuedAt: params.nowIso,
      });
      if (!queued) {
        return {
          ok: false,
          error:
            "Offline and browser storage is full or unavailable, so this change could not be queued for sync. Export a local encrypted backup (.json) now so nothing is lost.",
        };
      }
      const remembered = await params.rememberController.persistIfEnabled(params.passphrase);
      return { ok: true, mode: "pending_offline", vaultDoc, cacheSaved, remembered };
    }
    await params.pushCloudVaultFn(params.uid, vaultDoc, params.expectedBaseRevision);
    params.saveLocalCacheFn(
      buildCleanLocalCache({
        confirmedRevision: vaultDoc.revision,
        deviceId: params.deviceId,
        updatedAt: vaultDoc.updatedAt,
        encryptedPayload: vaultDoc.encryptedPayload,
        checksumSha256: vaultDoc.checksumSha256,
      })
    );
    const remembered = await params.rememberController.persistIfEnabled(params.passphrase);
    return { ok: true, mode: "synced", vaultDoc, cacheSaved, remembered };
  } catch (err) {
    if (err instanceof SyncConflictError) {
      return {
        ok: false,
        conflict: {
          expectedBaseRevision: err.expectedBaseRevision,
          actualCloudRevision: err.actualCloudRevision,
        },
        error: `Sync conflict: this device expected cloud rev ${err.expectedBaseRevision}, but the cloud is at rev ${err.actualCloudRevision}. Nothing was overwritten. Choose Keep Cloud, Keep Local, or Export Backup First.`,
      };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Cloud sync push failed.",
    };
  }
}

export interface AppCloudPullResult {
  ok: boolean;
  error?: string;
  revision?: number;
  remembered?: boolean;
}

export async function runAppCloudPullFlow(params: {
  cloudVaultDoc: CloudVaultDocument | null;
  passphrase: string;
  minPassphraseLength: number;
  engine: CapitalLedgerEngine;
  rememberController: RememberedPassphraseController;
  onClearAllotmentCache: () => void;
  persistCleanCacheFn: (
    revision: number,
    encryptedPayload: string,
    checksumSha256: string,
    updatedAt: string
  ) => Promise<void>;
}): Promise<AppCloudPullResult> {
  if (!params.cloudVaultDoc) {
    return { ok: false, error: "No cloud vault exists yet for this account." };
  }
  if (params.passphrase.length < params.minPassphraseLength) {
    return {
      ok: false,
      error: `Enter your vault passphrase (min ${params.minPassphraseLength} chars) to decrypt cloud data.`,
    };
  }
  try {
    const snap = await decryptCloudVaultDocument(params.cloudVaultDoc, params.passphrase);
    params.engine.restoreState(snap);
    params.onClearAllotmentCache();
    await params.persistCleanCacheFn(
      params.cloudVaultDoc.revision,
      params.cloudVaultDoc.encryptedPayload,
      params.cloudVaultDoc.checksumSha256,
      params.cloudVaultDoc.updatedAt
    );
    const remembered = await params.rememberController.persistIfEnabled(params.passphrase);
    return { ok: true, revision: params.cloudVaultDoc.revision, remembered };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Decryption failed — check passphrase.",
    };
  }
}

export interface AppSaveInvestorPanResult {
  ok: boolean;
  error?: string;
  investorId?: string;
  newSyncPassphrase?: string;
  remembered?: boolean;
}

export async function runAppSaveInvestorPanFlow(params: {
  investor: Omit<InvestorAccount, "maskedPan" | "panHash">;
  rawPan: string;
  existingInvestor?: InvestorAccount;
  fallbackNoPanHash: string;
  currentSyncPassphrase: string;
  investorPassphraseInput: string;
  minPassphraseLength: number;
  engine: CapitalLedgerEngine;
  rememberController: RememberedPassphraseController;
  onCommitLocalMutation?: () => void;
}): Promise<AppSaveInvestorPanResult> {
  const pan = normalizePan(params.rawPan);
  let maskedPan = params.existingInvestor?.maskedPan ?? "XXXXXXXXXX";
  let panHash = params.existingInvestor?.panHash ?? "";
  let newSyncPassphrase: string | undefined;

  if (pan) {
    if (!isValidPan(pan)) {
      return {
        ok: false,
        error: "PAN must be 5 letters, 4 digits and 1 letter (e.g. ABCPE1234F).",
      };
    }
    if (params.currentSyncPassphrase.length < params.minPassphraseLength) {
      if (params.investorPassphraseInput.length >= params.minPassphraseLength) {
        newSyncPassphrase = params.investorPassphraseInput;
      } else {
        return {
          ok: false,
          error: `Enter a vault passphrase (min ${params.minPassphraseLength} chars) below to save this PAN encrypted in your vault.`,
        };
      }
    }
    maskedPan = maskPan(pan);
    panHash = computePanHash(pan);
  } else if (!params.existingInvestor) {
    panHash = params.fallbackNoPanHash;
  }

  try {
    params.engine.addInvestor({
      ...params.investor,
      maskedPan,
      panHash,
    });
    if (pan) {
      params.engine.setInvestorPan(params.investor.id, pan);
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Could not save investor.",
    };
  }

  params.onCommitLocalMutation?.();
  let remembered = false;
  if (newSyncPassphrase) {
    remembered = await params.rememberController.persistIfEnabled(newSyncPassphrase);
  }
  return {
    ok: true,
    investorId: params.investor.id,
    newSyncPassphrase,
    remembered,
  };
}

export interface AppSetVaultPassphraseResult {
  ok: boolean;
  error?: string;
  remembered?: boolean;
  flushedPendingPanCount?: number;
}

export async function runAppSetVaultPassphraseFlow(params: {
  passphrase: string;
  minPassphraseLength: number;
  pendingV1Pans: Record<string, string>;
  engine: CapitalLedgerEngine;
  rememberController: RememberedPassphraseController;
  onSyncPassphraseReady: (passphrase: string) => void;
  onCommitAndAwaitPersist: () => Promise<void>;
}): Promise<AppSetVaultPassphraseResult> {
  if (params.passphrase.length < params.minPassphraseLength) {
    return {
      ok: false,
      error: `Passphrase must be at least ${params.minPassphraseLength} characters.`,
    };
  }
  params.onSyncPassphraseReady(params.passphrase);
  let flushedPendingPanCount = 0;
  for (const [invId, p] of Object.entries(params.pendingV1Pans)) {
    if (params.engine.investors.has(invId) && isValidPan(p)) {
      params.engine.setInvestorPan(invId, p);
      flushedPendingPanCount++;
    }
  }
  try {
    await params.onCommitAndAwaitPersist();
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Could not persist encrypted vault.",
    };
  }
  const remembered = await params.rememberController.persistIfEnabled(params.passphrase);
  return { ok: true, remembered, flushedPendingPanCount };
}

export interface AppMigrateV1LocalResult {
  ok: boolean;
  error?: string;
  pansSavedNow?: number;
  pendingV1Pans?: Record<string, string>;
  panVault?: PanVault;
  warningsCount?: number;
  migrationResult?: ReturnType<typeof migrateV1ToV2>;
}

export function runAppMigrateV1LocalFlow(params: {
  rawV1: string | null;
  nowIso: string;
  currentSyncPassphrase: string;
  minPassphraseLength: number;
  engine: CapitalLedgerEngine;
  preserveRawV1: (rawV1Preserved: string) => void;
  onClearAllotmentCache: () => void;
}): AppMigrateV1LocalResult {
  if (!params.rawV1) {
    return { ok: false, error: "No v1 data found in this browser." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(params.rawV1);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Could not parse v1 data.",
    };
  }
  let res: ReturnType<typeof migrateV1ToV2>;
  try {
    res = migrateV1ToV2(parsed, params.nowIso);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "v1 migration failed.",
    };
  }
  try {
    params.preserveRawV1(res.rawV1Preserved);
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error && err.message
          ? err.message
          : "Migration stopped: the original v1 backup could not be preserved on this device (browser storage full or unavailable). Nothing was changed. Export your v1 data manually, free some storage, and try again.",
    };
  }
  params.engine.restoreState(res.snapshot);
  params.onClearAllotmentCache();
  const recoveredEntries = Object.entries(res.recoveredPans);
  let pansSavedNow = 0;
  let pendingV1Pans: Record<string, string> | undefined;
  if (recoveredEntries.length > 0 && params.currentSyncPassphrase.length >= params.minPassphraseLength) {
    for (const [invId, p] of recoveredEntries) {
      params.engine.setInvestorPan(invId, p);
      pansSavedNow++;
    }
  } else if (recoveredEntries.length > 0) {
    pendingV1Pans = res.recoveredPans;
  }
  return {
    ok: true,
    pansSavedNow,
    pendingV1Pans,
    warningsCount: res.warnings.length,
    migrationResult: res,
  };
}

/** Hard error for a PAN that already belongs to another investor. Never a confirmable warning. */
export class DuplicatePanError extends Error {
  constructor(ownerName: string) {
    super(duplicatePanMessage(ownerName));
    this.name = "DuplicatePanError";
  }
}

/** Single-PAN validation and save used by App.handleSaveSinglePan and by the checker UI tests. */
export async function runAppSaveSinglePanFlow(params: {
  investorId: string;
  pan: string;
  opts?: { confirmMismatch?: boolean };
  engine: CapitalLedgerEngine;
  getCurrentSyncPassphrase: () => string;
  minPassphraseLength: number;
  /** Resolves true only when the encrypted local save succeeded. */
  onCommitLocalMutation: () => Promise<boolean> | boolean;
  onSaved?: () => void;
  onRollback?: () => void;
}): Promise<void> {
  const { investorId, opts, engine, minPassphraseLength } = params;
  const target = engine.investors.get(investorId);
  const pc = checkPan(params.pan, target?.entityType);
  if (pc.kind !== "valid") {
    throw new Error(pc.kind === "invalid" ? pc.error : "Enter the PAN.");
  }
  const pan = pc.pan;
  // A duplicate can never be saved, so report it before asking the user to confirm a mismatch.
  const clash = findDuplicateInvestorPan(pan, engine.investors.values(), engine.panVault, investorId);
  if (clash) {
    throw new DuplicatePanError(clash.fullName);
  }
  if (pc.mismatchWarning && !opts?.confirmMismatch) {
    // The checker shows this warning with a "Save anyway" button and retries with confirmMismatch.
    throw new Error("PAN_ENTITY_MISMATCH: " + pc.mismatchWarning);
  }
  if (params.getCurrentSyncPassphrase().length < minPassphraseLength) {
    throw new Error("Set a vault passphrase (min " + minPassphraseLength + " chars) before saving PANs.");
  }
  const before = target
    ? { maskedPan: target.maskedPan, panHash: target.panHash, vaultPan: engine.panVault.get(investorId) }
    : null;
  engine.setInvestorPan(investorId, pan);
  let persisted = false;
  try {
    persisted = (await params.onCommitLocalMutation()) === true;
  } catch {
    persisted = false;
  }
  if (!persisted) {
    // Roll the in-memory PAN back so a failed save is not left looking saved, and can be retried.
    const current = engine.investors.get(investorId);
    if (before && current) {
      current.maskedPan = before.maskedPan;
      current.panHash = before.panHash;
      if (before.vaultPan === undefined) engine.removeInvestorPan(investorId);
      else engine.panVault.set(investorId, before.vaultPan);
    }
    params.onRollback?.();
    throw new Error("Could not save the PAN on this device. Nothing was changed. Try again.");
  }
  params.onSaved?.();
}
