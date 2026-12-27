// Pure TypeScript Regulatory Rules, Exact Paisa Calculator, Duplicate Policy & Worker Share Parser
// Zero floating point arithmetic for monetary values; strict safe-integer validation throughout.

import {
  ApplicationCategory,
  ApplicationRecord,
  BoardType,
  InvestorAccount,
  InvestorEntityType,
  IpoRecord,
  LAKH_1,
  LAKH_2,
  LAKH_5,
  LAKH_10,
  Paisa,
  RuleProfile,
  WorkerParseResult,
  assertSafeNonNegativeInt,
  assertSafePositiveInt,
  formatINR,
  rs,
  safeMultiply,
} from "./types";

// ---------------------------------------------------------------------------
// 1. Effective-Dated Mainboard & SME Rule Profiles
// ---------------------------------------------------------------------------

export const RULE_PROFILES: Record<string, RuleProfile> = {
  MAINBOARD_ACTIVE: {
    id: "MAINBOARD_ACTIVE",
    board: "mainboard",
    version: 1,
    status: "active",
    announcement_date: "2022-04-20",
    gazette_or_circular_date: "2022-04-20",
    effective_from: "2022-04-20",
    transition_condition: { type: "issue_opens_on_or_after", date: "2022-04-20" },
    source_citation: "SEBI ICDR Regulations — Mainboard Retail <= ₹2L, sNII > ₹2L–₹10L, bNII > ₹10L",
    retail_max_amount: LAKH_2,
    snii_max_amount: LAKH_10,
  },
  SME_PRE_2025: {
    id: "SME_PRE_2025",
    board: "sme",
    version: 1,
    status: "superseded",
    announcement_date: "2018-01-01",
    gazette_or_circular_date: "2018-01-01",
    effective_from: "2018-01-01",
    transition_condition: { type: "issue_opens_on_or_after", date: "2018-01-01" },
    source_citation: "SME framework before NSE circular 07/2025",
    individual_lots: 1,
    individual_min_amount_exclusive: 0,
    nii_min_lots: 2,
    nii_split_amount: LAKH_10,
  },
  SME_2025_06: {
    id: "SME_2025_06",
    board: "sme",
    version: 1,
    status: "active",
    announcement_date: "2025-03-03",
    gazette_or_circular_date: "2025-06-18",
    effective_from: "2025-07-01",
    transition_condition: { type: "issue_opens_on_or_after", date: "2025-07-01" },
    source_citation: "NSE circular 07/2025 dated 18 June 2025 (SME IPOs opening on/after 1 July 2025)",
    individual_lots: 2,
    individual_min_amount_exclusive: LAKH_2,
    nii_min_lots: 3,
    nii_split_amount: LAKH_10,
  },
  // SEBI Board decision of 22 Dec 2026: approved, NOT yet notified. NEVER selectable or active.
  SME_2026_12_BOARD: {
    id: "SME_2026_12_BOARD",
    board: "sme",
    version: 1,
    status: "pending_notification",
    announcement_date: "2026-12-22",
    gazette_or_circular_date: null,
    effective_from: null,
    transition_condition: { type: "never_until_notified" },
    source_citation:
      "SEBI Board meeting decision 22 Dec 2026 (₹1,00,000 minimum; 4 lots of ₹25,000) — pending Gazette/circular",
    min_application_amount: LAKH_1,
    framework_lots: 4,
    framework_lot_value: rs(25_000),
  },
  // SYNTHETIC profile used strictly to test transition-window issuer-election logic (not a real regulation).
  SME_SYN_TRANSITION: {
    id: "SME_SYN_TRANSITION",
    board: "sme",
    version: 1,
    status: "active",
    announcement_date: "2027-01-10",
    gazette_or_circular_date: "2027-01-20",
    effective_from: "2027-03-01",
    transition_condition: {
      type: "transition_window_issuer_election",
      window_from: "2027-02-01",
      mandatory_from: "2027-03-01",
      election_field: "issuer_rule_election",
    },
    source_citation: "SYNTHETIC test-only transition profile (not a live SEBI circular)",
    individual_lots: 2,
    individual_min_amount_exclusive: LAKH_2,
    nii_min_lots: 3,
    nii_split_amount: LAKH_10,
  },
};

