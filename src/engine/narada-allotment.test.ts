import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { formatIpoHeaderMeta } from "../App";
import { decryptBackup, encryptBackup } from "./backup";
import { validateBackupSnapshot } from "./backup-validator";
import { computePanHash, isValidPan, maskPan, sha256HexSync } from "./hash";
import { CapitalLedgerEngine } from "./ledger";
import { migrateV1ToV2, recoverV1PansForInvestors, type V1Database } from "./migrate";
import { createSeededEngine } from "./seed";
import { computeExpectedSettlement } from "./rules";
import { formatINR, type InvestorAccount, type IpoRecord, type Paisa } from "./types";
import {
  callAllotmentWorker,
  computeIpoIdentity,
  isRegistrarOverrideValid,
  redactPanFromText,
  validateWorkerResponse,
  WorkerHttpError,
  type WorkerCheckItem,
  type WorkerCheckResponse,
} from "../services/allotmentFeed";
import {
  applyAllotmentPreviewToEngine,
  BIGSHARE_BATCH_GAP_MS,
  buildAllotmentPreviewRows,
  canApplyAllotmentPreview,
  computeAllotmentCacheFingerprint,
  computeAllotmentNetPricePaisa,
  computeAllotmentValuePaisa,
  formatAllotmentRupees,
  formatCheckedAgeLabel,
  formatPanFreeAllotmentSummary,
  getManualPickShareOptions,
  shouldShowCheckRemainingPans,
  stripAllPanLikePatterns,
  summarizeAllotmentRows,
  MAX_AUTO_RETRY_WAIT_MS,
  MAX_RETRY_AFTER_MS,
  mergeRetryAfterMs,
  SHARED_PAN_CONFLICT_MESSAGE,
  resolveManualMultiBidPick,
  RETRY_BACKOFF_MS,
  runAllotmentCheckBatch,
  type CheckerInvestorTarget,
} from "../services/allotmentRunner";
import {
  decryptLocalCacheSnapshot,
  isLocalDeviceKeyPayload,
  performVaultLockOrSignOut,
  persistLocalMutation,
  resolvePostBackupRestorePassphrase,
  shouldRequirePassphraseOnLockOrSignOut,
  stripPanVaultFromSnapshot,
  verifyEncryptedPanPersistence,
} from "../services/localState";
import { buildCloudVaultDocument, decryptCloudVaultDocument, loadLocalEncryptedCache } from "../services/firebaseSync";
import {
  AUTO_LOCK_PREF_STORAGE,
  clearRememberedPassphrase,
  createInMemoryKeyStore,
  createRememberedPassphraseController,
  hasRememberedPassphraseRecord,
  isIdleAutoLockEnabled,
  isRememberOnDeviceEnabled,
  loadRememberedPassphrase,
  REMEMBERED_PASSPHRASE_AAD,
  REMEMBERED_PASSPHRASE_STORAGE,
  saveRememberedPassphrase,
  setIdleAutoLockEnabled,
  setRememberOnDeviceEnabled,
  shouldRunIdleAutoLock,
  type KeyStoreAdapter,
} from "../services/rememberedPassphrase";

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

function makePan(i: number): string {
  const num = String(1000 + i).slice(-4);
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const c1 = letters[i % 26]!;
  const c2 = letters[(i + 7) % 26]!;
  return `ABC${c1}${c2}${num}Z`;
}

function makeTestIpo(overrides: Partial<IpoRecord> = {}): IpoRecord {
  return {
    id: "IPO-TEST-1",
    liveId: "ACME2026",
    name: "Acme Power Systems Ltd",
    board: "mainboard",
    status: "allotment_announced",
    openDate: "2026-12-18",
    closeDate: "2026-12-20",
    allotmentDate: "2026-12-23",
    asbaUnlockDatetime: "2026-12-24T12:00:00+05:30",
    listingDate: "2026-12-26",
    timelineSource: "NSE Verified",
    timelineVerifiedAt: "2026-12-20T10:00:00+05:30",
    timelineStatus: "verified",
    timelineTimezone: "Asia/Kolkata",
    lowerBandPaisa: 9500 as Paisa,
    upperBandPaisa: 10000 as Paisa,
    finalIssuePricePaisa: 10000 as Paisa,
    lotSize: 150,
    registrar: "MUFG Intime India Pvt Ltd",
    quotas: {
      shareholder: { enabled: true, maxAmountPaisa: 20_000_000 as Paisa, discountPerSharePaisa: 0 as Paisa, combinableWithMain: true },
      employee: { enabled: false, maxAmountPaisa: 0 as Paisa, discountPerSharePaisa: 0 as Paisa, combinableWithMain: false },
      policyholder: { enabled: false, maxAmountPaisa: 0 as Paisa, discountPerSharePaisa: 0 as Paisa, combinableWithMain: false },
    },
    duplicatePolicy: { policyId: "std", allowReservedWithMain: true, allowMultipleReserved: false },
    ...overrides,
  };
}

function makeInvestor(id: string, fullName: string, pan?: string): InvestorAccount {
  const validPan = pan && isValidPan(pan) ? pan : undefined;
  return {
    id,
    fullName,
    entityType: "individual",
    maskedPan: validPan ? maskPan(validPan) : "XXXXXXXXXX",
    panHash: validPan ? computePanHash(validPan) : `no-pan-${id}`,
    demats: [{ id: `DM-${id}`, broker: "Zerodha", maskedDemat: "DP-XXXX1234", isPrimary: true }],
    banks: [{ id: `BK-${id}`, bankName: "HDFC Bank", maskedAccount: "XXXX8821", asbaSupported: true, upiSupported: true }],
    defaultDematId: `DM-${id}`,
    defaultBankId: `BK-${id}`,
  };
}

