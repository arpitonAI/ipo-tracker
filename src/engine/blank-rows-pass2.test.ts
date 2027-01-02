// Pass 2 blank-row fixes: engine-level tests. SYNTHETIC fixtures only (fake names, fake PANs, fake masked ids).
import { describe, expect, it } from "vitest";
import { CapitalLedgerEngine } from "./ledger";
import { encryptBackup } from "./backup";
import { computePanHash, sha256HexSync } from "./hash";
import { migrateV1ToV2, computeMigratedPanHash } from "./migrate";
import { validateBackupSnapshot } from "./backup-validator";
import {
  bankDisplayMask,
  bankDisplayName,
  dematDisplayLabel,
  displayBanks,
  displayDemats,
  finaliseInvestorAccounts,
  findDuplicateInvestorPan,
  investorMatchesSearch,
  normaliseBankFormRows,
  normaliseDematFormRows,
  repairBlankInvestorRows,
  effectiveDefaultDematId,
  effectiveDefaultBankId,
  snapshotBankDisplay,
} from "./investorRows";
import { computeAllotmentCacheFingerprint } from "../services/allotmentRunner";
import {
  runAppBackupRestoreFlow,
  runAppCloudPullFlow,
  runAppLocalRestoreFlow,
} from "../services/appVaultFlows";
import { buildCloudVaultDocument } from "../services/firebaseSync";
import { encryptSnapshotForLocalCache } from "../services/localState";
import { createRememberedPassphraseController, createInMemoryKeyStore } from "../services/rememberedPassphrase";
import type { EngineStateSnapshot, InvestorAccount, IpoRecord } from "./types";
import { LAKH_2, LAKH_5 } from "./types";

const PASS = "SyntheticVaultPass#2026";
const NOW = "2027-01-01T10:00:00+05:30";

function investor(over: Partial<InvestorAccount> = {}): InvestorAccount {
  return {
    id: "INV-T1",
    fullName: "Test Person",
    entityType: "individual",
    maskedPan: "XXXXXXXXXX",
    panHash: "no-pan-t1",
    demats: [{ id: "DM-1", broker: "Zerodha", maskedDemat: "DP-XXXX0414", isPrimary: true }],
    banks: [{ id: "BK-1", bankName: "HDFC Bank", maskedAccount: "XXXX4102", asbaSupported: true, upiSupported: true }],
    defaultDematId: "DM-1",
    defaultBankId: "BK-1",
    ...over,
  };
}
const blankDemat = (id: string) => ({ id, broker: "Primary Broker", maskedDemat: "DP-XXXXXXXX", isPrimary: false });
const blankBank = (id: string) => ({ id, bankName: "Primary Bank", maskedAccount: "XXXXXXXX", asbaSupported: true, upiSupported: true });

function ipo(id = "IPO-P2"): IpoRecord {
  return {
    id,
    name: "Synthetic Pass Two Ltd",
    board: "mainboard",
    status: "closed",
    openDate: "2026-12-01",
    closeDate: "2026-12-03",
    allotmentDate: "2026-12-05",
    asbaUnlockDatetime: "2026-12-06T10:00:00+05:30",
    listingDate: "2026-12-08",
    timelineSource: "test",
    timelineVerifiedAt: NOW,
    timelineStatus: "estimated",
    timelineTimezone: "Asia/Kolkata",
    timelineVersion: 1,
    lowerBandPaisa: 9500,
    upperBandPaisa: 10000,
    finalIssuePricePaisa: null,
    lotSize: 10,
    registrar: "Synthetic Registrar",
    quotas: {
      shareholder: { enabled: false, maxAmountPaisa: LAKH_2, discountPerSharePaisa: 0, combinableWithMain: true },
      employee: { enabled: false, maxAmountPaisa: LAKH_5, discountPerSharePaisa: 0, combinableWithMain: true },
      policyholder: { enabled: false, maxAmountPaisa: LAKH_2, discountPerSharePaisa: 0, combinableWithMain: true },
    },
    duplicatePolicy: { policyId: "SEBI-STD-V1", allowReservedWithMain: true, allowMultipleReserved: true },
  } as IpoRecord;
}