export function resolveRuleProfile(
  board: BoardType,
  issueOpenDate: string,
  issuerRuleElection?: "old" | "revised" | "pending_2026_12",
  includeSyntheticTransition = false
): RuleProfile {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(issueOpenDate)) {
    throw new Error(`Invalid issueOpenDate format (expected YYYY-MM-DD): ${issueOpenDate}`);
  }

  if (board === "mainboard") {
    const mainboardEffective = RULE_PROFILES.MAINBOARD_ACTIVE.effective_from ?? "2022-04-20";
    if (issueOpenDate < mainboardEffective) {
      throw new Error(
        `Unsupported historical Mainboard issue open date ${issueOpenDate}: current sNII/bNII profile (${RULE_PROFILES.MAINBOARD_ACTIVE.id}) applies to Mainboard IPOs opening on or after ${mainboardEffective}.`
      );
    }
    return RULE_PROFILES.MAINBOARD_ACTIVE;
  }

  // Pending notification profiles are NEVER selectable even if elected
  if (includeSyntheticTransition) {
    const syn = RULE_PROFILES.SME_SYN_TRANSITION;
    const cond = syn.transition_condition;
    if (cond.type === "transition_window_issuer_election") {
      if (issueOpenDate >= cond.mandatory_from) {
        return syn;
      }
      if (issueOpenDate >= cond.window_from && issuerRuleElection === "revised") {
        return syn;
      }
    }
  }

  if (issueOpenDate >= "2025-07-01") {
    return RULE_PROFILES.SME_2025_06;
  }
  return RULE_PROFILES.SME_PRE_2025;
}

export function validateIsoWithTimezone(iso: string, label = "Timestamp"): void {
  if (typeof iso !== "string" || !/(?:Z|[+-]\d{2}:\d{2})$/.test(iso)) {
    throw new Error(
      `${label} must be an ISO-8601 datetime with explicit timezone offset (e.g. +05:30 or Z), got "${String(iso)}"`
    );
  }
  if (Number.isNaN(Date.parse(iso))) {
    throw new Error(`${label} is not a valid ISO-8601 datetime: "${iso}"`);
  }
}

// ---------------------------------------------------------------------------
// 2. Input Validation & Exact Safe-Integer Paisa Calculations
// ---------------------------------------------------------------------------

export function validateIpoPricing(
  lowerBandPaisa: Paisa,
  upperBandPaisa: Paisa,
  lotSize: number
): void {
  assertSafePositiveInt(lowerBandPaisa, "Lower price band");
  assertSafePositiveInt(upperBandPaisa, "Upper price band");
  if (upperBandPaisa < lowerBandPaisa) {
    throw new Error("Upper price band cannot be less than lower price band");
  }
  assertSafePositiveInt(lotSize, "Lot size");
  safeMultiply(upperBandPaisa, lotSize, "Lot value");
}

export function validateApplicationInputs(params: {
  investorId?: string;
  dematId?: string;
  category: string;
  lots: number;
  pricePaisa: Paisa;
}): void {
  const validCategories: ApplicationCategory[] = [
    "retail",
    "snii",
    "bnii",
    "sme_individual",
    "shareholder",
    "employee",
    "policyholder",
  ];
  if (!params.investorId || !params.investorId.trim()) {
    throw new Error("Missing investor account");
  }
  if (!params.dematId || !params.dematId.trim()) {
    throw new Error("Missing Demat account");
  }
  if (!validCategories.includes(params.category as ApplicationCategory)) {
    throw new Error(`Unknown application category: ${params.category}`);
  }
  assertSafePositiveInt(params.lots, "Lots");
  assertSafePositiveInt(params.pricePaisa, "Price");
}

export function getDiscountForCategory(ipo: IpoRecord, category: ApplicationCategory): Paisa {
  let discount = 0;
  if (category === "employee" && ipo.quotas.employee.enabled) {
    discount = ipo.quotas.employee.discountPerSharePaisa;
  } else if (category === "shareholder" && ipo.quotas.shareholder.enabled) {
    discount = ipo.quotas.shareholder.discountPerSharePaisa;
  } else if (category === "policyholder" && ipo.quotas.policyholder.enabled) {
    discount = ipo.quotas.policyholder.discountPerSharePaisa;
  }
  assertSafeNonNegativeInt(discount, "Discount per share");
  return discount;
}

