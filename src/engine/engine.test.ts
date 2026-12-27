import { parseRupeeInputToPaisa } from "./types";
import { describe, expect, it } from "vitest";
import { CapitalLedgerEngine } from "./ledger";
import {
  RULE_PROFILES,
  calculateEmployeeMaxLots,
  calculateLotAmountPaisa,
  calculateMainboardBounds,
  calculateSmeBounds,
  checkDuplicateAndEligibility,
  computeExpectedSettlement,
  classifyMainboardAmount,
  classifySmeLots,
  interpretWorkerResponse,
  parseWorkerShareCount,
  resolveRuleProfile,
  validateApplicationInputs,
  validateIpoPricing,
} from "./rules";
import { createSeededEngine, FICTIONAL_INVESTORS, PROTOTYPE_NOW_ISO } from "./seed";
import { InvestorAccount, IpoRecord, LAKH_2, LAKH_5, LAKH_10, rs } from "./types";

function makeTestIpo(overrides: Partial<IpoRecord> = {}): IpoRecord {
  return {
    id: "FIC-MB-1",
    name: "Fictional Mainboard Ltd",
    board: "mainboard",
    status: "open",
    openDate: "2026-12-20",
    closeDate: "2026-12-22",
    allotmentDate: "2026-12-23",
    asbaUnlockDatetime: "2026-12-24T12:00:00+05:30",
    listingDate: "2026-12-26",
    timelineSource: "RHP",
    timelineVerifiedAt: "2026-12-20T09:00:00+05:30",
    timelineStatus: "verified",
    timelineTimezone: "Asia/Kolkata",
    lowerBandPaisa: rs(95),
    upperBandPaisa: rs(100),
    finalIssuePricePaisa: null,
    lotSize: 150,
    registrar: "Test Registrar",
    quotas: {
      shareholder: { enabled: true, maxAmountPaisa: LAKH_2, discountPerSharePaisa: 0, combinableWithMain: true },
      employee: { enabled: true, maxAmountPaisa: LAKH_5, discountPerSharePaisa: rs(10), combinableWithMain: true },
      policyholder: { enabled: true, maxAmountPaisa: LAKH_2, discountPerSharePaisa: 0, combinableWithMain: true },
    },
    duplicatePolicy: {
      policyId: "DUP-FIC-MB-1",
      allowReservedWithMain: true,
      allowMultipleReserved: true,
    },
    ...overrides,
  };
}

function makeTestInvestor(id = "INV-T1", overrides: Partial<InvestorAccount> = {}): InvestorAccount {
  return {
    id,
    fullName: `Investor ${id}`,
    entityType: "individual",
    maskedPan: `XXXXX${id.slice(-4)}K`,
    panHash: `PAN-${id}`,
    defaultDematId: `DM-${id}-1`,
    defaultBankId: `BK-${id}-1`,
    demats: [
      { id: `DM-${id}-1`, broker: "Zerodha", maskedDemat: "12081600-XXXX0001", isPrimary: true },
      { id: `DM-${id}-2`, broker: "ICICI Direct", maskedDemat: "IN302679-XXXX0002", isPrimary: false },
    ],
    banks: [
      { id: `BK-${id}-1`, bankName: "HDFC Bank", maskedAccount: "XXXX1111", asbaSupported: true, upiSupported: true },
      { id: `BK-${id}-2`, bankName: "ICICI Bank", maskedAccount: "XXXX2222", asbaSupported: true, upiSupported: true },
    ],
    ...overrides,
  };
}

