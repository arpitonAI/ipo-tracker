// Pure TypeScript Domain Types for IPO Application & Capital Management System
// All monetary values are integer paisa (₹1 = 100 paisa). Never use floating point for money.

export type Paisa = number;

export const PAISA_PER_RUPEE = 100;
export const LAKH_1: Paisa = 1_00_000 * PAISA_PER_RUPEE;
export const LAKH_2: Paisa = 2_00_000 * PAISA_PER_RUPEE;
export const LAKH_5: Paisa = 5_00_000 * PAISA_PER_RUPEE;
export const LAKH_10: Paisa = 10_00_000 * PAISA_PER_RUPEE;

export function assertSafeNonNegativeInt(value: number, label: string): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a safe non-negative integer (got ${String(value)})`);
  }
}

export function assertSafePositiveInt(value: number, label: string): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a safe positive integer (got ${String(value)})`);
  }
}

export function safeMultiply(a: number, b: number, label: string): number {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) {
    throw new Error(`${label} operands must be safe integers`);
  }
  const product = a * b;
  if (!Number.isSafeInteger(product)) {
    throw new Error(`${label} exceeds Number.MAX_SAFE_INTEGER`);
  }
  return product;
}

export function rs(rupees: number): Paisa {
  if (typeof rupees !== "number" || !Number.isFinite(rupees)) {
    throw new Error("Amount must be a finite number");
  }
  const paisa = Math.round(rupees * PAISA_PER_RUPEE);
  if (!Number.isSafeInteger(paisa)) {
    throw new Error("Amount exceeds safe integer paisa range");
  }
  return paisa;
}

/**
 * Parses human-entered INR text (e.g. "1,48,800", "₹15,000.50", " 20000 ")
 * into exact integer paisa without floating-point drift. Returns null if invalid.
 */
export function parseRupeeInputToPaisa(raw: string): Paisa | null {
  const cleaned = raw.replace(/[₹,\s]/g, "").trim();
  if (!cleaned || !/^\d+(?:\.\d{1,2})?$/.test(cleaned)) {
    return null;
  }
  const [intPart, decPart = ""] = cleaned.split(".");
  const rupees = Number(intPart);
  const paise = Number(decPart.padEnd(2, "0"));
  if (!Number.isSafeInteger(rupees) || !Number.isSafeInteger(paise)) {
    return null;
  }
  const total = rupees * PAISA_PER_RUPEE + paise;
  if (!Number.isSafeInteger(total)) {
    return null;
  }
  return total;
}

export function formatINR(paisa: Paisa): string {
  const negative = paisa < 0;
  const abs = Math.abs(Math.round(paisa));
  const rupees = Math.floor(abs / 100);
  const rem = abs % 100;
  const s = rupees.toString();
  let formatted: string;
  if (s.length <= 3) {
    formatted = s;
  } else {
    const last3 = s.slice(-3);
    const rest = s.slice(0, -3);
    formatted = rest.replace(/\B(?=(\d{2})+(?!\d))/g, ",") + "," + last3;
  }
  const suffix = rem > 0 ? `.${rem.toString().padStart(2, "0")}` : "";
  return `${negative ? "-" : ""}₹${formatted}${suffix}`;
}

export type BoardType = "mainboard" | "sme";

export type RuleProfileStatus =
  | "draft"
  | "verified"
  | "active"
  | "pending_notification"
  | "superseded";

export type TransitionCondition =
  | { type: "issue_opens_on_or_after"; date: string }
  | { type: "never_until_notified" }
  | {
      type: "transition_window_issuer_election";
      window_from: string;
      mandatory_from: string;
      election_field: "issuer_rule_election";
    };

export interface RuleProfile {
  id: string;
  board: BoardType;
  version: number;
  status: RuleProfileStatus;
  announcement_date: string;
  gazette_or_circular_date: string | null;
  effective_from: string | null;
  transition_condition: TransitionCondition;
  source_citation: string;
  // Mainboard thresholds
  retail_max_amount?: Paisa;
  snii_max_amount?: Paisa;
  // SME thresholds
  individual_lots?: number;
  individual_min_amount_exclusive?: Paisa;
  nii_min_lots?: number;
  nii_split_amount?: Paisa;
  // Pending framework metadata (informational only; never active)
  min_application_amount?: Paisa;
  framework_lots?: number;
  framework_lot_value?: Paisa;
}

