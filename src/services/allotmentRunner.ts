// One-tap Narada-style batch allotment checker runner, deduplicator, multi-bid matcher,
// preview builder, and explicit idempotent ledger applier.
// Strictly read-only during checking; only applyAllotmentPreviewToEngine() mutates the ledger.

import { normalizePan } from "../engine/hash";
import type { CapitalLedgerEngine } from "../engine/ledger";
import type { ApplicationRecord, InvestorAccount, SupportedRegistrar } from "../engine/types";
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
  let lastRetryAfterMs: number | undefined;
  for (let i = 0; i < uniqueEntries.length; i += batchSize) {
    if (params.signal.aborted) break;
    if (i > 0 && gapMs > 0) {
      await sleep(gapMs, params.signal);
      if (params.signal.aborted) break;
    }
    const { retryAfterMs } = await runChunk(uniqueEntries.slice(i, i + batchSize), false);
    if (retryAfterMs !== undefined) lastRetryAfterMs = retryAfterMs;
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

    const backoff = Math.max(RETRY_BACKOFF_MS[attempt] ?? 4000, lastRetryAfterMs ?? 0);
    lastRetryAfterMs = undefined;
    await sleep(backoff, params.signal);
    if (params.signal.aborted) break;

    for (let i = 0; i < retryable.length; i += batchSize) {
      if (params.signal.aborted) break;
      if (i > 0 && gapMs > 0) {
        await sleep(gapMs, params.signal);
        if (params.signal.aborted) break;
      }
      const { retryAfterMs } = await runChunk(retryable.slice(i, i + batchSize), true);
      if (retryAfterMs !== undefined) lastRetryAfterMs = retryAfterMs;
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

  for (const target of targets) {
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

    // Case 2: Single application for this investor in this IPO
    if (target.applications.length === 1) {
      const app = target.applications[0]!;
      const mapped = mapWorkerAllotmentResult(item.status, item.allottedShares, app.snapshot.sharesApplied);
      const prot = classifyAppProtection(app, mapped);
      rows.push({
        rowKey: `app:${app.id}`,
        investorId: target.investor.id,
        investorFullName: target.investor.fullName,
        maskedPan: target.investor.maskedPan,
        applicationId: app.id,
        category: app.category,
        sharesApplied: app.snapshot.sharesApplied,
        isDraft: !app.submitted,
        hasApplication: true,
        workerStatus: item.status,
        allottedShares: mapped.allottedShares,
        error: item.error,
        group: groupForMapped(mapped),
        mapped,
        needsManualPick: false,
        protectedReason: prot.protectedReason,
        selectable: prot.selectable,
        selected: prot.selected,
      });
      continue;
    }

    // Case 3: Multiple applications for the same investor in this IPO
    // If Worker returned not_found / error / rate_limited, apply uniformly (never auto-applied)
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

    // Group applications by appliedShares to match against item.records[]
    const records: WorkerAllotmentRecord[] =
      item.records && item.records.length > 0
        ? item.records
        : [{ appliedShares: item.appliedShares, allottedShares: item.allottedShares }];

    const appsByShares = new Map<number, ApplicationRecord[]>();
    for (const app of target.applications) {
      const list = appsByShares.get(app.snapshot.sharesApplied);
      if (list) list.push(app);
      else appsByShares.set(app.snapshot.sharesApplied, [app]);
    }

    for (const [shares, groupApps] of appsByShares.entries()) {
      const exactMatches = records.filter((r) => r.appliedShares === shares);
      const pool = exactMatches.length > 0 ? exactMatches : records;

      if (groupApps.length === 1) {
        const app = groupApps[0]!;
        const rec = exactMatches.length === 1 ? exactMatches[0]! : pool.length === 1 ? pool[0]! : undefined;
        if (rec) {
          const recStatus = rec.allottedShares > 0 ? "allotted" : "not_allotted";
          const mapped = mapWorkerAllotmentResult(recStatus, rec.allottedShares, app.snapshot.sharesApplied);
          const prot = classifyAppProtection(app, mapped);
          rows.push({
            rowKey: `app:${app.id}`,
            investorId: target.investor.id,
            investorFullName: target.investor.fullName,
            maskedPan: target.investor.maskedPan,
            applicationId: app.id,
            category: app.category,
            sharesApplied: app.snapshot.sharesApplied,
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
        } else {
          // Multiple records without exact single match -> require manual pick
          rows.push({
            rowKey: `app:${app.id}`,
            investorId: target.investor.id,
            investorFullName: target.investor.fullName,
            maskedPan: target.investor.maskedPan,
            applicationId: app.id,
            category: app.category,
            sharesApplied: app.snapshot.sharesApplied,
            isDraft: !app.submitted,
            hasApplication: true,
            workerStatus: item.status,
            allottedShares: 0,
            group: "verification_required",
            needsManualPick: true,
            candidateRecords: pool,
            selectable: false,
            selected: false,
          });
        }
      } else {
        // >=2 applications with identical appliedShares
        const distinctOutcomes = new Set(pool.map((r) => r.allottedShares));
        if (distinctOutcomes.size === 1 && pool.length >= 1) {
          // Unambiguous: every matching record has the exact same allottedShares
          const allotted = pool[0]!.allottedShares;
          const recStatus = allotted > 0 ? "allotted" : "not_allotted";
          for (const app of groupApps) {
            const mapped = mapWorkerAllotmentResult(recStatus, allotted, app.snapshot.sharesApplied);
            const prot = classifyAppProtection(app, mapped);
            rows.push({
              rowKey: `app:${app.id}`,
              investorId: target.investor.id,
              investorFullName: target.investor.fullName,
              maskedPan: target.investor.maskedPan,
              applicationId: app.id,
              category: app.category,
              sharesApplied: app.snapshot.sharesApplied,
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
          }
        } else {
          // Mixed outcomes for identical appliedShares -> DO NOT GUESS (Gemini Guardrail #3)
          for (const app of groupApps) {
            rows.push({
              rowKey: `app:${app.id}`,
              investorId: target.investor.id,
              investorFullName: target.investor.fullName,
              maskedPan: target.investor.maskedPan,
              applicationId: app.id,
              category: app.category,
              sharesApplied: app.snapshot.sharesApplied,
              isDraft: !app.submitted,
              hasApplication: true,
              workerStatus: item.status,
              allottedShares: 0,
              group: "verification_required",
              needsManualPick: true,
              candidateRecords: pool,
              selectable: false,
              selected: false,
            });
          }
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
