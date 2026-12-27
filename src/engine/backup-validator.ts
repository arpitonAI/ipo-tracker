// Strict backup & sync snapshot validator (acyclic: imports only types, rules, ledger-rules).
// Validates every collection, cross-reference, sequence number, idempotency key, quota discount bound,
// and replays all capital events through assertRestoredLedgerObeysEngineRules().

import type {
  AllotmentCheckRecord,
  ApplicationEvent,
  ApplicationRecord,
  CapitalEvent,
  EngineStateSnapshot,
  InvestorAccount,
  IpoRecord,
  TimelineHistoryEntry,
} from "./types";
import {
  assertRestoredLedgerObeysEngineRules,
  getMaxEnabledQuotaDiscountPaisa,
} from "./ledger-rules";
import { validateIsoWithTimezone } from "./rules";
import { panMatchesInvestor, PAN_REGEX } from "./hash";

export const SNAPSHOT_SCHEMA = "ipo-tracker-prototype-state-v1";

// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;

function fail(msg: string): never {
  throw new Error(`Backup validation failed: ${msg}`);
}

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function reqString(o: Obj, k: string, where: string): string {
  const v = o[k];
  if (typeof v !== "string" || v.trim().length === 0) fail(`${where}: "${k}" must be a non-empty string.`);
  return v as string;
}

function optString(o: Obj, k: string, where: string): void {
  if (o[k] !== undefined && typeof o[k] !== "string") fail(`${where}: "${k}" must be a string when present.`);
}

function nonNegInt(o: Obj, k: string, where: string): number {
  const v = o[k];
  if (typeof v !== "number" || !Number.isSafeInteger(v) || (v as number) < 0) {
    fail(`${where}: "${k}" must be a safe non-negative integer (got ${String(v)}).`);
  }
  return v as number;
}

function optNonNegInt(o: Obj, k: string, where: string): void {
  if (o[k] !== undefined) nonNegInt(o, k, where);
}

function posInt(o: Obj, k: string, where: string): number {
  const v = o[k];
  if (typeof v !== "number" || !Number.isSafeInteger(v) || (v as number) <= 0) {
    fail(`${where}: "${k}" must be a safe positive integer (got ${String(v)}).`);
  }
  return v as number;
}

function oneOf(o: Obj, k: string, allowed: readonly string[], where: string): string {
  const v = o[k];
  if (typeof v !== "string" || !allowed.includes(v)) {
    fail(`${where}: "${k}" has invalid value ${JSON.stringify(v)}.`);
  }
  return v as string;
}

function bool(o: Obj, k: string, where: string): boolean {
  if (typeof o[k] !== "boolean") fail(`${where}: "${k}" must be a boolean.`);
  return o[k] as boolean;
}

function uniqueIds(list: unknown[], key: string, label: string): Map<string, Obj> {
  const map = new Map<string, Obj>();
  list.forEach((item, idx) => {
    if (!isObj(item)) fail(`${label} #${idx + 1} is not an object.`);
    const id = reqString(item, key, `${label} #${idx + 1}`);
    if (map.has(id)) fail(`duplicate ${label} id "${id}".`);
    map.set(id, item);
  });
  return map;
}

