// Pass 3 blank-row / ID-format fixes: engine-level tests. SYNTHETIC fixtures only
// (fake names, fake PANs such as AAAPA0001A, fake masked ids).
import { describe, expect, it } from "vitest";
import { CapitalLedgerEngine } from "./ledger";
import { encryptBackup, decryptBackup } from "./backup";
import { migrateV1ToV2 } from "./migrate";
import { checkBankAccount, checkPan, BANK_FORMAT_WARNING } from "./idFormats";
import {
  dematBrokerDisplayName,
  dematCountForDisplay,
  dematDisplayLabel,
  finaliseInvestorAccounts,
  normaliseBankFormRows,
  normaliseDematFormRows,
  panDisplayText,
  realBanks,
  realDemats,
  repairBlankInvestorRows,
  effectiveDefaultDematId,
  effectiveDefaultBankId,
} from "./investorRows";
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
const blankDemat = (id: string, isPrimary = false) => ({ id, broker: "Primary Broker", maskedDemat: "DP-XXXXXXXX", isPrimary });
const blankBank = (id: string) => ({ id, bankName: "Primary Bank", maskedAccount: "XXXXXXXX", asbaSupported: true, upiSupported: true });

function ipo(): IpoRecord {
  return {
    id: "IPO-P3",
    name: "Synthetic Pass Three Ltd",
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

describe("pass 3 B: placeholder labels never leak", () => {
  it("dematDisplayLabel shows 'Demat' instead of 'Primary Broker'", () => {
    expect(dematDisplayLabel({ broker: "Primary Broker", maskedDemat: "DP-XXXX5678" }, true)).toBe("Demat DP-XXXX5678");
    expect(dematDisplayLabel({ broker: "Primary Broker", maskedDemat: "DP-XXXX5678" }, false)).toBe("Demat DP-••••");
    expect(dematDisplayLabel({ broker: "", maskedDemat: "DP-XXXX5678" }, true)).toBe("Demat DP-XXXX5678");
    expect(dematDisplayLabel({ broker: "Zerodha", maskedDemat: "DP-XXXXXXXX" }, true)).toBe("Zerodha");
    expect(dematBrokerDisplayName({ broker: "primary broker" })).toBe("Demat");
    expect(dematBrokerDisplayName({ broker: "Upstox" })).toBe("Upstox");
  });
  it("panDisplayText shows 'No PAN saved' for the XXXXXXXXXX sentinel", () => {
    expect(panDisplayText("XXXXXXXXXX", true)).toBe("No PAN saved");
    expect(panDisplayText("XXXXXXXXXX", false)).toBe("No PAN saved");
    expect(panDisplayText("", true)).toBe("No PAN saved");
    expect(panDisplayText("XXXXX0001X", true)).toBe("XXXXX0001X");
    expect(panDisplayText("XXXXX0001X", false)).toBe("PAN masked");
  });
});

describe("pass 3 C/F: PAN validation", () => {
  it("hard-rejects a 4th character that is not a recognised holder code", () => {
    for (const bad of ["ABCDE1234F", "AAAZA0001A", "AAAXA0001A", "AAAIA0001A"]) {
      const r = checkPan(bad, "individual");
      expect(r.kind, bad).toBe("invalid");
      if (r.kind === "invalid") expect(r.error).toMatch(/not a recognised holder type/);
    }
  });
  it("hard-rejects serial 0000", () => {
    const r = checkPan("AAAPA0000A", "individual");
    expect(r.kind).toBe("invalid");
    if (r.kind === "invalid") expect(r.error).toMatch(/0000/);
  });
  it("accepts every recognised holder code", () => {
    for (const l of ["P", "H", "F", "T", "C", "A", "B", "L", "J", "G"]) {
      expect(checkPan("AAA" + l + "A1234F").kind, l).toBe("valid");
    }
  });
  it("a recognised 4th letter that disagrees with the entity type stays a confirmable warning", () => {
    const r = checkPan("AAAPA0001A", "huf");
    expect(r.kind).toBe("valid");
    if (r.kind === "valid") expect(r.mismatchWarning).toMatch(/Entity type is HUF/);
  });
  it("a C-PAN matches Corporate with no warning", () => {
    const r = checkPan("AAACA0002B", "corporate");
    expect(r.kind).toBe("valid");
    if (r.kind === "valid") expect(r.mismatchWarning).toBeNull();
  });
});

describe("pass 3 G: bank account rule", () => {
  it("9-18 digits pass silently", () => {
    for (const ok of ["123456789", "50100123454102", "123456789012345678"]) expect(checkBankAccount(ok).kind).toBe("valid");
  });
  it("other non-empty entries warn with the agreed text and are not blocked", () => {
    for (const odd of ["12AB56789", "12345678", "1234567890123456789", "7"]) {
      const r = checkBankAccount(odd);
      expect(r.kind, odd).toBe("warning");
      if (r.kind === "warning") expect(r.warning).toBe("This doesn't look like a typical Indian bank account number (9–18 digits). Save anyway?");
    }
    expect(BANK_FORMAT_WARNING).toContain("Save anyway?");
    expect(checkBankAccount("").kind).toBe("empty");
  });
  it("an alphanumeric entry is masked to its last 4 letters/digits when saved", () => {
    const res = normaliseBankFormRows([{ id: "BK-1", bankName: "Coop Bank", account: "12AB5678X9", maskedAccount: "" }]);
    expect(res.ok && res.rows[0]!.maskedAccount).toBe("XXXX78X9");
  });
});

describe("pass 3 E: referenced blank rows", () => {
  it("keeps a referenced blank Demat row when a second real Demat is added, and does not count it", () => {
    const res = normaliseDematFormRows(
      [
        { id: "DM-REF", broker: "", demat: "", maskedDemat: "DP-XXXXXXXX", savedUnverified: true },
        { id: "DM-NEW", broker: "Zerodha", demat: "1208160000000414", maskedDemat: "" },
      ],
      { referencedIds: new Set(["DM-REF"]) }
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.rows.map((r) => r.id)).toEqual(["DM-REF", "DM-NEW"]);
    expect(dematCountForDisplay({ demats: res.rows })).toBe(1);
  });
  it("keeps a referenced blank bank row when a real bank is added", () => {
    const res = normaliseBankFormRows(
      [
        { id: "BK-REF", bankName: "", account: "", maskedAccount: "XXXXXXXX", savedUnverified: true },
        { id: "BK-NEW", bankName: "HDFC Bank", account: "50100123454102", maskedAccount: "" },
      ],
      { referencedIds: new Set(["BK-REF"]) }
    );
    expect(res.ok && res.rows.map((r) => r.id)).toEqual(["BK-REF", "BK-NEW"]);
    if (res.ok) expect(realBanks({ banks: res.rows })).toHaveLength(1);
  });
  it("still drops a blank row added in this session (not saved, not referenced)", () => {
    const res = normaliseDematFormRows([
      { id: "DM-1", broker: "Zerodha", demat: "", maskedDemat: "DP-XXXX0414" },
      { id: "DM-NEW", broker: "", demat: "", maskedDemat: "" },
    ]);
    expect(res.ok && res.rows.map((r) => r.id)).toEqual(["DM-1"]);
  });
  it("a referenced blank default moves to the real row; the blank row and its id stay", () => {
    const inv = investor({
      demats: [blankDemat("DM-REF", true), { id: "DM-2", broker: "Zerodha", maskedDemat: "DP-XXXX0414", isPrimary: false }],
      banks: [blankBank("BK-REF"), { id: "BK-2", bankName: "HDFC Bank", maskedAccount: "XXXX4102", asbaSupported: true, upiSupported: true }],
      defaultDematId: "DM-REF",
      defaultBankId: "BK-REF",
    });
    finaliseInvestorAccounts(inv, { usedDemats: new Set(["DM-REF"]), usedBanks: new Set(["BK-REF"]) });
    expect(inv.defaultDematId).toBe("DM-REF");
    expect(inv.defaultBankId).toBe("BK-REF");
    expect(inv.demats.filter((d) => d.isPrimary).map((d) => d.id)).toEqual(["DM-REF"]);
    expect(effectiveDefaultDematId(inv)).toBe("DM-2");
    expect(effectiveDefaultBankId(inv)).toBe("BK-2");
    expect(inv.demats.map((d) => d.id)).toContain("DM-REF");
    expect(inv.banks.map((b) => b.id)).toContain("BK-REF");
  });
  it("when every row is blank, a referenced blank default stays (nothing real to move to)", () => {
    const inv = investor({ demats: [blankDemat("DM-REF", true)], defaultDematId: "DM-REF" });
    finaliseInvestorAccounts(inv, { usedDemats: new Set(["DM-REF"]) });
    expect(inv.defaultDematId).toBe("DM-REF");
  });
});

describe("pass 3 H: legacy data safety (load, edit, save)", () => {
  /** Legacy investor: real rows plus ambiguous all-X rows, a legacy UPI handle, a name-only row. */
  function legacyInvestor(): InvestorAccount {
    return investor({
      id: "INV-LEG",
      fullName: "Legacy Rows Test",
      demats: [
        { id: "DM-L1", broker: "Zerodha", maskedDemat: "DP-XXXX0414", isPrimary: true },
        blankDemat("DM-SHORT"), // old short Demat ID masked as all-X, default broker: ambiguous
        { id: "DM-NAME", broker: "Kotak Neo", maskedDemat: "DP-XXXXXXXX", isPrimary: false }, // name-only
      ],
      banks: [
        { id: "BK-L1", bankName: "HDFC Bank", maskedAccount: "XXXX4102", asbaSupported: true, upiSupported: true },
        blankBank("BK-SHORT"), // old short bank ID masked as all-X: ambiguous
        { id: "BK-UPI", bankName: "Primary Bank", maskedAccount: "synthetictest@okbank", asbaSupported: true, upiSupported: true }, // legacy UPI
        { id: "BK-NAME", bankName: "SBI", maskedAccount: "XXXXXXXX", asbaSupported: true, upiSupported: true }, // name-only
      ],
      defaultDematId: "DM-L1",
      defaultBankId: "BK-L1",
    });
  }
  function legacyEngine(): CapitalLedgerEngine {
    const e = new CapitalLedgerEngine();
    e.addIpo(ipo());
    e.addInvestor(legacyInvestor());
    e.setInvestorPan("INV-LEG", "LLLPL0003A");
    return e;
  }
  const controller = () =>
    createRememberedPassphraseController({ minPassphraseLength: 8, initialEnabled: false, storage: memoryStorage(), keyStore: createInMemoryKeyStore() });
  function memoryStorage() {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
  }
  const expectPreserved = (e: CapitalLedgerEngine) => {
    const inv = e.investors.get("INV-LEG")!;
    expect(inv.demats.map((d) => d.id)).toEqual(["DM-L1", "DM-SHORT", "DM-NAME"]);
    expect(inv.banks.map((b) => b.id)).toEqual(["BK-L1", "BK-SHORT", "BK-UPI", "BK-NAME"]);
    expect(inv.banks.find((b) => b.id === "BK-UPI")!.maskedAccount).toBe("synthetictest@okbank");
    expect(inv.defaultDematId).toBe("DM-L1");
    expect(inv.defaultBankId).toBe("BK-L1");
    // Truly empty ambiguous rows are not counted; name-only rows and UPI rows are real data.
    expect(realDemats(inv).map((d) => d.id)).toEqual(["DM-L1", "DM-NAME"]);
    expect(realBanks(inv).map((b) => b.id)).toEqual(["BK-L1", "BK-UPI", "BK-NAME"]);
    // PAN ciphertext / hash untouched by repair.
    expect(e.panVault.get("INV-LEG")).toBe("LLLPL0003A");
    expect(inv.maskedPan).toBe("XXXXX0003X");
  };

  it("repair on load keeps ambiguous all-X rows, legacy UPI masks and name-only rows", () => {
    const inv = legacyInvestor();
    expect(repairBlankInvestorRows([inv], [])).toBe(0);
    const e = new CapitalLedgerEngine();
    e.restoreState(legacyEngine().exportState());
    expectPreserved(e);
  });

  it("local restore, backup restore and cloud pull all preserve the legacy rows", async () => {
    const snap = legacyEngine().exportState();
    const enc = await encryptSnapshotForLocalCache(snap, PASS, NOW);
    const local = new CapitalLedgerEngine();
    const r1 = await runAppLocalRestoreFlow({
      cached: { revision: 3, baseRevision: 3, dirty: false, deviceId: "d", updatedAt: NOW, encryptedPayload: enc.encryptedPayload, checksumSha256: enc.checksumSha256 } as never,
      passphrase: PASS, currentSyncPassphrase: PASS, minPassphraseLength: 8, engine: local, rememberController: controller(), onClearAllotmentCache: () => {},
    });
    expect(r1.ok).toBe(true);
    expectPreserved(local);

    const raw = JSON.stringify(await encryptBackup(snap, PASS, NOW));
    const backup = new CapitalLedgerEngine();
    const r2 = await runAppBackupRestoreFlow({ raw, restorePassphrase: PASS, currentSyncPassphrase: "", minPassphraseLength: 8, engine: backup, rememberController: controller(), onClearAllotmentCache: () => {} });
    expect(r2.ok).toBe(true);
    expectPreserved(backup);
    const dec = await decryptBackup(raw, PASS);
    expect(dec.investors.find((i) => i.id === "INV-LEG")!.banks).toHaveLength(4);

    const doc = await buildCloudVaultDocument({ snapshot: snap, passphrase: PASS, revision: 7, deviceId: "other", nowIso: NOW });
    const cloud = new CapitalLedgerEngine();
    const r3 = await runAppCloudPullFlow({ cloudVaultDoc: doc, passphrase: PASS, minPassphraseLength: 8, engine: cloud, rememberController: controller(), onClearAllotmentCache: () => {}, persistCleanCacheFn: async () => {} });
    expect(r3.ok).toBe(true);
    expectPreserved(cloud);
  });

  it("v1 migration keeps a short Demat and a UPI handle, and restore keeps them", () => {
    const v1 = {
      accounts: [{ id: "a1", name: "Migrated Test", pan: "1122", broker: "", demat: "12", bank: "", upi: "migratedtest@okbank" }],
      ipos: [],
      apps: [],
    };
    const res = migrateV1ToV2(v1 as never, NOW);
    const e = new CapitalLedgerEngine();
    e.restoreState(res.snapshot);
    const inv = [...e.investors.values()][0]!;
    expect(inv.demats).toHaveLength(1);
    expect(inv.banks[0]!.maskedAccount).toBe("migratedtest@okbank");
  });

  it("edit + save keeps saved unverified rows and untouched legacy UPI masks", () => {
    const inv = legacyInvestor();
    // What openInvestorForm builds: default labels cleared, blank-looking saved rows marked savedUnverified.
    const dematRows = inv.demats.map((d) => ({ id: d.id, broker: d.broker === "Primary Broker" ? "" : d.broker, demat: "", maskedDemat: d.maskedDemat, savedUnverified: d.id === "DM-SHORT" }));
    const bankRows = inv.banks.map((b) => ({ id: b.id, bankName: b.bankName === "Primary Bank" ? "" : b.bankName, account: "", maskedAccount: b.maskedAccount, savedUnverified: b.id === "BK-SHORT" }));
    const d = normaliseDematFormRows(dematRows);
    const b = normaliseBankFormRows(bankRows);
    expect(d.ok && d.rows.map((r) => r.id)).toEqual(["DM-L1", "DM-SHORT", "DM-NAME"]);
    expect(b.ok && b.rows.map((r) => r.id)).toEqual(["BK-L1", "BK-SHORT", "BK-UPI", "BK-NAME"]);
    if (b.ok) expect(b.rows.find((r) => r.id === "BK-UPI")!.maskedAccount).toBe("synthetictest@okbank");
  });

  it("a saved unverified row removed deliberately by the user is dropped on save", () => {
    const d = normaliseDematFormRows([{ id: "DM-L1", broker: "Zerodha", demat: "", maskedDemat: "DP-XXXX0414" }]);
    expect(d.ok && d.rows.map((r) => r.id)).toEqual(["DM-L1"]);
  });

  it("restore is deterministic and idempotent with legacy rows", () => {
    const a = new CapitalLedgerEngine();
    a.restoreState(legacyEngine().exportState());
    const b = new CapitalLedgerEngine();
    b.restoreState(a.exportState());
    expect(JSON.stringify(b.exportState())).toBe(JSON.stringify(a.exportState()));
    const ids = (s: EngineStateSnapshot) => s.investors.find((i) => i.id === "INV-LEG")!.demats.map((d) => d.id);
    expect(ids(a.exportState())).toEqual(["DM-L1", "DM-SHORT", "DM-NAME"]);
  });
});
