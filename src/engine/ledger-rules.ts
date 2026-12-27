// Pure ledger write-time invariant validator & staging replay (acyclic module).
// Shared by CapitalLedgerEngine.appendCapitalEvent() and backup-validator.ts.

import {
  type ApplicationRecord,
  type CapitalEvent,
  type CapitalEventType,
  type EngineStateSnapshot,
  type InvestorAccount,
  type IpoRecord,
  type Paisa,
  assertSafeNonNegativeInt,
  formatINR,
} from "./types";

export const BANK_CONFIRMED_EVENT_TYPES = new Set<CapitalEventType>([
  "BLOCK_CONFIRMED",
  "ALLOTMENT_DEBIT_CONFIRMED",
  "RELEASE_CONFIRMED",
  "REFUND_CONFIRMED",
]);

export const REVERSIBLE_EVENT_TYPES = new Set<CapitalEventType>([
  "PLAN_CONFIRMED",
  "BLOCK_CONFIRMED",
  "ALLOTMENT_DEBIT_CONFIRMED",
  "RELEASE_CONFIRMED",
  "REFUND_CONFIRMED",
  "TIMELINE_SETTLEMENT_ESTIMATED",
  "BANK_EXCEPTION_FLAGGED",
]);

/** Parameters of a capital event that the shared ledger rules inspect. */
export type CapitalEventRuleInput = Pick<
  CapitalEvent,
  | "applicationId"
  | "type"
  | "amountPaisa"
  | "evidenceReference"
  | "reversesEventId"
  | "refundsDebitEventId"
> & { serverReceivedAt: string };

export interface LedgerRuleState {
  ipos: Map<string, IpoRecord>;
  investors: Map<string, InvestorAccount>;
  applications: Map<string, ApplicationRecord>;
  capitalEvents: CapitalEvent[];
}


function computeBasicTotalsOnState(state: LedgerRuleState, applicationId: string) {
  const reversedIds = getReversedEventIds(state.capitalEvents, applicationId);
  let confirmedBlockedPaisa = 0;
  let bankConfirmedDebitedPaisa = 0;
  let bankConfirmedReleasedPaisa = 0;
  let bankConfirmedRefundedPaisa = 0;
  for (const ev of state.capitalEvents) {
    if (ev.applicationId !== applicationId || reversedIds.has(ev.eventId)) continue;
    switch (ev.type) {
      case "BLOCK_CONFIRMED":
        confirmedBlockedPaisa += ev.amountPaisa;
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
    }
  }
  const pendingBankConfirmationPaisa = Math.max(
    0,
    confirmedBlockedPaisa - bankConfirmedDebitedPaisa - bankConfirmedReleasedPaisa
  );
  return {
    confirmedBlockedPaisa,
    bankConfirmedDebitedPaisa,
    bankConfirmedReleasedPaisa,
    bankConfirmedRefundedPaisa,
    pendingBankConfirmationPaisa,
  };
}

export function getReversedEventIds(capitalEvents: CapitalEvent[], applicationId: string): Set<string> {
  const reversed = new Set<string>();
  for (const ev of capitalEvents) {
    if (ev.applicationId === applicationId && ev.type === "EVENT_REVERSED" && ev.reversesEventId) {
      reversed.add(ev.reversesEventId);
    }
  }
  return reversed;
}

/**
 * Computes the maximum enabled quota discount (in paisa) configured on an IPO.
 * Used to enforce finalIssuePricePaisa > maxEnabledDiscount (Gemini Phase 5 Note 2).
 */