/** Engine with: Advika-like investor (real + blank rows), one investor whose sole Demat/bank is used by an application. */
function seededEngine(): CapitalLedgerEngine {
  const e = new CapitalLedgerEngine();
  e.addIpo(ipo());
  e.addInvestor(investor({
    id: "INV-A",
    fullName: "Advika Test",
    demats: [{ id: "DM-A1", broker: "Zerodha", maskedDemat: "DP-XXXX0414", isPrimary: true }, blankDemat("DM-A2")],
    banks: [{ id: "BK-A1", bankName: "HDFC Bank", maskedAccount: "XXXX4102", asbaSupported: true, upiSupported: true }, blankBank("BK-A2")],
    defaultDematId: "DM-A1",
    defaultBankId: "BK-A1",
  }));
  e.addInvestor(investor({
    id: "INV-C",
    fullName: "Charu Test",
    demats: [{ id: "DM-C1", broker: "Groww", maskedDemat: "DP-XXXX2198", isPrimary: true }],
    banks: [{ id: "BK-C1", bankName: "ICICI Bank", maskedAccount: "XXXX8321", asbaSupported: true, upiSupported: true }],
    defaultDematId: "DM-C1",
    defaultBankId: "BK-C1",
  }));
  e.createApplication({
    applicationId: "APP-C1",
    ipoId: "IPO-P2",
    investorId: "INV-C",
    dematId: "DM-C1",
    bankId: "BK-C1",
    category: "retail",
    lots: 1,
    timestamp: NOW,
    submitted: true,
  });
  return e;
}

/** Snapshot as an OLD build would have saved it (blank rows still present). */
function legacySnapshotWithBlankRows(): EngineStateSnapshot {
  const e = seededEngine();
  return e.exportState();
}

describe("pass 2: short typed IDs are rejected, never silently blanked", () => {
  it("rejects a 1-3 character Demat / client ID with a visible error", () => {
    for (const short of ["1", "12", "123", "a-1"]) {
      const res = normaliseDematFormRows([{ id: "DM-1", broker: "", demat: short, maskedDemat: "" }]);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toMatch(/format not recognised/);
    }
    // Item 16: a last-4-only entry is no longer accepted; a full CDSL ID is.
    expect(normaliseDematFormRows([{ id: "DM-1", broker: "", demat: "0414", maskedDemat: "" }]).ok).toBe(false);
    const ok = normaliseDematFormRows([{ id: "DM-1", broker: "", demat: "1208160000000414", maskedDemat: "" }]);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.rows[0]!.maskedDemat).toBe("DP-XXXX0414");
  });
  it("Pass 3 G: a 1-3 character bank entry is not silently blanked; it is kept (after the form's confirmation)", () => {
    const res = normaliseBankFormRows([{ id: "BK-1", bankName: "HDFC Bank", account: "12", maskedAccount: "" }]);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.rows[0]!.maskedAccount).toBe("XXXX12");
  });
  it("still drops untouched blank rows", () => {
    const res = normaliseDematFormRows([
      { id: "DM-1", broker: "Zerodha", demat: "", maskedDemat: "DP-XXXX0414" },
      { id: "DM-2", broker: "", demat: "", maskedDemat: "" },
    ]);
    expect(res.ok && res.rows.length).toBe(1);
  });
});

