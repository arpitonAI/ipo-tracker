// Pure TypeScript Append-Only Capital Ledger, Allotment History & Timeline Auto-Settlement Engine
// Phase 3 Remediated — resolves all ChatGPT & Gemini Pro P0/P1 findings.

import { computePanHash, isValidPan, maskPan, normalizePan } from "./hash";
import {
  AllotmentCheckRecord,
  IpoRegistrarOverride,
  AllotmentProvenance,
  AllotmentStatus,
  ApplicationCategory,
  ApplicationEvent,
  ApplicationRecord,
  CapitalEvent,
  CapitalPosition,
  EngineStateSnapshot,
  ImmutableApplicationSnapshot,
  InvestorAccount,
  IpoRecord,
  Paisa,
  ReconciliationStatus,
  SettlementProvenance,
  TimelineHistoryEntry,
  assertSafeNonNegativeInt,
  assertSafePositiveInt,
  formatINR,
  safeMultiply,
} from "./types";
import { validateBackupSnapshot } from "./backup-validator";
import { repairBlankInvestorRows } from "./investorRows";
import {
  assertCapitalEventAllowedOnState,
  assertRestoredLedgerObeysEngineRules,
  getMaxEnabledQuotaDiscountPaisa,
  type CapitalEventRuleInput,
} from "./ledger-rules";
export { assertRestoredLedgerObeysEngineRules, type CapitalEventRuleInput };
import {
  checkDuplicateAndEligibility,
  computeExpectedSettlement,
  getEffectiveIssuePricePaisa,
  resolveRuleProfile,
  validateApplicationInputs,
  validateCategoryAndLotBounds,
  validateIsoWithTimezone,
} from "./rules";

export class CapitalLedgerEngine {
  public ipos: Map<string, IpoRecord> = new Map();
  public investors: Map<string, InvestorAccount> = new Map();
  public applications: Map<string, ApplicationRecord> = new Map();
  public panVault: Map<string, string> = new Map();
  public capitalEvents: CapitalEvent[] = [];
  public applicationEvents: ApplicationEvent[] = [];
  public allotmentChecks: AllotmentCheckRecord[] = [];
  public timelineHistory: TimelineHistoryEntry[] = [];

  private idempotencyIndex: Map<string, CapitalEvent> = new Map();
  private allotmentIdempotencyIndex: Map<string, { checkId: string; fingerprint: string }> = new Map();
  private eventSeq = 1;

  private nextId(prefix: string): string {
    const id = `${prefix}-${String(this.eventSeq++).padStart(4, "0")}`;
    return id;
  }

  public addIpo(ipo: IpoRecord): void {
    validateIsoWithTimezone(ipo.asbaUnlockDatetime, `IPO ${ipo.id} asbaUnlockDatetime`);
    for (const qKey of ["shareholder", "employee", "policyholder"] as const) {
      const q = ipo.quotas[qKey];
      if (q.enabled && q.discountPerSharePaisa >= ipo.upperBandPaisa) {
        throw new Error(
          `IPO ${ipo.id} quota ${qKey} discountPerSharePaisa (${q.discountPerSharePaisa}) must be strictly less than upperBandPaisa (${ipo.upperBandPaisa}).`
        );
      }
    }
    const cloned = structuredClone(ipo);
    cloned.timelineVersion = cloned.timelineVersion ?? 1;
    this.ipos.set(cloned.id, cloned);
  }

  public addInvestor(investor: InvestorAccount): void {
    this.investors.set(investor.id, structuredClone(investor));
  }

  /** Atomically stores a validated full PAN in panVault and syncs investor.maskedPan + investor.panHash. */
  public setInvestorPan(investorId: string, rawPan: string): void {
    const investor = this.investors.get(investorId);
    if (!investor) throw new Error(`Unknown investor: ${investorId}`);
    const pan = normalizePan(rawPan);
    if (!isValidPan(pan)) {
      throw new Error("PAN must be 5 uppercase letters, 4 digits, and 1 uppercase letter.");
    }
    investor.maskedPan = maskPan(pan);
    investor.panHash = computePanHash(pan);
    this.panVault.set(investorId, pan);
  }

  public removeInvestorPan(investorId: string): void {
    this.panVault.delete(investorId);
  }

  public clearPanVault(): void {
    this.panVault.clear();
  }

  public getSavedPanCount(): number {
    return this.panVault.size;
  }

  public hasSavedPans(): boolean {
    return this.panVault.size > 0;
  }

  public setIpoRegistrarOverride(ipoId: string, override: IpoRegistrarOverride | undefined): void {
    const ipo = this.ipos.get(ipoId);
    if (!ipo) throw new Error(`Unknown IPO: ${ipoId}`);
    if (override) {
      ipo.registrarOverride = structuredClone(override);
    } else {
      delete ipo.registrarOverride;
    }
  }

  private getInactiveApplicationIds(): Set<string> {
    const inactive = new Set<string>();
    for (const app of this.applications.values()) {
      const reversedIds = this.getReversedEventIds(app.id);
      let planned = 0;
      let blocked = 0;
      let mandateFailed = false;
      let planCancelled = false;
      for (const ev of this.capitalEvents) {
        if (ev.applicationId !== app.id || reversedIds.has(ev.eventId)) continue;
        if (ev.type === "PLAN_CONFIRMED") planned += ev.amountPaisa;
        if (ev.type === "PLAN_CANCELLED") {
          planned = Math.max(0, planned - ev.amountPaisa);
          planCancelled = true;
        }
        if (ev.type === "MANDATE_FAILED") {
          mandateFailed = true;
          planned = 0;
        }
        if (ev.type === "BLOCK_CONFIRMED") {
          blocked += ev.amountPaisa;
          planned = Math.max(0, planned - ev.amountPaisa);
        }
      }
      if ((mandateFailed && blocked === 0) || (planCancelled && planned === 0 && blocked === 0)) {
        inactive.add(app.id);
      }
    }
    return inactive;
  }

  private buildSnapshot(params: {
    appId: string;
    ipo: IpoRecord;
    investor: InvestorAccount;
    dematId: string;
    bankId: string;
    category: ApplicationCategory;
    lots: number;
    timestamp: string;
    freeze: boolean;
  }): ImmutableApplicationSnapshot {
    const { appId, ipo, investor, dematId, bankId, category, lots, timestamp, freeze } = params;
    const demat = investor.demats.find((d) => d.id === dematId);
    if (!demat) throw new Error(`Demat ${dematId} does not belong to ${investor.fullName}`);
    const bank = investor.banks.find((b) => b.id === bankId);
    if (!bank) throw new Error(`Bank ${bankId} does not belong to ${investor.fullName}`);

    const profile = resolveRuleProfile(ipo.board, ipo.openDate, ipo.issuerRuleElection);
    const { appliedAmountPaisa, discountPerSharePaisa } = validateCategoryAndLotBounds({
      ipo,
      category,
      lots,
      profile,
    });
    const netBidPrice = ipo.upperBandPaisa - discountPerSharePaisa;
    const sharesApplied = safeMultiply(lots, ipo.lotSize, "Shares applied");

    const snap: ImmutableApplicationSnapshot = {
      applicationId: appId,
      ipoId: ipo.id,
      ipoName: ipo.name,
      board: ipo.board,
      ruleProfileId: profile.id,
      ruleProfileVersion: profile.version,
      investorId: investor.id,
      investorFullName: investor.fullName,
      entityType: investor.entityType,
      panHash: investor.panHash,
      maskedPan: investor.maskedPan,
      dematId: demat.id,
      maskedDemat: demat.maskedDemat,
      bankId: bank.id,
      bankName: bank.bankName,
      maskedBankAccount: bank.maskedAccount,
      category,
      lots,
      sharesApplied,
      bidPricePerSharePaisa: ipo.upperBandPaisa,
      discountPerSharePaisa,
      netBidPricePerSharePaisa: netBidPrice,
      appliedAmountPaisa,
      submittedAt: timestamp,
    };
    return freeze ? Object.freeze(snap) : snap;
  }