export type InvestorEntityType = "individual" | "huf" | "partnership" | "trust" | "corporate";

export type ApplicationCategory =
  | "retail"
  | "snii"
  | "bnii"
  | "sme_individual"
  | "shareholder"
  | "employee"
  | "policyholder";

export interface DematAccount {
  id: string;
  broker: string;
  maskedDemat: string; // e.g. "IN300214-XXXX4821"
  isPrimary: boolean;
}

export interface BankAccount {
  id: string;
  bankName: string;
  maskedAccount: string; // e.g. "XXXX8821"
  asbaSupported: boolean;
  upiSupported: boolean;
}

export interface InvestorAccount {
  id: string;
  fullName: string; // Always displayed in full, sorted A-Z
  entityType: InvestorEntityType;
  maskedPan: string; // Fictional masked PAN e.g. "XXXXX4821K"
  panHash: string; // Synthetic key for duplicate-PAN checking (never real PAN)
  demats: DematAccount[];
  banks: BankAccount[];
  defaultBankId: string;
  defaultDematId: string;
  eligibleShareholderIpos?: string[];
  eligibleEmployeeIpos?: string[];
  eligiblePolicyholderIpos?: string[];
}

export interface QuotaConfig {
  enabled: boolean;
  maxAmountPaisa: Paisa;
  discountPerSharePaisa: Paisa;
  combinableWithMain: boolean;
}

export interface DuplicatePolicy {
  policyId: string;
  allowReservedWithMain: boolean;
  allowMultipleReserved: boolean;
  disallowCombinations?: Array<[ApplicationCategory, ApplicationCategory]>;
}

export type TimelineStatus = "estimated" | "verified" | "revised";

export interface TimelineHistoryEntry {
  id: string;
  ipoId: string;
  changedAt: string;
  previousAllotmentDate: string;
  newAllotmentDate: string;
  previousUnlockDatetime: string;
  newUnlockDatetime: string;
  reason: string;
  source: string;
  timelineVersion?: number;
}

export type IpoWorkflowStatus =
  | "open"
  | "allotment_announced"
  | "post_unlock"
  | "closed"
  | "withdrawn";

export interface IpoRecord {
  id: string;
  liveId?: string;
  name: string;
  board: BoardType;
  status: IpoWorkflowStatus;
  openDate: string; // YYYY-MM-DD
  closeDate: string; // YYYY-MM-DD
  allotmentDate: string; // YYYY-MM-DD
  asbaUnlockDatetime: string; // ISO-8601 with explicit timezone offset (+05:30 IST or Z)
  listingDate: string;
  timelineSource: string;
  timelineVerifiedAt: string;
  timelineStatus: TimelineStatus;
  timelineTimezone: "Asia/Kolkata";
  timelineVersion?: number;
  lowerBandPaisa: Paisa;
  upperBandPaisa: Paisa;
  finalIssuePricePaisa: Paisa | null; // null until overridden; never mutates immutable snapshots
  finalPriceOverrideNote?: string;
  lotSize: number;
  registrar: string;
  issuerRuleElection?: "old" | "revised" | "pending_2026_12";
  quotas: {
    shareholder: QuotaConfig;
    employee: QuotaConfig;
    policyholder: QuotaConfig;
  };
  duplicatePolicy: DuplicatePolicy;
  registrarOverride?: IpoRegistrarOverride;
  issueWithdrawn?: boolean;
}

export type SupportedRegistrar = "mufg" | "kfintech" | "bigshare";

export interface IpoRegistrarOverride {
  registrar: SupportedRegistrar;
  companyId: string;
  companyName: string;
  ipoIdentity: string;
  source: "auto" | "manual";
}

export interface PanVault {
  v: 1;
  pans: Record<string, string>;
}