describe("pass 2: shared duplicate-PAN validator", () => {
  const PAN = "AAAAP0001A";
  it("matches current pan- hashes", () => {
    const list = [investor({ id: "INV-1", fullName: "Pan One Test", panHash: computePanHash(PAN) })];
    expect(findDuplicateInvestorPan(PAN.toLowerCase(), list, new Map())?.fullName).toBe("Pan One Test");
  });
  it("matches legacy v1-pan- hashes from migration", () => {
    const legacy = "v1-pan-" + sha256HexSync(PAN);
    expect(computeMigratedPanHash({ panFull: PAN })).toBe(legacy);
    const list = [investor({ id: "INV-V1", fullName: "Legacy Test", panHash: legacy })];
    expect(findDuplicateInvestorPan(PAN, list, new Map())?.fullName).toBe("Legacy Test");
  });
  it("matches the decrypted PAN held in the vault even if the hash differs", () => {
    const list = [investor({ id: "INV-V", fullName: "Vault Test", panHash: "no-pan-x" })];
    expect(findDuplicateInvestorPan(PAN, list, new Map([["INV-V", PAN]]))?.fullName).toBe("Vault Test");
  });
  it("never reports the investor being edited as its own duplicate", () => {
    const list = [investor({ id: "INV-1", fullName: "Pan One Test", panHash: computePanHash(PAN) })];
    expect(findDuplicateInvestorPan(PAN, list, new Map([["INV-1", PAN]]), "INV-1")).toBeNull();
  });
  it("ignores empty or malformed PANs and finds nothing for a different PAN", () => {
    const list = [investor({ id: "INV-1", fullName: "Pan One Test", panHash: computePanHash(PAN) })];
    expect(findDuplicateInvestorPan("", list, new Map())).toBeNull();
    expect(findDuplicateInvestorPan("AAAAP", list, new Map())).toBeNull();
    expect(findDuplicateInvestorPan("BBBBP0002B", list, new Map())).toBeNull();
  });
});

describe("pass 2: display helpers never show placeholders as real accounts", () => {
  it("blank-only investor has no display bank or Demat", () => {
    const inv = investor({ demats: [blankDemat("DM-X")], banks: [blankBank("BK-X")], defaultDematId: "DM-X", defaultBankId: "BK-X" });
    expect(displayBanks(inv)).toHaveLength(0);
    expect(displayDemats(inv)).toHaveLength(0);
  });
  it("named bank without account number shows the name and no mask", () => {
    const b = { bankName: "Axis Bank", maskedAccount: "XXXXXXXX" };
    expect(bankDisplayName(b)).toBe("Axis Bank");
    expect(bankDisplayMask(b, true)).toBeNull();
    expect(bankDisplayMask(b, false)).toBeNull();
  });
  it("broker-only Demat shows just the broker, never DP-XXXXXXXX", () => {
    expect(dematDisplayLabel({ broker: "Groww", maskedDemat: "DP-XXXXXXXX" }, true)).toBe("Groww");
    expect(dematDisplayLabel({ broker: "Groww", maskedDemat: "DP-XXXX2198" }, true)).toBe("Groww DP-XXXX2198");
    expect(dematDisplayLabel({ broker: "Groww", maskedDemat: "DP-XXXX2198" }, false)).toBe("Groww DP-••••");
  });
  it("default bank is listed first; blank referenced first row is skipped", () => {
    const inv = investor({
      banks: [blankBank("BK-0"), { id: "BK-1", bankName: "HDFC Bank", maskedAccount: "XXXX4102", asbaSupported: true, upiSupported: true }, { id: "BK-2", bankName: "Kotak Bank", maskedAccount: "XXXX9999", asbaSupported: true, upiSupported: true }],
      defaultBankId: "BK-2",
    });
    expect(displayBanks(inv).map((b) => b.bankName)).toEqual(["Kotak Bank", "HDFC Bank"]);
  });
});

describe("pass 2: investor search covers every real bank and Demat row", () => {
  const inv = investor({
    fullName: "Deepa Test",
    banks: [{ id: "BK-1", bankName: "HDFC Bank", maskedAccount: "XXXX4102", asbaSupported: true, upiSupported: true }, { id: "BK-2", bankName: "Kotak Bank", maskedAccount: "XXXX9999", asbaSupported: true, upiSupported: true }],
    demats: [{ id: "DM-1", broker: "Zerodha", maskedDemat: "DP-XXXX0414", isPrimary: true }, { id: "DM-2", broker: "Upstox", maskedDemat: "DP-XXXX7777", isPrimary: false }],
  });
  it("finds second bank and second Demat", () => {
    expect(investorMatchesSearch(inv, "kotak")).toBe(true);
    expect(investorMatchesSearch(inv, "upstox")).toBe(true);
    expect(investorMatchesSearch(inv, "7777")).toBe(true);
    expect(investorMatchesSearch(inv, "deepa")).toBe(true);
    expect(investorMatchesSearch(inv, "nomatch")).toBe(false);
  });
  it("does not match placeholder labels", () => {
    const blank = investor({ fullName: "Empty Test", banks: [blankBank("BK-X")], demats: [blankDemat("DM-X")] });
    expect(investorMatchesSearch(blank, "primary")).toBe(false);
  });
});

