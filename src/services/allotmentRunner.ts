// One-tap Narada-style batch allotment checker runner, deduplicator, multi-bid matcher,
// preview builder, and explicit idempotent ledger applier.
// Strictly read-only during checking; only applyAllotmentPreviewToEngine() mutates the ledger.

import { isValidPan, normalizePan } from "../engine/hash";
import type { CapitalLedgerEngine } from "../engine/ledger";
import { formatINR, type ApplicationRecord, type InvestorAccount, type IpoRecord, type SupportedRegistrar } from "../engine/types";
import {
  callAllotmentWorker,
  mapWorkerAllotmentResult,
  redactPanFromText,
  WorkerHttpError,
  type MappedWorkerAllotment,
  type WorkerAllotmentRecord,
  type WorkerCallOptions,
  type WorkerCheckItem,
  type WorkerCheckRequestItem,
  type WorkerCheckResponse,
} from "./allotmentFeed";

export const BATCH_SIZE_BY_REGISTRAR: Record<SupportedRegistrar, number> = {
  mufg: 5,
  kfintech: 5,
  bigshare: 3,
};

export const BIGSHARE_BATCH_GAP_MS = 800;
export const RETRY_BACKOFF_MS = [1500, 4000] as const;
/** Longest registrar/Worker Retry-After the checker will wait automatically before retrying. */
export const MAX_AUTO_RETRY_WAIT_MS = 30_000;
/** Back-compat alias for the automatic-wait limit. Never used to shorten a Retry-After value. */
export const MAX_RETRY_AFTER_MS = MAX_AUTO_RETRY_WAIT_MS;

export const SHARED_PAN_CONFLICT_MESSAGE =
  "Conflicting or incomplete registrar responses for shared PAN — manual verification required";

export function rateLimitedRetryNotice(retryAfterSeconds: number): string {
  return `Rate-limited by registrar — retry after ${retryAfterSeconds}s`;
}

/**
 * ChatGPT Pass 2 P1:
 * Retains the EXACT maximum Retry-After across batches in a pass. A shorter later header never
 * overwrites a longer one, and a long header is never clamped down (the retry loop decides whether
 * the full delay is short enough to wait automatically).
 */
export function mergeRetryAfterMs(currentMax: number | undefined, nextMs: number | undefined): number | undefined {
  if (nextMs === undefined || !Number.isFinite(nextMs) || nextMs <= 0) return currentMax;
  return currentMax === undefined ? nextMs : Math.max(currentMax, nextMs);
}
export const MAX_RETRIES = 2;

export type CheckerScope = "all" | "applied";

export interface CheckerInvestorTarget {
  investor: InvestorAccount;
  pan: string; // normalized 10-char PAN, kept in memory only, never logged
  applications: ApplicationRecord[];
}

export type PreviewGroup =
  | "allotted"
  | "verification_required"
  | "error"
  | "not_allotted"
  | "did_not_apply";

export interface AllotmentPreviewRow {
  rowKey: string;
  investorId: string;
  investorFullName: string;
  maskedPan: string;
  applicationId?: string;
  category?: ApplicationRecord["category"];
  sharesApplied: number;
  /** Per-share quota discount in integer paisa (Employee / Shareholder / Policyholder; 0 for Retail/HNI). */
  discountPerSharePaisa?: number;
  isDraft: boolean;
  hasApplication: boolean;
  workerStatus: WorkerCheckItem["status"];
  allottedShares: number;
  error?: string;
  group: PreviewGroup;
  mapped?: MappedWorkerAllotment;
  /** True when >=2 applications for the same investor have identical appliedShares and mixed registrar outcomes. */
  needsManualPick: boolean;
  candidateRecords?: WorkerAllotmentRecord[];
  manualPickedShares?: number;
  /** Non-empty when an existing authoritative or manual result protects this application from auto-overwrite. */
  protectedReason?: string;
  selectable: boolean;
  selected: boolean;
}

export interface BatchProgress {
  completedUniquePans: number;
  totalUniquePans: number;
  completedInvestors: number;
  totalInvestors: number;
  retrying: boolean;
  resultsByInvestorId: Record<string, WorkerCheckItem>;
}

