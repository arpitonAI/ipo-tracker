import { describe, expect, it } from "vitest";
import { CapitalLedgerEngine } from "./ledger";
import {
  dematCountForDisplay,
  isBlankBankFormRow,
  isBlankDematFormRow,
  isBlankSavedBank,
  isBlankSavedDemat,
  meaningfulDemats,
  normaliseBankFormRows,
  normaliseDematFormRows,
  referencedAccountIds,
  repairBlankInvestorRows,
  effectiveDefaultDematId,
  effectiveDefaultBankId,
} from "./investorRows";
import type { InvestorAccount } from "./types";

// SYNTHETIC fixtures only (fake names, fake masked ids).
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

const blankDemat = { id: "DM-BLANK", broker: "Primary Broker", maskedDemat: "DP-XXXXXXXX", isPrimary: false };
const blankBank = { id: "BK-BLANK", bankName: "Primary Bank", maskedAccount: "XXXXXXXX", asbaSupported: true, upiSupported: true };

describe("blank-row fixes: blank detection", () => {
  it("treats a saved Demat with default broker label and empty mask as blank, but keeps rows with real data", () => {
    expect(isBlankSavedDemat(blankDemat)).toBe(true);
    expect(isBlankSavedDemat({ broker: "  ", maskedDemat: "" })).toBe(true);
    expect(isBlankSavedDemat({ broker: "primary broker", maskedDemat: "DP-XXXXXXXX" })).toBe(true);
    expect(isBlankSavedDemat({ broker: "Zerodha", maskedDemat: "DP-XXXXXXXX" })).toBe(false); // broker named
    expect(isBlankSavedDemat({ broker: "Primary Broker", maskedDemat: "DP-XXXX0414" })).toBe(false); // has DP id
    expect(isBlankSavedBank(blankBank)).toBe(true);
    expect(isBlankSavedBank({ bankName: "Primary Bank", maskedAccount: "XXXX4102" })).toBe(false);
    expect(isBlankSavedBank({ bankName: "HDFC Bank", maskedAccount: "XXXXXXXX" })).toBe(false);
  });

  it("treats an untouched form row as blank and a typed row as real", () => {
    expect(isBlankDematFormRow({ id: "a", broker: "", demat: "", maskedDemat: "" })).toBe(true);
    expect(isBlankDematFormRow({ id: "a", broker: "   ", demat: "  ", maskedDemat: "" })).toBe(true);
    expect(isBlankDematFormRow({ id: "a", broker: "Groww", demat: "", maskedDemat: "" })).toBe(false);
    expect(isBlankDematFormRow({ id: "a", broker: "", demat: "", maskedDemat: "DP-XXXX0414" })).toBe(false);
    expect(isBlankBankFormRow({ id: "b", bankName: "", account: "", maskedAccount: "" })).toBe(true);
    expect(isBlankBankFormRow({ id: "b", bankName: "", account: "", maskedAccount: "XXXX4102" })).toBe(false);
  });
});