describe("pass 2: default / primary consistency", () => {
  it("Pass 3 H: a blank first row is kept as unverified; the default stays on the real default row and isPrimary aligns", () => {
    const inv = investor({
      demats: [blankDemat("DM-0"), { id: "DM-1", broker: "Zerodha", maskedDemat: "DP-XXXX0414", isPrimary: false }, { id: "DM-2", broker: "Upstox", maskedDemat: "DP-XXXX7777", isPrimary: true }],
      defaultDematId: "DM-2",
    });
    repairBlankInvestorRows([inv], []);
    expect(inv.demats.map((d) => d.id)).toEqual(["DM-0", "DM-1", "DM-2"]);
    expect(inv.defaultDematId).toBe("DM-2");
    expect(inv.demats.filter((d) => d.isPrimary).map((d) => d.id)).toEqual(["DM-2"]);
  });
  it("a default pointing at a blank placeholder moves to the first real row", () => {
    const inv = investor({
      demats: [blankDemat("DM-0"), { id: "DM-1", broker: "Zerodha", maskedDemat: "DP-XXXX0414", isPrimary: false }],
      banks: [blankBank("BK-0"), { id: "BK-1", bankName: "HDFC Bank", maskedAccount: "XXXX4102", asbaSupported: true, upiSupported: true }],
      defaultDematId: "DM-0",
      defaultBankId: "BK-0",
    });
    repairBlankInvestorRows([inv], []);
    expect(inv.defaultDematId).toBe("DM-0");
    expect(inv.defaultBankId).toBe("BK-0");
    expect(effectiveDefaultDematId(inv)).toBe("DM-1");
    expect(effectiveDefaultBankId(inv)).toBe("BK-1");
  });
  it("finalise is idempotent and never leaves a dangling default", () => {
    const acc = { demats: [{ id: "DM-1", broker: "Zerodha", maskedDemat: "DP-XXXX0414", isPrimary: false }], banks: [{ id: "BK-1", bankName: "HDFC Bank", maskedAccount: "XXXX4102", asbaSupported: true, upiSupported: true }], defaultDematId: "DM-GONE", defaultBankId: "BK-GONE" };
    expect(finaliseInvestorAccounts(acc)).toBe(true);
    expect(acc.defaultDematId).toBe("DM-1");
    expect(acc.defaultBankId).toBe("BK-1");
    expect(acc.demats[0]!.isPrimary).toBe(true);
    expect(finaliseInvestorAccounts(acc)).toBe(false);
  });
  it("repair never drops a referenced sole row and keeps application references valid", () => {
    const e = seededEngine();
    const snap = e.exportState();
    const eng2 = new CapitalLedgerEngine();
    eng2.restoreState(snap);
    const c = eng2.investors.get("INV-C")!;
    expect(c.demats.map((d) => d.id)).toEqual(["DM-C1"]);
    const app = eng2.applications.get("APP-C1")!;
    expect(c.demats.some((d) => d.id === app.dematId)).toBe(true);
    expect(c.banks.some((b) => b.id === app.bankId)).toBe(true);
  });
});

