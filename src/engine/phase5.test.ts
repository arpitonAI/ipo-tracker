// Phase 5 Production & Migration Unit Tests (100% fictional data; zero real PANs).
import { describe, expect, it } from "vitest";
import { getPostRestoreUiReset } from "../App";
import { CapitalLedgerEngine } from "./ledger";
import { createSeededEngine, PROTOTYPE_NOW_ISO } from "./seed";
import { validateBackupSnapshot } from "./backup-validator";
import { migrateV1ToV2, computeMigratedPanHash, sha256HexSync, type V1Database } from "./migrate";
import { rs } from "./types";
import {
  buildCloudVaultDocument,
  decryptCloudVaultDocument,
  compareAndSwapCloudVault,
  SyncConflictError,
  type TransactionalVaultStore,
  evaluateSyncAction,
  flushOfflineOutbox,
  loadOfflineOutbox,
  saveOfflineOutbox,
  type CloudVaultDocument,
} from "../services/firebaseSync";
import { mapLiveIpoToV2Record, mergeLiveFeedIntoEngine, isValidIsoDate, type RawLiveIpoFeed } from "../services/ipoFeed";
import {
  callAllotmentWorker,
  detectWorkerRegistrar,
  decryptPublishedResults,
  redactPanFromText,
  validateDecryptedAllotmentEntries,
  validateWorkerResponse,
} from "../services/allotmentFeed";

function makeMemoryStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

describe("Phase 5 Carry-Over Polish & Hardening (ChatGPT + Gemini Notes)", () => {
  it("#86 ChatGPT Pass 4 note: getPostRestoreUiReset clears summarySheetOpen and planErrors along with workspace state", () => {
    const reset = getPostRestoreUiReset();
    expect(reset.summarySheetOpen).toBe(false);
    expect(reset.planErrors).toEqual([]);
    expect(reset.activeIpoId).toBeNull();
    expect(reset.sheetAppId).toBeNull();
    expect(reset.detailAppId).toBeNull();
    expect(reset.bulkDelayError).toBeNull();
    expect(reset.selectMode).toBe(false);
    expect(reset.selectedIds.size).toBe(0);
  });

  it("#87 Gemini Note 2b: setFinalIssuePrice and validateBackupSnapshot reject finalIssuePricePaisa <= maxEnabledDiscount", () => {
    const engine = createSeededEngine();
    const ipo = [...engine.ipos.values()].find(
      (x) => x.quotas.employee.enabled && x.quotas.employee.discountPerSharePaisa > 0
    )!;
    expect(ipo).toBeDefined();
    const maxDisc = Math.max(
      ipo.quotas.shareholder.enabled ? ipo.quotas.shareholder.discountPerSharePaisa : 0,
      ipo.quotas.employee.enabled ? ipo.quotas.employee.discountPerSharePaisa : 0,
      ipo.quotas.policyholder.enabled ? ipo.quotas.policyholder.discountPerSharePaisa : 0
    );
    expect(maxDisc).toBeGreaterThan(0);

    // Equal to discount -> rejected
    expect(() => engine.setFinalIssuePrice(ipo.id, maxDisc, "bad equal")).toThrow(/strictly greater/i);
    // Below discount -> rejected
    expect(() => engine.setFinalIssuePrice(ipo.id, Math.max(1, maxDisc - 100), "bad lower")).toThrow(
      /strictly greater/i
    );
    // Above discount -> accepted
    engine.setFinalIssuePrice(ipo.id, maxDisc + 1000, "valid final price");
    expect(engine.ipos.get(ipo.id)!.finalIssuePricePaisa).toBe(maxDisc + 1000);

    // Backup validator enforces the exact same rule
    const badSnap = engine.exportState();
    const targetIpo = badSnap.ipos.find((x) => x.id === ipo.id)!;
    targetIpo.finalIssuePricePaisa = maxDisc;
    expect(() => validateBackupSnapshot(badSnap)).toThrow(/strictly greater than max enabled quota discount/i);
  });

  it("#88 Gemini Note 2a: recordAllotmentCheck pre-validates settlement before mutating state", () => {
    const engine = createSeededEngine();
    const empIpo = [...engine.ipos.values()].find(
      (x) => x.quotas.employee.enabled && x.quotas.employee.discountPerSharePaisa > 0
    )!;
    const inv = [...engine.investors.values()].find(
      (x) =>
        ![...engine.applications.values()].some((a) => a.ipoId === empIpo.id && a.investorId === x.id && a.category === "employee")
    )!;
    inv.eligibleEmployeeIpos = [...(inv.eligibleEmployeeIpos ?? []), empIpo.id];
    const empApp = engine.createApplication({
      applicationId: "APP-PREVAL-EMP",
      ipoId: empIpo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "employee",
      lots: 1,
      timestamp: PROTOTYPE_NOW_ISO,
      submitted: true,
    });
    // Force invalid finalIssuePricePaisa <= discount directly to verify pre-validation leaves zero partial state
    empIpo.finalIssuePricePaisa = Math.max(100, empApp.snapshot.discountPerSharePaisa - rs(5));
    engine.appendCapitalEvent({
      idempotencyKey: "blk-preval-emp",
      applicationId: empApp.id,
      type: "BLOCK_CONFIRMED",
      amountPaisa: empApp.snapshot.appliedAmountPaisa,
      bankTransactionDate: "2026-12-26",
      serverReceivedAt: PROTOTYPE_NOW_ISO,
      evidenceReference: "UTR-PREVAL-01",
    });

    const checksBefore = engine.allotmentChecks.length;
    const appEventsBefore = engine.applicationEvents.length;
    expect(() =>
      engine.recordAllotmentCheck({
        applicationId: empApp.id,
        checkedAt: PROTOTYPE_NOW_ISO,
        bankDate: "2026-12-27",
        status: "allotted",
        allottedShares: empApp.snapshot.sharesApplied,
        provenance: "registrar_verified",
        idempotencyKey: "chk-preval-emp-1",
      })
    ).toThrow();

    // Zero partial state mutation!
    expect(engine.allotmentChecks.length).toBe(checksBefore);
    expect(engine.applicationEvents.length).toBe(appEventsBefore);
    expect(engine.applications.get(empApp.id)!.allotmentStatus).toBe("not_checked");
  });

  it("#89 Gemini Note 3: editing planned lots on a draft emits PLAN_CONFIRMED / PLAN_CANCELLED delta events", () => {
    const engine = createSeededEngine();
    const ipo = [...engine.ipos.values()].find((x) => x.board === "mainboard")!;
    const inv = [...engine.investors.values()].find(
      (x) => ![...engine.applications.values()].some((a) => a.ipoId === ipo.id && a.investorId === x.id)
    )!;
    const draft = engine.createApplication({
      applicationId: "APP-DELTA-DRAFT",
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-26T10:00:00+05:30",
      submitted: false,
    });
    const oneLotPaisa = draft.snapshot.appliedAmountPaisa;
    engine.appendCapitalEvent({
      idempotencyKey: "plan-init-delta",
      applicationId: draft.id,
      type: "PLAN_CONFIRMED",
      amountPaisa: oneLotPaisa,
      bankTransactionDate: "2026-12-26",
      serverReceivedAt: "2026-12-26T10:05:00+05:30",
    });
    expect(engine.computePosition(draft.id, PROTOTYPE_NOW_ISO).plannedAmountPaisa).toBe(oneLotPaisa);

    // Increase lots from 1 -> 2: should emit +1 lot PLAN_CONFIRMED delta
    const up = engine.updateApplication({
      applicationId: draft.id,
      expectedRevision: 1,
      deviceId: "dev-1",
      timestamp: "2026-12-26T10:15:00+05:30",
      changes: { lots: 2 },
    });
    expect(up.applied).toBe(true);
    expect(engine.computePosition(draft.id, PROTOTYPE_NOW_ISO).plannedAmountPaisa).toBe(oneLotPaisa * 2);

    // Decrease lots from 2 -> 1: should emit -1 lot PLAN_CANCELLED delta
    const down = engine.updateApplication({
      applicationId: draft.id,
      expectedRevision: 2,
      deviceId: "dev-1",
      timestamp: "2026-12-26T10:25:00+05:30",
      changes: { lots: 1 },
    });
    expect(down.applied).toBe(true);
    expect(engine.computePosition(draft.id, PROTOTYPE_NOW_ISO).plannedAmountPaisa).toBe(oneLotPaisa);
  });
});