export function calculateLotAmountPaisa(
  lots: number,
  lotSize: number,
  pricePerSharePaisa: Paisa,
  discountPerSharePaisa: Paisa = 0
): Paisa {
  assertSafePositiveInt(lots, "Lots");
  assertSafePositiveInt(lotSize, "Lot size");
  assertSafePositiveInt(pricePerSharePaisa, "Price per share");
  assertSafeNonNegativeInt(discountPerSharePaisa, "Discount per share");
  const netPrice = pricePerSharePaisa - discountPerSharePaisa;
  if (netPrice <= 0) {
    throw new Error("Net price after discount must be positive (discount cannot equal or exceed issue price)");
  }
  const shares = safeMultiply(lots, lotSize, "Shares applied");
  return safeMultiply(shares, netPrice, "Applied amount");
}

export function classifyMainboardAmount(amountPaisa: Paisa): "retail" | "snii" | "bnii" {
  assertSafePositiveInt(amountPaisa, "Application amount");
  if (amountPaisa <= LAKH_2) return "retail";
  if (amountPaisa <= LAKH_10) return "snii";
  return "bnii";
}

export function calculateMainboardBounds(upperBandPaisa: Paisa, lotSize: number): {
  lotValuePaisa: Paisa;
  retailMinLots: number;
  retailMaxLots: number;
  retailMaxAmountPaisa: Paisa;
  sniiMinLots: number;
  sniiMaxLots: number;
  sniiMinAmountPaisa: Paisa;
  sniiMaxAmountPaisa: Paisa;
  bniiMinLots: number;
  bniiMinAmountPaisa: Paisa;
} {
  assertSafePositiveInt(upperBandPaisa, "Upper price band");
  assertSafePositiveInt(lotSize, "Lot size");
  const lotValuePaisa = safeMultiply(upperBandPaisa, lotSize, "Mainboard lot value");
  const retailMaxLots = Math.floor(LAKH_2 / lotValuePaisa);
  const sniiMinLots = retailMaxLots + 1;
  const sniiMaxLots = Math.floor(LAKH_10 / lotValuePaisa);
  const bniiMinLots = sniiMaxLots + 1;
  return {
    lotValuePaisa,
    retailMinLots: 1,
    retailMaxLots,
    retailMaxAmountPaisa: safeMultiply(retailMaxLots, lotValuePaisa, "Retail max amount"),
    sniiMinLots,
    sniiMaxLots,
    sniiMinAmountPaisa: safeMultiply(sniiMinLots, lotValuePaisa, "sNII min amount"),
    sniiMaxAmountPaisa: safeMultiply(sniiMaxLots, lotValuePaisa, "sNII max amount"),
    bniiMinLots,
    bniiMinAmountPaisa: safeMultiply(bniiMinLots, lotValuePaisa, "bNII min amount"),
  };
}

export function calculateEmployeeMaxLots(
  upperBandPaisa: Paisa,
  lotSize: number,
  discountPerSharePaisa: Paisa,
  employeeCapPaisa: Paisa = LAKH_5
): {
  netPricePerSharePaisa: Paisa;
  lotValuePaisa: Paisa;
  maxLots: number;
  maxAmountPaisa: Paisa;
} {
  assertSafePositiveInt(upperBandPaisa, "Upper price band");
  assertSafePositiveInt(lotSize, "Lot size");
  assertSafeNonNegativeInt(discountPerSharePaisa, "Employee discount");
  assertSafePositiveInt(employeeCapPaisa, "Employee quota cap");
  const netPricePerSharePaisa = upperBandPaisa - discountPerSharePaisa;
  if (netPricePerSharePaisa <= 0) throw new Error("Discount exceeds or equals issue price");
  const lotValuePaisa = safeMultiply(netPricePerSharePaisa, lotSize, "Employee lot value");
  const maxLots = Math.floor(employeeCapPaisa / lotValuePaisa);
  return {
    netPricePerSharePaisa,
    lotValuePaisa,
    maxLots,
    maxAmountPaisa: safeMultiply(maxLots, lotValuePaisa, "Employee max amount"),
  };
}