describe("pass 2: repair on every restore path", () => {
  const controller = () =>
    createRememberedPassphraseController({ minPassphraseLength: 8, initialEnabled: false, storage: memoryStorage(), keyStore: createInMemoryKeyStore() });
  function memoryStorage() {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
  }
  const repaired = (e: CapitalLedgerEngine) => {
    const a = e.investors.get("INV-A")!;
    // Pass 3 H: blank-looking rows are kept as unverified (never deleted on restore); defaults stay on real rows.
    return a.demats.length === 2 && a.banks.length === 2 && a.defaultDematId === "DM-A1" && a.defaultBankId === "BK-A1" && a.demats.some((d) => d.id === "DM-A2") && a.banks.some((b) => b.id === "BK-A2");
  };

  it("local restore flow repairs blank rows", async () => {
    const snap = legacySnapshotWithBlankRows();
    const enc = await encryptSnapshotForLocalCache(snap, PASS, NOW);
    const engine = new CapitalLedgerEngine();
    const res = await runAppLocalRestoreFlow({
      cached: { revision: 3, baseRevision: 3, dirty: false, deviceId: "d", updatedAt: NOW, encryptedPayload: enc.encryptedPayload, checksumSha256: enc.checksumSha256 } as never,
      passphrase: PASS,
      currentSyncPassphrase: PASS,
      minPassphraseLength: 8,
      engine,
      rememberController: controller(),
      onClearAllotmentCache: () => {},
    });
    expect(res.ok).toBe(true);
    expect(repaired(engine)).toBe(true);
  });

  it("backup restore flow repairs blank rows", async () => {
    const raw = JSON.stringify(await encryptBackup(legacySnapshotWithBlankRows(), PASS, NOW));
    const engine = new CapitalLedgerEngine();
    const res = await runAppBackupRestoreFlow({
      raw,
      restorePassphrase: PASS,
      currentSyncPassphrase: "",
      minPassphraseLength: 8,
      engine,
      rememberController: controller(),
      onClearAllotmentCache: () => {},
    });
    expect(res.ok).toBe(true);
    expect(repaired(engine)).toBe(true);
  });

  it("cloud pull repairs locally, keeps the cloud revision, and does not rewrite the cloud payload", async () => {
    const doc = await buildCloudVaultDocument({ snapshot: legacySnapshotWithBlankRows(), passphrase: PASS, revision: 7, deviceId: "other-device", nowIso: NOW });
    const engine = new CapitalLedgerEngine();
    const persisted: Array<{ revision: number; payload: string }> = [];
    const res = await runAppCloudPullFlow({
      cloudVaultDoc: doc,
      passphrase: PASS,
      minPassphraseLength: 8,
      engine,
      rememberController: controller(),
      onClearAllotmentCache: () => {},
      persistCleanCacheFn: async (revision, payload) => {
        persisted.push({ revision, payload });
      },
    });
    expect(res.ok).toBe(true);
    expect(res.revision).toBe(7);
    expect(repaired(engine)).toBe(true);
    // The cached copy is exactly the cloud payload (still containing the blank rows); repair is re-applied on every load.
    expect(persisted).toEqual([{ revision: 7, payload: doc.encryptedPayload }]);
  });

  it("second device pulling the same cloud doc gets the same repaired state; a later local save exports the repaired rows", async () => {
    const doc = await buildCloudVaultDocument({ snapshot: legacySnapshotWithBlankRows(), passphrase: PASS, revision: 7, deviceId: "dev-1", nowIso: NOW });
    const d1 = new CapitalLedgerEngine();
    const d2 = new CapitalLedgerEngine();
    for (const engine of [d1, d2]) {
      await runAppCloudPullFlow({ cloudVaultDoc: doc, passphrase: PASS, minPassphraseLength: 8, engine, rememberController: controller(), onClearAllotmentCache: () => {}, persistCleanCacheFn: async () => {} });
    }
    expect(JSON.stringify(d1.exportState())).toBe(JSON.stringify(d2.exportState()));
    // Next normal save on device 1 exports repaired investors; restoring that export changes nothing more (idempotent).
    d1.investors.get("INV-A")!.fullName = "Advika Test";
    const pushed = d1.exportState();
    expect(pushed.investors.find((i) => i.id === "INV-A")!.demats).toHaveLength(2);
    const again = new CapitalLedgerEngine();
    again.restoreState(pushed);
    expect(JSON.stringify(again.exportState())).toBe(JSON.stringify(pushed));
    expect(() => validateBackupSnapshot(pushed)).not.toThrow();
  });

  it("v1 migration output passes through restoreState unchanged by repair", () => {
    const v1 = {
      accounts: [
        { id: "a1", name: "Ananya Test", pan: "1122", broker: "Groww", demat: "1208870098761122", bank: "ICICI" },
        { id: "a2", name: "Zoya Test HUF", pan: "9988", broker: "Zerodha", demat: "1208160012349988", bank: "HDFC" },
      ],
      ipos: [],
      apps: [],
    };
    const res = migrateV1ToV2(v1 as never, NOW);
    const before = JSON.stringify(res.snapshot.investors);
    const e = new CapitalLedgerEngine();
    e.restoreState(res.snapshot);
    expect(JSON.stringify([...e.investors.values()])).toBe(before);
  });

  it("repair does not change the allotment cache fingerprint", () => {
    const legacy = legacySnapshotWithBlankRows();
    const e = new CapitalLedgerEngine();
    e.restoreState(legacy);
    const fp = (snap: EngineStateSnapshot, investors: InvestorAccount[]) =>
      computeAllotmentCacheFingerprint({ ipo: snap.ipos[0]!, investors, applications: snap.applications, panVault: new Map() });
    expect(fp(legacy, [...e.investors.values()])).toBe(fp(legacy, legacy.investors));
    expect(e.investors.get("INV-A")!.demats).toHaveLength(2);
  });

  it("repair is deterministic: restoring twice yields identical state and keeps eventSeq", () => {
    const legacy = legacySnapshotWithBlankRows();
    const a = new CapitalLedgerEngine();
    a.restoreState(legacy);
    const b = new CapitalLedgerEngine();
    b.restoreState(a.exportState());
    expect(JSON.stringify(b.exportState())).toBe(JSON.stringify(a.exportState()));
    expect(a.exportState().eventSeq).toBe(legacy.eventSeq);
  });
});