const ENTITY_TYPES = ["individual", "huf", "partnership", "trust", "corporate"] as const;
const BOARDS = ["mainboard", "sme"] as const;
const IPO_STATUSES = ["open", "allotment_announced", "post_unlock", "closed", "withdrawn"] as const;
const TIMELINE_STATUSES = ["estimated", "verified", "revised"] as const;
const CATEGORIES = ["retail", "snii", "bnii", "sme_individual", "shareholder", "employee", "policyholder"] as const;
const ALLOTMENT_STATUSES = [
  "not_checked",
  "checking",
  "allotted",
  "partial",
  "not_allotted",
  "verification_required",
  "error_unavailable",
] as const;
const PROVENANCES = ["registrar_verified", "manual_confirmed", "worker_error"] as const;
const APP_EVENT_TYPES = [
  "APPLICATION_PLANNED",
  "APPLICATION_UPDATED",
  "APPLICATION_SUBMITTED",
  "APPLICATION_CANCELLED",
  "ALLOTMENT_CHECKED",
  "CONFLICT_DETECTED",
  "CONFLICT_RESOLVED",
] as const;
const CAPITAL_EVENT_TYPES = [
  "PLAN_CONFIRMED",
  "PLAN_CANCELLED",
  "BLOCK_CONFIRMED",
  "MANDATE_FAILED",
  "ALLOTMENT_RESULT",
  "BID_CANCELLED_POST_BLOCK",
  "IPO_WITHDRAWN",
  "TIMELINE_SETTLEMENT_ESTIMATED",
  "ALLOTMENT_DEBIT_CONFIRMED",
  "RELEASE_CONFIRMED",
  "REFUND_CONFIRMED",
  "BANK_EXCEPTION_FLAGGED",
  "BANK_EXCEPTION_CLEARED",
  "EVENT_REVERSED",
] as const;
const AUTHORITATIVE = new Set(["allotted", "partial", "not_allotted"]);

/** Sequence number of an engine-generated id such as "EV-0042"; null for caller-supplied ids. */
function seqOf(id: string, prefix: string): number | null {
  const m = new RegExp(`^${prefix}-(\\d+)$`).exec(id);
  return m ? Number(m[1]) : null;
}

function checkShareInvariant(status: string, shares: number, applied: number, where: string): void {
  if (shares > applied) fail(`${where}: allottedShares (${shares}) exceeds shares applied (${applied}).`);
  if (status === "allotted" && (shares <= 0 || shares !== applied)) {
    fail(`${where}: "allotted" requires allottedShares === shares applied (${applied}).`);
  }
  if (status === "partial" && (shares <= 0 || shares >= applied)) {
    fail(`${where}: "partial" requires 0 < allottedShares < ${applied}.`);
  }
  if (status === "not_allotted" && shares !== 0) fail(`${where}: "not_allotted" requires 0 allottedShares.`);
  if (!AUTHORITATIVE.has(status) && shares !== 0) fail(`${where}: "${status}" requires 0 allottedShares.`);
}

export interface ValidatedBackupSnapshot extends EngineStateSnapshot {
  allotmentIdempotency: Array<[string, { checkId: string; fingerprint: string }]>;
}

/**
 * Pure, comprehensive runtime validation of a decrypted backup payload.
 * Never mutates its input. Returns a deep clone with submitted application snapshots
 * re-frozen and the allotment idempotency index rebuilt and verified.
 */