describe("Phase 0 v3 Ported Tests (1–33)", () => {
  it("#1 Mainboard Retail 1-lot default at upper band (Rs 100 x 150)", () => {
    const amt = calculateLotAmountPaisa(1, 150, rs(100));
    expect(amt).toBe(rs(15_000));
    expect(classifyMainboardAmount(amt)).toBe("retail");
  });

  it("#2 Mainboard Retail max lots under Rs 2,00,000", () => {
    const b = calculateMainboardBounds(rs(100), 150);
    expect(b.retailMaxLots).toBe(13);
    expect(b.retailMaxAmountPaisa).toBe(rs(1_95_000));
    expect(calculateLotAmountPaisa(14, 150, rs(100))).toBe(rs(2_10_000));
  });

  it("#3 Mainboard Retail exact Rs 2,00,000 boundary (Rs 100 x 200)", () => {
    const amt = calculateLotAmountPaisa(10, 200, rs(100));
    expect(amt).toBe(rs(2_00_000));
    expect(classifyMainboardAmount(amt)).toBe("retail");
  });

  it("#4 Mainboard sNII minimum lots (> Rs 2,00,000)", () => {
    const b = calculateMainboardBounds(rs(100), 150);
    expect(b.sniiMinLots).toBe(14);
    expect(b.sniiMinAmountPaisa).toBe(rs(2_10_000));
    expect(classifyMainboardAmount(b.sniiMinAmountPaisa)).toBe("snii");
    expect(classifyMainboardAmount(rs(1_95_000))).toBe("retail");
  });

  it("#5 Mainboard sNII upper boundary (<= Rs 10,00,000)", () => {
    const b = calculateMainboardBounds(rs(100), 150);
    expect(b.sniiMaxLots).toBe(66);
    expect(b.sniiMaxAmountPaisa).toBe(rs(9_90_000));
    expect(classifyMainboardAmount(b.sniiMaxAmountPaisa)).toBe("snii");
    expect(b.bniiMinLots).toBe(67);
    expect(b.bniiMinAmountPaisa).toBe(rs(10_05_000));
    expect(classifyMainboardAmount(b.bniiMinAmountPaisa)).toBe("bnii");
  });

  it("#6 Mainboard bNII minimum lots (> Rs 10,00,000)", () => {
    expect(classifyMainboardAmount(LAKH_10)).toBe("snii");
    expect(classifyMainboardAmount(LAKH_10 + rs(1))).toBe("bnii");
  });

  it("#7 Mainboard Retail + Shareholder on same PAN allowed; second Shareholder blocked", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);

    engine.createApplication({
      applicationId: "APP-0701",
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
    });
    engine.createApplication({
      applicationId: "APP-0702",
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "shareholder",
      lots: 1,
      timestamp: "2026-12-20T10:01:00+05:30",
    });
    expect(engine.applications.size).toBe(2);

    const dup = checkDuplicateAndEligibility({
      ipo,
      investor: inv,
      category: "shareholder",
      existingApplications: [...engine.applications.values()],
    });
    expect(dup.allowed).toBe(false);
    expect(dup.ruleCode).toBe("DUP-FIC-MB-1/SAME-CATEGORY");
    expect(dup.conflictingApplicationId).toBe("APP-0702");
  });

  it("#8 Mainboard Retail + sNII / bNII mutual exclusion on same PAN", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);

    engine.createApplication({
      applicationId: "APP-0801",
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
    });

    const snii = checkDuplicateAndEligibility({
      ipo,
      investor: inv,
      category: "snii",
      existingApplications: [...engine.applications.values()],
    });
    expect(snii.allowed).toBe(false);
    expect(snii.ruleCode).toBe("DUP-FIC-MB-1/MAIN-EXCLUSIVE");
    expect(snii.conflictingApplicationId).toBe("APP-0801");

    const bnii = checkDuplicateAndEligibility({
      ipo,
      investor: inv,
      category: "bnii",
      existingApplications: [...engine.applications.values()],
    });
    expect(bnii.allowed).toBe(false);
  });

  it("#9 Mainboard Employee quota with Rs 10/share discount (default Rs 5L cap, editable per IPO)", () => {
    const def = calculateEmployeeMaxLots(rs(100), 150, rs(10), LAKH_5);
    expect(def.netPricePerSharePaisa).toBe(rs(90));
    expect(def.lotValuePaisa).toBe(rs(13_500));
    expect(def.maxLots).toBe(37);
    expect(def.maxAmountPaisa).toBe(rs(4_99_500));

    const cap2L = calculateEmployeeMaxLots(rs(100), 150, rs(10), LAKH_2);
    expect(cap2L.maxLots).toBe(14);
    expect(cap2L.maxAmountPaisa).toBe(rs(1_89_000));
  });

  it("#10 Mainboard Policyholder + Retail allowed only when IPO enables Policyholder quota", () => {
    const ipoWith = makeTestIpo({ id: "FIC-MB-2" });
    const ipoWithout = makeTestIpo({
      id: "FIC-MB-3",
      quotas: {
        ...makeTestIpo().quotas,
        policyholder: { enabled: false, maxAmountPaisa: 0, discountPerSharePaisa: 0, combinableWithMain: false },
      },
      duplicatePolicy: { policyId: "DUP-FIC-MB-3", allowReservedWithMain: true, allowMultipleReserved: true },
    });
    const inv = makeTestInvestor();
    expect(checkDuplicateAndEligibility({ ipo: ipoWith, investor: inv, category: "policyholder", existingApplications: [] }).allowed).toBe(true);
    const res = checkDuplicateAndEligibility({ ipo: ipoWithout, investor: inv, category: "policyholder", existingApplications: [] });
    expect(res.allowed).toBe(false);
    expect(res.ruleCode).toBe("DUP-FIC-MB-3/QUOTA-NOT-OFFERED");
  });

  it("#11 SME IPO under June 2025 active profile", () => {
    const prof = resolveRuleProfile("sme", "2026-12-20");
    expect(prof.id).toBe("SME_2025_06");
    const b = calculateSmeBounds(rs(108), 1200, prof);
    expect(b.individualMinLots).toBe(2);
    expect(b.individualAmountPaisa).toBe(rs(2_59_200));
    expect(b.sniiMinLots).toBe(3);
    expect(b.sniiMaxLots).toBe(7);
    expect(b.bniiMinLots).toBe(8);
    expect(b.bniiMinAmountPaisa).toBe(rs(10_36_800));
  });

  it("#12 SME 22 Dec 2026 Board-approved future profile strictly pending_notification", () => {
    const future = RULE_PROFILES.SME_2026_12_BOARD;
    expect(future.status).toBe("pending_notification");
    expect(future.effective_from).toBeNull();
    expect(future.min_application_amount).toBe(rs(1_00_000));
    expect(resolveRuleProfile("sme", "2026-12-27", "pending_2026_12").id).toBe("SME_2025_06");
  });

  it("#13 Upper-band default vs manual final-price override (final Rs 95; snapshot unchanged; no auto bank debit)", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);

    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 2, // 300 shares @ ₹100 = ₹30,000
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-13",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      amountPaisa: rs(30_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:10:00+05:30",
      evidenceReference: "UPI-13",
    });

    engine.setFinalIssuePrice(ipo.id, rs(95), "Final price ₹95");
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-001`,
      applicationId: app.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "allotted",
      allottedShares: 300,
      provenance: "registrar_verified",
    });

    // Before unlock window: confirmed debited stays ₹0!
    const pos = engine.computePosition(app.id, "2026-12-24T09:00:00+05:30");
    expect(pos.appliedAmountPaisa).toBe(rs(30_000));
    expect(pos.expectedDebitPaisa).toBe(rs(28_500));
    expect(pos.expectedReleasePaisa).toBe(rs(1_500));
    expect(pos.bankConfirmedDebitedPaisa).toBe(0);
    expect(pos.pendingBankConfirmationPaisa).toBe(rs(30_000));
    // Snapshot unchanged
    expect(app.snapshot.bidPricePerSharePaisa).toBe(rs(100));
    expect(app.snapshot.appliedAmountPaisa).toBe(rs(30_000));
  });

  it("#14 Partial allotment (10 lots applied, 1 allotted) — allotment result != bank debit", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);

    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 10, // ₹1,50,000
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-14",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-001",
      amountPaisa: rs(1_50_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:10:00+05:30",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-002`,
      applicationId: app.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "partial",
      allottedShares: 150,
      provenance: "registrar_verified",
    });

    const pre = engine.computePosition(app.id, "2026-12-24T09:00:00+05:30");
    expect(pre.bankConfirmedDebitedPaisa).toBe(0);
    expect(pre.pendingBankConfirmationPaisa).toBe(rs(1_50_000));
    expect(pre.expectedDebitPaisa).toBe(rs(15_000));
    expect(pre.expectedReleasePaisa).toBe(rs(1_35_000));
    expect(pre.reconciliationStatus).toBe("AWAITING_BANK_DEBIT");

    engine.appendCapitalEvent({
      idempotencyKey: "deb-14",
      applicationId: app.id,
      type: "ALLOTMENT_DEBIT_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:30:00+05:30",
      evidenceReference: "SMS-14",
    });
    const mid = engine.computePosition(app.id, "2026-12-24T09:35:00+05:30");
    expect(mid.bankConfirmedDebitedPaisa).toBe(rs(15_000));
    expect(mid.pendingBankConfirmationPaisa).toBe(rs(1_35_000));
    expect(mid.reconciliationStatus).toBe("AWAITING_BANK_RELEASE");

    engine.appendCapitalEvent({
      idempotencyKey: "rel-14",
      applicationId: app.id,
      type: "RELEASE_CONFIRMED",
      amountPaisa: rs(1_35_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T10:00:00+05:30",
      evidenceReference: "REL-14",
    });
    const post = engine.computePosition(app.id, "2026-12-24T10:05:00+05:30");
    expect(post.bankConfirmedReleasedPaisa).toBe(rs(1_35_000));
    expect(post.reconciliationStatus).toBe("MATCHED");
  });

  it("#15 Non-allotment does not auto-release capital before unlock time", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);

    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 4, // ₹60,000
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-15",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-002",
      amountPaisa: rs(60_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:10:00+05:30",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-003`,
      applicationId: app.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "not_allotted",
      allottedShares: 0,
      provenance: "registrar_verified",
    });

    const pre = engine.computePosition(app.id, "2026-12-24T10:00:00+05:30");
    expect(pre.state).toBe("PENDING_CONFIRMATION");
    expect(pre.pendingEffectivePaisa).toBe(rs(60_000));
    expect(pre.bankConfirmedReleasedPaisa).toBe(0);
    expect(pre.reconciliationStatus).toBe("AWAITING_BANK_RELEASE");

    engine.appendCapitalEvent({
      idempotencyKey: "rel-15",
      applicationId: app.id,
      type: "RELEASE_CONFIRMED",
      amountPaisa: rs(60_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T10:30:00+05:30",
      evidenceReference: "REL-15",
    });
    const post = engine.computePosition(app.id, "2026-12-24T10:35:00+05:30");
    expect(post.bankConfirmedReleasedPaisa).toBe(rs(60_000));
    expect(post.reconciliationStatus).toBe("MATCHED");
  });

  it("#16 Failed / expired UPI mandate produces Rs 0 blocked and Rs 0 debited", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);

    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true, // Pass 2: bank/mandate events now require a submitted application
    });
    engine.appendCapitalEvent({
      idempotencyKey: "pln-16",
      applicationId: app.id,
      type: "PLAN_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:00:00+05:30",
    });
    engine.appendCapitalEvent({
      idempotencyKey: "fail-16",
      applicationId: app.id,
      type: "MANDATE_FAILED",
      amountPaisa: 0,
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T18:00:00+05:30",
    });
    const pos = engine.computePosition(app.id, "2026-12-25T14:00:00+05:30");
    expect(pos.plannedAmountPaisa).toBe(0);
    expect(pos.confirmedBlockedPaisa).toBe(0);
    expect(pos.bankConfirmedDebitedPaisa).toBe(0);
    expect(pos.state).toBe("MANDATE_FAILED");
  });

  it("#17 Bank debit reversal & subsequent release/refund (append-only)", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);

    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 2,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-17",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-003",
      amountPaisa: rs(30_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-004`,
      applicationId: app.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "allotted",
      allottedShares: 300,
      provenance: "registrar_verified",
    });
    const deb = engine.appendCapitalEvent({
      idempotencyKey: "deb-17",
      applicationId: app.id,
      type: "ALLOTMENT_DEBIT_CONFIRMED",
      amountPaisa: rs(30_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:00:00+05:30",
      evidenceReference: "SMS-17",
    });
    const beforeCount = engine.capitalEvents.length;

    engine.appendCapitalEvent({
      idempotencyKey: "rev-17",
      applicationId: app.id,
      type: "EVENT_REVERSED",
      amountPaisa: 0,
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:30:00+05:30",
      reversesEventId: deb.event.eventId,
    });
    const afterRev = engine.computePosition(app.id, "2026-12-24T09:35:00+05:30");
    expect(afterRev.bankConfirmedDebitedPaisa).toBe(0);
    expect(afterRev.pendingBankConfirmationPaisa).toBe(rs(30_000));
    expect(engine.capitalEvents.length).toBe(beforeCount + 1);
  });

  it("#18 Worker decimal share parsing & error handling", () => {
    expect(parseWorkerShareCount("150.00")).toBe(150);
    expect(parseWorkerShareCount("1,500.00")).toBe(1500);
    expect(parseWorkerShareCount("150.25")).toBeNull();
    expect(interpretWorkerResponse({ httpStatus: 404 }).status).toBe("error_unavailable");
    expect(interpretWorkerResponse({ timedOut: true }).status).toBe("error_unavailable");
    expect(interpretWorkerResponse({ httpStatus: 503 }).status).toBe("error_unavailable");
    expect(interpretWorkerResponse({ httpStatus: 200, rawAllottedShares: "150.00" }).allottedShares).toBe(150);
    expect(interpretWorkerResponse({ httpStatus: 200, rawAllottedShares: "0" }).status).toBe("not_allotted");
    expect(interpretWorkerResponse({ httpStatus: 200, panMismatch: true }).status).toBe("error_unavailable");
    expect(interpretWorkerResponse({ httpStatus: 200, noRecordFound: true }).status).toBe("verification_required");
    expect(interpretWorkerResponse({ httpStatus: 200, captchaRequired: true }).status).toBe("verification_required");
  });

  it("#19 SME lot boundary: minimum 2 lots > Rs 2,00,000, and 1 lot rejected", () => {
    const prof = RULE_PROFILES.SME_2025_06;
    const ok2 = classifySmeLots(2, rs(108), 1200, prof);
    expect(ok2.ok).toBe(true);
    if (ok2.ok) {
      expect(ok2.category).toBe("sme_individual");
      expect(ok2.amountPaisa).toBe(rs(2_59_200));
    }
    const rej1 = classifySmeLots(1, rs(108), 1200, prof);
    expect(rej1.ok).toBe(false);
  });

  it("#20 sNII upper threshold: exactly Rs 10,00,000 vs Rs 10,00,001 (Mainboard and SME)", () => {
    expect(classifyMainboardAmount(LAKH_10)).toBe("snii");
    expect(classifyMainboardAmount(LAKH_10 + rs(1))).toBe("bnii");
    const sme7 = classifySmeLots(7, rs(108), 1200, RULE_PROFILES.SME_2025_06);
    const sme8 = classifySmeLots(8, rs(108), 1200, RULE_PROFILES.SME_2025_06);
    expect(sme7.ok && sme7.category).toBe("snii");
    expect(sme8.ok && sme8.category).toBe("bnii");
  });

  it("#21 SME transition periods: issue date, issuer election, and pending-notification profile", () => {
    expect(resolveRuleProfile("sme", "2025-06-30", undefined, true).id).toBe("SME_PRE_2025");
    expect(resolveRuleProfile("sme", "2025-07-01", undefined, true).id).toBe("SME_2025_06");
    expect(resolveRuleProfile("sme", "2027-02-15", "revised", true).id).toBe("SME_SYN_TRANSITION");
    expect(resolveRuleProfile("sme", "2027-02-15", "old", true).id).toBe("SME_2025_06");
    expect(resolveRuleProfile("sme", "2027-02-15", undefined, true).id).toBe("SME_2025_06");
    expect(resolveRuleProfile("sme", "2027-03-01", undefined, true).id).toBe("SME_SYN_TRANSITION");
    expect(resolveRuleProfile("sme", "2026-12-27", "pending_2026_12", true).id).toBe("SME_2025_06");
  });

  it("#22 IPO-specific reserved quotas and multiple reserved categories", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo({
      id: "FIC-MB-6",
      duplicatePolicy: {
        policyId: "DUP-FIC-MB-6",
        allowReservedWithMain: true,
        allowMultipleReserved: true,
        disallowCombinations: [["retail", "employee"]],
      },
    });
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    engine.createApplication({
      applicationId: "APP-2220",
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
    });
    const blocked = checkDuplicateAndEligibility({
      ipo,
      investor: inv,
      category: "employee",
      existingApplications: [...engine.applications.values()],
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.ruleCode).toBe("DUP-FIC-MB-6/RESERVED-NOT-COMBINABLE");
    expect(blocked.conflictingApplicationId).toBe("APP-2220");
  });

  it("#23 Same category across two Demat accounts of the same PAN blocked; different PAN allowed", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv1 = makeTestInvestor("INV-23A");
    const inv2 = makeTestInvestor("INV-23B");
    engine.addIpo(ipo);
    engine.addInvestor(inv1);
    engine.addInvestor(inv2);

    engine.createApplication({
      applicationId: "APP-2301",
      ipoId: ipo.id,
      investorId: inv1.id,
      dematId: inv1.demats[0].id,
      bankId: inv1.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
    });
    expect(() =>
      engine.createApplication({
        ipoId: ipo.id,
        investorId: inv1.id,
        dematId: inv1.demats[1].id, // second Demat, same PAN!
        bankId: inv1.defaultBankId,
        category: "retail",
        lots: 1,
        timestamp: "2026-12-20T10:05:00+05:30",
      })
    ).toThrow(/APP-2301/);

    expect(
      checkDuplicateAndEligibility({
        ipo,
        investor: inv2,
        category: "retail",
        existingApplications: [...engine.applications.values()],
      }).allowed
    ).toBe(true);
  });

  it("#24 Partial bank debit (confirmed Rs 10,000 < expected Rs 15,000) & evidence requirement", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 10,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-24",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-004",
      amountPaisa: rs(1_50_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:10:00+05:30",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-005`,
      applicationId: app.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "partial",
      allottedShares: 150,
      provenance: "registrar_verified",
    });
    // Without evidence -> rejected
    expect(() =>
      engine.appendCapitalEvent({
        idempotencyKey: "deb-24-no-ev",
        applicationId: app.id,
        type: "ALLOTMENT_DEBIT_CONFIRMED",
        amountPaisa: rs(10_000),
        bankTransactionDate: "2026-12-24",
        serverReceivedAt: "2026-12-24T09:00:00+05:30",
      })
    ).toThrow(/evidence_reference/);

    engine.appendCapitalEvent({
      idempotencyKey: "deb-24",
      applicationId: app.id,
      type: "ALLOTMENT_DEBIT_CONFIRMED",
      amountPaisa: rs(10_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:05:00+05:30",
      evidenceReference: "SMS-24",
    });
    const pos = engine.computePosition(app.id, "2026-12-24T09:10:00+05:30");
    expect(pos.reconciliationStatus).toBe("UNDER_DEBITED");
    expect(pos.autoClosed).toBe(false);
    expect(pos.bankConfirmedDebitedPaisa).toBe(rs(10_000));
    expect(pos.pendingBankConfirmationPaisa).toBe(rs(1_40_000));
  });

  it("#25 Over-debit / mismatch (confirmed Rs 20,000 != expected Rs 15,000)", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 10,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-25",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-005",
      amountPaisa: rs(1_50_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:10:00+05:30",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-006`,
      applicationId: app.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "partial",
      allottedShares: 150,
      provenance: "registrar_verified",
    });
    engine.appendCapitalEvent({
      idempotencyKey: "deb-25",
      applicationId: app.id,
      type: "ALLOTMENT_DEBIT_CONFIRMED",
      amountPaisa: rs(20_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:05:00+05:30",
      evidenceReference: "SMS-25",
    });
    const pos = engine.computePosition(app.id, "2026-12-24T09:10:00+05:30");
    expect(pos.reconciliationStatus).toBe("DEBIT_MISMATCH");
    expect(pos.autoClosed).toBe(false);
    expect(pos.bankConfirmedDebitedPaisa).toBe(rs(20_000));
  });

  it("#26 Duplicate event on offline sync retry (same idempotency_key twice -> no-op)", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-26",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-006",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:10:00+05:30",
    });
    const first = engine.appendCapitalEvent({
      idempotencyKey: "deb-26-same",
      applicationId: app.id,
      type: "ALLOTMENT_DEBIT_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:05:00+05:30",
      evidenceReference: "SMS-26",
    });
    const countAfterFirst = engine.capitalEvents.length;
    const retry = engine.appendCapitalEvent({
      idempotencyKey: "deb-26-same",
      applicationId: app.id,
      type: "ALLOTMENT_DEBIT_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:06:00+05:30",
      evidenceReference: "SMS-26",
    });
    expect(first.applied).toBe(true);
    expect(retry.noop).toBe(true);
    expect(engine.capitalEvents.length).toBe(countAfterFirst);
  });

  it("#27 Two-device concurrent edit with stale revision; submitted snapshot immutability", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 2,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: false,
    });
    const resA = engine.updateApplication({
      applicationId: app.id,
      expectedRevision: 1,
      deviceId: "DEV-A",
      timestamp: "2026-12-20T10:05:00+05:30",
      changes: { lots: 3 },
    });
    expect(resA.applied).toBe(true);
    const resB = engine.updateApplication({
      applicationId: app.id,
      expectedRevision: 1, // stale!
      deviceId: "DEV-B",
      timestamp: "2026-12-20T10:06:00+05:30",
      changes: { lots: 5, bankId: inv.banks[1].id },
    });
    expect(resB.conflict).toBe(true);
    expect(resB.record.pendingConflict?.status).toBe("awaiting_user_resolution");
    expect(resB.record.lots).toBe(3);

    engine.submitApplication(app.id, "2026-12-20T10:10:00+05:30");
    expect(() =>
      engine.updateApplication({
        applicationId: app.id,
        expectedRevision: app.revision,
        deviceId: "DEV-A",
        timestamp: "2026-12-20T10:15:00+05:30",
        changes: { lots: 4 },
      })
    ).toThrow(/immutable/);
  });

  it("#28 Double reversal protection", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-28",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-007",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:10:00+05:30",
    });
    const deb = engine.appendCapitalEvent({
      idempotencyKey: "deb-28",
      applicationId: app.id,
      type: "ALLOTMENT_DEBIT_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:05:00+05:30",
      evidenceReference: "SMS-28",
    });
    engine.appendCapitalEvent({
      idempotencyKey: "rev-28-1",
      applicationId: app.id,
      type: "EVENT_REVERSED",
      amountPaisa: 0,
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:10:00+05:30",
      reversesEventId: deb.event.eventId,
    });
    expect(() =>
      engine.appendCapitalEvent({
        idempotencyKey: "rev-28-2",
        applicationId: app.id,
        type: "EVENT_REVERSED",
        amountPaisa: 0,
        bankTransactionDate: "2026-12-24",
        serverReceivedAt: "2026-12-24T09:15:00+05:30",
        reversesEventId: deb.event.eventId,
      })
    ).toThrow(/double reversal rejected/);
  });

  it("#29 Over-release prevention (guard-only write validation)", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 10,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-29",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-008",
      amountPaisa: rs(1_50_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:10:00+05:30",
    });
    engine.appendCapitalEvent({
      idempotencyKey: "deb-29",
      applicationId: app.id,
      type: "ALLOTMENT_DEBIT_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:05:00+05:30",
      evidenceReference: "SMS-29",
    });
    expect(() =>
      engine.appendCapitalEvent({
        idempotencyKey: "rel-29-over",
        applicationId: app.id,
        type: "RELEASE_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-009",
        amountPaisa: rs(1_50_000), // exceeds ₹1,35,000 pending!
        bankTransactionDate: "2026-12-24",
        serverReceivedAt: "2026-12-24T09:10:00+05:30",
      })
    ).toThrow(/OVER_RELEASE_BLOCKED/);
  });

  it("#30 Invalid inputs rejected cleanly", () => {
    expect(() => validateApplicationInputs({ investorId: "I", dematId: "D", category: "retail", lots: 0, pricePaisa: rs(100) })).toThrow();
    expect(() => validateApplicationInputs({ investorId: "I", dematId: "D", category: "retail", lots: -1, pricePaisa: rs(100) })).toThrow();
    expect(() => validateApplicationInputs({ investorId: "", dematId: "D", category: "retail", lots: 1, pricePaisa: rs(100) })).toThrow();
    expect(() => validateApplicationInputs({ investorId: "I", dematId: "", category: "retail", lots: 1, pricePaisa: rs(100) })).toThrow();
    expect(() => validateApplicationInputs({ investorId: "I", dematId: "D", category: "qib_invalid", lots: 1, pricePaisa: rs(100) })).toThrow();
    expect(() => validateIpoPricing(rs(-10), rs(100), 10)).toThrow();
    expect(() => validateIpoPricing(rs(110), rs(100), 10)).toThrow();
    expect(() => validateApplicationInputs({ investorId: "I", dematId: "D", category: "retail", lots: 1, pricePaisa: rs(100) })).not.toThrow();
  });

  it("#31 Multiple partial releases summing to full release", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 10,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-31",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-010",
      amountPaisa: rs(1_50_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:10:00+05:30",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-007`,
      applicationId: app.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "partial",
      allottedShares: 150,
      provenance: "registrar_verified",
    });
    engine.appendCapitalEvent({
      idempotencyKey: "deb-31",
      applicationId: app.id,
      type: "ALLOTMENT_DEBIT_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:00:00+05:30",
      evidenceReference: "SMS-31",
    });
    engine.appendCapitalEvent({
      idempotencyKey: "rel-31-1",
      applicationId: app.id,
      type: "RELEASE_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-011",
      amountPaisa: rs(60_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:30:00+05:30",
    });
    const t1 = engine.computePosition(app.id, "2026-12-24T09:35:00+05:30");
    expect(t1.state).toBe("PENDING_CONFIRMATION");
    expect(t1.bankConfirmedReleasedPaisa).toBe(rs(60_000));
    expect(t1.bankConfirmedReleasedPaisa).toBe(rs(60_000));

    engine.appendCapitalEvent({
      idempotencyKey: "rel-31-2",
      applicationId: app.id,
      type: "RELEASE_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-012",
      amountPaisa: rs(75_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T10:00:00+05:30",
    });
    const t2 = engine.computePosition(app.id, "2026-12-24T10:05:00+05:30");
    expect(t2.state).toBe("SETTLED");
    expect(t2.reconciliationStatus).toBe("MATCHED");
    expect(t2.bankConfirmedReleasedPaisa + t2.bankConfirmedDebitedPaisa).toBe(rs(1_50_000));
  });

  it("#32 Reversal of mistaken ALLOTMENT_DEBIT_CONFIRMED restores pending & AWAITING_BANK_DEBIT", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 10,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-32",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-013",
      amountPaisa: rs(1_50_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:10:00+05:30",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-008`,
      applicationId: app.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "partial",
      allottedShares: 150,
      provenance: "registrar_verified",
    });
    const deb = engine.appendCapitalEvent({
      idempotencyKey: "deb-32",
      applicationId: app.id,
      type: "ALLOTMENT_DEBIT_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:00:00+05:30",
      evidenceReference: "SMS-32",
    });
    expect(engine.computePosition(app.id, "2026-12-24T09:05:00+05:30").reconciliationStatus).toBe("AWAITING_BANK_RELEASE");

    engine.appendCapitalEvent({
      idempotencyKey: "rev-32",
      applicationId: app.id,
      type: "EVENT_REVERSED",
      amountPaisa: 0,
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:10:00+05:30",
      reversesEventId: deb.event.eventId,
    });
    const after = engine.computePosition(app.id, "2026-12-24T09:15:00+05:30");
    expect(after.bankConfirmedDebitedPaisa).toBe(0);
    expect(after.pendingBankConfirmationPaisa).toBe(rs(1_50_000));
    expect(after.reconciliationStatus).toBe("AWAITING_BANK_DEBIT");
  });

  it("#33 Allotment-check history is append-only with manual override preserved", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-009`,
      applicationId: app.id,
      checkedAt: "2026-12-23T20:00:00+05:30",
      bankDate: "2026-12-23",
      status: "error_unavailable",
      allottedShares: 0,
      provenance: "worker_error",
      errorClass: "http_404",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-010`,
      applicationId: app.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "allotted",
      allottedShares: 150,
      provenance: "registrar_verified",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-011`,
      applicationId: app.id,
      checkedAt: "2026-12-23T21:30:00+05:30",
      bankDate: "2026-12-23",
      status: "not_allotted",
      allottedShares: 0,
      provenance: "manual_confirmed",
    });
    const hist = engine.getAllotmentHistory(app.id);
    expect(hist.map((h) => h.status)).toEqual(["error_unavailable", "allotted", "not_allotted"]);
    expect(hist[0].errorClass).toBe("http_404");
    expect(app.allotmentStatus).toBe("not_allotted");
  });
});

describe("Phase 0 v3.1 ChatGPT Clarifications & Gemini Pro Edge Cases (34–43)", () => {
  it("#34 ChatGPT Edit 1: REFUND_CONFIRMED links to original debit and stays separate from RELEASE_CONFIRMED", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 10,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-34",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-014",
      amountPaisa: rs(1_50_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:10:00+05:30",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-012`,
      applicationId: app.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "partial",
      allottedShares: 150,
      provenance: "registrar_verified",
    });
    const deb = engine.appendCapitalEvent({
      idempotencyKey: "deb-34",
      applicationId: app.id,
      type: "ALLOTMENT_DEBIT_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:00:00+05:30",
      evidenceReference: "SMS-34",
    });
    engine.appendCapitalEvent({
      idempotencyKey: "rel-34",
      applicationId: app.id,
      type: "RELEASE_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-015",
      amountPaisa: rs(1_35_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:30:00+05:30",
    });
    // Now bank refunds the ₹15,000 previously debited
    engine.appendCapitalEvent({
      idempotencyKey: "ref-34",
      applicationId: app.id,
      type: "REFUND_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-26",
      serverReceivedAt: "2026-12-26T10:00:00+05:30",
      refundsDebitEventId: deb.event.eventId,
      evidenceReference: "NEFT-REF-34",
    });
    const pos = engine.computePosition(app.id, "2026-12-26T11:00:00+05:30");
    expect(pos.bankConfirmedReleasedPaisa).toBe(rs(1_35_000));
    expect(pos.bankConfirmedRefundedPaisa).toBe(rs(15_000));
    expect(pos.reconciliationStatus).toBe("REFUNDED");
  });

  it("#35 ChatGPT Edit 2: Applied Rs 1,50,000 vs Bank-Confirmed Blocked Rs 1,40,000 stays honest", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 10,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-35",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-016",
      amountPaisa: rs(1_40_000), // ₹10,000 less than applied!
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:10:00+05:30",
    });
    const pos = engine.computePosition(app.id, "2026-12-21T10:00:00+05:30");
    expect(pos.appliedAmountPaisa).toBe(rs(1_50_000));
    expect(pos.confirmedBlockedPaisa).toBe(rs(1_40_000));
    expect(pos.pendingBankConfirmationPaisa).toBe(rs(1_40_000));
  });

  it("#36 ChatGPT Edit 3: Reversing BLOCK_CONFIRMED, RELEASE_CONFIRMED, and REFUND_CONFIRMED", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    const blk = engine.appendCapitalEvent({
      idempotencyKey: "blk-36",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-017",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:00:00+05:30",
    });
    const rel = engine.appendCapitalEvent({
      idempotencyKey: "rel-36",
      applicationId: app.id,
      type: "RELEASE_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-018",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-21",
      serverReceivedAt: "2026-12-21T10:00:00+05:30",
    });
    engine.appendCapitalEvent({
      idempotencyKey: "rev-rel-36",
      applicationId: app.id,
      type: "EVENT_REVERSED",
      amountPaisa: 0,
      bankTransactionDate: "2026-12-21",
      serverReceivedAt: "2026-12-21T11:00:00+05:30",
      reversesEventId: rel.event.eventId,
    });
    expect(engine.computePosition(app.id, "2026-12-21T12:00:00+05:30").bankConfirmedReleasedPaisa).toBe(0);

    engine.appendCapitalEvent({
      idempotencyKey: "rev-blk-36",
      applicationId: app.id,
      type: "EVENT_REVERSED",
      amountPaisa: 0,
      bankTransactionDate: "2026-12-21",
      serverReceivedAt: "2026-12-21T12:30:00+05:30",
      reversesEventId: blk.event.eventId,
    });
    expect(engine.computePosition(app.id, "2026-12-21T13:00:00+05:30").confirmedBlockedPaisa).toBe(0);
  });

  it("#37 Gemini #1: Discounted Employee allotment reconciliation net of Rs 10/share discount", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "employee",
      lots: 2, // 300 shares @ (₹100 - ₹10) = ₹27,000
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-37",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-019",
      amountPaisa: rs(27_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-013`,
      applicationId: app.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "allotted",
      allottedShares: 300,
      provenance: "registrar_verified",
    });
    engine.appendCapitalEvent({
      idempotencyKey: "deb-37",
      applicationId: app.id,
      type: "ALLOTMENT_DEBIT_CONFIRMED",
      amountPaisa: rs(27_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:00:00+05:30",
      evidenceReference: "SMS-37",
    });
    const pos = engine.computePosition(app.id, "2026-12-24T09:30:00+05:30");
    expect(pos.expectedDebitPaisa).toBe(rs(27_000));
    expect(pos.reconciliationStatus).toBe("MATCHED");
  });

  it("#38 Gemini #2: Strict MATCHED — Over-debit + exact remaining release stays DEBIT_MISMATCH", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 10,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-38",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-020",
      amountPaisa: rs(1_50_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-014`,
      applicationId: app.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "partial",
      allottedShares: 150,
      provenance: "registrar_verified",
    });
    engine.appendCapitalEvent({
      idempotencyKey: "deb-38",
      applicationId: app.id,
      type: "ALLOTMENT_DEBIT_CONFIRMED",
      amountPaisa: rs(20_000), // Over-debited by ₹5,000!
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:00:00+05:30",
      evidenceReference: "SMS-38",
    });
    engine.appendCapitalEvent({
      idempotencyKey: "rel-38",
      applicationId: app.id,
      type: "RELEASE_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-021",
      amountPaisa: rs(1_30_000), // Remaining ₹1,30,000 released -> Pending = ₹0
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:30:00+05:30",
    });
    const pos = engine.computePosition(app.id, "2026-12-24T10:00:00+05:30");
    expect(pos.pendingBankConfirmationPaisa).toBe(0);
    expect(pos.reconciliationStatus).toBe("DEBIT_MISMATCH");
    expect(pos.autoClosed).toBe(false);
  });

  it("#39 Gemini #3: Full allotment below cap price (bid Rs 100, final Rs 95 -> expected release Rs 750)", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo({ finalIssuePricePaisa: rs(95) });
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1, // ₹15,000
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-39",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-022",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-015`,
      applicationId: app.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "allotted",
      allottedShares: 150,
      provenance: "registrar_verified",
    });
    engine.appendCapitalEvent({
      idempotencyKey: "deb-39",
      applicationId: app.id,
      type: "ALLOTMENT_DEBIT_CONFIRMED",
      amountPaisa: rs(14_250),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:00:00+05:30",
      evidenceReference: "SMS-39",
    });
    const pos = engine.computePosition(app.id, "2026-12-24T09:30:00+05:30");
    expect(pos.expectedDebitPaisa).toBe(rs(14_250));
    expect(pos.expectedReleasePaisa).toBe(rs(750));
    expect(pos.reconciliationStatus).toBe("AWAITING_BANK_RELEASE");
  });

  it("#40 Gemini #4: Bank debit SMS logged BEFORE registrar check reconciles cleanly once allotment arrives", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-40",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-023",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
    });
    // Early bank debit SMS arrives before registrar publishes result!
    engine.appendCapitalEvent({
      idempotencyKey: "deb-40-early",
      applicationId: app.id,
      type: "ALLOTMENT_DEBIT_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-23",
      serverReceivedAt: "2026-12-23T19:00:00+05:30",
      evidenceReference: "EARLY-SMS-40",
    });
    expect(engine.computePosition(app.id, "2026-12-23T19:30:00+05:30").bankConfirmedDebitedPaisa).toBe(rs(15_000));

    // Registrar check arrives later -> cleanly MATCHED!
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-016`,
      applicationId: app.id,
      checkedAt: "2026-12-23T22:00:00+05:30",
      bankDate: "2026-12-23",
      status: "allotted",
      allottedShares: 150,
      provenance: "registrar_verified",
    });
    expect(engine.computePosition(app.id, "2026-12-23T22:05:00+05:30").reconciliationStatus).toBe("MATCHED");
  });

  it("#41 Gemini #5 & #6: Post-block bid cancellation + two equal partial releases on different dates", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 10,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-41",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-024",
      amountPaisa: rs(1_00_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
    });
    engine.appendCapitalEvent({
      idempotencyKey: "can-41",
      applicationId: app.id,
      type: "BID_CANCELLED_POST_BLOCK",
      amountPaisa: 0,
      bankTransactionDate: "2026-12-21",
      serverReceivedAt: "2026-12-21T14:00:00+05:30",
    });
    expect(engine.computePosition(app.id, "2026-12-22T10:00:00+05:30").reconciliationStatus).toBe("AWAITING_BANK_RELEASE");

    // Two equal ₹50,000 releases on different dates with distinct idempotency keys
    engine.appendCapitalEvent({
      idempotencyKey: "rel-41-d1",
      applicationId: app.id,
      type: "RELEASE_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-025",
      amountPaisa: rs(50_000),
      bankTransactionDate: "2026-12-22",
      serverReceivedAt: "2026-12-22T11:00:00+05:30",
    });
    engine.appendCapitalEvent({
      idempotencyKey: "rel-41-d2",
      applicationId: app.id,
      type: "RELEASE_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-026",
      amountPaisa: rs(50_000),
      bankTransactionDate: "2026-12-23",
      serverReceivedAt: "2026-12-23T11:00:00+05:30",
    });
    const pos = engine.computePosition(app.id, "2026-12-23T12:00:00+05:30");
    expect(pos.bankConfirmedReleasedPaisa).toBe(rs(1_00_000));
    expect(pos.reconciliationStatus).toBe("MATCHED");
  });

  it("#42 Gemini #7 & #8: Debit logged against Not Allotted -> DEBIT_MISMATCH; Non-individual barred from Retail/Employee; SME >Rs 2L lot math", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    const firm = makeTestInvestor("FIRM-1", { entityType: "partnership" });
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    engine.addInvestor(firm);

    // Partnership barred from Retail & Employee
    expect(checkDuplicateAndEligibility({ ipo, investor: firm, category: "retail", existingApplications: [] }).allowed).toBe(false);
    expect(checkDuplicateAndEligibility({ ipo, investor: firm, category: "employee", existingApplications: [] }).allowed).toBe(false);
    expect(checkDuplicateAndEligibility({ ipo, investor: firm, category: "snii", existingApplications: [] }).allowed).toBe(true);

    // SME where 2 lots would be <= ₹2,00,000 (e.g. ₹90 x 1000 = ₹90,000/lot -> needs 3 lots = ₹2,70,000)
    const smeB = calculateSmeBounds(rs(90), 1000, RULE_PROFILES.SME_2025_06);
    expect(smeB.individualMinLots).toBe(3);
    expect(smeB.individualAmountPaisa).toBe(rs(2_70_000));

    // Debit logged against Not Allotted -> DEBIT_MISMATCH
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-42",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-027",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-017`,
      applicationId: app.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "not_allotted",
      allottedShares: 0,
      provenance: "registrar_verified",
    });
    engine.appendCapitalEvent({
      idempotencyKey: "deb-42-err",
      applicationId: app.id,
      type: "ALLOTMENT_DEBIT_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:00:00+05:30",
      evidenceReference: "ERR-SMS-42",
    });
    expect(engine.computePosition(app.id, "2026-12-24T09:30:00+05:30").reconciliationStatus).toBe("DEBIT_MISMATCH");
  });

  it("#43 Display ordered by bank_transaction_date vs Audit ordered by (serverReceivedAt, eventId)", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 2,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    // Backdated bank transaction logged later on server
    engine.appendCapitalEvent({
      eventId: "EV-B",
      idempotencyKey: "k-b",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-028",
      amountPaisa: rs(30_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-22T10:00:00+05:30",
    });
    engine.appendCapitalEvent({
      eventId: "EV-A",
      idempotencyKey: "k-a",
      applicationId: app.id,
      type: "PLAN_CONFIRMED",
      amountPaisa: rs(30_000),
      bankTransactionDate: "2026-12-21",
      serverReceivedAt: "2026-12-21T09:00:00+05:30",
    });
    expect(engine.getLedgerForDisplay(app.id).map((e) => e.eventId)).toEqual(["EV-B", "EV-A"]);
    expect(engine.getAuditTrail(app.id).map((e) => e.eventId)).toEqual(["EV-A", "EV-B"]);
  });
});

describe("Timeline-Based Auto-Settlement Guardrail Tests (44–50)", () => {
  it("#44 Clock boundary in UTC/IST (tested from +04:00 Dubai client timezone): 11:59:59+05:30 vs 12:00:00+05:30", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo({ asbaUnlockDatetime: "2026-12-24T12:00:00+05:30" });
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 10,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-44",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-029",
      amountPaisa: rs(1_50_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-018`,
      applicationId: app.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "partial",
      allottedShares: 150,
      provenance: "registrar_verified",
    });

    // 10:29:59+04:00 Dubai == 11:59:59+05:30 IST (1 second before unlock)
    const before = engine.computePosition(app.id, "2026-12-24T10:29:59+04:00");
    expect(before.state).toBe("PENDING_CONFIRMATION");
    expect(before.timelineAutoDebitedPaisa).toBe(0);
    expect(before.timelineAutoReleasedPaisa).toBe(0);

    // 10:30:00+04:00 Dubai == 12:00:00+05:30 IST (exact unlock moment!)
    const atUnlock = engine.computePosition(app.id, "2026-12-24T10:30:00+04:00");
    expect(atUnlock.state).toBe("AUTO_SETTLED_TIMELINE");
    expect(atUnlock.timelineAutoDebitedPaisa).toBe(rs(15_000));
    expect(atUnlock.timelineAutoReleasedPaisa).toBe(rs(1_35_000));
    expect(atUnlock.debitProvenance).toBe("timeline_auto");
    expect(atUnlock.releaseProvenance).toBe("timeline_auto");
    // Distinct from bank-confirmed!
    expect(atUnlock.bankConfirmedDebitedPaisa).toBe(0);
    expect(atUnlock.bankConfirmedReleasedPaisa).toBe(0);
  });

  it("#45 Unknown/error allotment statuses NEVER auto-settle even well after unlock time", () => {
    const statuses = ["not_checked", "checking", "verification_required", "error_unavailable"] as const;
    for (const st of statuses) {
      const engine = new CapitalLedgerEngine();
      const ipo = makeTestIpo({ asbaUnlockDatetime: "2026-12-24T12:00:00+05:30" });
      const inv = makeTestInvestor();
      engine.addIpo(ipo);
      engine.addInvestor(inv);
      const app = engine.createApplication({
        ipoId: ipo.id,
        investorId: inv.id,
        dematId: inv.defaultDematId,
        bankId: inv.defaultBankId,
        category: "retail",
        lots: 1,
        timestamp: "2026-12-20T10:00:00+05:30",
        submitted: true,
      });
      engine.appendCapitalEvent({
        idempotencyKey: `blk-45-${st}`,
        applicationId: app.id,
        type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-030",
        amountPaisa: rs(15_000),
        bankTransactionDate: "2026-12-20",
        serverReceivedAt: "2026-12-20T10:05:00+05:30",
      });
      if (st !== "not_checked") {
        engine.recordAllotmentCheck({
          idempotencyKey: `test-allot-key-019`,
          applicationId: app.id,
          checkedAt: "2026-12-23T21:00:00+05:30",
          bankDate: "2026-12-23",
          status: st,
          allottedShares: 0,
          provenance: "worker_error",
        });
      }
      const pos = engine.computePosition(app.id, "2026-12-28T18:00:00+05:30");
      expect(pos.timelineAutoDebitedPaisa).toBe(0);
      expect(pos.timelineAutoReleasedPaisa).toBe(0);
      expect(pos.state).toBe("CONFIRMED_BLOCKED");
    }
  });

  it("#46 Never-blocked guard: PLAN_CONFIRMED / MANDATE_FAILED + not_allotted + past unlock = Rs 0 auto-released", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo({ asbaUnlockDatetime: "2026-12-24T12:00:00+05:30" });
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true, // Pass 2: allotment results now require a submitted application
    });
    engine.appendCapitalEvent({
      idempotencyKey: "pln-46",
      applicationId: app.id,
      type: "PLAN_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:00:00+05:30",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-020`,
      applicationId: app.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "not_allotted",
      allottedShares: 0,
      provenance: "registrar_verified",
    });
    const pos = engine.computePosition(app.id, "2026-12-26T15:00:00+05:30");
    expect(pos.timelineAutoReleasedPaisa).toBe(0);
    expect(pos.effectiveReleasedPaisa).toBe(0);
  });

  it("#47 Exception persistence (no re-auto-settle loop) on partial allotment release leg", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo({ asbaUnlockDatetime: "2026-12-24T12:00:00+05:30" });
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 10,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-47",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-031",
      amountPaisa: rs(1_50_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-021`,
      applicationId: app.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "partial",
      allottedShares: 150,
      provenance: "registrar_verified",
    });

    // User flags Still blocked on the excess release leg
    engine.appendCapitalEvent({
      idempotencyKey: "exc-47",
      applicationId: app.id,
      type: "BANK_EXCEPTION_FLAGGED",
      amountPaisa: 0,
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T14:00:00+05:30",
      exceptionLeg: "release",
      exceptionReason: "HDFC hold still active",
    });

    // Re-evaluated days later: debit stays timeline_auto, release stays flagged & pending!
    const stuck = engine.computePosition(app.id, "2026-12-28T18:00:00+05:30");
    expect(stuck.timelineAutoDebitedPaisa).toBe(rs(15_000));
    expect(stuck.timelineAutoReleasedPaisa).toBe(0);
    expect(stuck.pendingEffectivePaisa).toBe(rs(1_35_000));
    expect(stuck.releaseProvenance).toBe("bank_exception_flagged");
    expect(stuck.state).toBe("EXCEPTION");

    // Cleared explicitly when bank release is manually confirmed
    engine.appendCapitalEvent({
      idempotencyKey: "rel-47-manual",
      applicationId: app.id,
      type: "RELEASE_CONFIRMED",
      amountPaisa: rs(1_35_000),
      bankTransactionDate: "2026-12-29",
      serverReceivedAt: "2026-12-29T10:00:00+05:30",
      evidenceReference: "HDFC-REL-47",
    });
    const cleared = engine.computePosition(app.id, "2026-12-29T11:00:00+05:30");
    expect(cleared.hasBankException).toBe(false);
    expect(cleared.releaseProvenance).toBe("bank_confirmed_manual");
    expect(cleared.pendingEffectivePaisa).toBe(0);
  });

  it("#48 Delay +24h records timeline_history and reverts timeline_auto legs without touching bank-verified or flagged rows", () => {
    const engine = createSeededEngine();
    // Vardhman Logistics unlocked on 2026-12-26T12:00:00+05:30; PROTOTYPE_NOW_ISO is 2026-12-27T14:30:00+05:30
    // Delay by +48h (two taps of Delay +24h) so unlock moves to 2026-12-28T12:00:00+05:30 (in the future!)
    const h1 = engine.delayUnlockBy24h("IPO-VARDHMAN", PROTOTYPE_NOW_ISO);
    const h2 = engine.delayUnlockBy24h("IPO-VARDHMAN", PROTOTYPE_NOW_ISO);
    expect(engine.timelineHistory.length).toBe(2);
    expect(h1.previousUnlockDatetime).toBe("2026-12-26T12:00:00+05:30");
    expect(h2.newUnlockDatetime).toBe("2026-12-28T12:00:00+05:30");

    // APP-VRD-01 (bank-verified) stays SETTLED / MATCHED
    expect(engine.computePosition("APP-VRD-01", PROTOTYPE_NOW_ISO).reconciliationStatus).toBe("MATCHED");
    // APP-VRD-05 (flagged HDFC delay) stays EXCEPTION
    expect(engine.computePosition("APP-VRD-05", PROTOTYPE_NOW_ISO).reconciliationStatus).toBe("BANK_EXCEPTION_FLAGGED");
    // APP-VRD-04 (previously timeline auto-settled) reverts cleanly to PENDING_CONFIRMATION!
    const reverted = engine.computePosition("APP-VRD-04", PROTOTYPE_NOW_ISO);
    expect(reverted.state).toBe("PENDING_CONFIRMATION");
    expect(reverted.timelineAutoReleasedPaisa).toBe(0);
  });

  it("#49 Discounted Employee auto-debit & Withdrawn IPO 100% auto-release", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo({ asbaUnlockDatetime: "2026-12-24T12:00:00+05:30", finalIssuePricePaisa: rs(95) });
    const inv1 = makeTestInvestor("INV-49A");
    const inv2 = makeTestInvestor("INV-49B");
    engine.addIpo(ipo);
    engine.addInvestor(inv1);
    engine.addInvestor(inv2);

    // Employee with ₹10 discount, bid at ₹100 (net ₹90 -> ₹13,500 blocked), final ₹95 (net ₹85 -> ₹12,750 expected debit, ₹750 excess release)
    const app1 = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv1.id,
      dematId: inv1.defaultDematId,
      bankId: inv1.defaultBankId,
      category: "employee",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-49a",
      applicationId: app1.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-032",
      amountPaisa: rs(13_500),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-022`,
      applicationId: app1.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "allotted",
      allottedShares: 150,
      provenance: "registrar_verified",
    });
    const pos1 = engine.computePosition(app1.id, "2026-12-24T12:05:00+05:30");
    expect(pos1.timelineAutoDebitedPaisa).toBe(rs(12_750));
    expect(pos1.timelineAutoReleasedPaisa).toBe(rs(750));

    // Withdrawn IPO auto-releases 100% blocked on unlock date
    const ipoW = makeTestIpo({ id: "FIC-WITHDRAWN", asbaUnlockDatetime: "2026-12-24T12:00:00+05:30" });
    engine.addIpo(ipoW);
    const appW = engine.createApplication({
      ipoId: ipoW.id,
      investorId: inv2.id,
      dematId: inv2.defaultDematId,
      bankId: inv2.defaultBankId,
      category: "retail",
      lots: 2,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-49w",
      applicationId: appW.id,
      type: "BLOCK_CONFIRMED",
      evidenceReference: "TEST-BANK-REF-033",
      amountPaisa: rs(30_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
    });
    engine.withdrawIpo(ipoW.id, "2026-12-22T16:00:00+05:30", "2026-12-22");
    const posW = engine.computePosition(appW.id, "2026-12-24T13:00:00+05:30");
    expect(posW.timelineAutoDebitedPaisa).toBe(0);
    expect(posW.timelineAutoReleasedPaisa).toBe(rs(30_000));
    expect(posW.state).toBe("AUTO_SETTLED_TIMELINE");
  });

  it("#50 Seeded prototype dataset integrity: 25 A–Z investors, Vardhman 20 auto-settled / 2 bank-verified / 2 exceptions", () => {
    const engine = createSeededEngine();
    expect(FICTIONAL_INVESTORS.length).toBe(25);
    const names = FICTIONAL_INVESTORS.map((i) => i.fullName);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));

    const vrdApps = [...engine.applications.values()].filter((a) => a.ipoId === "IPO-VARDHMAN");
    expect(vrdApps.length).toBe(24);
    const states = vrdApps.map((a) => engine.computePosition(a.id, PROTOTYPE_NOW_ISO).state);
    expect(states.filter((s) => s === "AUTO_SETTLED_TIMELINE").length).toBe(20);
    expect(states.filter((s) => s === "SETTLED").length).toBe(2);
    expect(states.filter((s) => s === "EXCEPTION").length).toBe(2); // 1 HDFC delay + 1 debit mismatch
  });
});


// ===========================================================================
// Phase 3 Remediation Regression Tests (#51–#66)
// Covers every ChatGPT & Gemini Pro P0 and P1 finding.
// ===========================================================================

describe("Phase 3 Remediation Regression Tests (51–66)", () => {
  it("#51 Gemini P0-1: Home portfolio summary does NOT double-count CONFIRMED_BLOCKED in Pending; exact conservation invariant holds on seeded dataset", () => {
    const engine = createSeededEngine();
    const summary = engine.computePortfolioSummary(PROTOTYPE_NOW_ISO);

    // Conservation invariant across all 5 seeded IPOs:
    // Active Blocked + Pending Confirmation + Bank-Verified (Deb + Rel) + Timeline Auto (Deb + Rel) === Gross Blocked
    const accounted =
      summary.totalConfirmedBlockedPaisa +
      summary.totalPendingEffectivePaisa +
      summary.totalBankVerifiedDebitedPaisa +
      summary.totalBankVerifiedReleasedPaisa +
      summary.totalTimelineAutoDebitedPaisa +
      summary.totalTimelineAutoReleasedPaisa;

    expect(accounted).toBe(summary.totalGrossBlockedAllTimePaisa);
    expect(summary.totalConfirmedBlockedPaisa).toBeGreaterThan(0);

    // Verify open IPO blocked funds are NOT added to totalPendingEffectivePaisa
    const openIpoBlocked = [...engine.applications.values()]
      .map((a) => engine.computePosition(a.id, PROTOTYPE_NOW_ISO))
      .filter((p) => p.state === "CONFIRMED_BLOCKED")
      .reduce((s, p) => s + p.confirmedBlockedPaisa, 0);
    expect(summary.totalConfirmedBlockedPaisa).toBe(openIpoBlocked);

    const pendingOnly = [...engine.applications.values()]
      .map((a) => engine.computePosition(a.id, PROTOTYPE_NOW_ISO))
      .filter((p) => p.state === "PENDING_CONFIRMATION" || p.state === "EXCEPTION")
      .reduce((s, p) => s + p.pendingEffectivePaisa, 0);
    expect(summary.totalPendingEffectivePaisa).toBe(pendingOnly);
  });

  it("#52 ChatGPT P0-2 / Gemini P0-2: Draft edits (lots, bank, demat) rebuild & freeze immutable snapshot at submitApplication(); repeat submission rejected", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor("INV-SNAP", {
      banks: [
        { id: "B-HDFC", bankName: "HDFC Bank", maskedAccount: "XXXX1111", asbaSupported: true, upiSupported: true },
        { id: "B-ICICI", bankName: "ICICI Bank", maskedAccount: "XXXX2222", asbaSupported: true, upiSupported: true },
      ],
      demats: [
        { id: "D-ZER", broker: "Zerodha", maskedDemat: "IN300-XXXX1111", isPrimary: true },
        { id: "D-UP", broker: "Upstox", maskedDemat: "IN300-XXXX2222", isPrimary: false },
      ],
      defaultBankId: "B-HDFC",
      defaultDematId: "D-ZER",
    });
    engine.addIpo(ipo);
    engine.addInvestor(inv);

    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: "D-ZER",
      bankId: "B-HDFC",
      category: "retail",
      lots: 2,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: false,
    });

    // Reject invalid bank/demat ownership on update
    expect(() =>
      engine.updateApplication({
        applicationId: app.id,
        expectedRevision: 1,
        deviceId: "phone",
        timestamp: "2026-12-20T10:05:00+05:30",
        changes: { bankId: "B-OTHER" },
      })
    ).toThrow(/does not belong/);

    // Valid draft edit: 2 -> 3 lots, HDFC -> ICICI, Zerodha -> Upstox
    const upd = engine.updateApplication({
      applicationId: app.id,
      expectedRevision: 1,
      deviceId: "phone",
      timestamp: "2026-12-20T10:06:00+05:30",
      changes: { lots: 3, bankId: "B-ICICI", dematId: "D-UP" },
    });
    expect(upd.applied).toBe(true);

    // Submit freezes the UPDATED fields into app.snapshot
    const submitted = engine.submitApplication(app.id, "2026-12-20T10:10:00+05:30");
    expect(submitted.snapshot.lots).toBe(3);
    expect(submitted.snapshot.appliedAmountPaisa).toBe(rs(45_000));
    expect(submitted.snapshot.bankId).toBe("B-ICICI");
    expect(submitted.snapshot.bankName).toBe("ICICI Bank");
    expect(submitted.snapshot.dematId).toBe("D-UP");
    expect(submitted.snapshot.ruleProfileId).toBe("MAINBOARD_ACTIVE");
    expect(submitted.snapshot.ruleProfileVersion).toBe(1);
    expect(Object.isFrozen(submitted.snapshot)).toBe(true);

    // Repeat submission rejected
    expect(() => engine.submitApplication(app.id, "2026-12-20T10:11:00+05:30")).toThrow(/already submitted/);
  });

  it("#53 Gemini P0-3: ALLOTMENT_DEBIT_CONFIRMED exceeding pendingBankConfirmationPaisa or on ₹0 blocked draft is rejected", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);

    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });

    // Reject debit on ₹0 blocked draft
    expect(() =>
      engine.appendCapitalEvent({
        idempotencyKey: "deb-53-zero",
        applicationId: app.id,
        type: "ALLOTMENT_DEBIT_CONFIRMED",
        amountPaisa: rs(15_000),
        bankTransactionDate: "2026-12-24",
        serverReceivedAt: "2026-12-24T09:00:00+05:30",
        evidenceReference: "SMS-53-ZERO",
      })
    ).toThrow(/₹0 confirmed blocked/);

    // Block ₹15,000, then reject typo debit of ₹1,50,000
    engine.appendCapitalEvent({
      idempotencyKey: "blk-53",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
      evidenceReference: "UPI-BLK-53",
    });
    expect(() =>
      engine.appendCapitalEvent({
        idempotencyKey: "deb-53-typo",
        applicationId: app.id,
        type: "ALLOTMENT_DEBIT_CONFIRMED",
        amountPaisa: rs(1_50_000),
        bankTransactionDate: "2026-12-24",
        serverReceivedAt: "2026-12-24T09:05:00+05:30",
        evidenceReference: "SMS-53-TYPO",
      })
    ).toThrow(/OVER_DEBIT_EXCEEDS_BLOCK/);
  });

  it("#54 Gemini P0-7 / ChatGPT P1-2: Over-debit + exact excess refund reconciles to MATCHED; partial excess refund stays DEBIT_MISMATCH; partial refund of exact debit -> PARTIALLY_REFUNDED", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    const inv2 = makeTestInvestor("INV-54B", { panHash: "PAN-54B" });
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    engine.addInvestor(inv2);

    // Case A: Expected ₹15,000 debit + ₹1,35,000 release on ₹1,50,000 block.
    // Bank over-debits ₹20,000 and releases ₹1,30,000 -> DEBIT_MISMATCH.
    const appA = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 10,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-54a",
      applicationId: appA.id,
      type: "BLOCK_CONFIRMED",
      amountPaisa: rs(1_50_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
      evidenceReference: "UPI-54A",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-023`,
      applicationId: appA.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "partial",
      allottedShares: 150,
      provenance: "registrar_verified",
    });
    const debA = engine.appendCapitalEvent({
      idempotencyKey: "deb-54a",
      applicationId: appA.id,
      type: "ALLOTMENT_DEBIT_CONFIRMED",
      amountPaisa: rs(20_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:00:00+05:30",
      evidenceReference: "DEB-54A",
    }).event;
    engine.appendCapitalEvent({
      idempotencyKey: "rel-54a",
      applicationId: appA.id,
      type: "RELEASE_CONFIRMED",
      amountPaisa: rs(1_30_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:05:00+05:30",
      evidenceReference: "REL-54A",
    });
    expect(engine.computePosition(appA.id, "2026-12-24T10:00:00+05:30").reconciliationStatus).toBe("DEBIT_MISMATCH");

    // Partial refund of ₹2,000 -> net debit ₹18,000 > ₹15,000 -> STILL DEBIT_MISMATCH
    engine.appendCapitalEvent({
      idempotencyKey: "ref-54a-1",
      applicationId: appA.id,
      type: "REFUND_CONFIRMED",
      amountPaisa: rs(2_000),
      bankTransactionDate: "2026-12-25",
      serverReceivedAt: "2026-12-25T10:00:00+05:30",
      evidenceReference: "REF-54A-1",
      refundsDebitEventId: debA.eventId,
    });
    expect(engine.computePosition(appA.id, "2026-12-25T11:00:00+05:30").reconciliationStatus).toBe("DEBIT_MISMATCH");

    // Remaining ₹3,000 refunded -> net debit ₹15,000 === expected ₹15,000 and released+refunded === ₹1,35,000 -> MATCHED!
    engine.appendCapitalEvent({
      idempotencyKey: "ref-54a-2",
      applicationId: appA.id,
      type: "REFUND_CONFIRMED",
      amountPaisa: rs(3_000),
      bankTransactionDate: "2026-12-26",
      serverReceivedAt: "2026-12-26T10:00:00+05:30",
      evidenceReference: "REF-54A-2",
      refundsDebitEventId: debA.eventId,
    });
    expect(engine.computePosition(appA.id, "2026-12-26T11:00:00+05:30").reconciliationStatus).toBe("MATCHED");
    // Let's also test Case B where bank debited ₹15,000 + released ₹0 on 1-lot full allotment, then partially refunded ₹5,000 -> PARTIALLY_REFUNDED (never MATCHED)
    const appB = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv2.id,
      dematId: inv2.defaultDematId,
      bankId: inv2.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-54b",
      applicationId: appB.id,
      type: "BLOCK_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
      evidenceReference: "UPI-54B",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-024`,
      applicationId: appB.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "allotted",
      allottedShares: 150,
      provenance: "registrar_verified",
    });
    const debB = engine.appendCapitalEvent({
      idempotencyKey: "deb-54b",
      applicationId: appB.id,
      type: "ALLOTMENT_DEBIT_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:00:00+05:30",
      evidenceReference: "DEB-54B",
    }).event;
    expect(engine.computePosition(appB.id, "2026-12-24T10:00:00+05:30").reconciliationStatus).toBe("MATCHED");

    // Partial refund of ₹5,000 on an exact ₹15,000 debit -> PARTIALLY_REFUNDED (never MATCHED!)
    engine.appendCapitalEvent({
      idempotencyKey: "ref-54b",
      applicationId: appB.id,
      type: "REFUND_CONFIRMED",
      amountPaisa: rs(5_000),
      bankTransactionDate: "2026-12-25",
      serverReceivedAt: "2026-12-25T10:00:00+05:30",
      evidenceReference: "REF-54B",
      refundsDebitEventId: debB.eventId,
    });
    expect(engine.computePosition(appB.id, "2026-12-25T11:00:00+05:30").reconciliationStatus).toBe("PARTIALLY_REFUNDED");
  });

  it("#55 ChatGPT P0-5, P1-3 / Gemini P0-7: Cross-app refund, reversed-debit refund, reversal-of-reversal, and reversing debit/block with active dependents all rejected", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv1 = makeTestInvestor("INV-55A", { panHash: "PAN-55A" });
    const inv2 = makeTestInvestor("INV-55B", { panHash: "PAN-55B" });
    engine.addIpo(ipo);
    engine.addInvestor(inv1);
    engine.addInvestor(inv2);

    const app1 = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv1.id,
      dematId: inv1.defaultDematId,
      bankId: inv1.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    const app2 = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv2.id,
      dematId: inv2.defaultDematId,
      bankId: inv2.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });

    const blk1 = engine.appendCapitalEvent({
      idempotencyKey: "blk-55-1",
      applicationId: app1.id,
      type: "BLOCK_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
      evidenceReference: "UPI-55-1",
    }).event;
    const deb1 = engine.appendCapitalEvent({
      idempotencyKey: "deb-55-1",
      applicationId: app1.id,
      type: "ALLOTMENT_DEBIT_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T09:00:00+05:30",
      evidenceReference: "DEB-55-1",
    }).event;

    // Cross-application refund rejected
    expect(() =>
      engine.appendCapitalEvent({
        idempotencyKey: "ref-55-cross",
        applicationId: app2.id,
        type: "REFUND_CONFIRMED",
        amountPaisa: rs(5_000),
        bankTransactionDate: "2026-12-25",
        serverReceivedAt: "2026-12-25T09:00:00+05:30",
        evidenceReference: "REF-CROSS",
        refundsDebitEventId: deb1.eventId,
      })
    ).toThrow(/same application/);

    // Reversing block while active debit exists is rejected
    expect(() =>
      engine.appendCapitalEvent({
        idempotencyKey: "rev-blk-55",
        applicationId: app1.id,
        type: "EVENT_REVERSED",
        amountPaisa: 0,
        bankTransactionDate: "2026-12-25",
        serverReceivedAt: "2026-12-25T09:05:00+05:30",
        reversesEventId: blk1.eventId,
      })
    ).toThrow(/active debits\/releases/);

    // Valid refund on app1
    const ref1 = engine.appendCapitalEvent({
      idempotencyKey: "ref-55-ok",
      applicationId: app1.id,
      type: "REFUND_CONFIRMED",
      amountPaisa: rs(5_000),
      bankTransactionDate: "2026-12-25",
      serverReceivedAt: "2026-12-25T09:10:00+05:30",
      evidenceReference: "REF-55-OK",
      refundsDebitEventId: deb1.eventId,
    }).event;

    // Reversing debit while active refund points to it is rejected
    expect(() =>
      engine.appendCapitalEvent({
        idempotencyKey: "rev-deb-55",
        applicationId: app1.id,
        type: "EVENT_REVERSED",
        amountPaisa: 0,
        bankTransactionDate: "2026-12-25",
        serverReceivedAt: "2026-12-25T09:15:00+05:30",
        reversesEventId: deb1.eventId,
      })
    ).toThrow(/active REFUND_CONFIRMED/);

    // Reverse the refund first -> succeeds
    const revRef = engine.appendCapitalEvent({
      idempotencyKey: "rev-ref-55",
      applicationId: app1.id,
      type: "EVENT_REVERSED",
      amountPaisa: 0,
      bankTransactionDate: "2026-12-25",
      serverReceivedAt: "2026-12-25T09:20:00+05:30",
      reversesEventId: ref1.eventId,
    }).event;

    // Reversing an EVENT_REVERSED is rejected!
    expect(() =>
      engine.appendCapitalEvent({
        idempotencyKey: "rev-rev-55",
        applicationId: app1.id,
        type: "EVENT_REVERSED",
        amountPaisa: 0,
        bankTransactionDate: "2026-12-25",
        serverReceivedAt: "2026-12-25T09:25:00+05:30",
        reversesEventId: revRef.eventId,
      })
    ).toThrow(/Cannot reverse an EVENT_REVERSED/);

    // Now reversing the debit succeeds, and refunding the reversed debit is rejected
    engine.appendCapitalEvent({
      idempotencyKey: "rev-deb-55-now-ok",
      applicationId: app1.id,
      type: "EVENT_REVERSED",
      amountPaisa: 0,
      bankTransactionDate: "2026-12-25",
      serverReceivedAt: "2026-12-25T09:30:00+05:30",
      reversesEventId: deb1.eventId,
    });
    expect(() =>
      engine.appendCapitalEvent({
        idempotencyKey: "ref-reversed-deb",
        applicationId: app1.id,
        type: "REFUND_CONFIRMED",
        amountPaisa: rs(5_000),
        bankTransactionDate: "2026-12-25",
        serverReceivedAt: "2026-12-25T09:35:00+05:30",
        evidenceReference: "REF-ON-REV",
        refundsDebitEventId: deb1.eventId,
      })
    ).toThrow(/reversed debit/);
  });

  it("#56 ChatGPT P0-1 / Gemini P0-5: createApplication() enforces category, lot, board, and reserved quota caps", () => {
    const engine = new CapitalLedgerEngine();
    const mbIpo = makeTestIpo({
      id: "IPO-MB-56",
      upperBandPaisa: rs(100),
      lotSize: 150, // ₹15,000/lot -> Retail max 13 lots (₹1,95,000), sNII 14..66 lots, bNII >= 67 lots
    });
    const smeIpo = makeTestIpo({
      id: "IPO-SME-56",
      board: "sme",
      upperBandPaisa: rs(110),
      lotSize: 1000, // ₹1,10,000/lot -> SME Individual = 2 lots (₹2,20,000), sNII 3..9 lots, bNII >= 10 lots
    });
    const inv = makeTestInvestor();
    engine.addIpo(mbIpo);
    engine.addIpo(smeIpo);
    engine.addInvestor(inv);

    const base = { investorId: inv.id, dematId: inv.defaultDematId, bankId: inv.defaultBankId, timestamp: "2026-12-20T10:00:00+05:30" };

    // Retail > ₹2L (14 lots = ₹2,10,000) rejected
    expect(() => engine.createApplication({ ...base, ipoId: mbIpo.id, category: "retail", lots: 14 })).toThrow(/Retail/);
    // sNII <= ₹2L (13 lots) and > ₹10L (67 lots) rejected
    expect(() => engine.createApplication({ ...base, ipoId: mbIpo.id, category: "snii", lots: 13 })).toThrow(/sNII/);
    expect(() => engine.createApplication({ ...base, ipoId: mbIpo.id, category: "snii", lots: 67 })).toThrow(/sNII/);
    // bNII <= ₹10L (66 lots) rejected
    expect(() => engine.createApplication({ ...base, ipoId: mbIpo.id, category: "bnii", lots: 66 })).toThrow(/bNII/);
    // Employee > ₹5L cap (net ₹90 * 150 = ₹13,500/lot -> max 37 lots = ₹4,99,500; 38 lots = ₹5,13,000) rejected
    expect(() => engine.createApplication({ ...base, ipoId: mbIpo.id, category: "employee", lots: 38 })).toThrow(/cap/);
    // Shareholder > ₹2L cap (14 lots = ₹2,10,000) rejected
    expect(() => engine.createApplication({ ...base, ipoId: mbIpo.id, category: "shareholder", lots: 14 })).toThrow(/cap/);
    // sme_individual on Mainboard rejected
    expect(() => engine.createApplication({ ...base, ipoId: mbIpo.id, category: "sme_individual", lots: 2 })).toThrow(/only valid on SME/);
    // retail on SME rejected
    expect(() => engine.createApplication({ ...base, ipoId: smeIpo.id, category: "retail", lots: 2 })).toThrow(/not valid on SME/);
    // SME 1-lot rejected; SME 3-lot in sme_individual rejected
    expect(() => engine.createApplication({ ...base, ipoId: smeIpo.id, category: "sme_individual", lots: 1 })).toThrow(/SME minimum/);
    expect(() => engine.createApplication({ ...base, ipoId: smeIpo.id, category: "sme_individual", lots: 3 })).toThrow(/classifies as SNII/);
  });

  it("#57 Gemini P1-2: Re-applying after MANDATE_FAILED or PLAN_CANCELLED is allowed; per-quota combinableWithMain: false is enforced", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo({
      quotas: {
        shareholder: { enabled: true, maxAmountPaisa: LAKH_2, discountPerSharePaisa: 0, combinableWithMain: false },
        employee: { enabled: true, maxAmountPaisa: rs(5_00_000), discountPerSharePaisa: rs(10), combinableWithMain: true },
        policyholder: { enabled: false, maxAmountPaisa: 0, discountPerSharePaisa: 0, combinableWithMain: false },
      },
    });
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);

    const app1 = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });

    // Shareholder has combinableWithMain: false -> blocked alongside active Retail!
    expect(() =>
      engine.createApplication({
        ipoId: ipo.id,
        investorId: inv.id,
        dematId: inv.defaultDematId,
        bankId: inv.defaultBankId,
        category: "shareholder",
        lots: 1,
        timestamp: "2026-12-20T10:05:00+05:30",
      })
    ).toThrow(/RESERVED-NOT-COMBINABLE/);

    // Mark app1 MANDATE_FAILED -> re-applying in Retail now succeeds!
    engine.appendCapitalEvent({
      idempotencyKey: "mf-57",
      applicationId: app1.id,
      type: "MANDATE_FAILED",
      amountPaisa: 0,
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T11:00:00+05:30",
    });
    const app2 = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T11:30:00+05:30",
      submitted: false,
    });
    expect(app2.id).not.toBe(app1.id);

    // Cancel plan on app2 -> re-applying in Retail succeeds again!
    engine.appendCapitalEvent({
      idempotencyKey: "plan-57",
      applicationId: app2.id,
      type: "PLAN_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T11:31:00+05:30",
    });
    engine.appendCapitalEvent({
      idempotencyKey: "plancan-57",
      applicationId: app2.id,
      type: "PLAN_CANCELLED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T11:32:00+05:30",
    });
    const app3 = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 2,
      timestamp: "2026-12-20T11:35:00+05:30",
      submitted: true,
    });
    expect(app3.lots).toBe(2);
  });

  it("#58 ChatGPT P0-4 / Gemini P1-1: Worker parsed > appliedShares returns error_unavailable; recordAllotmentCheck() enforces share bounds & status/provenance consistency", () => {
    const res = interpretWorkerResponse({ rawAllottedShares: "300", appliedShares: 150 });
    expect(res.status).toBe("error_unavailable");
    expect(res.errorClass).toBe("shares_exceed_applied");
    expect(res.allottedShares).toBe(0);

    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1, // 150 shares
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });

    // allottedShares > sharesApplied rejected
    expect(() =>
      engine.recordAllotmentCheck({
        idempotencyKey: `test-allot-key-025`,
        applicationId: app.id,
        checkedAt: "2026-12-23T21:00:00+05:30",
        bankDate: "2026-12-23",
        status: "allotted",
        allottedShares: 151,
        provenance: "registrar_verified",
      })
    ).toThrow(/cannot exceed applied shares/);

    // not_allotted with >0 shares rejected
    expect(() =>
      engine.recordAllotmentCheck({
        idempotencyKey: `test-allot-key-026`,
        applicationId: app.id,
        checkedAt: "2026-12-23T21:01:00+05:30",
        bankDate: "2026-12-23",
        status: "not_allotted",
        allottedShares: 150,
        provenance: "registrar_verified",
      })
    ).toThrow(/must have exactly 0/);

    // worker_error provenance cannot produce not_allotted
    expect(() =>
      engine.recordAllotmentCheck({
        idempotencyKey: `test-allot-key-027`,
        applicationId: app.id,
        checkedAt: "2026-12-23T21:02:00+05:30",
        bankDate: "2026-12-23",
        status: "not_allotted",
        allottedShares: 0,
        provenance: "worker_error",
      })
    ).toThrow(/worker_error/);
  });

  it("#59 Gemini P0-6: Worker retry after manual_confirmed is appended to history without overwriting effective manual status", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });

    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-028`,
      applicationId: app.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "allotted",
      allottedShares: 150,
      provenance: "manual_confirmed",
    });

    // Later flaky worker check returns error_unavailable and not_allotted -> history grows, manual status stays protected!
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-029`,
      applicationId: app.id,
      checkedAt: "2026-12-23T22:00:00+05:30",
      bankDate: "2026-12-23",
      status: "error_unavailable",
      allottedShares: 0,
      provenance: "worker_error",
      errorClass: "http_503",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-030`,
      applicationId: app.id,
      checkedAt: "2026-12-23T22:30:00+05:30",
      bankDate: "2026-12-23",
      status: "not_allotted",
      allottedShares: 0,
      provenance: "registrar_verified",
    });

    expect(engine.getAllotmentHistory(app.id).length).toBe(3);
    expect(app.allotmentStatus).toBe("allotted");
    expect(app.allottedShares).toBe(150);
    expect(app.hasUnresolvedLatestCheck).toBe(true);
  });

  it("#60 ChatGPT P0-3 / Gemini P0-6: Moving from allotted back to verification_required NEVER auto-releases funds even though earlier ALLOTMENT_RESULT exists", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo({ asbaUnlockDatetime: "2026-12-24T12:00:00+05:30" });
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-60",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
      evidenceReference: "UPI-60",
    });

    // Initial registrar check allotted (creates ALLOTMENT_RESULT event)
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-031`,
      applicationId: app.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "allotted",
      allottedShares: 150,
      provenance: "registrar_verified",
    });
    // Later check moves to verification_required
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-032`,
      applicationId: app.id,
      checkedAt: "2026-12-23T23:00:00+05:30",
      bankDate: "2026-12-23",
      status: "verification_required",
      allottedShares: 0,
      provenance: "worker_error",
      errorClass: "captcha_required",
    });

    const pos = engine.computePosition(app.id, "2026-12-25T15:00:00+05:30");
    expect(pos.timelineAutoDebitedPaisa).toBe(0);
    expect(pos.timelineAutoReleasedPaisa).toBe(0);
    expect(pos.state).toBe("CONFIRMED_BLOCKED");
    expect(pos.reconciliationStatus).toBe("BLOCKED_ACTIVE");
  });

  it("#61 Gemini P0-3 / ChatGPT P1-2: Manual full release followed by correction to allotted flags RELEASE_MISMATCH and never double-spends via timelineAutoDebitedPaisa", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo({ asbaUnlockDatetime: "2026-12-24T12:00:00+05:30" });
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-61",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
      evidenceReference: "UPI-61",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-033`,
      applicationId: app.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "not_allotted",
      allottedShares: 0,
      provenance: "registrar_verified",
    });
    engine.appendCapitalEvent({
      idempotencyKey: "rel-61",
      applicationId: app.id,
      type: "RELEASE_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T10:00:00+05:30",
      evidenceReference: "REL-61",
    });
    // Later corrected to allotted
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-034`,
      applicationId: app.id,
      checkedAt: "2026-12-24T13:00:00+05:30",
      bankDate: "2026-12-24",
      status: "allotted",
      allottedShares: 150,
      provenance: "manual_confirmed",
    });

    const pos = engine.computePosition(app.id, "2026-12-24T14:00:00+05:30");
    expect(pos.reconciliationStatus).toBe("RELEASE_MISMATCH");
    expect(pos.state).toBe("EXCEPTION");
    expect(pos.timelineAutoDebitedPaisa).toBe(0);
    expect(pos.effectiveDebitedPaisa + pos.effectiveReleasedPaisa).toBe(rs(15_000));
  });

  it("#62 Gemini P1-4, P1-5: Partial release keeps BANK_EXCEPTION_FLAGGED until full expected release is confirmed; early bank debit reports AWAITING_ALLOTMENT_RESULT", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo({ asbaUnlockDatetime: "2026-12-24T12:00:00+05:30" });
    const inv1 = makeTestInvestor("INV-62A", { panHash: "PAN-62A" });
    const inv2 = makeTestInvestor("INV-62B", { panHash: "PAN-62B" });
    engine.addIpo(ipo);
    engine.addInvestor(inv1);
    engine.addInvestor(inv2);

    // Part A: Partial release while releaseException is active
    const appA = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv1.id,
      dematId: inv1.defaultDematId,
      bankId: inv1.defaultBankId,
      category: "retail",
      lots: 10,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-62a",
      applicationId: appA.id,
      type: "BLOCK_CONFIRMED",
      amountPaisa: rs(1_50_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
      evidenceReference: "UPI-62A",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-035`,
      applicationId: appA.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "not_allotted",
      allottedShares: 0,
      provenance: "registrar_verified",
    });
    engine.appendCapitalEvent({
      idempotencyKey: "exc-62a",
      applicationId: appA.id,
      type: "BANK_EXCEPTION_FLAGGED",
      amountPaisa: 0,
      bankTransactionDate: "2026-12-24",
      serverReceivedAt: "2026-12-24T13:00:00+05:30",
      exceptionLeg: "release",
      exceptionReason: "Stuck hold",
    });
    // Partial release of ₹50,000 out of ₹1,50,000 -> STILL BANK_EXCEPTION_FLAGGED!
    engine.appendCapitalEvent({
      idempotencyKey: "rel-62a-1",
      applicationId: appA.id,
      type: "RELEASE_CONFIRMED",
      amountPaisa: rs(50_000),
      bankTransactionDate: "2026-12-25",
      serverReceivedAt: "2026-12-25T10:00:00+05:30",
      evidenceReference: "REL-62A-1",
    });
    expect(engine.computePosition(appA.id, "2026-12-25T11:00:00+05:30").reconciliationStatus).toBe("BANK_EXCEPTION_FLAGGED");

    // Final ₹1,00,000 released -> clears exception and becomes MATCHED
    engine.appendCapitalEvent({
      idempotencyKey: "rel-62a-2",
      applicationId: appA.id,
      type: "RELEASE_CONFIRMED",
      amountPaisa: rs(1_00_000),
      bankTransactionDate: "2026-12-26",
      serverReceivedAt: "2026-12-26T10:00:00+05:30",
      evidenceReference: "REL-62A-2",
    });
    expect(engine.computePosition(appA.id, "2026-12-26T11:00:00+05:30").reconciliationStatus).toBe("MATCHED");

    // Part B: Early bank debit before registrar check -> AWAITING_ALLOTMENT_RESULT
    const appB = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv2.id,
      dematId: inv2.defaultDematId,
      bankId: inv2.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-62b",
      applicationId: appB.id,
      type: "BLOCK_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
      evidenceReference: "UPI-62B",
    });
    engine.appendCapitalEvent({
      idempotencyKey: "deb-62b",
      applicationId: appB.id,
      type: "ALLOTMENT_DEBIT_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-23",
      serverReceivedAt: "2026-12-23T19:00:00+05:30",
      evidenceReference: "SMS-62B",
    });
    expect(engine.computePosition(appB.id, "2026-12-23T19:05:00+05:30").reconciliationStatus).toBe("AWAITING_ALLOTMENT_RESULT");
  });

  it("#63 ChatGPT P0-5, P0-6: Bank evidence required on all bank-confirmed events; partial blocks capped at appliedAmountPaisa; duplicate bank ref rejected", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 2, // ₹30,000
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });

    // Missing evidence on BLOCK_CONFIRMED rejected
    expect(() =>
      engine.appendCapitalEvent({
        idempotencyKey: "blk-63-no-ref",
        applicationId: app.id,
        type: "BLOCK_CONFIRMED",
        amountPaisa: rs(15_000),
        bankTransactionDate: "2026-12-20",
        serverReceivedAt: "2026-12-20T10:05:00+05:30",
      })
    ).toThrow(/evidence_reference/);

    // Partial block 1: ₹15,000
    engine.appendCapitalEvent({
      idempotencyKey: "blk-63-1",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
      evidenceReference: "UPI-63-SAME",
    });

    // Same bank transaction ref under a different idempotency key rejected!
    expect(() =>
      engine.appendCapitalEvent({
        idempotencyKey: "blk-63-dup-ref",
        applicationId: app.id,
        type: "BLOCK_CONFIRMED",
        amountPaisa: rs(15_000),
        bankTransactionDate: "2026-12-20",
        serverReceivedAt: "2026-12-20T10:06:00+05:30",
        evidenceReference: "upi-63-same",
      })
    ).toThrow(/Duplicate bank transaction reference/);

    // Over-block exceeding ₹30,000 applied amount rejected!
    expect(() =>
      engine.appendCapitalEvent({
        idempotencyKey: "blk-63-over",
        applicationId: app.id,
        type: "BLOCK_CONFIRMED",
        amountPaisa: rs(20_000),
        bankTransactionDate: "2026-12-20",
        serverReceivedAt: "2026-12-20T10:07:00+05:30",
        evidenceReference: "UPI-63-OVER",
      })
    ).toThrow(/OVER_BLOCK_REJECTED/);

    // Legitimate second partial block completing ₹30,000 succeeds
    engine.appendCapitalEvent({
      idempotencyKey: "blk-63-2",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:08:00+05:30",
      evidenceReference: "UPI-63-PART2",
    });
    expect(engine.computePosition(app.id, "2026-12-20T10:10:00+05:30").confirmedBlockedPaisa).toBe(rs(30_000));
  });

  it("#64 ChatGPT P1-1 / Gemini P1-6: Append-only TIMELINE_SETTLEMENT_ESTIMATED events + compensating EVENT_REVERSED on Delay +24h; timezone offset validated", () => {
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo({ asbaUnlockDatetime: "2026-12-24T12:00:00+05:30" });
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);

    // Reject naive timestamp without timezone offset
    expect(() =>
      engine.updateIpoTimeline({
        ipoId: ipo.id,
        newAsbaUnlockDatetime: "2026-12-25T12:00:00",
        reason: "Naive timestamp",
        source: "test",
        changedAt: "2026-12-24T10:00:00+05:30",
      })
    ).toThrow(/explicit timezone offset/);

    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 1,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "blk-64",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
      evidenceReference: "UPI-64",
    });
    engine.recordAllotmentCheck({
      idempotencyKey: `test-allot-key-036`,
      applicationId: app.id,
      checkedAt: "2026-12-23T21:00:00+05:30",
      bankDate: "2026-12-23",
      status: "not_allotted",
      allottedShares: 0,
      provenance: "registrar_verified",
    });

    // After unlock -> record append-only TIMELINE_SETTLEMENT_ESTIMATED idempotently
    const est1 = engine.recordTimelineSettlementEstimate(app.id, "2026-12-24T12:05:00+05:30");
    expect(est1?.applied).toBe(true);
    expect(est1?.event.type).toBe("TIMELINE_SETTLEMENT_ESTIMATED");
    const estDup = engine.recordTimelineSettlementEstimate(app.id, "2026-12-24T12:10:00+05:30");
    expect(estDup?.noop).toBe(true);

    // Delay +24h -> automatically appends compensating EVENT_REVERSED for prior estimate!
    engine.delayUnlockBy24h(ipo.id, "2026-12-24T12:15:00+05:30");
    const revEvents = engine.capitalEvents.filter(
      (e) => e.applicationId === app.id && e.type === "EVENT_REVERSED" && e.reversesEventId === est1?.event.eventId
    );
    expect(revEvents.length).toBe(1);
    expect(engine.computePosition(app.id, "2026-12-24T12:20:00+05:30").reconciliationStatus).toBe("AWAITING_BANK_RELEASE");
  });

  it("#65 ChatGPT P1-3, P1-10 / Gemini P1-3: Idempotency conflict rejected; safe-int & discount guards; historical Mainboard rejected; comma INR parser", () => {
    // Safe integer overflow & negative/excessive discount rejected
    expect(() => calculateLotAmountPaisa(1, 100, rs(100), -100)).toThrow(/safe non-negative integer/);
    expect(() => calculateLotAmountPaisa(1, 100, rs(100), rs(100))).toThrow(/Net price after discount must be positive/);
    expect(() => calculateLotAmountPaisa(1_000_000_000, 1_000_000, rs(100), 0)).toThrow(/MAX_SAFE_INTEGER/);
    expect(() =>
      computeExpectedSettlement({
        confirmedBlockedPaisa: rs(15_000),
        allottedShares: 150,
        effectiveIssuePricePaisa: rs(100),
        discountPerSharePaisa: rs(120),
      })
    ).toThrow(/cannot equal or exceed/);

    // Historical Mainboard date before 2022-04-20 rejected
    expect(() => resolveRuleProfile("mainboard", "2021-11-15")).toThrow(/Unsupported historical Mainboard/);

    // Comma-formatted currency input parser
    expect(parseRupeeInputToPaisa("1,48,800")).toBe(14_880_000);
    expect(parseRupeeInputToPaisa("₹15,000.50")).toBe(1_500_050);
    expect(parseRupeeInputToPaisa("-500")).toBeNull();
    expect(parseRupeeInputToPaisa("abc")).toBeNull();

    // Idempotency payload conflict rejected
    const engine = new CapitalLedgerEngine();
    const ipo = makeTestIpo();
    const inv = makeTestInvestor();
    engine.addIpo(ipo);
    engine.addInvestor(inv);
    const app = engine.createApplication({
      ipoId: ipo.id,
      investorId: inv.id,
      dematId: inv.defaultDematId,
      bankId: inv.defaultBankId,
      category: "retail",
      lots: 2,
      timestamp: "2026-12-20T10:00:00+05:30",
      submitted: true,
    });
    engine.appendCapitalEvent({
      idempotencyKey: "idem-65",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED",
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
      evidenceReference: "UPI-65",
    });
    expect(() =>
      engine.appendCapitalEvent({
        idempotencyKey: "idem-65",
        applicationId: app.id,
        type: "BLOCK_CONFIRMED",
        amountPaisa: rs(30_000), // Conflicting payload!
        bankTransactionDate: "2026-12-20",
        serverReceivedAt: "2026-12-20T10:06:00+05:30",
        evidenceReference: "UPI-65B",
      })
    ).toThrow(/Idempotency key conflict/);
  });

  it("#66 Core per-application capital conservation invariant across all seeded positions", () => {
    const engine = createSeededEngine();
    for (const app of engine.applications.values()) {
      const p = engine.computePosition(app.id, PROTOTYPE_NOW_ISO);
      expect(p.bankConfirmedDebitedPaisa + p.bankConfirmedReleasedPaisa + p.pendingBankConfirmationPaisa).toBe(
        p.confirmedBlockedPaisa
      );
      expect(p.effectiveDebitedPaisa + p.effectiveReleasedPaisa + p.pendingEffectivePaisa).toBe(
        p.confirmedBlockedPaisa
      );
    }
  });
});

// ===========================================================================
// Phase 3 Re-Audit Remediation Pass 2 Regression Tests (#67+)
// ===========================================================================

function setupSubmitted(opts: { submitted?: boolean; ipo?: Partial<IpoRecord>; lots?: number } = {}) {
  const engine = new CapitalLedgerEngine();
  const ipo = makeTestIpo(opts.ipo ?? {});
  const inv = makeTestInvestor();
  engine.addIpo(ipo);
  engine.addInvestor(inv);
  const app = engine.createApplication({
    ipoId: ipo.id,
    investorId: inv.id,
    dematId: inv.defaultDematId,
    bankId: inv.defaultBankId,
    category: "retail",
    lots: opts.lots ?? 1,
    timestamp: "2026-12-20T10:00:00+05:30",
    submitted: opts.submitted ?? true,
  });
  return { engine, ipo, inv, app };
}

describe("Phase 3 Re-Audit Remediation Pass 2 (67+)", () => {
  it("#67 Gemini P1-1: syncTimelineEstimates() re-sync after manual debit confirmation / release delay / final price change never throws; reverses prior estimate and records updated estimate",
    () => {
      // Case A: manual debit leg confirmation
      {
        const { engine, app } = setupSubmitted();
        engine.appendCapitalEvent({
          idempotencyKey: "blk-67a",
          applicationId: app.id,
          type: "BLOCK_CONFIRMED",
          amountPaisa: rs(15_000),
          bankTransactionDate: "2026-12-20",
          serverReceivedAt: "2026-12-20T10:05:00+05:30",
          evidenceReference: "UPI-67A",
        });
        engine.recordAllotmentCheck({
          idempotencyKey: `test-allot-key-037`,
          applicationId: app.id,
          checkedAt: "2026-12-23T21:00:00+05:30",
          bankDate: "2026-12-23",
          status: "allotted",
          allottedShares: 150,
          provenance: "registrar_verified",
        });
        const now = "2026-12-24T12:05:00+05:30";
        expect(engine.syncTimelineEstimates(now)).toBe(1);
        const first = engine.capitalEvents.find((e) => e.type === "TIMELINE_SETTLEMENT_ESTIMATED")!;
        expect(first.expectedDebitPaisa).toBe(rs(15_000));

        engine.appendCapitalEvent({
          idempotencyKey: "deb-67a",
          applicationId: app.id,
          type: "ALLOTMENT_DEBIT_CONFIRMED",
          amountPaisa: rs(15_000),
          bankTransactionDate: "2026-12-24",
          serverReceivedAt: "2026-12-24T12:10:00+05:30",
          evidenceReference: "SMS-67A",
        });
        expect(() => engine.syncTimelineEstimates("2026-12-24T12:15:00+05:30")).not.toThrow();
        const reversed = engine.capitalEvents.filter(
          (e) => e.type === "EVENT_REVERSED" && e.reversesEventId === first.eventId
        );
        expect(reversed.length).toBe(1);
        // Projection dropped to zero (bank-confirmed) -> no new active estimate
        const reversedIds = new Set(
          engine.capitalEvents.filter((e) => e.type === "EVENT_REVERSED").map((e) => e.reversesEventId)
        );
        const active = engine.capitalEvents.filter(
          (e) => e.type === "TIMELINE_SETTLEMENT_ESTIMATED" && !reversedIds.has(e.eventId)
        );
        expect(active.length).toBe(0);
        // Idempotent re-run stays clean
        expect(() => engine.syncTimelineEstimates("2026-12-24T12:20:00+05:30")).not.toThrow();
      }

      // Case B: release delay flag on partial allotment changes the auto total
      {
        const { engine, app } = setupSubmitted({ lots: 2 });
        engine.appendCapitalEvent({
          idempotencyKey: "blk-67b",
          applicationId: app.id,
          type: "BLOCK_CONFIRMED",
          amountPaisa: rs(30_000),
          bankTransactionDate: "2026-12-20",
          serverReceivedAt: "2026-12-20T10:05:00+05:30",
          evidenceReference: "UPI-67B",
        });
        engine.recordAllotmentCheck({
          idempotencyKey: `test-allot-key-038`,
          applicationId: app.id,
          checkedAt: "2026-12-23T21:00:00+05:30",
          bankDate: "2026-12-23",
          status: "partial",
          allottedShares: 150,
          provenance: "registrar_verified",
        });
        const now = "2026-12-24T12:05:00+05:30";
        engine.syncTimelineEstimates(now);
        const before = engine.computePosition(app.id, now);
        expect(before.timelineAutoDebitedPaisa).toBe(rs(15_000));
        expect(before.timelineAutoReleasedPaisa).toBe(rs(15_000));
        engine.appendCapitalEvent({
          idempotencyKey: "flag-67b",
          applicationId: app.id,
          type: "BANK_EXCEPTION_FLAGGED",
          amountPaisa: 0,
          bankTransactionDate: "2026-12-24",
          serverReceivedAt: "2026-12-24T12:10:00+05:30",
          exceptionLeg: "release",
          exceptionReason: "Release still blocked",
        });
        expect(() => engine.syncTimelineEstimates("2026-12-24T12:15:00+05:30")).not.toThrow();
        const reversedIds = new Set(
          engine.capitalEvents.filter((e) => e.type === "EVENT_REVERSED").map((e) => e.reversesEventId)
        );
        const active = engine.capitalEvents.filter(
          (e) => e.type === "TIMELINE_SETTLEMENT_ESTIMATED" && !reversedIds.has(e.eventId)
        );
        expect(active.length).toBe(1);
        expect(active[0].expectedDebitPaisa).toBe(rs(15_000));
        expect(active[0].expectedReleasePaisa).toBe(0);
        // Clearing the flag restores the full estimate without crashing
        engine.appendCapitalEvent({
          idempotencyKey: "clear-67b",
          applicationId: app.id,
          type: "BANK_EXCEPTION_CLEARED",
          amountPaisa: 0,
          bankTransactionDate: "2026-12-24",
          serverReceivedAt: "2026-12-24T12:20:00+05:30",
          exceptionLeg: "release",
        });
        expect(() => engine.syncTimelineEstimates("2026-12-24T12:25:00+05:30")).not.toThrow();
        const reversedIds2 = new Set(
          engine.capitalEvents.filter((e) => e.type === "EVENT_REVERSED").map((e) => e.reversesEventId)
        );
        const active2 = engine.capitalEvents.filter(
          (e) => e.type === "TIMELINE_SETTLEMENT_ESTIMATED" && !reversedIds2.has(e.eventId)
        );
        expect(active2.length).toBe(1);
        expect(active2[0].expectedReleasePaisa).toBe(rs(15_000));
      }

      // Case C: final issue price change alters expected debit/release
      {
        const { engine, ipo, app } = setupSubmitted();
        engine.appendCapitalEvent({
          idempotencyKey: "blk-67c",
          applicationId: app.id,
          type: "BLOCK_CONFIRMED",
          amountPaisa: rs(15_000),
          bankTransactionDate: "2026-12-20",
          serverReceivedAt: "2026-12-20T10:05:00+05:30",
          evidenceReference: "UPI-67C",
        });
        engine.recordAllotmentCheck({
          idempotencyKey: `test-allot-key-039`,
          applicationId: app.id,
          checkedAt: "2026-12-23T21:00:00+05:30",
          bankDate: "2026-12-23",
          status: "allotted",
          allottedShares: 150,
          provenance: "registrar_verified",
        });
        engine.syncTimelineEstimates("2026-12-24T12:05:00+05:30");
        engine.setFinalIssuePrice(ipo.id, rs(95), "Final price Rs 95");
        expect(() => engine.syncTimelineEstimates("2026-12-24T12:10:00+05:30")).not.toThrow();
        const reversedIds = new Set(
          engine.capitalEvents.filter((e) => e.type === "EVENT_REVERSED").map((e) => e.reversesEventId)
        );
        const active = engine.capitalEvents.filter(
          (e) => e.type === "TIMELINE_SETTLEMENT_ESTIMATED" && !reversedIds.has(e.eventId)
        );
        expect(active.length).toBe(1);
        expect(active[0].expectedDebitPaisa).toBe(rs(14_250));
        expect(active[0].expectedReleasePaisa).toBe(rs(750));
        // Unchanged re-sync is a no-op
        const count = engine.capitalEvents.length;
        engine.syncTimelineEstimates("2026-12-24T12:15:00+05:30");
        expect(engine.capitalEvents.length).toBe(count);
      }
    }
  );

  it("#68 ChatGPT P0-1: allotted/partial/not_allotted share consistency enforced for registrar and manual provenance",
    () => {
      for (const provenance of ["registrar_verified", "manual_confirmed"] as const) {
        const { engine, app } = setupSubmitted(); // 1 lot x 150 = 150 shares applied
        const base = {
          applicationId: app.id,
          checkedAt: "2026-12-23T21:00:00+05:30",
          bankDate: "2026-12-23",
          provenance,
        };
        expect(() => engine.recordAllotmentCheck({ ...base, idempotencyKey: `test-allot-68-${provenance}-1`, status: "allotted", allottedShares: 1 })).toThrow(
          /allotted status requires allottedShares === applied shares/
        );
        expect(() => engine.recordAllotmentCheck({ ...base, idempotencyKey: `test-allot-68-${provenance}-2`, status: "allotted", allottedShares: 149 })).toThrow();
        expect(() => engine.recordAllotmentCheck({ ...base, idempotencyKey: `test-allot-68-${provenance}-3`, status: "allotted", allottedShares: 0 })).toThrow();
        expect(() => engine.recordAllotmentCheck({ ...base, idempotencyKey: `test-allot-68-${provenance}-4`, status: "partial", allottedShares: 150 })).toThrow(/partial/);
        expect(() => engine.recordAllotmentCheck({ ...base, idempotencyKey: `test-allot-68-${provenance}-5`, status: "partial", allottedShares: 0 })).toThrow(/partial/);
        expect(() => engine.recordAllotmentCheck({ ...base, idempotencyKey: `test-allot-68-${provenance}-6`, status: "not_allotted", allottedShares: 5 })).toThrow(
          /not_allotted/
        );
        expect(engine.getAllotmentHistory(app.id).length).toBe(0);
        // Valid boundaries accepted
        expect(engine.recordAllotmentCheck({ ...base, idempotencyKey: `test-allot-68-${provenance}-7`, status: "partial", allottedShares: 75 }).status).toBe("partial");
        expect(engine.recordAllotmentCheck({ ...base, idempotencyKey: `test-allot-68-${provenance}-8`, status: "allotted", allottedShares: 150 }).status).toBe("allotted");
        expect(engine.recordAllotmentCheck({ ...base, idempotencyKey: `test-allot-68-${provenance}-9`, status: "not_allotted", allottedShares: 0 }).status).toBe(
          "not_allotted"
        );
      }
    }
  );

  it("#69 ChatGPT P0-2: timeline auto-settlement only on verified timelines (estimated / revised blocked; Delay +24h; re-verify restores)",
    () => {
      const after = "2026-12-26T15:00:00+05:30";
      const build = (status: "estimated" | "verified" | "revised") => {
        const { engine, ipo, app } = setupSubmitted({ ipo: { timelineStatus: status } });
        engine.appendCapitalEvent({
          idempotencyKey: `blk-69-${status}`,
          applicationId: app.id,
          type: "BLOCK_CONFIRMED",
          amountPaisa: rs(15_000),
          bankTransactionDate: "2026-12-20",
          serverReceivedAt: "2026-12-20T10:05:00+05:30",
          evidenceReference: `UPI-69-${status}`,
        });
        engine.recordAllotmentCheck({
          idempotencyKey: `test-allot-key-040`,
          applicationId: app.id,
          checkedAt: "2026-12-23T21:00:00+05:30",
          bankDate: "2026-12-23",
          status: "not_allotted",
          allottedShares: 0,
          provenance: "registrar_verified",
        });
        return { engine, ipo, app };
      };

      const est = build("estimated");
      expect(est.engine.computePosition(est.app.id, after).timelineAutoReleasedPaisa).toBe(0);
      expect(est.engine.recordTimelineSettlementEstimate(est.app.id, after)).toBeNull();

      const ver = build("verified");
      expect(ver.engine.computePosition(ver.app.id, after).timelineAutoReleasedPaisa).toBe(rs(15_000));

      const rev = build("revised");
      expect(rev.engine.computePosition(rev.app.id, after).timelineAutoReleasedPaisa).toBe(0);

      // Verified -> Delay +24h marks revised; even after the delayed unlock passes, no auto-settle until re-verified
      const d = build("verified");
      const verifiedAtBefore = d.engine.ipos.get(d.ipo.id)!.timelineVerifiedAt;
      d.engine.syncTimelineEstimates(after);
      d.engine.delayUnlockBy24h(d.ipo.id, "2026-12-24T13:00:00+05:30");
      const delayed = d.engine.ipos.get(d.ipo.id)!;
      expect(delayed.timelineStatus).toBe("revised");
      expect(delayed.timelineVerifiedAt).toBe(verifiedAtBefore); // revision is not verification
      const afterDelayed = "2026-12-27T15:00:00+05:30";
      expect(d.engine.computePosition(d.app.id, afterDelayed).timelineAutoReleasedPaisa).toBe(0);
      expect(d.engine.syncTimelineEstimates(afterDelayed)).toBe(0);

      // Explicit re-verification restores eligibility
      d.engine.verifyIpoTimeline({ ipoId: d.ipo.id, verifiedAt: afterDelayed, source: "Registrar notice" });
      expect(d.engine.ipos.get(d.ipo.id)!.timelineStatus).toBe("verified");
      expect(d.engine.computePosition(d.app.id, afterDelayed).timelineAutoReleasedPaisa).toBe(rs(15_000));
      expect(d.engine.syncTimelineEstimates(afterDelayed)).toBe(1);
    }
  );

  it("#70 ChatGPT P0-3: draft applications reject BLOCK_CONFIRMED, other bank events and allotment results; planning events allowed",
    () => {
      const { engine, app } = setupSubmitted({ submitted: false });
      engine.appendCapitalEvent({
        idempotencyKey: "pln-70",
        applicationId: app.id,
        type: "PLAN_CONFIRMED",
        amountPaisa: rs(15_000),
        bankTransactionDate: "2026-12-20",
        serverReceivedAt: "2026-12-20T10:00:00+05:30",
      });
      expect(() =>
        engine.appendCapitalEvent({
          idempotencyKey: "blk-70",
          applicationId: app.id,
          type: "BLOCK_CONFIRMED",
          amountPaisa: rs(15_000),
          bankTransactionDate: "2026-12-20",
          serverReceivedAt: "2026-12-20T10:05:00+05:30",
          evidenceReference: "UPI-70",
        })
      ).toThrow(/draft/);
      expect(() =>
        engine.recordAllotmentCheck({
          idempotencyKey: `test-allot-key-041`,
          applicationId: app.id,
          checkedAt: "2026-12-23T21:00:00+05:30",
          bankDate: "2026-12-23",
          status: "not_allotted",
          allottedShares: 0,
          provenance: "manual_confirmed",
        })
      ).toThrow(/draft/);
      const pos = engine.computePosition(app.id, "2026-12-26T15:00:00+05:30");
      expect(pos.confirmedBlockedPaisa).toBe(0);
      expect(app.allotmentStatus).toBe("not_checked");

      // After submission the same block is accepted
      engine.submitApplication(app.id, "2026-12-20T11:00:00+05:30");
      expect(
        engine.appendCapitalEvent({
          idempotencyKey: "blk-70",
          applicationId: app.id,
          type: "BLOCK_CONFIRMED",
          amountPaisa: rs(15_000),
          bankTransactionDate: "2026-12-20",
          serverReceivedAt: "2026-12-20T11:05:00+05:30",
          evidenceReference: "UPI-70",
        }).applied
      ).toBe(true);
    }
  );

  it("#71 ChatGPT P1: full canonical idempotency payload comparison (evidence ref, dates, notes, links)", () => {
    const { engine, app } = setupSubmitted();
    const base = {
      idempotencyKey: "blk-71",
      applicationId: app.id,
      type: "BLOCK_CONFIRMED" as const,
      amountPaisa: rs(15_000),
      bankTransactionDate: "2026-12-20",
      serverReceivedAt: "2026-12-20T10:05:00+05:30",
      evidenceReference: "UPI-71",
    };
    engine.appendCapitalEvent(base);
    // Exact retry (later receipt time) is a no-op
    expect(engine.appendCapitalEvent({ ...base, serverReceivedAt: "2026-12-20T10:09:00+05:30" }).noop).toBe(true);
    // Same app/type/amount but different evidence reference -> conflict
    expect(() => engine.appendCapitalEvent({ ...base, evidenceReference: "UPI-71-OTHER" })).toThrow(
      /Idempotency key conflict/
    );
    // Different bank transaction date -> conflict
    expect(() => engine.appendCapitalEvent({ ...base, bankTransactionDate: "2026-12-21" })).toThrow(
      /Idempotency key conflict/
    );
    // Different note -> conflict
    expect(() => engine.appendCapitalEvent({ ...base, note: "changed" })).toThrow(/Idempotency key conflict/);
  });

  it("#72 ChatGPT P1: recordAllotmentCheck() idempotencyKey dedupes identical retries and rejects conflicting payloads",
    () => {
      const { engine, app } = setupSubmitted();
      const p = {
        applicationId: app.id,
        checkedAt: "2026-12-23T21:00:00+05:30",
        bankDate: "2026-12-23",
        status: "partial" as const,
        allottedShares: 50,
        provenance: "registrar_verified" as const,
        idempotencyKey: "chk-72",
      };
      const first = engine.recordAllotmentCheck(p);
      const retry = engine.recordAllotmentCheck(p);
      expect(retry.checkId).toBe(first.checkId);
      expect(engine.getAllotmentHistory(app.id).length).toBe(1);
      expect(engine.capitalEvents.filter((e) => e.type === "ALLOTMENT_RESULT").length).toBe(1);
      expect(() => engine.recordAllotmentCheck({
        ...p, allottedShares: 60 })).toThrow(/Idempotency key conflict/);
    }
  );

  it("#73 Gemini P1-2: real WebCrypto AES-256-GCM backup round-trip, wrong passphrase rejected, state restored",
    async () => {
      const { encryptBackup, decryptBackup } = await import("./backup");
      const engine = createSeededEngine();
      const snap = engine.exportState();
      const env = await encryptBackup(snap, "fictional-pass-123", PROTOTYPE_NOW_ISO);
      expect(env.cipher).toBe("AES-256-GCM");
      expect(env.kdf).toBe("PBKDF2-SHA256");
      expect(atob(env.salt).length).toBe(16);
      expect(atob(env.iv).length).toBe(12);
      expect(env.ciphertext).not.toContain("Vardhman");
      const env2 = await encryptBackup(snap, "fictional-pass-123", PROTOTYPE_NOW_ISO);
      expect(env2.iv).not.toBe(env.iv);
      expect(env2.salt).not.toBe(env.salt);

      await expect(decryptBackup(JSON.stringify(env), "wrong-passphrase")).rejects.toThrow(/Wrong passphrase/);

      // Mutate engine, then restore from decrypted backup
      engine.delayUnlockBy24h("IPO-VARDHMAN", PROTOTYPE_NOW_ISO);
      expect(engine.ipos.get("IPO-VARDHMAN")!.timelineStatus).toBe("revised");
      const decrypted = await decryptBackup(JSON.stringify(env), "fictional-pass-123");
      engine.restoreState(decrypted);
      expect(engine.ipos.get("IPO-VARDHMAN")!.timelineStatus).toBe("verified");
      expect(engine.capitalEvents.length).toBe(snap.capitalEvents.length);
      expect(engine.applications.size).toBe(snap.applications.length);
      const states = [...engine.applications.values()]
        .filter((a) => a.ipoId === "IPO-VARDHMAN")
        .map((a) => engine.computePosition(a.id, PROTOTYPE_NOW_ISO).state);
      expect(states.filter((s) => s === "AUTO_SETTLED_TIMELINE").length).toBe(20);
      expect(() => engine.restoreState({ schema: "nope" })).toThrow(/not a valid/);
    }
  );

  it("#74 UI-to-ledger path: syncing the seeded prototype persists one active estimate per auto-settled application and is stable",
    () => {
      const engine = createSeededEngine();
      engine.syncTimelineEstimates(PROTOTYPE_NOW_ISO);
      const autoApps = [...engine.applications.values()].filter(
        (a) => engine.computePosition(a.id, PROTOTYPE_NOW_ISO).state === "AUTO_SETTLED_TIMELINE"
      );
      expect(autoApps.length).toBeGreaterThan(0);
      for (const a of autoApps) {
        const reversedIds = new Set(
          engine.capitalEvents
            .filter((e) => e.applicationId === a.id && e.type === "EVENT_REVERSED")
            .map((e) => e.reversesEventId)
        );
        const active = engine.capitalEvents.filter(
          (e) => e.applicationId === a.id && e.type === "TIMELINE_SETTLEMENT_ESTIMATED" && !reversedIds.has(e.eventId)
        );
        expect(active.length).toBe(1);
      }
      const count = engine.capitalEvents.length;
      expect(() => engine.syncTimelineEstimates(PROTOTYPE_NOW_ISO)).not.toThrow();
      expect(engine.capitalEvents.length).toBe(count);
    }
  );
});

describe("Phase 3 Final Sign-Off Remediation Pass 3 (75+)", () => {
  const baseCheck = (applicationId: string) => ({
    applicationId,
    checkedAt: "2026-12-23T21:00:00+05:30",
    bankDate: "2026-12-23",
    status: "partial" as const,
    allottedShares: 50,
    provenance: "registrar_verified" as const,
  });

  it("#75 ChatGPT Pass 3 Blocker 1: recordAllotmentCheck() rejects missing / non-string / blank idempotencyKey and creates zero records",
    () => {
      const { engine, app } = setupSubmitted();
      const before = JSON.stringify(engine.exportState());
      const b = baseCheck(app.id);
      // Missing key (omitted entirely) — repeated calls cannot bypass duplicate protection
      expect(() => engine.recordAllotmentCheck(b as never)).toThrow(/requires a non-blank string idempotencyKey/);
      expect(() => engine.recordAllotmentCheck(b as never)).toThrow(/idempotencyKey/);
      // Explicit undefined / null
      expect(() => engine.recordAllotmentCheck({ ...b, idempotencyKey: undefined } as never)).toThrow(/idempotencyKey/);
      expect(() => engine.recordAllotmentCheck({ ...b, idempotencyKey: null } as never)).toThrow(/idempotencyKey/);
      // Non-string
      expect(() => engine.recordAllotmentCheck({ ...b, idempotencyKey: 12345 } as never)).toThrow(/idempotencyKey/);
      // Blank / whitespace-only
      expect(() => engine.recordAllotmentCheck({ ...b, idempotencyKey: "" })).toThrow(/idempotencyKey/);
      expect(() => engine.recordAllotmentCheck({ ...b, idempotencyKey: "   \t " })).toThrow(/idempotencyKey/);
      expect(engine.getAllotmentHistory(app.id).length).toBe(0);
      expect(engine.allotmentChecks.length).toBe(0);
      expect(engine.applicationEvents.filter((e) => e.type === "ALLOTMENT_CHECKED").length).toBe(0);
      expect(engine.capitalEvents.filter((e) => e.type === "ALLOTMENT_RESULT").length).toBe(0);
      expect(engine.applications.get(app.id)!.allotmentStatus).toBe("not_checked");
      expect(JSON.stringify(engine.exportState())).toBe(before);
    }
  );

  it("#76 ChatGPT Pass 3 Blocker 1: mandatory key — identical retry is idempotent, conflicting payload rejected, ledger key namespaced separately",
    () => {
      const { engine, app } = setupSubmitted();
      const p = { ...baseCheck(app.id), idempotencyKey: "chk-76" };
      const first = engine.recordAllotmentCheck(p);
      expect(first.idempotencyKey).toBe("chk-76");
      const retry = engine.recordAllotmentCheck({ ...p });
      expect(retry.checkId).toBe(first.checkId);
      // Whitespace around the same key is normalised to the same key
      expect(engine.recordAllotmentCheck({ ...p, idempotencyKey: "  chk-76 " }).checkId).toBe(first.checkId);
      expect(engine.getAllotmentHistory(app.id).length).toBe(1);
      expect(engine.applicationEvents.filter((e) => e.type === "ALLOTMENT_CHECKED").length).toBe(1);
      const results = engine.capitalEvents.filter((e) => e.type === "ALLOTMENT_RESULT");
      expect(results.length).toBe(1);
      // Allotment-check key and ledger key live in separate namespaces
      expect(results[0].idempotencyKey).toBe("allot-ev-chk-76");
      expect(results[0].idempotencyKey).not.toBe("chk-76");
      expect(() => engine.recordAllotmentCheck({ ...p, allottedShares: 60 })).toThrow(/Idempotency key conflict/);
      expect(() => engine.recordAllotmentCheck({ ...p, status: "not_allotted", allottedShares: 0 })).toThrow(
        /Idempotency key conflict/
      );
      expect(engine.getAllotmentHistory(app.id).length).toBe(1);
      // A different key is a genuinely new check
      engine.recordAllotmentCheck({ ...p, idempotencyKey: "chk-76-b", checkedAt: "2026-12-23T22:00:00+05:30" });
      expect(engine.getAllotmentHistory(app.id).length).toBe(2);
    }
  );

  it("#77 ChatGPT Pass 3 Blocker 1: every seeded allotment check carries an explicit non-blank idempotencyKey",
    () => {
      const engine = createSeededEngine();
      expect(engine.allotmentChecks.length).toBeGreaterThan(0);
      const keys = engine.allotmentChecks.map((c) => c.idempotencyKey);
      for (const k of keys) {
        expect(typeof k).toBe("string");
        expect((k as string).trim().length).toBeGreaterThan(0);
      }
      expect(new Set(keys).size).toBe(keys.length);
      const exported = engine.exportState();
      expect(exported.allotmentIdempotency!.length).toBe(engine.allotmentChecks.length);
    }
  );

  const PASS = "fictional-pass-123";

  async function encryptRaw(payload: unknown): Promise<string> {
    const backup = await import("./backup");
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const baseKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(PASS), "PBKDF2", false, ["deriveKey"]);
    const key = await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations: backup.PBKDF2_ITERATIONS },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt"]
    );
    const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
    const saltB64 = b64(salt);
    const ivB64 = b64(iv);
    const ct = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: backup.backupAdditionalData({
          format: backup.BACKUP_FORMAT,
          version: backup.BACKUP_VERSION,
          cipher: "AES-256-GCM",
          kdf: "PBKDF2-SHA256",
          iterations: backup.PBKDF2_ITERATIONS,
          salt: saltB64,
          iv: ivB64,
        }) as BufferSource,
      },
      key,
      new TextEncoder().encode(JSON.stringify(payload))
    );
    return JSON.stringify({
      format: backup.BACKUP_FORMAT,
      version: backup.BACKUP_VERSION,
      cipher: "AES-256-GCM",
      kdf: "PBKDF2-SHA256",
      iterations: backup.PBKDF2_ITERATIONS,
      salt: saltB64,
      iv: ivB64,
      ciphertext: b64(new Uint8Array(ct)),
      fictionalDataOnly: true,
      exportedAt: PROTOTYPE_NOW_ISO,
    });
  }

  it("#78 ChatGPT Pass 3 Blocker 2A: out-of-bounds / non-integer PBKDF2 iterations rejected before key derivation",
    async () => {
      const backup = await import("./backup");
      const engine = createSeededEngine();
      const env = await backup.encryptBackup(engine.exportState(), PASS, PROTOTYPE_NOW_ISO);
      expect(env.version).toBe(2);
      for (const bad of [10_000, 99_999, 600_001, 5_000_000, 1e12, 210_000.5, Number.NaN, "210000", null]) {
        const t0 = performance.now();
        await expect(backup.decryptBackup(JSON.stringify({ ...env, iterations: bad }), PASS)).rejects.toThrow(
          /PBKDF2 iterations must be an integer between/
        );
        expect(performance.now() - t0).toBeLessThan(1000);
      }
      const { iterations: _omit, ...noIter } = env;
      void _omit;
      await expect(backup.decryptBackup(JSON.stringify(noIter), PASS)).rejects.toThrow(/PBKDF2 iterations/);
      // Bounds themselves are accepted by the bound check (valid file still decrypts)
      const ok = await backup.decryptBackup(JSON.stringify(env), PASS);
      expect(ok.applications.length).toBe(engine.applications.size);
    }
  );

  it("#79 ChatGPT Pass 3 Blocker 2A: tampered envelope metadata / AAD (iterations, salt, iv, version) rejected by AES-GCM",
    async () => {
      const backup = await import("./backup");
      const engine = createSeededEngine();
      const env = await backup.encryptBackup(engine.exportState(), PASS, PROTOTYPE_NOW_ISO);
      // In-bounds but altered iteration count -> different key/AAD -> authentication failure
      await expect(backup.decryptBackup(JSON.stringify({ ...env, iterations: 210_001 }), PASS)).rejects.toThrow(
        /AES-GCM authentication/
      );
      await expect(backup.decryptBackup(JSON.stringify({ ...env, iterations: 600_000 }), PASS)).rejects.toThrow(
        /AES-GCM authentication/
      );
      // Tampered version
      await expect(backup.decryptBackup(JSON.stringify({ ...env, version: 3 }), PASS)).rejects.toThrow(
        /Unsupported backup version/
      );
      // Strip version to pose as a legacy envelope -> legacy AAD differs -> authentication failure
      const { version: _v, ...stripped } = env;
      void _v;
      await expect(backup.decryptBackup(JSON.stringify(stripped), PASS)).rejects.toThrow(/AES-GCM authentication/);
      // Tampered salt / iv (same lengths)
      const flip = (b64: string) => {
        const raw = atob(b64);
        const arr = Uint8Array.from(raw, (c) => c.charCodeAt(0));
        arr[0] ^= 0xff;
        return btoa(String.fromCharCode(...arr));
      };
      await expect(backup.decryptBackup(JSON.stringify({ ...env, salt: flip(env.salt) }), PASS)).rejects.toThrow(
        /AES-GCM authentication/
      );
      await expect(backup.decryptBackup(JSON.stringify({ ...env, iv: flip(env.iv) }), PASS)).rejects.toThrow(
        /AES-GCM authentication/
      );
      // Tampered ciphertext
      await expect(backup.decryptBackup(JSON.stringify({ ...env, ciphertext: flip(env.ciphertext) }), PASS)).rejects.toThrow(
        /AES-GCM authentication/
      );
      // AAD binds every metadata field
      const aad = new TextDecoder().decode(
        backup.backupAdditionalData({ ...env, format: env.format, version: env.version })
      );
      expect(JSON.parse(aad)).toEqual({
        format: env.format,
        version: env.version,
        cipher: env.cipher,
        kdf: env.kdf,
        iterations: env.iterations,
        salt: env.salt,
        iv: env.iv,
      });
    }
  );

  it("#80 ChatGPT Pass 3 Blocker 2B: valid encrypted backup restores; submitted snapshots re-frozen; allotment keys preserved",
    async () => {
      const backup = await import("./backup");
      const source = createSeededEngine();
      source.syncTimelineEstimates(PROTOTYPE_NOW_ISO);
      const env = await backup.encryptBackup(source.exportState(), PASS, PROTOTYPE_NOW_ISO);
      const target = createSeededEngine();
      target.delayUnlockBy24h("IPO-VARDHMAN", PROTOTYPE_NOW_ISO);
      const restored = await backup.decryptBackup(JSON.stringify(env), PASS);
      target.restoreState(restored);
      expect(target.ipos.get("IPO-VARDHMAN")!.timelineStatus).toBe("verified");
      for (const a of target.applications.values()) {
        if (a.submitted) expect(Object.isFrozen(a.snapshot)).toBe(true);
      }
      expect(target.allotmentChecks.every((c) => typeof c.idempotencyKey === "string" && c.idempotencyKey!.length > 0)).toBe(
        true
      );
      // Retry after restore with the original key is still idempotent
      const c = target.allotmentChecks.find((x) => x.status === "partial")!;
      const before = target.allotmentChecks.length;
      // Same key with a different payload is detected as a conflict after restore
      expect(() =>
        target.recordAllotmentCheck({
          applicationId: c.applicationId,
          checkedAt: c.checkedAt,
          bankDate: "2026-12-26",
          status: "not_allotted",
          allottedShares: 0,
          provenance: c.provenance,
          idempotencyKey: c.idempotencyKey!,
        })
      ).toThrow(/Idempotency key conflict/);
      expect(target.allotmentChecks.length).toBe(before);
    }
  );

  it("#81 ChatGPT Pass 3 Blocker 2B: malformed decrypted payloads rejected and existing state left 100% untouched",
    async () => {
      const backup = await import("./backup");
      const source = createSeededEngine();
      source.syncTimelineEstimates(PROTOTYPE_NOW_ISO);
      const good = JSON.parse(JSON.stringify(source.exportState()));
      expect(() => backup.validateBackupSnapshot(good)).not.toThrow();

      type Snap = typeof good;
      const cases: Array<[string, (s: Snap) => void, RegExp]> = [
        ["wrong schema", (s) => (s.schema = "nope"), /not a valid/],
        ["missing investors array", (s) => delete s.investors, /missing array "investors"/],
        ["investor missing name", (s) => (s.investors[0].fullName = "  "), /fullName/],
        ["investor invalid entity type", (s) => (s.investors[0].entityType = "alien"), /entityType/],
        ["duplicate investor id", (s) => s.investors.push({ ...s.investors[0] }), /duplicate investor id/],
        ["duplicate IPO id", (s) => s.ipos.push({ ...s.ipos[0] }), /duplicate IPO id/],
        ["IPO float lot size", (s) => (s.ipos[0].lotSize = 31.5), /lotSize/],
        ["IPO zero price", (s) => (s.ipos[0].upperBandPaisa = 0), /upperBandPaisa/],
        ["IPO invalid timeline status", (s) => (s.ipos[0].timelineStatus = "guessed"), /timelineStatus/],
        ["application unknown investor", (s) => (s.applications[0].investorId = "INV-404"), /unknown investor/],
        ["application unknown IPO", (s) => (s.applications[0].ipoId = "IPO-404"), /unknown IPO/],
        ["duplicate application id", (s) => s.applications.push({ ...s.applications[0] }), /duplicate application id/],
        ["application float lots", (s) => (s.applications[0].lots = 1.5), /lots/],
        ["snapshot amount NaN", (s) => (s.applications[0].snapshot.appliedAmountPaisa = Number.NaN), /appliedAmountPaisa/],
        [
          "snapshot inconsistent shares",
          (s) => (s.applications[0].snapshot.sharesApplied = s.applications[0].snapshot.sharesApplied + 1),
          /sharesApplied/,
        ],
        ["snapshot applicationId mismatch", (s) => (s.applications[0].snapshot.applicationId = "APP-OTHER"), /applicationId/],
        ["ledger unknown application", (s) => (s.capitalEvents[0].applicationId = "APP-404"), /unknown application/],
        ["ledger float amount", (s) => (s.capitalEvents[0].amountPaisa = 100.25), /amountPaisa/],
        ["ledger Infinity amount", (s) => (s.capitalEvents[0].amountPaisa = Number.POSITIVE_INFINITY), /amountPaisa/],
        ["ledger negative amount", (s) => (s.capitalEvents[0].amountPaisa = -1), /amountPaisa/],
        ["ledger invalid type", (s) => (s.capitalEvents[0].type = "WIRE_TRANSFER"), /type/],
        ["duplicate ledger event id", (s) => s.capitalEvents.push({ ...s.capitalEvents[0] }), /duplicate ledger event id/],
        [
          "duplicate ledger idempotency key",
          (s) => (s.capitalEvents[1].idempotencyKey = s.capitalEvents[0].idempotencyKey),
          /duplicate ledger idempotencyKey/,
        ],
        ["ledger ipoId mismatch", (s) => (s.capitalEvents[0].ipoId = "IPO-MEERA"), /ipoId does not match/],
        [
          "non-monotonic ledger sequence",
          (s) => {
            const t = s.capitalEvents[0];
            s.capitalEvents[0] = s.capitalEvents[1];
            s.capitalEvents[1] = t;
          },
          /monotonic/,
        ],
        [
          "duplicate sequence number across logs",
          (s) => (s.applicationEvents[0].eventId = s.capitalEvents[0].eventId.replace("EV", "AEV")),
          /duplicate sequence number|payload.checkId/,
        ],
        ["eventSeq not above highest sequence", (s) => (s.eventSeq = 5), /eventSeq/],
        ["reversal references unknown event", (s) => {
          s.capitalEvents.push({
            ...s.capitalEvents[0],
            eventId: "EV-9001",
            idempotencyKey: "rev-bad-81",
            type: "EVENT_REVERSED",
            reversesEventId: "EV-9999",
          });
          s.eventSeq = 9100;
        }, /reversesEventId/],
        ["refund references unknown debit", (s) => {
          s.capitalEvents.push({
            ...s.capitalEvents[0],
            eventId: "EV-9002",
            idempotencyKey: "ref-bad-81",
            type: "REFUND_CONFIRMED",
            refundsDebitEventId: "EV-9998",
          });
          s.eventSeq = 9100;
        }, /refundsDebitEventId/],
        ["allotment check unknown application", (s) => (s.allotmentChecks[0].applicationId = "APP-404"), /unknown application/],
        ["duplicate allotment check id", (s) => s.allotmentChecks.push({ ...s.allotmentChecks[0] }), /duplicate allotment check id/],
        ["allotment check blank idempotencyKey", (s) => (s.allotmentChecks[0].idempotencyKey = "   "), /idempotencyKey is blank/],
        [
          "allotment check share invariant violated",
          (s) => {
            const c = s.allotmentChecks.find((x: { status: string }) => x.status === "not_allotted");
            c.allottedShares = 3;
          },
          /not_allotted/,
        ],
        ["allotment check float shares", (s) => (s.allotmentChecks[0].allottedShares = 1.5), /allottedShares/],
        [
          "allotment idempotency index references unknown check",
          (s) => s.allotmentIdempotency.push(["ghost-key", { checkId: "CHK-9999", fingerprint: "x" }]),
          /unknown allotment check/,
        ],
        [
          "allotment idempotency index blank key",
          (s) => s.allotmentIdempotency.push(["  ", { checkId: s.allotmentChecks[0].checkId, fingerprint: "x" }]),
          /key is blank/,
        ],
        [
          "allotment idempotency index conflicts with check key",
          (s) =>
            s.allotmentIdempotency.push([
              "other-key-81",
              { checkId: s.allotmentChecks[0].checkId, fingerprint: s.allotmentChecks[0].idempotencyFingerprint },
            ]),
          /conflicts with key/,
        ],
        [
          "allotment idempotency index fingerprint mismatch",
          (s) => {
            const e = s.allotmentIdempotency.find((x: [string, unknown]) => x[0] === s.allotmentChecks[0].idempotencyKey);
            e[1].fingerprint = "tampered";
          },
          /fingerprint does not match/,
        ],
        ["application event unknown application", (s) => (s.applicationEvents[0].applicationId = "APP-404"), /unknown application/],
      ];

      const failures: string[] = [];
      for (const [name, mutate, pattern] of cases) {
        const target = createSeededEngine();
        target.syncTimelineEstimates(PROTOTYPE_NOW_ISO);
        target.delayUnlockBy24h("IPO-VARDHMAN", PROTOTYPE_NOW_ISO);
        const before = JSON.stringify(target.exportState());
        const bad = JSON.parse(JSON.stringify(good));
        mutate(bad);
        const encrypted = await encryptRaw(bad);
        let message = "";
        try {
          const decrypted = await backup.decryptBackup(encrypted, PASS);
          target.restoreState(decrypted);
          message = "NO ERROR";
        } catch (err) {
          message = err instanceof Error ? err.message : String(err);
        }
        if (!pattern.test(message)) failures.push(`${name}: ${message}`);
        if (JSON.stringify(target.exportState()) !== before) failures.push(`${name}: state changed`);
        // Direct restoreState path is equally atomic
        try {
          target.restoreState(bad);
          failures.push(`${name}: restoreState accepted invalid payload`);
        } catch {
          /* expected */
        }
        if (JSON.stringify(target.exportState()) !== before) failures.push(`${name}: state changed via restoreState`);
      }
      expect(failures).toEqual([]);
    }
  );

  it("#82 ChatGPT Pass 3 Blocker 2B: legacy pre-Pass-3 backup (no allotment keys) restores with deterministic legacy keys",
    async () => {
      const source = createSeededEngine();
      const legacy = JSON.parse(JSON.stringify(source.exportState()));
      for (const c of legacy.allotmentChecks) {
        delete c.idempotencyKey;
        delete c.idempotencyFingerprint;
      }
      legacy.allotmentIdempotency = [];
      const target = new CapitalLedgerEngine();
      target.restoreState(legacy);
      expect(target.allotmentChecks.length).toBe(source.allotmentChecks.length);
      for (const c of target.allotmentChecks) expect(c.idempotencyKey).toBe(`legacy-allot-chk-${c.checkId}`);
      expect(target.exportState().allotmentIdempotency!.length).toBe(target.allotmentChecks.length);
    }
  );
});

describe("Phase 3 Remediation Pass 4 (83+)", () => {
  const PASS4 = "fictional-pass-123";

  async function encryptRaw4(payload: unknown): Promise<string> {
    const backup = await import("./backup");
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const baseKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(PASS4), "PBKDF2", false, ["deriveKey"]);
    const key = await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations: backup.PBKDF2_ITERATIONS },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt"]
    );
    const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
    const saltB64 = b64(salt);
    const ivB64 = b64(iv);
    const ct = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: backup.backupAdditionalData({
          format: backup.BACKUP_FORMAT,
          version: backup.BACKUP_VERSION,
          cipher: "AES-256-GCM",
          kdf: "PBKDF2-SHA256",
          iterations: backup.PBKDF2_ITERATIONS,
          salt: saltB64,
          iv: ivB64,
        }) as BufferSource,
      },
      key,
      new TextEncoder().encode(JSON.stringify(payload))
    );
    return JSON.stringify({
      format: backup.BACKUP_FORMAT,
      version: backup.BACKUP_VERSION,
      cipher: "AES-256-GCM",
      kdf: "PBKDF2-SHA256",
      iterations: backup.PBKDF2_ITERATIONS,
      salt: saltB64,
      iv: ivB64,
      ciphertext: b64(new Uint8Array(ct)),
      fictionalDataOnly: true,
      exportedAt: PROTOTYPE_NOW_ISO,
    });
  }

  type Snap4 = ReturnType<CapitalLedgerEngine["exportState"]>;
  type Ev4 = Snap4["capitalEvents"][number];

  function seededSnapshot(): Snap4 {
    const source = createSeededEngine();
    source.syncTimelineEstimates(PROTOTYPE_NOW_ISO);
    return JSON.parse(JSON.stringify(source.exportState()));
  }

  function evById(s: Snap4, id: string): Ev4 {
    const e = s.capitalEvents.find((x) => x.eventId === id);
    if (!e) throw new Error(`fixture event ${id} missing`);
    return e;
  }

  /** Appends a new ledger event cloned from a template, with a fresh high sequence number and unique key. */
  function pushEvent(s: Snap4, template: Ev4, seq: number, patch: Partial<Ev4>): Ev4 {
    const e: Ev4 = {
      ...JSON.parse(JSON.stringify(template)),
      eventId: `EV-${String(seq).padStart(4, "0")}`,
      idempotencyKey: `pass4-fixture-${seq}`,
      serverReceivedAt: PROTOTYPE_NOW_ISO,
      ...patch,
    };
    s.capitalEvents.push(e);
    s.eventSeq = Math.max(s.eventSeq, seq + 1);
    return e;
  }

  function refundOf(s: Snap4, seq: number, debitId: string, amountPaisa: number, applicationId = "APP-VRD-01"): Ev4 {
    const e = pushEvent(s, evById(s, debitId), seq, {
      applicationId,
      type: "REFUND_CONFIRMED",
      amountPaisa,
      evidenceReference: `PASS4-REFUND-${seq}`,
      refundsDebitEventId: debitId,
    });
    return e;
  }

  function reversalOf(s: Snap4, seq: number, targetId: string): Ev4 {
    const t = evById(s, targetId);
    const e = pushEvent(s, t, seq, { type: "EVENT_REVERSED", amountPaisa: 0, reversesEventId: targetId });
    delete e.refundsDebitEventId;
    delete e.evidenceReference;
    return e;
  }

  it("#83 ChatGPT Pass 4 blocker: valid seeded backup still passes full ledger-rule replay and restores with identical event IDs, keys and sequences",
    async () => {
      const backup = await import("./backup");
      const good = seededSnapshot();
      const clean = backup.validateBackupSnapshot(good);
      expect(clean.capitalEvents.map((e) => [e.eventId, e.idempotencyKey, e.serverReceivedAt])).toEqual(
        good.capitalEvents.map((e) => [e.eventId, e.idempotencyKey, e.serverReceivedAt])
      );
      expect(clean.eventSeq).toBe(good.eventSeq);
      const env = await backup.encryptBackup(good, PASS4, PROTOTYPE_NOW_ISO);
      const target = new CapitalLedgerEngine();
      target.restoreState(await backup.decryptBackup(JSON.stringify(env), PASS4));
      expect(target.capitalEvents.map((e) => e.eventId)).toEqual(good.capitalEvents.map((e) => e.eventId));
      // A ledger that legitimately contains refunds and reversals must also survive replay.
      const rich = createSeededEngine();
      rich.syncTimelineEstimates(PROTOTYPE_NOW_ISO);
      rich.appendCapitalEvent({
        idempotencyKey: "pass4-rich-refund",
        applicationId: "APP-VRD-24",
        type: "REFUND_CONFIRMED",
        amountPaisa: 150000,
        bankTransactionDate: "2026-12-26",
        serverReceivedAt: PROTOTYPE_NOW_ISO,
        evidenceReference: "PASS4-RICH-REFUND",
        refundsDebitEventId: rich.capitalEvents.find((e) => e.applicationId === "APP-VRD-24" && e.type === "ALLOTMENT_DEBIT_CONFIRMED")!.eventId,
      });
      const plan = rich.capitalEvents.find((e) => e.applicationId === "APP-ARV-01EMP" && e.type === "PLAN_CONFIRMED")!;
      rich.appendCapitalEvent({
        idempotencyKey: "pass4-rich-reversal",
        applicationId: "APP-ARV-01EMP",
        type: "EVENT_REVERSED",
        amountPaisa: 0,
        bankTransactionDate: "2026-12-26",
        serverReceivedAt: PROTOTYPE_NOW_ISO,
        reversesEventId: plan.eventId,
      });
      const richSnap = JSON.parse(JSON.stringify(rich.exportState()));
      const richEnv = await backup.encryptBackup(richSnap, PASS4, PROTOTYPE_NOW_ISO);
      const richTarget = new CapitalLedgerEngine();
      richTarget.restoreState(await backup.decryptBackup(JSON.stringify(richEnv), PASS4));
      expect(JSON.stringify(richTarget.capitalEvents)).toBe(JSON.stringify(richSnap.capitalEvents));
    }
  );

  it("#84 ChatGPT Pass 4 blocker: malformed-but-validly-encrypted backups breaking live ledger rules are rejected by decryptBackup() AND restoreState(); live state untouched",
    async () => {
      const backup = await import("./backup");
      const cases: Array<[string, (s: Snap4) => void, RegExp]> = [
        // 1. Zero-value bank debit / release / refund
        ["1a zero-value bank debit", (s) => (evById(s, "EV-0044").amountPaisa = 0), /ALLOTMENT_DEBIT_CONFIRMED amount must be positive/],
        ["1b zero-value release", (s) => (evById(s, "EV-0055").amountPaisa = 0), /RELEASE_CONFIRMED amount must be positive/],
        ["1c zero-value refund", (s) => void refundOf(s, 9001, "EV-0044", 0), /REFUND_CONFIRMED amount must be positive/],
        ["1d zero-value block", (s) => (evById(s, "EV-0002").amountPaisa = 0), /BLOCK_CONFIRMED amount must be positive/],
        // 2. Bank-confirmed event missing evidence reference
        ["2a debit missing evidence", (s) => delete evById(s, "EV-0044").evidenceReference, /requires a non-empty bank evidence_reference/],
        ["2b release blank evidence", (s) => (evById(s, "EV-0055").evidenceReference = "   "), /requires a non-empty bank evidence_reference/],
        [
          "2c refund missing evidence",
          (s) => {
            const r = refundOf(s, 9002, "EV-0044", 100);
            delete r.evidenceReference;
          },
          /requires a non-empty bank evidence_reference/,
        ],
        // 3. Single refund larger than original debit
        ["3 refund larger than original debit", (s) => void refundOf(s, 9003, "EV-0044", 1500001), /exceeds remaining refundable debit/],
        // 4. Multiple refunds whose sum exceeds original debit
        [
          "4 cumulative refunds exceed original debit",
          (s) => {
            refundOf(s, 9004, "EV-0044", 1000000);
            refundOf(s, 9005, "EV-0044", 600000);
          },
          /exceeds remaining refundable debit/,
        ],
        // 5. Refund targeting a reversed debit
        [
          "5 refund against reversed debit",
          (s) => {
            reversalOf(s, 9006, "EV-0044");
            refundOf(s, 9007, "EV-0044", 100);
          },
          /Cannot refund reversed debit event/,
        ],
        // 6. Refund pointing to a later event / mismatched application
        [
          "6a refund pointing to a later debit",
          (s) => {
            // Debit EV-0162 on APP-VRD-24 moved after a refund that references it.
            const debit = evById(s, "EV-0162");
            s.capitalEvents = s.capitalEvents.filter((e) => e.eventId !== "EV-0162");
            const moved = { ...debit, eventId: "EV-9010" };
            const refund = refundOf(s, 9009, "EV-0044", 100, "APP-VRD-24");
            refund.ipoId = moved.ipoId;
            refund.investorId = moved.investorId;
            refund.refundsDebitEventId = "EV-9010";
            s.capitalEvents.push(moved);
            s.eventSeq = 9100;
          },
          /refundsDebitEventId|Invalid refundsDebitEventId/,
        ],
        [
          "6b refund referencing a debit of another application",
          (s) => {
            const r = refundOf(s, 9011, "EV-0162", 100, "APP-VRD-01");
            const a = s.applications.find((x) => x.id === "APP-VRD-01")!;
            r.ipoId = a.ipoId;
            r.investorId = a.investorId;
          },
          /refunds a debit of another application|Invalid refundsDebitEventId/,
        ],
        // 7. Reversing an un-reversible event / reversing a reversal / double reversal / future event
        ["7a reversing a non-reversible ALLOTMENT_RESULT", (s) => void reversalOf(s, 9012, "EV-0043"), /is not reversible/],
        [
          "7b reversing a reversal",
          (s) => {
            reversalOf(s, 9013, "EV-0066");
            reversalOf(s, 9014, "EV-9013");
          },
          /Cannot reverse an EVENT_REVERSED/,
        ],
        [
          "7c double reversal of the same event",
          (s) => {
            reversalOf(s, 9015, "EV-0006");
            reversalOf(s, 9016, "EV-0006");
          },
          /reversed twice|already reversed/,
        ],
        [
          "7d reversing a debit that still has an active refund",
          (s) => {
            refundOf(s, 9017, "EV-0044", 100);
            reversalOf(s, 9018, "EV-0044");
          },
          /reverse the refund first/,
        ],
        // 8. Over-block / broken block-debit-release conservation
        ["8a over-block beyond applied amount", (s) => (evById(s, "EV-0002").amountPaisa = 1488000 * 3), /OVER_BLOCK_REJECTED/],
        [
          "8b debit exceeding blocked funds",
          (s) => (evById(s, "EV-0044").amountPaisa = 1500001),
          /OVER_DEBIT_EXCEEDS_BLOCK/,
        ],
        [
          "8c release exceeding remaining blocked funds",
          (s) => (evById(s, "EV-0169").amountPaisa = 75001),
          /OVER_RELEASE_BLOCKED/,
        ],
        [
          "8d reversing a block so debits exceed remaining blocked funds",
          (s) => void reversalOf(s, 9019, "EV-0040"),
          /Cannot reverse BLOCK_CONFIRMED/,
        ],
        [
          "8e duplicate bank evidence reference",
          (s) => {
            const extra = pushEvent(s, evById(s, "EV-0002"), 9020, { amountPaisa: 1 });
            extra.evidenceReference = evById(s, "EV-0002").evidenceReference;
          },
          /Duplicate bank transaction reference/,
        ],
        // Draft restriction parity
        [
          "draft application carrying a bank block",
          (s) => {
            const d = s.applications.find((a) => a.id === "APP-ARV-01EMP")!;
            pushEvent(s, evById(s, "EV-0002"), 9021, {
              applicationId: d.id,
              ipoId: d.ipoId,
              investorId: d.investorId,
            });
          },
          /draft/,
        ],
      ];

      const failures: string[] = [];
      const report: string[] = [];
      for (const [name, mutate, pattern] of cases) {
        const target = createSeededEngine();
        target.syncTimelineEstimates(PROTOTYPE_NOW_ISO);
        target.delayUnlockBy24h("IPO-VARDHMAN", PROTOTYPE_NOW_ISO);
        const before = JSON.stringify(target.exportState());
        const bad = seededSnapshot();
        mutate(bad);
        const encrypted = await encryptRaw4(bad);
        let message = "";
        try {
          const decrypted = await backup.decryptBackup(encrypted, PASS4);
          target.restoreState(decrypted);
          message = "NO ERROR";
        } catch (err) {
          message = err instanceof Error ? err.message : String(err);
        }
        if (!pattern.test(message)) failures.push(`${name}: decryptBackup -> ${message}`);
        if (JSON.stringify(target.exportState()) !== before) failures.push(`${name}: state changed via decryptBackup`);
        let direct = "";
        try {
          target.restoreState(bad);
          direct = "NO ERROR";
        } catch (err) {
          direct = err instanceof Error ? err.message : String(err);
        }
        if (!pattern.test(direct)) failures.push(`${name}: restoreState -> ${direct}`);
        if (JSON.stringify(target.exportState()) !== before) failures.push(`${name}: state changed via restoreState`);
        report.push(`${name}: ${message}`);
      }
      console.log(report.join("\n"));
      expect(failures).toEqual([]);
    }
  );

  it("#85 Gemini Pass 3 notes: backup rejects asbaUnlockDatetime without timezone and discount >= bid price",
    async () => {
      const backup = await import("./backup");
      const a = seededSnapshot();
      a.ipos[0].asbaUnlockDatetime = a.ipos[0].asbaUnlockDatetime.replace(/(Z|[+-]\d{2}:\d{2})$/, "");
      expect(() => backup.validateBackupSnapshot(a)).toThrow(/timezone/);
      const b = seededSnapshot();
      const snap = b.applications[0].snapshot;
      snap.discountPerSharePaisa = snap.bidPricePerSharePaisa;
      snap.netBidPricePerSharePaisa = 0;
      snap.appliedAmountPaisa = 0;
      expect(() => backup.validateBackupSnapshot(b)).toThrow(/strictly less than bidPricePerSharePaisa/);
      const ok = seededSnapshot();
      expect(() => backup.validateBackupSnapshot(ok)).not.toThrow();
    }
  );
});