export function calculateSmeBounds(
  upperBandPaisa: Paisa,
  lotSize: number,
  profile: RuleProfile
): {
  lotValuePaisa: Paisa;
  individualMinLots: number;
  individualAmountPaisa: Paisa;
  sniiMinLots: number | null;
  sniiMaxLots: number | null;
  bniiMinLots: number;
  bniiMinAmountPaisa: Paisa;
} {
  assertSafePositiveInt(upperBandPaisa, "Upper price band");
  assertSafePositiveInt(lotSize, "Lot size");
  const lotValuePaisa = safeMultiply(upperBandPaisa, lotSize, "SME lot value");
  const baseMinLots = profile.individual_lots ?? 2;
  assertSafePositiveInt(baseMinLots, "SME base minimum lots");
  const minExclusive = profile.individual_min_amount_exclusive ?? LAKH_2;
  assertSafeNonNegativeInt(minExclusive, "SME minimum amount threshold");

  // Direct arithmetic (O(1), impossible to infinite-loop) for smallest integer lots > minExclusive
  const minLotsForAmount = Math.floor(minExclusive / lotValuePaisa) + 1;
  const individualMinLots = Math.max(baseMinLots, minLotsForAmount);
  const individualAmountPaisa = safeMultiply(individualMinLots, lotValuePaisa, "SME individual amount");
  const niiSplit = profile.nii_split_amount ?? LAKH_10;
  const rawSniiMinLots = Math.max(profile.nii_min_lots ?? 3, individualMinLots + 1);
  const sniiMaxLots = Math.floor(niiSplit / lotValuePaisa);
  const hasSnii = rawSniiMinLots <= sniiMaxLots;
  const bniiMinLots = Math.max(rawSniiMinLots, sniiMaxLots + 1);

  return {
    lotValuePaisa,
    individualMinLots,
    individualAmountPaisa,
    sniiMinLots: hasSnii ? rawSniiMinLots : null,
    sniiMaxLots: hasSnii ? sniiMaxLots : null,
    bniiMinLots,
    bniiMinAmountPaisa: safeMultiply(bniiMinLots, lotValuePaisa, "SME bNII min amount"),
  };
}

export function classifySmeLots(
  lots: number,
  upperBandPaisa: Paisa,
  lotSize: number,
  profile: RuleProfile
): { ok: true; category: "sme_individual" | "snii" | "bnii"; amountPaisa: Paisa } | { ok: false; error: string } {
  assertSafePositiveInt(lots, "Lots");
  const bounds = calculateSmeBounds(upperBandPaisa, lotSize, profile);
  if (lots < bounds.individualMinLots) {
    return {
      ok: false,
      error: `SME minimum is ${bounds.individualMinLots} lots (> ${formatINR(profile.individual_min_amount_exclusive ?? LAKH_2)}) under rule ${profile.id}`,
    };
  }
  const amountPaisa = safeMultiply(lots, bounds.lotValuePaisa, "SME application amount");
  if (lots === bounds.individualMinLots) {
    return { ok: true, category: "sme_individual", amountPaisa };
  }
  const split = profile.nii_split_amount ?? LAKH_10;
  if (amountPaisa <= split) {
    return { ok: true, category: "snii", amountPaisa };
  }
  return { ok: true, category: "bnii", amountPaisa };
}

export function getCategoryLotRange(
  ipo: IpoRecord,
  category: ApplicationCategory
): { minLots: number; maxLots: number | null } {
  const profile = resolveRuleProfile(ipo.board, ipo.openDate, ipo.issuerRuleElection);
  if (ipo.board === "sme") {
    const b = calculateSmeBounds(ipo.upperBandPaisa, ipo.lotSize, profile);
    if (category === "sme_individual") {
      return { minLots: b.individualMinLots, maxLots: b.individualMinLots };
    }
    if (category === "snii") {
      return {
        minLots: b.sniiMinLots ?? b.bniiMinLots,
        maxLots: b.sniiMaxLots,
      };
    }
    if (category === "bnii") {
      return { minLots: b.bniiMinLots, maxLots: null };
    }
  } else {
    const b = calculateMainboardBounds(ipo.upperBandPaisa, ipo.lotSize);
    if (category === "retail") {
      return { minLots: 1, maxLots: Math.max(1, b.retailMaxLots) };
    }
    if (category === "snii") {
      return { minLots: b.sniiMinLots, maxLots: b.sniiMaxLots };
    }
    if (category === "bnii") {
      return { minLots: b.bniiMinLots, maxLots: null };
    }
  }

  // Reserved quotas (shareholder, employee, policyholder)
  if (category === "employee" || category === "shareholder" || category === "policyholder") {
    const quota = ipo.quotas[category];
    if (quota.enabled && quota.maxAmountPaisa > 0) {
      const netPrice = ipo.upperBandPaisa - quota.discountPerSharePaisa;
      if (netPrice > 0) {
        const lotVal = safeMultiply(netPrice, ipo.lotSize, "Reserved quota lot value");
        const maxLots = Math.floor(quota.maxAmountPaisa / lotVal);
        return { minLots: 1, maxLots: Math.max(1, maxLots) };
      }
    }
  }
  return { minLots: 1, maxLots: null };
}

