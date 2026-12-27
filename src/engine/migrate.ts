// Non-destructive, pure, idempotent v1 (ipoTracker.v1) -> v2 ledger migration.
// - Preserves full investor/entity names sorted A-Z.
// - Masks PANs/Demat IDs (never persists plaintext PANs into the v2 ledger snapshot).
// - Rebuilds valid immutable snapshots & chronological capital events, then validates the
//   entire migrated state via validateBackupSnapshot() (including live ledger-rule replay).
// - Preserves the untouched v1 JSON backup string so migration is 100% non-destructive.

import {
  SNAPSHOT_SCHEMA,
  validateBackupSnapshot,
  type ValidatedBackupSnapshot,
} from "./backup-validator";
import { CapitalLedgerEngine } from "./ledger";
import {
  LAKH_2,
  LAKH_5,
  type AllotmentStatus,
  type ApplicationCategory,
  type BoardType,
  type InvestorAccount,
  type InvestorEntityType,
  type IpoRecord,
} from "./types";

export const V1_LOCALSTORAGE_KEY = "ipoTracker.v1";
export const V1_BACKUP_PRESERVE_KEY = "ipoTracker.v1.preMigrationBackup";

export interface V1Account {
  id: string;
  name: string;
  pan?: string;
  panFull?: string;
  panLocked?: boolean;
  broker?: string;
  demat?: string;
  upi?: string;
  bank?: string;
}

export interface V1Ipo {
  id: string;
  liveId?: string | null;
  name: string;
  type?: string; // "Mainboard" | "SME"
  open?: string;
  close?: string;
  allotd?: string;
  listd?: string;
  lo?: string | number;
  hi?: string | number;
  lot?: string | number;
  finalPx?: string | number;
  empDisc?: string | number;
  registrar?: string;
}

export interface V1App {
  id: string;
  ipo: string;
  acct: string;
  cat?: string; // Retail | sHNI | bHNI | Employee | Shareholder | Policyholder
  lots?: string | number;
  date?: string;
  mandate?: string; // Pending | Accepted | Rejected
  allot?: string; // Awaiting | Allotted | Not allotted
  shares?: string | number;
  refund?: string; // yes | no
  listp?: string | number;
  sell?: string | number;
  sold?: string;
}

export interface V1Database {
  accounts: V1Account[];
  ipos: V1Ipo[];
  apps: V1App[];
  prefs?: Array<{ id: string; pool?: string }>;
}

export interface MigrationResult {
  snapshot: ValidatedBackupSnapshot;
  summary: {
    investorsMigrated: number;
    iposMigrated: number;
    applicationsMigrated: number;
    capitalEventsCreated: number;
    skippedApplications: number;
  };
  warnings: string[];
  rawV1Preserved: string;
}

function inferEntityType(name: string): InvestorEntityType {
  if (/\bhuf\b/i.test(name)) return "huf";
  if (/\btrust\b/i.test(name)) return "trust";
  if (/\b(llp|partnership)\b/i.test(name)) return "partnership";
  if (/\b(pvt|private|ltd|limited|investments|capital|enterprises)\b/i.test(name)) {
    return "corporate";
  }
  return "individual";
}