export function getMaxEnabledQuotaDiscountPaisa(ipo: IpoRecord): Paisa {
  let maxDiscount = 0;
  const quotas = ipo.quotas;
  if (!quotas) return 0;
  for (const q of [quotas.shareholder, quotas.employee, quotas.policyholder]) {
    if (q?.enabled && typeof q.discountPerSharePaisa === "number" && q.discountPerSharePaisa > maxDiscount) {
      maxDiscount = q.discountPerSharePaisa;
    }
  }
  return maxDiscount;
}

  export function assertCapitalEventAllowedOnState(state: LedgerRuleState, params: CapitalEventRuleInput): ApplicationRecord {
    const app = state.applications.get(params.applicationId);
    if (!app) throw new Error(`Unknown application: ${params.applicationId}`);

    // Draft policy: unsubmitted applications may only carry planning events
    // (PLAN_CONFIRMED / PLAN_CANCELLED) and reversals of those planning events.
    // Bank-confirmed blocks/debits/releases/refunds, allotment results, mandate failures,
    // exceptions and timeline estimates all require a submitted application.
    if (!app.submitted) {
      const draftAllowed = new Set<string>(["PLAN_CONFIRMED", "PLAN_CANCELLED"]);
      let allowed = draftAllowed.has(params.type);
      if (params.type === "EVENT_REVERSED" && params.reversesEventId) {
        const target = state.capitalEvents.find((e) => e.eventId === params.reversesEventId);
        allowed = Boolean(target && draftAllowed.has(target.type));
      }
      if (!allowed) {
        throw new Error(
          `${params.type} rejected: application ${app.id} is still a draft (not submitted). Only PLAN_CONFIRMED / PLAN_CANCELLED may be recorded against drafts.`
        );
      }
    }

    assertSafeNonNegativeInt(params.amountPaisa, "Event amountPaisa");

    const reversedIds = getReversedEventIds(state.capitalEvents, app.id);

    // 2. Bank-confirmed evidence requirement & duplicate bank reference guard
    if (BANK_CONFIRMED_EVENT_TYPES.has(params.type)) {
      if (!params.evidenceReference || !params.evidenceReference.trim()) {
        throw new Error(`${params.type} requires a non-empty bank evidence_reference`);
      }
      const normRef = params.evidenceReference.trim().toLowerCase();
      const dupRef = state.capitalEvents.find(
        (e) =>
          e.applicationId === app.id &&
          e.type === params.type &&
          !reversedIds.has(e.eventId) &&
          e.evidenceReference?.trim().toLowerCase() === normRef
      );
      if (dupRef) {
        throw new Error(
          `Duplicate bank transaction reference "${params.evidenceReference}" for ${params.type} on application ${app.id} (already recorded in ${dupRef.eventId}).`
        );
      }
    }

    // 3. Event-specific financial guards
    if (params.type === "BLOCK_CONFIRMED") {
      if (params.amountPaisa <= 0) {
        throw new Error("BLOCK_CONFIRMED amount must be positive");
      }
      const pos = computeBasicTotalsOnState(state, app.id);
      if (pos.confirmedBlockedPaisa + params.amountPaisa > app.snapshot.appliedAmountPaisa) {
        throw new Error(
          `Confirmed block ${formatINR(pos.confirmedBlockedPaisa + params.amountPaisa)} exceeds application applied amount ${formatINR(
            app.snapshot.appliedAmountPaisa
          )} (OVER_BLOCK_REJECTED)`
        );
      }
    }

    if (params.type === "ALLOTMENT_DEBIT_CONFIRMED") {
      if (params.amountPaisa <= 0) {
        throw new Error("ALLOTMENT_DEBIT_CONFIRMED amount must be positive");
      }
      const pos = computeBasicTotalsOnState(state, app.id);
      if (pos.confirmedBlockedPaisa <= 0) {
        throw new Error("Cannot record ALLOTMENT_DEBIT_CONFIRMED on an application with ₹0 confirmed blocked funds");
      }
      if (params.amountPaisa > pos.pendingBankConfirmationPaisa) {
        throw new Error(
          `Bank debit ${formatINR(params.amountPaisa)} exceeds outstanding pending blocked funds ${formatINR(
            pos.pendingBankConfirmationPaisa
          )} (OVER_DEBIT_EXCEEDS_BLOCK)`
        );
      }
    }

    if (params.type === "RELEASE_CONFIRMED") {
      if (params.amountPaisa <= 0) {
        throw new Error("RELEASE_CONFIRMED amount must be positive");
      }
      const pos = computeBasicTotalsOnState(state, app.id);
      if (params.amountPaisa > pos.pendingBankConfirmationPaisa) {
        throw new Error(
          `Release ${formatINR(params.amountPaisa)} exceeds outstanding pending ${formatINR(
            pos.pendingBankConfirmationPaisa
          )} (OVER_RELEASE_BLOCKED)`
        );
      }
    }

    if (params.type === "REFUND_CONFIRMED") {
      if (params.amountPaisa <= 0) {
        throw new Error("REFUND_CONFIRMED amount must be positive");
      }
      if (!params.refundsDebitEventId) {
        throw new Error("REFUND_CONFIRMED must link to original debit event (refundsDebitEventId)");
      }
      const origDebit = state.capitalEvents.find((e) => e.eventId === params.refundsDebitEventId);
      if (
        !origDebit ||
        origDebit.type !== "ALLOTMENT_DEBIT_CONFIRMED" ||
        origDebit.applicationId !== app.id ||
        origDebit.ipoId !== app.ipoId ||
        origDebit.investorId !== app.investorId
      ) {
        throw new Error(
          `Invalid refundsDebitEventId "${params.refundsDebitEventId}": must reference an ALLOTMENT_DEBIT_CONFIRMED event on the same application, IPO, and investor.`
        );
      }
      if (reversedIds.has(origDebit.eventId)) {
        throw new Error(
          `Cannot refund reversed debit event "${origDebit.eventId}".`
        );
      }
      // Recalculate refundable balance from unreversed refunds only
      const alreadyRefunded = state.capitalEvents
        .filter(
          (e) =>
            e.applicationId === app.id &&
            e.type === "REFUND_CONFIRMED" &&
            e.refundsDebitEventId === params.refundsDebitEventId &&
            !reversedIds.has(e.eventId)
        )
        .reduce((sum, e) => sum + e.amountPaisa, 0);
      if (alreadyRefunded + params.amountPaisa > origDebit.amountPaisa) {
        throw new Error(
          `Refund ${formatINR(params.amountPaisa)} exceeds remaining refundable debit ${formatINR(
            origDebit.amountPaisa - alreadyRefunded
          )}`
        );
      }
    }

    if (params.type === "EVENT_REVERSED") {
      if (!params.reversesEventId) {
        throw new Error("EVENT_REVERSED requires reversesEventId");
      }
      const target = state.capitalEvents.find((e) => e.eventId === params.reversesEventId);
      if (!target || target.applicationId !== app.id) {
        throw new Error(`Cannot reverse unknown event ${params.reversesEventId}`);
      }
      if (target.type === "EVENT_REVERSED") {
        throw new Error(`Cannot reverse an EVENT_REVERSED event (${target.eventId})`);
      }
      if (!REVERSIBLE_EVENT_TYPES.has(target.type)) {
        throw new Error(`Event type ${target.type} is not reversible`);
      }
      if (reversedIds.has(params.reversesEventId)) {
        throw new Error(
          `Event ${params.reversesEventId} is already reversed (double reversal rejected)`
        );
      }
      // Protect downstream dependencies when reversing BLOCK_CONFIRMED or ALLOTMENT_DEBIT_CONFIRMED
      if (target.type === "BLOCK_CONFIRMED") {
        const pos = computeBasicTotalsOnState(state, app.id);
        const remainingBlocked = pos.confirmedBlockedPaisa - target.amountPaisa;
        if (remainingBlocked < pos.bankConfirmedDebitedPaisa + pos.bankConfirmedReleasedPaisa) {
          throw new Error(
            `Cannot reverse BLOCK_CONFIRMED ${target.eventId} while active debits/releases exceed remaining blocked funds.`
          );
        }
      }
      if (target.type === "ALLOTMENT_DEBIT_CONFIRMED") {
        const activeLinkedRefund = state.capitalEvents.find(
          (e) =>
            e.applicationId === app.id &&
            e.type === "REFUND_CONFIRMED" &&
            e.refundsDebitEventId === target.eventId &&
            !reversedIds.has(e.eventId)
        );
        if (activeLinkedRefund) {
          throw new Error(
            `Cannot reverse ALLOTMENT_DEBIT_CONFIRMED ${target.eventId} while active REFUND_CONFIRMED ${activeLinkedRefund.eventId} references it; reverse the refund first.`
          );
        }
      }
    }

    return app;
  }