export function defaultLotsForCategory(ipo: IpoRecord, category: ApplicationCategory): number {
  return getCategoryLotRange(ipo, category).minLots;
}

/**
 * Enforces board, category, lot count, amount thresholds, and reserved quota caps.
 * Called on BOTH createApplication() and submitApplication() (and draft lot updates).
 */
export function validateCategoryAndLotBounds(params: {
  ipo: IpoRecord;
  category: ApplicationCategory;
  lots: number;
  profile?: RuleProfile;
}): { appliedAmountPaisa: Paisa; discountPerSharePaisa: Paisa } {
  const { ipo, category, lots } = params;
  assertSafePositiveInt(lots, "Lots");
  validateIpoPricing(ipo.lowerBandPaisa, ipo.upperBandPaisa, ipo.lotSize);
  const profile = params.profile ?? resolveRuleProfile(ipo.board, ipo.openDate, ipo.issuerRuleElection);

  // Board-vs-category compatibility
  if (ipo.board === "mainboard" && category === "sme_individual") {
    throw new Error(`Category "sme_individual" is only valid on SME IPOs, not Mainboard IPO ${ipo.name}.`);
  }
  if (ipo.board === "sme" && category === "retail") {
    throw new Error(`Category "retail" is not valid on SME IPO ${ipo.name}; use "sme_individual", "snii", or "bnii".`);
  }

  const discountPerSharePaisa = getDiscountForCategory(ipo, category);
  const appliedAmountPaisa = calculateLotAmountPaisa(
    lots,
    ipo.lotSize,
    ipo.upperBandPaisa,
    discountPerSharePaisa
  );

  // Reserved quotas: verify enabled & maxAmountPaisa cap
  if (category === "employee" || category === "shareholder" || category === "policyholder") {
    const quota = ipo.quotas[category];
    if (!quota.enabled) {
      throw new Error(`${ipo.name} does not offer a ${category} quota.`);
    }
    if (quota.maxAmountPaisa > 0 && appliedAmountPaisa > quota.maxAmountPaisa) {
      throw new Error(
        `${category.charAt(0).toUpperCase() + category.slice(1)} application amount ${formatINR(
          appliedAmountPaisa
        )} (${lots} lots) exceeds the ${formatINR(quota.maxAmountPaisa)} cap for ${ipo.name}.`
      );
    }
    return { appliedAmountPaisa, discountPerSharePaisa };
  }

  // Mainboard bounds
  if (ipo.board === "mainboard") {
    const retailMax = profile.retail_max_amount ?? LAKH_2;
    const sniiMax = profile.snii_max_amount ?? LAKH_10;
    const actualClass = classifyMainboardAmount(appliedAmountPaisa);
    if (category === "retail" && actualClass !== "retail") {
      throw new Error(
        `Retail application amount ${formatINR(appliedAmountPaisa)} (${lots} lots) exceeds the ${formatINR(
          retailMax
        )} Retail cap; reduce lots or switch to ${actualClass.toUpperCase()}.`
      );
    }
    if (category === "snii" && actualClass !== "snii") {
      throw new Error(
        `sNII application amount ${formatINR(appliedAmountPaisa)} (${lots} lots) must be > ${formatINR(
          retailMax
        )} and <= ${formatINR(sniiMax)} (currently falls in ${actualClass.toUpperCase()}).`
      );
    }
    if (category === "bnii" && actualClass !== "bnii") {
      throw new Error(
        `bNII application amount ${formatINR(appliedAmountPaisa)} (${lots} lots) must exceed ${formatINR(
          sniiMax
        )} (currently falls in ${actualClass.toUpperCase()}).`
      );
    }
    return { appliedAmountPaisa, discountPerSharePaisa };
  }

  // SME bounds
  const smeCheck = classifySmeLots(lots, ipo.upperBandPaisa, ipo.lotSize, profile);
  if (!smeCheck.ok) {
    throw new Error(smeCheck.error);
  }
  if (smeCheck.category !== category) {
    throw new Error(
      `SME ${lots} lots (${formatINR(appliedAmountPaisa)}) classifies as ${smeCheck.category.toUpperCase()}, not ${category.toUpperCase()} under ${profile.id}.`
    );
  }
  return { appliedAmountPaisa, discountPerSharePaisa };
}