describe("Phase 5 Multi-Device Encrypted Sync, Conflict Guard & Offline Outbox", () => {
  it("#90 evaluateSyncAction protects fresh device from overwriting cloud and detects two-device conflicts", () => {
    // Fresh device (empty local) + existing cloud -> MUST pull, NEVER overwrite cloud
    expect(
      evaluateSyncAction(
        { hasLocalData: false, baseRevision: 0, dirty: false, deviceId: "phone", updatedAt: "" },
        { exists: true, revision: 5, deviceId: "macbook", updatedAt: PROTOTYPE_NOW_ISO }
      )
    ).toBe("PULL_CLOUD_REQUIRED");

    // Cloud ahead & local clean -> auto pull
    expect(
      evaluateSyncAction(
        { hasLocalData: true, baseRevision: 4, dirty: false, deviceId: "phone", updatedAt: "" },
        { exists: true, revision: 5, deviceId: "macbook", updatedAt: PROTOTYPE_NOW_ISO }
      )
    ).toBe("PULL_CLOUD_AUTO");

    // Local dirty & cloud unchanged -> push local
    expect(
      evaluateSyncAction(
        { hasLocalData: true, baseRevision: 5, dirty: true, deviceId: "phone", updatedAt: "" },
        { exists: true, revision: 5, deviceId: "macbook", updatedAt: PROTOTYPE_NOW_ISO }
      )
    ).toBe("PUSH_LOCAL");

    // Both local dirty AND cloud advanced -> explicit CONFLICT
    expect(
      evaluateSyncAction(
        { hasLocalData: true, baseRevision: 4, dirty: true, deviceId: "phone", updatedAt: "" },
        { exists: true, revision: 6, deviceId: "macbook", updatedAt: PROTOTYPE_NOW_ISO }
      )
    ).toBe("CONFLICT");
  });

  it("#91 buildCloudVaultDocument + decryptCloudVaultDocument encrypts end-to-end with SHA-256 integrity and zero plaintext PII", async () => {
    const engine = createSeededEngine();
    const pass = "phase5-vault-passphrase-2026";
    const doc = await buildCloudVaultDocument({
      snapshot: engine.exportState(),
      passphrase: pass,
      revision: 3,
      deviceId: "dev-macbook-1",
      nowIso: PROTOTYPE_NOW_ISO,
    });

    // Vault envelope has strict allowed keys and zero plaintext investor names/PANs
    expect(doc.schemaVersion).toBe(2);
    expect(doc.revision).toBe(3);
    expect(doc.checksumSha256).toHaveLength(64);
    expect(Object.keys(doc).sort()).toEqual([
      "checksumSha256",
      "deviceId",
      "encryptedPayload",
      "revision",
      "schemaVersion",
      "summary",
      "updatedAt",
    ]);
    expect(doc.encryptedPayload).not.toContain("Aarav");

    // Round-trip decryption succeeds and matches state
    const restored = await decryptCloudVaultDocument(doc, pass);
    expect(restored.investors.length).toBe(engine.investors.size);
    expect(restored.applications.length).toBe(engine.applications.size);

    // Tampered checksum is rejected before decryption
    const tampered: CloudVaultDocument = { ...doc, checksumSha256: "0".repeat(64) };
    await expect(decryptCloudVaultDocument(tampered, pass)).rejects.toThrow(/checksum mismatch/i);
  });

  it("#92 Offline outbox queues encrypted vault write and flushes cleanly when back online", async () => {
    const storage = makeMemoryStorage();
    const engine = createSeededEngine();
    const vaultDoc = await buildCloudVaultDocument({
      snapshot: engine.exportState(),
      passphrase: "offline-queue-passphrase",
      revision: 7,
      deviceId: "dev-phone-1",
      nowIso: PROTOTYPE_NOW_ISO,
    });

    saveOfflineOutbox({ uid: "uid-fictional-1", vaultDoc, expectedBaseRevision: 6, queuedAt: PROTOTYPE_NOW_ISO }, storage);
    expect(loadOfflineOutbox(storage)?.vaultDoc.revision).toBe(7);

    const uploaded: CloudVaultDocument[] = [];
    const flushRes = await flushOfflineOutbox(
      "uid-fictional-1",
      async (_uid, d) => {
        uploaded.push(d);
      },
      storage
    );
    expect(flushRes).toMatchObject({ flushed: true, revision: 7 });
    expect(uploaded).toHaveLength(1);
    expect(loadOfflineOutbox(storage)).toBeNull();
  });
});

describe("Phase 5 Live IPO Feed Adapter & Allotment Worker Helpers", () => {
  it("#93 mergeLiveFeedIntoEngine maps NSE feed as estimated and never overwrites user-verified timelines", () => {
    const engine = new CapitalLedgerEngine();
    const feed: RawLiveIpoFeed = {
      source: "NSE",
      generated: "2026-12-27T06:00:00Z",
      ipos: [
        {
          id: "CONCEPTIA",
          name: "Conceptia Technologies Limited",
          type: "SME",
          open: "2026-12-28",
          close: "2026-12-30",
          priceLow: 77,
          priceHigh: 81,
          lot: 1600,
          registrar: "MUFG Intime India",
          status: "upcoming",
        },
        {
          id: "INCOMPLETE",
          name: "Missing Lot IPO",
          type: "Mainboard",
          priceHigh: 100,
          lot: null,
        },
      ],
    };

    const mapped = mapLiveIpoToV2Record(feed.ipos[0]!, "2026-12-27", feed.generated);
    expect(mapped).not.toBeNull();
    expect(mapped!.timelineStatus).toBe("estimated");
    expect(mapped!.upperBandPaisa).toBe(8100);
    expect(mapped!.board).toBe("sme");

    const r1 = mergeLiveFeedIntoEngine(engine, feed, "2026-12-27");
    expect(r1.added).toBe(1);
    expect(r1.skippedIncomplete).toBe(1);

    // User verifies the IPO timeline with official RHP date
    const ipoId = "IPO-LIVE-CONCEPTIA";
    const ipo = engine.ipos.get(ipoId)!;
    ipo.timelineStatus = "verified";
    ipo.asbaUnlockDatetime = "2027-01-02T17:00:00+05:30";

    // Subsequent feed refresh must NEVER overwrite verified timeline!
    const r2 = mergeLiveFeedIntoEngine(engine, feed, "2026-12-28");
    expect(r2.skippedVerified).toBe(1);
    expect(engine.ipos.get(ipoId)!.asbaUnlockDatetime).toBe("2027-01-02T17:00:00+05:30");
  });

  it("#94 Allotment worker registrar detection & auth guard", async () => {
    expect(detectWorkerRegistrar("MUFG Intime India Private Limited")).toBe("mufg");
    expect(detectWorkerRegistrar("Link Intime India")).toBe("mufg");
    expect(detectWorkerRegistrar("KFin Technologies Limited")).toBe("kfintech");
    expect(detectWorkerRegistrar("Bigshare Services Pvt Ltd")).toBe("bigshare");
    expect(detectWorkerRegistrar("Unknown RTA")).toBe("");

    await expect(callAllotmentWorker("/ipos", { registrar: "mufg" }, "")).rejects.toThrow(/Sign in with Google/i);
  });
});

describe("Phase 5 Non-Destructive v1 -> v2 Migration", () => {
  it("#95 migrates empty v1 database cleanly and passes validateBackupSnapshot", () => {
    const empty: V1Database = { accounts: [], ipos: [], apps: [] };
    const res = migrateV1ToV2(empty, PROTOTYPE_NOW_ISO);
    expect(res.summary.investorsMigrated).toBe(0);
    expect(res.summary.iposMigrated).toBe(0);
    expect(res.summary.applicationsMigrated).toBe(0);
    expect(res.rawV1Preserved).toBe(JSON.stringify(empty));
    expect(() => validateBackupSnapshot(res.snapshot)).not.toThrow();
  });

  it("#96 migrates populated v1 database with A-Z sorting, multiple quotas/allotments, masked PANs, and idempotency", () => {
    // 100% fictional v1 dataset
    const v1: V1Database = {
      accounts: [
        { id: "a2", name: "Zoya Sharma HUF", pan: "9988", broker: "Zerodha", demat: "1208160012349988", bank: "HDFC" },
        { id: "a1", name: "Ananya Verma", pan: "1122", broker: "Groww", demat: "1208870098761122", bank: "ICICI" },
      ],
      ipos: [
        {
          id: "i1",
          name: "Fictional Solar Ltd",
          type: "Mainboard",
          open: "2026-12-20",
          close: "2026-12-22",
          allotd: "2026-12-23",
          listd: "2026-12-25",
          lo: "480",
          hi: "500",
          lot: "30",
          empDisc: "25",
          registrar: "KFin Technologies",
        },
      ],
      apps: [
        {
          id: "p1",
          ipo: "i1",
          acct: "a1",
          cat: "Retail",
          lots: 1,
          date: "2026-12-20",
          mandate: "Accepted",
          allot: "Allotted",
          shares: 30,
          refund: "no",
        },
        {
          id: "p2",
          ipo: "i1",
          acct: "a1",
          cat: "Employee",
          lots: 1,
          date: "2026-12-20",
          mandate: "Accepted",
          allot: "Not allotted",
          shares: 0,
          refund: "yes",
        },
        {
          id: "p3",
          ipo: "i1",
          acct: "a2",
          cat: "Retail",
          lots: 1,
          date: "2026-12-21",
          mandate: "Rejected",
          allot: "Awaiting",
        },
      ],
    };

    const res1 = migrateV1ToV2(v1, PROTOTYPE_NOW_ISO);
    const res2 = migrateV1ToV2(v1, PROTOTYPE_NOW_ISO);

    // Sorted A-Z by full name!
    expect(res1.snapshot.investors.map((i) => i.fullName)).toEqual(["Ananya Verma", "Zoya Sharma HUF"]);
    expect(res1.snapshot.investors[1]!.entityType).toBe("huf");
    expect(res1.summary.investorsMigrated).toBe(2);
    expect(res1.summary.iposMigrated).toBe(1);
    expect(res1.summary.applicationsMigrated).toBe(3);
    expect(res1.summary.skippedApplications).toBe(0);

    // Strictly validated by backup-validator (including full ledger-rule replay!)
    expect(() => validateBackupSnapshot(res1.snapshot)).not.toThrow();

    // Idempotent counts
    expect(res2.summary).toEqual(res1.summary);

    // Untouched raw v1 backup preserved
    expect(JSON.parse(res1.rawV1Preserved)).toEqual(v1);
  });

  it("#97 rejects malformed v1 payloads safely", () => {
    expect(() => migrateV1ToV2(null)).toThrow(/JSON object/i);
    expect(() => migrateV1ToV2([])).toThrow(/JSON object/i);
    expect(() => migrateV1ToV2({ accounts: [] })).toThrow(/must all be arrays/i);
  });
});