export interface ImmutableApplicationSnapshot {
  applicationId: string;
  ipoId: string;
  ipoName: string;
  board: BoardType;
  ruleProfileId: string;
  ruleProfileVersion: number;
  investorId: string;
  investorFullName: string;
  entityType: InvestorEntityType;
  panHash: string;
  maskedPan: string;
  dematId: string;
  maskedDemat: string;
  bankId: string;
  bankName: string;
  maskedBankAccount: string;
  category: ApplicationCategory;
  lots: number;
  sharesApplied: number;
  bidPricePerSharePaisa: Paisa;
  discountPerSharePaisa: Paisa;
  netBidPricePerSharePaisa: Paisa;
  appliedAmountPaisa: Paisa;
  submittedAt: string;
}

export type AllotmentStatus =
  | "not_checked"
  | "checking"
  | "allotted"
  | "partial"
  | "not_allotted"
  | "verification_required"
  | "error_unavailable";

export type AllotmentProvenance = "registrar_verified" | "manual_confirmed" | "worker_error";

export interface AllotmentCheckRecord {
  checkId: string;
  applicationId: string;
  checkedAt: string;
  status: AllotmentStatus;
  allottedShares: number;
  provenance: AllotmentProvenance;
  errorClass?: string;
  rawNote?: string;
  overriddenByManual?: boolean;
  /** Mandatory caller-supplied allotment idempotency key (Pass 3). Absent only on legacy pre-Pass-3 backups. */
  idempotencyKey?: string;
  /** Canonical check payload fingerprint used for idempotent-retry comparison (Pass 3). */
  idempotencyFingerprint?: string;
}

export type ApplicationLifecycleEventType =
  | "APPLICATION_PLANNED"
  | "APPLICATION_UPDATED"
  | "APPLICATION_SUBMITTED"
  | "APPLICATION_CANCELLED"
  | "ALLOTMENT_CHECKED"
  | "CONFLICT_DETECTED"
  | "CONFLICT_RESOLVED";

export interface ApplicationEvent {
  eventId: string;
  applicationId: string;
  type: ApplicationLifecycleEventType;
  timestamp: string;
  revision: number;
  deviceId?: string;
  payload: Record<string, unknown>;
}

export type CapitalEventType =
  | "PLAN_CONFIRMED"
  | "PLAN_CANCELLED"
  | "BLOCK_CONFIRMED"
  | "MANDATE_FAILED"
  | "ALLOTMENT_RESULT"
  | "BID_CANCELLED_POST_BLOCK"
  | "IPO_WITHDRAWN"
  | "TIMELINE_SETTLEMENT_ESTIMATED"
  | "ALLOTMENT_DEBIT_CONFIRMED"
  | "RELEASE_CONFIRMED"
  | "REFUND_CONFIRMED"
  | "BANK_EXCEPTION_FLAGGED"
  | "BANK_EXCEPTION_CLEARED"
  | "EVENT_REVERSED";

export type SettlementProvenance =
  | "none"
  | "timeline_auto"
  | "bank_confirmed_manual"
  | "bank_exception_flagged";

export interface CapitalEvent {
  eventId: string;
  idempotencyKey: string;
  applicationId: string;
  ipoId: string;
  investorId: string;
  type: CapitalEventType;
  amountPaisa: Paisa;
  bankTransactionDate: string; // YYYY-MM-DD (used for chronological display)
  serverReceivedAt: string; // ISO-8601 (used with eventId for immutable audit ordering)
  evidenceReference?: string;
  allotmentCheckId?: string;
  expectedDebitPaisa?: Paisa;
  expectedReleasePaisa?: Paisa;
  reversesEventId?: string;
  refundsDebitEventId?: string;
  exceptionLeg?: "debit" | "release" | "both";
  exceptionReason?: string;
  timelineVersion?: number;
  timelineUnlockDatetime?: string;
  timelineSource?: string;
  note?: string;
}