// ---------------------------------------------------------------------------
// 3. Entity Eligibility & Duplicate-Application Policy
// ---------------------------------------------------------------------------

export function isEntityEligibleForCategory(
  entityType: InvestorEntityType,
  category: ApplicationCategory
): { eligible: boolean; reason?: string } {
  if (category === "employee" && entityType !== "individual") {
    return {
      eligible: false,
      reason: `Only Individual investors can apply in Employee quota (${entityType} is ineligible).`,
    };
  }
  if (
    (category === "retail" || category === "sme_individual") &&
    (entityType === "partnership" || entityType === "corporate" || entityType === "trust")
  ) {
    return {
      eligible: false,
      reason: `${entityType.charAt(0).toUpperCase() + entityType.slice(1)} entities cannot apply in Retail / Individual category; use sNII or bNII.`,
    };
  }
  return { eligible: true };
}

export interface DuplicateCheckResult {
  allowed: boolean;
  plainMessage?: string;
  ruleCode?: string;
  conflictingApplicationId?: string;
}

const MAIN_EXCLUSIVE_SET = new Set<ApplicationCategory>(["retail", "snii", "bnii", "sme_individual"]);
const RESERVED_SET = new Set<ApplicationCategory>(["shareholder", "employee", "policyholder"]);

function isQuotaCombinableWithMain(ipo: IpoRecord, cat: ApplicationCategory): boolean {
  if (cat === "shareholder") return ipo.quotas.shareholder.combinableWithMain;
  if (cat === "employee") return ipo.quotas.employee.combinableWithMain;
  if (cat === "policyholder") return ipo.quotas.policyholder.combinableWithMain;
  return true;
}