  // -------------------------------------------------------------------------
  // 1. Application Creation, Revision Conflict Detection & Immutable Snapshot
  // -------------------------------------------------------------------------

  public createApplication(params: {
    applicationId?: string;
    ipoId: string;
    investorId: string;
    dematId: string;
    bankId: string;
    category: ApplicationCategory;
    lots: number;
    timestamp: string;
    submitted?: boolean;
    deviceId?: string;
  }): ApplicationRecord {
    const ipo = this.ipos.get(params.ipoId);
    if (!ipo) throw new Error(`Unknown IPO: ${params.ipoId}`);
    const investor = this.investors.get(params.investorId);
    if (!investor) throw new Error(`Unknown investor: ${params.investorId}`);

    validateApplicationInputs({
      investorId: params.investorId,
      dematId: params.dematId,
      category: params.category,
      lots: params.lots,
      pricePaisa: ipo.upperBandPaisa,
    });

    const dup = checkDuplicateAndEligibility({
      ipo,
      investor,
      category: params.category,
      existingApplications: [...this.applications.values()],
      inactiveApplicationIds: this.getInactiveApplicationIds(),
    });
    if (!dup.allowed) {
      const detail = dup.conflictingApplicationId
        ? ` (Rule ${dup.ruleCode}, conflicts with ${dup.conflictingApplicationId})`
        : ` (Rule ${dup.ruleCode})`;
      throw new Error(`${dup.plainMessage}${detail}`);
    }

    const appId = params.applicationId ?? this.nextId("APP");
    const submitted = params.submitted ?? false;
    const snapshot = this.buildSnapshot({
      appId,
      ipo,
      investor,
      dematId: params.dematId,
      bankId: params.bankId,
      category: params.category,
      lots: params.lots,
      timestamp: params.timestamp,
      freeze: submitted,
    });

    const record: ApplicationRecord = {
      id: appId,
      ipoId: ipo.id,
      investorId: investor.id,
      dematId: params.dematId,
      bankId: params.bankId,
      category: params.category,
      lots: params.lots,
      revision: 1,
      submitted,
      snapshot,
      allotmentStatus: "not_checked",
      allottedShares: 0,
    };

    this.applications.set(appId, record);
    this.applicationEvents.push({
      eventId: this.nextId("AEV"),
      applicationId: appId,
      type: record.submitted ? "APPLICATION_SUBMITTED" : "APPLICATION_PLANNED",
      timestamp: params.timestamp,
      revision: 1,
      deviceId: params.deviceId,
      payload: {
        lots: params.lots,
        category: params.category,
        appliedAmountPaisa: snapshot.appliedAmountPaisa,
      },
    });

    return record;
  }

  public updateApplication(params: {
    applicationId: string;
    expectedRevision: number;
    deviceId: string;
    timestamp: string;
    changes: { lots?: number; bankId?: string; dematId?: string };
  }): { applied: boolean; conflict?: boolean; record: ApplicationRecord } {
    const app = this.applications.get(params.applicationId);
    if (!app) throw new Error(`Unknown application: ${params.applicationId}`);
    const ipo = this.ipos.get(app.ipoId);
    if (!ipo) throw new Error(`Unknown IPO: ${app.ipoId}`);
    const investor = this.investors.get(app.investorId);
    if (!investor) throw new Error(`Unknown investor: ${app.investorId}`);

    if (app.submitted) {
      throw new Error(
        `Cannot mutate submitted application ${app.id}: submission snapshot is immutable.`
      );
    }

    if (params.expectedRevision !== app.revision) {
      app.pendingConflict = {
        deviceId: params.deviceId,
        staleRevision: params.expectedRevision,
        proposedChanges: { ...params.changes },
        status: "awaiting_user_resolution",
      };
      this.applicationEvents.push({
        eventId: this.nextId("AEV"),
        applicationId: app.id,
        type: "CONFLICT_DETECTED",
        timestamp: params.timestamp,
        revision: app.revision,
        deviceId: params.deviceId,
        payload: {
          expectedRevision: params.expectedRevision,
          currentRevision: app.revision,
          proposedChanges: params.changes,
        },
      });
      return { applied: false, conflict: true, record: app };
    }

    const nextLots = params.changes.lots ?? app.lots;
    const nextBankId = params.changes.bankId ?? app.bankId;
    const nextDematId = params.changes.dematId ?? app.dematId;

    // Validate ownership + category/lot bounds before mutating draft
    const draftPreviewSnapshot = this.buildSnapshot({
      appId: app.id,
      ipo,
      investor,
      dematId: nextDematId,
      bankId: nextBankId,
      category: app.category,
      lots: nextLots,
      timestamp: params.timestamp,
      freeze: false,
    });

    const prevAppliedAmountPaisa = app.snapshot.appliedAmountPaisa;
    const prevPlannedPosition = this.computePosition(app.id, params.timestamp).plannedAmountPaisa;

    app.lots = nextLots;
    app.bankId = nextBankId;
    app.dematId = nextDematId;
    app.snapshot = draftPreviewSnapshot;
    app.revision += 1;

    // Gemini Phase 5 Note 3: If this draft already has active planned exposure and its lots changed,
    // emit a PLAN_CONFIRMED / PLAN_CANCELLED delta event so capital exposure stays exact.
    if (prevPlannedPosition > 0 && draftPreviewSnapshot.appliedAmountPaisa !== prevAppliedAmountPaisa) {
      const deltaPaisa = draftPreviewSnapshot.appliedAmountPaisa - prevAppliedAmountPaisa;
      const bankDate = params.timestamp.slice(0, 10);
      if (deltaPaisa > 0) {
        this.appendCapitalEvent({
          idempotencyKey: `plan-delta-${app.id}-rev${app.revision}`,
          applicationId: app.id,
          type: "PLAN_CONFIRMED",
          amountPaisa: deltaPaisa,
          bankTransactionDate: bankDate,
          serverReceivedAt: params.timestamp,
          note: `Draft lots updated to ${nextLots}: +${formatINR(deltaPaisa)} planned exposure`,
        });
      } else {
        const cancelPaisa = Math.min(prevPlannedPosition, Math.abs(deltaPaisa));
        if (cancelPaisa > 0) {
          this.appendCapitalEvent({
            idempotencyKey: `plan-delta-${app.id}-rev${app.revision}`,
            applicationId: app.id,
            type: "PLAN_CANCELLED",
            amountPaisa: cancelPaisa,
            bankTransactionDate: bankDate,
            serverReceivedAt: params.timestamp,
            note: `Draft lots updated to ${nextLots}: -${formatINR(cancelPaisa)} planned exposure`,
          });
        }
      }
    }

    this.applicationEvents.push({
      eventId: this.nextId("AEV"),
      applicationId: app.id,
      type: "APPLICATION_UPDATED",
      timestamp: params.timestamp,
      revision: app.revision,
      deviceId: params.deviceId,
      payload: params.changes,
    });
    return { applied: true, conflict: false, record: app };
  }