export interface RunAllotmentBatchParams {
  registrar: SupportedRegistrar;
  companyId: string;
  companyName: string;
  targets: CheckerInvestorTarget[];
  firebaseIdToken: string;
  signal: AbortSignal;
  onProgress?: (progress: BatchProgress) => void;
  callWorkerFn?: (
    payload: {
      registrar: SupportedRegistrar;
      companyId: string;
      companyName: string;
      items: WorkerCheckRequestItem[];
    },
    token: string,
    opts?: WorkerCallOptions
  ) => Promise<WorkerCheckResponse>;
  sleepFn?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface RunAllotmentBatchResult {
  aborted: boolean;
  checkedAt: string;
  uniquePanCalls: number;
  resultsByInvestorId: Record<string, WorkerCheckItem>;
  failedInvestorIds: string[];
}

export function isPermanentWorkerError(errorText?: string): boolean {
  const s = String(errorText || "").toLowerCase();
  return (
    s.includes("invalid pan") ||
    s.includes("invalid share") ||
    s.includes("fractional") ||
    s.includes("unsupported registrar") ||
    s.includes("http 400") ||
    s.includes("http 401") ||
    s.includes("http 403") ||
    s.includes("http 404")
  );
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function defaultCallWorker(
  payload: {
    registrar: SupportedRegistrar;
    companyId: string;
    companyName: string;
    items: WorkerCheckRequestItem[];
  },
  token: string,
  opts?: WorkerCallOptions
): Promise<WorkerCheckResponse> {
  return callAllotmentWorker("/api/check", payload, token, opts) as Promise<WorkerCheckResponse>;
}

/**
 * Deduplicates outbound Worker calls by unique normalized PAN, executes batches sequentially
 * (5 for MUFG/KFintech, 3 for Bigshare with 800ms pause), retries transient/rate_limited items
 * up to 2 times with backoff (honoring Retry-After), and discards late responses if aborted.
 */
export async function runAllotmentCheckBatch(
  params: RunAllotmentBatchParams
): Promise<RunAllotmentBatchResult> {
  const callWorker = params.callWorkerFn ?? defaultCallWorker;
  const sleep = params.sleepFn ?? abortableSleep;
  const batchSize = BATCH_SIZE_BY_REGISTRAR[params.registrar];
  const gapMs = params.registrar === "bigshare" ? BIGSHARE_BATCH_GAP_MS : 0;

  // Group targets by unique normalized PAN (Gemini Guardrail #3)
  const panGroups = new Map<string, CheckerInvestorTarget[]>();
  for (const t of params.targets) {
    const pan = normalizePan(t.pan);
    const list = panGroups.get(pan);
    if (list) list.push(t);
    else panGroups.set(pan, [t]);
  }

  const uniqueEntries = [...panGroups.entries()].map(([pan, targets]) => ({
    pan,
    targets,
    representativeId: targets[0]!.investor.id,
    expectedAppliedShares:
      targets[0]!.applications.length === 1 ? targets[0]!.applications[0]!.snapshot.sharesApplied : 0,
  }));

  const resultsByPan = new Map<string, WorkerCheckItem>();
  const resultsByInvestorId: Record<string, WorkerCheckItem> = {};
  let uniquePanCalls = 0;

  const fanOut = (pan: string, item: WorkerCheckItem, targets: CheckerInvestorTarget[]) => {
    resultsByPan.set(pan, item);
    for (const t of targets) {
      resultsByInvestorId[t.investor.id] = {
        ...item,
        acctId: t.investor.id,
      };
    }
  };

  const emitProgress = (retrying: boolean) => {
    if (params.signal.aborted || !params.onProgress) return;
    params.onProgress({
      completedUniquePans: resultsByPan.size,
      totalUniquePans: uniqueEntries.length,
      completedInvestors: Object.keys(resultsByInvestorId).length,
      totalInvestors: params.targets.length,
      retrying,
      resultsByInvestorId: { ...resultsByInvestorId },
    });
  };

  const runChunk = async (
    chunk: typeof uniqueEntries,
    retrying: boolean
  ): Promise<{ retryAfterMs?: number }> => {
    if (params.signal.aborted) return {};
    const items: WorkerCheckRequestItem[] = chunk.map((e) => ({
      acctId: e.representativeId,
      pan: e.pan,
      appliedShares: e.expectedAppliedShares,
    }));
    uniquePanCalls += items.length;

    try {
      const resp = await callWorker(
        {
          registrar: params.registrar,
          companyId: params.companyId,
          companyName: params.companyName,
          items,
        },
        params.firebaseIdToken,
        { signal: params.signal }
      );
      // Discard late responses if aborted while awaiting
      if (params.signal.aborted) return {};

      const byAcct = new Map<string, WorkerCheckItem>();
      for (const r of resp.results) byAcct.set(r.acctId, r);

      for (const entry of chunk) {
        const res = byAcct.get(entry.representativeId) ?? {
          acctId: entry.representativeId,
          status: "error" as const,
          allottedShares: 0,
          appliedShares: 0,
          error: "Missing item in registrar response",
        };
        fanOut(entry.pan, res, entry.targets);
      }
      emitProgress(retrying);
      return {};
    } catch (err: unknown) {
      if (params.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
        return {};
      }
      const isHttp = err instanceof WorkerHttpError;
      const status: WorkerCheckItem["status"] =
        isHttp && (err.status === 429 || err.status === 503) ? "rate_limited" : "error";
      const safeErr = redactPanFromText(err instanceof Error ? err.message : String(err));
      for (const entry of chunk) {
        fanOut(
          entry.pan,
          {
            acctId: entry.representativeId,
            status,
            allottedShares: 0,
            appliedShares: 0,
            error: safeErr,
          },
          entry.targets
        );
      }
      emitProgress(retrying);
      return { retryAfterMs: isHttp ? err.retryAfterMs : undefined };
    }
  };

  // Initial pass: sequential batches
  let maxRetryAfterMs: number | undefined;
  for (let i = 0; i < uniqueEntries.length; i += batchSize) {
    if (params.signal.aborted) break;
    if (i > 0 && gapMs > 0) {
      await sleep(gapMs, params.signal);
      if (params.signal.aborted) break;
    }
    const { retryAfterMs } = await runChunk(uniqueEntries.slice(i, i + batchSize), false);
    maxRetryAfterMs = mergeRetryAfterMs(maxRetryAfterMs, retryAfterMs);
  }

  // Up to MAX_RETRIES automatic retries for retryable rate_limited / transient error items
  for (let attempt = 0; attempt < MAX_RETRIES && !params.signal.aborted; attempt++) {
    const retryable = uniqueEntries.filter((entry) => {
      const res = resultsByPan.get(entry.pan);
      if (!res) return false;
      if (res.status === "rate_limited") return true;
      if (res.status === "error" && !isPermanentWorkerError(res.error)) return true;
      return false;
    });
    if (retryable.length === 0) break;

    const requiredDelayMs = Math.max(RETRY_BACKOFF_MS[attempt] ?? 4000, maxRetryAfterMs ?? 0);

    // ChatGPT Pass 2 P1: never retry earlier than the registrar's Retry-After. If the full required
    // delay exceeds the automatic-wait limit, stop automatic retries now, keep the exact wait, and
    // tell the user when a manual retry is allowed ("Retry failed").
    if (requiredDelayMs > MAX_AUTO_RETRY_WAIT_MS) {
      const retryAfterSeconds = Math.ceil(requiredDelayMs / 1000);
      const notice = rateLimitedRetryNotice(retryAfterSeconds);
      for (const entry of retryable) {
        const prev = resultsByPan.get(entry.pan);
        fanOut(
          entry.pan,
          {
            acctId: entry.representativeId,
            status: prev?.status === "error" ? "error" : "rate_limited",
            allottedShares: 0,
            appliedShares: 0,
            error: prev?.error ? `${notice} (${prev.error})` : notice,
          },
          entry.targets
        );
      }
      emitProgress(false);
      break;
    }

    const backoff = requiredDelayMs;
    maxRetryAfterMs = undefined;
    await sleep(backoff, params.signal);
    if (params.signal.aborted) break;

    for (let i = 0; i < retryable.length; i += batchSize) {
      if (params.signal.aborted) break;
      if (i > 0 && gapMs > 0) {
        await sleep(gapMs, params.signal);
        if (params.signal.aborted) break;
      }
      const { retryAfterMs } = await runChunk(retryable.slice(i, i + batchSize), true);
      maxRetryAfterMs = mergeRetryAfterMs(maxRetryAfterMs, retryAfterMs);
    }
  }

  const failedInvestorIds = params.targets
    .filter((t) => {
      const r = resultsByInvestorId[t.investor.id];
      return !r || r.status === "error" || r.status === "rate_limited";
    })
    .map((t) => t.investor.id);

  return {
    aborted: params.signal.aborted,
    checkedAt: new Date().toISOString(),
    uniquePanCalls,
    resultsByInvestorId,
    failedInvestorIds,
  };
}

function classifyAppProtection(
  app: ApplicationRecord,
  mapped: MappedWorkerAllotment
): { protectedReason?: string; selectable: boolean; selected: boolean } {
  if (mapped.provenance !== "registrar_verified") {
    return { selectable: false, selected: false };
  }
  if (app.allotmentProvenance === "manual_confirmed") {
    return { protectedReason: "Manual result kept", selectable: false, selected: false };
  }
  if (
    app.allotmentProvenance === "registrar_verified" &&
    app.allotmentStatus === mapped.status &&
    app.allottedShares === mapped.allottedShares
  ) {
    return { protectedReason: "Saved ✓", selectable: false, selected: false };
  }
  return { selectable: true, selected: true };
}

function groupForMapped(mapped: MappedWorkerAllotment): PreviewGroup {
  if (mapped.status === "allotted" || mapped.status === "partial") return "allotted";
  if (mapped.status === "not_allotted") return "not_allotted";
  if (mapped.status === "verification_required") return "verification_required";
  return "error";
}

type MaybeNumberedRecord = WorkerAllotmentRecord & {
  applicationNumber?: unknown;
  applicationNo?: unknown;
  applNo?: unknown;
};

/** Stable signature of one registrar record: applied/allotted shares plus application number when present. */
function recordSignature(rec: WorkerAllotmentRecord): string {
  const r = rec as MaybeNumberedRecord;
  const appNo = r.applicationNumber ?? r.applicationNo ?? r.applNo ?? "";
  return `${r.appliedShares}|${r.allottedShares}|${String(appNo)}`;
}

/** Order-independent signature of a response's records[] (duplicates kept, so lengths matter). */
function responseSignature(item: WorkerCheckItem): string {
  return (item.records ?? []).map(recordSignature).sort().join(";");
}

/**
 * Builds the sorted, read-only preview rows from Worker results and investor targets.
 * Handles:
 * - Non-applicants (not_found -> collapsed "did_not_apply"; allotted/not_allotted -> flagged "No application logged")
 * - Applied + not_found -> "verification_required" (never auto-applied)
 * - Multi-bid investors using Worker records[] (distinct shares split cleanly; identical shares with mixed outcomes flag for manual pick)
 * - Authoritative / manual result protection
 */
export function buildAllotmentPreviewRows(
  targets: CheckerInvestorTarget[],
  resultsByInvestorId: Record<string, WorkerCheckItem>
): AllotmentPreviewRow[] {
  const rows: AllotmentPreviewRow[] = [];

  const pushVerificationRequired = (
    target: CheckerInvestorTarget,
    app: ApplicationRecord,
    item: WorkerCheckItem,
    candidateRecords: WorkerAllotmentRecord[],
    explanation?: string
  ) => {
    rows.push({
      rowKey: `app:${app.id}`,
      investorId: target.investor.id,
      investorFullName: target.investor.fullName,
      maskedPan: target.investor.maskedPan,
      applicationId: app.id,
      category: app.category,
      sharesApplied: app.snapshot.sharesApplied,
      discountPerSharePaisa: normalizeDiscountPaisa(app.snapshot.discountPerSharePaisa),
      isDraft: !app.submitted,
      hasApplication: true,
      workerStatus: item.status,
      allottedShares: 0,
      error: explanation,
      group: "verification_required",
      needsManualPick: true,
      candidateRecords,
      selectable: false,
      selected: false,
    });
  };

  const pushMatchedRecord = (
    target: CheckerInvestorTarget,
    app: ApplicationRecord,
    recStatus: "allotted" | "not_allotted",
    allottedShares: number
  ) => {
    const mapped = mapWorkerAllotmentResult(recStatus, allottedShares, app.snapshot.sharesApplied);
    const prot = classifyAppProtection(app, mapped);
    rows.push({
      rowKey: `app:${app.id}`,
      investorId: target.investor.id,
      investorFullName: target.investor.fullName,
      maskedPan: target.investor.maskedPan,
      applicationId: app.id,
      category: app.category,
      sharesApplied: app.snapshot.sharesApplied,
      discountPerSharePaisa: normalizeDiscountPaisa(app.snapshot.discountPerSharePaisa),
      isDraft: !app.submitted,
      hasApplication: true,
      workerStatus: recStatus,
      allottedShares: mapped.allottedShares,
      group: groupForMapped(mapped),
      mapped,
      needsManualPick: false,
      protectedReason: prot.protectedReason,
      selectable: prot.selectable,
      selected: prot.selected,
    });
  };

  // ChatGPT Pass 2 P1: shared-PAN consistency check across ALL investor/Demat entries sharing a PAN.
  // The runner normally fans one lookup out to every entry, but if the per-entry responses ever
  // disagree (different status, scalar shares, or records[]), or one entry has no lookup result,
  // the whole PAN group must be verified manually instead of trusting the first entry's response.
  const targetsByPan = new Map<string, CheckerInvestorTarget[]>();
  for (const target of targets) {
    const key = normalizePan(target.pan) || `inv:${target.investor.id}`;
    const list = targetsByPan.get(key);
    if (list) list.push(target);
    else targetsByPan.set(key, [target]);
  }
  const inconsistentSharedPans = new Set<string>();
  const sharedPanCandidates = new Map<string, WorkerAllotmentRecord[]>();
  for (const [panKey, groupTargets] of targetsByPan) {
    if (groupTargets.length < 2) continue;
    const items = groupTargets.map((t) => resultsByInvestorId[t.investor.id]);
    if (items.every((it) => !it)) continue;
    let inconsistent = items.some((it) => !it);
    if (!inconsistent) {
      const first = items[0]!;
      const firstSig = responseSignature(first);
      inconsistent = items.some(
        (it) =>
          it!.status !== first.status ||
          it!.appliedShares !== first.appliedShares ||
          it!.allottedShares !== first.allottedShares ||
          responseSignature(it!) !== firstSig
      );
    }
    if (inconsistent) {
      inconsistentSharedPans.add(panKey);
      const seen = new Set<string>();
      const candidates: WorkerAllotmentRecord[] = [];
      for (const it of items) {
        for (const rec of it?.records ?? []) {
          const k = recordSignature(rec);
          if (!seen.has(k)) {
            seen.add(k);
            candidates.push(rec);
          }
        }
      }
      sharedPanCandidates.set(panKey, candidates);
    }
  }

  // Group application-bearing targets by normalized PAN so shared PANs across two Demats/investors
  // are matched 1:1 against the same registrar records[] without double-assigning a single record.
  const panGroups = new Map<
    string,
    Array<{ target: CheckerInvestorTarget; app: ApplicationRecord; item: WorkerCheckItem }>
  >();

  for (const target of targets) {
    const targetPanKey = normalizePan(target.pan) || `inv:${target.investor.id}`;
    if (inconsistentSharedPans.has(targetPanKey)) {
      const candidates = sharedPanCandidates.get(targetPanKey) ?? [];
      const item: WorkerCheckItem = resultsByInvestorId[target.investor.id] ?? {
        acctId: target.investor.id,
        status: "error",
        allottedShares: 0,
        appliedShares: 0,
      };
      if (target.applications.length === 0) {
        rows.push({
          rowKey: `inv:${target.investor.id}`,
          investorId: target.investor.id,
          investorFullName: target.investor.fullName,
          maskedPan: target.investor.maskedPan,
          sharesApplied: item.appliedShares,
          discountPerSharePaisa: 0,
          isDraft: false,
          hasApplication: false,
          workerStatus: item.status,
          allottedShares: 0,
          error: SHARED_PAN_CONFLICT_MESSAGE,
          group: "verification_required",
          needsManualPick: false,
          candidateRecords: candidates,
          selectable: false,
          selected: false,
        });
        continue;
      }
      for (const app of target.applications) {
        pushVerificationRequired(target, app, item, candidates, SHARED_PAN_CONFLICT_MESSAGE);
      }
      continue;
    }

    const item = resultsByInvestorId[target.investor.id];
    if (!item) continue;

    // Case 1: Investor has NO application logged in this IPO
    if (target.applications.length === 0) {
      let group: PreviewGroup = "did_not_apply";
      if (item.status === "allotted" && item.allottedShares > 0) group = "allotted";
      else if (item.status === "not_allotted") group = "not_allotted";
      else if (item.status === "error" || item.status === "rate_limited") group = "error";

      rows.push({
        rowKey: `inv:${target.investor.id}`,
        investorId: target.investor.id,
        investorFullName: target.investor.fullName,
        maskedPan: target.investor.maskedPan,
        sharesApplied: item.appliedShares,
        discountPerSharePaisa: 0,
        isDraft: false,
        hasApplication: false,
        workerStatus: item.status,
        allottedShares: item.allottedShares,
        error: item.error,
        group,
        needsManualPick: false,
        selectable: false,
        selected: false,
      });
      continue;
    }

    // Non-authoritative Worker status (not_found / error / rate_limited) applies uniformly (never auto-applied)
    if (item.status === "not_found" || item.status === "error" || item.status === "rate_limited") {
      for (const app of target.applications) {
        const mapped = mapWorkerAllotmentResult(item.status, 0, app.snapshot.sharesApplied);
        rows.push({
          rowKey: `app:${app.id}`,
          investorId: target.investor.id,
          investorFullName: target.investor.fullName,
          maskedPan: target.investor.maskedPan,
          applicationId: app.id,
          category: app.category,
          sharesApplied: app.snapshot.sharesApplied,
          discountPerSharePaisa: normalizeDiscountPaisa(app.snapshot.discountPerSharePaisa),
          isDraft: !app.submitted,
          hasApplication: true,
          workerStatus: item.status,
          allottedShares: 0,
          error: item.error,
          group: groupForMapped(mapped),
          mapped,
          needsManualPick: false,
          selectable: false,
          selected: false,
        });
      }
      continue;
    }

    const panKey = target.pan.trim().toUpperCase() || `inv:${target.investor.id}`;
    let group = panGroups.get(panKey);
    if (!group) {
      group = [];
      panGroups.set(panKey, group);
    }
    for (const app of target.applications) {
      group.push({ target, app, item });
    }
  }

  for (const entries of panGroups.values()) {
    const primaryItem = entries[0]!.item;
    const records: WorkerAllotmentRecord[] =
      primaryItem.records && primaryItem.records.length > 0 ? primaryItem.records : [];

    // Case 2: Exactly 1 logged application across this PAN AND at most 1 registrar record
    if (entries.length === 1 && records.length <= 1) {
      const { target, app, item } = entries[0]!;
      const singleRec = records[0];
      const reportedApplied = singleRec ? singleRec.appliedShares : item.appliedShares;
      const reportedAllotted = singleRec ? singleRec.allottedShares : item.allottedShares;

      // If the registrar reported a positive appliedShares count that does not match this application,
      // never force-assign it — flag verification_required for manual review.
      if (reportedApplied > 0 && reportedApplied !== app.snapshot.sharesApplied) {
        pushVerificationRequired(target, app, item, [
          { appliedShares: reportedApplied, allottedShares: reportedAllotted },
        ]);
        continue;
      }

      const recStatus: "allotted" | "not_allotted" =
        singleRec !== undefined
          ? singleRec.allottedShares > 0
            ? "allotted"
            : "not_allotted"
          : item.status === "allotted" && item.allottedShares > 0
            ? "allotted"
            : "not_allotted";
      pushMatchedRecord(target, app, recStatus, reportedAllotted);
      continue;
    }

    // Case 3: Multiple applications on this PAN (same investor OR shared PAN across 2 Demats)
    // OR multiple registrar records returned for a single logged application.
    // ChatGPT P0 + Gemini P1-2:
    // - Never assign a scalar/absent records[] result across multiple applications.
    // - Never fall back from exactMatches to non-matching records (e.g. an aggregate 450-share record).
    // - Never assign 1 registrar record to >=2 applications: require exactMatches.length === groupEntries.length
    //   and unambiguous outcomes; otherwise mark verification_required for manual review.
    if (records.length === 0) {
      const fallbackCandidates =
        primaryItem.appliedShares > 0 || primaryItem.allottedShares > 0
          ? [{ appliedShares: primaryItem.appliedShares, allottedShares: primaryItem.allottedShares }]
          : [];
      for (const { target, app, item } of entries) {
        pushVerificationRequired(target, app, item, fallbackCandidates);
      }
      continue;
    }

    const entriesByShares = new Map<
      number,
      Array<{ target: CheckerInvestorTarget; app: ApplicationRecord; item: WorkerCheckItem }>
    >();
    for (const entry of entries) {
      const shares = entry.app.snapshot.sharesApplied;
      const list = entriesByShares.get(shares);
      if (list) list.push(entry);
      else entriesByShares.set(shares, [entry]);
    }

    for (const [shares, groupEntries] of entriesByShares.entries()) {
      const exactMatches = records.filter((r) => r.appliedShares === shares);
      const distinctOutcomes = new Set(exactMatches.map((r) => r.allottedShares));

      // Strict 1:1 matching: exact count of exact-share records must equal the number of applications
      // in this share-size bucket, AND outcomes must be unambiguous.
      if (exactMatches.length === groupEntries.length && (groupEntries.length === 1 || distinctOutcomes.size === 1)) {
        for (let i = 0; i < groupEntries.length; i++) {
          const { target, app } = groupEntries[i]!;
          const rec = exactMatches[i]!;
          const recStatus: "allotted" | "not_allotted" = rec.allottedShares > 0 ? "allotted" : "not_allotted";
          pushMatchedRecord(target, app, recStatus, rec.allottedShares);
        }
      } else {
        const candidates = exactMatches.length > 0 ? exactMatches : records;
        for (const { target, app, item } of groupEntries) {
          pushVerificationRequired(target, app, item, candidates);
        }
      }
    }
  }

  const ORDER: Record<PreviewGroup, number> = {
    allotted: 0,
    verification_required: 1,
    error: 2,
    not_allotted: 3,
    did_not_apply: 4,
  };
  return rows.sort((a, b) => {
    const g = ORDER[a.group] - ORDER[b.group];
    if (g !== 0) return g;
    return a.investorFullName.localeCompare(b.investorFullName, "en", { sensitivity: "base" });
  });
}

/**
 * Resolves a manual user pick on a same-share multi-bid tie row so it becomes selectable for Apply.
 */
export function resolveManualMultiBidPick(
  row: AllotmentPreviewRow,
  allottedShares: number
): AllotmentPreviewRow {
  const status = allottedShares > 0 ? "allotted" : "not_allotted";
  const mapped = mapWorkerAllotmentResult(status, allottedShares, row.sharesApplied);
  return {
    ...row,
    workerStatus: status,
    allottedShares: mapped.allottedShares,
    group: groupForMapped(mapped),
    mapped,
    needsManualPick: false,
    manualPickedShares: allottedShares,
    selectable: mapped.provenance === "registrar_verified",
    selected: mapped.provenance === "registrar_verified",
  };
}

export interface ApplyPreviewResult {
  appliedCount: number;
  skippedCount: number;
  errors: string[];
}

/**
 * Explicitly applies ONLY user-selected, registrar-verified, non-ambiguous preview rows to the ledger.
 * Uses deterministic idempotency keys per (runId, appId) so partial failures or re-runs never double-apply.
 */
export function applyAllotmentPreviewToEngine(params: {
  engine: CapitalLedgerEngine;
  rows: AllotmentPreviewRow[];
  runId: string;
  checkedAt: string;
  bankDate: string;
  registrarLabel: string;
}): ApplyPreviewResult {
  let appliedCount = 0;
  let skippedCount = 0;
  const errors: string[] = [];

  for (const row of params.rows) {
    if (!row.selected || !row.applicationId || !row.mapped || row.needsManualPick) {
      skippedCount++;
      continue;
    }
    if (row.mapped.provenance !== "registrar_verified") {
      skippedCount++;
      continue;
    }
    const app = params.engine.applications.get(row.applicationId);
    if (!app) {
      skippedCount++;
      continue;
    }
    try {
      if (!app.submitted) {
        params.engine.submitApplication(app.id, params.checkedAt);
      }
      params.engine.recordAllotmentCheck({
        applicationId: app.id,
        checkedAt: params.checkedAt,
        bankDate: params.bankDate,
        status: row.mapped.status,
        allottedShares: row.mapped.allottedShares,
        provenance: "registrar_verified",
        rawNote: `${row.mapped.note} (${params.registrarLabel})`,
        idempotencyKey: `narada-${params.runId}-${app.id}`,
      });
      appliedCount++;
    } catch (err: unknown) {
      errors.push(`${row.investorFullName}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { appliedCount, skippedCount, errors };
}

function normalizeDiscountPaisa(discountPerSharePaisa: number | undefined): number {
  if (typeof discountPerSharePaisa !== "number" || !Number.isSafeInteger(discountPerSharePaisa) || discountPerSharePaisa <= 0) {
    return 0;
  }
  return discountPerSharePaisa;
}

/**
 * Computes net per-share issue price in integer paisa after subtracting any valid
 * Employee / Shareholder / Policyholder discount (clamped to >= 0; invalid/negative
 * discounts normalize to 0 so price is never overstated).
 */
export function computeAllotmentNetPricePaisa(
  pricePerSharePaisa: number,
  discountPerSharePaisa = 0
): number {
  if (!Number.isSafeInteger(pricePerSharePaisa) || pricePerSharePaisa <= 0) {
    return 0;
  }
  const safeDiscount = normalizeDiscountPaisa(discountPerSharePaisa);
  return Math.max(0, pricePerSharePaisa - safeDiscount);
}

/**
 * Computes total allotted value in integer paisa using exact integer arithmetic.
 * Rejects unsafe integer multiplication rather than silently losing precision.
 */
export function computeAllotmentValuePaisa(
  shares: number,
  pricePerSharePaisa: number,
  discountPerSharePaisa = 0
): number {
  if (!Number.isSafeInteger(shares) || shares <= 0) {
    return 0;
  }
  const netPricePaisa = computeAllotmentNetPricePaisa(pricePerSharePaisa, discountPerSharePaisa);
  const valuePaisa = shares * netPricePaisa;
  if (!Number.isSafeInteger(valuePaisa)) {
    throw new RangeError("Allotment value exceeds Number.MAX_SAFE_INTEGER");
  }
  return valuePaisa;
}

/** Guard preventing preview apply while a batch check is running, empty, or stale. */
export function canApplyAllotmentPreview(params: {
  running: boolean;
  selectedCount: number;
  stale?: boolean;
}): boolean {
  return !params.running && !params.stale && params.selectedCount > 0;
}

/**
 * Visibility rule for the 1-tap "Check remaining N PANs" CTA:
 * shown whenever a check has produced rows, no run is active, and unchecked saved PANs remain
 * (independent of whether the user is currently viewing Applied or All PANs).
 */
export function shouldShowCheckRemainingPans(params: {
  previewRowsCount: number;
  running: boolean;
  remainingUncheckedCount: number;
}): boolean {
  return params.previewRowsCount > 0 && !params.running && params.remainingUncheckedCount > 0;
}

/**
 * Returns deduplicated share-count choices for manual multi-bid resolution.
 * Enforces row.hasApplication so unlogged investors never show manual-pick controls.
 */
export function getManualPickShareOptions(row: AllotmentPreviewRow): number[] {
  if (!row.hasApplication || !row.needsManualPick || !row.candidateRecords || row.candidateRecords.length === 0) {
    return [];
  }
  const seen = new Set<number>();
  const out: number[] = [];
  for (const rec of row.candidateRecords) {
    const sh = Math.max(0, Math.floor(rec.allottedShares));
    if (!seen.has(sh)) {
      seen.add(sh);
      out.push(sh);
    }
  }
  return out;
}

/**
 * Formats allotted share rupee value using exact integer-paisa formatINR()
 * (e.g. ₹14,553 for retail, ₹13,878 for discounted Employee bid, ₹0 if discount === issue price).
 */
export function formatAllotmentRupees(
  shares: number,
  pricePerSharePaisa: number,
  discountPerSharePaisa = 0
): string {
  if (!Number.isSafeInteger(shares) || shares <= 0) return "";
  if (!Number.isSafeInteger(pricePerSharePaisa) || pricePerSharePaisa <= 0) return "";
  const valuePaisa = computeAllotmentValuePaisa(shares, pricePerSharePaisa, discountPerSharePaisa);
  return formatINR(valuePaisa);
}

export interface AllotmentSummaryCounts {
  allotted: number;
  notAllotted: number;
  verification: number;
  error: number;
  didNotApply: number;
  total: number;
}

/** Reconciles every preview row into mutually exclusive counts that always sum to total. */
export function summarizeAllotmentRows(rows: AllotmentPreviewRow[]): AllotmentSummaryCounts {
  let allotted = 0;
  let notAllotted = 0;
  let verification = 0;
  let error = 0;
  let didNotApply = 0;
  for (const r of rows) {
    if (r.group === "allotted") allotted++;
    else if (r.group === "not_allotted") notAllotted++;
    else if (r.group === "verification_required") verification++;
    else if (r.group === "error") error++;
    else didNotApply++;
  }
  return {
    allotted,
    notAllotted,
    verification,
    error,
    didNotApply,
    total: allotted + notAllotted + verification + error + didNotApply,
  };
}

/**
 * Defense-in-depth PAN sanitizer that strips full PANs, masked PANs (**** / XXXX / •••• / ####),
 * lowercase PANs, and hyphenated/spaced PAN-like tokens while leaving normal words intact.
 */
export function stripAllPanLikePatterns(text: string): string {
  return redactPanFromText(text)
    // Standard or hyphen/space-separated 10-char PAN (case-insensitive)
    .replace(/\b[A-Za-z]{5}[\s-]?\d{4}[\s-]?[A-Za-z]\b/g, "[REDACTED]")
    // Masked PANs with 4 digits (e.g. XXXXX0003X, *****1234F, AB***1234F)
    .replace(/(?<![A-Za-z0-9])[A-Za-z*#•]{5}[\s-]?\d{4}[\s-]?[A-Za-z*#•](?![A-Za-z0-9])/g, "[REDACTED]")
    // Masked PANs with masked middle digits (e.g. AAAAP****A, ABCDE####F, ABCDE••••F, AAAA*****A)
    .replace(/(?<![A-Za-z0-9])[A-Za-z*#•]{4,5}[*#•]{4,5}[A-Za-z0-9*#•](?![A-Za-z0-9])/g, "[REDACTED]")
    // Explicit 4+ consecutive mask characters (****, ••••, ####)
    .replace(/[*#•]{4,}/g, "[REDACTED]");
}

/**
 * Formats a clean, WhatsApp/family-ready allotment summary with ZERO PAN strings
 * (neither full PANs nor masked/unusual/malformed PAN patterns) and exact net discounted ₹ values.
 */
export function formatPanFreeAllotmentSummary(params: {
  ipoName: string;
  rows: AllotmentPreviewRow[];
  pricePerSharePaisa: number;
  checkedAt?: string;
}): string {
  const counts = summarizeAllotmentRows(params.rows);
  const statParts: string[] = [
    `Allotted: ${counts.allotted}`,
    `Not Allotted: ${counts.notAllotted}`,
  ];
  if (counts.verification > 0) statParts.push(`Verify: ${counts.verification}`);
  if (counts.error > 0) statParts.push(`Failed: ${counts.error}`);
  if (counts.didNotApply > 0) statParts.push(`Not Applied: ${counts.didNotApply}`);

  const lines: string[] = [
    `${params.ipoName} — Allotment Status`,
    statParts.join(" · "),
  ];

  const allottedRows = params.rows.filter((r) => r.group === "allotted");
  if (allottedRows.length > 0) {
    lines.push("");
    lines.push("Allotted:");
    for (const r of allottedRows) {
      const val = formatAllotmentRupees(
        r.allottedShares,
        params.pricePerSharePaisa,
        r.discountPerSharePaisa ?? 0
      );
      const detail =
        r.allottedShares > 0
          ? val
            ? `${r.allottedShares} sh (${val})`
            : `${r.allottedShares} sh`
          : "Allotted";
      lines.push(`• ${r.investorFullName} — ${detail}`);
    }
  }

  const verifyRows = params.rows.filter((r) => r.group === "verification_required");
  if (verifyRows.length > 0) {
    lines.push("");
    lines.push("Needs verification:");
    for (const r of verifyRows) {
      lines.push(`• ${r.investorFullName}`);
    }
  }

  const errorRows = params.rows.filter((r) => r.group === "error");
  if (errorRows.length > 0) {
    lines.push("");
    lines.push("Failed (retry):");
    for (const r of errorRows) {
      lines.push(`• ${r.investorFullName}`);
    }
  }

  return stripAllPanLikePatterns(lines.join("\n"));
}

/**
 * Deterministic canonical JSON fingerprint binding a cached per-IPO allotment result to:
 * - IPO identity, registrar & registrarOverride (selected registrar + company), pricing, lot size, and quota discounts
 * - Saved-PAN investor population
 * - Complete IPO application state (submitted/draft, allotmentStatus, allottedShares, Demat/bank, revision, and financial snapshot)
 * Uses unambiguous JSON serialization (no delimiter collisions) so any relevant mutation invalidates
 * cached previews and blocks Save until Refresh.
 */
export function computeAllotmentCacheFingerprint(params: {
  ipo: Pick<
    IpoRecord,
    "id" | "name" | "registrar" | "registrarOverride" | "upperBandPaisa" | "finalIssuePricePaisa" | "lotSize" | "quotas"
  >;
  investors: ReadonlyArray<Pick<InvestorAccount, "id" | "fullName" | "maskedPan" | "panHash">>;
  applications: ReadonlyArray<ApplicationRecord>;
  panVault: ReadonlyMap<string, string>;
}): string {
  const { ipo, investors, applications, panVault } = params;
  const price = ipo.finalIssuePricePaisa ?? ipo.upperBandPaisa;
  const ov = ipo.registrarOverride;

  const canonical = {
    v: 2,
    ipo: {
      id: ipo.id,
      name: ipo.name,
      registrar: ipo.registrar,
      registrarOverride: ov
        ? {
            registrar: ov.registrar,
            companyId: ov.companyId,
            companyName: ov.companyName,
            ipoIdentity: ov.ipoIdentity,
          }
        : null,
      price,
      lotSize: ipo.lotSize,
      quotas: {
        employee: ipo.quotas.employee.enabled ? ipo.quotas.employee.discountPerSharePaisa : null,
        shareholder: ipo.quotas.shareholder.enabled ? ipo.quotas.shareholder.discountPerSharePaisa : null,
        policyholder: ipo.quotas.policyholder.enabled ? ipo.quotas.policyholder.discountPerSharePaisa : null,
      },
    },
    investors: [...investors]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((inv) => {
        const pan = panVault.get(inv.id);
        return {
          id: inv.id,
          fullName: inv.fullName,
          maskedPan: inv.maskedPan,
          panHash: inv.panHash,
          hasPan: Boolean(pan && isValidPan(pan)),
        };
      }),
    applications: applications
      .filter((a) => a.ipoId === ipo.id)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((a) => ({
        id: a.id,
        investorId: a.investorId,
        dematId: a.dematId,
        bankId: a.bankId,
        category: a.category,
        lots: a.lots,
        revision: a.revision,
        submitted: a.submitted,
        allotmentStatus: a.allotmentStatus,
        allottedShares: a.allottedShares,
        allotmentCheckId: a.allotmentCheckId ?? null,
        allotmentProvenance: a.allotmentProvenance ?? null,
        cancelledPostBlock: Boolean(a.cancelledPostBlock),
        snapshot: {
          dematId: a.snapshot.dematId,
          maskedDemat: a.snapshot.maskedDemat,
          bankId: a.snapshot.bankId,
          bankName: a.snapshot.bankName,
          maskedBankAccount: a.snapshot.maskedBankAccount,
          category: a.snapshot.category,
          lots: a.snapshot.lots,
          sharesApplied: a.snapshot.sharesApplied,
          bidPricePerSharePaisa: a.snapshot.bidPricePerSharePaisa,
          discountPerSharePaisa: a.snapshot.discountPerSharePaisa,
          netBidPricePerSharePaisa: a.snapshot.netBidPricePerSharePaisa,
          appliedAmountPaisa: a.snapshot.appliedAmountPaisa,
          submittedAt: a.snapshot.submittedAt,
        },
      })),
  };

  return `v2:${JSON.stringify(canonical)}`;
}

export const STALE_CACHE_MINUTES = 15;

/** Formats relative freshness of a cached allotment check and flags checks >= 15m old as stale. */
export function formatCheckedAgeLabel(
  checkedAt: string,
  nowMs: number = Date.now()
): { label: string; isOld: boolean } {
  if (!checkedAt) return { label: "", isOld: false };
  const ts = new Date(checkedAt).getTime();
  if (Number.isNaN(ts)) return { label: "", isOld: false };
  const diffMin = Math.max(0, Math.floor((nowMs - ts) / 60_000));
  if (diffMin < 1) return { label: "Checked just now", isOld: false };
  if (diffMin < 60) {
    return { label: `Checked ${diffMin}m ago`, isOld: diffMin >= STALE_CACHE_MINUTES };
  }
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return { label: `Checked ${diffHr}h ago`, isOld: true };
  const diffDay = Math.floor(diffHr / 24);
  return { label: `Checked ${diffDay}d ago`, isOld: true };
}