export function checkDuplicateAndEligibility(params: {
  ipo: IpoRecord;
  investor: InvestorAccount;
  category: ApplicationCategory;
  existingApplications: ApplicationRecord[];
  inactiveApplicationIds?: Set<string>;
  excludeApplicationId?: string;
}): DuplicateCheckResult {
  const { ipo, investor, category, existingApplications, inactiveApplicationIds, excludeApplicationId } = params;
  const policyId = ipo.duplicatePolicy.policyId;

  // 1. Entity type check
  const ent = isEntityEligibleForCategory(investor.entityType, category);
  if (!ent.eligible) {
    return {
      allowed: false,
      plainMessage: ent.reason,
      ruleCode: `${policyId}/ENTITY-INELIGIBLE`,
    };
  }

  // 2. Quota offered check
  if (category === "shareholder" && !ipo.quotas.shareholder.enabled) {
    return {
      allowed: false,
      plainMessage: `${ipo.name} does not offer a Shareholder quota.`,
      ruleCode: `${policyId}/QUOTA-NOT-OFFERED`,
    };
  }
  if (category === "employee" && !ipo.quotas.employee.enabled) {
    return {
      allowed: false,
      plainMessage: `${ipo.name} does not offer an Employee quota.`,
      ruleCode: `${policyId}/QUOTA-NOT-OFFERED`,
    };
  }
  if (category === "policyholder" && !ipo.quotas.policyholder.enabled) {
    return {
      allowed: false,
      plainMessage: `${ipo.name} does not offer a Policyholder quota.`,
      ruleCode: `${policyId}/QUOTA-NOT-OFFERED`,
    };
  }

  // Active apps on the SAME IPO with the SAME PAN (excluding cancelled, mandate-failed, plan-cancelled, and self)
  const samePanApps = existingApplications.filter(
    (a) =>
      a.ipoId === ipo.id &&
      a.id !== excludeApplicationId &&
      a.snapshot.panHash === investor.panHash &&
      !a.cancelledPostBlock &&
      !(inactiveApplicationIds?.has(a.id))
  );

  for (const existing of samePanApps) {
    // 3. Same category duplicate (across Demat accounts of the same PAN)
    if (existing.category === category) {
      return {
        allowed: false,
        plainMessage: `Already applied in ${category.toUpperCase()} for this PAN (even on another Demat account).`,
        ruleCode: `${policyId}/SAME-CATEGORY`,
        conflictingApplicationId: existing.id,
      };
    }

    // 4. Mainboard / SME mutual exclusion (Retail vs sNII vs bNII)
    if (MAIN_EXCLUSIVE_SET.has(existing.category) && MAIN_EXCLUSIVE_SET.has(category)) {
      return {
        allowed: false,
        plainMessage: `Only one of Retail, sNII, or bNII is allowed per PAN on the same IPO (already has ${existing.category.toUpperCase()}).`,
        ruleCode: `${policyId}/MAIN-EXCLUSIVE`,
        conflictingApplicationId: existing.id,
      };
    }

    // 5. IPO-specific reserved combinability policy
    const pairDisallowed = (ipo.duplicatePolicy.disallowCombinations ?? []).some(
      ([a, b]) =>
        (a === existing.category && b === category) || (b === existing.category && a === category)
    );
    if (pairDisallowed) {
      return {
        allowed: false,
        plainMessage: `This IPO's rules do not allow combining ${category} with ${existing.category} on the same PAN.`,
        ruleCode: `${policyId}/RESERVED-NOT-COMBINABLE`,
        conflictingApplicationId: existing.id,
      };
    }

    const isReservedAndMain =
      (MAIN_EXCLUSIVE_SET.has(existing.category) && RESERVED_SET.has(category)) ||
      (RESERVED_SET.has(existing.category) && MAIN_EXCLUSIVE_SET.has(category));

    if (isReservedAndMain) {
      const reservedCat = RESERVED_SET.has(category) ? category : existing.category;
      if (!ipo.duplicatePolicy.allowReservedWithMain || !isQuotaCombinableWithMain(ipo, reservedCat)) {
        return {
          allowed: false,
          plainMessage: `This IPO does not allow combining the ${reservedCat} quota with a main category (${
            reservedCat === category ? existing.category : category
          }).`,
          ruleCode: `${policyId}/RESERVED-NOT-COMBINABLE`,
          conflictingApplicationId: existing.id,
        };
      }
    }

    if (
      !ipo.duplicatePolicy.allowMultipleReserved &&
      RESERVED_SET.has(existing.category) &&
      RESERVED_SET.has(category)
    ) {
      return {
        allowed: false,
        plainMessage: `This IPO allows only one reserved quota per PAN (already has ${existing.category}).`,
        ruleCode: `${policyId}/MULTI-RESERVED-BLOCKED`,
        conflictingApplicationId: existing.id,
      };
    }
  }

  return { allowed: true };
}

// ---------------------------------------------------------------------------
// 4. Final Issue Price Override & Expected Debit/Release Calculation
// ---------------------------------------------------------------------------

export function getEffectiveIssuePricePaisa(ipo: IpoRecord): Paisa {
  return ipo.finalIssuePricePaisa ?? ipo.upperBandPaisa;
}