  public submitApplication(applicationId: string, timestamp: string): ApplicationRecord {
    const app = this.applications.get(applicationId);
    if (!app) throw new Error(`Unknown application: ${applicationId}`);
    if (app.submitted) {
      throw new Error(`Application ${app.id} is already submitted (repeat submission rejected).`);
    }
    const ipo = this.ipos.get(app.ipoId);
    if (!ipo) throw new Error(`Unknown IPO: ${app.ipoId}`);
    const investor = this.investors.get(app.investorId);
    if (!investor) throw new Error(`Unknown investor: ${app.investorId}`);

    validateApplicationInputs({
      investorId: app.investorId,
      dematId: app.dematId,
      category: app.category,
      lots: app.lots,
      pricePaisa: ipo.upperBandPaisa,
    });

    const dup = checkDuplicateAndEligibility({
      ipo,
      investor,
      category: app.category,
      existingApplications: [...this.applications.values()],
      inactiveApplicationIds: this.getInactiveApplicationIds(),
      excludeApplicationId: app.id,
    });
    if (!dup.allowed) {
      throw new Error(`${dup.plainMessage} (Rule ${dup.ruleCode})`);
    }

    // Rebuild and freeze definitive immutable snapshot from latest validated draft fields
    app.snapshot = this.buildSnapshot({
      appId: app.id,
      ipo,
      investor,
      dematId: app.dematId,
      bankId: app.bankId,
      category: app.category,
      lots: app.lots,
      timestamp,
      freeze: true,
    });
    app.submitted = true;
    app.revision += 1;

    this.applicationEvents.push({
      eventId: this.nextId("AEV"),
      applicationId: app.id,
      type: "APPLICATION_SUBMITTED",
      timestamp,
      revision: app.revision,
      payload: {
        snapshotLocked: true,
        lots: app.lots,
        bankId: app.bankId,
        dematId: app.dematId,
        appliedAmountPaisa: app.snapshot.appliedAmountPaisa,
        ruleProfileId: app.snapshot.ruleProfileId,
        ruleProfileVersion: app.snapshot.ruleProfileVersion,
      },
    });
    return app;
  }

  // -------------------------------------------------------------------------
  // 2. Manual Final Issue Price Override & IPO Timeline Updates (Delay +24h)
  // -------------------------------------------------------------------------

  public setFinalIssuePrice(ipoId: string, finalPricePaisa: Paisa, note: string): void {
    const ipo = this.ipos.get(ipoId);
    if (!ipo) throw new Error(`Unknown IPO: ${ipoId}`);
    assertSafePositiveInt(finalPricePaisa, "Final issue price");
    const maxEnabledDiscount = getMaxEnabledQuotaDiscountPaisa(ipo);
    if (finalPricePaisa <= maxEnabledDiscount) {
      throw new Error(
        `Final issue price (${formatINR(finalPricePaisa)}) must be strictly greater than the maximum enabled quota discount (${formatINR(maxEnabledDiscount)}).`
      );
    }
    // Also guard against existing applications whose quota may have been disabled after bidding.
    for (const app of this.applications.values()) {
      if (app.ipoId === ipoId && finalPricePaisa <= app.snapshot.discountPerSharePaisa) {
        throw new Error(
          `Final issue price (${formatINR(finalPricePaisa)}) must be strictly greater than application ${app.id} discount (${formatINR(app.snapshot.discountPerSharePaisa)}).`
        );
      }
    }
    // Never mutates immutable application snapshots
    ipo.finalIssuePricePaisa = finalPricePaisa;
    ipo.finalPriceOverrideNote = note;
  }

  public updateIpoTimeline(params: {
    ipoId: string;
    newAllotmentDate?: string;
    newAsbaUnlockDatetime: string;
    reason: string;
    source: string;
    changedAt: string;
  }): TimelineHistoryEntry {
    const ipo = this.ipos.get(params.ipoId);
    if (!ipo) throw new Error(`Unknown IPO: ${params.ipoId}`);
    validateIsoWithTimezone(params.newAsbaUnlockDatetime, "newAsbaUnlockDatetime");
    validateIsoWithTimezone(params.changedAt, "changedAt");

    const nextVersion = (ipo.timelineVersion ?? 1) + 1;
    const entry: TimelineHistoryEntry = {
      id: this.nextId("TLH"),
      ipoId: ipo.id,
      changedAt: params.changedAt,
      previousAllotmentDate: ipo.allotmentDate,
      newAllotmentDate: params.newAllotmentDate ?? ipo.allotmentDate,
      previousUnlockDatetime: ipo.asbaUnlockDatetime,
      newUnlockDatetime: params.newAsbaUnlockDatetime,
      reason: params.reason,
      source: params.source,
      timelineVersion: nextVersion,
    };

    ipo.allotmentDate = entry.newAllotmentDate;
    ipo.asbaUnlockDatetime = entry.newUnlockDatetime;
    // A date/source change is a revision, NOT a verification. Preserve the prior
    // timelineVerifiedAt; revised timelines cannot auto-settle until
    // verifyIpoTimeline() explicitly re-verifies the new date/source.
    ipo.timelineStatus = "revised";
    ipo.timelineVersion = nextVersion;
    this.timelineHistory.push(entry);

    // Append compensating EVENT_REVERSED for any active TIMELINE_SETTLEMENT_ESTIMATED events on this IPO.
    // Bank-confirmed events are NEVER touched.
    const bankDate = params.changedAt.slice(0, 10);
    for (const app of this.applications.values()) {
      if (app.ipoId !== ipo.id) continue;
      const reversedIds = this.getReversedEventIds(app.id);
      const activeEstimates = this.capitalEvents.filter(
        (ev) =>
          ev.applicationId === app.id &&
          ev.type === "TIMELINE_SETTLEMENT_ESTIMATED" &&
          !reversedIds.has(ev.eventId)
      );
      for (const est of activeEstimates) {
        this.appendCapitalEvent({
          idempotencyKey: `rev-tl-est-${est.eventId}-v${nextVersion}`,
          applicationId: app.id,
          type: "EVENT_REVERSED",
          amountPaisa: 0,
          bankTransactionDate: bankDate,
          serverReceivedAt: params.changedAt,
          reversesEventId: est.eventId,
          note: `Timeline revised to v${nextVersion} (${params.reason}): invalidated prior timeline estimate.`,
        });
      }
    }

    return entry;
  }