export type ReconciliationStatus =
  | "PLANNED_ONLY"
  | "MANDATE_FAILED"
  | "BLOCKED_ACTIVE"
  | "AWAITING_ALLOTMENT_RESULT"
  | "AWAITING_BANK_DEBIT"
  | "AWAITING_BANK_RELEASE"
  | "AUTO_SETTLED_TIMELINE"
  | "MATCHED"
  | "UNDER_DEBITED"
  | "DEBIT_MISMATCH"
  | "RELEASE_MISMATCH"
  | "PARTIALLY_REFUNDED"
  | "BANK_EXCEPTION_FLAGGED"
  | "REFUNDED";

export interface CapitalPosition {
  applicationId: string;
  ipoId: string;
  investorId: string;
  // Separate operational vs financial denominators (ChatGPT Edit 2)
  appliedAmountPaisa: Paisa;
  plannedAmountPaisa: Paisa;
  confirmedBlockedPaisa: Paisa;
  // Expected values from authoritative allotment result / final price / discount
  expectedDebitPaisa: Paisa;
  expectedReleasePaisa: Paisa;
  // Bank-confirmed actual movements
  bankConfirmedDebitedPaisa: Paisa;
  bankConfirmedReleasedPaisa: Paisa;
  bankConfirmedRefundedPaisa: Paisa;
  // Timeline auto-settled (expected/estimated, distinct from bank-confirmed)
  timelineAutoDebitedPaisa: Paisa;
  timelineAutoReleasedPaisa: Paisa;
  // Combined display totals (bank-confirmed + non-overlapping timeline auto-settled)
  effectiveDebitedPaisa: Paisa;
  effectiveReleasedPaisa: Paisa;
  // Pending confirmation (strictly blocked - bankConfirmedDebited - bankConfirmedReleased, floored at 0)
  pendingBankConfirmationPaisa: Paisa; // raw remaining against bank-confirmed only
  pendingEffectivePaisa: Paisa; // remaining after timeline auto-settlement
  // State & provenance
  state:
    | "PLANNED"
    | "MANDATE_FAILED"
    | "CONFIRMED_BLOCKED"
    | "PENDING_CONFIRMATION"
    | "AUTO_SETTLED_TIMELINE"
    | "SETTLED"
    | "EXCEPTION";
  reconciliationStatus: ReconciliationStatus;
  debitProvenance: SettlementProvenance;
  releaseProvenance: SettlementProvenance;
  hasBankException: boolean;
  exceptionReason?: string;
  exceptionLeg?: "debit" | "release" | "both";
  autoClosed: boolean;
}

export interface ApplicationRecord {
  id: string;
  ipoId: string;
  investorId: string;
  dematId: string;
  bankId: string;
  category: ApplicationCategory;
  lots: number;
  revision: number;
  submitted: boolean;
  snapshot: ImmutableApplicationSnapshot;
  allotmentStatus: AllotmentStatus;
  allottedShares: number;
  allotmentCheckId?: string;
  allotmentProvenance?: AllotmentProvenance;
  latestCheckStatus?: AllotmentStatus;
  latestCheckErrorClass?: string;
  hasUnresolvedLatestCheck?: boolean;
  cancelledPostBlock?: boolean;
  pendingConflict?: {
    deviceId: string;
    staleRevision: number;
    proposedChanges: Record<string, unknown>;
    status: "awaiting_user_resolution";
  };
}

export interface WorkerParseResult {
  status: AllotmentStatus;
  allottedShares: number;
  errorClass?: string;
  note: string;
}

// Full prototype state snapshot used by the encrypted (WebCrypto AES-256-GCM) backup.
export interface EngineStateSnapshot {
  schema: "ipo-tracker-prototype-state-v1";
  ipos: IpoRecord[];
  investors: InvestorAccount[];
  applications: ApplicationRecord[];
  capitalEvents: CapitalEvent[];
  applicationEvents: ApplicationEvent[];
  allotmentChecks: AllotmentCheckRecord[];
  timelineHistory: TimelineHistoryEntry[];
  allotmentIdempotency?: Array<[string, { checkId: string; fingerprint: string }]>;
  panVault?: PanVault;
  eventSeq: number;
}