export function computeExpectedSettlement(params: {
  confirmedBlockedPaisa: Paisa;
  allottedShares: number;
  effectiveIssuePricePaisa: Paisa;
  discountPerSharePaisa: Paisa;
}): {
  expectedDebitPaisa: Paisa;
  expectedReleasePaisa: Paisa;
  exceedsBlocked: boolean;
} {
  const { confirmedBlockedPaisa, allottedShares, effectiveIssuePricePaisa, discountPerSharePaisa } =
    params;
  assertSafeNonNegativeInt(confirmedBlockedPaisa, "Confirmed blocked amount");
  assertSafeNonNegativeInt(allottedShares, "Allotted shares");
  assertSafePositiveInt(effectiveIssuePricePaisa, "Effective issue price");
  assertSafeNonNegativeInt(discountPerSharePaisa, "Discount per share");

  if (discountPerSharePaisa >= effectiveIssuePricePaisa) {
    throw new Error(
      `Discount (${formatINR(discountPerSharePaisa)}) cannot equal or exceed effective issue price (${formatINR(
        effectiveIssuePricePaisa
      )})`
    );
  }

  if (confirmedBlockedPaisa === 0) {
    return { expectedDebitPaisa: 0, expectedReleasePaisa: 0, exceedsBlocked: false };
  }

  const netFinalPrice = effectiveIssuePricePaisa - discountPerSharePaisa;
  const rawExpectedDebit = safeMultiply(allottedShares, netFinalPrice, "Expected debit");
  if (rawExpectedDebit > confirmedBlockedPaisa) {
    return {
      expectedDebitPaisa: rawExpectedDebit,
      expectedReleasePaisa: 0,
      exceedsBlocked: true,
    };
  }
  return {
    expectedDebitPaisa: rawExpectedDebit,
    expectedReleasePaisa: confirmedBlockedPaisa - rawExpectedDebit,
    exceedsBlocked: false,
  };
}

// ---------------------------------------------------------------------------
// 5. Worker Decimal-Safe Share Parser & Error Handling
// ---------------------------------------------------------------------------

export function parseWorkerShareCount(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = String(raw).trim().replace(/,/g, "");
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const [intPart, fracPart] = cleaned.split(".");
  if (fracPart && !/^0+$/.test(fracPart)) {
    // Non-zero fractional shares are invalid in Indian IPO allotments
    return null;
  }
  const value = Number.parseInt(intPart, 10);
  if (!Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

export function interpretWorkerResponse(response: {
  httpStatus?: number;
  timedOut?: boolean;
  captchaRequired?: boolean;
  panMismatch?: boolean;
  noRecordFound?: boolean;
  rawAllottedShares?: string | number | null;
  appliedShares?: number;
}): WorkerParseResult {
  if (response.timedOut) {
    return {
      status: "error_unavailable",
      allottedShares: 0,
      errorClass: "timeout",
      note: "Registrar timed out — status kept as unavailable (never marked Not Allotted).",
    };
  }
  if (response.httpStatus && response.httpStatus !== 200) {
    return {
      status: "error_unavailable",
      allottedShares: 0,
      errorClass: `http_${response.httpStatus}`,
      note: `Registrar returned HTTP ${response.httpStatus} — retry later.`,
    };
  }
  if (response.panMismatch) {
    return {
      status: "error_unavailable",
      allottedShares: 0,
      errorClass: "response_mismatch",
      note: "Registrar response did not match application metadata.",
    };
  }
  if (response.captchaRequired) {
    return {
      status: "verification_required",
      allottedShares: 0,
      errorClass: "captcha_required",
      note: "Registrar requires CAPTCHA — check manually on registrar site.",
    };
  }
  if (response.noRecordFound) {
    return {
      status: "verification_required",
      allottedShares: 0,
      errorClass: "no_record",
      note: "No record returned by registrar — verify PAN/application number manually.",
    };
  }

  const parsed = parseWorkerShareCount(response.rawAllottedShares);
  if (parsed === null) {
    return {
      status: "error_unavailable",
      allottedShares: 0,
      errorClass: "unparseable_shares",
      note: `Could not parse share count "${String(response.rawAllottedShares)}".`,
    };
  }
  if (response.appliedShares !== undefined && parsed > response.appliedShares) {
    return {
      status: "error_unavailable",
      allottedShares: 0,
      errorClass: "shares_exceed_applied",
      note: `Registrar reported ${parsed} shares, exceeding ${response.appliedShares} applied shares — flagged as unavailable.`,
    };
  }
  if (parsed === 0) {
    return {
      status: "not_allotted",
      allottedShares: 0,
      note: "Registrar explicitly confirmed 0 shares allotted.",
    };
  }
  if (response.appliedShares !== undefined && parsed < response.appliedShares) {
    return {
      status: "partial",
      allottedShares: parsed,
      note: `Partially allotted ${parsed} of ${response.appliedShares} shares.`,
    };
  }
  return {
    status: "allotted",
    allottedShares: parsed,
    note: `Allotted ${parsed} shares.`,
  };
}