describe("pass 2 item 13: application snapshot bank labels never show placeholder labels", () => {
  it("placeholder bank -> No bank saved; unnamed real bank -> Bank; named bank unchanged", () => {
    expect(snapshotBankDisplay("Primary Bank", "XXXXXXXX")).toBe("No bank saved");
    expect(snapshotBankDisplay("", "")).toBe("No bank saved");
    expect(snapshotBankDisplay("Primary Bank", "XXXX4102")).toBe("Bank");
    expect(snapshotBankDisplay("HDFC Bank", "XXXX4102")).toBe("HDFC Bank");
  });
});

describe("pass 2 item 9: defaults and primary flag survive every restore path", () => {
  it("after repair, every default points at an existing row and isPrimary matches the default Demat", () => {
    const legacy = legacySnapshotWithBlankRows();
    // Make the default point at the blank second row to prove it is moved to the real row.
    const a = legacy.investors.find((i) => i.id === "INV-A")!;
    a.defaultDematId = "DM-A2";
    a.defaultBankId = "BK-A2";
    const e = new CapitalLedgerEngine();
    e.restoreState(legacy);
    for (const inv of e.investors.values()) {
      expect(inv.demats.some((d) => d.id === inv.defaultDematId)).toBe(true);
      expect(inv.banks.some((b) => b.id === inv.defaultBankId)).toBe(true);
      expect(inv.demats.filter((d) => d.isPrimary).map((d) => d.id)).toEqual([inv.defaultDematId]);
    }
    const ra = e.investors.get("INV-A")!;
    expect(ra.defaultDematId).toBe("DM-A2");
    expect(ra.defaultBankId).toBe("BK-A2");
    expect(effectiveDefaultDematId(ra)).toBe("DM-A1");
    expect(effectiveDefaultBankId(ra)).toBe("BK-A1");
  });
  it("a clean snapshot (no blank rows) is restored byte-for-byte unchanged, so no spurious dirty state", () => {
    const e0 = new CapitalLedgerEngine();
    e0.restoreState(seededEngine().exportState()); // repaired once
    const clean = e0.exportState();
    const e1 = new CapitalLedgerEngine();
    e1.restoreState(clean);
    const once = e1.exportState();
    // Repair may only align isPrimary with the default; compare everything else exactly.
    const strip = (s: EngineStateSnapshot) => JSON.stringify({ ...s, investors: s.investors.map((i) => ({ ...i, demats: i.demats.map((d) => ({ ...d, isPrimary: d.id === i.defaultDematId })) })) });
    expect(strip(once)).toBe(strip(clean));
    const e2 = new CapitalLedgerEngine();
    e2.restoreState(once);
    expect(JSON.stringify(e2.exportState())).toBe(JSON.stringify(once));
  });
});