export function validateBackupSnapshot(raw: unknown): ValidatedBackupSnapshot {
  if (!isObj(raw)) fail("payload is not an object.");
  if (raw.schema !== SNAPSHOT_SCHEMA) {
    throw new Error("Backup payload is not a valid IPO Tracker prototype state.");
  }
  for (const k of ["ipos", "investors", "applications", "capitalEvents", "applicationEvents", "allotmentChecks", "timelineHistory"]) {
    if (!Array.isArray(raw[k])) fail(`payload is missing array "${k}".`);
  }
  const eventSeq = posInt(raw, "eventSeq", "payload");

  // ---- Investors ----
  const investors = uniqueIds(raw.investors as unknown[], "id", "investor");
  for (const [id, inv] of investors) {
    const w = `investor ${id}`;
    reqString(inv, "fullName", w);
    oneOf(inv, "entityType", ENTITY_TYPES, w);
    reqString(inv, "maskedPan", w);
    reqString(inv, "panHash", w);
    if (!Array.isArray(inv.demats) || inv.demats.length === 0) fail(`${w}: "demats" must be a non-empty array.`);
    if (!Array.isArray(inv.banks) || inv.banks.length === 0) fail(`${w}: "banks" must be a non-empty array.`);
    const dematIds = new Set<string>();
    (inv.demats as unknown[]).forEach((d, i) => {
      if (!isObj(d)) fail(`${w}: demat #${i + 1} is not an object.`);
      const did = reqString(d, "id", `${w} demat #${i + 1}`);
      if (dematIds.has(did)) fail(`${w}: duplicate demat id "${did}".`);
      dematIds.add(did);
      reqString(d, "broker", `${w} demat ${did}`);
      reqString(d, "maskedDemat", `${w} demat ${did}`);
      bool(d, "isPrimary", `${w} demat ${did}`);
    });
    const bankIds = new Set<string>();
    (inv.banks as unknown[]).forEach((b, i) => {
      if (!isObj(b)) fail(`${w}: bank #${i + 1} is not an object.`);
      const bid = reqString(b, "id", `${w} bank #${i + 1}`);
      if (bankIds.has(bid)) fail(`${w}: duplicate bank id "${bid}".`);
      bankIds.add(bid);
      reqString(b, "bankName", `${w} bank ${bid}`);
      reqString(b, "maskedAccount", `${w} bank ${bid}`);
      bool(b, "asbaSupported", `${w} bank ${bid}`);
      bool(b, "upiSupported", `${w} bank ${bid}`);
    });
    if (!dematIds.has(reqString(inv, "defaultDematId", w))) fail(`${w}: defaultDematId does not match a demat.`);
    if (!bankIds.has(reqString(inv, "defaultBankId", w))) fail(`${w}: defaultBankId does not match a bank.`);
    for (const k of ["eligibleShareholderIpos", "eligibleEmployeeIpos", "eligiblePolicyholderIpos"]) {
      if (inv[k] !== undefined && (!Array.isArray(inv[k]) || (inv[k] as unknown[]).some((x) => typeof x !== "string"))) {
        fail(`${w}: "${k}" must be an array of IPO ids.`);
      }
    }
  }

  // ---- IPOs ----
  const ipos = uniqueIds(raw.ipos as unknown[], "id", "IPO");
  for (const [id, ipo] of ipos) {
    const w = `IPO ${id}`;
    reqString(ipo, "name", w);
    oneOf(ipo, "board", BOARDS, w);
    oneOf(ipo, "status", IPO_STATUSES, w);
    oneOf(ipo, "timelineStatus", TIMELINE_STATUSES, w);
    for (const k of ["openDate", "closeDate", "allotmentDate", "asbaUnlockDatetime", "listingDate", "timelineSource", "timelineVerifiedAt", "registrar"]) {
      reqString(ipo, k, w);
    }
    // Gemini Pass 3 note: ASBA unlock datetime must carry an explicit timezone (Z or +/-HH:MM), as addIpo() requires.
    try {
      validateIsoWithTimezone(ipo.asbaUnlockDatetime as string, `${w} asbaUnlockDatetime`);
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
    if (ipo.timelineTimezone !== "Asia/Kolkata") fail(`${w}: timelineTimezone must be "Asia/Kolkata".`);
    const lower = posInt(ipo, "lowerBandPaisa", w);
    const upper = posInt(ipo, "upperBandPaisa", w);
    if (lower > upper) fail(`${w}: lowerBandPaisa exceeds upperBandPaisa.`);
    if (ipo.finalIssuePricePaisa !== null) posInt(ipo, "finalIssuePricePaisa", w);
    posInt(ipo, "lotSize", w);
    optNonNegInt(ipo, "timelineVersion", w);
    if (!isObj(ipo.quotas)) fail(`${w}: "quotas" must be an object.`);
    for (const q of ["shareholder", "employee", "policyholder"]) {
      const quota = (ipo.quotas as Obj)[q];
      if (!isObj(quota)) fail(`${w}: quota "${q}" must be an object.`);
      const enabled = bool(quota, "enabled", `${w} quota ${q}`);
      nonNegInt(quota, "maxAmountPaisa", `${w} quota ${q}`);
      const qDiscount = nonNegInt(quota, "discountPerSharePaisa", `${w} quota ${q}`);
      bool(quota, "combinableWithMain", `${w} quota ${q}`);
      if (enabled && qDiscount >= upper) {
        fail(`${w} quota ${q}: discountPerSharePaisa (${qDiscount}) must be strictly less than upperBandPaisa (${upper}).`);
      }
    }
    optString(ipo, "liveId", w);
    if (ipo.finalIssuePricePaisa !== null) {
      const maxDisc = getMaxEnabledQuotaDiscountPaisa(ipo as unknown as IpoRecord);
      if ((ipo.finalIssuePricePaisa as number) <= maxDisc) {
        fail(`${w}: finalIssuePricePaisa (${ipo.finalIssuePricePaisa}) must be strictly greater than max enabled quota discount (${maxDisc}).`);
      }
    }
    if (!isObj(ipo.duplicatePolicy)) fail(`${w}: "duplicatePolicy" must be an object.`);
    if (ipo.registrarOverride !== undefined) {
      if (!isObj(ipo.registrarOverride)) fail(`${w}: "registrarOverride" must be an object.`);
      const ro = ipo.registrarOverride as Obj;
      const rw = `${w} registrarOverride`;
      oneOf(ro, "registrar", ["mufg", "kfintech", "bigshare"], rw);
      reqString(ro, "companyId", rw);
      reqString(ro, "companyName", rw);
      reqString(ro, "ipoIdentity", rw);
      oneOf(ro, "source", ["auto", "manual"], rw);
    }
  }

  // ---- Applications ----
  const apps = uniqueIds(raw.applications as unknown[], "id", "application");
  for (const [id, app] of apps) {
    const w = `application ${id}`;
    const ipoId = reqString(app, "ipoId", w);
    const investorId = reqString(app, "investorId", w);
    const ipo = ipos.get(ipoId);
    if (!ipo) fail(`${w}: references unknown IPO "${ipoId}".`);
    const inv = investors.get(investorId);
    if (!inv) fail(`${w}: references unknown investor "${investorId}".`);
    const dematId = reqString(app, "dematId", w);
    const bankId = reqString(app, "bankId", w);
    if (!(inv.demats as Obj[]).some((d) => d.id === dematId)) fail(`${w}: demat "${dematId}" does not belong to investor ${investorId}.`);
    if (!(inv.banks as Obj[]).some((b) => b.id === bankId)) fail(`${w}: bank "${bankId}" does not belong to investor ${investorId}.`);
    oneOf(app, "category", CATEGORIES, w);
    const lots = posInt(app, "lots", w);
    posInt(app, "revision", w);
    const submitted = bool(app, "submitted", w);
    const status = oneOf(app, "allotmentStatus", ALLOTMENT_STATUSES, w);
    const allotted = nonNegInt(app, "allottedShares", w);
    if (app.latestCheckStatus !== undefined) oneOf(app, "latestCheckStatus", ALLOTMENT_STATUSES, w);
    if (app.allotmentProvenance !== undefined) oneOf(app, "allotmentProvenance", PROVENANCES, w);
    optString(app, "allotmentCheckId", w);
    optString(app, "latestCheckErrorClass", w);

    const snap = app.snapshot;
    if (!isObj(snap)) fail(`${w}: missing immutable snapshot.`);
    const sw = `${w} snapshot`;
    if (snap.applicationId !== id) fail(`${sw}: applicationId does not match application id.`);
    if (snap.ipoId !== ipoId) fail(`${sw}: ipoId does not match application ipoId.`);
    if (snap.investorId !== investorId) fail(`${sw}: investorId does not match application investorId.`);
    oneOf(snap, "board", BOARDS, sw);
    oneOf(snap, "category", CATEGORIES, sw);
    oneOf(snap, "entityType", ENTITY_TYPES, sw);
    for (const k of ["ipoName", "ruleProfileId", "investorFullName", "panHash", "maskedPan", "dematId", "maskedDemat", "bankId", "bankName", "maskedBankAccount", "submittedAt"]) {
      reqString(snap, k, sw);
    }
    posInt(snap, "ruleProfileVersion", sw);
    const snapLots = posInt(snap, "lots", sw);
    const sharesApplied = posInt(snap, "sharesApplied", sw);
    const lotSize = ipo.lotSize as number;
    const expectedShares = snapLots * lotSize;
    if (!Number.isSafeInteger(expectedShares) || sharesApplied !== expectedShares) {
      fail(`${sw}: sharesApplied (${sharesApplied}) is inconsistent with lots x lot size (${snapLots} x ${lotSize}).`);
    }
    if (submitted && snapLots !== lots) fail(`${sw}: submitted snapshot lots (${snapLots}) differ from application lots (${lots}).`);
    const bid = posInt(snap, "bidPricePerSharePaisa", sw);
    const discount = nonNegInt(snap, "discountPerSharePaisa", sw);
    const net = nonNegInt(snap, "netBidPricePerSharePaisa", sw);
    // Gemini Pass 3 note: discount must be strictly below the bid price (net price must stay positive).
    if (discount >= bid || net !== bid - discount) {
      fail(`${sw}: discountPerSharePaisa (${discount}) must be strictly less than bidPricePerSharePaisa (${bid}).`);
    }
    if (ipo.finalIssuePricePaisa !== null && (ipo.finalIssuePricePaisa as number) <= discount) {
      fail(`${sw}: IPO finalIssuePricePaisa (${ipo.finalIssuePricePaisa}) must be strictly greater than application discountPerSharePaisa (${discount}).`);
    }
    const applied = nonNegInt(snap, "appliedAmountPaisa", sw);
    const expectedAmount = sharesApplied * net;
    if (!Number.isSafeInteger(expectedAmount) || applied !== expectedAmount) {
      fail(`${sw}: appliedAmountPaisa (${applied}) is inconsistent with shares x net price (${expectedAmount}).`);
    }
    checkShareInvariant(status, allotted, sharesApplied, w);
    if (!submitted && (status !== "not_checked" || allotted !== 0)) {
      fail(`${w}: draft application cannot carry an allotment result.`);
    }
  }

  // ---- Allotment checks ----
  const checks = uniqueIds(raw.allotmentChecks as unknown[], "checkId", "allotment check");
  for (const [id, c] of checks) {
    const w = `allotment check ${id}`;
    const appId = reqString(c, "applicationId", w);
    const app = apps.get(appId);
    if (!app) fail(`${w}: references unknown application "${appId}".`);
    if (!app.submitted) fail(`${w}: references draft application "${appId}".`);
    reqString(c, "checkedAt", w);
    const status = oneOf(c, "status", ALLOTMENT_STATUSES, w);
    const shares = nonNegInt(c, "allottedShares", w);
    const prov = oneOf(c, "provenance", PROVENANCES, w);
    if (prov === "worker_error" && AUTHORITATIVE.has(status)) {
      fail(`${w}: worker_error provenance cannot carry authoritative status "${status}".`);
    }
    optString(c, "errorClass", w);
    optString(c, "rawNote", w);
    if (c.idempotencyKey !== undefined && (typeof c.idempotencyKey !== "string" || c.idempotencyKey.trim() === "")) {
      fail(`${w}: idempotencyKey is blank or not a string.`);
    }
    checkShareInvariant(status, shares, (app.snapshot as Obj).sharesApplied as number, w);
  }
  for (const [id, app] of apps) {
    if (app.allotmentCheckId !== undefined) {
      const c = checks.get(app.allotmentCheckId as string);
      if (!c) fail(`application ${id}: allotmentCheckId "${String(app.allotmentCheckId)}" does not exist.`);
      if (c.applicationId !== id) fail(`application ${id}: allotmentCheckId belongs to another application.`);
    }
  }

  // ---- Application lifecycle events ----
  const appEvents = uniqueIds(raw.applicationEvents as unknown[], "eventId", "application event");
  for (const [id, e] of appEvents) {
    const w = `application event ${id}`;
    const appId = reqString(e, "applicationId", w);
    if (!apps.has(appId)) fail(`${w}: references unknown application "${appId}".`);
    oneOf(e, "type", APP_EVENT_TYPES, w);
    reqString(e, "timestamp", w);
    posInt(e, "revision", w);
    if (!isObj(e.payload)) fail(`${w}: payload must be an object.`);
    if (e.type === "ALLOTMENT_CHECKED") {
      const cid = (e.payload as Obj).checkId;
      if (typeof cid !== "string" || !checks.has(cid)) fail(`${w}: payload.checkId does not reference an allotment check.`);
    }
  }

  // ---- Capital ledger events ----
  const events = uniqueIds(raw.capitalEvents as unknown[], "eventId", "ledger event");
  const ledgerKeys = new Set<string>();
  const eventOrder = new Map<string, number>();
  let idx = 0;
  for (const [id, e] of events) {
    eventOrder.set(id, idx++);
    const w = `ledger event ${id}`;
    const key = reqString(e, "idempotencyKey", w);
    if (ledgerKeys.has(key)) fail(`duplicate ledger idempotencyKey "${key}".`);
    ledgerKeys.add(key);
    const appId = reqString(e, "applicationId", w);
    const app = apps.get(appId);
    if (!app) fail(`${w}: references unknown application "${appId}".`);
    if (e.ipoId !== app.ipoId) fail(`${w}: ipoId does not match application ${appId}.`);
    if (e.investorId !== app.investorId) fail(`${w}: investorId does not match application ${appId}.`);
    const type = oneOf(e, "type", CAPITAL_EVENT_TYPES, w);
    nonNegInt(e, "amountPaisa", w);
    optNonNegInt(e, "expectedDebitPaisa", w);
    optNonNegInt(e, "expectedReleasePaisa", w);
    optNonNegInt(e, "timelineVersion", w);
    reqString(e, "bankTransactionDate", w);
    reqString(e, "serverReceivedAt", w);
    for (const k of ["evidenceReference", "note", "exceptionReason", "timelineUnlockDatetime", "timelineSource"]) optString(e, k, w);
    if (e.exceptionLeg !== undefined) oneOf(e, "exceptionLeg", ["debit", "release", "both"], w);
    if (e.allotmentCheckId !== undefined) {
      const c = typeof e.allotmentCheckId === "string" ? checks.get(e.allotmentCheckId) : undefined;
      if (!c) fail(`${w}: allotmentCheckId "${String(e.allotmentCheckId)}" does not exist.`);
      if (c.applicationId !== appId) fail(`${w}: allotmentCheckId belongs to another application.`);
    }
    if (type === "ALLOTMENT_RESULT" && e.allotmentCheckId === undefined) fail(`${w}: ALLOTMENT_RESULT must reference an allotment check.`);
    if (!app.submitted && !["PLAN_CONFIRMED", "PLAN_CANCELLED", "EVENT_REVERSED"].includes(type)) {
      fail(`${w}: ${type} recorded against draft application ${appId}.`);
    }
  }
  const reversedTargets = new Set<string>();
  for (const [id, e] of events) {
    const w = `ledger event ${id}`;
    if (e.type === "EVENT_REVERSED") {
      if (typeof e.reversesEventId !== "string" || e.reversesEventId === "") fail(`${w}: EVENT_REVERSED requires reversesEventId.`);
      const t = events.get(e.reversesEventId as string);
      if (!t) fail(`${w}: reversesEventId "${e.reversesEventId}" does not exist.`);
      if (t.eventId === id) fail(`${w}: cannot reverse itself.`);
      if (t.applicationId !== e.applicationId) fail(`${w}: reverses an event of another application.`);
      if (eventOrder.get(t.eventId as string)! > eventOrder.get(id)!) fail(`${w}: reverses a later event.`);
      if (reversedTargets.has(t.eventId as string)) fail(`${w}: event ${t.eventId} is reversed twice.`);
      reversedTargets.add(t.eventId as string);
    } else if (e.reversesEventId !== undefined) {
      fail(`${w}: reversesEventId is only valid on EVENT_REVERSED.`);
    }
    if (e.type === "REFUND_CONFIRMED") {
      if (typeof e.refundsDebitEventId !== "string" || e.refundsDebitEventId === "") fail(`${w}: REFUND_CONFIRMED requires refundsDebitEventId.`);
      const t = events.get(e.refundsDebitEventId as string);
      if (!t) fail(`${w}: refundsDebitEventId "${e.refundsDebitEventId}" does not exist.`);
      if (t.type !== "ALLOTMENT_DEBIT_CONFIRMED") fail(`${w}: refundsDebitEventId must reference an ALLOTMENT_DEBIT_CONFIRMED event.`);
      if (t.applicationId !== e.applicationId) fail(`${w}: refunds a debit of another application.`);
    } else if (e.refundsDebitEventId !== undefined) {
      fail(`${w}: refundsDebitEventId is only valid on REFUND_CONFIRMED.`);
    }
  }

  // ---- Timeline history ----
  const tl = uniqueIds(raw.timelineHistory as unknown[], "id", "timeline history entry");
  for (const [id, t] of tl) {
    const w = `timeline history ${id}`;
    const ipoId = reqString(t, "ipoId", w);
    if (!ipos.has(ipoId)) fail(`${w}: references unknown IPO "${ipoId}".`);
    for (const k of ["changedAt", "previousAllotmentDate", "newAllotmentDate", "previousUnlockDatetime", "newUnlockDatetime", "reason", "source"]) {
      reqString(t, k, w);
    }
    optNonNegInt(t, "timelineVersion", w);
  }

  // ---- Sequence numbers: unique across all engine-generated ids, monotonic within each append-only log ----
  const seenSeq = new Map<number, string>();
  let maxSeq = 0;
  const logs: Array<[Map<string, Obj>, string, string]> = [
    [events, "EV", "ledger event"],
    [appEvents, "AEV", "application event"],
    [checks, "CHK", "allotment check"],
    [tl, "TLH", "timeline history entry"],
  ];
  for (const [map, prefix, label] of logs) {
    let prev = 0;
    for (const id of map.keys()) {
      const n = seqOf(id, prefix);
      if (n === null) continue; // caller-supplied id (e.g. "EV-A")
      if (!Number.isSafeInteger(n) || n <= 0) fail(`${label} "${id}" has an invalid sequence number.`);
      const other = seenSeq.get(n);
      if (other !== undefined) fail(`duplicate sequence number ${n} ("${other}" and "${id}").`);
      seenSeq.set(n, id);
      if (n <= prev) fail(`${label} "${id}" breaks monotonic sequence order.`);
      prev = n;
      maxSeq = Math.max(maxSeq, n);
    }
  }
  if (eventSeq <= maxSeq) fail(`eventSeq (${eventSeq}) must be greater than the highest sequence number (${maxSeq}).`);

  // ---- Allotment idempotency index: rebuild from check records and verify against stored index ----
  const rebuilt = new Map<string, { checkId: string; fingerprint: string }>();
  const keyByCheck = new Map<string, string>();
  for (const [id, c] of checks) {
    if (typeof c.idempotencyKey === "string") {
      const k = c.idempotencyKey.trim();
      if (rebuilt.has(k)) fail(`duplicate allotment idempotencyKey "${k}".`);
      if (c.idempotencyFingerprint !== undefined && typeof c.idempotencyFingerprint !== "string") {
        fail(`allotment check ${id}: idempotencyFingerprint must be a string.`);
      }
      rebuilt.set(k, { checkId: id, fingerprint: typeof c.idempotencyFingerprint === "string" ? c.idempotencyFingerprint : "" });
      keyByCheck.set(id, k);
    }
  }
  if (raw.allotmentIdempotency !== undefined) {
    if (!Array.isArray(raw.allotmentIdempotency)) fail("allotmentIdempotency must be an array.");
    const storedKeys = new Set<string>();
    (raw.allotmentIdempotency as unknown[]).forEach((entry, i) => {
      const w = `allotment idempotency entry #${i + 1}`;
      if (!Array.isArray(entry) || entry.length !== 2) fail(`${w} is malformed.`);
      const [k, v] = entry as [unknown, unknown];
      if (typeof k !== "string" || k.trim() === "") fail(`${w}: key is blank or not a string.`);
      if (storedKeys.has(k as string)) fail(`${w}: duplicate key "${k}".`);
      storedKeys.add(k as string);
      if (!isObj(v)) fail(`${w}: value is malformed.`);
      const cid = reqString(v, "checkId", w);
      if (typeof v.fingerprint !== "string") fail(`${w}: fingerprint must be a string.`);
      const c = checks.get(cid);
      if (!c) fail(`${w}: references unknown allotment check "${cid}".`);
      const own = keyByCheck.get(cid);
      if (own !== undefined && own !== k) {
        fail(`${w}: key "${k}" conflicts with key "${own}" stored on check ${cid}.`);
      }
      const existing = rebuilt.get(k as string);
      if (existing && existing.checkId !== cid) {
        fail(`${w}: key "${k}" maps to two different checks (${existing.checkId}, ${cid}).`);
      }
      if (
        typeof c.idempotencyFingerprint === "string" &&
        c.idempotencyFingerprint !== "" &&
        v.fingerprint !== c.idempotencyFingerprint
      ) {
        fail(`${w}: fingerprint does not match allotment check ${cid}.`);
      }
      rebuilt.set(k as string, { checkId: cid, fingerprint: v.fingerprint as string });
      keyByCheck.set(cid, k as string);
    });
  }
  // Legacy checks (pre-Pass-3 backups) had no key: assign a deterministic, namespaced legacy key
  // so every restored check is protected by a non-blank key.
  for (const id of checks.keys()) {
    if (!keyByCheck.has(id)) {
      const k = `legacy-allot-chk-${id}`;
      if (rebuilt.has(k)) fail(`legacy allotment key "${k}" collides with an existing key.`);
      rebuilt.set(k, { checkId: id, fingerprint: "" });
      keyByCheck.set(id, k);
    }
  }

  // ---- Optional encrypted panVault validation (synchronous, never checks frozen historical snapshots) ----
  if (raw.panVault !== undefined) {
    if (!isObj(raw.panVault)) fail("panVault must be an object.");
    const pv = raw.panVault as Obj;
    if (pv.v !== 1) fail(`panVault.v must be 1 (got ${String(pv.v)}).`);
    if (!isObj(pv.pans)) fail("panVault.pans must be an object mapping investorId -> PAN.");
    const pansObj = pv.pans as Obj;
    for (const [investorId, rawPan] of Object.entries(pansObj)) {
      const inv = investors.get(investorId);
      if (!inv) fail(`panVault references unknown investor "${investorId}".`);
      if (typeof rawPan !== "string" || !PAN_REGEX.test(rawPan)) {
        fail(`panVault entry for investor "${investorId}" is not a valid 10-character uppercase PAN.`);
      }
      const check = panMatchesInvestor(rawPan, {
        maskedPan: String(inv.maskedPan ?? ""),
        panHash: String(inv.panHash ?? ""),
      });
      if (!check.ok) {
        fail(`panVault entry for investor "${investorId}" is inconsistent with investor record: ${check.reason}`);
      }
    }
  }

  // ---- Build the validated clone; only now is anything produced ----
  const clean = structuredClone(raw) as unknown as ValidatedBackupSnapshot;
  clean.allotmentChecks = clean.allotmentChecks.map((c) => ({ ...c, idempotencyKey: keyByCheck.get(c.checkId)! }));
  clean.allotmentIdempotency = [...rebuilt.entries()];
  for (const a of clean.applications) {
    if (a.submitted) Object.freeze(a.snapshot);
  }
  // Pass 4: replay the ledger in sequence order through the live engine's own rules.
  assertRestoredLedgerObeysEngineRules(clean);
  return clean;
}

// Type-only references kept for documentation of validated collections.
export type ValidatedCollections = {
  investors: InvestorAccount[];
  ipos: IpoRecord[];
  applications: ApplicationRecord[];
  capitalEvents: CapitalEvent[];
  applicationEvents: ApplicationEvent[];
  allotmentChecks: AllotmentCheckRecord[];
  timelineHistory: TimelineHistoryEntry[];
};

