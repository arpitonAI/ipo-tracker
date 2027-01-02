import { describe, expect, it } from "vitest";
import { checkBankAccount, UPI_NOT_SUPPORTED } from "./idFormats";
import { canonicalBankAccountKey, normaliseBankFormRows, savedIdDisplay } from "./investorRows";

describe("pass 4: UPI entries, legacy helper masking, canonical bank duplicates", () => {
  it("rejects newly typed UPI-style bank values with the explicit message", () => {
    for (const v of ["name@bank", "synthetic@upi", "  user@okhdfc  "]) {
      expect(checkBankAccount(v)).toEqual({ kind: "invalid", error: UPI_NOT_SUPPORTED });
    }
    expect(UPI_NOT_SUPPORTED).toBe("UPI IDs are not supported in this field. Enter a bank account number instead.");
    const saved = normaliseBankFormRows([{ id: "BK-UPI", bankName: "Primary Bank", account: "", maskedAccount: "legacyui@okbank" }]);
    expect(saved.ok && saved.rows[0]!.maskedAccount).toBe("legacyui@okbank");
    const typed = normaliseBankFormRows([{ id: "BK-1", bankName: "HDFC Bank", account: "name@bank", maskedAccount: "" }]);
    expect(typed).toEqual({ ok: false, error: "Bank account 1: " + UPI_NOT_SUPPORTED });
  });

  it("does not show a full legacy account or UPI string in helper text", () => {
    const shown = savedIdDisplay("legacyui@okbank", "bank");
    expect(shown.placeholder).toBe("Saved legacy account");
    expect(shown.helper).toContain("Saved legacy account ••••bank");
    expect(shown.helper).not.toContain("legacyui@okbank");
    expect(shown.helper).not.toContain("@");
    const demat = savedIdDisplay("IN300214-AB12", "demat");
    expect(demat.helper).not.toContain("IN300214-AB12");
    expect(demat.helper).toMatch(/••••AB12/);
  });

  it("canonical bank comparison strips punctuation and ignores case, using the full value", () => {
    expect(canonicalBankAccountKey("12ab-56.78/90")).toBe("12AB567890");
    expect(canonicalBankAccountKey("12 AB_56 78 90")).toBe("12AB567890");
    const dup = normaliseBankFormRows([
      { id: "BK-1", bankName: "A", account: "12AB-5678.90", maskedAccount: "" },
      { id: "BK-2", bankName: "B", account: "12ab/5678_90", maskedAccount: "" },
    ]);
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.error).toMatch(/same account number/);
    const different = normaliseBankFormRows([
      { id: "BK-1", bankName: "A", account: "111111111234", maskedAccount: "" },
      { id: "BK-2", bankName: "B", account: "222222221234", maskedAccount: "" },
    ]);
    expect(different.ok).toBe(true);
  });
});