describe("blank-row fixes: normalise on save", () => {
  it("drops a blank Demat row added by mistake (Advika case) and keeps the real one", () => {
    const res = normaliseDematFormRows([
      { id: "DM-1", broker: "Zerodha", demat: "", maskedDemat: "DP-XXXX0414" },
      { id: "DM-2", broker: "", demat: "", maskedDemat: "" },
    ]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]!.id).toBe("DM-1");
    expect(res.rows[0]!.isPrimary).toBe(true);
  });

  it("drops a previously saved blank row shown as 'Primary Broker' / 'DP-XXXXXXXX'", () => {
    const res = normaliseDematFormRows([
      { id: "DM-1", broker: "Zerodha", demat: "", maskedDemat: "DP-XXXX0414" },
      { id: "DM-2", broker: "Primary Broker", demat: "", maskedDemat: "DP-XXXXXXXX" },
    ]);
    expect(res.ok && res.rows.map((r) => r.id)).toEqual(["DM-1"]);
  });

  it("keeps exactly one placeholder row when every Demat row is blank (new investor saved empty)", () => {
    const res = normaliseDematFormRows([
      { id: "DM-1", broker: "", demat: "", maskedDemat: "" },
      { id: "DM-2", broker: "", demat: "", maskedDemat: "" },
    ]);
    expect(res.ok && res.rows).toHaveLength(1);
    if (!res.ok) return;
    expect(res.rows[0]!.broker).toBe("Primary Broker");
    expect(dematCountForDisplay({ demats: res.rows })).toBe(0);
  });

  it("masks a newly typed Demat ID to its last 4 characters and keeps broker-only rows", () => {
    const res = normaliseDematFormRows([
      { id: "DM-1", broker: "Groww", demat: "1208870012345678", maskedDemat: "" },
      { id: "DM-2", broker: "Upstox", demat: "", maskedDemat: "" },
    ]);
    expect(res.ok && res.rows.map((r) => r.maskedDemat)).toEqual(["DP-XXXX5678", "DP-XXXXXXXX"]);
    expect(res.ok && res.rows).toHaveLength(2);
  });

  it("rejects the same Demat / client ID typed twice", () => {
    const res = normaliseDematFormRows([
      { id: "DM-1", broker: "Zerodha", demat: "1208160012340414", maskedDemat: "" },
      { id: "DM-2", broker: "Zerodha", demat: "1208 1600 1234 0414", maskedDemat: "" },
    ]);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toMatch(/same Demat/);
  });

  it("drops blank bank rows and rejects duplicate typed account numbers", () => {
    const res = normaliseBankFormRows([
      { id: "BK-1", bankName: "HDFC Bank", account: "", maskedAccount: "XXXX4102" },
      { id: "BK-2", bankName: "", account: "", maskedAccount: "" },
      { id: "BK-3", bankName: "Primary Bank", account: "", maskedAccount: "XXXXXXXX" },
    ]);
    expect(res.ok && res.rows.map((r) => r.id)).toEqual(["BK-1"]);
    const dup = normaliseBankFormRows([
      { id: "BK-1", bankName: "HDFC Bank", account: "50100123454102", maskedAccount: "" },
      { id: "BK-2", bankName: "HDFC Bank", account: "50100123454102", maskedAccount: "" },
    ]);
    expect(dup.ok).toBe(false);
  });
});

describe("blank-row fixes: Demat count badge", () => {
  it("counts only real Demat rows", () => {
    const inv = investor({ demats: [investor().demats[0]!, blankDemat] });
    expect(inv.demats).toHaveLength(2);
    expect(dematCountForDisplay(inv)).toBe(1);
    expect(meaningfulDemats(inv).map((d) => d.broker)).toEqual(["Zerodha"]);
  });
  it("shows 0 for an investor whose only Demat row is a blank placeholder", () => {
    expect(dematCountForDisplay(investor({ demats: [{ ...blankDemat, isPrimary: true }] }))).toBe(0);
  });
});

