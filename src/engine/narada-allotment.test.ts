import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decryptBackup, encryptBackup } from "./backup";
import { validateBackupSnapshot } from "./backup-validator";
import { computePanHash, isValidPan, maskPan, sha256HexSync } from "./hash";
import { CapitalLedgerEngine } from "./ledger";
import { migrateV1ToV2, recoverV1PansForInvestors, type V1Database } from "./migrate";
import { createSeededEngine } from "./seed";
import type { InvestorAccount, IpoRecord, Paisa } from "./types";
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
  formatAllotmentRupees,
  formatPanFreeAllotmentSummary,
  getManualPickShareOptions,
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
  clearRememberedPassphrase,
  createInMemoryKeyStore,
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

  it("#141 One-time remembered vault passphrase wraps with non-extractable AES-GCM key, auto-unlocks silently on reload, and disables idle auto-lock when active", async () => {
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

    // Wrap & persist remembered passphrase with non-extractable WebCrypto AES-GCM key
    const saved = await saveRememberedPassphrase(pass, { storage, keyStore });
    expect(saved).toBe(true);
    expect(hasRememberedPassphraseRecord(storage)).toBe(true);

    // Ciphertext in localStorage must NEVER contain plaintext passphrase
    const rawStored = storage.getItem(REMEMBERED_PASSPHRASE_STORAGE) ?? "";
    expect(rawStored).not.toContain(pass);
    const wrapKey = await keyStore.getKey();
    expect(wrapKey).not.toBeNull();
    expect(wrapKey!.extractable).toBe(false);

    // Simulated reload: silently unwrap passphrase and decrypt passphrase-protected local cache
    const reloadedPass = await loadRememberedPassphrase({ storage, keyStore });
    expect(reloadedPass).toBe(pass);
    const cache = loadLocalEncryptedCache(storage)!;
    expect(isLocalDeviceKeyPayload(cache.encryptedPayload)).toBe(false);
    const restoredSnap = await decryptLocalCacheSnapshot(cache, reloadedPass!);
    expect(restoredSnap.panVault?.pans["INV-1"]).toBe("ABCDE1234F");

    // Explicit 5-minute idle auto-lock preference: defaults OFF when Remember-on-device is ON,
    // defaults ON when Remember-on-device is OFF, and always honors explicit user toggle.
    expect(isIdleAutoLockEnabled(storage)).toBe(false);
    expect(shouldRunIdleAutoLock({ autoLockEnabled: false, locked: false, rememberedActive: true })).toBe(false);
    expect(shouldRunIdleAutoLock({ autoLockEnabled: true, locked: false, rememberedActive: true })).toBe(true);
    expect(shouldRunIdleAutoLock({ autoLockEnabled: true, locked: true, rememberedActive: false })).toBe(false);
    setIdleAutoLockEnabled(true, storage);
    expect(isIdleAutoLockEnabled(storage)).toBe(true);
    setIdleAutoLockEnabled(false, storage);
    expect(isIdleAutoLockEnabled(storage)).toBe(false);

    // Preference toggle persists cleanly
    setRememberOnDeviceEnabled(false, storage);
    expect(isRememberOnDeviceEnabled(storage)).toBe(false);
  });

  it("#142 Manual Lock, Forget on this device, and Google Sign-Out wipe remembered key + ciphertext and re-engage passphrase gate", async () => {
    const storage = makeMemoryStorage();
    const keyStore = createInMemoryKeyStore();
    const pass = "ArpitVault#2026";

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
    expect(await saveRememberedPassphrase(pass, { storage, keyStore })).toBe(true);
    expect(await loadRememberedPassphrase({ storage, keyStore })).toBe(pass);

    // Clearing remembered passphrase wipes BOTH localStorage ciphertext AND wrapping key
    await clearRememberedPassphrase({ storage, keyStore });
    expect(hasRememberedPassphraseRecord(storage)).toBe(false);
    expect(storage.getItem(REMEMBERED_PASSPHRASE_STORAGE)).toBeNull();
    expect(await keyStore.getKey()).toBeNull();
    expect(await loadRememberedPassphrase({ storage, keyStore })).toBeNull();

    // After wipe, lock/sign-out still engages the blocking passphrase vault gate
    expect(shouldRequirePassphraseOnLockOrSignOut({ hasSavedPans: false, storage })).toBe(true);
  });

  it("#143 Crypto hardening in rememberedPassphrase.ts: AAD mismatch, bad base64, invalid IV, truncated ct, wrong key, IDB failure, and QuotaExceededError rollback", async () => {
    const pass = "ArpitVault#2026";
    const storage = makeMemoryStorage();
    const keyStore = createInMemoryKeyStore();

    // 1. Valid save & load with AAD
    expect(await saveRememberedPassphrase(pass, { storage, keyStore })).toBe(true);
    expect(await loadRememberedPassphrase({ storage, keyStore })).toBe(pass);

    // 2. AAD mismatch fails decryption (encrypt with same key without AAD -> load must return null)
    const activeKey = (await keyStore.getKey())!;
    const rawIv = crypto.getRandomValues(new Uint8Array(12));
    const ctWithoutAad = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: rawIv },
      activeKey,
      new TextEncoder().encode(pass)
    );
    const toB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
    storage.setItem(
      REMEMBERED_PASSPHRASE_STORAGE,
      JSON.stringify({ v: 1, iv: toB64(rawIv), ct: toB64(new Uint8Array(ctWithoutAad)) })
    );
    expect(await loadRememberedPassphrase({ storage, keyStore })).toBeNull();

    // Also test wrong AAD string
    const ctWrongAad = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: rawIv, additionalData: new TextEncoder().encode(REMEMBERED_PASSPHRASE_AAD + ":tampered") },
      activeKey,
      new TextEncoder().encode(pass)
    );
    storage.setItem(
      REMEMBERED_PASSPHRASE_STORAGE,
      JSON.stringify({ v: 1, iv: toB64(rawIv), ct: toB64(new Uint8Array(ctWrongAad)) })
    );
    expect(await loadRememberedPassphrase({ storage, keyStore })).toBeNull();

    // 3. Malformed base64 -> null
    storage.setItem(REMEMBERED_PASSPHRASE_STORAGE, JSON.stringify({ v: 1, iv: "!!!bad!!!", ct: "AAAA" }));
    expect(await loadRememberedPassphrase({ storage, keyStore })).toBeNull();

    // 4. Invalid IV length (11 bytes & 16 bytes) -> null
    const validCtB64 = toB64(new Uint8Array(32));
    storage.setItem(
      REMEMBERED_PASSPHRASE_STORAGE,
      JSON.stringify({ v: 1, iv: toB64(new Uint8Array(11)), ct: validCtB64 })
    );
    expect(await loadRememberedPassphrase({ storage, keyStore })).toBeNull();
    storage.setItem(
      REMEMBERED_PASSPHRASE_STORAGE,
      JSON.stringify({ v: 1, iv: toB64(new Uint8Array(16)), ct: validCtB64 })
    );
    expect(await loadRememberedPassphrase({ storage, keyStore })).toBeNull();

    // 5. Truncated ciphertext (< 16 bytes) -> null
    storage.setItem(
      REMEMBERED_PASSPHRASE_STORAGE,
      JSON.stringify({ v: 1, iv: toB64(new Uint8Array(12)), ct: toB64(new Uint8Array(15)) })
    );
    expect(await loadRememberedPassphrase({ storage, keyStore })).toBeNull();

    // 6. Wrong key in keyStore -> null
    expect(await saveRememberedPassphrase(pass, { storage, keyStore })).toBe(true);
    const otherKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    await keyStore.setKey(otherKey);
    expect(await loadRememberedPassphrase({ storage, keyStore })).toBeNull();

    // 7. IndexedDB setKey failure -> returns false and leaves prior working envelope intact
    expect(await saveRememberedPassphrase(pass, { storage, keyStore })).toBe(true);
    const failingIdbStore: KeyStoreAdapter = {
      getKey: () => keyStore.getKey(),
      setKey: async () => {
        throw new Error("IDB write blocked");
      },
      deleteKey: () => keyStore.deleteKey(),
    };
    expect(await saveRememberedPassphrase("NewPass#9999", { storage, keyStore: failingIdbStore })).toBe(false);
    expect(await loadRememberedPassphrase({ storage, keyStore })).toBe(pass);

    // 8. QuotaExceededError on initial save -> returns false AND deletes orphan key
    const emptyKeyStore = createInMemoryKeyStore();
    const quotaStorage: Storage = {
      ...makeMemoryStorage(),
      setItem() {
        throw new DOMException("QuotaExceededError", "QuotaExceededError");
      },
    };
    expect(await saveRememberedPassphrase(pass, { storage: quotaStorage, keyStore: emptyKeyStore })).toBe(false);
    expect(await emptyKeyStore.getKey()).toBeNull();

    // 9. QuotaExceededError when replacing an existing working envelope -> rolls back to previous key
    //    so prior working envelope remains decryptable!
    const rollbackStorage = makeMemoryStorage();
    const rollbackKeys = createInMemoryKeyStore();
    expect(await saveRememberedPassphrase(pass, { storage: rollbackStorage, keyStore: rollbackKeys })).toBe(true);
    const quotaAfterFirst: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
      getItem: (k) => rollbackStorage.getItem(k),
      removeItem: (k) => rollbackStorage.removeItem(k),
      setItem: () => {
        throw new DOMException("QuotaExceededError", "QuotaExceededError");
      },
    };
    expect(
      await saveRememberedPassphrase("ReplacementPass#999", { storage: quotaAfterFirst, keyStore: rollbackKeys })
    ).toBe(false);
    expect(await loadRememberedPassphrase({ storage: rollbackStorage, keyStore: rollbackKeys })).toBe(pass);
  });

  it("#144 App.tsx routes all Remember toggles through updateRememberDevice, persists across all 6 entry points, clears per-IPO cache on lock/sign-out, and shows Unlocking splash", () => {
    const appPath = path.resolve(__dirname, "../App.tsx");
    const appSource = fs.readFileSync(appPath, "utf8");

    // No direct checkbox bypass of updateRememberDevice: setRememberDevice & setRememberOnDeviceEnabled
    // are invoked ONLY inside the single updateRememberDevice helper (exact count = 1 each).
    expect((appSource.match(/setRememberDevice\(/g) ?? []).length).toBe(1);
    expect((appSource.match(/setRememberOnDeviceEnabled\(/g) ?? []).length).toBe(1);
    // All 6 entry points call persistRememberedPassphraseIfEnabled
    const calls = appSource.match(/persistRememberedPassphraseIfEnabled\(/g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(7); // 6 entry points + updateRememberDevice

    // Honest notification on storage failure (never blindly claims remembered if saved === false)
    expect(appSource).toContain("could not remember on this device");

    // Startup Unlocking... splash prevents ₹0 flash
    expect(appSource).toContain("vault-unlock-splash");
    expect(appSource).toContain("Unlocking…");

    // Per-IPO cache cleared inside lockVaultAndWipeMemory
    const lockBlock = appSource.slice(
      appSource.indexOf("const lockVaultAndWipeMemory"),
      appSource.indexOf("const lockVaultAndWipeMemory") + 400
    );
    expect(lockBlock).toContain("setAllotmentCacheByIpo({})");

    // No raw MAINBOARD_ACTIVE enum in IPO header
    expect(appSource).toContain("formatIpoHeaderMeta(activeIpo)");
    expect(appSource).not.toContain("{activeIpo.board.toUpperCase()} · {profile.id}");
  });

  it("#145 Save race guard, manual-pick hasApplication + dedupe, summary reconciliation, rupee value, and PAN-free Copy Summary", () => {
    // 1. Save race guard
    expect(canApplyAllotmentPreview({ running: true, selectedCount: 5 })).toBe(false);
    expect(canApplyAllotmentPreview({ running: false, selectedCount: 0 })).toBe(false);
    expect(canApplyAllotmentPreview({ running: false, selectedCount: 3 })).toBe(true);

    // 2. Manual-pick guard + dedupe
    const unloggedRow = {
      rowKey: "inv:1",
      investorId: "1",
      investorFullName: "Aarav Mehta",
      maskedPan: "AAAAA****A",
      sharesApplied: 27,
      isDraft: false,
      hasApplication: false,
      workerStatus: "allotted" as const,
      allottedShares: 0,
      group: "verification_required" as const,
      needsManualPick: true,
      candidateRecords: [
        { allottedShares: 0, appliedShares: 27 },
        { allottedShares: 0, appliedShares: 27 },
        { allottedShares: 27, appliedShares: 27 },
      ],
      selectable: false,
      selected: false,
    };
    expect(getManualPickShareOptions(unloggedRow)).toEqual([]);
    const loggedRow = { ...unloggedRow, hasApplication: true, applicationId: "APP-1" };
    expect(getManualPickShareOptions(loggedRow)).toEqual([0, 27]);

    // 3. Rupee value formatting
    expect(formatAllotmentRupees(27, 53900)).toBe("₹14,553");
    expect(formatAllotmentRupees(0, 53900)).toBe("");

    // 4. Summary reconciliation & PAN-free Copy Summary
    const sampleRows = [
      {
        ...loggedRow,
        rowKey: "app:1",
        investorFullName: "Aarav Mehta",
        maskedPan: "AAAAP****A",
        allottedShares: 27,
        group: "allotted" as const,
        needsManualPick: false,
      },
      {
        ...loggedRow,
        rowKey: "app:2",
        investorId: "2",
        investorFullName: "Bhavna Shah",
        maskedPan: "AAAAP****B",
        allottedShares: 0,
        group: "not_allotted" as const,
        needsManualPick: false,
      },
      {
        ...loggedRow,
        rowKey: "app:3",
        investorId: "3",
        investorFullName: "Chirag Patel",
        maskedPan: "AAAAP****C",
        allottedShares: 0,
        group: "verification_required" as const,
        needsManualPick: true,
      },
      {
        ...loggedRow,
        rowKey: "app:4",
        investorId: "4",
        investorFullName: "Divya Nair",
        maskedPan: "AAAAP****D",
        allottedShares: 0,
        group: "error" as const,
        needsManualPick: false,
      },
      {
        ...unloggedRow,
        rowKey: "inv:5",
        investorId: "5",
        investorFullName: "Eshan Verma",
        maskedPan: "AAAAP****E",
        allottedShares: 0,
        group: "did_not_apply" as const,
        needsManualPick: false,
      },
    ];
    const summaryCounts = summarizeAllotmentRows(sampleRows);
    expect(summaryCounts).toEqual({
      allotted: 1,
      notAllotted: 1,
      verification: 1,
      error: 1,
      didNotApply: 1,
      total: 5,
    });

    const whatsappText = formatPanFreeAllotmentSummary({
      ipoName: "Apex Precision Ltd",
      rows: sampleRows,
      pricePerSharePaisa: 53900,
      checkedAt: "2026-12-27T18:00:00+05:30",
    });
    expect(whatsappText).toContain("Apex Precision Ltd");
    expect(whatsappText).toContain("Aarav Mehta — 27 sh (₹14,553)");
    expect(whatsappText).toContain("Allotted: 1");
    expect(whatsappText).toContain("Verify: 1");
    expect(whatsappText).toContain("Failed: 1");
    expect(whatsappText).toContain("Not Applied: 1");
    // ZERO PAN strings or masked PAN strings
    expect(whatsappText).not.toMatch(/[A-Z]{5}\d{4}[A-Z]/);
    expect(whatsappText).not.toContain("AAAAP");
    expect(whatsappText).not.toContain("****");
  });
});
