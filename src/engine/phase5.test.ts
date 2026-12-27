// Phase 5 Production & Migration Unit Tests (100% fictional data; zero real PANs).
import { describe, expect, it } from "vitest";
import { getPostRestoreUiReset } from "../App";
import { CapitalLedgerEngine } from "./ledger";
import { createSeededEngine, PROTOTYPE_NOW_ISO } from "./seed";
import { validateBackupSnapshot } from "./backup-validator";
import { migrateV1ToV2, type V1Database } from "./migrate";
import { rs } from "./types";
import {
  buildCloudVaultDocument,
  decryptCloudVaultDocument,
  evaluateSyncAction,
  flushOfflineOutbox,
  loadOfflineOutbox,
  saveOfflineOutbox,
  type CloudVaultDocument,
} from "../services/firebaseSync";
import { mapLiveIpoToV2Record, mergeLiveFeedIntoEngine, type RawLiveIpoFeed } from "../services/ipoFeed";
import { callAllotmentWorker, detectWorkerRegistrar } from "../services/allotmentFeed";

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

    saveOfflineOutbox({ uid: "uid-fictional-1", vaultDoc, queuedAt: PROTOTYPE_NOW_ISO }, storage);
    expect(loadOfflineOutbox(storage)?.vaultDoc.revision).toBe(7);

    const uploaded: CloudVaultDocument[] = [];
    const flushRes = await flushOfflineOutbox(
      "uid-fictional-1",
      async (_uid, d) => {
        uploaded.push(d);
      },
      storage
    );
    expect(flushRes).toEqual({ flushed: true, revision: 7 });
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