describe("Phase 5 Pass 2 Hardening (transactional sync, honest migration, feeds, validator)", () => {
  const mkDoc = async (revision: number): Promise<CloudVaultDocument> =>
    buildCloudVaultDocument({
      snapshot: createSeededEngine().exportState(),
      passphrase: "pass2-vault-passphrase",
      revision,
      deviceId: "dev-pass2",
      nowIso: PROTOTYPE_NOW_ISO,
    });

  const mkStore = (initial: CloudVaultDocument | null) => {
    let current = initial;
    const store: TransactionalVaultStore = {
      runTransaction: async (fn) =>
        fn({
          get: async () => current,
          set: (_u, d) => {
            current = d;
          },
        }),
    };
    return { store, get: () => current };
  };

  it("#98 firebaseSync transactional CAS rejects stale base revisions and never overwrites the cloud", async () => {
    const cloud = await mkDoc(5);
    const { store, get } = mkStore(cloud);
    // Correct base -> commits rev 6
    await compareAndSwapCloudVault(store, "uid-x", await mkDoc(6), 5);
    expect(get()!.revision).toBe(6);
    // Stale writer that still believes base is 5 -> conflict, cloud untouched
    await expect(compareAndSwapCloudVault(store, "uid-x", await mkDoc(6), 5)).rejects.toBeInstanceOf(SyncConflictError);
    expect(get()!.revision).toBe(6);
    // Revision must be exactly expectedBaseRevision + 1
    await expect(compareAndSwapCloudVault(store, "uid-x", await mkDoc(9), 6)).rejects.toThrow(/Strict CAS violation/);
    expect(get()!.revision).toBe(6);
  });

  it("#99 firebaseSync fresh-device (baseRevision 0) with local data and existing cloud is a CONFLICT; outbox keeps item on conflict", async () => {
    expect(
      evaluateSyncAction(
        { hasLocalData: true, baseRevision: 0, dirty: false, deviceId: "new-phone", updatedAt: "" },
        { exists: true, revision: 3, deviceId: "macbook", updatedAt: PROTOTYPE_NOW_ISO }
      )
    ).toBe("CONFLICT");
    // Fresh device pushing rev 1 against an existing cloud rev 3 fails CAS
    const { store, get } = mkStore(await mkDoc(3));
    await expect(compareAndSwapCloudVault(store, "uid-x", await mkDoc(1), 0)).rejects.toBeInstanceOf(SyncConflictError);
    expect(get()!.revision).toBe(3);

    const storage = makeMemoryStorage();
    const queued = await mkDoc(2);
    saveOfflineOutbox({ uid: "uid-x", vaultDoc: queued, expectedBaseRevision: 1, queuedAt: PROTOTYPE_NOW_ISO }, storage);
    await expect(
      flushOfflineOutbox(
        "uid-x",
        async (_u, d, base) => {
          await compareAndSwapCloudVault(store, "uid-x", d, base);
        },
        storage
      )
    ).rejects.toBeInstanceOf(SyncConflictError);
    expect(loadOfflineOutbox(storage)?.expectedBaseRevision).toBe(1);
    expect(get()!.revision).toBe(3);
  });

  const v1Fixture = (): V1Database => ({
    accounts: [
      { id: "a1", name: "Ananya Verma", pan: "1122", broker: "Groww", demat: "1208870098761122", bank: "ICICI" },
      { id: "a2", name: "Zoya Sharma HUF", pan: "9988", broker: "Zerodha", demat: "1208160012349988", bank: "HDFC" },
    ],
    ipos: [
      {
        id: "i1",
        name: "Fictional Solar Ltd",
        type: "Mainboard",
        open: "2026-12-01",
        close: "2026-12-03",
        allotd: "2026-12-04",
        listd: "2026-12-08",
        lo: "480",
        hi: "500",
        lot: "30",
        registrar: "KFin Technologies",
      },
    ],
    apps: [],
  });

  it("#100 migrate: no synthetic bank refs; mandate Pending/Accepted -> PLAN_CONFIRMED with Rs 0 blocked", () => {
    const v1 = v1Fixture();
    v1.apps = [
      { id: "p1", ipo: "i1", acct: "a1", cat: "Retail", lots: 1, date: "2026-12-01", mandate: "Pending", allot: "Awaiting" },
      { id: "p2", ipo: "i1", acct: "a2", cat: "Retail", lots: 1, date: "2026-12-01", mandate: "Accepted", allot: "Awaiting" },
    ];
    const res = migrateV1ToV2(v1, PROTOTYPE_NOW_ISO);
    expect(res.summary.applicationsMigrated).toBe(2);
    expect(res.snapshot.capitalEvents.some((e) => e.type === "BLOCK_CONFIRMED" || e.type === "RELEASE_CONFIRMED")).toBe(false);
    expect(JSON.stringify(res.snapshot)).not.toContain("V1-MIG-");
    for (const ev of res.snapshot.capitalEvents) expect(ev.evidenceReference ?? "").not.toMatch(/V1-MIG/);
    const eng = new CapitalLedgerEngine();
    eng.restoreState(res.snapshot);
    for (const app of eng.applications.values()) {
      const pos = eng.computePosition(app.id, PROTOTYPE_NOW_ISO);
      expect(pos.confirmedBlockedPaisa).toBe(0);
      expect(pos.plannedAmountPaisa).toBeGreaterThan(0);
    }
    expect(res.snapshot.capitalEvents.filter((e) => e.type === "PLAN_CONFIRMED")).toHaveLength(2);
  });

  it("#101 migrate: historical settled v1 allotments do not inflate live Pending Confirmation", () => {
    const v1 = v1Fixture();
    v1.apps = [
      { id: "p1", ipo: "i1", acct: "a1", cat: "Retail", lots: 1, date: "2026-12-01", mandate: "Accepted", allot: "Allotted", shares: 30, refund: "no" },
      { id: "p2", ipo: "i1", acct: "a2", cat: "Retail", lots: 1, date: "2026-12-01", mandate: "Accepted", allot: "Not allotted", shares: 0, refund: "yes" },
    ];
    const res = migrateV1ToV2(v1, PROTOTYPE_NOW_ISO);
    expect(res.summary.applicationsMigrated).toBe(2);
    expect(res.snapshot.capitalEvents.some((e) => e.type === "RELEASE_CONFIRMED" || e.type === "BLOCK_CONFIRMED")).toBe(false);
    const eng = new CapitalLedgerEngine();
    eng.restoreState(res.snapshot);
    let pendingCount = 0;
    let pendingAmount = 0;
    for (const app of eng.applications.values()) {
      const pos = eng.computePosition(app.id, PROTOTYPE_NOW_ISO);
      if (pos.state === "PENDING_CONFIRMATION") pendingCount += 1;
      pendingAmount += pos.pendingBankConfirmationPaisa;
      expect(app.allotmentStatus === "allotted" || app.allotmentStatus === "not_allotted").toBe(true);
    }
    expect(pendingCount).toBe(0);
    expect(pendingAmount).toBe(0);
  });

  it("#102 migrate: missing allotted shares are never guessed as 1 lot (left 0 / unconfirmed)", () => {
    const v1 = v1Fixture();
    v1.apps = [
      { id: "p1", ipo: "i1", acct: "a1", cat: "Retail", lots: 2, date: "2026-12-01", mandate: "Accepted", allot: "Allotted" },
    ];
    const res = migrateV1ToV2(v1, PROTOTYPE_NOW_ISO);
    const app = res.snapshot.applications[0]!;
    expect(app.allottedShares).toBe(0);
    expect(app.allotmentStatus).toBe("not_checked");
    expect(res.warnings.some((w) => /unconfirmed/.test(w))).toBe(true);
  });

  it("#103 migrate: panHash is computed strictly from the normalized identifier alone (no accountId)", () => {
    expect(sha256HexSync("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256HexSync("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    const v1 = v1Fixture();
    v1.accounts[1]!.pan = " 1122 ";
    const res = migrateV1ToV2(v1, PROTOTYPE_NOW_ISO);
    const expected = computeMigratedPanHash({ pan: "1122" });
    for (const inv of res.snapshot.investors) {
      expect(inv.panHash).toBe(expected);
      expect(inv.panHash).not.toContain(inv.id);
    }
    expect(computeMigratedPanHash({ panFull: "abcde1234f" })).toBe("v1-pan-" + sha256HexSync("ABCDE1234F"));
  });

  it("#104 migrate: collision-free sanitized IDs and no synthetic last-4 on mask collisions", () => {
    const v1 = v1Fixture();
    v1.accounts = [
      { id: "a 1", name: "Alpha One", pan: "1122" },
      { id: "a#1", name: "Beta Two", pan: "1122" },
      { id: "a1", name: "Gamma Three", pan: "3344" },
    ];
    v1.apps = [
      { id: "p 1", ipo: "i1", acct: "a1", cat: "Retail", lots: 1, mandate: "Pending" },
    ];
    const res = migrateV1ToV2(v1, PROTOTYPE_NOW_ISO);
    const ids = res.snapshot.investors.map((i) => i.id);
    expect(new Set(ids).size).toBe(3);
    expect(res.summary.investorsMigrated).toBe(3);
    const masks = res.snapshot.investors.map((i) => i.maskedPan).sort();
    // Same real last-4 stays as the real mask; no fabricated 2000+ suffixes
    expect(masks).toEqual(["XXXXX1122X", "XXXXX1122X", "XXXXX3344X"]);
    expect(res.summary.applicationsMigrated).toBe(1);
  });

  it("#105 migrate: raw v1 backup preserved untouched and duplicate-inference never drops applications", () => {
    const v1 = v1Fixture();
    v1.accounts.push({ id: "a3", name: "Ananya Copy", pan: "1122" });
    v1.apps = [
      { id: "p1", ipo: "i1", acct: "a1", cat: "Retail", lots: 1, mandate: "Accepted", allot: "Awaiting" },
      { id: "p2", ipo: "i1", acct: "a3", cat: "Retail", lots: 1, mandate: "Accepted", allot: "Awaiting" },
      { id: "p3", ipo: "i1", acct: "a2", cat: "Retail", lots: 1, mandate: "Accepted", allot: "Awaiting" },
    ];
    const before = JSON.stringify(v1);
    const res = migrateV1ToV2(v1, PROTOTYPE_NOW_ISO);
    expect(JSON.stringify(v1)).toBe(before);
    expect(res.rawV1Preserved).toBe(before);
    expect(res.summary.applicationsMigrated).toBe(3);
    expect(res.snapshot.applications).toHaveLength(3);
    expect(res.summary.skippedApplications).toBe(0);
    for (const app of res.snapshot.applications) {
      const inv = res.snapshot.investors.find((i) => i.id === app.investorId)!;
      expect(app.snapshot.panHash).toBe(inv.panHash);
    }
  });

  const feedEntry = (over: Partial<RawLiveIpoFeed["ipos"][number]> = {}) => ({
    id: "CONCEPTIA",
    name: "Conceptia Technologies Limited",
    type: "SME",
    open: "2026-12-28",
    close: "2026-12-30",
    priceLow: 77,
    priceHigh: 81,
    lot: 1600,
    registrar: "MUFG Intime India",
    status: "upcoming",
    ...over,
  });

  it("#106 ipoFeed: IPOs with applications keep timeline/pricing; liveId dedup; invalid dates rejected", () => {
    const engine = new CapitalLedgerEngine();
    const feed: RawLiveIpoFeed = { source: "NSE", ipos: [feedEntry()] };
    mergeLiveFeedIntoEngine(engine, feed, "2026-12-27");
    const ipo = engine.ipos.get("IPO-LIVE-CONCEPTIA")!;
    expect(ipo.liveId).toBe("CONCEPTIA");
    // Simulate a migrated v1 IPO carrying the same liveId under a different v2 id
    const migrated = structuredClone(ipo);
    engine.ipos.delete(ipo.id);
    migrated.id = "IPO-V1-i9";
    engine.addIpo(migrated);
    const dupFeed: RawLiveIpoFeed = { source: "NSE", ipos: [feedEntry(), feedEntry({ name: "Duplicate row" })] };
    const r = mergeLiveFeedIntoEngine(engine, dupFeed, "2026-12-27");
    expect(r.added).toBe(0);
    expect(r.skippedDuplicates).toBe(1);
    expect(engine.ipos.size).toBe(1);

    // Active IPO with an application: timeline/pricing immutable, change surfaced instead
    const seeded = createSeededEngine();
    const target = [...seeded.applications.values()][0]!;
    const active = seeded.ipos.get(target.ipoId)!;
    active.timelineStatus = "estimated";
    active.liveId = "ACTIVE1";
    const beforeIpo = structuredClone(active);
    const changed: RawLiveIpoFeed = {
      ipos: [
        feedEntry({
          id: "ACTIVE1",
          name: active.name,
          type: active.board === "sme" ? "SME" : "Mainboard",
          open: "2026-01-05",
          close: "2026-01-07",
          priceHigh: 999,
          lot: 10,
        }),
      ],
    };
    const r2 = mergeLiveFeedIntoEngine(seeded, changed, "2026-12-27");
    const after = seeded.ipos.get(active.id)!;
    expect(after.openDate).toBe(beforeIpo.openDate);
    expect(after.closeDate).toBe(beforeIpo.closeDate);
    expect(after.upperBandPaisa).toBe(beforeIpo.upperBandPaisa);
    expect(after.lotSize).toBe(beforeIpo.lotSize);
    expect(r2.proposedTimelineChanges.some((c) => c.ipoId === active.id)).toBe(true);

    // Date validation
    expect(isValidIsoDate("2026-02-30")).toBe(false);
    expect(isValidIsoDate("30-12-2026")).toBe(false);
    expect(mapLiveIpoToV2Record(feedEntry({ close: "2026-13-01" }), "2026-12-27")).toBeNull();
  });

  it("#107 ipoFeed: withdrawn status is preserved across feed refreshes", () => {
    const engine = new CapitalLedgerEngine();
    mergeLiveFeedIntoEngine(engine, { ipos: [feedEntry()] }, "2026-12-27");
    const ipo = engine.ipos.get("IPO-LIVE-CONCEPTIA")!;
    ipo.status = "withdrawn";
    mergeLiveFeedIntoEngine(engine, { ipos: [feedEntry({ status: "closed" })] }, "2026-12-31");
    expect(engine.ipos.get("IPO-LIVE-CONCEPTIA")!.status).toBe("withdrawn");
  });

  it("#108 allotmentFeed: worker timeout aborts and reports a timeout error", async () => {
    const hanging: typeof fetch = ((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const e = new Error("aborted");
          e.name = "AbortError";
          reject(e);
        });
      })) as unknown as typeof fetch;
    await expect(
      callAllotmentWorker("/ipos", { registrar: "mufg" }, "fictional-token", { timeoutMs: 20, fetchFn: hanging })
    ).rejects.toThrow(/timed out after 20ms/);
  });

  it("#109 allotmentFeed: identifier redaction in error strings and malformed schema/IV rejection", async () => {
    const fictional = "ABCDE1234F";
    expect(redactPanFromText("Lookup failed for " + fictional)).not.toContain(fictional);
    const failing: typeof fetch = (async () =>
      new Response(JSON.stringify({ error: "Bad PAN " + fictional }), { status: 400 })) as unknown as typeof fetch;
    await expect(
      callAllotmentWorker("/check", { registrar: "mufg" }, "fictional-token", { fetchFn: failing })
    ).rejects.toThrow(/^(?!.*ABCDE1234F).*Bad PAN/s);

    expect(() => validateDecryptedAllotmentEntries({ nope: true })).toThrow(/must be an array/);
    expect(() => validateDecryptedAllotmentEntries([{ account: "x", ipo: "y", status: "Maybe" }])).toThrow(/invalid status/);
    expect(() => validateWorkerResponse("/check", { results: [{ status: "weird", allottedShares: 0 }] })).toThrow(/invalid status/);

    const dummyKey = {} as CryptoKey;
    const b64 = (n: number) => btoa(String.fromCharCode(...new Array(n).fill(1)));
    await expect(
      decryptPublishedResults({ v: 1, iv: b64(8), wrappedKey: b64(256), ciphertext: b64(32) }, dummyKey)
    ).rejects.toThrow(/IV length/);
    await expect(
      decryptPublishedResults({ v: 0, iv: b64(12), wrappedKey: b64(256), ciphertext: b64(32) }, dummyKey)
    ).rejects.toThrow(/version/);
    await expect(
      decryptPublishedResults({ v: 1, iv: "!!!not-base64", wrappedKey: b64(256), ciphertext: b64(32) }, dummyKey)
    ).rejects.toThrow(/base64/);
  });

  it("#110 backup-validator and addIpo reject enabled quota discount >= upper band", () => {
    const engine = createSeededEngine();
    const snap = engine.exportState();
    const ipo = snap.ipos[0]!;
    ipo.quotas.employee.enabled = true;
    ipo.quotas.employee.discountPerSharePaisa = ipo.upperBandPaisa;
    ipo.finalIssuePricePaisa = null;
    expect(() => validateBackupSnapshot(snap)).toThrow(/strictly less than upperBandPaisa/);
    const fresh = new CapitalLedgerEngine();
    const bad = structuredClone(engine.exportState().ipos[0]!);
    bad.quotas.employee.enabled = true;
    bad.quotas.employee.discountPerSharePaisa = bad.upperBandPaisa + 100;
    expect(() => fresh.addIpo(bad)).toThrow(/strictly less than upperBandPaisa/);
  });
});