/**
 * Replays a structurally validated backup's capital events, in stored append (sequence) order,
 * through a fresh isolated staging state holding only the backup's IPOs, investors and applications.
 * Each event is checked with assertCapitalEventAllowedOnState() - the exact same rule set that
 * appendCapitalEvent() enforces on live writes. Original event IDs, timestamps, idempotency keys
 * and sequence numbers are never rewritten. Pure with respect to its input and any live engine.
 */
export function assertRestoredLedgerObeysEngineRules(snapshot: EngineStateSnapshot): void {
  const staging: LedgerRuleState = {
    ipos: new Map(snapshot.ipos.map((ipo) => [ipo.id, structuredClone(ipo)])),
    investors: new Map(snapshot.investors.map((inv) => [inv.id, structuredClone(inv)])),
    applications: new Map(snapshot.applications.map((app) => [app.id, structuredClone(app)])),
    capitalEvents: [],
  };

  snapshot.capitalEvents.forEach((ev, index) => {
    try {
      assertCapitalEventAllowedOnState(staging, ev);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        "Backup validation failed: ledger event " +
          ev.eventId +
          " (#" +
          (index + 1) +
          " in sequence) violates live ledger rules: " +
          msg
      );
    }
    const recorded = structuredClone(ev);
    staging.capitalEvents.push(recorded);
    if (recorded.type === "BID_CANCELLED_POST_BLOCK") {
      const app = staging.applications.get(recorded.applicationId);
      if (app) app.cancelledPostBlock = true;
    }
  });
}