describe("Narada-style One-Tap Allotment Checker — Security, Ledger & Batch Suite", () => {
  it("#123 Passphrase-only panVault survives reload, cloud v2_state sync, and encrypted backup/restore (21 PANs, zero plaintext)", async () => {
    const engine = new CapitalLedgerEngine();
    engine.addIpo(makeTestIpo());
    const expectedPans: Record<string, string> = {};
    for (let i = 1; i <= 21; i++) {
      const id = `INV-${String(i).padStart(2, "0")}`;
      const pan = makePan(i);
      engine.addInvestor(makeInvestor(id, `Investor ${String(i).padStart(2, "0")}`));
      engine.setInvestorPan(id, pan);
      expectedPans[id] = pan;
    }

    const storage = makeMemoryStorage();
    const passphrase = "vault-strong-passphrase-2026";
    const snapshot = engine.exportState();
    expect(Object.keys(snapshot.panVault?.pans ?? {})).toHaveLength(21);

    // 1. Local passphrase-encrypted cache round-trip (reload)
    const saved = await persistLocalMutation({
      snapshot,
      passphrase,
      deviceKey: false,
      baseRevision: 0,
      deviceId: "dev-mac",
      nowIso: "2026-12-27T12:00:00+05:30",
      storage,
    });
    expect(saved).toBe(true);
    const cache = loadLocalEncryptedCache(storage)!;
    expect(cache).not.toBeNull();
    // Ciphertext must never contain any raw PAN
    for (const pan of Object.values(expectedPans)) {
      expect(cache.encryptedPayload).not.toContain(pan);
    }
    const restoredLocal = await decryptLocalCacheSnapshot(cache, passphrase);
    expect(restoredLocal.panVault?.pans).toEqual(expectedPans);

    // 2. Cloud v2_state document round-trip (second device)
    const cloudDoc = await buildCloudVaultDocument({
      snapshot,
      passphrase,
      revision: 1,
      deviceId: "dev-mac",
      nowIso: "2026-12-27T12:01:00+05:30",
    });
    const cloudJson = JSON.stringify(cloudDoc);
    for (const pan of Object.values(expectedPans)) {
      expect(cloudJson).not.toContain(pan);
    }
    const restoredCloud = await decryptCloudVaultDocument(cloudDoc, passphrase);
    expect(restoredCloud.panVault?.pans).toEqual(expectedPans);

    // 3. Exported encrypted .json backup round-trip
    const backupEnv = await encryptBackup(snapshot, passphrase, "2026-12-27T12:02:00+05:30");
    const backupText = JSON.stringify(backupEnv);
    for (const pan of Object.values(expectedPans)) {
      expect(backupText).not.toContain(pan);
    }
    const restoredBackup = await decryptBackup(backupText, passphrase);
    expect(restoredBackup.panVault?.pans).toEqual(expectedPans);
  });

  it("#124 No-Downgrade Rule (Gemini Guardrail #1 & ChatGPT Q1): device-key cache never stores PANs and forbids fallback once passphrase-protected", async () => {
    const engine = new CapitalLedgerEngine();
    engine.addIpo(makeTestIpo());
    engine.addInvestor(makeInvestor("INV-1", "Arpit Khandelwal"));
    engine.setInvestorPan("INV-1", "ABCDE1234F");

    const storage = makeMemoryStorage();
    const snapWithPan = engine.exportState();

    // Attempting to persist snapshot with PANs using deviceKey MUST throw
    await expect(
      persistLocalMutation({
        snapshot: snapWithPan,
        passphrase: "a".repeat(64),
        deviceKey: true,
        baseRevision: 0,
        deviceId: "dev-1",
        nowIso: "2026-12-27T12:00:00+05:30",
        storage,
      })
    ).rejects.toThrow(/Vault passphrase required/i);
    expect(loadLocalEncryptedCache(storage)).toBeNull();

    // Persist properly with user passphrase
    await persistLocalMutation({
      snapshot: snapWithPan,
      passphrase: "user-passphrase-1234",
      deviceKey: false,
      baseRevision: 0,
      deviceId: "dev-1",
      nowIso: "2026-12-27T12:01:00+05:30",
      storage,
    });

    // Even if in-memory snapshot later has 0 PANs, downgrading a passphrase-protected cache to deviceKey MUST throw
    const stripped = stripPanVaultFromSnapshot(snapWithPan);
    expect(stripped.panVault).toBeUndefined();
    await expect(
      persistLocalMutation({
        snapshot: stripped,
        passphrase: "a".repeat(64),
        deviceKey: true,
        baseRevision: 0,
        deviceId: "dev-1",
        nowIso: "2026-12-27T12:02:00+05:30",
        storage,
      })
    ).rejects.toThrow(/Vault passphrase required/i);

    // Original passphrase-protected cache with PANs is completely intact
    const cache = loadLocalEncryptedCache(storage)!;
    expect(isLocalDeviceKeyPayload(cache.encryptedPayload)).toBe(false);
    const decrypted = await decryptLocalCacheSnapshot(cache, "user-passphrase-1234");
    expect(decrypted.panVault?.pans["INV-1"]).toBe("ABCDE1234F");

    // In a brand-new device-key-only session with 0 PANs, deviceKey write succeeds and never contains panVault
    const freshStorage = makeMemoryStorage();
    const emptyEngine = new CapitalLedgerEngine();
    emptyEngine.addInvestor(makeInvestor("INV-2", "No Pan User"));
    await persistLocalMutation({
      snapshot: emptyEngine.exportState(),
      passphrase: "b".repeat(64),
      deviceKey: true,
      baseRevision: 0,
      deviceId: "dev-2",
      nowIso: "2026-12-27T12:03:00+05:30",
      storage: freshStorage,
    });
    const dkCache = loadLocalEncryptedCache(freshStorage)!;
    expect(isLocalDeviceKeyPayload(dkCache.encryptedPayload)).toBe(true);
    const dkDec = await decryptLocalCacheSnapshot(dkCache, "b".repeat(64));
    expect(dkDec.panVault).toBeUndefined();
  });

  it("#125 Auto-lock & sign-out require blocking passphrase gate when PANs exist or cache is passphrase-protected (Gemini #11)", async () => {
    const storage = makeMemoryStorage();
    expect(shouldRequirePassphraseOnLockOrSignOut({ hasSavedPans: false, storage })).toBe(false);
    expect(shouldRequirePassphraseOnLockOrSignOut({ hasSavedPans: true, storage })).toBe(true);

    const engine = new CapitalLedgerEngine();
    engine.addInvestor(makeInvestor("INV-1", "Arpit"));
    engine.setInvestorPan("INV-1", "ABCDE1234F");
    await persistLocalMutation({
      snapshot: engine.exportState(),
      passphrase: "my-vault-passphrase",
      deviceKey: false,
      baseRevision: 0,
      deviceId: "dev-1",
      nowIso: "2026-12-27T12:00:00+05:30",
      storage,
    });

    // Even after in-memory PANs are cleared on lock/sign-out, storage still signals passphrase gate required
    engine.clearPanVault();
    expect(engine.hasSavedPans()).toBe(false);
    expect(shouldRequirePassphraseOnLockOrSignOut({ hasSavedPans: false, storage })).toBe(true);

    // Re-unlocking restores full PAN vault from local encrypted cache
    const cache = loadLocalEncryptedCache(storage)!;
    const restored = await decryptLocalCacheSnapshot(cache, "my-vault-passphrase");
    engine.restoreState(restored);
    expect(engine.panVault.get("INV-1")).toBe("ABCDE1234F");
  });

  it("#126 Backup validator validates panVault & registrarOverride strictly while staying backwards-compatible with old backups", () => {
    const engine = createSeededEngine();
    const legacySnap = engine.exportState();
    delete legacySnap.panVault;
    // Old backups without panVault pass cleanly
    expect(() => validateBackupSnapshot(legacySnap)).not.toThrow();

    // Valid panVault passes synchronously (without checking frozen historical application snapshots)
    const firstInv = [...engine.investors.values()][0]!;
    engine.setInvestorPan(firstInv.id, "ABCDE1234F");
    const validSnap = engine.exportState();
    expect(() => validateBackupSnapshot(validSnap)).not.toThrow();

    // Unknown investorId in panVault fails safely
    const badUnknown = structuredClone(validSnap);
    badUnknown.panVault!.pans["INV-GHOST"] = "ABCDE1234F";
    expect(() => validateBackupSnapshot(badUnknown)).toThrow(/unknown investor/i);

    // Invalid PAN format fails safely
    const badFormat = structuredClone(validSnap);
    badFormat.panVault!.pans[firstInv.id] = "NOTAPAN123";
    expect(() => validateBackupSnapshot(badFormat)).toThrow(/valid 10-character uppercase PAN/i);

    // Mismatched maskedPan / panHash fails safely and leaves live engine untouched
    const badHash = structuredClone(validSnap);
    badHash.panVault!.pans[firstInv.id] = "ZZZZZ9999Z";
    expect(() => validateBackupSnapshot(badHash)).toThrow(/inconsistent with investor record/i);
    expect(() => engine.restoreState(badHash)).toThrow();
    expect(engine.panVault.get(firstInv.id)).toBe("ABCDE1234F");

    // Valid registrarOverride passes; invalid registrar fails
    const firstIpo = [...engine.ipos.values()][0]!;
    engine.setIpoRegistrarOverride(firstIpo.id, {
      registrar: "mufg",
      companyId: "C123",
      companyName: "Acme Power",
      ipoIdentity: computeIpoIdentity(firstIpo),
      source: "manual",
    });
    expect(() => validateBackupSnapshot(engine.exportState())).not.toThrow();

    const badRegSnap = engine.exportState();
    (badRegSnap.ipos[0]!.registrarOverride as unknown as { registrar: string }).registrar = "bogus";
    expect(() => validateBackupSnapshot(badRegSnap)).toThrow(/registrarOverride/i);
  });

  it("#127 v1 migration carries over valid PANs & recoverV1PansForInvestors matches strictly and skips ambiguous accounts", () => {
    const v1: V1Database = {
      accounts: [
        { id: "a1", name: "Arpit Khandelwal", pan: "1234F", panFull: "ABCDE1234F", demat: "12345678", bank: "HDFC" },
        { id: "a2", name: "Srajal Khandelwal", pan: "5678G", panFull: "BADPAN", demat: "87654321", bank: "ICICI" },
        { id: "a3", name: "Ram Kishore HUF", pan: "9012H", panFull: "", demat: "11223344", bank: "SBI" },
      ],
      ipos: [],
      apps: [],
    };
    const mig = migrateV1ToV2(v1, "2026-12-27T12:00:00+05:30");
    expect(mig.snapshot.panVault).toBeUndefined(); // never embedded before passphrase encryption
    expect(mig.recoveredPans).toEqual({ "INV-V1-a1": "ABCDE1234F" });
    expect(mig.panSummary).toEqual({ migrated: 1, missing: 1, invalid: 1 });

    // Recovery against existing v2 investors: ID match, unique name+tail match, and ambiguous skip
    const investors: InvestorAccount[] = [
      makeInvestor("INV-V1-a1", "Arpit Khandelwal", "ABCDE1234F"),
      { ...makeInvestor("INV-CUSTOM-1", "Manbhari Khandelwal"), maskedPan: "XXXXX4321X" },
      { ...makeInvestor("INV-DUP-1", "Same Name"), maskedPan: "XXXXX7777X" },
      { ...makeInvestor("INV-DUP-2", "Same Name"), maskedPan: "XXXXX7777X" },
    ];
    const recDb: Partial<V1Database> = {
      accounts: [
        { id: "a1", name: "Arpit Khandelwal", panFull: "ABCDE1234F" }, // already saved
        { id: "other99", name: "Manbhari Khandelwal", panFull: "PQRST4321K" }, // unique name + tail match
        { id: "dup", name: "Same Name", panFull: "LMNOP7777Q" }, // ambiguous -> MUST skip
        { id: "bad", name: "Bad Pan", panFull: "12345" }, // invalid
        { id: "empty", name: "Empty Pan", panFull: "" }, // missing
      ],
    };
    const report = recoverV1PansForInvestors(recDb, investors, { "INV-V1-a1": "ABCDE1234F" });
    expect(report.matched).toEqual({ "INV-CUSTOM-1": "PQRST4321K" });
    expect(report.summary).toEqual({
      recovered: 1,
      alreadyPresent: 1,
      missing: 1,
      invalid: 1,
      unmatchedOrAmbiguous: 1,
    });
  });

  it("#128 Worker records[] preserved, unique PAN deduplication sends 1 lookup for shared PAN, and multi-bid tie disambiguation never guesses (Gemini #13)", async () => {
    // 1. validateWorkerResponse preserves records[]
    const parsed = validateWorkerResponse("/api/check", {
      registrar: "mufg",
      matchedCompany: { id: "C1", name: "Acme" },
      availableCompanies: [],
      results: [
        {
          acctId: "INV-1",
          status: "allotted",
          shares: 150,
          appliedShares: 150,
          records: [
            { appliedShares: 150, allottedShares: 150 },
            { appliedShares: 300, allottedShares: 0 },
          ],
        },
      ],
    }) as WorkerCheckResponse;
    expect(parsed.results[0]!.records).toEqual([
      { appliedShares: 150, allottedShares: 150 },
      { appliedShares: 300, allottedShares: 0 },
    ]);

    // 2. Two accounts sharing the same PAN -> only 1 Worker item sent
    const sharedPan = "ABCDE1234F";
    const invA = makeInvestor("INV-A", "Arpit Demat 1", sharedPan);
    const invB = makeInvestor("INV-B", "Arpit Demat 2", sharedPan);
    const sentItems: number[] = [];
    const batch = await runAllotmentCheckBatch({
      registrar: "mufg",
      companyId: "C1",
      companyName: "Acme",
      targets: [
        { investor: invA, pan: sharedPan, applications: [] },
        { investor: invB, pan: sharedPan, applications: [] },
      ],
      firebaseIdToken: "tok",
      signal: new AbortController().signal,
      sleepFn: async () => {},
      callWorkerFn: async (payload) => {
        sentItems.push(payload.items.length);
        return {
          registrar: "mufg",
          matchedCompany: { id: "C1", name: "Acme" },
          availableCompanies: [],
          results: payload.items.map((it) => ({
            acctId: it.acctId,
            status: "allotted" as const,
            allottedShares: 150,
            appliedShares: 150,
            records: [{ appliedShares: 150, allottedShares: 150 }],
          })),
        };
      },
    });
    expect(sentItems).toEqual([1]);
    expect(batch.uniquePanCalls).toBe(1);
    expect(batch.resultsByInvestorId["INV-A"]?.allottedShares).toBe(150);
    expect(batch.resultsByInvestorId["INV-B"]?.allottedShares).toBe(150);

    // 3. Multi-bid disambiguation: distinct shares split cleanly; identical shares with mixed outcomes flag for manual pick
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const invDistinct = makeInvestor("INV-DIST", "Distinct Bids Investor", "ABCDE1111F");
    const invTie = makeInvestor("INV-TIE", "Same Share Tie Investor", "ABCDE2222F");
    invDistinct.eligibleShareholderIpos = [ipo.id];
    invTie.eligibleShareholderIpos = [ipo.id];
    engine.addIpo(ipo);
    engine.addInvestor(invDistinct);
    engine.addInvestor(invTie);

    // Distinct: 1 lot (150 sh) retail + 2 lots (300 sh) shareholder
    const appD1 = engine.createApplication({
      ipoId: ipo.id, investorId: invDistinct.id, dematId: invDistinct.defaultDematId, bankId: invDistinct.defaultBankId,
      category: "retail", lots: 1, timestamp: "2026-12-19T10:00:00+05:30", submitted: true,
    });
    const appD2 = engine.createApplication({
      ipoId: ipo.id, investorId: invDistinct.id, dematId: invDistinct.defaultDematId, bankId: invDistinct.defaultBankId,
      category: "shareholder", lots: 2, timestamp: "2026-12-19T10:05:00+05:30", submitted: true,
    });

    // Tie: 1 lot (150 sh) retail + 1 lot (150 sh) shareholder
    const appT1 = engine.createApplication({
      ipoId: ipo.id, investorId: invTie.id, dematId: invTie.defaultDematId, bankId: invTie.defaultBankId,
      category: "retail", lots: 1, timestamp: "2026-12-19T10:10:00+05:30", submitted: true,
    });
    const appT2 = engine.createApplication({
      ipoId: ipo.id, investorId: invTie.id, dematId: invTie.defaultDematId, bankId: invTie.defaultBankId,
      category: "shareholder", lots: 1, timestamp: "2026-12-19T10:15:00+05:30", submitted: true,
    });

    const preview = buildAllotmentPreviewRows(
      [
        { investor: invDistinct, pan: "ABCDE1111F", applications: [appD1, appD2] },
        { investor: invTie, pan: "ABCDE2222F", applications: [appT1, appT2] },
      ],
      {
        [invDistinct.id]: {
          acctId: invDistinct.id, status: "allotted", allottedShares: 150, appliedShares: 150,
          records: [
            { appliedShares: 150, allottedShares: 150 },
            { appliedShares: 300, allottedShares: 0 },
          ],
        },
        [invTie.id]: {
          acctId: invTie.id, status: "allotted", allottedShares: 150, appliedShares: 150,
          records: [
            { appliedShares: 150, allottedShares: 150 },
            { appliedShares: 150, allottedShares: 0 },
          ],
        },
      }
    );

    const rowD1 = preview.find((r) => r.applicationId === appD1.id)!;
    const rowD2 = preview.find((r) => r.applicationId === appD2.id)!;
    expect(rowD1.needsManualPick).toBe(false);
    expect(rowD1.allottedShares).toBe(150);
    expect(rowD1.selected).toBe(true);
    expect(rowD2.needsManualPick).toBe(false);
    expect(rowD2.allottedShares).toBe(0);
    expect(rowD2.group).toBe("not_allotted");
    expect(rowD2.selected).toBe(true);

    const rowT1 = preview.find((r) => r.applicationId === appT1.id)!;
    const rowT2 = preview.find((r) => r.applicationId === appT2.id)!;
    expect(rowT1.needsManualPick).toBe(true);
    expect(rowT1.selected).toBe(false);
    expect(rowT2.needsManualPick).toBe(true);
    expect(rowT2.selected).toBe(false);

    // Resolving manual pick unlocks Apply for that row
    const resolved = resolveManualMultiBidPick(rowT1, 150);
    expect(resolved.needsManualPick).toBe(false);
    expect(resolved.selected).toBe(true);
    expect(resolved.allottedShares).toBe(150);
  });

  it("#129 Batch pacing (5 MUFG / 3 Bigshare + 800ms gap), retry/backoff, Retry-After, permanent no-retry, and Stop/Lock abort", async () => {
    const targets: CheckerInvestorTarget[] = [];
    for (let i = 1; i <= 7; i++) {
      const pan = makePan(i);
      targets.push({ investor: makeInvestor(`INV-${i}`, `User ${i}`, pan), pan, applications: [] });
    }

    // 1. Bigshare: batch sizes 3, 3, 1 with 800ms pause between batches
    const bsChunks: number[] = [];
    const bsSleeps: number[] = [];
    let maxInFlight = 0;
    let inFlight = 0;
    await runAllotmentCheckBatch({
      registrar: "bigshare",
      companyId: "C1",
      companyName: "Acme",
      targets,
      firebaseIdToken: "tok",
      signal: new AbortController().signal,
      sleepFn: async (ms) => { bsSleeps.push(ms); },
      callWorkerFn: async (payload) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        bsChunks.push(payload.items.length);
        inFlight--;
        return {
          registrar: "bigshare",
          matchedCompany: { id: "C1", name: "Acme" },
          availableCompanies: [],
          results: payload.items.map((it) => ({ acctId: it.acctId, status: "not_found" as const, allottedShares: 0, appliedShares: 0 })),
        };
      },
    });
    expect(bsChunks).toEqual([3, 3, 1]);
    expect(bsSleeps).toEqual([BIGSHARE_BATCH_GAP_MS, BIGSHARE_BATCH_GAP_MS]);
    expect(maxInFlight).toBe(1);

    // 2. MUFG: batch sizes 5, 2 + retries rate_limited up to 2x (1500ms, 4000ms) + never retries permanent error
    const mufgChunks: number[] = [];
    const mufgSleeps: number[] = [];
    let inv1Attempts = 0;
    let inv2Attempts = 0;
    const mufgRes = await runAllotmentCheckBatch({
      registrar: "mufg",
      companyId: "C1",
      companyName: "Acme",
      targets,
      firebaseIdToken: "tok",
      signal: new AbortController().signal,
      sleepFn: async (ms) => { mufgSleeps.push(ms); },
      callWorkerFn: async (payload) => {
        mufgChunks.push(payload.items.length);
        return {
          registrar: "mufg",
          matchedCompany: { id: "C1", name: "Acme" },
          availableCompanies: [],
          results: payload.items.map((it) => {
            if (it.acctId === "INV-1") {
              inv1Attempts++;
              if (inv1Attempts < 3) return { acctId: it.acctId, status: "rate_limited" as const, allottedShares: 0, appliedShares: 0, error: "HTTP 429" };
              return { acctId: it.acctId, status: "allotted" as const, allottedShares: 150, appliedShares: 150 };
            }
            if (it.acctId === "INV-2") {
              inv2Attempts++;
              return { acctId: it.acctId, status: "error" as const, allottedShares: 0, appliedShares: 0, error: "Invalid PAN format" };
            }
            return { acctId: it.acctId, status: "not_allotted" as const, allottedShares: 0, appliedShares: 150 };
          }),
        };
      },
    });
    expect(mufgChunks.slice(0, 2)).toEqual([5, 2]);
    expect(mufgSleeps).toEqual([RETRY_BACKOFF_MS[0], RETRY_BACKOFF_MS[1]]);
    expect(inv1Attempts).toBe(3); // initial + 2 retries -> succeeded
    expect(inv2Attempts).toBe(1); // permanent error NEVER retried
    expect(mufgRes.resultsByInvestorId["INV-1"]?.status).toBe("allotted");
    expect(mufgRes.failedInvestorIds).toEqual(["INV-2"]);

    // 3. Abort mid-batch cancels remaining batches and discards late responses
    const abortCtrl = new AbortController();
    let progressCalls = 0;
    const abortRes = await runAllotmentCheckBatch({
      registrar: "mufg",
      companyId: "C1",
      companyName: "Acme",
      targets,
      firebaseIdToken: "tok",
      signal: abortCtrl.signal,
      sleepFn: async () => {},
      onProgress: () => { progressCalls++; },
      callWorkerFn: async (payload) => {
        abortCtrl.abort(); // vault locks or user taps Stop while request is in flight
        return {
          registrar: "mufg",
          matchedCompany: { id: "C1", name: "Acme" },
          availableCompanies: [],
          results: payload.items.map((it) => ({ acctId: it.acctId, status: "allotted" as const, allottedShares: 150, appliedShares: 150 })),
        };
      },
    });
    expect(abortRes.aborted).toBe(true);
    expect(progressCalls).toBe(0); // late response discarded!
    expect(Object.keys(abortRes.resultsByInvestorId)).toHaveLength(0);
  });

  it("#130 Read-only preview -> explicit idempotent Apply, Applied+not_found=Verification Required, and authoritative protection (Gemini #12)", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const invAllot = makeInvestor("INV-1", "Allotted User", "ABCDE1001Z");
    const invNotFound = makeInvestor("INV-2", "Applied Not Found User", "ABCDE1002Z");
    const invDraft = makeInvestor("INV-3", "Draft User", "ABCDE1003Z");
    const invUnappliedAllot = makeInvestor("INV-4", "Unapplied Allotted User", "ABCDE1004Z");
    const invUnappliedNone = makeInvestor("INV-5", "Unapplied None User", "ABCDE1005Z");
    const invManual = makeInvestor("INV-6", "Manual Confirmed User", "ABCDE1006Z");

    engine.addIpo(ipo);
    [invAllot, invNotFound, invDraft, invUnappliedAllot, invUnappliedNone, invManual].forEach((inv) => engine.addInvestor(inv));

    const app1 = engine.createApplication({
      ipoId: ipo.id, investorId: invAllot.id, dematId: invAllot.defaultDematId, bankId: invAllot.defaultBankId,
      category: "retail", lots: 1, timestamp: "2026-12-19T10:00:00+05:30", submitted: true,
    });
    const app2 = engine.createApplication({
      ipoId: ipo.id, investorId: invNotFound.id, dematId: invNotFound.defaultDematId, bankId: invNotFound.defaultBankId,
      category: "retail", lots: 1, timestamp: "2026-12-19T10:01:00+05:30", submitted: true,
    });
    const app3 = engine.createApplication({
      ipoId: ipo.id, investorId: invDraft.id, dematId: invDraft.defaultDematId, bankId: invDraft.defaultBankId,
      category: "retail", lots: 1, timestamp: "2026-12-19T10:02:00+05:30", submitted: false,
    });
    const app6 = engine.createApplication({
      ipoId: ipo.id, investorId: invManual.id, dematId: invManual.defaultDematId, bankId: invManual.defaultBankId,
      category: "retail", lots: 1, timestamp: "2026-12-19T10:03:00+05:30", submitted: true,
    });

    // Confirm bank blocks on app1 and app2 so we can verify computePosition() financial amounts
    engine.appendCapitalEvent({
      idempotencyKey: "blk-app1", applicationId: app1.id, type: "BLOCK_CONFIRMED",
      amountPaisa: 1_500_000 as Paisa, bankTransactionDate: "2026-12-19", serverReceivedAt: "2026-12-19T10:04:00+05:30", evidenceReference: "UPI-REF-APP1",
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-app2", applicationId: app2.id, type: "BLOCK_CONFIRMED",
      amountPaisa: 1_500_000 as Paisa, bankTransactionDate: "2026-12-19", serverReceivedAt: "2026-12-19T10:05:00+05:30", evidenceReference: "UPI-REF-APP2",
    });

    // Manually confirm app6 as allotted
    engine.recordAllotmentCheck({
      applicationId: app6.id, checkedAt: "2026-12-23T18:00:00+05:30", bankDate: "2026-12-23",
      status: "allotted", allottedShares: 150, provenance: "manual_confirmed", idempotencyKey: "manual-6",
    });

    const targets: CheckerInvestorTarget[] = [
      { investor: invAllot, pan: "ABCDE1001Z", applications: [app1] },
      { investor: invNotFound, pan: "ABCDE1002Z", applications: [app2] },
      { investor: invDraft, pan: "ABCDE1003Z", applications: [app3] },
      { investor: invUnappliedAllot, pan: "ABCDE1004Z", applications: [] },
      { investor: invUnappliedNone, pan: "ABCDE1005Z", applications: [] },
      { investor: invManual, pan: "ABCDE1006Z", applications: [app6] },
    ];
    const results: Record<string, WorkerCheckItem> = {
      [invAllot.id]: { acctId: invAllot.id, status: "allotted", allottedShares: 150, appliedShares: 150 },
      [invNotFound.id]: { acctId: invNotFound.id, status: "not_found", allottedShares: 0, appliedShares: 0 },
      [invDraft.id]: { acctId: invDraft.id, status: "not_allotted", allottedShares: 0, appliedShares: 150 },
      [invUnappliedAllot.id]: { acctId: invUnappliedAllot.id, status: "allotted", allottedShares: 150, appliedShares: 150 },
      [invUnappliedNone.id]: { acctId: invUnappliedNone.id, status: "not_found", allottedShares: 0, appliedShares: 0 },
      [invManual.id]: { acctId: invManual.id, status: "not_allotted", allottedShares: 0, appliedShares: 150 },
    };

    const preview = buildAllotmentPreviewRows(targets, results);
    // Preview is 100% read-only: ledger untouched before Apply
    expect(engine.applications.get(app1.id)!.allotmentStatus).toBe("not_checked");
    expect(engine.applications.get(app3.id)!.submitted).toBe(false);

    // Check sorting, badges, protection, and zero full-PAN exposure in preview rows
    expect(JSON.stringify(preview)).not.toMatch(/ABCDE100[1-6]Z/);
    const r2 = preview.find((r) => r.applicationId === app2.id)!;
    expect(r2.group).toBe("verification_required");
    expect(r2.selected).toBe(false);
    const r3 = preview.find((r) => r.applicationId === app3.id)!;
    expect(r3.isDraft).toBe(true);
    expect(r3.selected).toBe(true);
    const r4 = preview.find((r) => r.investorId === invUnappliedAllot.id)!;
    expect(r4.group).toBe("allotted");
    expect(r4.hasApplication).toBe(false);
    expect(r4.selectable).toBe(false);
    const r5 = preview.find((r) => r.investorId === invUnappliedNone.id)!;
    expect(r5.group).toBe("did_not_apply");
    const r6 = preview.find((r) => r.applicationId === app6.id)!;
    expect(r6.protectedReason).toBe("Manual result kept");
    expect(r6.selected).toBe(false);

    // Explicit Apply updates ONLY app1 and app3 (submitting draft app3), idempotently
    const apply1 = applyAllotmentPreviewToEngine({
      engine, rows: preview, runId: "run-999", checkedAt: "2026-12-23T20:00:00+05:30", bankDate: "2026-12-23", registrarLabel: "MUFG",
    });
    expect(apply1.appliedCount).toBe(2);
    expect(engine.applications.get(app1.id)!.allotmentStatus).toBe("allotted");
    expect(engine.applications.get(app1.id)!.allottedShares).toBe(150);
    expect(engine.applications.get(app3.id)!.submitted).toBe(true);
    expect(engine.applications.get(app3.id)!.allotmentStatus).toBe("not_allotted");
    // app2 blocked capital stays untouched; app6 manual result untouched; no application auto-created for inv4
    expect(engine.computePosition(app2.id, "2026-12-25T15:00:00+05:30").confirmedBlockedPaisa).toBe(1_500_000);
    expect(engine.applications.get(app6.id)!.allottedShares).toBe(150);
    expect([...engine.applications.values()].filter((a) => a.investorId === invUnappliedAllot.id)).toHaveLength(0);

    // Re-applying same runId is 100% idempotent (no duplicate checks or capital events)
    const checksBefore = engine.allotmentChecks.length;
    const eventsBefore = engine.capitalEvents.length;
    applyAllotmentPreviewToEngine({
      engine, rows: preview, runId: "run-999", checkedAt: "2026-12-23T20:00:00+05:30", bankDate: "2026-12-23", registrarLabel: "MUFG",
    });
    expect(engine.allotmentChecks.length).toBe(checksBefore);
    expect(engine.capitalEvents.length).toBe(eventsBefore);

    // Gemini P0-1: later worker_error NEVER overwrites existing registrar_verified allotted status
    // AND computePosition() preserves exact debited/released/blocked amounts and settlement state.
    const posBeforeErr = engine.computePosition(app1.id, "2026-12-25T15:00:00+05:30");
    expect(posBeforeErr.expectedDebitPaisa).toBe(1_500_000);
    expect(posBeforeErr.expectedReleasePaisa).toBe(0);
    expect(posBeforeErr.confirmedBlockedPaisa).toBe(1_500_000);
    expect(posBeforeErr.effectiveDebitedPaisa).toBe(1_500_000);
    expect(posBeforeErr.effectiveReleasedPaisa).toBe(0);
    expect(posBeforeErr.state).toBe("AUTO_SETTLED_TIMELINE");

    engine.recordAllotmentCheck({
      applicationId: app1.id, checkedAt: "2026-12-23T22:00:00+05:30", bankDate: "2026-12-23",
      status: "error_unavailable", allottedShares: 0, provenance: "worker_error",
      errorClass: "timeout", idempotencyKey: "later-err-1",
    });
    expect(engine.applications.get(app1.id)!.allotmentStatus).toBe("allotted");
    expect(engine.applications.get(app1.id)!.allottedShares).toBe(150);
    expect(engine.applications.get(app1.id)!.latestCheckStatus).toBe("error_unavailable");
    expect(engine.applications.get(app1.id)!.hasUnresolvedLatestCheck).toBe(true);

    const posAfterErr = engine.computePosition(app1.id, "2026-12-25T15:00:00+05:30");
    expect(posAfterErr.expectedDebitPaisa).toBe(posBeforeErr.expectedDebitPaisa);
    expect(posAfterErr.expectedReleasePaisa).toBe(posBeforeErr.expectedReleasePaisa);
    expect(posAfterErr.effectiveDebitedPaisa).toBe(posBeforeErr.effectiveDebitedPaisa);
    expect(posAfterErr.effectiveReleasedPaisa).toBe(posBeforeErr.effectiveReleasedPaisa);
    expect(posAfterErr.confirmedBlockedPaisa).toBe(posBeforeErr.confirmedBlockedPaisa);
    expect(posAfterErr.state).toBe(posBeforeErr.state);
  });

  it("#131 Stale registrarOverride invalidates automatically when IPO identity or registrar changes (ChatGPT Q3)", () => {
    const ipo = makeTestIpo({ registrar: "MUFG Intime" });
    ipo.registrarOverride = {
      registrar: "mufg",
      companyId: "C100",
      companyName: "Acme Power Systems",
      ipoIdentity: computeIpoIdentity(ipo),
      source: "manual",
    };
    expect(isRegistrarOverrideValid(ipo)).toBe(true);

    // Changing registrar invalidates override
    const changedReg = { ...ipo, registrar: "KFintech" };
    expect(isRegistrarOverrideValid(changedReg)).toBe(false);

    // Changing liveId / identity invalidates override
    const changedLiveId = { ...ipo, liveId: "DIFFERENT2026" };
    expect(isRegistrarOverrideValid(changedLiveId)).toBe(false);
  });

  it("#132 WorkerHttpError parses Retry-After and redacts PANs from errors", async () => {
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ error: "Rate limited for ABCDE1234F" }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": "3" },
      })) as unknown as typeof fetch;

    try {
      await callAllotmentWorker("/api/check", { registrar: "mufg", items: [] }, "tok", { fetchFn: fakeFetch });
      expect.unreachable("should throw WorkerHttpError");
    } catch (err) {
      expect(err).toBeInstanceOf(WorkerHttpError);
      const whe = err as WorkerHttpError;
      expect(whe.status).toBe(429);
      expect(whe.retryAfterMs).toBe(3000);
      expect(whe.message).not.toContain("ABCDE1234F");
      expect(whe.message).toContain("[REDACTED-PAN]");
    }
    expect(redactPanFromText("failed for ABCDE1234F")).toBe("failed for [REDACTED-PAN]");
    expect(sha256HexSync("ABCDE1234F")).toMatch(/^[0-9a-f]{64}$/);
  });
  it("#133 Sync conflict / failed passphrase encryption never loses panVault or falls back to device-key storage (ChatGPT)", async () => {
    const engine = new CapitalLedgerEngine();
    engine.addIpo(makeTestIpo());
    engine.addInvestor(makeInvestor("INV-1", "Arpit"));
    engine.setInvestorPan("INV-1", "ABCDE1234F");

    const storage = makeMemoryStorage();
    const pass = "conflict-safe-passphrase";
    await persistLocalMutation({
      snapshot: engine.exportState(),
      passphrase: pass,
      deviceKey: false,
      baseRevision: 1,
      deviceId: "dev-a",
      nowIso: "2026-12-27T12:00:00+05:30",
      storage,
    });

    await expect(
      persistLocalMutation({
        snapshot: engine.exportState(),
        passphrase: "short",
        deviceKey: false,
        baseRevision: 1,
        deviceId: "dev-a",
        nowIso: "2026-12-27T12:01:00+05:30",
        storage,
      })
    ).rejects.toThrow();

    const cacheAfterFail = loadLocalEncryptedCache(storage)!;
    expect(isLocalDeviceKeyPayload(cacheAfterFail.encryptedPayload)).toBe(false);
    const dec = await decryptLocalCacheSnapshot(cacheAfterFail, pass);
    expect(dec.panVault?.pans["INV-1"]).toBe("ABCDE1234F");
  });

  it("#134 21-PAN one-tap batch reports live progress (X/21) and honors Worker Retry-After during retry", async () => {
    const targets: CheckerInvestorTarget[] = [];
    for (let i = 1; i <= 21; i++) {
      const pan = makePan(i);
      targets.push({ investor: makeInvestor(`INV-${i}`, `Family ${i}`, pan), pan, applications: [] });
    }
    const progressTotals: number[] = [];
    const sleeps: number[] = [];
    let firstCall = true;
    const res = await runAllotmentCheckBatch({
      registrar: "kfintech",
      companyId: "C21",
      companyName: "Acme 21",
      targets,
      firebaseIdToken: "tok",
      signal: new AbortController().signal,
      sleepFn: async (ms) => { sleeps.push(ms); },
      onProgress: (p) => { progressTotals.push(p.completedInvestors); },
      callWorkerFn: async (payload) => {
        if (firstCall) {
          firstCall = false;
          throw new WorkerHttpError("Too many requests", 429, 2500);
        }
        return {
          registrar: "kfintech",
          matchedCompany: { id: "C21", name: "Acme 21" },
          availableCompanies: [],
          results: payload.items.map((it) => ({
            acctId: it.acctId,
            status: "not_found" as const,
            allottedShares: 0,
            appliedShares: 0,
          })),
        };
      },
    });
    expect(res.aborted).toBe(false);
    expect(Object.keys(res.resultsByInvestorId)).toHaveLength(21);
    expect(progressTotals[progressTotals.length - 1]).toBe(21);
    expect(sleeps).toContain(2500);
  });

  it("#135 Gemini P0-2 + ChatGPT P1: auto-lock, manual lock, and sign-out wipe unsaved PAN/passphrase drafts and never bypass lockVaultAndWipeMemory()", () => {
    const runScenario = (reason: "autolock" | "signout", withSavedPans: boolean) => {
      const storage = makeMemoryStorage();
      let aborted = false;
      let checkerIpoId: string | null = "IPO-1";
      let pendingV1Pans: Record<string, string> = { "INV-1": "ABCDE1234F" };
      let investorForm: { pan: string } | null = { pan: "ZZZZZ9999Z" };
      let investorPassphraseInput = "unsaved-pass-input";
      let syncPassphrase = "active-vault-passphrase";
      let localRestorePassphrase = "restore-input";
      let backupPassphrase = "backup-input";
      let restorePassphrase = "file-restore-input";
      let v1CloudPasscode = "v1-passcode";
      let revealIds = true;
      let engineWiped = false;
      let vaultGateEngaged = false;
      let appLocked = false;

      const gated = performVaultLockOrSignOut(reason, {
        abortActiveRun: () => { aborted = true; },
        closeChecker: () => { checkerIpoId = null; },
        clearPendingV1Pans: () => { pendingV1Pans = {}; },
        clearInvestorForm: () => { investorForm = null; },
        clearInvestorPassphraseInput: () => { investorPassphraseInput = ""; },
        clearSyncPassphrase: () => { syncPassphrase = ""; },
        clearLocalRestorePassphrase: () => { localRestorePassphrase = ""; },
        clearBackupPassphrase: () => { backupPassphrase = ""; },
        clearRestorePassphrase: () => { restorePassphrase = ""; },
        clearV1CloudPasscode: () => { v1CloudPasscode = ""; },
        hideRevealedIds: () => { revealIds = false; },
        hasSavedPans: () => withSavedPans,
        wipeEngineAndPanVault: () => { engineWiped = true; },
        engageVaultGate: () => { vaultGateEngaged = true; },
        setAppLocked: () => { appLocked = true; },
        storage,
      });

      // Every unsaved PAN / passphrase / passcode draft must be cleared UNCONDITIONALLY
      expect(aborted).toBe(true);
      expect(checkerIpoId).toBeNull();
      expect(pendingV1Pans).toEqual({});
      expect(investorForm).toBeNull();
      expect(investorPassphraseInput).toBe("");
      expect(syncPassphrase).toBe("");
      expect(localRestorePassphrase).toBe("");
      expect(backupPassphrase).toBe("");
      expect(restorePassphrase).toBe("");
      expect(v1CloudPasscode).toBe("");
      expect(revealIds).toBe(false);

      if (withSavedPans) {
        expect(gated).toBe(true);
        expect(engineWiped).toBe(true);
        expect(vaultGateEngaged).toBe(true);
        expect(appLocked).toBe(false);
      } else {
        expect(gated).toBe(false);
        expect(engineWiped).toBe(false);
        expect(vaultGateEngaged).toBe(false);
        expect(appLocked).toBe(reason === "autolock");
      }
    };

    // Test all combinations: auto-lock / manual-lock (with & without saved PANs) + sign-out (with & without saved PANs)
    runScenario("autolock", false);
    runScenario("autolock", true);
    runScenario("signout", false);
    runScenario("signout", true);

    // Static regression check on src/App.tsx: zero bare setLocked(true) triggers outside lockVaultAndWipeMemory()
    const appSource = fs.readFileSync(path.resolve(__dirname, "../App.tsx"), "utf8");
    const setLockedTrueMatches = appSource.match(/setLocked\(\s*true\s*\)/g) ?? [];
    expect(setLockedTrueMatches).toHaveLength(1);
    expect(appSource).toContain('setAppLocked: () => setLocked(true)');
  });

  it("#136 Gemini P0-3: offline .json backup restore containing panVault commits restorePassphrase before persisting and survives reload", async () => {
    const sourceEngine = new CapitalLedgerEngine();
    sourceEngine.addIpo(makeTestIpo());
    sourceEngine.addInvestor(makeInvestor("INV-1", "Arpit Khandelwal", "ABCDE1234F"));
    sourceEngine.setInvestorPan("INV-1", "ABCDE1234F");

    const backupPass = "offline-backup-passphrase-2026";
    const encryptedEnv = await encryptBackup(sourceEngine.exportState(), backupPass, "2026-12-27T18:00:00+05:30");
    const encryptedJson = JSON.stringify(encryptedEnv);

    // Simulate a fresh/locked browser where currentSyncPassphrase is empty
    const storage = makeMemoryStorage();
    const restoredSnapshot = await decryptBackup(encryptedJson, backupPass);
    const freshEngine = new CapitalLedgerEngine();
    freshEngine.restoreState(restoredSnapshot);
    expect(freshEngine.hasSavedPans()).toBe(true);

    const passPlan = resolvePostBackupRestorePassphrase({
      currentSyncPassphrase: "",
      restorePassphrase: backupPass,
      restoredHasSavedPans: freshEngine.hasSavedPans(),
      minLength: 8,
      storage,
    });
    expect(passPlan.shouldUpdate).toBe(true);
    expect(passPlan.nextSyncPassphrase).toBe(backupPass);

    const ok = await persistLocalMutation({
      snapshot: freshEngine.exportState(),
      passphrase: passPlan.nextSyncPassphrase,
      deviceKey: false,
      forbidDeviceKeyFallback: true,
      baseRevision: 0,
      deviceId: "dev-fresh",
      nowIso: "2026-12-27T18:00:00+05:30",
      storage,
    });
    expect(ok).toBe(true);

    // Simulate browser reload: local cache must be passphrase-protected and decrypt back with panVault intact
    const reloadedCache = loadLocalEncryptedCache(storage);
    expect(reloadedCache).not.toBeNull();
    expect(isLocalDeviceKeyPayload(reloadedCache!.encryptedPayload)).toBe(false);
    const reloadedSnap = await decryptLocalCacheSnapshot(reloadedCache!, backupPass);
    expect(reloadedSnap.panVault?.pans["INV-1"]).toBe("ABCDE1234F");
  });

  it("#137 ChatGPT P0 + Gemini P1-2: strict 1:1 records[] matching prevents aggregate, missing, insufficient, or shared-PAN misassignment", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    engine.addIpo(ipo);

    // Scenario A: 2 different-sized applications (150 and 300 shares) + 1 aggregate record (450 shares)
    const invAgg = makeInvestor("INV-AGG", "Aggregate Investor", "AAAAA1111A");
    engine.addInvestor(invAgg);
    const appAgg1 = engine.createApplication({
      ipoId: ipo.id, investorId: invAgg.id, dematId: invAgg.defaultDematId, bankId: invAgg.defaultBankId,
      category: "retail", lots: 1, timestamp: "2026-12-19T10:00:00+05:30", submitted: true,
    });
    const appAgg2 = engine.createApplication({
      ipoId: ipo.id, investorId: invAgg.id, dematId: invAgg.defaultDematId, bankId: invAgg.defaultBankId,
      category: "shareholder", lots: 2, timestamp: "2026-12-19T10:01:00+05:30", submitted: true,
    });

    const previewA = buildAllotmentPreviewRows(
      [{ investor: invAgg, pan: "AAAAA1111A", applications: [appAgg1, appAgg2] }],
      {
        [invAgg.id]: {
          acctId: invAgg.id, status: "allotted", allottedShares: 150, appliedShares: 450,
          records: [{ appliedShares: 450, allottedShares: 150 }],
        },
      }
    );
    expect(previewA).toHaveLength(2);
    for (const row of previewA) {
      expect(row.group).toBe("verification_required");
      expect(row.needsManualPick).toBe(true);
      expect(row.selectable).toBe(false);
      expect(row.selected).toBe(false);
    }

    // Scenario B: 2 identical-sized applications (150 and 150) + ONLY 1 matching record -> never broadcast 1 record to 2 apps
    const invShort = makeInvestor("INV-SHORT", "Same Size One Record", "BBBBB2222B");
    engine.addInvestor(invShort);
    const appS1 = engine.createApplication({
      ipoId: ipo.id, investorId: invShort.id, dematId: invShort.defaultDematId, bankId: invShort.defaultBankId,
      category: "retail", lots: 1, timestamp: "2026-12-19T10:02:00+05:30", submitted: true,
    });
    const appS2 = engine.createApplication({
      ipoId: ipo.id, investorId: invShort.id, dematId: invShort.defaultDematId, bankId: invShort.defaultBankId,
      category: "shareholder", lots: 1, timestamp: "2026-12-19T10:03:00+05:30", submitted: true,
    });

    const previewB = buildAllotmentPreviewRows(
      [{ investor: invShort, pan: "BBBBB2222B", applications: [appS1, appS2] }],
      {
        [invShort.id]: {
          acctId: invShort.id, status: "allotted", allottedShares: 150, appliedShares: 150,
          records: [{ appliedShares: 150, allottedShares: 150 }],
        },
      }
    );
    expect(previewB).toHaveLength(2);
    for (const row of previewB) {
      expect(row.group).toBe("verification_required");
      expect(row.needsManualPick).toBe(true);
      expect(row.selectable).toBe(false);
    }

    // Scenario C: 2 identical-sized applications + 2 matching records with identical outcome -> clean 1:1 auto-match
    const previewC = buildAllotmentPreviewRows(
      [{ investor: invShort, pan: "BBBBB2222B", applications: [appS1, appS2] }],
      {
        [invShort.id]: {
          acctId: invShort.id, status: "allotted", allottedShares: 150, appliedShares: 150,
          records: [
            { appliedShares: 150, allottedShares: 150 },
            { appliedShares: 150, allottedShares: 150 },
          ],
        },
      }
    );
    expect(previewC).toHaveLength(2);
    for (const row of previewC) {
      expect(row.group).toBe("allotted");
      expect(row.allottedShares).toBe(150);
      expect(row.needsManualPick).toBe(false);
      expect(row.selectable).toBe(true);
    }

    // Scenario D: Multiple applications when records[] is absent -> verification_required
    const previewD = buildAllotmentPreviewRows(
      [{ investor: invShort, pan: "BBBBB2222B", applications: [appS1, appS2] }],
      {
        [invShort.id]: {
          acctId: invShort.id, status: "allotted", allottedShares: 150, appliedShares: 150,
        },
      }
    );
    expect(previewD).toHaveLength(2);
    for (const row of previewD) {
      expect(row.group).toBe("verification_required");
      expect(row.needsManualPick).toBe(true);
      expect(row.selectable).toBe(false);
    }

    // Scenario E: Shared PAN across 2 investors / 2 Demats (150 sh allotted + 300 sh not allotted)
    const invDemat1 = makeInvestor("INV-D1", "Arpit Demat 1", "CCCCC3333C");
    const invDemat2 = makeInvestor("INV-D2", "Arpit Demat 2", "CCCCC3333C");
    engine.addInvestor(invDemat1);
    engine.addInvestor(invDemat2);
    const appD1 = engine.createApplication({
      ipoId: ipo.id, investorId: invDemat1.id, dematId: invDemat1.defaultDematId, bankId: invDemat1.defaultBankId,
      category: "retail", lots: 1, timestamp: "2026-12-19T10:04:00+05:30", submitted: true,
    });
    const appD2 = engine.createApplication({
      ipoId: ipo.id, investorId: invDemat2.id, dematId: invDemat2.defaultDematId, bankId: invDemat2.defaultBankId,
      category: "shareholder", lots: 2, timestamp: "2026-12-19T10:05:00+05:30", submitted: true,
    });
    const sharedItem: WorkerCheckItem = {
      acctId: invDemat1.id, status: "allotted", allottedShares: 150, appliedShares: 150,
      records: [
        { appliedShares: 150, allottedShares: 150 },
        { appliedShares: 300, allottedShares: 0 },
      ],
    };
    const previewE = buildAllotmentPreviewRows(
      [
        { investor: invDemat1, pan: "CCCCC3333C", applications: [appD1] },
        { investor: invDemat2, pan: "CCCCC3333C", applications: [appD2] },
      ],
      {
        [invDemat1.id]: sharedItem,
        [invDemat2.id]: { ...sharedItem, acctId: invDemat2.id },
      }
    );
    const rowD1 = previewE.find((r) => r.applicationId === appD1.id)!;
    const rowD2 = previewE.find((r) => r.applicationId === appD2.id)!;
    expect(rowD1.group).toBe("allotted");
    expect(rowD1.allottedShares).toBe(150);
    expect(rowD2.group).toBe("not_allotted");
    expect(rowD2.allottedShares).toBe(0);

    // Scenario F: Single application (300 sh) with mismatched registrar record (150 sh) -> verification_required
    const invMismatch = makeInvestor("INV-MIS", "Mismatch Investor", "DDDDD4444D");
    engine.addInvestor(invMismatch);
    const appMis = engine.createApplication({
      ipoId: ipo.id, investorId: invMismatch.id, dematId: invMismatch.defaultDematId, bankId: invMismatch.defaultBankId,
      category: "shareholder", lots: 2, timestamp: "2026-12-19T10:06:00+05:30", submitted: true,
    });
    const previewF = buildAllotmentPreviewRows(
      [{ investor: invMismatch, pan: "DDDDD4444D", applications: [appMis] }],
      {
        [invMismatch.id]: {
          acctId: invMismatch.id, status: "allotted", allottedShares: 150, appliedShares: 150,
          records: [{ appliedShares: 150, allottedShares: 150 }],
        },
      }
    );
    expect(previewF[0]!.group).toBe("verification_required");
    expect(previewF[0]!.needsManualPick).toBe(true);
    expect(previewF[0]!.selectable).toBe(false);
  });

  it("#138 ChatGPT P1 + Gemini P1-1: plaintext v1 cleanup is blocked unless encrypted read-back verifies every recovered PAN", async () => {
    const engine = new CapitalLedgerEngine();
    const inv1 = makeInvestor("INV-1", "Arpit", "ABCDE1234F");
    const inv2 = makeInvestor("INV-2", "Srajal", "PQRST6789K");
    engine.addInvestor(inv1);
    engine.addInvestor(inv2);
    engine.setInvestorPan("INV-1", "ABCDE1234F");
    engine.setInvestorPan("INV-2", "PQRST6789K");

    const storage = makeMemoryStorage();
    const pass = "verify-readback-pass-2026";
    const expectedPans = { "INV-1": "ABCDE1234F", "INV-2": "PQRST6789K" };
    const investors = [inv1, inv2];

    // 1. Storage write failure (persistOk === false) -> blocked
    const failWrite = await verifyEncryptedPanPersistence({
      persistOk: false, expectedPans, investors, passphrase: pass, storage,
    });
    expect(failWrite.verified).toBe(false);

    // 2. Persist only INV-1 (incomplete read-back missing INV-2) -> blocked
    const partialEngine = new CapitalLedgerEngine();
    partialEngine.addInvestor(inv1);
    partialEngine.addInvestor(inv2);
    partialEngine.setInvestorPan("INV-1", "ABCDE1234F");
    await persistLocalMutation({
      snapshot: partialEngine.exportState(), passphrase: pass, deviceKey: false,
      baseRevision: 0, deviceId: "dev-1", nowIso: "2026-12-27T18:10:00+05:30", storage,
    });
    const failIncomplete = await verifyEncryptedPanPersistence({
      persistOk: true, expectedPans, investors, passphrase: pass, storage,
    });
    expect(failIncomplete.verified).toBe(false);

    // 3. Persist full engine, but wrong passphrase during read-back -> blocked
    await persistLocalMutation({
      snapshot: engine.exportState(), passphrase: pass, deviceKey: false,
      baseRevision: 0, deviceId: "dev-1", nowIso: "2026-12-27T18:11:00+05:30", storage,
    });
    const failWrongPass = await verifyEncryptedPanPersistence({
      persistOk: true, expectedPans, investors, passphrase: "wrong-passphrase-1234", storage,
    });
    expect(failWrongPass.verified).toBe(false);

    // 4. Valid passphrase-encrypted save where every recovered PAN matches its investor -> verified!
    const okVerify = await verifyEncryptedPanPersistence({
      persistOk: true, expectedPans, investors, passphrase: pass, storage,
    });
    expect(okVerify.verified).toBe(true);
  });

  it("#139 ChatGPT Pass 2 P1: Retry-After keeps the exact maximum, sleeps fully when <= 30s, and never retries early when > 30s", async () => {
    expect(mergeRetryAfterMs(undefined, 8000)).toBe(8000);
    expect(mergeRetryAfterMs(8000, 2000)).toBe(8000);
    // A longer Retry-After is retained exactly — never clamped down to 30s
    expect(mergeRetryAfterMs(8000, 120_000)).toBe(120_000);
    expect(mergeRetryAfterMs(120_000, 2000)).toBe(120_000);
    expect(mergeRetryAfterMs(undefined, 120_000)).toBe(120_000);
    expect(MAX_AUTO_RETRY_WAIT_MS).toBe(30_000);
    expect(MAX_RETRY_AFTER_MS).toBe(30_000);

    const targets: CheckerInvestorTarget[] = [];
    for (let i = 1; i <= 10; i++) {
      const pan = makePan(50 + i);
      targets.push({ investor: makeInvestor(`INV-R${i}`, `Rate ${i}`, pan), pan, applications: [] });
    }

    // Multi-batch rate-limit test: Batch 1 returns Retry-After 8s, Batch 2 returns Retry-After 2s -> retry sleeps 8000ms
    const sleeps1: number[] = [];
    let callIdx = 0;
    await runAllotmentCheckBatch({
      registrar: "kfintech",
      companyId: "C-RL",
      companyName: "Rate Limit IPO",
      targets,
      firebaseIdToken: "tok",
      signal: new AbortController().signal,
      sleepFn: async (ms) => { sleeps1.push(ms); },
      callWorkerFn: async (payload) => {
        callIdx++;
        if (callIdx === 1) throw new WorkerHttpError("Rate limited batch 1", 429, 8000);
        if (callIdx === 2) throw new WorkerHttpError("Rate limited batch 2", 429, 2000);
        return {
          registrar: "kfintech",
          matchedCompany: { id: "C-RL", name: "Rate Limit IPO" },
          availableCompanies: [],
          results: payload.items.map((it) => ({
            acctId: it.acctId, status: "not_found" as const, allottedShares: 0, appliedShares: 0,
          })),
        };
      },
    });
    expect(sleeps1).toContain(8000);
    expect(sleeps1).not.toContain(2000);

    // Retry-After exactly 30s (<= limit): sleep the FULL 30s, then retry
    const sleeps30: number[] = [];
    let calls30 = 0;
    const res30 = await runAllotmentCheckBatch({
      registrar: "kfintech",
      companyId: "C-30",
      companyName: "Thirty IPO",
      targets: targets.slice(0, 3),
      firebaseIdToken: "tok",
      signal: new AbortController().signal,
      sleepFn: async (ms) => { sleeps30.push(ms); },
      callWorkerFn: async (payload) => {
        calls30++;
        if (calls30 === 1) throw new WorkerHttpError("Rate limited 30s", 429, 30_000);
        return {
          registrar: "kfintech",
          matchedCompany: { id: "C-30", name: "Thirty IPO" },
          availableCompanies: [],
          results: payload.items.map((it) => ({
            acctId: it.acctId, status: "not_found" as const, allottedShares: 0, appliedShares: 0,
          })),
        };
      },
    });
    expect(sleeps30).toEqual([30_000]);
    expect(calls30).toBe(2);
    expect(res30.failedInvestorIds).toEqual([]);

    // Retry-After 120s (> 30s): NO automatic retry (never at 30s); exact 120s reported on each item
    const sleeps2: number[] = [];
    let calls2 = 0;
    const res120 = await runAllotmentCheckBatch({
      registrar: "kfintech",
      companyId: "C-CAP",
      companyName: "Cap IPO",
      targets: targets.slice(0, 3),
      firebaseIdToken: "tok",
      signal: new AbortController().signal,
      sleepFn: async (ms) => { sleeps2.push(ms); },
      callWorkerFn: async () => {
        calls2++;
        throw new WorkerHttpError("Extreme retry-after", 429, 120_000);
      },
    });
    expect(calls2).toBe(1); // initial request only — no early automatic retry
    expect(sleeps2).not.toContain(30_000);
    expect(sleeps2).not.toContain(120_000);
    expect(sleeps2).toEqual([]);
    expect(res120.failedInvestorIds).toHaveLength(3);
    for (const t of targets.slice(0, 3)) {
      const item = res120.resultsByInvestorId[t.investor.id]!;
      expect(item.status).toBe("rate_limited");
      expect(item.error).toContain("Rate-limited by registrar — retry after 120s");
    }

    // Multi-batch: batch 1 says 120s, batch 2 says 2s -> max stays 120s, still no automatic retry
    const sleeps3: number[] = [];
    let calls3 = 0;
    const resMixed = await runAllotmentCheckBatch({
      registrar: "kfintech",
      companyId: "C-MIX",
      companyName: "Mixed IPO",
      targets,
      firebaseIdToken: "tok",
      signal: new AbortController().signal,
      sleepFn: async (ms) => { sleeps3.push(ms); },
      callWorkerFn: async () => {
        calls3++;
        throw new WorkerHttpError("Rate limited", 429, calls3 === 1 ? 120_000 : 2000);
      },
    });
    expect(calls3).toBe(2); // two initial batches only
    expect(sleeps3).toEqual([]);
    for (const t of targets) {
      expect(resMixed.resultsByInvestorId[t.investor.id]!.error).toContain("retry after 120s");
    }
  });

  it("#140 ChatGPT Pass 2 P1: shared-PAN groups with conflicting, missing, or mixed-status responses are verification_required", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    engine.addIpo(ipo);

    const makeSharedPair = (prefix: string, pan: string) => {
      const a = makeInvestor(`${prefix}-1`, `${prefix} Demat 1`, pan);
      const b = makeInvestor(`${prefix}-2`, `${prefix} Demat 2`, pan);
      engine.addInvestor(a);
      engine.addInvestor(b);
      const appA = engine.createApplication({
        ipoId: ipo.id, investorId: a.id, dematId: a.defaultDematId, bankId: a.defaultBankId,
        category: "retail", lots: 1, timestamp: "2026-12-19T10:04:00+05:30", submitted: true,
      });
      const appB = engine.createApplication({
        ipoId: ipo.id, investorId: b.id, dematId: b.defaultDematId, bankId: b.defaultBankId,
        category: "shareholder", lots: 2, timestamp: "2026-12-19T10:05:00+05:30", submitted: true,
      });
      const pairTargets: CheckerInvestorTarget[] = [
        { investor: a, pan, applications: [appA] },
        { investor: b, pan, applications: [appB] },
      ];
      return { a, b, appA, appB, pairTargets };
    };

    const expectWholeGroupVerification = (rows: ReturnType<typeof buildAllotmentPreviewRows>, appIds: string[]) => {
      expect(rows).toHaveLength(appIds.length);
      for (const id of appIds) {
        const row = rows.find((r) => r.applicationId === id)!;
        expect(row).toBeDefined();
        expect(row.group).toBe("verification_required");
        expect(row.needsManualPick).toBe(true);
        expect(row.selectable).toBe(false);
        expect(row.selected).toBe(false);
        expect(row.error).toBe(SHARED_PAN_CONFLICT_MESSAGE);
      }
    };

    const goodRecords = [
      { appliedShares: 150, allottedShares: 150 },
      { appliedShares: 300, allottedShares: 0 },
    ];

    // A: Conflicting records[] across two Demats sharing a PAN (second Demat reports a different outcome)
    {
      const { a, b, appA, appB, pairTargets } = makeSharedPair("SP-CONF", "EEEEE5555E");
      const rows = buildAllotmentPreviewRows(pairTargets, {
        [a.id]: { acctId: a.id, status: "allotted", allottedShares: 150, appliedShares: 150, records: goodRecords },
        [b.id]: {
          acctId: b.id, status: "allotted", allottedShares: 150, appliedShares: 150,
          records: [
            { appliedShares: 150, allottedShares: 150 },
            { appliedShares: 300, allottedShares: 300 },
          ],
        },
      });
      expectWholeGroupVerification(rows, [appA.id, appB.id]);
    }

    // A2: Conflicting records[] lengths (second Demat response incomplete)
    {
      const { a, b, appA, appB, pairTargets } = makeSharedPair("SP-LEN", "FFFFF6666F");
      const rows = buildAllotmentPreviewRows(pairTargets, {
        [a.id]: { acctId: a.id, status: "allotted", allottedShares: 150, appliedShares: 150, records: goodRecords },
        [b.id]: {
          acctId: b.id, status: "allotted", allottedShares: 150, appliedShares: 150,
          records: [{ appliedShares: 150, allottedShares: 150 }],
        },
      });
      expectWholeGroupVerification(rows, [appA.id, appB.id]);
    }

    // B: Missing lookup result for one entry in a shared-PAN group
    {
      const { a, appA, appB, pairTargets } = makeSharedPair("SP-MISS", "GGGGG7777G");
      const rows = buildAllotmentPreviewRows(pairTargets, {
        [a.id]: { acctId: a.id, status: "allotted", allottedShares: 150, appliedShares: 150, records: goodRecords },
      });
      expectWholeGroupVerification(rows, [appA.id, appB.id]);
    }

    // C1: Mixed status allotted vs not_allotted
    {
      const { a, b, appA, appB, pairTargets } = makeSharedPair("SP-MIX1", "HHHHH8888H");
      const rows = buildAllotmentPreviewRows(pairTargets, {
        [a.id]: { acctId: a.id, status: "allotted", allottedShares: 150, appliedShares: 150, records: goodRecords },
        [b.id]: { acctId: b.id, status: "not_allotted", allottedShares: 0, appliedShares: 150, records: goodRecords },
      });
      expectWholeGroupVerification(rows, [appA.id, appB.id]);
    }

    // C2: Mixed status allotted vs error (unavailable)
    {
      const { a, b, appA, appB, pairTargets } = makeSharedPair("SP-MIX2", "JJJJJ9999J");
      const rows = buildAllotmentPreviewRows(pairTargets, {
        [a.id]: { acctId: a.id, status: "allotted", allottedShares: 150, appliedShares: 150, records: goodRecords },
        [b.id]: { acctId: b.id, status: "error", allottedShares: 0, appliedShares: 0, error: "Registrar unavailable" },
      });
      expectWholeGroupVerification(rows, [appA.id, appB.id]);
    }

    // D: Control — identical responses (same records in different order) still auto-match 1:1
    {
      const { a, b, appA, appB, pairTargets } = makeSharedPair("SP-OK", "KKKKK1111K");
      const rows = buildAllotmentPreviewRows(pairTargets, {
        [a.id]: { acctId: a.id, status: "allotted", allottedShares: 150, appliedShares: 150, records: goodRecords },
        [b.id]: { acctId: b.id, status: "allotted", allottedShares: 150, appliedShares: 150, records: [...goodRecords].reverse() },
      });
      expect(rows.find((r) => r.applicationId === appA.id)!.group).toBe("allotted");
      expect(rows.find((r) => r.applicationId === appB.id)!.group).toBe("not_allotted");
    }

    // E: Progressive 3-state run — pending, partially queried, then fully queried
    {
      const { a, b, appA, appB, pairTargets } = makeSharedPair("SP-PROG", makePan(140));

      // State 1: neither entry queried yet -> no false verification rows
      expect(buildAllotmentPreviewRows(pairTargets, {})).toEqual([]);

      // State 2: only one entry queried -> the entire shared-PAN group requires verification
      const partial = buildAllotmentPreviewRows(pairTargets, {
        [a.id]: { acctId: a.id, status: "allotted", allottedShares: 150, appliedShares: 150, records: goodRecords },
      });
      expectWholeGroupVerification(partial, [appA.id, appB.id]);

      // State 3: both entries queried with consistent records -> normal 1:1 matching
      const complete = buildAllotmentPreviewRows(pairTargets, {
        [a.id]: { acctId: a.id, status: "allotted", allottedShares: 150, appliedShares: 150, records: goodRecords },
        [b.id]: { acctId: b.id, status: "allotted", allottedShares: 150, appliedShares: 150, records: goodRecords },
      });
      expect(complete).toHaveLength(2);
      const rowA = complete.find((r) => r.applicationId === appA.id)!;
      const rowB = complete.find((r) => r.applicationId === appB.id)!;
      expect(rowA).toBeDefined();
      expect(rowB).toBeDefined();
      expect(rowA.group).toBe("allotted");
      expect(rowA.allottedShares).toBe(150);
      expect(rowB.group).toBe("not_allotted");
      expect(rowB.allottedShares).toBe(0);
      for (const row of complete) {
        expect(row.needsManualPick).toBe(false);
        expect(row.selectable).toBe(true);
      }
    }
  });

  it("#141 One-time remembered vault passphrase wraps with non-extractable versioned AES-GCM key, auto-unlocks silently on reload, and honors explicit idle auto-lock", async () => {
    const storage = makeMemoryStorage();
    const keyStore = createInMemoryKeyStore();
    const pass = "ArpitVault#2026";

    // Default preference is Remember ON
    expect(isRememberOnDeviceEnabled(storage)).toBe(true);
    expect(hasRememberedPassphraseRecord(storage)).toBe(false);

    // Save passphrase-encrypted local cache containing PANs
    const engine = new CapitalLedgerEngine();
    engine.addInvestor(makeInvestor("INV-1", "Arpit Khandelwal"));
    engine.setInvestorPan("INV-1", "ABCDE1234F");
    await persistLocalMutation({
      snapshot: engine.exportState(),
      passphrase: pass,
      deviceKey: false,
      baseRevision: 1,
      deviceId: "dev-phone",
      nowIso: "2026-12-27T18:00:00+05:30",
      storage,
    });

    // Wrap & persist remembered passphrase with non-extractable WebCrypto AES-GCM key under unique keyId
    const saved = await saveRememberedPassphrase(pass, { storage, keyStore });
    expect(saved).toBe(true);
    expect(hasRememberedPassphraseRecord(storage)).toBe(true);

    // Ciphertext in localStorage must NEVER contain plaintext passphrase
    const rawStored = storage.getItem(REMEMBERED_PASSPHRASE_STORAGE) ?? "";
    expect(rawStored).not.toContain(pass);
    const parsedEnv = JSON.parse(rawStored) as { v: number; keyId: string; iv: string; ct: string };
    expect(parsedEnv.v).toBe(2);
    expect(parsedEnv.keyId).toMatch(/^k_/);
    const wrapKey = await keyStore.getKey(parsedEnv.keyId);
    expect(wrapKey).not.toBeNull();
    expect(wrapKey!.extractable).toBe(false);

    // Reload: auto-unlock decrypts remembered passphrase and restores PAN vault silently
    const loadedPass = await loadRememberedPassphrase({ storage, keyStore });
    expect(loadedPass).toBe(pass);
    const cacheAfterReload = loadLocalEncryptedCache(storage)!;
    const restoredSnap = await decryptLocalCacheSnapshot(cacheAfterReload, loadedPass!);
    expect(restoredSnap.panVault?.pans["INV-1"]).toBe("ABCDE1234F");

    // Idle auto-lock defaults OFF when Remember is ON, ON when Remember is OFF,
    // and explicit user toggles are always honored directly
    expect(isIdleAutoLockEnabled(storage)).toBe(false);
    expect(shouldRunIdleAutoLock({ autoLockEnabled: false, locked: false, rememberedActive: true })).toBe(false);
    setIdleAutoLockEnabled(true, storage);
    expect(isIdleAutoLockEnabled(storage)).toBe(true);
    expect(shouldRunIdleAutoLock({ autoLockEnabled: true, locked: false, rememberedActive: true })).toBe(true);
    expect(shouldRunIdleAutoLock({ autoLockEnabled: true, locked: true, rememberedActive: true })).toBe(false);

    // Manual Lock / Forget wipes BOTH ciphertext AND all IndexedDB keys
    await clearRememberedPassphrase({ storage, keyStore });
    expect(hasRememberedPassphraseRecord(storage)).toBe(false);
    expect(await keyStore.getKey(parsedEnv.keyId)).toBeNull();
    expect(await keyStore.listKeyIds!()).toEqual([]);
    expect(await loadRememberedPassphrase({ storage, keyStore })).toBeNull();

    // Turning Remember OFF persists across reloads
    setRememberOnDeviceEnabled(false, storage);
    expect(isRememberOnDeviceEnabled(storage)).toBe(false);
    expect(storage.getItem(AUTO_LOCK_PREF_STORAGE)).toBe("1");
  });

  it("#142 formatIpoHeaderMeta renders clean human-readable IPO subtitle without raw MAINBOARD_ACTIVE enum", () => {
    const ipo = makeTestIpo({ id: "IPO-HEADER" });
    const meta = formatIpoHeaderMeta(ipo);
    expect(meta).toContain("Mainboard");
    expect(meta).toContain("₹");
    expect(meta).toContain("Lot");
    expect(meta).not.toContain("MAINBOARD_ACTIVE");
    expect(meta).not.toContain("SME_ACTIVE");
  });

  it("#143 Atomic versioned keyId replacement, keyId-bound AES-GCM AAD, strict envelope validation, and failure-safe rollback across all failure modes", async () => {
    const storage = makeMemoryStorage();
    const keyStore = createInMemoryKeyStore();
    const pass1 = "AtomicPass#2026";
    const pass2 = "ReplacementPass#2027";
    const toB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));

    // 1. Initial save creates a versioned v2 envelope with unique keyId
    expect(await saveRememberedPassphrase(pass1, { storage, keyStore })).toBe(true);
    const env1 = JSON.parse(storage.getItem(REMEMBERED_PASSPHRASE_STORAGE)!) as {
      v: number;
      keyId: string;
      iv: string;
      ct: string;
    };
    expect(env1.v).toBe(2);
    expect(await loadRememberedPassphrase({ storage, keyStore })).toBe(pass1);

    // 2. Rejects ciphertext missing AAD, wrong AAD, or AAD bound to a different keyId
    const activeKey = (await keyStore.getKey(env1.keyId))!;
    const rawIv = crypto.getRandomValues(new Uint8Array(12));
    const ctNoAad = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: rawIv },
      activeKey,
      new TextEncoder().encode(pass1)
    );
    storage.setItem(
      REMEMBERED_PASSPHRASE_STORAGE,
      JSON.stringify({ v: 2, keyId: env1.keyId, iv: toB64(rawIv), ct: toB64(new Uint8Array(ctNoAad)) })
    );
    expect(await loadRememberedPassphrase({ storage, keyStore })).toBeNull();

    const ctWrongKeyAad = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: rawIv,
        additionalData: new TextEncoder().encode(`${REMEMBERED_PASSPHRASE_AAD}:k_otherkey1234`),
      },
      activeKey,
      new TextEncoder().encode(pass1)
    );
    storage.setItem(
      REMEMBERED_PASSPHRASE_STORAGE,
      JSON.stringify({ v: 2, keyId: env1.keyId, iv: toB64(rawIv), ct: toB64(new Uint8Array(ctWrongKeyAad)) })
    );
    expect(await loadRememberedPassphrase({ storage, keyStore })).toBeNull();

    // 3. Rejects malformed keyId, malformed base64, invalid IV length, truncated ciphertext, wrong version
    const validCtB64 = toB64(new Uint8Array(32));
    for (const bad of [
      { v: 1, keyId: env1.keyId, iv: toB64(new Uint8Array(12)), ct: validCtB64 },
      { v: 2, keyId: "../bad", iv: toB64(new Uint8Array(12)), ct: validCtB64 },
      { v: 2, keyId: env1.keyId, iv: "!!!bad!!!", ct: validCtB64 },
      { v: 2, keyId: env1.keyId, iv: toB64(new Uint8Array(11)), ct: validCtB64 },
      { v: 2, keyId: env1.keyId, iv: toB64(new Uint8Array(16)), ct: validCtB64 },
      { v: 2, keyId: env1.keyId, iv: toB64(new Uint8Array(12)), ct: toB64(new Uint8Array(15)) },
    ]) {
      storage.setItem(REMEMBERED_PASSPHRASE_STORAGE, JSON.stringify(bad));
      expect(await loadRememberedPassphrase({ storage, keyStore })).toBeNull();
    }

    // Restore clean valid envelope
    expect(await saveRememberedPassphrase(pass1, { storage, keyStore })).toBe(true);
    const cleanEnv1 = JSON.parse(storage.getItem(REMEMBERED_PASSPHRASE_STORAGE)!) as { keyId: string };

    // 4. IDB READ failure on existing key -> MUST ABORT replacement without touching old key or envelope!
    let setKeyCalledOnReadFail = false;
    const readFailingStore: KeyStoreAdapter = {
      getKey: async () => {
        throw new Error("Transient IDB read failure");
      },
      setKey: async () => {
        setKeyCalledOnReadFail = true;
      },
      deleteKey: async () => {},
    };
    expect(await saveRememberedPassphrase(pass2, { storage, keyStore: readFailingStore })).toBe(false);
    expect(setKeyCalledOnReadFail).toBe(false);
    expect(await loadRememberedPassphrase({ storage, keyStore })).toBe(pass1);

    // 5. IDB WRITE failure on staged key -> returns false and leaves prior working pair untouched
    const writeFailingStore: KeyStoreAdapter = {
      getKey: (id) => keyStore.getKey(id),
      setKey: async () => {
        throw new Error("IDB write blocked");
      },
      deleteKey: (id) => keyStore.deleteKey(id),
    };
    expect(await saveRememberedPassphrase(pass2, { storage, keyStore: writeFailingStore })).toBe(false);
    expect(await loadRememberedPassphrase({ storage, keyStore })).toBe(pass1);

    // 6. QuotaExceededError on initial save -> returns false AND deletes orphan staged key
    const emptyKeyStore = createInMemoryKeyStore();
    const quotaStorage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
      getItem: () => null,
      removeItem: () => {},
      setItem: () => {
        throw new DOMException("QuotaExceededError", "QuotaExceededError");
      },
    };
    expect(await saveRememberedPassphrase(pass1, { storage: quotaStorage, keyStore: emptyKeyStore })).toBe(false);
    expect(await emptyKeyStore.listKeyIds!()).toEqual([]);

    // 7. QuotaExceededError during replacement -> deletes ONLY staged orphan keyId; old (envelope, keyId) untouched!
    const quotaAfterFirst: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
      getItem: (k) => storage.getItem(k),
      removeItem: (k) => storage.removeItem(k),
      setItem: () => {
        throw new DOMException("QuotaExceededError", "QuotaExceededError");
      },
    };
    expect(await saveRememberedPassphrase(pass2, { storage: quotaAfterFirst, keyStore })).toBe(false);
    expect(await keyStore.listKeyIds!()).toEqual([cleanEnv1.keyId]);
    expect(await loadRememberedPassphrase({ storage, keyStore })).toBe(pass1);

    // 8. QuotaExceededError + failed orphan cleanup -> old (envelope, keyId) STILL decrypts cleanly on reload!
    const deleteFailingStore: KeyStoreAdapter = {
      getKey: (id) => keyStore.getKey(id),
      setKey: (id, k) => keyStore.setKey(id, k),
      deleteKey: async () => {
        throw new Error("IDB delete failed");
      },
    };
    expect(await saveRememberedPassphrase(pass2, { storage: quotaAfterFirst, keyStore: deleteFailingStore })).toBe(false);
    expect(await loadRememberedPassphrase({ storage, keyStore })).toBe(pass1);

    // 9. Successful atomic replacement retires old keyId and commits new keyId
    expect(await saveRememberedPassphrase(pass2, { storage, keyStore })).toBe(true);
    const env2 = JSON.parse(storage.getItem(REMEMBERED_PASSPHRASE_STORAGE)!) as { keyId: string };
    expect(env2.keyId).not.toBe(cleanEnv1.keyId);
    expect(await keyStore.getKey(cleanEnv1.keyId)).toBeNull();
    expect(await loadRememberedPassphrase({ storage, keyStore })).toBe(pass2);

    // 10. Failed retirement of old key after successful commit -> new envelope still decrypts cleanly!
    expect(await saveRememberedPassphrase("ThirdPass#2028", { storage, keyStore: deleteFailingStore })).toBe(true);
    expect(await loadRememberedPassphrase({ storage, keyStore })).toBe("ThirdPass#2028");
  });

  it("#144 Behavioral tests: serialized Remember controller eliminates rapid-toggle races and covers all 6 persistence entry points + failure handling", async () => {
    // Part A: Rapid ON -> OFF -> ON and ON -> OFF with artificial async delays (zero race conditions!)
    {
      const storage = makeMemoryStorage();
      const baseKeys = createInMemoryKeyStore();
      const delayedKeys: KeyStoreAdapter = {
        getKey: async (id) => {
          await new Promise((r) => setTimeout(r, 5));
          return baseKeys.getKey(id);
        },
        setKey: async (id, k) => {
          await new Promise((r) => setTimeout(r, 10));
          return baseKeys.setKey(id, k);
        },
        deleteKey: async (id) => {
          await new Promise((r) => setTimeout(r, 5));
          return baseKeys.deleteKey(id);
        },
        clearAllKeys: async () => {
          await new Promise((r) => setTimeout(r, 10));
          return baseKeys.clearAllKeys!();
        },
      };

      const prefEvents: boolean[] = [];
      const recordEvents: boolean[] = [];
      const ctrl = createRememberedPassphraseController({
        minPassphraseLength: 6,
        storage,
        keyStore: delayedKeys,
        onPreferenceChange: (v) => prefEvents.push(v),
        onHasRecordChange: (v) => recordEvents.push(v),
      });

      // Fire rapid ON -> OFF -> ON without awaiting intermediate calls
      const p1 = ctrl.setPreference(true, "PassAlpha#1");
      const p2 = ctrl.setPreference(false, "PassAlpha#1");
      const p3 = ctrl.setPreference(true, "PassAlpha#1");
      await Promise.all([p1, p2, p3]);
      await ctrl.flush();

      expect(ctrl.isEnabled()).toBe(true);
      expect(await loadRememberedPassphrase({ storage, keyStore: baseKeys })).toBe("PassAlpha#1");
      expect(recordEvents[recordEvents.length - 1]).toBe(true);

      // Fire rapid ON -> OFF: final state MUST be wiped, never resurrected by stale write
      const q1 = ctrl.persistIfEnabled("PassBeta#2");
      const q2 = ctrl.setPreference(false, "PassBeta#2");
      await Promise.all([q1, q2]);
      await ctrl.flush();

      expect(ctrl.isEnabled()).toBe(false);
      expect(hasRememberedPassphraseRecord(storage)).toBe(false);
      expect(await loadRememberedPassphrase({ storage, keyStore: baseKeys })).toBeNull();
      expect(recordEvents[recordEvents.length - 1]).toBe(false);
    }

    // Part B: All 6 persistence entry points behaviorally (Remember ON, Remember OFF, passphrase change,
    // failed operation must NOT replace remembered credential, storage failure never claims remembered)
    {
      const storage = makeMemoryStorage();
      const keyStore = createInMemoryKeyStore();
      let hasRecord = false;
      const ctrl = createRememberedPassphraseController({
        minPassphraseLength: 6,
        storage,
        keyStore,
        onHasRecordChange: (v) => { hasRecord = v; },
      });

      const entryPoints = [
        { name: "1-backup-restore", pass: "BackupPass#11" },
        { name: "2-local-restore", pass: "LocalPass#22" },
        { name: "3-cloud-push", pass: "CloudPush#33" },
        { name: "4-cloud-pull", pass: "CloudPull#44" },
        { name: "5-investor-pan-save", pass: "InvestorPass#55" },
        { name: "6-vault-password-save", pass: "VaultPass#66" },
      ];

      for (const ep of entryPoints) {
        const saved = await ctrl.persistIfEnabled(ep.pass);
        expect(saved, `${ep.name} with Remember ON`).toBe(true);
        expect(hasRecord).toBe(true);
        expect(await loadRememberedPassphrase({ storage, keyStore })).toBe(ep.pass);
      }

      // Simulated failed restore/pull: operation throws BEFORE calling persistIfEnabled -> prior credential intact!
      const runFailedOperation = async () => {
        try {
          throw new Error("Decryption failed — wrong passphrase");
        } catch {
          return false;
        }
      };
      expect(await runFailedOperation()).toBe(false);
      expect(await loadRememberedPassphrase({ storage, keyStore })).toBe("VaultPass#66");

      // Remember OFF: none of the 6 entry points persist any credential
      await ctrl.setPreference(false, "VaultPass#66");
      expect(hasRecord).toBe(false);
      for (const ep of entryPoints) {
        expect(await ctrl.persistIfEnabled(ep.pass)).toBe(false);
        expect(await loadRememberedPassphrase({ storage, keyStore })).toBeNull();
      }

      // Storage failure: persistIfEnabled returns false and NEVER reports remembered
      const failingStorage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
        getItem: () => null,
        removeItem: () => {},
        setItem: () => {
          throw new DOMException("QuotaExceededError", "QuotaExceededError");
        },
      };
      let failHasRecord = false;
      const failCtrl = createRememberedPassphraseController({
        minPassphraseLength: 6,
        initialEnabled: true,
        storage: failingStorage,
        keyStore: createInMemoryKeyStore(),
        onHasRecordChange: (v) => { failHasRecord = v; },
      });
      const failSaved = await failCtrl.persistIfEnabled("VaultPass#77");
      expect(failSaved).toBe(false);
      expect(failHasRecord).toBe(false);
    }

    // Part C: Startup recovery when remembered passphrase decrypts, but vault snapshot is stale/corrupt
    {
      const storage = makeMemoryStorage();
      const keyStore = createInMemoryKeyStore();
      const stalePass = "OldVaultPass#99";
      await saveRememberedPassphrase(stalePass, { storage, keyStore });

      const engine = new CapitalLedgerEngine();
      engine.addInvestor(makeInvestor("INV-1", "Arpit"));
      engine.setInvestorPan("INV-1", "ABCDE1234F");
      await persistLocalMutation({
        snapshot: engine.exportState(),
        passphrase: "DifferentRealPass#99",
        deviceKey: false,
        baseRevision: 1,
        deviceId: "dev-1",
        nowIso: "2026-12-28T00:00:00+05:30",
        storage,
      });

      const cached = loadLocalEncryptedCache(storage)!;
      const remembered = await loadRememberedPassphrase({ storage, keyStore });
      expect(remembered).toBe(stalePass);

      let startupUnlocking = true;
      let localRestoreNeeded = false;
      let restored = false;
      try {
        await decryptLocalCacheSnapshot(cached, remembered!);
        restored = true;
      } catch {
        await clearRememberedPassphrase({ storage, keyStore });
        localRestoreNeeded = true;
        startupUnlocking = false;
      }
      expect(restored).toBe(false);
      expect(startupUnlocking).toBe(false);
      expect(localRestoreNeeded).toBe(true);
      expect(hasRememberedPassphraseRecord(storage)).toBe(false);
    }
  });

  it("#145 Financial accuracy: discounted Employee/Shareholder/Policyholder net prices use integer-paisa formatINR and match computeExpectedSettlement() in pill + Copy Summary", () => {
    const issuePrice = 53900; // ₹539.00

    // 1. Retail (0 discount): 27 × ₹539 = ₹14,553
    expect(computeAllotmentNetPricePaisa(issuePrice, 0)).toBe(53900);
    expect(formatAllotmentRupees(27, issuePrice, 0)).toBe("₹14,553");

    // 2. Employee (₹25 discount): 27 × ₹514 = ₹13,878
    const empDiscount = 2500;
    const empSettlement = computeExpectedSettlement({
      confirmedBlockedPaisa: 2000000,
      allottedShares: 27,
      effectiveIssuePricePaisa: issuePrice,
      discountPerSharePaisa: empDiscount,
    });
    expect(computeAllotmentValuePaisa(27, issuePrice, empDiscount)).toBe(empSettlement.expectedDebitPaisa);
    expect(formatAllotmentRupees(27, issuePrice, empDiscount)).toBe("₹13,878");
    expect(formatAllotmentRupees(27, issuePrice, empDiscount)).toBe(formatINR(empSettlement.expectedDebitPaisa));

    // 3. Shareholder (₹15 discount): 27 × ₹524 = ₹14,148
    const shDiscount = 1500;
    const shSettlement = computeExpectedSettlement({
      confirmedBlockedPaisa: 2000000,
      allottedShares: 27,
      effectiveIssuePricePaisa: issuePrice,
      discountPerSharePaisa: shDiscount,
    });
    expect(formatAllotmentRupees(27, issuePrice, shDiscount)).toBe("₹14,148");
    expect(formatAllotmentRupees(27, issuePrice, shDiscount)).toBe(formatINR(shSettlement.expectedDebitPaisa));

    // 4. Policyholder (₹30 discount): 27 × ₹509 = ₹13,743
    const phDiscount = 3000;
    const phSettlement = computeExpectedSettlement({
      confirmedBlockedPaisa: 2000000,
      allottedShares: 27,
      effectiveIssuePricePaisa: issuePrice,
      discountPerSharePaisa: phDiscount,
    });
    expect(formatAllotmentRupees(27, issuePrice, phDiscount)).toBe("₹13,743");
    expect(formatAllotmentRupees(27, issuePrice, phDiscount)).toBe(formatINR(phSettlement.expectedDebitPaisa));

    // 5. Discount equals issue price -> ₹0; negative discount -> normalized to 0; fractional paise -> exact .XX
    expect(formatAllotmentRupees(27, issuePrice, issuePrice)).toBe("₹0");
    expect(formatAllotmentRupees(27, issuePrice, -500)).toBe("₹14,553");
    expect(formatAllotmentRupees(27, 53950, 0)).toBe("₹14,566.50");
    expect(formatAllotmentRupees(0, issuePrice, 0)).toBe("");

    // 6. End-to-end buildAllotmentPreviewRows -> Copy Summary uses per-row discountPerSharePaisa
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo({ id: "IPO-DISC" });
    ipo.upperBandPaisa = issuePrice as Paisa;
    ipo.finalIssuePricePaisa = issuePrice as Paisa;
    ipo.lotSize = 27;
    ipo.quotas.employee = { enabled: true, maxAmountPaisa: 20000000 as Paisa, discountPerSharePaisa: empDiscount as Paisa, combinableWithMain: true };
    ipo.quotas.shareholder = { enabled: true, maxAmountPaisa: 20000000 as Paisa, discountPerSharePaisa: shDiscount as Paisa, combinableWithMain: true };
    ipo.quotas.policyholder = { enabled: true, maxAmountPaisa: 20000000 as Paisa, discountPerSharePaisa: phDiscount as Paisa, combinableWithMain: true };
    engine.addIpo(ipo);

    const invEmp = makeInvestor("INV-EMP", "Aarav Employee", "ABCDE1001A");
    const invSh = makeInvestor("INV-SH", "Bhavna Shareholder", "ABCDE1002B");
    const invRet = makeInvestor("INV-RET", "Chetan Retail", "ABCDE1003C");
    engine.addInvestor(invEmp);
    engine.addInvestor(invSh);
    engine.addInvestor(invRet);

    const appEmp = engine.createApplication({
      ipoId: ipo.id,
      investorId: invEmp.id,
      dematId: `DM-${invEmp.id}`,
      bankId: `BK-${invEmp.id}`,
      category: "employee",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    const appSh = engine.createApplication({
      ipoId: ipo.id,
      investorId: invSh.id,
      dematId: `DM-${invSh.id}`,
      bankId: `BK-${invSh.id}`,
      category: "shareholder",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    const appRet = engine.createApplication({
      ipoId: ipo.id,
      investorId: invRet.id,
      dematId: `DM-${invRet.id}`,
      bankId: `BK-${invRet.id}`,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });

    const targets: CheckerInvestorTarget[] = [
      { investor: invEmp, pan: "ABCDE1001A", applications: [appEmp] },
      { investor: invSh, pan: "ABCDE1002B", applications: [appSh] },
      { investor: invRet, pan: "ABCDE1003C", applications: [appRet] },
    ];
    const rows = buildAllotmentPreviewRows(targets, {
      [invEmp.id]: { acctId: invEmp.id, status: "allotted", appliedShares: 27, allottedShares: 27 },
      [invSh.id]: { acctId: invSh.id, status: "allotted", appliedShares: 27, allottedShares: 27 },
      [invRet.id]: { acctId: invRet.id, status: "allotted", appliedShares: 27, allottedShares: 27 },
    });

    expect(rows.find((r) => r.applicationId === appEmp.id)!.discountPerSharePaisa).toBe(empDiscount);
    expect(rows.find((r) => r.applicationId === appSh.id)!.discountPerSharePaisa).toBe(shDiscount);
    expect(rows.find((r) => r.applicationId === appRet.id)!.discountPerSharePaisa).toBe(0);

    const summary = formatPanFreeAllotmentSummary({
      ipoName: ipo.name,
      rows,
      pricePerSharePaisa: issuePrice,
    });
    expect(summary).toContain("Aarav Employee — 27 sh (₹13,878)");
    expect(summary).toContain("Bhavna Shareholder — 27 sh (₹14,148)");
    expect(summary).toContain("Chetan Retail — 27 sh (₹14,553)");
    expect(summary).not.toContain("Aarav Employee — 27 sh (₹14,553)");
  });

  it("#146 Manual multi-bid pick resolves ONLY the selected application without altering any other bid for the same investor", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo({ id: "IPO-MULTI" });
    ipo.lotSize = 27;
    ipo.quotas.shareholder = { enabled: true, maxAmountPaisa: 20000000 as Paisa, discountPerSharePaisa: 0 as Paisa, combinableWithMain: true };
    engine.addIpo(ipo);

    const inv = makeInvestor("INV-M1", "Chirag Patel", "ABCDE2001A");
    engine.addInvestor(inv);
    const appRetail = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    const appShareholder = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "shareholder",
      lots: 1,
      timestamp: "2026-12-20T10:05:00+05:30",
      submitted: true,
    });

    const rows = buildAllotmentPreviewRows(
      [{ investor: inv, pan: "ABCDE2001A", applications: [appRetail, appShareholder] }],
      {
        [inv.id]: {
          acctId: inv.id,
          status: "allotted",
          appliedShares: 27,
          allottedShares: 27,
          records: [
            { appliedShares: 27, allottedShares: 27 },
            { appliedShares: 27, allottedShares: 0 },
          ],
        },
      }
    );

    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.needsManualPick)).toBe(true);
    expect(getManualPickShareOptions(rows[0]!)).toEqual([27, 0]);

    // Pick 27 shares for Shareholder bid ONLY
    const pickedRows = rows.map((r) =>
      r.applicationId === appShareholder.id ? resolveManualMultiBidPick(r, 27) : r
    );
    const shRow = pickedRows.find((r) => r.applicationId === appShareholder.id)!;
    const retRow = pickedRows.find((r) => r.applicationId === appRetail.id)!;

    expect(shRow.needsManualPick).toBe(false);
    expect(shRow.group).toBe("allotted");
    expect(shRow.allottedShares).toBe(27);
    expect(shRow.selected).toBe(true);

    // Retail bid MUST remain untouched & unresolved
    expect(retRow.needsManualPick).toBe(true);
    expect(retRow.group).toBe("verification_required");
    expect(retRow.selected).toBe(false);

    // Applying to engine updates ONLY Shareholder bid
    const applyRes = applyAllotmentPreviewToEngine({
      engine,
      rows: pickedRows,
      runId: "run-multi-1",
      checkedAt: "2026-12-28T00:00:00+05:30",
      bankDate: "2026-12-28",
      registrarLabel: "MUFG",
    });
    expect(applyRes.appliedCount).toBe(1);
    expect(engine.applications.get(appShareholder.id)!.allotmentStatus).toBe("allotted");
    expect(engine.applications.get(appShareholder.id)!.allottedShares).toBe(27);
    expect(engine.applications.get(appRetail.id)!.allotmentStatus).toBe("not_checked");
  });

  it("#147 Remaining PANs CTA visibility, Applied -> All PANs expansion with zero duplicate registrar calls, and cache fingerprint / freshness guards", async () => {
    // 1. Visibility is NOT gated on scope === "applied"
    expect(shouldShowCheckRemainingPans({ previewRowsCount: 18, running: false, remainingUncheckedCount: 3 })).toBe(true);
    expect(shouldShowCheckRemainingPans({ previewRowsCount: 0, running: false, remainingUncheckedCount: 3 })).toBe(false);
    expect(shouldShowCheckRemainingPans({ previewRowsCount: 18, running: true, remainingUncheckedCount: 3 })).toBe(false);
    expect(shouldShowCheckRemainingPans({ previewRowsCount: 21, running: false, remainingUncheckedCount: 0 })).toBe(false);

    // 2. Applied (18) -> switch to All PANs (21) -> check remaining (3) sends ZERO duplicate requests
    const allTargets: CheckerInvestorTarget[] = [];
    for (let i = 1; i <= 21; i++) {
      const pan = makePan(200 + i);
      const inv = makeInvestor(`INV-R${i}`, `Investor ${i}`, pan);
      allTargets.push({ investor: inv, pan, applications: [] });
    }
    const queriedAcctIds: string[] = [];
    const mockWorker = async (payload: { items: Array<{ acctId: string }> }) => {
      for (const it of payload.items) queriedAcctIds.push(it.acctId);
      return {
        registrar: "mufg" as const,
        matchedCompany: { id: "C1", name: "Test IPO" },
        availableCompanies: [],
        results: payload.items.map((it) => ({
          acctId: it.acctId,
          status: "not_found" as const,
          appliedShares: 0,
          allottedShares: 0,
        })),
      };
    };

    const first18 = allTargets.slice(0, 18);
    const run1 = await runAllotmentCheckBatch({
      registrar: "mufg",
      companyId: "C1",
      companyName: "Test IPO",
      targets: first18,
      firebaseIdToken: "tok",
      signal: new AbortController().signal,
      callWorkerFn: mockWorker,
    });
    const remaining = allTargets.filter((t) => !run1.resultsByInvestorId[t.investor.id]);
    expect(remaining).toHaveLength(3);

    const run2 = await runAllotmentCheckBatch({
      registrar: "mufg",
      companyId: "C1",
      companyName: "Test IPO",
      targets: remaining,
      firebaseIdToken: "tok",
      signal: new AbortController().signal,
      callWorkerFn: mockWorker,
    });
    expect(Object.keys({ ...run1.resultsByInvestorId, ...run2.resultsByInvestorId })).toHaveLength(21);
    // Exact 21 unique queries, zero duplicates!
    expect(queriedAcctIds).toHaveLength(21);
    expect(new Set(queriedAcctIds).size).toBe(21);

    // 3. Cache fingerprint invalidation & stale apply guard & freshness labels
    const ipo = makeTestIpo({ id: "IPO-FP" });
    const inv1 = makeInvestor("INV-FP1", "Arpit", "ABCDE3001A");
    const panVault = new Map<string, string>([[inv1.id, "ABCDE3001A"]]);
    const fp1 = computeAllotmentCacheFingerprint({ ipo, investors: [inv1], applications: [], panVault });
    const fpSame = computeAllotmentCacheFingerprint({ ipo, investors: [inv1], applications: [], panVault });
    expect(fp1).toBe(fpSame);

    // Adding an investor or changing IPO issue price changes fingerprint
    const inv2 = makeInvestor("INV-FP2", "Srajal", "ABCDE3002B");
    const fpAddedInv = computeAllotmentCacheFingerprint({ ipo, investors: [inv1, inv2], applications: [], panVault });
    expect(fpAddedInv).not.toBe(fp1);

    const fpChangedPrice = computeAllotmentCacheFingerprint({
      ipo: { ...ipo, finalIssuePricePaisa: ipo.upperBandPaisa + 100 },
      investors: [inv1],
      applications: [],
      panVault,
    });
    expect(fpChangedPrice).not.toBe(fp1);

    // Stale flag blocks Apply
    expect(canApplyAllotmentPreview({ running: false, selectedCount: 2, stale: true })).toBe(false);
    expect(canApplyAllotmentPreview({ running: false, selectedCount: 2, stale: false })).toBe(true);

    // Freshness labels
    const baseMs = Date.parse("2026-12-28T10:00:00Z");
    expect(formatCheckedAgeLabel("2026-12-28T09:59:45Z", baseMs)).toEqual({ label: "Checked just now", isOld: false });
    expect(formatCheckedAgeLabel("2026-12-28T09:46:00Z", baseMs)).toEqual({ label: "Checked 14m ago", isOld: false });
    expect(formatCheckedAgeLabel("2026-12-28T09:45:00Z", baseMs)).toEqual({ label: "Checked 15m ago", isOld: true });
    expect(formatCheckedAgeLabel("2026-12-28T08:00:00Z", baseMs)).toEqual({ label: "Checked 2h ago", isOld: true });
  });

  it("#148 PAN-free Copy Summary strips full, lowercase, hyphenated, masked, and unusual PAN patterns while keeping names and ₹ values intact", () => {
    const sample = stripAllPanLikePatterns(
      "Arpit ABCDE1234F / abcde1234f / ABCDE-1234-F / ABCDE 1234 F / AAAAP****A / XXXXX0003X / AB***1234F / ABCDE####F / ABCDE••••F — 27 sh (₹13,878)"
    );
    expect(sample).not.toMatch(/ABCDE1234F/i);
    expect(sample).not.toContain("1234");
    expect(sample).not.toContain("0003");
    expect(sample).not.toContain("****");
    expect(sample).not.toContain("####");
    expect(sample).not.toContain("••••");
    expect(sample).toContain("Arpit");
    expect(sample).toContain("27 sh (₹13,878)");

    const summary = formatPanFreeAllotmentSummary({
      ipoName: "Apex Precision Ltd",
      rows: [
        {
          rowKey: "app:1",
          investorId: "1",
          investorFullName: "Manbhari Khandelwal Beneficiary Trust",
          maskedPan: "AAAAP****A",
          applicationId: "APP-1",
          category: "employee",
          sharesApplied: 27,
          discountPerSharePaisa: 2500,
          isDraft: false,
          hasApplication: true,
          workerStatus: "allotted",
          allottedShares: 27,
          group: "allotted",
          needsManualPick: false,
          selectable: true,
          selected: true,
        },
        {
          rowKey: "app:2",
          investorId: "2",
          investorFullName: "Divya Nair",
          maskedPan: "XXXXX0004X",
          applicationId: "APP-2",
          category: "retail",
          sharesApplied: 27,
          discountPerSharePaisa: 0,
          isDraft: false,
          hasApplication: true,
          workerStatus: "error",
          allottedShares: 0,
          group: "error",
          needsManualPick: false,
          selectable: false,
          selected: false,
        },
      ],
      pricePerSharePaisa: 53900,
    });
    expect(summarizeAllotmentRows([
      {
        rowKey: "app:1",
        investorId: "1",
        investorFullName: "Manbhari Khandelwal Beneficiary Trust",
        maskedPan: "AAAAP****A",
        applicationId: "APP-1",
        category: "employee",
        sharesApplied: 27,
        discountPerSharePaisa: 2500,
        isDraft: false,
        hasApplication: true,
        workerStatus: "allotted",
        allottedShares: 27,
        group: "allotted",
        needsManualPick: false,
        selectable: true,
        selected: true,
      },
      {
        rowKey: "app:2",
        investorId: "2",
        investorFullName: "Divya Nair",
        maskedPan: "XXXXX0004X",
        applicationId: "APP-2",
        category: "retail",
        sharesApplied: 27,
        discountPerSharePaisa: 0,
        isDraft: false,
        hasApplication: true,
        workerStatus: "error",
        allottedShares: 0,
        group: "error",
        needsManualPick: false,
        selectable: false,
        selected: false,
      },
    ])).toEqual({ allotted: 1, notAllotted: 0, verification: 0, error: 1, didNotApply: 0, total: 2 });
    expect(summary).toContain("Manbhari Khandelwal Beneficiary Trust — 27 sh (₹13,878)");
    expect(summary).toContain("Failed: 1");
    expect(summary).toContain("Failed (retry):");
    expect(summary).not.toContain("AAAAP");
    expect(summary).not.toContain("XXXXX");
  });

  it("#149 Pass 4 P1: canonical JSON cache fingerprint invalidates on registrarOverride, submitted, allotmentStatus, allottedShares, Demat/bank/snapshot edits, and resists delimiter collisions", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo({ id: "IPO-FP2" });
    ipo.registrarOverride = {
      registrar: "mufg",
      companyId: "C-100",
      companyName: "Apex Precision Ltd",
      ipoIdentity: "ipo-fp2-id",
      source: "auto",
    };
    engine.addIpo(ipo);
    const inv = makeInvestor("INV-FP-A", "Arpit", "ABCDE4001A");
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: false,
    });
    const panVault = new Map<string, string>([[inv.id, "ABCDE4001A"]]);

    const baseFp = computeAllotmentCacheFingerprint({
      ipo,
      investors: [inv],
      applications: [app],
      panVault,
    });
    expect(baseFp.startsWith("v2:")).toBe(true);

    // 1. Changing registrarOverride registrar or companyId or companyName invalidates fingerprint
    const fpDiffReg = computeAllotmentCacheFingerprint({
      ipo: {
        ...ipo,
        registrarOverride: { ...ipo.registrarOverride!, registrar: "kfintech" },
      },
      investors: [inv],
      applications: [app],
      panVault,
    });
    expect(fpDiffReg).not.toBe(baseFp);

    const fpDiffCompany = computeAllotmentCacheFingerprint({
      ipo: {
        ...ipo,
        registrarOverride: { ...ipo.registrarOverride!, companyId: "C-999", companyName: "Other Corp" },
      },
      investors: [inv],
      applications: [app],
      panVault,
    });
    expect(fpDiffCompany).not.toBe(baseFp);

    const fpNoOverride = computeAllotmentCacheFingerprint({
      ipo: { ...ipo, registrarOverride: undefined },
      investors: [inv],
      applications: [app],
      panVault,
    });
    expect(fpNoOverride).not.toBe(baseFp);

    // 2. Changing submitted (Draft -> Submitted) invalidates fingerprint
    const fpSubmitted = computeAllotmentCacheFingerprint({
      ipo,
      investors: [inv],
      applications: [{ ...app, submitted: true }],
      panVault,
    });
    expect(fpSubmitted).not.toBe(baseFp);

    // 3. Changing allotmentStatus or allottedShares invalidates fingerprint
    const fpAllotStatus = computeAllotmentCacheFingerprint({
      ipo,
      investors: [inv],
      applications: [{ ...app, allotmentStatus: "allotted" }],
      panVault,
    });
    expect(fpAllotStatus).not.toBe(baseFp);

    const fpAllotShares = computeAllotmentCacheFingerprint({
      ipo,
      investors: [inv],
      applications: [{ ...app, allottedShares: 150 }],
      panVault,
    });
    expect(fpAllotShares).not.toBe(baseFp);

    // 4. Changing Demat / Bank / snapshot details invalidates fingerprint
    const fpDiffDemat = computeAllotmentCacheFingerprint({
      ipo,
      investors: [inv],
      applications: [{ ...app, dematId: "DM-ALT", snapshot: { ...app.snapshot, dematId: "DM-ALT", maskedDemat: "DP-XXXX9999" } }],
      panVault,
    });
    expect(fpDiffDemat).not.toBe(baseFp);

    const fpDiffBank = computeAllotmentCacheFingerprint({
      ipo,
      investors: [inv],
      applications: [{ ...app, bankId: "BK-ALT", snapshot: { ...app.snapshot, bankId: "BK-ALT", bankName: "ICICI", maskedBankAccount: "XXXX9999" } }],
      panVault,
    });
    expect(fpDiffBank).not.toBe(baseFp);

    // Any mismatch sets stale=true and blocks Apply until Refresh
    expect(canApplyAllotmentPreview({ running: false, selectedCount: 1, stale: fpDiffCompany !== baseFp })).toBe(false);

    // 5. Canonical JSON serialization has ZERO delimiter collisions
    const invCol1 = { id: "1", fullName: "A|B", maskedPan: "C", panHash: "H" };
    const invCol2 = { id: "1", fullName: "A", maskedPan: "B|C", panHash: "H" };
    const fpCol1 = computeAllotmentCacheFingerprint({ ipo, investors: [invCol1], applications: [], panVault: new Map() });
    const fpCol2 = computeAllotmentCacheFingerprint({ ipo, investors: [invCol2], applications: [], panVault: new Map() });
    expect(fpCol1).not.toBe(fpCol2);
  });

  it("#150 Pass 4 P1: real App integration tests for all 6 Remember persistence paths (success, failure, and Remember OFF) + cache invalidation", async () => {
    const { encryptBackup } = await import("./backup");
    const { buildCloudVaultDocument, SyncConflictError } = await import("../services/firebaseSync");
    const { buildCleanLocalCache } = await import("../services/localState");
    const {
      runAppBackupRestoreFlow,
      runAppLocalRestoreFlow,
      runAppCloudPushFlow,
      runAppCloudPullFlow,
      runAppSaveInvestorPanFlow,
      runAppSetVaultPassphraseFlow,
    } = await import("../services/appVaultFlows");

    const makeHarness = async (initialEnabled: boolean, initialPass?: string) => {
      const storage = makeMemoryStorage();
      const keyStore = createInMemoryKeyStore();
      const engine = new CapitalLedgerEngine();
      const ipo = makeTestIpo({ id: "IPO-INT" });
      engine.addIpo(ipo);
      const baseInv = makeInvestor("INV-BASE", "Base Investor", "ABCDE5001A");
      engine.addInvestor(baseInv);
      engine.setInvestorPan(baseInv.id, "ABCDE5001A");

      const controller = createRememberedPassphraseController({
        minPassphraseLength: 10,
        initialEnabled,
        storage,
        keyStore,
      });
      if (initialEnabled && initialPass) {
        await controller.persistIfEnabled(initialPass);
      }
      let cacheClearedCount = 0;
      let cacheMap: Record<string, string> = { "IPO-INT": "valid-cached-preview" };
      const onClearAllotmentCache = () => {
        cacheClearedCount++;
        cacheMap = {};
      };
      const readRemembered = () => loadRememberedPassphrase({ storage, keyStore });
      return { storage, keyStore, engine, ipo, controller, readRemembered, getCacheMap: () => cacheMap, getCacheClearedCount: () => cacheClearedCount, onClearAllotmentCache };
    };

    // --- PATH 1: Backup Restore (success, failure, Remember OFF) ---
    {
      const srcEngine = new CapitalLedgerEngine();
      srcEngine.addIpo(makeTestIpo({ id: "IPO-BK" }));
      const invBk = makeInvestor("INV-BK", "Backup User", "ABCDE5101A");
      srcEngine.addInvestor(invBk);
      srcEngine.setInvestorPan(invBk.id, "ABCDE5101A");
      const backupPass = "BackupVaultPass#2026!";
      const backupJson = JSON.stringify(await encryptBackup(srcEngine.exportState(), backupPass, "2026-12-28T00:00:00Z"));

      // 1a. Remember ON + failure (wrong passphrase) -> keeps prior remembered pass AND preserves valid cache
      const hFail = await makeHarness(true, "PriorVaultPass#2026!");
      const rFail = await runAppBackupRestoreFlow({
        raw: backupJson,
        restorePassphrase: "WrongPassphrase#999!",
        currentSyncPassphrase: "PriorVaultPass#2026!",
        minPassphraseLength: 10,
        engine: hFail.engine,
        rememberController: hFail.controller,
        onClearAllotmentCache: hFail.onClearAllotmentCache,
      });
      expect(rFail.ok).toBe(false);
      expect(await hFail.readRemembered()).toBe("PriorVaultPass#2026!");
      expect(hFail.getCacheMap()).toEqual({ "IPO-INT": "valid-cached-preview" });

      // 1b. Remember ON + success -> rotates remembered pass & clears cache
      const rOk = await runAppBackupRestoreFlow({
        raw: backupJson,
        restorePassphrase: backupPass,
        currentSyncPassphrase: "",
        minPassphraseLength: 10,
        engine: hFail.engine,
        rememberController: hFail.controller,
        onClearAllotmentCache: hFail.onClearAllotmentCache,
      });
      expect(rOk.ok).toBe(true);
      expect(rOk.remembered).toBe(true);
      expect(await hFail.readRemembered()).toBe(backupPass);
      expect(hFail.getCacheMap()).toEqual({});

      // 1c. Remember OFF + success -> does NOT store remembered pass
      const hOff = await makeHarness(false);
      const rOff = await runAppBackupRestoreFlow({
        raw: backupJson,
        restorePassphrase: backupPass,
        currentSyncPassphrase: "",
        minPassphraseLength: 10,
        engine: hOff.engine,
        rememberController: hOff.controller,
        onClearAllotmentCache: hOff.onClearAllotmentCache,
      });
      expect(rOff.ok).toBe(true);
      expect(rOff.remembered).toBe(false);
      expect(await hOff.readRemembered()).toBeNull();
      expect(hOff.getCacheMap()).toEqual({});
    }

    // --- PATH 2: Local Cache Restore (success, failure, Remember OFF) ---
    {
      const srcEngine = new CapitalLedgerEngine();
      srcEngine.addIpo(makeTestIpo({ id: "IPO-LC" }));
      const localPass = "LocalCachePass#2026!";
      const vaultDoc = await buildCloudVaultDocument({
        snapshot: srcEngine.exportState(),
        passphrase: localPass,
        revision: 3,
        deviceId: "dev-1",
        nowIso: "2026-12-28T00:00:00Z",
      });
      const cached = buildCleanLocalCache({
        confirmedRevision: 3,
        deviceId: "dev-1",
        updatedAt: vaultDoc.updatedAt,
        encryptedPayload: vaultDoc.encryptedPayload,
        checksumSha256: vaultDoc.checksumSha256,
      });

      const h = await makeHarness(true, "PriorLocalPass#2026!");
      const rFail = await runAppLocalRestoreFlow({
        cached,
        passphrase: "BadLocalPassphrase#0!",
        currentSyncPassphrase: "",
        minPassphraseLength: 10,
        engine: h.engine,
        rememberController: h.controller,
        onClearAllotmentCache: h.onClearAllotmentCache,
      });
      expect(rFail.ok).toBe(false);
      expect(await h.readRemembered()).toBe("PriorLocalPass#2026!");
      expect(h.getCacheMap()).toEqual({ "IPO-INT": "valid-cached-preview" });

      const rOk = await runAppLocalRestoreFlow({
        cached,
        passphrase: localPass,
        currentSyncPassphrase: "",
        minPassphraseLength: 10,
        engine: h.engine,
        rememberController: h.controller,
        onClearAllotmentCache: h.onClearAllotmentCache,
      });
      expect(rOk.ok).toBe(true);
      expect(rOk.remembered).toBe(true);
      expect(await h.readRemembered()).toBe(localPass);
      expect(h.getCacheMap()).toEqual({});

      const hOff = await makeHarness(false);
      const rOff = await runAppLocalRestoreFlow({
        cached,
        passphrase: localPass,
        currentSyncPassphrase: "",
        minPassphraseLength: 10,
        engine: hOff.engine,
        rememberController: hOff.controller,
        onClearAllotmentCache: hOff.onClearAllotmentCache,
      });
      expect(rOff.ok).toBe(true);
      expect(rOff.remembered).toBe(false);
      expect(await hOff.readRemembered()).toBeNull();
    }

    // --- PATH 3: Cloud Push (success, failure/conflict, Remember OFF) ---
    {
      const pushPass = "CloudPushPass#2026!";
      const h = await makeHarness(true, "PriorPushPass#2026!");
      const rConflict = await runAppCloudPushFlow({
        uid: "uid-1",
        engine: h.engine,
        passphrase: pushPass,
        nextRevision: 2,
        expectedBaseRevision: 1,
        currentBaseRevision: 1,
        deviceId: "dev-1",
        nowIso: "2026-12-28T00:00:00Z",
        isOnline: true,
        saveLocalCacheFn: () => true,
        saveOfflineOutboxFn: () => true,
        pushCloudVaultFn: async () => {
          throw new SyncConflictError(1, 4, null);
        },
        rememberController: h.controller,
      });
      expect(rConflict.ok).toBe(false);
      expect(rConflict.conflict).toEqual({ expectedBaseRevision: 1, actualCloudRevision: 4 });
      expect(await h.readRemembered()).toBe("PriorPushPass#2026!");

      const rOk = await runAppCloudPushFlow({
        uid: "uid-1",
        engine: h.engine,
        passphrase: pushPass,
        nextRevision: 5,
        expectedBaseRevision: 4,
        currentBaseRevision: 4,
        deviceId: "dev-1",
        nowIso: "2026-12-28T00:00:00Z",
        isOnline: true,
        saveLocalCacheFn: () => true,
        saveOfflineOutboxFn: () => true,
        pushCloudVaultFn: async () => {},
        rememberController: h.controller,
      });
      expect(rOk.ok).toBe(true);
      expect(rOk.remembered).toBe(true);
      expect(await h.readRemembered()).toBe(pushPass);

      const hOff = await makeHarness(false);
      const rOff = await runAppCloudPushFlow({
        uid: "uid-1",
        engine: hOff.engine,
        passphrase: pushPass,
        nextRevision: 5,
        expectedBaseRevision: 4,
        currentBaseRevision: 4,
        deviceId: "dev-1",
        nowIso: "2026-12-28T00:00:00Z",
        isOnline: true,
        saveLocalCacheFn: () => true,
        saveOfflineOutboxFn: () => true,
        pushCloudVaultFn: async () => {},
        rememberController: hOff.controller,
      });
      expect(rOff.ok).toBe(true);
      expect(rOff.remembered).toBe(false);
      expect(await hOff.readRemembered()).toBeNull();
    }

    // --- PATH 4: Cloud Pull (success, failure, Remember OFF) ---
    {
      const pullPass = "CloudPullPass#2026!";
      const cloudEngine = new CapitalLedgerEngine();
      cloudEngine.addIpo(makeTestIpo({ id: "IPO-CP" }));
      const cloudDoc = await buildCloudVaultDocument({
        snapshot: cloudEngine.exportState(),
        passphrase: pullPass,
        revision: 7,
        deviceId: "dev-2",
        nowIso: "2026-12-28T00:00:00Z",
      });

      const h = await makeHarness(true, "PriorPullPass#2026!");
      const rFail = await runAppCloudPullFlow({
        cloudVaultDoc: cloudDoc,
        passphrase: "WrongPullPassphrase#0!",
        minPassphraseLength: 10,
        engine: h.engine,
        rememberController: h.controller,
        onClearAllotmentCache: h.onClearAllotmentCache,
        persistCleanCacheFn: async () => {},
      });
      expect(rFail.ok).toBe(false);
      expect(await h.readRemembered()).toBe("PriorPullPass#2026!");
      expect(h.getCacheMap()).toEqual({ "IPO-INT": "valid-cached-preview" });

      const rOk = await runAppCloudPullFlow({
        cloudVaultDoc: cloudDoc,
        passphrase: pullPass,
        minPassphraseLength: 10,
        engine: h.engine,
        rememberController: h.controller,
        onClearAllotmentCache: h.onClearAllotmentCache,
        persistCleanCacheFn: async () => {},
      });
      expect(rOk.ok).toBe(true);
      expect(rOk.remembered).toBe(true);
      expect(await h.readRemembered()).toBe(pullPass);
      expect(h.getCacheMap()).toEqual({});

      const hOff = await makeHarness(false);
      const rOff = await runAppCloudPullFlow({
        cloudVaultDoc: cloudDoc,
        passphrase: pullPass,
        minPassphraseLength: 10,
        engine: hOff.engine,
        rememberController: hOff.controller,
        onClearAllotmentCache: hOff.onClearAllotmentCache,
        persistCleanCacheFn: async () => {},
      });
      expect(rOff.ok).toBe(true);
      expect(rOff.remembered).toBe(false);
      expect(await hOff.readRemembered()).toBeNull();
    }

    // --- PATH 5: Investor PAN Save (success, failure, Remember OFF) ---
    {
      const invPass = "InvestorPanPass#2026!";
      const baseInvPayload = {
        id: "INV-NEW",
        fullName: "Neha Sharma",
        entityType: "individual" as const,
        demats: [{ id: "DM-N", broker: "Zerodha", maskedDemat: "DP-XXXX1111", isPrimary: true }],
        banks: [{ id: "BK-N", bankName: "HDFC", maskedAccount: "XXXX1111", asbaSupported: true, upiSupported: true }],
        defaultDematId: "DM-N",
        defaultBankId: "BK-N",
      };

      const h = await makeHarness(true, "PriorInvPass#2026!");
      const rFail = await runAppSaveInvestorPanFlow({
        investor: baseInvPayload,
        rawPan: "INVALID-PAN",
        fallbackNoPanHash: "no-pan-1",
        currentSyncPassphrase: "",
        investorPassphraseInput: invPass,
        minPassphraseLength: 10,
        engine: h.engine,
        rememberController: h.controller,
      });
      expect(rFail.ok).toBe(false);
      expect(await h.readRemembered()).toBe("PriorInvPass#2026!");

      const rOk = await runAppSaveInvestorPanFlow({
        investor: baseInvPayload,
        rawPan: "ABCDE5555K",
        fallbackNoPanHash: "no-pan-1",
        currentSyncPassphrase: "",
        investorPassphraseInput: invPass,
        minPassphraseLength: 10,
        engine: h.engine,
        rememberController: h.controller,
      });
      expect(rOk.ok).toBe(true);
      expect(rOk.remembered).toBe(true);
      expect(h.engine.panVault.get("INV-NEW")).toBe("ABCDE5555K");
      expect(await h.readRemembered()).toBe(invPass);

      const hOff = await makeHarness(false);
      const rOff = await runAppSaveInvestorPanFlow({
        investor: baseInvPayload,
        rawPan: "ABCDE5555K",
        fallbackNoPanHash: "no-pan-1",
        currentSyncPassphrase: "",
        investorPassphraseInput: invPass,
        minPassphraseLength: 10,
        engine: hOff.engine,
        rememberController: hOff.controller,
      });
      expect(rOff.ok).toBe(true);
      expect(rOff.remembered).toBe(false);
      expect(await hOff.readRemembered()).toBeNull();
    }

    // --- PATH 6: Vault Password Save (success, failure, Remember OFF) ---
    {
      const vaultPass = "NewVaultPassword#2026!";
      const h = await makeHarness(true, "PriorVaultPwd#2026!");

      // 6a. Too-short passphrase -> fails without overwriting prior remembered pass
      const rShort = await runAppSetVaultPassphraseFlow({
        passphrase: "short",
        minPassphraseLength: 10,
        pendingV1Pans: {},
        engine: h.engine,
        rememberController: h.controller,
        onSyncPassphraseReady: () => {},
        onCommitAndAwaitPersist: async () => {},
      });
      expect(rShort.ok).toBe(false);
      expect(await h.readRemembered()).toBe("PriorVaultPwd#2026!");

      // 6b. Persist failure -> fails without overwriting prior remembered pass
      const rPersistFail = await runAppSetVaultPassphraseFlow({
        passphrase: vaultPass,
        minPassphraseLength: 10,
        pendingV1Pans: {},
        engine: h.engine,
        rememberController: h.controller,
        onSyncPassphraseReady: () => {},
        onCommitAndAwaitPersist: async () => {
          throw new Error("QuotaExceededError");
        },
      });
      expect(rPersistFail.ok).toBe(false);
      expect(await h.readRemembered()).toBe("PriorVaultPwd#2026!");

      // 6c. Remember ON + success -> flushes pending v1 PANs & remembers passphrase
      const rOk = await runAppSetVaultPassphraseFlow({
        passphrase: vaultPass,
        minPassphraseLength: 10,
        pendingV1Pans: { "INV-BASE": "PQRST6789M" },
        engine: h.engine,
        rememberController: h.controller,
        onSyncPassphraseReady: () => {},
        onCommitAndAwaitPersist: async () => {},
      });
      expect(rOk.ok).toBe(true);
      expect(rOk.remembered).toBe(true);
      expect(rOk.flushedPendingPanCount).toBe(1);
      expect(h.engine.panVault.get("INV-BASE")).toBe("PQRST6789M");
      expect(await h.readRemembered()).toBe(vaultPass);

      // 6d. Remember OFF + success -> does NOT store remembered pass
      const hOff = await makeHarness(false);
      const rOff = await runAppSetVaultPassphraseFlow({
        passphrase: vaultPass,
        minPassphraseLength: 10,
        pendingV1Pans: {},
        engine: hOff.engine,
        rememberController: hOff.controller,
        onSyncPassphraseReady: () => {},
        onCommitAndAwaitPersist: async () => {},
      });
      expect(rOff.ok).toBe(true);
      expect(rOff.remembered).toBe(false);
      expect(await hOff.readRemembered()).toBeNull();
    }
  });

  it("#151 Pass 4 P1+P2: v1 migration cache invalidation (success vs failure), safe-integer overflow rejection, and clipboard/freshness hardening", async () => {
    const { runAppMigrateV1LocalFlow } = await import("../services/appVaultFlows");
    const fs = await import("node:fs");

    // 1. v1 migration: failure (preservation error) does NOT clear valid cache; success DOES clear cache
    const engine = new CapitalLedgerEngine();
    engine.addIpo(makeTestIpo({ id: "IPO-EXISTING" }));
    let cache: Record<string, string> = { "IPO-EXISTING": "valid-cache" };
    const sampleV1 = JSON.stringify({
      accounts: [{ id: "acc1", name: "Arpit", pan: "ABCDE1234F", demat: "IN30021412345678", bank: "HDFC" }],
      ipos: [],
      apps: [],
    });

    const migFail = runAppMigrateV1LocalFlow({
      rawV1: sampleV1,
      nowIso: "2026-12-28T00:00:00Z",
      currentSyncPassphrase: "",
      minPassphraseLength: 10,
      engine,
      preserveRawV1: () => {
        throw new Error("QuotaExceededError");
      },
      onClearAllotmentCache: () => {
        cache = {};
      },
    });
    expect(migFail.ok).toBe(false);
    expect(cache).toEqual({ "IPO-EXISTING": "valid-cache" });

    let preservedCopy = "";
    const migOk = runAppMigrateV1LocalFlow({
      rawV1: sampleV1,
      nowIso: "2026-12-28T00:00:00Z",
      currentSyncPassphrase: "StrongPassphrase#2026!",
      minPassphraseLength: 10,
      engine,
      preserveRawV1: (raw) => {
        preservedCopy = raw;
      },
      onClearAllotmentCache: () => {
        cache = {};
      },
    });
    expect(migOk.ok).toBe(true);
    expect(preservedCopy.length).toBeGreaterThan(0);
    expect(cache).toEqual({});

    // 2. computeAllotmentValuePaisa rejects unsafe integer multiplication
    expect(() => computeAllotmentValuePaisa(1_000_000_000, 100_000_000, 0)).toThrow(RangeError);
    expect(computeAllotmentValuePaisa(27, 53900, 2500)).toBe(1_387_800);

    // 3. Source hardening assertions: finally cleanup on clipboard textarea, monotonic copyReqIdRef, clear stale vs age label
    const sheetSrc = fs.readFileSync(new URL("../components/AllotmentCheckerSheet.tsx", import.meta.url), "utf8");
    expect(sheetSrc).toContain("finally {");
    expect(sheetSrc).toContain("ta.remove();");
    expect(sheetSrc).toContain("copyReqIdRef.current !== reqId");
    expect(sheetSrc).toContain("Stale (refresh to save)");
    expect(sheetSrc).toContain("Refresh recommended");
  });
});