describe("Phase 5 Pass 3 Remediation", () => {
  it("#111 local state persistence survives reload and restores the full engine snapshot", async () => {
    const { persistLocalMutation, decryptLocalCacheSnapshot, getOrCreateLocalVaultKey } = await import("../services/localState");
    const { loadLocalEncryptedCache } = await import("../services/firebaseSync");
    const storage = makeMemoryStorage();
    const key = getOrCreateLocalVaultKey(storage);
    expect(key).toBeTruthy();
    const engine = createSeededEngine();
    const beforeApps = engine.applications.size;
    const beforeInvestors = engine.investors.size;
    expect(beforeApps).toBeGreaterThan(0);
    const ok = await persistLocalMutation({
      snapshot: engine.exportState(),
      passphrase: key!,
      deviceKey: true,
      baseRevision: 5,
      deviceId: "dev-pass3",
      nowIso: PROTOTYPE_NOW_ISO,
      storage,
    });
    expect(ok).toBe(true);
    const cached = loadLocalEncryptedCache(storage);
    expect(cached).not.toBeNull();
    expect(cached!.dirty).toBe(true);
    expect(cached!.baseRevision).toBe(5);
    // Simulate reload: a fresh empty engine hydrates from the persisted payload.
    const reloaded = new CapitalLedgerEngine();
    expect(reloaded.applications.size).toBe(0);
    const snap = await decryptLocalCacheSnapshot(cached!, key!);
    reloaded.restoreState(snap);
    expect(reloaded.applications.size).toBe(beforeApps);
    expect(reloaded.investors.size).toBe(beforeInvestors);
    expect(reloaded.capitalEvents.length).toBe(engine.capitalEvents.length);
  });

  it("#112 failed push does not advance baseRevision or mark cache clean; mutations are dirty; conflict resolution clears outbox", async () => {
    const {
      buildPendingPushCache,
      buildCleanLocalCache,
      planPushRevisions,
      shouldFlushOutboxOnStartup,
    } = await import("../services/localState");
    const { saveLocalEncryptedCache, loadLocalEncryptedCache, saveOfflineOutbox, loadOfflineOutbox, clearOfflineOutbox } =
      await import("../services/firebaseSync");
    const storage = makeMemoryStorage();
    const pending = buildPendingPushCache({
      baseRevision: 5,
      attemptedRevision: 6,
      deviceId: "dev-pass3",
      updatedAt: PROTOTYPE_NOW_ISO,
      encryptedPayload: "x".repeat(80),
      checksumSha256: "a".repeat(64),
    });
    expect(pending.dirty).toBe(true);
    expect(pending.baseRevision).toBe(5);
    saveLocalEncryptedCache(pending, storage);
    // Failed CAS: cache remains dirty at base 5.
    const afterFail = loadLocalEncryptedCache(storage)!;
    expect(afterFail.dirty).toBe(true);
    expect(afterFail.baseRevision).toBe(5);

    const clean = buildCleanLocalCache({
      confirmedRevision: 6,
      deviceId: "dev-pass3",
      updatedAt: PROTOTYPE_NOW_ISO,
      encryptedPayload: "y".repeat(80),
      checksumSha256: "b".repeat(64),
    });
    expect(clean.dirty).toBe(false);
    expect(clean.baseRevision).toBe(6);

    const normal = planPushRevisions({ forceOverride: false, localBaseRevision: 5, cloudRevision: 6, cloudExists: true });
    expect(normal.allowed).toBe(false);
    expect(normal.expectedBaseRevision).toBe(5);
    const okPush = planPushRevisions({ forceOverride: false, localBaseRevision: 5, cloudRevision: 5, cloudExists: true });
    expect(okPush.allowed).toBe(true);
    expect(okPush.expectedBaseRevision).toBe(5);
    expect(okPush.nextRevision).toBe(6);
    const keepLocal = planPushRevisions({ forceOverride: true, localBaseRevision: 5, cloudRevision: 6, cloudExists: true });
    expect(keepLocal.expectedBaseRevision).toBe(6);
    expect(keepLocal.nextRevision).toBe(7);

    const vaultDoc = {
      schemaVersion: 2 as const,
      revision: 6,
      deviceId: "dev-pass3",
      updatedAt: PROTOTYPE_NOW_ISO,
      encryptedPayload: "z".repeat(80),
      checksumSha256: "c".repeat(64),
      summary: { ipoCount: 0, investorCount: 0, applicationCount: 0, eventCount: 0 },
    };
    saveOfflineOutbox({ uid: "uid-fictional-1", vaultDoc, expectedBaseRevision: 5, queuedAt: PROTOTYPE_NOW_ISO }, storage);
    expect(loadOfflineOutbox(storage)).not.toBeNull();
    clearOfflineOutbox(storage);
    expect(loadOfflineOutbox(storage)).toBeNull();

    expect(shouldFlushOutboxOnStartup({ signedIn: true, online: true, hasOutbox: true })).toBe(true);
    expect(shouldFlushOutboxOnStartup({ signedIn: true, online: false, hasOutbox: true })).toBe(false);
    expect(shouldFlushOutboxOnStartup({ signedIn: false, online: true, hasOutbox: true })).toBe(false);

    const fs = await import("node:fs");
    const appSrc = fs.readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    expect(appSrc).toContain("commitLocalMutation");
    expect(appSrc).toContain("shouldFlushOutboxOnStartup");
    expect(appSrc).toContain("clearOfflineOutbox()");
    expect(appSrc).toContain("handleExportConflictBackup");
    expect(appSrc).not.toContain("ipo-tracker-prototype-last-activity");
    expect(appSrc).not.toContain("prototype");
  });

  it("#113 worker parses decimal share strings and client routes match the live Worker contract", async () => {
    const worker = (await import(/* @vite-ignore */ "../../worker/src/index.js")) as {
      parseShareCount: (v: unknown) => number;
      redactSensitive: (v: unknown) => string;
    };
    expect(worker.parseShareCount("150.00")).toBe(150);
    expect(worker.parseShareCount("1,150.00")).toBe(1150);
    expect(worker.parseShareCount("150")).toBe(150);
    expect(worker.parseShareCount(150)).toBe(150);
    expect(worker.redactSensitive("bad PAN ABCDE1234F")).not.toContain("ABCDE1234F");

    const seen: string[] = [];
    const fetchFn: typeof fetch = (async (url: unknown) => {
      seen.push(String(url));
      if (String(url).endsWith("/api/ipos")) {
        return new Response(
          JSON.stringify({
            registrar: "mufg",
            matchedCompany: { id: "101", name: "Fictional Solar Ltd" },
            availableCompanies: [{ id: "101", name: "Fictional Solar Ltd" }],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          registrar: "mufg",
          matchedCompany: { id: "101", name: "Fictional Solar Ltd" },
          availableCompanies: [],
          results: [{ acctId: "a1", appId: "p1", status: "allotted", shares: 150, appliedShares: 150 }],
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const ipos = (await callAllotmentWorker("/ipos", { registrar: "mufg", ipoName: "Fictional Solar Ltd" }, "fictional-token", {
      fetchFn,
    })) as { availableCompanies: Array<{ id: string; name: string }> };
    expect(seen[0]).toMatch(/\/api\/ipos$/);
    expect(ipos.availableCompanies[0]!.id).toBe("101");

    const check = (await callAllotmentWorker(
      "/check",
      { registrar: "mufg", items: [{ acctId: "a1", appId: "p1", pan: "ABCDE1234F", appliedShares: 150 }] },
      "fictional-token",
      { fetchFn }
    )) as { results: Array<{ allottedShares: number; status: string }> };
    expect(seen[1]).toMatch(/\/api\/check$/);
    expect(check.results[0]!.allottedShares).toBe(150);
    expect(check.results[0]!.status).toBe("allotted");

    const rate = validateWorkerResponse("/api/check", {
      registrar: "bigshare",
      matchedCompany: null,
      availableCompanies: [],
      results: [{ acctId: "a1", status: "rate_limited", shares: 0, appliedShares: 0, error: "HTTP 429" }],
    }) as { results: Array<{ status: string }> };
    expect(rate.results[0]!.status).toBe("rate_limited");
  });

  it("#114 migrate: blank identifiers stay distinct, closed history does not inflate Planned, categories are case-insensitive, pre-July-2025 SME 1-lot apps survive", () => {
    const blank: V1Database = {
      accounts: [
        { id: "b1", name: "Blank One", pan: "", broker: "Groww", bank: "ICICI" },
        { id: "b2", name: "Blank Two", broker: "Zerodha", bank: "HDFC" },
      ],
      ipos: [],
      apps: [],
    };
    const blankRes = migrateV1ToV2(blank, PROTOTYPE_NOW_ISO);
    expect(blankRes.snapshot.investors).toHaveLength(2);
    const hashes = blankRes.snapshot.investors.map((i) => i.panHash);
    expect(new Set(hashes).size).toBe(2);
    expect(hashes.every((h) => h.startsWith("v1-missing-pan-"))).toBe(true);

    const closed: V1Database = {
      accounts: [{ id: "a1", name: "Ananya Verma", pan: "1122", broker: "Groww", bank: "ICICI" }],
      ipos: [
        {
          id: "i1",
          name: "Fictional Closed Ltd",
          type: "Mainboard",
          open: "2026-11-01",
          close: "2026-11-03",
          allotd: "2026-11-04",
          listd: "2026-11-06",
          lo: "100",
          hi: "110",
          lot: "10",
        },
      ],
      apps: [
        { id: "p1", ipo: "i1", acct: "a1", cat: "retail", lots: 1, date: "2026-11-01", mandate: "Accepted", allot: "Allotted", shares: 10 },
      ],
    };
    const closedRes = migrateV1ToV2(closed, PROTOTYPE_NOW_ISO);
    expect(closedRes.summary.applicationsMigrated).toBe(1);
    const eng = new CapitalLedgerEngine();
    eng.restoreState(closedRes.snapshot);
    expect(eng.computePortfolioSummary(PROTOTYPE_NOW_ISO).totalPlannedPaisa).toBe(0);

    const cats: V1Database = {
      accounts: [
        { id: "a1", name: "Ananya Verma", pan: "1122", broker: "Groww", bank: "ICICI" },
        { id: "a2", name: "Zoya Sharma", pan: "9988", broker: "Zerodha", bank: "HDFC" },
      ],
      ipos: [
        {
          id: "m1",
          name: "Fictional Mainboard Ltd",
          type: "Mainboard",
          open: "2026-12-20",
          close: "2026-12-22",
          allotd: "2026-12-23",
          lo: "480",
          hi: "500",
          lot: "30",
        },
      ],
      apps: [
        { id: "c1", ipo: "m1", acct: "a1", cat: "shni", lots: 14, date: "2026-12-20", mandate: "Pending", allot: "Awaiting" },
        { id: "c2", ipo: "m1", acct: "a2", cat: "BHNI", lots: 68, date: "2026-12-20", mandate: "Pending", allot: "Awaiting" },
      ],
    };
    const catRes = migrateV1ToV2(cats, PROTOTYPE_NOW_ISO);
    const categories = catRes.snapshot.applications.map((a) => a.category).sort();
    expect(categories).toContain("snii");
    expect(categories).toContain("bnii");

    const sme: V1Database = {
      accounts: [{ id: "s1", name: "SME Investor", pan: "4455", broker: "Groww", bank: "ICICI" }],
      ipos: [
        {
          id: "sme1",
          name: "Fictional SME Ltd",
          type: "SME",
          close: "2025-03-05",
          allotd: "2025-03-07",
          listd: "2025-03-11",
          lo: "90",
          hi: "100",
          lot: "1200",
        },
      ],
      apps: [
        { id: "sa1", ipo: "sme1", acct: "s1", cat: "Retail", lots: 1, date: "2025-03-03", mandate: "Accepted", allot: "Allotted", shares: 1200 },
      ],
    };
    const smeRes = migrateV1ToV2(sme, PROTOTYPE_NOW_ISO);
    expect(smeRes.summary.applicationsMigrated).toBe(1);
    expect(smeRes.snapshot.applications[0]!.category).toBe("sme_individual");
    expect(smeRes.snapshot.ipos[0]!.openDate < "2025-07-01").toBe(true);
  });
});


describe("Phase 5 Pass 4 Final Pre-Launch Polish", () => {
  it("#115 startup IPO feed refresh is gated until local vault restore completes; locked vault untouched; no-op feed refresh never dirties", async () => {
    const ls = await import("../services/localState");
    expect(ls.canRunAutomaticFeedRefresh({ restoreState: "pending", restoreNeeded: false })).toBe(false);
    expect(ls.canRunAutomaticFeedRefresh({ restoreState: "pending", restoreNeeded: true })).toBe(false);
    expect(ls.canRunAutomaticFeedRefresh({ restoreState: "done", restoreNeeded: true })).toBe(false);
    expect(ls.canRunAutomaticFeedRefresh({ restoreState: "done", restoreNeeded: false })).toBe(true);
    expect(ls.canPersistLocalSnapshot({ restoreState: "pending", restoreNeeded: true })).toBe(false);
    expect(ls.canPersistLocalSnapshot({ restoreState: "done", restoreNeeded: false })).toBe(true);

    const fs = await import("node:fs");
    const appSrc = fs.readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    // The mount restore effect no longer kicks off the feed directly.
    expect(appSrc).not.toMatch(/useEffect\(\(\) => \{\s*void handleRefreshLiveFeed\(\);/);
    expect(appSrc).toContain("startupFeedStartedRef.current = true;");
    // Feed refresh never commits a local mutation.
    const feedStart = appSrc.indexOf("const handleRefreshLiveFeed = async ()");
    const feedEnd = appSrc.indexOf("startupFeedStartedRef", feedStart);
    const feedBody = appSrc.slice(feedStart, feedEnd);
    expect(feedBody).not.toContain("commitLocalMutation()");
    expect(feedBody).toContain("refresh();");
    // Persistence is refused while restore is unresolved.
    expect(appSrc).toContain("canPersistLocalSnapshot({");

    // Passphrase-locked dirty cache with investors, applications and ledger events.
    const seeded = createSeededEngine();
    const snapshot = seeded.exportState();
    expect(snapshot.investors.length).toBeGreaterThan(0);
    expect(snapshot.applications.length).toBeGreaterThan(0);
    const pass = "fictional-passphrase-pass4";
    const storage = makeMemoryStorage();
    const enc = await ls.encryptSnapshotForLocalCache(snapshot, pass, PROTOTYPE_NOW_ISO);
    const { saveLocalEncryptedCache, loadLocalEncryptedCache } = await import("../services/firebaseSync");
    saveLocalEncryptedCache(
      { revision: 3, baseRevision: 3, dirty: true, deviceId: "dev-pass4", updatedAt: PROTOTYPE_NOW_ISO, ...enc },
      storage
    );
    const before = JSON.stringify(loadLocalEncryptedCache(storage));

    // Startup: cache detected, passphrase required -> restore pending + needed.
    let restoreState: "pending" | "done" = "pending";
    let restoreNeeded = true;
    // Live feed completes before the user enters the passphrase.
    const feed = { generated: PROTOTYPE_NOW_ISO, ipos: [] } as unknown as RawLiveIpoFeed;
    const fresh = new CapitalLedgerEngine();
    mergeLiveFeedIntoEngine(fresh, feed, PROTOTYPE_NOW_ISO.slice(0, 10));
    if (ls.canRunAutomaticFeedRefresh({ restoreState, restoreNeeded })) throw new Error("feed must be gated");
    if (ls.canPersistLocalSnapshot({ restoreState, restoreNeeded })) {
      await ls.persistLocalMutation({
        snapshot: fresh.exportState(),
        passphrase: "device-key",
        deviceKey: true,
        baseRevision: 0,
        deviceId: "dev-pass4",
        nowIso: PROTOTYPE_NOW_ISO,
        storage,
      });
    }
    expect(JSON.stringify(loadLocalEncryptedCache(storage))).toBe(before);

    // User unlocks: original data restored intact.
    const cached = loadLocalEncryptedCache(storage)!;
    const restored = await ls.decryptLocalCacheSnapshot(cached, pass);
    restoreState = "done";
    restoreNeeded = false;
    expect(ls.canRunAutomaticFeedRefresh({ restoreState, restoreNeeded })).toBe(true);
    expect(restored.investors.length).toBe(snapshot.investors.length);
    expect(restored.applications.length).toBe(snapshot.applications.length);
    expect(restored.capitalEvents.length).toBe(snapshot.capitalEvents.length);

    // Device-key path: restore is async, so while pending the cache is likewise protected.
    const deviceKey = ls.getOrCreateLocalVaultKey(storage)!;
    const storage2 = makeMemoryStorage();
    ls.getOrCreateLocalVaultKey(storage2);
    await ls.persistLocalMutation({
      snapshot,
      passphrase: deviceKey,
      deviceKey: true,
      baseRevision: 2,
      deviceId: "dev-pass4",
      nowIso: PROTOTYPE_NOW_ISO,
      storage: storage2,
    });
    const before2 = JSON.stringify(loadLocalEncryptedCache(storage2));
    expect(ls.canPersistLocalSnapshot({ restoreState: "pending", restoreNeeded: false })).toBe(false);
    expect(JSON.stringify(loadLocalEncryptedCache(storage2))).toBe(before2);
    const restored2 = await ls.decryptLocalCacheSnapshot(loadLocalEncryptedCache(storage2)!, deviceKey);
    expect(restored2.applications.length).toBe(snapshot.applications.length);
  });

  it("#116 runLiveAllotmentCheck maps not_found -> verification_required (never not_allotted); rate_limited/errors -> unavailable", async () => {
    const { mapWorkerAllotmentResult } = await import("../services/allotmentFeed");
    const nf = mapWorkerAllotmentResult("not_found", 0, 150);
    expect(nf.status).toBe("verification_required");
    expect(nf.status).not.toBe("not_allotted");
    expect(nf.provenance).toBe("worker_error");
    expect(nf.allottedShares).toBe(0);
    for (const s of ["rate_limited", "error", "something_else"]) {
      const m = mapWorkerAllotmentResult(s, 0, 150);
      expect(m.status).toBe("error_unavailable");
      expect(m.provenance).toBe("worker_error");
    }
    expect(mapWorkerAllotmentResult("allotted", 150, 150).status).toBe("allotted");
    expect(mapWorkerAllotmentResult("allotted", 50, 150).status).toBe("partial");
    expect(mapWorkerAllotmentResult("allotted", 0, 150).status).toBe("verification_required");
    expect(mapWorkerAllotmentResult("allotted", 300, 150).status).toBe("verification_required");
    expect(mapWorkerAllotmentResult("not_allotted", 0, 150)).toMatchObject({ status: "not_allotted", provenance: "registrar_verified" });

    const fs = await import("node:fs");
    const sheetSrc = fs.readFileSync(new URL("../components/AllotmentCheckerSheet.tsx", import.meta.url), "utf8");
    const runnerSrc = fs.readFileSync(new URL("../services/allotmentRunner.ts", import.meta.url), "utf8");
    expect(sheetSrc).toContain("iposResp.matchedCompany");
    expect(runnerSrc).toContain("mapWorkerAllotmentResult(");
    expect(runnerSrc).toContain('if (row.mapped.provenance !== "registrar_verified")');

    // Recording verification_required / error_unavailable never releases blocked capital.
    const eng = createSeededEngine();
    const app = [...eng.applications.values()].find((a) => a.submitted);
    if (app) {
      const beforePos = eng.computePosition(app.id, PROTOTYPE_NOW_ISO);
      eng.recordAllotmentCheck({
        applicationId: app.id,
        checkedAt: PROTOTYPE_NOW_ISO,
        bankDate: PROTOTYPE_NOW_ISO.slice(0, 10),
        status: nf.status,
        allottedShares: 0,
        provenance: nf.provenance,
        idempotencyKey: "pass4-nf-" + app.id,
      });
      const afterPos = eng.computePosition(app.id, PROTOTYPE_NOW_ISO);
      expect(afterPos.expectedReleasePaisa).toBe(beforePos.expectedReleasePaisa);
      expect(eng.applications.get(app.id)!.allotmentStatus).not.toBe("not_allotted");
    }
  });

  it("#117 published results import skips entries for a different IPO/symbol", async () => {
    const { publishedEntryMatchesIpo } = await import("../services/allotmentFeed");
    const ipoB = { id: "IPO-b", name: "Fictional Beta Ltd", liveId: "BETA" };
    expect(publishedEntryMatchesIpo({ ipo: "Fictional Beta Limited", symbol: "" }, ipoB)).toBe(true);
    expect(publishedEntryMatchesIpo({ ipo: "", symbol: "beta" }, ipoB)).toBe(true);
    expect(publishedEntryMatchesIpo({ ipo: "IPO-b" }, ipoB)).toBe(true);
    expect(publishedEntryMatchesIpo({ ipo: "Fictional Alpha Ltd", symbol: "ALPHA" }, ipoB)).toBe(false);
    expect(publishedEntryMatchesIpo({ ipo: "" }, ipoB)).toBe(false);

    const entries = [
      { account: "Ananya Verma", ipo: "Fictional Alpha Ltd", status: "Allotted" },
      { account: "Ananya Verma", ipo: "Fictional Beta Ltd", status: "Not allotted" },
      { account: "Zoya Sharma", ipo: "Fictional Alpha Ltd", status: "Allotted" },
    ];
    const kept = entries.filter((e) => publishedEntryMatchesIpo(e, ipoB));
    expect(kept).toHaveLength(1);
    expect(kept[0]!.ipo).toBe("Fictional Beta Ltd");

    const fs = await import("node:fs");
    const appSrc = fs.readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    const start = appSrc.indexOf("const importPublishedAllotments = async");
    const body = appSrc.slice(start, appSrc.indexOf("const runLiveAllotmentCheck", start));
    expect(body).toContain("publishedEntryMatchesIpo(entry, ipo)");
    expect(body).toContain("skippedOtherIpo");
  });

  it("#118 offline outbox flush compares checksums so newer same-revision offline edits are never dropped", async () => {
    const ls = await import("../services/localState");
    const { saveLocalEncryptedCache, loadLocalEncryptedCache, saveOfflineOutbox } = await import("../services/firebaseSync");
    const storage = makeMemoryStorage();
    const seeded = createSeededEngine();
    const pass = "fictional-passphrase-pass4";
    const editA = await ls.encryptSnapshotForLocalCache(seeded.exportState(), pass, PROTOTYPE_NOW_ISO);
    const vaultDoc: CloudVaultDocument = {
      schemaVersion: 2,
      revision: 6,
      deviceId: "dev-pass4",
      updatedAt: PROTOTYPE_NOW_ISO,
      encryptedPayload: editA.encryptedPayload,
      checksumSha256: editA.checksumSha256,
      summary: { ipoCount: 0, investorCount: 0, applicationCount: 0, eventCount: 0 },
    };
    saveOfflineOutbox({ uid: "uid-fictional-1", vaultDoc, expectedBaseRevision: 5, queuedAt: PROTOTYPE_NOW_ISO }, storage);
    // Queued Edit A (rev 6)
    saveLocalEncryptedCache(
      { revision: 6, baseRevision: 5, dirty: true, deviceId: "dev-pass4", updatedAt: PROTOTYPE_NOW_ISO, ...editA },
      storage
    );
    // Offline Edit B: same revision 6, new payload/checksum
    const snapB = seeded.exportState();
    const editB = await ls.encryptSnapshotForLocalCache({ ...snapB, exportedAt: "2026-12-27T10:00:00+05:30" } as typeof snapB, pass, "2026-12-27T10:00:00+05:30");
    expect(editB.checksumSha256).not.toBe(editA.checksumSha256);
    saveLocalEncryptedCache(
      ls.buildDirtyLocalCache({ previous: loadLocalEncryptedCache(storage), baseRevision: 5, deviceId: "dev-pass4", updatedAt: PROTOTYPE_NOW_ISO, ...editB }),
      storage
    );
    expect(loadLocalEncryptedCache(storage)!.revision).toBe(6);

    const res = await flushOfflineOutbox("uid-fictional-1", async () => {}, storage);
    expect(res.flushed).toBe(true);
    expect(res.checksumSha256).toBe(editA.checksumSha256);
    const cached = loadLocalEncryptedCache(storage)!;
    // Old revision comparison would say clean (6 > 6 is false); checksum comparison keeps it dirty.
    expect(cached.dirty && cached.revision > (res.revision ?? 0)).toBe(false);
    const stillDirty = ls.outboxFlushLeavesDirty({ cachedChecksumSha256: cached.checksumSha256, flushedChecksumSha256: res.checksumSha256 ?? null });
    expect(stillDirty).toBe(true);
    expect(ls.outboxFlushLeavesDirty({ cachedChecksumSha256: editA.checksumSha256, flushedChecksumSha256: editA.checksumSha256 })).toBe(false);

    const fs = await import("node:fs");
    const appSrc = fs.readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    expect(appSrc).toContain("outboxFlushLeavesDirty({");
    expect(appSrc).not.toContain("cached.revision > res.revision");
  });

  it("#119 Worker parseShareCount('150.00') === 150 and parseShareCount('150.25') === null; sign-in uses popup only", async () => {
    const worker = (await import(/* @vite-ignore */ "../../worker/src/index.js")) as { parseShareCount: (v: unknown) => number | null };
    expect(worker.parseShareCount("150.00")).toBe(150);
    expect(worker.parseShareCount("150.25")).toBeNull();
    expect(worker.parseShareCount("150.5")).toBeNull();
    expect(worker.parseShareCount(150.5)).toBeNull();
    expect(worker.parseShareCount("150")).toBe(150);
    expect(worker.parseShareCount("1,150.00")).toBe(1150);
    const fs = await import("node:fs");
    const workerSrc = fs.readFileSync(new URL("../../worker/src/index.js", import.meta.url), "utf8");
    expect(workerSrc).toContain("hasInvalidShareCount(records)");
    const syncSrc = fs.readFileSync(new URL("../services/firebaseSync.ts", import.meta.url), "utf8");
    expect(syncSrc).not.toMatch(/await signInWithRedirect\(/);
    expect(syncSrc).toContain("await signInWithPopup(auth, provider)");
    expect(syncSrc).toContain("Sign-in popup was blocked. Allow popups for this site and tap again.");
  });

  it("#120 Firestore rules: owner-read on users/{uid} and legacy v1 subcollections, deny-write, v2_state strict CAS and deny-delete", async () => {
    const fs = await import("node:fs");
    const rules = fs.readFileSync(new URL("../../firestore.rules", import.meta.url), "utf8");
    const stripped = rules.replace(/\/\/[^\n]*/g, "");
    // Extract match blocks by brace matching.
    const blocks: Array<{ path: string; body: string }> = [];
    const re = /match\s+(\S+)\s*\{/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(stripped))) {
      let depth = 1;
      let i = re.lastIndex;
      while (i < stripped.length && depth > 0) {
        if (stripped[i] === "{") depth++;
        else if (stripped[i] === "}") depth--;
        i++;
      }
      blocks.push({ path: m[1]!, body: stripped.slice(re.lastIndex, i - 1) });
    }
    const direct = (body: string) => body.replace(/match\s+\S+\s*\{[\s\S]*$/, "");
    const root = blocks.find((b) => b.path === "/users/{userId}" && /allow read/.test(b.body) && !/match\s/.test(b.body));
    expect(root, "root users/{userId} match must exist").toBeTruthy();
    expect(root!.body).toMatch(/allow read:\s*if isOwner\(userId\);/);
    expect(root!.body).toMatch(/allow write:\s*if false;/);
    expect(root!.body).not.toMatch(/allow (write|create|update|delete)[^;]*isOwner/);

    const legacy = blocks.find((b) => b.path === "/users/{userId}/{legacyCol}/{docId}");
    expect(legacy).toBeTruthy();
    expect(legacy!.body).toMatch(/allow read:\s*if isOwner\(userId\)/);
    expect(legacy!.body).toMatch(/allow write:\s*if false;/);
    const v1 = await import("../services/v1CloudImport");
    for (const col of Object.values(v1.V1_FIRESTORE_COLLECTIONS)) {
      expect(legacy!.body).toContain("'" + col + "'");
    }
    const v1Src = fs.readFileSync(new URL("../services/v1CloudImport.ts", import.meta.url), "utf8");
    expect(v1Src).toContain('doc(db, "users", uid)');

    const vault = blocks.find((b) => b.path === "/users/{userId}/vault/v2_state");
    expect(vault).toBeTruthy();
    expect(vault!.body).toMatch(/allow create:[\s\S]*request\.resource\.data\.revision == 1;/);
    expect(vault!.body).toMatch(/allow update:[\s\S]*request\.resource\.data\.revision == resource\.data\.revision \+ 1;/);
    expect(vault!.body).toMatch(/allow delete:\s*if false;/);

    const def = blocks.find((b) => b.path === "/{document=**}");
    expect(def).toBeTruthy();
    expect(direct(def!.body)).toMatch(/allow read, write:\s*if false;/);
    expect(stripped).toMatch(/function isOwner\(userId\) \{\s*return request\.auth != null && request\.auth\.uid == userId;/);
  });

  it("#121 Pass 4 P1 UI & migration fixes are wired (quota toggle both ways, IPO form validation, migration backup quota errors, bank-action card)", async () => {
    const fs = await import("node:fs");
    const appSrc = fs.readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    expect(appSrc).toContain("ipo.quotas[quotaKey].enabled = false;");
    expect(appSrc).toContain("ipo.quotas[quotaKey].enabled = true;");
    expect(appSrc).toContain('finalRs: ipo.finalIssuePricePaisa === null ? "" : String(ipo.finalIssuePricePaisa / 100),');
    expect(appSrc).not.toContain(".find((i) => i.name === name)");
    expect(appSrc).toContain("engine.ipos.get(savedIpoId)");
    expect(appSrc).toContain("must be less than the upper band");
    expect(appSrc).toContain("{bankActionApps.length > 0 && (");
    expect(appSrc.split("localStorage.setItem(V1_BACKUP_PRESERVE_KEY").length - 1).toBe(1);
    expect(appSrc).toContain("Migration stopped: the original v1 backup could not be preserved");
    expect(appSrc).toContain("Legacy cloud import stopped: the legacy backup copy could not be preserved");
    expect(appSrc).toContain("were imported without decrypted PAN / demat identifiers");
  });
});


describe("Phase 5 Pass 5 Locked-Vault Edit Gate", () => {
  it("#122 locked local vault blocks every edit until unlock; unlock restores exact saved data; backup restore clears localRestoreNeeded", async () => {
    const ls = await import("../services/localState");
    const { encryptBackup } = await import("./backup");
    const fs = await import("node:fs");

    // Guard decision: locked while restore pending OR a passphrase-locked vault awaits unlock.
    expect(ls.isVaultLockedForEdits({ restoreState: "pending", restoreNeeded: false })).toBe(true);
    expect(ls.isVaultLockedForEdits({ restoreState: "pending", restoreNeeded: true })).toBe(true);
    expect(ls.isVaultLockedForEdits({ restoreState: "done", restoreNeeded: true })).toBe(true);
    expect(ls.isVaultLockedForEdits({ restoreState: "done", restoreNeeded: false })).toBe(false);

    const appSrc = fs.readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    // Blocking unlock gate replaces the interactive app while localRestoreNeeded is true.
    const gateIdx = appSrc.indexOf("if (localRestoreNeeded) {");
    const gateEndIdx = appSrc.indexOf("// Render IPO Workspace", gateIdx);
    const mainReturnIdx = appSrc.indexOf('<div className="app-shell">');
    expect(gateIdx).toBeGreaterThan(0);
    expect(gateEndIdx).toBeGreaterThan(gateIdx);
    expect(gateEndIdx).toBeLessThan(mainReturnIdx);
    const gate = appSrc.slice(gateIdx, gateEndIdx);
    expect(gate).toContain('className="vault-gate"');
    expect(gate).toContain("handleRestoreLocalCache()");
    expect(gate).toContain("handleRestoreBackup(");
    expect(gate).not.toContain("renderPrimary()");
    expect(gate).not.toContain("renderIpoWorkspace()");
    expect(gate).not.toContain("renderAccountDrawer()");
    expect(gate).not.toContain("saveInvestorForm");
    // Shared guard exists and reads both flags.
    expect(appSrc).toContain("const guardVaultLockedForEdits = (): boolean => {");
    expect(appSrc).toContain("isVaultLockedForEdits({");

    // Every mutation entry point is guarded at its start (before any engine mutation).
    const bodyOf = (marker: string, len = 220) => {
      const i = appSrc.indexOf(marker);
      expect(i, marker).toBeGreaterThan(0);
      return appSrc.slice(i + marker.length, i + marker.length + len);
    };
    for (const marker of [
      "const handleDelay24h = (ipoId: string) => {",
      "const handleBulkFlagBankDelay = (ipoId: string) => {",
      "const handleRefreshLiveFeed = async () => {",
      "const handlePushToCloud = async (forceOverride = false) => {",
      "const handlePullFromCloud = async () => {",
      "const handleMigrateV1Local = () => {",
      "const handleLoadSampleData = () => {",
      "const saveInvestorForm = async () => {",
      "const saveIpoForm = () => {",
      "const applyProposedTimeline = (change: ProposedTimelineChange) => {",
      "const confirmBankBlock = (appId: string, ref: string, bankDate: string) => {",
      "const recordManualAllotment = () => {",
      "const importPublishedAllotments = async (ipoId: string) => {",
      "const handleSetVaultPassphrase = async (passphrase: string) => {",
      "const handleSaveSinglePan = async (investorId: string, pan: string, opts?: { confirmMismatch?: boolean }) => {",
      "const handleRecoverV1Pans = async (v1PasscodeOverride?: string): Promise<string> => {",
      "const handleImportV1Cloud = async () => {",
    ]) {
      expect(bodyOf(marker), marker).toContain("if (guardVaultLockedForEdits()) return");
    }
    // Inline mutation handlers: mark submitted (x2), quota toggle, verify timeline, settlement
    // override / flag / clear / refund / undo, confirm bank block, plan applications.
    expect(appSrc.split("if (guardVaultLockedForEdits()) return;").length - 1).toBeGreaterThanOrEqual(26);
    // Recovery paths are never blocked by the guard.
    expect(bodyOf("const handleRestoreBackup = async (raw: string) => {", 400)).not.toContain("guardVaultLockedForEdits");
    expect(bodyOf("const handleRestoreLocalCache = async () => {", 400)).not.toContain("guardVaultLockedForEdits");

    // handleRestoreBackup clears the gate and marks restore done before persisting.
    const rb = appSrc.slice(appSrc.indexOf("const handleRestoreBackup = async (raw: string) => {"), appSrc.indexOf("// Live Firebase Auth"));
    const clearIdx = rb.indexOf("setLocalRestoreNeeded(false);");
    const doneIdx = rb.indexOf('localRestoreStateRef.current = "done";');
    const commitIdx = rb.indexOf("commitLocalMutation();");
    expect(clearIdx).toBeGreaterThan(0);
    expect(doneIdx).toBeGreaterThan(clearIdx);
    expect(commitIdx).toBeGreaterThan(doneIdx);

    // ---- Behavioural simulation of the locked-vault lifecycle ----
    const seeded = createSeededEngine();
    const saved = seeded.exportState();
    expect(saved.investors.length).toBeGreaterThan(0);
    expect(saved.applications.length).toBeGreaterThan(0);
    const pass = "fictional-passphrase-pass5";
    const storage = makeMemoryStorage();
    const enc = await ls.encryptSnapshotForLocalCache(saved, pass, PROTOTYPE_NOW_ISO);
    const { saveLocalEncryptedCache, loadLocalEncryptedCache } = await import("../services/firebaseSync");
    saveLocalEncryptedCache(
      { revision: 4, baseRevision: 4, dirty: true, deviceId: "dev-pass5", updatedAt: PROTOTYPE_NOW_ISO, ...enc },
      storage
    );
    const cacheBefore = JSON.stringify(loadLocalEncryptedCache(storage));

    // Startup: passphrase-locked cache -> restore pending + needed. Engine in memory is still empty.
    let restoreState: "pending" | "done" = "pending";
    let restoreNeeded = true;
    const engine = new CapitalLedgerEngine();
    const emptyBefore = JSON.stringify(engine.exportState());
    const template = saved.investors[0]!;
    const tryAddInvestor = () => {
      if (ls.isVaultLockedForEdits({ restoreState, restoreNeeded })) return false;
      engine.addInvestor({ ...template, id: "INV-PASS5-NEW", fullName: "Fictional Pass5 Investor" });
      return true;
    };
    const tryAddApplication = () => {
      if (ls.isVaultLockedForEdits({ restoreState, restoreNeeded })) return false;
      const app = saved.applications[0]!;
      engine.restoreState(saved);
      engine.createApplication({
        ipoId: app.ipoId,
        investorId: app.investorId,
        dematId: app.dematId,
        bankId: app.bankId,
        category: app.category,
        lots: app.lots,
        timestamp: PROTOTYPE_NOW_ISO,
        submitted: false,
      });
      return true;
    };
    expect(tryAddInvestor()).toBe(false);
    expect(tryAddApplication()).toBe(false);
    expect(JSON.stringify(engine.exportState())).toBe(emptyBefore);
    // Saved vault on disk untouched.
    expect(JSON.stringify(loadLocalEncryptedCache(storage))).toBe(cacheBefore);

    // Unlock with the vault passphrase: exact saved data restored intact.
    const restored = await ls.decryptLocalCacheSnapshot(loadLocalEncryptedCache(storage)!, pass);
    engine.restoreState(restored);
    restoreState = "done";
    restoreNeeded = false;
    expect(ls.isVaultLockedForEdits({ restoreState, restoreNeeded })).toBe(false);
    expect(JSON.stringify(engine.exportState())).toBe(JSON.stringify(saved));
    expect(JSON.stringify(loadLocalEncryptedCache(storage))).toBe(cacheBefore);

    // After unlock, edits are allowed again.
    expect(tryAddInvestor()).toBe(true);
    expect(engine.investors.has("INV-PASS5-NEW")).toBe(true);

    // Recovery path: locked again, user restores a valid offline encrypted backup instead.
    restoreState = "pending";
    restoreNeeded = true;
    const engine2 = new CapitalLedgerEngine();
    const backupJson = JSON.stringify(await encryptBackup(saved, "fictional-backup-pass5", PROTOTYPE_NOW_ISO));
    const { decryptBackup } = await import("./backup");
    const fromBackup = await decryptBackup(backupJson, "fictional-backup-pass5");
    engine2.restoreState(fromBackup);
    // Mirrors handleRestoreBackup(): clear the gate, mark restore done, then persist.
    restoreNeeded = false;
    restoreState = "done";
    expect(ls.isVaultLockedForEdits({ restoreState, restoreNeeded })).toBe(false);
    expect(ls.canPersistLocalSnapshot({ restoreState, restoreNeeded })).toBe(true);
    expect(JSON.stringify(engine2.exportState())).toBe(JSON.stringify(saved));
    await ls.persistLocalMutation({
      snapshot: engine2.exportState(),
      passphrase: "fictional-backup-pass5",
      deviceKey: false,
      baseRevision: 4,
      deviceId: "dev-pass5",
      nowIso: PROTOTYPE_NOW_ISO,
      storage,
    });
    const afterBackup = await ls.decryptLocalCacheSnapshot(loadLocalEncryptedCache(storage)!, "fictional-backup-pass5");
    expect(JSON.stringify(afterBackup)).toBe(JSON.stringify(saved));
  });
});