function maskPanSafely(acct: V1Account, fallbackIdx: number): string {
  const full = String(acct.panFull || "").trim().toUpperCase();
  if (/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(full)) {
    return `XXXXX${full.slice(5, 9)}X`;
  }
  const tail = String(acct.pan || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  if (tail.length >= 4) {
    return `XXXXX${tail.slice(-4)}X`;
  }
  return `XXXXX${String(1000 + fallbackIdx).slice(-4)}X`;
}

function maskDematSafely(demat: string | undefined, fallbackIdx: number): string {
  const digits = String(demat || "").replace(/[^A-Za-z0-9]/g, "");
  if (digits.length >= 4) return `DP-XXXX${digits.slice(-4)}`;
  return `DP-XXXX${String(1000 + fallbackIdx).slice(-4)}`;
}

function mapV1Category(cat: string | undefined, board: BoardType): ApplicationCategory {
  switch (String(cat || "").trim()) {
    case "sHNI":
      return "snii";
    case "bHNI":
      return "bnii";
    case "Employee":
      return "employee";
    case "Shareholder":
      return "shareholder";
    case "Policyholder":
      return "policyholder";
    default:
      return board === "sme" ? "sme_individual" : "retail";
  }
}

function addDays(isoDate: string, days: number): string {
  const d = new Date(isoDate + "T00:00:00Z");
  if (Number.isNaN(d.getTime())) return "2026-12-27";
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function isIsoDate(s: unknown): s is string {
  return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
}

function rupeesToPaisa(val: unknown): number {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 100);
}

/**
 * Pure, idempotent v1 -> v2 migration.
 * Validates the output with validateBackupSnapshot() before returning.
 */
export function migrateV1ToV2(
  v1Raw: unknown,
  nowIso = "2026-12-27T12:00:00+05:30"
): MigrationResult {
  if (!v1Raw || typeof v1Raw !== "object" || Array.isArray(v1Raw)) {
    throw new Error("v1 migration failed: input must be a JSON object.");
  }
  const db = v1Raw as Partial<V1Database>;
  if (!Array.isArray(db.accounts) || !Array.isArray(db.ipos) || !Array.isArray(db.apps)) {
    throw new Error("v1 migration failed: accounts, ipos, and apps must all be arrays.");
  }

  const rawV1Preserved = JSON.stringify(v1Raw);
  const warnings: string[] = [];
  const engine = new CapitalLedgerEngine();
  const todayDate = nowIso.slice(0, 10);

  // 1. Migrate investors sorted A-Z by full name (strictly masking PANs/Demats; never persisting raw PAN)
  const sortedAccts = [...db.accounts].sort((a, b) =>
    String(a?.name || "").localeCompare(String(b?.name || ""), "en", { sensitivity: "base", numeric: true })
  );
  const acctIdMap = new Map<string, { investorId: string; dematId: string; bankId: string }>();
  const usedPanMasks = new Set<string>();

  sortedAccts.forEach((raw, idx) => {
    if (!raw || typeof raw !== "object" || !raw.id || !String(raw.name || "").trim()) {
      warnings.push(`Skipped malformed v1 account at index ${idx}.`);
      return;
    }
    const cleanSlug = String(raw.id).replace(/[^A-Za-z0-9_-]/g, "") || String(idx + 1);
    const cleanId = `INV-V1-${cleanSlug}`;
    const dematId = `DM-V1-${cleanSlug}`;
    const bankId = `BK-V1-${cleanSlug}`;

    let maskedPan = maskPanSafely(raw, idx + 1);
    let salt = 0;
    while (usedPanMasks.has(maskedPan)) {
      salt += 1;
      maskedPan = `XXXXX${String(2000 + idx * 10 + salt).slice(-4)}X`;
    }
    usedPanMasks.add(maskedPan);

    const investor: InvestorAccount = {
      id: cleanId,
      fullName: String(raw.name).trim(),
      entityType: inferEntityType(String(raw.name)),
      maskedPan,
      // Synthetic deterministic non-PAN hash key for duplicate checking (zero raw PAN stored)
      panHash: `v1-migrated-${cleanSlug}-${maskedPan}`,
      demats: [
        {
          id: dematId,
          broker: String(raw.broker || "Primary Broker").trim() || "Primary Broker",
          maskedDemat: maskDematSafely(raw.demat, idx + 1),
          isPrimary: true,
        },
      ],
      banks: [
        {
          id: bankId,
          bankName: String(raw.bank || "Primary Bank").trim() || "Primary Bank",
          maskedAccount: raw.upi ? String(raw.upi).trim() : `XXXX${String(1000 + idx + 1).slice(-4)}`,
          asbaSupported: true,
          upiSupported: true,
        },
      ],
      defaultBankId: bankId,
      defaultDematId: dematId,
      eligibleShareholderIpos: [],
      eligibleEmployeeIpos: [],
      eligiblePolicyholderIpos: [],
    };
    engine.addInvestor(investor);
    acctIdMap.set(raw.id, { investorId: cleanId, dematId, bankId });
  });

  // 2. Migrate IPOs
  const ipoIdMap = new Map<string, string>();
  db.ipos.forEach((raw, idx) => {
    if (!raw || typeof raw !== "object" || !raw.id || !String(raw.name || "").trim()) {
      warnings.push(`Skipped malformed v1 IPO at index ${idx}.`);
      return;
    }
    const upperBandPaisa = rupeesToPaisa(raw.hi);
    const lotSize = Math.floor(Number(raw.lot));
    if (upperBandPaisa <= 0 || !Number.isSafeInteger(lotSize) || lotSize <= 0) {
      warnings.push(`Skipped v1 IPO "${raw.name}" because upper price band or lot size is missing/invalid.`);
      return;
    }
    const lowerBandPaisa = Math.min(rupeesToPaisa(raw.lo) || upperBandPaisa, upperBandPaisa);
    const empDiscPaisa = rupeesToPaisa(raw.empDisc);
    const safeEmpDisc = empDiscPaisa < upperBandPaisa ? empDiscPaisa : 0;
    const finalPxRaw = rupeesToPaisa(raw.finalPx);
    const finalIssuePricePaisa =
      finalPxRaw > 0 && finalPxRaw > safeEmpDisc ? finalPxRaw : null;

    const openDate = isIsoDate(raw.open) ? raw.open : todayDate;
    const closeDate = isIsoDate(raw.close) ? raw.close : addDays(openDate, 2);
    const allotmentDate = isIsoDate(raw.allotd) ? raw.allotd : addDays(closeDate, 2);
    const unlockDate = addDays(allotmentDate, 1);
    const listingDate = isIsoDate(raw.listd) ? raw.listd : addDays(allotmentDate, 2);
    const board: BoardType = String(raw.type || "").toUpperCase() === "SME" ? "sme" : "mainboard";
    const cleanSlug = String(raw.id).replace(/[^A-Za-z0-9_-]/g, "") || String(idx + 1);
    const v2IpoId = `IPO-V1-${cleanSlug}`;

    const ipo: IpoRecord = {
      id: v2IpoId,
      name: String(raw.name).trim(),
      board,
      status: closeDate < todayDate ? "closed" : "open",
      openDate,
      closeDate,
      allotmentDate,
      asbaUnlockDatetime: `${unlockDate}T18:00:00+05:30`,
      listingDate,
      timelineSource: "Migrated from v1 (estimated — verify RHP dates)",
      timelineVerifiedAt: nowIso,
      timelineStatus: "estimated",
      timelineTimezone: "Asia/Kolkata",
      timelineVersion: 1,
      lowerBandPaisa,
      upperBandPaisa,
      finalIssuePricePaisa,
      lotSize,
      registrar: String(raw.registrar || "Registrar TBA").trim() || "Registrar TBA",
      quotas: {
        shareholder: { enabled: true, maxAmountPaisa: LAKH_2, discountPerSharePaisa: 0, combinableWithMain: true },
        employee: { enabled: true, maxAmountPaisa: LAKH_5, discountPerSharePaisa: safeEmpDisc, combinableWithMain: true },
        policyholder: { enabled: true, maxAmountPaisa: LAKH_2, discountPerSharePaisa: 0, combinableWithMain: true },
      },
      duplicatePolicy: {
        policyId: "SEBI-STD-V1",
        allowReservedWithMain: true,
        allowMultipleReserved: true,
      },
    };
    engine.addIpo(ipo);
    ipoIdMap.set(raw.id, v2IpoId);
  });

  // 3. Mark quota eligibility on investors for special-quota applications they actually made in v1
  for (const rawApp of db.apps) {
    if (!rawApp || typeof rawApp !== "object") continue;
    const mappedAcct = acctIdMap.get(rawApp.acct);
    const mappedIpoId = ipoIdMap.get(rawApp.ipo);
    if (!mappedAcct || !mappedIpoId) continue;
    const inv = engine.investors.get(mappedAcct.investorId);
    const ipo = engine.ipos.get(mappedIpoId);
    if (!inv || !ipo) continue;
    const cat = mapV1Category(rawApp.cat, ipo.board);
    if (cat === "shareholder") {
      inv.eligibleShareholderIpos = inv.eligibleShareholderIpos ?? [];
      if (!inv.eligibleShareholderIpos.includes(mappedIpoId)) inv.eligibleShareholderIpos.push(mappedIpoId);
    }
    if (cat === "employee") {
      inv.eligibleEmployeeIpos = inv.eligibleEmployeeIpos ?? [];
      if (!inv.eligibleEmployeeIpos.includes(mappedIpoId)) inv.eligibleEmployeeIpos.push(mappedIpoId);
    }
    if (cat === "policyholder") {
      inv.eligiblePolicyholderIpos = inv.eligiblePolicyholderIpos ?? [];
      if (!inv.eligiblePolicyholderIpos.includes(mappedIpoId)) inv.eligiblePolicyholderIpos.push(mappedIpoId);
    }
  }

  // 4. Migrate applications & synthesize valid chronological capital events
  let migratedApps = 0;
  let skippedApps = 0;

  db.apps.forEach((rawApp, idx) => {
    if (!rawApp || typeof rawApp !== "object") {
      skippedApps += 1;
      return;
    }
    const mappedAcct = acctIdMap.get(rawApp.acct);
    const mappedIpoId = ipoIdMap.get(rawApp.ipo);
    if (!mappedAcct || !mappedIpoId) {
      skippedApps += 1;
      warnings.push(`Skipped v1 application ${rawApp.id || idx}: references missing account or IPO.`);
      return;
    }
    const ipo = engine.ipos.get(mappedIpoId)!;
    const lots = Math.floor(Number(rawApp.lots));
    if (!Number.isSafeInteger(lots) || lots <= 0) {
      skippedApps += 1;
      warnings.push(`Skipped v1 application ${rawApp.id || idx}: invalid lots.`);
      return;
    }
    const category = mapV1Category(rawApp.cat, ipo.board);
    const appDate = isIsoDate(rawApp.date) ? rawApp.date : ipo.openDate;
    const baseTs = `${appDate}T10:00:00+05:30`;
    const cleanSlug = String(rawApp.id || idx).replace(/[^A-Za-z0-9_-]/g, "") || String(idx + 1);
    const v2AppId = `APP-V1-${cleanSlug}`;
    const unlockDate = ipo.asbaUnlockDatetime.slice(0, 10);

    try {
      const created = engine.createApplication({
        applicationId: v2AppId,
        ipoId: mappedIpoId,
        investorId: mappedAcct.investorId,
        dematId: mappedAcct.dematId,
        bankId: mappedAcct.bankId,
        category,
        lots,
        timestamp: baseTs,
        submitted: true,
        deviceId: "v1-migration",
      });

      const appliedPaisa = created.snapshot.appliedAmountPaisa;
      const mandate = String(rawApp.mandate || "Accepted");
      const allot = String(rawApp.allot || "Awaiting");

      if (mandate === "Rejected") {
        engine.appendCapitalEvent({
          idempotencyKey: `v1-mig-mf-${v2AppId}`,
          applicationId: v2AppId,
          type: "MANDATE_FAILED",
          amountPaisa: 0,
          bankTransactionDate: appDate,
          serverReceivedAt: `${appDate}T11:00:00+05:30`,
          note: "Migrated from v1 (UPI mandate rejected)",
        });
      } else {
        engine.appendCapitalEvent({
          idempotencyKey: `v1-mig-blk-${v2AppId}`,
          applicationId: v2AppId,
          type: "BLOCK_CONFIRMED",
          amountPaisa: appliedPaisa,
          bankTransactionDate: appDate,
          serverReceivedAt: `${appDate}T11:00:00+05:30`,
          evidenceReference: `V1-MIG-BLK-${v2AppId}`,
          note: `Migrated from v1 (mandate: ${mandate})`,
        });

        if (allot === "Allotted" || allot === "Not allotted") {
          const sharesAllotted =
            allot === "Allotted"
              ? Math.min(created.snapshot.sharesApplied, Math.max(0, Math.floor(Number(rawApp.shares) || ipo.lotSize)))
              : 0;
          const allotStatus: AllotmentStatus =
            sharesAllotted === 0
              ? "not_allotted"
              : sharesAllotted < created.snapshot.sharesApplied
                ? "partial"
                : "allotted";
          const allotTs = `${ipo.allotmentDate}T20:00:00+05:30`;

          engine.recordAllotmentCheck({
            applicationId: v2AppId,
            checkedAt: allotTs,
            bankDate: ipo.allotmentDate,
            status: allotStatus,
            allottedShares: sharesAllotted,
            provenance: "manual_confirmed",
            idempotencyKey: `v1-mig-allot-${v2AppId}`,
            rawNote: "Migrated from v1 allotment status",
          });

          if (rawApp.refund === "yes") {
            const pos = engine.computePosition(v2AppId, `${unlockDate}T12:00:00+05:30`);
            if (pos.expectedReleasePaisa > 0) {
              engine.appendCapitalEvent({
                idempotencyKey: `v1-mig-rel-${v2AppId}`,
                applicationId: v2AppId,
                type: "RELEASE_CONFIRMED",
                amountPaisa: pos.expectedReleasePaisa,
                bankTransactionDate: unlockDate,
                serverReceivedAt: `${unlockDate}T12:00:00+05:30`,
                evidenceReference: `V1-MIG-REL-${v2AppId}`,
                note: "Migrated from v1 (refund marked received)",
              });
            }
          }
        }
      }

      migratedApps += 1;
    } catch (err) {
      skippedApps += 1;
      warnings.push(
        `Skipped v1 application ${rawApp.id || idx}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  });

  // 5. Export and strictly validate via validateBackupSnapshot() (includes full ledger-rule replay!)
  const rawSnapshot = engine.exportState();
  rawSnapshot.schema = SNAPSHOT_SCHEMA;
  const validated = validateBackupSnapshot(rawSnapshot);

  return {
    snapshot: validated,
    summary: {
      investorsMigrated: validated.investors.length,
      iposMigrated: validated.ipos.length,
      applicationsMigrated: migratedApps,
      capitalEventsCreated: validated.capitalEvents.length,
      skippedApplications: skippedApps,
    },
    warnings,
    rawV1Preserved,
  };
}
