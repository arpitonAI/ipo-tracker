
import { describe, expect, it, vi } from "vitest";
import { checkBankAccount, checkDematId } from "./idFormats";
import { normaliseBankFormRows, normaliseDematFormRows } from "./investorRows";
import { CapitalLedgerEngine } from "./ledger";
import type { InvestorAccount } from "./types";
import { DuplicatePanError, runAppSaveSinglePanFlow } from "../services/appVaultFlows";

const symbols = ["----", "@@@@", " - - ", "—", "###", "...", "_"];

describe("pass 3b: symbol-only account input", () => {
  it.each(symbols)("rejects %j for bank and Demat", (value) => {
    expect(checkBankAccount(value)).toEqual({ kind: "invalid", error: "Enter the account number" });
    expect(checkDematId(value)).toEqual({ kind: "invalid", error: "Enter the account number" });
    expect(normaliseBankFormRows([{ id: "BK-1", bankName: "Test Bank", account: value, maskedAccount: "" }]))
      .toEqual({ ok: false, error: "Bank account 1: Enter the account number" });
    expect(normaliseBankFormRows([{ id: "BK-1", bankName: "Test Bank", account: value, maskedAccount: "XXXX4102" }]).ok).toBe(false);
    expect(normaliseDematFormRows([{ id: "DM-1", broker: "Zerodha", demat: value, maskedDemat: "" }]))
      .toEqual({ ok: false, error: "Demat account 1: Enter the account number" });
    expect(normaliseDematFormRows([{ id: "DM-1", broker: "Zerodha", demat: value, maskedDemat: "DP-XXXX0414" }]).ok).toBe(false);
  });

  it("keeps blank and whitespace-only entries optional and preserves saved values", () => {
    for (const value of ["", "   "]) {
      expect(checkBankAccount(value).kind).toBe("empty");
      expect(checkDematId(value).kind).toBe("empty");
      const b = normaliseBankFormRows([{ id: "BK-1", bankName: "Test Bank", account: value, maskedAccount: "XXXX4102" }]);
      expect(b.ok && b.rows[0]!.maskedAccount).toBe("XXXX4102");
      const d = normaliseDematFormRows([{ id: "DM-1", broker: "Zerodha", demat: value, maskedDemat: "DP-XXXX0414" }]);
      expect(d.ok && d.rows[0]!.maskedDemat).toBe("DP-XXXX0414");
    }
    expect(checkBankAccount("50100-123456").kind).toBe("valid");
    expect(checkBankAccount("synthetic@upi").kind).toBe("invalid");
  });
});

function investor(id: string, entityType: InvestorAccount["entityType"] = "individual"): InvestorAccount {
  return {
    id, fullName: id + " Test", entityType, maskedPan: "XXXXXXXXXX", panHash: "no-pan-" + id.toLowerCase(),
    demats: [{ id: "DM-" + id, broker: "Zerodha", maskedDemat: "DP-XXXX0414", isPrimary: true }],
    banks: [{ id: "BK-" + id, bankName: "HDFC Bank", maskedAccount: "XXXX4102", asbaSupported: true, upiSupported: true }],
    defaultDematId: "DM-" + id, defaultBankId: "BK-" + id,
  } as InvestorAccount;
}

describe("pass 3b: shared single-PAN save flow", () => {
  function setup(passphrase = "SyntheticVault#2026") {
    const engine = new CapitalLedgerEngine();
    engine.addInvestor(investor("INV-A"));
    engine.addInvestor(investor("INV-B", "huf"));
    engine.setInvestorPan("INV-A", "AAAPA0001A");
    const calls: string[] = [];
    const run = (investorId: string, pan: string, opts?: { confirmMismatch?: boolean }) =>
      runAppSaveSinglePanFlow({
        investorId, pan, opts, engine,
        getCurrentSyncPassphrase: () => passphrase,
        minPassphraseLength: 8,
        onCommitLocalMutation: () => { calls.push("commit"); calls.push("persist"); return true; },
        onSaved: () => { calls.push("saved"); },
      });
    return { engine, calls, run };
  }

  it("reports a mismatching duplicate before the mismatch warning", async () => {
    const { engine, calls, run } = setup();
    await expect(run("INV-B", "aaapa 0001 a")).rejects.toBeInstanceOf(DuplicatePanError);
    await expect(run("INV-B", "AAAPA0001A", { confirmMismatch: true })).rejects.toThrow(/already saved for INV-A Test/);
    expect(engine.panVault.has("INV-B")).toBe(false);
    expect(calls).toEqual([]);
  });

  it("requires the vault passphrase and does not save without it", async () => {
    const { engine, calls, run } = setup("short");
    await expect(run("INV-B", "BBBHB0002B")).rejects.toThrow(/Set a vault passphrase/);
    expect(engine.panVault.has("INV-B")).toBe(false);
    expect(calls).toEqual([]);
  });

  it("warns on mismatch, then saves, persists and notifies after confirmation", async () => {
    const { engine, calls, run } = setup();
    await expect(run("INV-B", "BBBBP0002B")).rejects.toThrow(/^PAN_ENTITY_MISMATCH: /);
    expect(calls).toEqual([]);
    await run("INV-B", "BBBBP0002B", { confirmMismatch: true });
    expect(engine.panVault.get("INV-B")).toBe("BBBBP0002B");
    expect(calls).toEqual(["commit", "persist", "saved"]);
  });

  it("rolls back and reports an explicit error when persistence fails", async () => {
    const { engine } = setup();
    const onSaved = vi.fn();
    await expect(runAppSaveSinglePanFlow({
      investorId: "INV-B", pan: "BBBHB0002B", engine,
      getCurrentSyncPassphrase: () => "SyntheticVault#2026", minPassphraseLength: 8,
      onCommitLocalMutation: async () => { throw new Error("synthetic persistence failure"); },
      onSaved,
    })).rejects.toThrow("Could not save the PAN on this device. Nothing was changed. Try again.");
    expect(onSaved).not.toHaveBeenCalled();
    expect(engine.panVault.has("INV-B")).toBe(false);
    expect(engine.investors.get("INV-B")!.maskedPan).toBe("XXXXXXXXXX");
  });

  it("rolls back a replacement PAN and stays retryable when the local save returns false", async () => {
    const { engine } = setup();
    engine.setInvestorPan("INV-B", "BBBHB0002B");
    const onSaved = () => { throw new Error("success must not be reported"); };
    await expect(runAppSaveSinglePanFlow({
      investorId: "INV-B", pan: "CCCHC0003C", engine,
      getCurrentSyncPassphrase: () => "SyntheticVault#2026", minPassphraseLength: 8,
      onCommitLocalMutation: async () => false,
      onSaved,
    })).rejects.toThrow(/Could not save the PAN on this device/);
    expect(engine.panVault.get("INV-B")).toBe("BBBHB0002B");
    await runAppSaveSinglePanFlow({
      investorId: "INV-B", pan: "CCCHC0003C", engine,
      getCurrentSyncPassphrase: () => "SyntheticVault#2026", minPassphraseLength: 8,
      onCommitLocalMutation: async () => true,
    });
    expect(engine.panVault.get("INV-B")).toBe("CCCHC0003C");
  });
});
