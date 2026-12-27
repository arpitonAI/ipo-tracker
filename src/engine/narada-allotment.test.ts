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
  resolveManualMultiBidPick,
  RETRY_BACKOFF_MS,
  runAllotmentCheckBatch,
  type CheckerInvestorTarget,
} from "../services/allotmentRunner";
import {
  decryptLocalCacheSnapshot,
  isLocalDeviceKeyPayload,
  persistLocalMutation,
  shouldRequirePassphraseOnLockOrSignOut,
  stripPanVaultFromSnapshot,
} from "../services/localState";
import { buildCloudVaultDocument, decryptCloudVaultDocument, loadLocalEncryptedCache } from "../services/firebaseSync";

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

    // Confirm bank block on app2 so we can verify blocked capital stays untouched on not_found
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

    // Gemini #12: later worker_error NEVER overwrites existing registrar_verified allotted status
    engine.recordAllotmentCheck({
      applicationId: app1.id, checkedAt: "2026-12-23T22:00:00+05:30", bankDate: "2026-12-23",
      status: "error_unavailable", allottedShares: 0, provenance: "worker_error",
      errorClass: "timeout", idempotencyKey: "later-err-1",
    });
    expect(engine.applications.get(app1.id)!.allotmentStatus).toBe("allotted");
    expect(engine.applications.get(app1.id)!.allottedShares).toBe(150);
    expect(engine.applications.get(app1.id)!.latestCheckStatus).toBe("error_unavailable");
    expect(engine.applications.get(app1.id)!.hasUnresolvedLatestCheck).toBe(true);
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
});
