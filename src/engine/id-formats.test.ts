// Item 16: PAN / Demat / bank format checks. SYNTHETIC values only.
import { describe, expect, it } from "vitest";
import { checkBankAccount, checkDematId, checkPan, cleanPanInput, normaliseDematInput, IFSC_REGEX } from "./idFormats";
import { normaliseBankFormRows, normaliseDematFormRows } from "./investorRows";

describe("item 16: PAN format", () => {
  it("accepts valid PANs and reports the holder type", () => {
    const r = checkPan("AAAPA0001A", "individual");
    expect(r.kind).toBe("valid");
    if (r.kind === "valid") {
      expect(r.holderType).toBe("individual");
      expect(r.mismatchWarning).toBeNull();
    }
    expect(checkPan("AAACH0002B", "huf").kind).toBe("valid");
    expect(checkPan("AAATF0003C", "partnership").kind).toBe("valid");
  });
  it("auto-uppercases and trims / removes spaces", () => {
    expect(cleanPanInput("  aaapa0001a ")).toBe("AAAPA0001A");
    expect(cleanPanInput("AAAPA 0001 A")).toBe("AAAPA0001A");
    expect(checkPan(" aaapa0001a ", "individual").kind).toBe("valid");
  });
  it("rejects bad patterns", () => {
    for (const bad of ["AAAPA0001", "AAAPA00011", "1AAPA0001A", "AAAP00001A", "AAAPA000A1", "AAAPA0001", "AAAP@0001A", "AAAPA0001AB"]) {
      const r = checkPan(bad, "individual");
      expect(r.kind, bad).toBe("invalid");
      if (r.kind === "invalid") expect(r.error).toMatch(/exactly 10 characters/);
    }
  });
  it("treats blank as empty (PAN optional)", () => {
    expect(checkPan("   ").kind).toBe("empty");
  });
  it("warns when the 4th letter does not match the Entity type", () => {
    const r = checkPan("AAAPA0001A", "huf");
    expect(r.kind).toBe("valid");
    if (r.kind === "valid") expect(r.mismatchWarning).toMatch(/"P" \(individual\), but Entity type is HUF/);
    const t = checkPan("AAACH0002B", "individual");
    if (t.kind === "valid") expect(t.mismatchWarning).toMatch(/Entity type is Individual/);
    expect((checkPan("AAATA0004D", "trust") as { mismatchWarning: string | null }).mismatchWarning).toBeNull();
    expect((checkPan("AAACC0005E", "corporate") as { mismatchWarning: string | null }).mismatchWarning).toBeNull();
    expect((checkPan("AAAAC0006F", "corporate") as { mismatchWarning: string | null }).mismatchWarning).toMatch(/AOP/);
  });
});

describe("item 16: Demat / BO ID format", () => {
  it("accepts NSDL (IN + 14 digits) and CDSL (16 digits)", () => {
    const n = checkDematId("IN30012312345678");
    expect(n.kind === "valid" && n.depository).toBe("NSDL");
    const c = checkDematId("1201230012345678");
    expect(c.kind === "valid" && c.depository).toBe("CDSL");
  });
  it("accepts pasted input with spaces or dashes and normalises it", () => {
    expect(normaliseDematInput("IN 300123 12345678")).toBe("IN30012312345678");
    const n = checkDematId("in-300123-12345678");
    expect(n.kind === "valid" && n.id).toBe("IN30012312345678");
    const c = checkDematId("1201 2300 1234 5678");
    expect(c.kind === "valid" && c.depository).toBe("CDSL");
    const res = normaliseDematFormRows([{ id: "DM-1", broker: "Zerodha", demat: "1201 2300 1234 5678", maskedDemat: "" }]);
    expect(res.ok && res.rows[0]!.maskedDemat).toBe("DP-XXXX5678");
  });
  it("rejects anything else with both format examples", () => {
    for (const bad of ["1234", "IN3001231234567", "IN300123123456789", "12012300123456789", "120123001234567", "XX30012312345678", "IN3001231234567A", "0414"]) {
      const r = checkDematId(bad);
      expect(r.kind, bad).toBe("invalid");
      if (r.kind === "invalid") {
        expect(r.error).toContain("IN30012312345678");
        expect(r.error).toContain("1201230012345678");
      }
    }
    expect(normaliseDematFormRows([{ id: "DM-1", broker: "", demat: "1234", maskedDemat: "" }]).ok).toBe(false);
  });
  it("does not re-flag an already-saved masked value (blank input keeps it)", () => {
    const res = normaliseDematFormRows([{ id: "DM-1", broker: "Zerodha", demat: "", maskedDemat: "DP-XXXX0414" }]);
    expect(res.ok && res.rows[0]!.maskedDemat).toBe("DP-XXXX0414");
  });
});

describe("item 16: bank account number", () => {
  it("accepts 9 to 18 digits, including pasted spaces", () => {
    for (const ok of ["123456789", "50100123454102", "123456789012345678", "5010 0123 4541 02"]) {
      expect(checkBankAccount(ok).kind, ok).toBe("valid");
    }
  });
  it("Pass 3 G: too short, too long, or non-digit account numbers give a confirmable warning, not a block", () => {
    for (const bad of ["12345678", "1234567890123456789", "12345678A", "12"]) {
      expect(checkBankAccount(bad).kind, bad).toBe("warning");
    }
    expect(normaliseBankFormRows([{ id: "BK-1", bankName: "HDFC Bank", account: "12345678", maskedAccount: "" }]).ok).toBe(true);
    const saved = normaliseBankFormRows([{ id: "BK-1", bankName: "HDFC Bank", account: "", maskedAccount: "XXXX4102" }]);
    expect(saved.ok && saved.rows[0]!.maskedAccount).toBe("XXXX4102");
  });
  it("IFSC pattern is defined but the app has no IFSC field", () => {
    expect(IFSC_REGEX.test("HDFC0001234")).toBe(true);
    expect(IFSC_REGEX.test("HDFC1001234")).toBe(false);
  });
});