  public delayUnlockBy24h(ipoId: string, changedAt: string, reason = "User tapped Delay +24h"): TimelineHistoryEntry {
    const ipo = this.ipos.get(ipoId);
    if (!ipo) throw new Error(`Unknown IPO: ${ipoId}`);
    const currentMs = Date.parse(ipo.asbaUnlockDatetime);
    if (Number.isNaN(currentMs)) {
      throw new Error(`Invalid asbaUnlockDatetime on IPO ${ipo.id}: ${ipo.asbaUnlockDatetime}`);
    }
    const nextMs = currentMs + 24 * 60 * 60 * 1000;
    // Format back into ISO-8601 +05:30 IST
    const istDate = new Date(nextMs + 5.5 * 60 * 60 * 1000);
    const yyyy = istDate.getUTCFullYear();
    const mm = String(istDate.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(istDate.getUTCDate()).padStart(2, "0");
    const hh = String(istDate.getUTCHours()).padStart(2, "0");
    const mi = String(istDate.getUTCMinutes()).padStart(2, "0");
    const ss = String(istDate.getUTCSeconds()).padStart(2, "0");
    const nextIso = `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}+05:30`;

    return this.updateIpoTimeline({
      ipoId,
      newAsbaUnlockDatetime: nextIso,
      reason,
      source: "Manual user override (+24h)",
      changedAt,
    });
  }

  /**
   * Explicitly (re-)verify the IPO timeline after a revision, or confirm an estimated timeline.
   * Only this call (never a timestamp change) makes timeline auto-settlement eligible again.
   */
  public verifyIpoTimeline(params: { ipoId: string; verifiedAt: string; source: string }): TimelineHistoryEntry {
    const ipo = this.ipos.get(params.ipoId);
    if (!ipo) throw new Error(`Unknown IPO: ${params.ipoId}`);
    validateIsoWithTimezone(params.verifiedAt, "verifiedAt");
    if (!params.source || !params.source.trim()) {
      throw new Error("Timeline verification requires a non-empty source");
    }
    const entry: TimelineHistoryEntry = {
      id: this.nextId("TLH"),
      ipoId: ipo.id,
      changedAt: params.verifiedAt,
      previousAllotmentDate: ipo.allotmentDate,
      newAllotmentDate: ipo.allotmentDate,
      previousUnlockDatetime: ipo.asbaUnlockDatetime,
      newUnlockDatetime: ipo.asbaUnlockDatetime,
      reason: `Timeline verified (was ${ipo.timelineStatus})`,
      source: params.source.trim(),
      timelineVersion: ipo.timelineVersion ?? 1,
    };
    ipo.timelineStatus = "verified";
    ipo.timelineVerifiedAt = params.verifiedAt;
    ipo.timelineSource = params.source.trim();
    this.timelineHistory.push(entry);
    return entry;
  }

  public withdrawIpo(ipoId: string, timestamp: string, bankDate: string): void {
    const ipo = this.ipos.get(ipoId);
    if (!ipo) throw new Error(`Unknown IPO: ${ipoId}`);
    ipo.issueWithdrawn = true;
    ipo.status = "withdrawn";

    for (const app of this.applications.values()) {
      if (app.ipoId !== ipoId) continue;
      const pos = this.computePosition(app.id, timestamp);
      if (pos.confirmedBlockedPaisa > 0) {
        this.appendCapitalEvent({
          idempotencyKey: `withdraw-${ipoId}-${app.id}`,
          applicationId: app.id,
          type: "IPO_WITHDRAWN",
          amountPaisa: 0,
          bankTransactionDate: bankDate,
          serverReceivedAt: timestamp,
          expectedDebitPaisa: 0,
          expectedReleasePaisa: pos.confirmedBlockedPaisa,
          note: "IPO withdrawn by issuer — 100% blocked funds eligible for release on refund/unlock date.",
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // 3. Append-Only Allotment Check History (with Validation & Manual Protection)
  // -------------------------------------------------------------------------

  public recordAllotmentCheck(params: {
    applicationId: string;
    checkedAt: string;
    bankDate: string;
    status: AllotmentStatus;
    allottedShares: number;
    provenance: AllotmentProvenance;
    errorClass?: string;
    rawNote?: string;
    /** Mandatory: every allotment check must carry an explicit, non-blank idempotency key (Pass 3). */
    idempotencyKey: string;
    forceOverrideManual?: boolean;
  }): AllotmentCheckRecord {
    // Pass 3 Blocker 1: idempotencyKey is mandatory. Reject missing / non-string / blank keys
    // BEFORE touching any state, so an omitted key can never bypass duplicate protection.
    const rawKey: unknown = (params as { idempotencyKey?: unknown } | null | undefined)?.idempotencyKey;
    if (typeof rawKey !== "string" || rawKey.trim().length === 0) {
      throw new Error(
        "recordAllotmentCheck() requires a non-blank string idempotencyKey; missing, non-string or whitespace-only keys are rejected."
      );
    }
    const idempotencyKey = rawKey.trim();
    const app = this.applications.get(params.applicationId);
    if (!app) throw new Error(`Unknown application: ${params.applicationId}`);
    const ipo = this.ipos.get(app.ipoId);
    if (!ipo) throw new Error(`Unknown IPO: ${app.ipoId}`);

    // Draft guard: an unsubmitted application cannot receive an allotment result.
    if (!app.submitted) {
      throw new Error(
        `Application ${app.id} is still a draft (not submitted); allotment results cannot be recorded against drafts.`
      );
    }

    // Idempotency: same key + same canonical check payload => return original check (no duplicate).
    // Same key + different payload => conflict.
    const checkFingerprint = JSON.stringify([
      params.applicationId,
      params.status,
      params.allottedShares,
      params.provenance,
      params.errorClass ?? null,
      params.rawNote ?? null,
      params.checkedAt,
      params.bankDate,
      Boolean(params.forceOverrideManual),
    ]);
    {
      const prior = this.allotmentIdempotencyIndex.get(idempotencyKey);
      if (prior) {
        if (prior.fingerprint !== checkFingerprint) {
          throw new Error(
            `Idempotency key conflict on allotment check "${idempotencyKey}": payload differs from original check ${prior.checkId}.`
          );
        }
        const original = this.allotmentChecks.find((c) => c.checkId === prior.checkId);
        if (original) return original;
      }
    }

    // 1. Validate allottedShares bounds and integer safety
    assertSafeNonNegativeInt(params.allottedShares, "allottedShares");
    const sharesApplied = app.snapshot.sharesApplied;
    if (params.allottedShares > sharesApplied) {
      throw new Error(
        `Allotted shares (${params.allottedShares}) cannot exceed applied shares (${sharesApplied}) for application ${app.id}.`
      );
    }

    // 2. Enforce status/share consistency
    const isAuthoritativeStatus =
      params.status === "allotted" ||
      params.status === "partial" ||
      params.status === "not_allotted";

    if (params.status === "not_allotted" && params.allottedShares !== 0) {
      throw new Error("not_allotted status must have exactly 0 allottedShares");
    }
    if (params.status === "partial" && (params.allottedShares <= 0 || params.allottedShares >= sharesApplied)) {
      throw new Error(
        `partial status requires 0 < allottedShares < ${sharesApplied} (got ${params.allottedShares})`
      );
    }
    if (params.status === "allotted" && (params.allottedShares <= 0 || params.allottedShares !== sharesApplied)) {
      throw new Error(
        `allotted status requires allottedShares === applied shares (${sharesApplied}) and > 0 (got ${params.allottedShares})`
      );
    }
    if (!isAuthoritativeStatus && params.allottedShares !== 0) {
      throw new Error(`${params.status} status must have 0 allottedShares`);
    }

    // 3. Enforce provenance/status eligibility matrix
    if (params.provenance === "worker_error" && isAuthoritativeStatus) {
      throw new Error(
        `Provenance "worker_error" cannot produce authoritative allotment status "${params.status}".`
      );
    }

    // Gemini Phase 5 Note 2: Pre-compute and validate expected settlement BEFORE mutating
    // any state (allotmentChecks, idempotency index, applicationEvents, or app fields).
    const willEmitAllotmentEvent =
      isAuthoritativeStatus &&
      (params.provenance === "registrar_verified" || params.provenance === "manual_confirmed") &&
      !(app.allotmentProvenance === "manual_confirmed" && params.provenance !== "manual_confirmed" && !params.forceOverrideManual);
    const precomputedExpected = willEmitAllotmentEvent
      ? computeExpectedSettlement({
          confirmedBlockedPaisa: this.computePosition(app.id, params.checkedAt).confirmedBlockedPaisa,
          allottedShares: params.allottedShares,
          effectiveIssuePricePaisa: getEffectiveIssuePricePaisa(ipo),
          discountPerSharePaisa: app.snapshot.discountPerSharePaisa,
        })
      : null;

    const check: AllotmentCheckRecord = {
      checkId: this.nextId("CHK"),
      applicationId: app.id,
      checkedAt: params.checkedAt,
      status: params.status,
      allottedShares: params.allottedShares,
      provenance: params.provenance,
      errorClass: params.errorClass,
      rawNote: params.rawNote,
      overriddenByManual: params.provenance === "manual_confirmed",
      idempotencyKey,
      idempotencyFingerprint: checkFingerprint,
    };
    this.allotmentChecks.push(check);
    this.allotmentIdempotencyIndex.set(idempotencyKey, { checkId: check.checkId, fingerprint: checkFingerprint });

    this.applicationEvents.push({
      eventId: this.nextId("AEV"),
      applicationId: app.id,
      type: "ALLOTMENT_CHECKED",
      timestamp: params.checkedAt,
      revision: app.revision,
      payload: {
        checkId: check.checkId,
        status: params.status,
        allottedShares: params.allottedShares,
        provenance: params.provenance,
      },
    });

    // 4. Protect manual_confirmed outcomes from non-manual overwrites, AND protect any existing
    // authoritative outcome (registrar_verified or manual_confirmed: allotted/partial/not_allotted)
    // from being overwritten by a later worker_error (error_unavailable / verification_required).
    const manualProtected =
      app.allotmentProvenance === "manual_confirmed" &&
      params.provenance !== "manual_confirmed" &&
      !params.forceOverrideManual;
    const existingIsAuthoritative =
      app.allotmentStatus === "allotted" ||
      app.allotmentStatus === "partial" ||
      app.allotmentStatus === "not_allotted";
    const authoritativeProtected =
      existingIsAuthoritative &&
      (app.allotmentProvenance === "registrar_verified" || app.allotmentProvenance === "manual_confirmed") &&
      params.provenance === "worker_error" &&
      params.status === "error_unavailable";

    app.latestCheckStatus = params.status;
    app.latestCheckErrorClass = params.errorClass;

    if (manualProtected || authoritativeProtected) {
      app.hasUnresolvedLatestCheck =
        authoritativeProtected ||
        params.status !== app.allotmentStatus ||
        params.allottedShares !== app.allottedShares;
      return check;
    }

    // Update effective application allotment state
    app.allotmentStatus = params.status;
    app.allottedShares = params.allottedShares;
    app.allotmentCheckId = check.checkId;
    app.allotmentProvenance = params.provenance;
    app.hasUnresolvedLatestCheck = !isAuthoritativeStatus;

    // Only authoritative outcomes from eligible provenance emit ALLOTMENT_RESULT.
    // v3 rule: ALLOTMENT_RESULT NEVER increases bankConfirmedDebitedPaisa.
    if (precomputedExpected) {
      const expected = precomputedExpected;

      this.appendCapitalEvent({
        // Ledger key is namespaced separately from the allotment-check key so the two
        // idempotency domains can never collide.
        idempotencyKey: `allot-ev-${idempotencyKey}`,
        applicationId: app.id,
        type: "ALLOTMENT_RESULT",
        amountPaisa: 0,
        bankTransactionDate: params.bankDate,
        serverReceivedAt: params.checkedAt,
        allotmentCheckId: check.checkId,
        expectedDebitPaisa: expected.expectedDebitPaisa,
        expectedReleasePaisa: expected.expectedReleasePaisa,
        note: `Allotment result: ${params.status} (${params.allottedShares} shares)`,
      });
    }

    return check;
  }

  public getAllotmentHistory(applicationId: string): AllotmentCheckRecord[] {
    return this.allotmentChecks.filter((c) => c.applicationId === applicationId);
  }

  // -------------------------------------------------------------------------
  // 4. Append-Only Capital Events with Strict Guards & Reversals
  // -------------------------------------------------------------------------

  /**
   * Pass 4: the complete set of write-time ledger rules for one new capital event, evaluated against
   * the events already recorded (draft policy, safe amounts, bank evidence + duplicate bank reference,
   * positive bank amounts, over-block / over-debit / over-release conservation, refund linkage,
   * chronology, reversed-debit and cumulative-refund limits, and reversal policy).
   * Shared by appendCapitalEvent() and by backup restore replay, so a restored ledger must satisfy
   * exactly the rules the live engine enforces. Throws on violation; never mutates state.
   */
  public assertCapitalEventAllowed(params: CapitalEventRuleInput): ApplicationRecord {
    return assertCapitalEventAllowedOnState(
      {
        ipos: this.ipos,
        investors: this.investors,
        applications: this.applications,
        capitalEvents: this.capitalEvents,
      },
      params
    );
  }

  public appendCapitalEvent(params: {
    eventId?: string;
    idempotencyKey: string;
    applicationId: string;
    type: CapitalEvent["type"];
    amountPaisa: Paisa;
    bankTransactionDate: string;
    serverReceivedAt: string;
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
  }): { applied: boolean; noop: boolean; event: CapitalEvent } {
    // 1. Idempotent retry check with payload-conflict protection
    const existing = this.idempotencyIndex.get(params.idempotencyKey);
    if (existing) {
      // Compare the complete immutable business payload. eventId is server-assigned and
      // serverReceivedAt is receipt metadata (an offline retry may arrive later), so both
      // are excluded; every other material field must match exactly.
      type Canon = {
        applicationId: string;
        type: string;
        amountPaisa: number;
        bankTransactionDate: string;
        evidenceReference?: string;
        allotmentCheckId?: string;
        expectedDebitPaisa?: number;
        expectedReleasePaisa?: number;
        reversesEventId?: string;
        refundsDebitEventId?: string;
        exceptionLeg?: string;
        exceptionReason?: string;
        timelineVersion?: number;
        timelineUnlockDatetime?: string;
        timelineSource?: string;
        note?: string;
      };
      const canon = (e: Canon) =>
        JSON.stringify([
          e.applicationId,
          e.type,
          e.amountPaisa,
          e.bankTransactionDate,
          e.evidenceReference ?? null,
          e.allotmentCheckId ?? null,
          e.expectedDebitPaisa ?? null,
          e.expectedReleasePaisa ?? null,
          e.reversesEventId ?? null,
          e.refundsDebitEventId ?? null,
          e.exceptionLeg ?? null,
          e.exceptionReason ?? null,
          e.timelineVersion ?? null,
          e.timelineUnlockDatetime ?? null,
          e.timelineSource ?? null,
          e.note ?? null,
        ]);
      if (canon(existing) !== canon(params)) {
        throw new Error(
          `Idempotency key conflict on "${params.idempotencyKey}": payload differs from original event ${existing.eventId}.`
        );
      }
      return { applied: false, noop: true, event: existing };
    }

    const app = this.assertCapitalEventAllowed(params);

    if (params.type === "BID_CANCELLED_POST_BLOCK") {
      app.cancelledPostBlock = true;
    }

    const event: CapitalEvent = {
      eventId: params.eventId ?? this.nextId("EV"),
      idempotencyKey: params.idempotencyKey,
      applicationId: app.id,
      ipoId: app.ipoId,
      investorId: app.investorId,
      type: params.type,
      amountPaisa: params.amountPaisa,
      bankTransactionDate: params.bankTransactionDate,
      serverReceivedAt: params.serverReceivedAt,
      evidenceReference: params.evidenceReference,
      allotmentCheckId: params.allotmentCheckId,
      expectedDebitPaisa: params.expectedDebitPaisa,
      expectedReleasePaisa: params.expectedReleasePaisa,
      reversesEventId: params.reversesEventId,
      refundsDebitEventId: params.refundsDebitEventId,
      exceptionLeg: params.exceptionLeg,
      exceptionReason: params.exceptionReason,
      timelineVersion: params.timelineVersion,
      timelineUnlockDatetime: params.timelineUnlockDatetime,
      timelineSource: params.timelineSource,
      note: params.note,
    };

    this.capitalEvents.push(event);
    this.idempotencyIndex.set(event.idempotencyKey, event);
    return { applied: true, noop: false, event };
  }

  /**
   * Appends a TIMELINE_SETTLEMENT_ESTIMATED audit event for an eligible application
   * once the IPO's ASBA unlock window has passed on a VERIFIED timeline.
   *
   * Re-sync safe (Gemini P1-1): if an active estimate exists and its
   * (expectedDebit, expectedRelease, timelineVersion, allotmentCheckId) match the
   * current projection, this is a no-op. If the projection changed (manual bank leg
   * confirmation, release delay flag, final price change) or dropped to zero, the
   * prior estimate is reversed with a compensating EVENT_REVERSED and, when the new
   * auto total is > 0, a fresh estimate is appended under a versioned key that
   * includes the amounts and a monotonic revision counter, so it never collides.
   */
  public recordTimelineSettlementEstimate(
    applicationId: string,
    nowIso: string
  ): { applied: boolean; noop: boolean; event: CapitalEvent } | null {
    const app = this.applications.get(applicationId);
    if (!app) throw new Error(`Unknown application: ${applicationId}`);
    const ipo = this.ipos.get(app.ipoId);
    if (!ipo) throw new Error(`Unknown IPO: ${app.ipoId}`);

    const pos = this.computePosition(applicationId, nowIso);
    const projDebit = pos.timelineAutoDebitedPaisa;
    const projRelease = pos.timelineAutoReleasedPaisa;
    const projTotal = projDebit + projRelease;
    const tlVersion = ipo.timelineVersion ?? 1;
    const checkId = app.allotmentCheckId ?? "none";

    const reversedIds = this.getReversedEventIds(app.id);
    const active = this.capitalEvents.filter(
      (ev) =>
        ev.applicationId === app.id &&
        ev.type === "TIMELINE_SETTLEMENT_ESTIMATED" &&
        !reversedIds.has(ev.eventId)
    );

    const matches = (ev: CapitalEvent) =>
      (ev.expectedDebitPaisa ?? 0) === projDebit &&
      (ev.expectedReleasePaisa ?? 0) === projRelease &&
      (ev.timelineVersion ?? 1) === tlVersion &&
      (ev.allotmentCheckId ?? "none") === checkId;

    if (projTotal > 0 && active.length === 1 && matches(active[0])) {
      return { applied: false, noop: true, event: active[0] };
    }
    if (projTotal === 0 && active.length === 0) {
      return null;
    }

    let lastReversal: CapitalEvent | null = null;
    for (const est of active) {
      const rev = this.appendCapitalEvent({
        idempotencyKey: `rev-tl-est-${est.eventId}-resync-${this.eventSeq}`,
        applicationId: app.id,
        type: "EVENT_REVERSED",
        amountPaisa: 0,
        bankTransactionDate: nowIso.slice(0, 10),
        serverReceivedAt: nowIso,
        reversesEventId: est.eventId,
        note: `Timeline estimate re-sync: prior estimate superseded (projected est. debit ${formatINR(
          projDebit
        )}, est. release ${formatINR(projRelease)}).`,
      });
      lastReversal = rev.event;
    }

    if (projTotal === 0) {
      return lastReversal ? { applied: true, noop: false, event: lastReversal } : null;
    }

    const revisionCounter =
      this.capitalEvents.filter(
        (ev) => ev.applicationId === app.id && ev.type === "TIMELINE_SETTLEMENT_ESTIMATED"
      ).length + 1;
    const key = `tl-est-${app.id}-v${tlVersion}-${checkId}-d${projDebit}-r${projRelease}-n${revisionCounter}`;
    return this.appendCapitalEvent({
      idempotencyKey: key,
      applicationId: app.id,
      type: "TIMELINE_SETTLEMENT_ESTIMATED",
      amountPaisa: projTotal,
      bankTransactionDate: ipo.asbaUnlockDatetime.slice(0, 10),
      serverReceivedAt: nowIso,
      allotmentCheckId: app.allotmentCheckId,
      expectedDebitPaisa: projDebit,
      expectedReleasePaisa: projRelease,
      timelineVersion: tlVersion,
      timelineUnlockDatetime: ipo.asbaUnlockDatetime,
      timelineSource: ipo.timelineSource,
      note: `Timeline auto-settlement estimate (v${tlVersion}): est. debit ${formatINR(
        projDebit
      )}, est. release ${formatINR(projRelease)}`,
    });
  }

  /** Re-syncs timeline estimates for every application. Never throws on changed projections. */
  public syncTimelineEstimates(nowIso: string): number {
    let appended = 0;
    for (const app of this.applications.values()) {
      const res = this.recordTimelineSettlementEstimate(app.id, nowIso);
      if (res?.applied && res.event.type === "TIMELINE_SETTLEMENT_ESTIMATED") appended += 1;
    }
    return appended;
  }

  // -------------------------------------------------------------------------
  // 6. Full-state export / restore (used by the encrypted WebCrypto backup)
  // -------------------------------------------------------------------------

  public exportState(): EngineStateSnapshot {
    return structuredClone({
      schema: "ipo-tracker-prototype-state-v1" as const,
      ipos: [...this.ipos.values()],
      investors: [...this.investors.values()],
      applications: [...this.applications.values()],
      capitalEvents: this.capitalEvents,
      applicationEvents: this.applicationEvents,
      allotmentChecks: this.allotmentChecks,
      timelineHistory: this.timelineHistory,
      allotmentIdempotency: [...this.allotmentIdempotencyIndex.entries()],
      ...(this.panVault.size > 0
        ? { panVault: { v: 1 as const, pans: Object.fromEntries(this.panVault.entries()) } }
        : {}),
      eventSeq: this.eventSeq,
    });
  }

  /**
   * Validates a decrypted backup payload completely (pure validateBackupSnapshot) and only then
   * replaces the in-memory prototype state. If validation fails, the live state is left untouched.
   */
  public restoreState(raw: unknown): void {
    const clean = validateBackupSnapshot(raw);
    // All checks passed on temporary structures: swap in the validated clone.
    this.ipos = new Map(clean.ipos.map((i) => [i.id, i]));
    // Blank-row repair: silently drop Demat / bank rows saved blank by mistake (never rows with
    // real data, rows used by applications, or an investor's last remaining row).
    repairBlankInvestorRows(clean.investors, clean.applications);
    this.investors = new Map(clean.investors.map((i) => [i.id, i]));
    this.applications = new Map(clean.applications.map((a) => [a.id, a]));
    this.capitalEvents = clean.capitalEvents;
    this.applicationEvents = clean.applicationEvents;
    this.allotmentChecks = clean.allotmentChecks;
    this.timelineHistory = clean.timelineHistory;
    this.idempotencyIndex = new Map(clean.capitalEvents.map((e) => [e.idempotencyKey, e]));
    this.allotmentIdempotencyIndex = new Map(clean.allotmentIdempotency);
    this.panVault = new Map(clean.panVault ? Object.entries(clean.panVault.pans) : []);
    this.eventSeq = clean.eventSeq;
  }

  private getReversedEventIds(applicationId: string): Set<string> {
    const set = new Set<string>();
    for (const ev of this.capitalEvents) {
      if (ev.applicationId === applicationId && ev.type === "EVENT_REVERSED" && ev.reversesEventId) {
        set.add(ev.reversesEventId);
      }
    }
    return set;
  }

  // Chronological view by bank_transaction_date (Gemini Pro UX preference)
  public getLedgerForDisplay(applicationId?: string): CapitalEvent[] {
    const list = applicationId
      ? this.capitalEvents.filter((e) => e.applicationId === applicationId)
      : [...this.capitalEvents];
    return list.sort((a, b) => {
      if (a.bankTransactionDate !== b.bankTransactionDate) {
        return a.bankTransactionDate.localeCompare(b.bankTransactionDate);
      }
      if (a.serverReceivedAt !== b.serverReceivedAt) {
        return a.serverReceivedAt.localeCompare(b.serverReceivedAt);
      }
      return a.eventId.localeCompare(b.eventId);
    });
  }

  // Immutable audit view ordered by (serverReceivedAt, eventId)
  public getAuditTrail(applicationId?: string): CapitalEvent[] {
    const list = applicationId
      ? this.capitalEvents.filter((e) => e.applicationId === applicationId)
      : [...this.capitalEvents];
    return list.sort((a, b) => {
      if (a.serverReceivedAt !== b.serverReceivedAt) {
        return a.serverReceivedAt.localeCompare(b.serverReceivedAt);
      }
      return a.eventId.localeCompare(b.eventId);
    });
  }

  // -------------------------------------------------------------------------
  // 5. Capital Position, Reconciliation & Timeline Auto-Settlement Evaluator
  // -------------------------------------------------------------------------

  public computePosition(applicationId: string, nowIso: string): CapitalPosition {
    const app = this.applications.get(applicationId);
    if (!app) throw new Error(`Unknown application: ${applicationId}`);
    const ipo = this.ipos.get(app.ipoId);
    if (!ipo) throw new Error(`Unknown IPO: ${app.ipoId}`);

    const events = this.getAuditTrail(applicationId);
    const reversedIds = this.getReversedEventIds(applicationId);

    let plannedAmountPaisa = 0;
    let confirmedBlockedPaisa = 0;
    let mandateFailed = false;
    let bankConfirmedDebitedPaisa = 0;
    let bankConfirmedReleasedPaisa = 0;
    let bankConfirmedRefundedPaisa = 0;
    let hasCancelledPostBlock = Boolean(app.cancelledPostBlock);
    let hasIpoWithdrawn = Boolean(ipo.issueWithdrawn);

    // Track active bank exceptions per leg (never cleared by auto-settlement!)
    let debitException = false;
    let releaseException = false;
    let exceptionReason: string | undefined;

    for (const ev of events) {
      if (reversedIds.has(ev.eventId)) continue;

      switch (ev.type) {
        case "PLAN_CONFIRMED":
          plannedAmountPaisa += ev.amountPaisa;
          break;
        case "PLAN_CANCELLED":
          plannedAmountPaisa = Math.max(0, plannedAmountPaisa - ev.amountPaisa);
          break;
        case "MANDATE_FAILED":
          mandateFailed = true;
          plannedAmountPaisa = 0;
          break;
        case "BLOCK_CONFIRMED":
          confirmedBlockedPaisa += ev.amountPaisa;
          plannedAmountPaisa = Math.max(0, plannedAmountPaisa - ev.amountPaisa);
          break;
        case "BID_CANCELLED_POST_BLOCK":
          hasCancelledPostBlock = true;
          break;
        case "IPO_WITHDRAWN":
          hasIpoWithdrawn = true;
          break;
        case "ALLOTMENT_DEBIT_CONFIRMED":
          bankConfirmedDebitedPaisa += ev.amountPaisa;
          break;
        case "RELEASE_CONFIRMED":
          bankConfirmedReleasedPaisa += ev.amountPaisa;
          break;
        case "REFUND_CONFIRMED":
          bankConfirmedRefundedPaisa += ev.amountPaisa;
          break;
        case "BANK_EXCEPTION_FLAGGED":
          if (ev.exceptionLeg === "debit" || ev.exceptionLeg === "both") debitException = true;
          if (ev.exceptionLeg === "release" || ev.exceptionLeg === "both" || !ev.exceptionLeg) {
            releaseException = true;
          }
          exceptionReason = ev.exceptionReason ?? ev.note ?? "Bank exception flagged";
          break;
        case "BANK_EXCEPTION_CLEARED":
          if (ev.exceptionLeg === "debit" || ev.exceptionLeg === "both") debitException = false;
          if (ev.exceptionLeg === "release" || ev.exceptionLeg === "both" || !ev.exceptionLeg) {
            releaseException = false;
          }
          if (!debitException && !releaseException) exceptionReason = undefined;
          break;
        case "ALLOTMENT_RESULT":
        case "TIMELINE_SETTLEMENT_ESTIMATED":
        case "EVENT_REVERSED":
          break;
      }
    }

    // Authoritative outcome derived SOLELY from current effective status (never sticky historical events!)
    // Gemini P0-1: an existing registrar_verified or manual_confirmed outcome protected from a later
    // worker_error remains authoritative even while hasUnresolvedLatestCheck flags the failed re-check.
    const hasAuthoritativeOutcome =
      app.allotmentStatus === "allotted" ||
      app.allotmentStatus === "partial" ||
      app.allotmentStatus === "not_allotted" ||
      hasCancelledPostBlock ||
      hasIpoWithdrawn;

    let expectedDebitPaisa = 0;
    let expectedReleasePaisa = 0;
    let expectedExceedsBlocked = false;

    if (confirmedBlockedPaisa > 0 && hasAuthoritativeOutcome) {
      if (hasCancelledPostBlock || hasIpoWithdrawn || app.allotmentStatus === "not_allotted") {
        expectedDebitPaisa = 0;
        expectedReleasePaisa = confirmedBlockedPaisa;
      } else {
        const effectivePrice = getEffectiveIssuePricePaisa(ipo);
        const calc = computeExpectedSettlement({
          confirmedBlockedPaisa,
          allottedShares: app.allottedShares,
          effectiveIssuePricePaisa: effectivePrice,
          discountPerSharePaisa: app.snapshot.discountPerSharePaisa,
        });
        expectedDebitPaisa = calc.expectedDebitPaisa;
        expectedReleasePaisa = calc.expectedReleasePaisa;
        expectedExceedsBlocked = calc.exceedsBlocked;
      }
    }

    // Net debit accounts for refunds of over-debits
    const netDebitedPaisa = Math.max(0, bankConfirmedDebitedPaisa - bankConfirmedRefundedPaisa);

    // Auto-clear leg exceptions ONLY when bank-confirmed movements fully reconcile that leg
    if (releaseException && hasAuthoritativeOutcome && expectedReleasePaisa > 0 && bankConfirmedReleasedPaisa >= expectedReleasePaisa) {
      releaseException = false;
    }
    if (debitException && hasAuthoritativeOutcome && expectedDebitPaisa > 0 && netDebitedPaisa === expectedDebitPaisa) {
      debitException = false;
    }
    if (!debitException && !releaseException) {
      exceptionReason = undefined;
    }

    // Mismatch flags
    const hasDebitMismatch =
      hasAuthoritativeOutcome && bankConfirmedDebitedPaisa > 0 && netDebitedPaisa > expectedDebitPaisa;
    const hasReleaseMismatch =
      hasAuthoritativeOutcome && bankConfirmedReleasedPaisa > expectedReleasePaisa;
    const hasPartialRefundMismatch =
      hasAuthoritativeOutcome &&
      bankConfirmedRefundedPaisa > 0 &&
      bankConfirmedRefundedPaisa < bankConfirmedDebitedPaisa &&
      netDebitedPaisa < expectedDebitPaisa;

    // Raw pending against bank-confirmed movements only
    const pendingBankConfirmationPaisa = Math.max(
      0,
      confirmedBlockedPaisa - bankConfirmedDebitedPaisa - bankConfirmedReleasedPaisa
    );

    // Timeline Auto-Settlement evaluation (IST-safe UTC epoch comparison)
    const nowMs = Date.parse(nowIso);
    const unlockMs = Date.parse(ipo.asbaUnlockDatetime);
    const pastUnlockWindow = !Number.isNaN(nowMs) && !Number.isNaN(unlockMs) && nowMs >= unlockMs;

    // Only an explicitly verified timeline may drive auto-settlement.
    // "estimated" and unverified "revised" timelines never auto-settle.
    const timelineVerified = ipo.timelineStatus === "verified";

    const eligibleForAutoSettle =
      confirmedBlockedPaisa > 0 &&
      pastUnlockWindow &&
      timelineVerified &&
      hasAuthoritativeOutcome &&
      !expectedExceedsBlocked &&
      !hasDebitMismatch &&
      !hasReleaseMismatch &&
      !hasPartialRefundMismatch;

    let timelineAutoDebitedPaisa = 0;
    let timelineAutoReleasedPaisa = 0;

    if (eligibleForAutoSettle) {
      // Auto-settle debit leg ONLY if bank has not manually confirmed a debit AND debit leg is not flagged
      if (expectedDebitPaisa > 0 && bankConfirmedDebitedPaisa === 0 && !debitException) {
        const remainingBeforeDebit = Math.max(0, confirmedBlockedPaisa - bankConfirmedReleasedPaisa);
        timelineAutoDebitedPaisa = Math.min(expectedDebitPaisa, remainingBeforeDebit);
      }
      // Auto-settle release leg ONLY if bank has not manually confirmed a release AND release leg is not flagged
      if (expectedReleasePaisa > 0 && bankConfirmedReleasedPaisa === 0 && !releaseException) {
        const remainingAfterDebit = Math.max(
          0,
          confirmedBlockedPaisa - bankConfirmedDebitedPaisa - timelineAutoDebitedPaisa
        );
        timelineAutoReleasedPaisa = Math.min(expectedReleasePaisa, remainingAfterDebit);
      }
    }

    const effectiveDebitedPaisa = bankConfirmedDebitedPaisa + timelineAutoDebitedPaisa;
    const effectiveReleasedPaisa = bankConfirmedReleasedPaisa + timelineAutoReleasedPaisa;
    const pendingEffectivePaisa = Math.max(
      0,
      confirmedBlockedPaisa - effectiveDebitedPaisa - effectiveReleasedPaisa
    );

    const debitProvenance: SettlementProvenance = debitException
      ? "bank_exception_flagged"
      : bankConfirmedDebitedPaisa > 0
      ? "bank_confirmed_manual"
      : timelineAutoDebitedPaisa > 0
      ? "timeline_auto"
      : "none";

    const releaseProvenance: SettlementProvenance = releaseException
      ? "bank_exception_flagged"
      : bankConfirmedReleasedPaisa > 0
      ? "bank_confirmed_manual"
      : timelineAutoReleasedPaisa > 0
      ? "timeline_auto"
      : "none";

    const hasBankException = debitException || releaseException || expectedExceedsBlocked;
    const exceptionLeg: "debit" | "release" | "both" | undefined =
      debitException && releaseException
        ? "both"
        : debitException
        ? "debit"
        : releaseException
        ? "release"
        : undefined;

    // Reconciliation status & state
    let state: CapitalPosition["state"] = "PLANNED";
    let reconciliationStatus: ReconciliationStatus = "PLANNED_ONLY";
    let autoClosed = false;

    if (mandateFailed && confirmedBlockedPaisa === 0) {
      state = "MANDATE_FAILED";
      reconciliationStatus = "MANDATE_FAILED";
    } else if (confirmedBlockedPaisa === 0) {
      state = "PLANNED";
      reconciliationStatus = "PLANNED_ONLY";
    } else if (
      bankConfirmedRefundedPaisa > 0 &&
      bankConfirmedRefundedPaisa === bankConfirmedDebitedPaisa &&
      pendingBankConfirmationPaisa === 0
    ) {
      state = "SETTLED";
      reconciliationStatus = "REFUNDED";
    } else if (!hasAuthoritativeOutcome && (bankConfirmedDebitedPaisa > 0 || bankConfirmedReleasedPaisa > 0)) {
      state = "PENDING_CONFIRMATION";
      reconciliationStatus = "AWAITING_ALLOTMENT_RESULT";
    } else if (!hasAuthoritativeOutcome) {
      state = "CONFIRMED_BLOCKED";
      reconciliationStatus = "BLOCKED_ACTIVE";
    } else if (hasBankException) {
      state = "EXCEPTION";
      reconciliationStatus = "BANK_EXCEPTION_FLAGGED";
      autoClosed = false;
    } else if (hasReleaseMismatch) {
      state = "EXCEPTION";
      reconciliationStatus = "RELEASE_MISMATCH";
      autoClosed = false;
    } else if (hasDebitMismatch) {
      state = "EXCEPTION";
      reconciliationStatus = "DEBIT_MISMATCH";
      autoClosed = false;
    } else if (hasPartialRefundMismatch) {
      state = "EXCEPTION";
      reconciliationStatus = "PARTIALLY_REFUNDED";
      autoClosed = false;
    } else if (
      hasAuthoritativeOutcome &&
      bankConfirmedDebitedPaisa > 0 &&
      netDebitedPaisa < expectedDebitPaisa
    ) {
      state = "PENDING_CONFIRMATION";
      reconciliationStatus = "UNDER_DEBITED";
      autoClosed = false;
    } else if (
      hasAuthoritativeOutcome &&
      netDebitedPaisa === expectedDebitPaisa &&
      bankConfirmedReleasedPaisa + bankConfirmedRefundedPaisa === expectedReleasePaisa &&
      pendingBankConfirmationPaisa === 0
    ) {
      state = "SETTLED";
      reconciliationStatus = "MATCHED";
      autoClosed = true;
    } else if (
      eligibleForAutoSettle &&
      pendingEffectivePaisa === 0 &&
      (timelineAutoDebitedPaisa > 0 || timelineAutoReleasedPaisa > 0)
    ) {
      state = "AUTO_SETTLED_TIMELINE";
      reconciliationStatus = "AUTO_SETTLED_TIMELINE";
      autoClosed = false; // Timeline auto-settled is clearly distinguished from bank-verified MATCHED
    } else {
      state = "PENDING_CONFIRMATION";
      if (hasAuthoritativeOutcome && expectedDebitPaisa > 0 && effectiveDebitedPaisa < expectedDebitPaisa) {
        reconciliationStatus = "AWAITING_BANK_DEBIT";
      } else {
        reconciliationStatus = "AWAITING_BANK_RELEASE";
      }
    }

    return {
      applicationId: app.id,
      ipoId: app.ipoId,
      investorId: app.investorId,
      appliedAmountPaisa: app.snapshot.appliedAmountPaisa,
      plannedAmountPaisa,
      confirmedBlockedPaisa,
      expectedDebitPaisa,
      expectedReleasePaisa,
      bankConfirmedDebitedPaisa,
      bankConfirmedReleasedPaisa,
      bankConfirmedRefundedPaisa,
      timelineAutoDebitedPaisa,
      timelineAutoReleasedPaisa,
      effectiveDebitedPaisa,
      effectiveReleasedPaisa,
      pendingBankConfirmationPaisa,
      pendingEffectivePaisa,
      state,
      reconciliationStatus,
      debitProvenance,
      releaseProvenance,
      hasBankException,
      exceptionReason: expectedExceedsBlocked
        ? "Expected debit exceeds confirmed blocked amount"
        : exceptionReason,
      exceptionLeg,
      autoClosed,
    };
  }

  // Full-ledger portfolio totals (mutually exclusive buckets — ZERO double-counting!)
  public computePortfolioSummary(nowIso: string): {
    totalPlannedPaisa: Paisa;
    totalConfirmedBlockedPaisa: Paisa;
    totalPendingEffectivePaisa: Paisa;
    totalBankVerifiedDebitedPaisa: Paisa;
    totalBankVerifiedReleasedPaisa: Paisa;
    totalTimelineAutoDebitedPaisa: Paisa;
    totalTimelineAutoReleasedPaisa: Paisa;
    totalRefundedPaisa: Paisa;
    totalGrossBlockedAllTimePaisa: Paisa;
    exceptionCount: number;
    autoSettledCount: number;
    bankVerifiedSettledCount: number;
  } {
    let totalPlannedPaisa = 0;
    let totalConfirmedBlockedPaisa = 0;
    let totalPendingEffectivePaisa = 0;
    let totalBankVerifiedDebitedPaisa = 0;
    let totalBankVerifiedReleasedPaisa = 0;
    let totalTimelineAutoDebitedPaisa = 0;
    let totalTimelineAutoReleasedPaisa = 0;
    let totalRefundedPaisa = 0;
    let totalGrossBlockedAllTimePaisa = 0;
    let exceptionCount = 0;
    let autoSettledCount = 0;
    let bankVerifiedSettledCount = 0;

    for (const app of this.applications.values()) {
      const p = this.computePosition(app.id, nowIso);
      totalPlannedPaisa += p.plannedAmountPaisa;
      totalGrossBlockedAllTimePaisa += p.confirmedBlockedPaisa;
      if (p.state === "CONFIRMED_BLOCKED") {
        totalConfirmedBlockedPaisa += p.confirmedBlockedPaisa;
      } else if (p.state === "PENDING_CONFIRMATION" || p.state === "EXCEPTION") {
        totalPendingEffectivePaisa += p.pendingEffectivePaisa;
      }
      totalBankVerifiedDebitedPaisa += p.bankConfirmedDebitedPaisa;
      totalBankVerifiedReleasedPaisa += p.bankConfirmedReleasedPaisa;
      totalTimelineAutoDebitedPaisa += p.timelineAutoDebitedPaisa;
      totalTimelineAutoReleasedPaisa += p.timelineAutoReleasedPaisa;
      totalRefundedPaisa += p.bankConfirmedRefundedPaisa;
      if (p.state === "EXCEPTION") exceptionCount += 1;
      if (p.state === "AUTO_SETTLED_TIMELINE") autoSettledCount += 1;
      if (p.state === "SETTLED") bankVerifiedSettledCount += 1;
    }

    return {
      totalPlannedPaisa,
      totalConfirmedBlockedPaisa,
      totalPendingEffectivePaisa,
      totalBankVerifiedDebitedPaisa,
      totalBankVerifiedReleasedPaisa,
      totalTimelineAutoDebitedPaisa,
      totalTimelineAutoReleasedPaisa,
      totalRefundedPaisa,
      totalGrossBlockedAllTimePaisa,
      exceptionCount,
      autoSettledCount,
      bankVerifiedSettledCount,
    };
  }
}