describe("blank-row fixes: repair already-saved data on load", () => {
  it("Pass 3 H: keeps saved blank-looking Demat and bank rows (unverified), keeps real rows, and repoints defaults", () => {
    const inv = investor({
      demats: [blankDemat, investor().demats[0]!],
      banks: [blankBank, investor().banks[0]!],
      defaultDematId: "DM-BLANK",
      defaultBankId: "BK-BLANK",
    });
    const removed = repairBlankInvestorRows([inv], []);
    expect(removed).toBe(0);
    expect(inv.demats.map((d) => d.id)).toEqual(["DM-BLANK", "DM-1"]);
    expect(inv.demats.filter((d) => d.isPrimary).map((d) => d.id)).toEqual(["DM-BLANK"]);
    expect(inv.defaultDematId).toBe("DM-BLANK");
    expect(inv.defaultBankId).toBe("BK-BLANK");
    expect(effectiveDefaultDematId(inv)).toBe("DM-1");
    expect(effectiveDefaultBankId(inv)).toBe("BK-1");
  });

  it("never touches rows with real data", () => {
    const real2 = { id: "DM-2", broker: "Groww", maskedDemat: "DP-XXXXXXXX", isPrimary: false }; // broker named, id not entered
    const real3 = { id: "DM-3", broker: "Primary Broker", maskedDemat: "DP-XXXX9999", isPrimary: false };
    const inv = investor({ demats: [investor().demats[0]!, real2, real3] });
    const before = structuredClone(inv);
    expect(repairBlankInvestorRows([inv], [])).toBe(0);
    expect(inv).toEqual(before);
  });

  it("keeps a blank row that an application still uses, and keeps an investor's only row", () => {
    const inv = investor({ demats: [investor().demats[0]!, blankDemat] });
    expect(repairBlankInvestorRows([inv], [{ investorId: "INV-T1", dematId: "DM-BLANK", bankId: "BK-1" }])).toBe(0);
    expect(inv.demats).toHaveLength(2);
    const only = investor({ demats: [{ ...blankDemat, isPrimary: true }], defaultDematId: "DM-BLANK", banks: [blankBank], defaultBankId: "BK-BLANK" });
    expect(repairBlankInvestorRows([only], [])).toBe(0);
    expect(only.demats).toHaveLength(1);
    expect(only.banks).toHaveLength(1);
  });

  it("restoreState repairs saved blank rows (local cache, cloud pull, backup restore, migration all use it)", () => {
    const src = new CapitalLedgerEngine();
    src.addInvestor(investor({ demats: [investor().demats[0]!, blankDemat] }));
    src.addInvestor(investor({ id: "INV-T2", fullName: "Second Person", demats: [{ id: "DM-A", broker: "Upstox", maskedDemat: "DP-XXXX1111", isPrimary: true }, { id: "DM-B", broker: "Dhan", maskedDemat: "DP-XXXX2222", isPrimary: false }], defaultDematId: "DM-A" }));
    const snap = src.exportState();
    const dst = new CapitalLedgerEngine();
    dst.restoreState(JSON.parse(JSON.stringify(snap)));
    // Pass 3 H: the blank-looking row is kept as unverified but not counted.
    expect(dst.investors.get("INV-T1")!.demats).toHaveLength(2);
    expect(dematCountForDisplay(dst.investors.get("INV-T1")!)).toBe(1);
    expect(dematCountForDisplay(dst.investors.get("INV-T1")!)).toBe(1);
    expect(dst.investors.get("INV-T2")!.demats).toHaveLength(2);
    // Round trip stays valid for the backup validator.
    expect(() => new CapitalLedgerEngine().restoreState(dst.exportState())).not.toThrow();
  });

  it("referencedAccountIds lists Demat / bank ids used by an investor's applications", () => {
    const refs = referencedAccountIds("INV-T1", [
      { investorId: "INV-T1", dematId: "DM-1", bankId: "BK-1" },
      { investorId: "INV-OTHER", dematId: "DM-X", bankId: "BK-X" },
    ]);
    expect([...refs.demats]).toEqual(["DM-1"]);
    expect([...refs.banks]).toEqual(["BK-1"]);
  });
});

describe("blank-row fixes: investor form wiring (source checks; behaviour covered by Chromium smoke)", () => {
  const src = require("node:fs").readFileSync(new URL("../App.tsx", import.meta.url), "utf8") as string;
  it("renders an accessible remove control for every Demat and bank row", () => {
    expect(src).toContain("Remove Demat account ${i + 1}");
    expect(src).toContain("Remove bank account ${i + 1}");
    expect(src).toContain("Clear Demat account 1");
    expect(src).toContain("Clear bank account 1");
  });
  it("Cancel and backdrop tap close the investor form through the shared close handler (behaviour in App.ui.test.tsx)", () => {
    expect(src).toContain('<button className="btn" onClick={closeInvestorForm}>Cancel</button>');
    expect(src).toContain('<div className="sheet-backdrop" onClick={closeInvestorForm}>');
  });
  it("opening the form always rebuilds it from saved data (no leak between investors)", () => {
    const fn = src.slice(src.indexOf("const openInvestorForm ="), src.indexOf("const saveInvestorForm ="));
    expect(fn).toContain("demats: [{ id: newId(\"DM\")");
    expect(fn).toContain("demats: inv.demats.map(");
    expect(fn).not.toContain("investorForm.");
  });
  it("save normalises blank rows and blocks duplicate PANs; list badge uses the real Demat count", () => {
    expect(src).toContain("normaliseDematFormRows(investorForm.demats, { referencedIds: refs.demats })");
    expect(src).toContain("normaliseBankFormRows(investorForm.banks, { referencedIds: refs.banks })");
    expect(src).toContain("duplicatePanMessage(clash.fullName)");
    expect(src).toContain("{dematCountForDisplay(inv)} Demat");
    expect(src).not.toContain("{inv.demats.length} Demat");
  });
  it("entity type and eligibility chip rows wrap on phones", () => {
    expect((src.match(/pill-row pill-row-wrap/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });
  it("duplicate IPO names are rejected", () => {
    expect(src).toContain("already exists. Open it from the IPOs tab");
  });
});
