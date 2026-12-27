// Non-destructive, pure, idempotent v1 (ipoTracker.v1) -> v2 ledger migration.
// - Preserves full investor/entity names sorted A-Z.
// - Masks PANs/Demat IDs (never persists plaintext PANs into the v2 ledger snapshot).
// - Rebuilds valid immutable snapshots & chronological capital events, then validates the
//   entire migrated state via validateBackupSnapshot() (including live ledger-rule replay).
// - Preserves the untouched v1 JSON backup string so migration is 100% non-destructive.
//
// Phase 5 Pass 2 honesty rules:
// - v1 never stored bank transaction references, so migration NEVER fabricates BLOCK_CONFIRMED /
//   RELEASE_CONFIRMED events or synthetic "V1-MIG-..." bank evidence. Migrated applications carry
//   PLAN_CONFIRMED (planned exposure, Rs 0 confirmed blocked) plus an honest migration note.
// - Missing allotted share counts are never guessed (left 0 / unconfirmed).
// - panHash is derived strictly from the normalized identifier string alone.
// - ID sanitization is collision-free (deterministic numeric suffix on collision).
// - No v1 application is dropped because of v2 duplicate/eligibility inference.

import {
  SNAPSHOT_SCHEMA,
  validateBackupSnapshot,
  type ValidatedBackupSnapshot,
} from "./backup-validator";
import { CapitalLedgerEngine } from "./ledger";
import {
  LAKH_2,
  LAKH_5,
  LAKH_10,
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
  // Narrow inference (Gemini P0-5): personal names containing words like "Investments" or "Capital"
  // are NOT treated as corporates. Only explicit company suffixes imply a corporate entity.
  if (/\b(pvt|private limited|ltd|limited|llp)\.?\s*$/i.test(name.trim()) || /\bprivate limited\b/i.test(name)) {
    return "corporate";
  }
  return "individual";
}

/** Normalized identifier string: uppercase alphanumerics of the full PAN if present, else of the stored PAN tail. */
export function normalizedV1Identifier(acct: Pick<V1Account, "pan" | "panFull">): string {
  const full = String(acct.panFull || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (full) return full;
  return String(acct.pan || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** Minimal synchronous SHA-256 (migration must stay synchronous and browser-safe). */
export function sha256HexSync(input: string): string {
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const bytes = Array.from(new TextEncoder().encode(input));
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  bytes.push((hi >>> 24) & 0xff, (hi >>> 16) & 0xff, (hi >>> 8) & 0xff, hi & 0xff);
  bytes.push((lo >>> 24) & 0xff, (lo >>> 16) & 0xff, (lo >>> 8) & 0xff, lo & 0xff);
  const rotr = (x: number, n: number) => ((x >>> n) | (x << (32 - n))) >>> 0;
  const w = new Array<number>(64);
  for (let off = 0; off < bytes.length; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = ((bytes[off + i * 4]! << 24) | (bytes[off + i * 4 + 1]! << 16) | (bytes[off + i * 4 + 2]! << 8) | bytes[off + i * 4 + 3]!) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H as [number, number, number, number, number, number, number, number];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0]! + a) >>> 0; H[1] = (H[1]! + b) >>> 0; H[2] = (H[2]! + c) >>> 0; H[3] = (H[3]! + d) >>> 0;
    H[4] = (H[4]! + e) >>> 0; H[5] = (H[5]! + f) >>> 0; H[6] = (H[6]! + g) >>> 0; H[7] = (H[7]! + h) >>> 0;
  }
  return H.map((x) => x.toString(16).padStart(8, "0")).join("");
}

/** panHash computed strictly from the normalized identifier string alone (never mixed with accountId). */
export function computeMigratedPanHash(acct: Pick<V1Account, "pan" | "panFull">): string {
  return "v1-pan-" + sha256HexSync(normalizedV1Identifier(acct));
}

/** Honest mask: never invents digits. Unknown identifiers are shown as XXXXXXXXXX. */
function maskPanSafely(acct: V1Account): string {
  const full = String(acct.panFull || "").trim().toUpperCase();
  if (/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(full)) {
    return "XXXXX" + full.slice(5, 9) + "X";
  }
  const tail = String(acct.pan || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  if (tail.length >= 4) {
    return "XXXXX" + tail.slice(-4) + "X";
  }
  return "XXXXXXXXXX";
}

function maskDematSafely(demat: string | undefined): string {
  const digits = String(demat || "").replace(/[^A-Za-z0-9]/g, "");
  if (digits.length >= 4) return "DP-XXXX" + digits.slice(-4);
  return "DP-XXXXXXXX";
}

/** Collision-free deterministic ID: appends "-2", "-3", ... when the sanitized base is already used. */
function allocateId(prefix: string, rawId: unknown, idx: number, used: Set<string>): string {
  const slug = String(rawId ?? "").replace(/[^A-Za-z0-9_-]/g, "") || String(idx + 1);
  const base = prefix + slug;
  let candidate = base;
  let n = 2;
  while (used.has(candidate)) {
    candidate = base + "-" + n;
    n += 1;
  }
  used.add(candidate);
  return candidate;
}

/**
 * Case-insensitive v1 category mapping. "HNI"/"NII" (no s/b prefix) is split by amount:
 * up to Rs 10 lakh -> snii, above -> bnii (amountPaisa optional).
 */
export function mapV1Category(
  cat: string | undefined,
  board: BoardType,
  amountPaisa?: number
): ApplicationCategory {
  const c = String(cat || "").trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (c === "shni" || c === "snii" || c === "smallhni" || c === "snii(") return "snii";
  if (c === "bhni" || c === "bnii" || c === "bighni") return "bnii";
  if (c === "hni" || c === "nii") {
    return amountPaisa !== undefined && amountPaisa > LAKH_10 ? "bnii" : "snii";
  }
  if (c === "employee" || c === "emp") return "employee";
  if (c === "shareholder" || c === "sh") return "shareholder";
  if (c === "policyholder") return "policyholder";
  if (c === "sme" || c === "smeindividual" || c === "individual") return board === "sme" ? "sme_individual" : "retail";
  return board === "sme" ? "sme_individual" : "retail";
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


function estimateV1AmountPaisa(rawApp: V1App, ipo: IpoRecord): number | undefined {
  const lots = Math.floor(Number(rawApp.lots));
  if (!Number.isSafeInteger(lots) || lots <= 0) return undefined;
  return lots * ipo.lotSize * ipo.upperBandPaisa;
}

/**
 * A migrated v1 application is closed history when its allotment outcome is known
 * (Allotted / Not allotted) or its IPO had already closed and unlocked before migration day.
 */
export function isClosedHistoricalV1App(ipo: IpoRecord, allot: string, todayDate: string): boolean {
  const a = String(allot || "").trim().toLowerCase();
  // Known outcome => settled history.
  if (a === "allotted" || a === "not allotted" || a === "notallotted") return true;
  // Still awaiting a result => active/unsettled, keep planned exposure.
  if (a === "" || a === "awaiting") return false;
  if (ipo.status === "closed" || ipo.status === "post_unlock") return true;
  return ipo.closeDate < todayDate;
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

  // Read-only serialization: the input object and the v1 localStorage value are never mutated.
  const rawV1Preserved = JSON.stringify(v1Raw);
  const warnings: string[] = [];
  const engine = new CapitalLedgerEngine();
  const todayDate = nowIso.slice(0, 10);

  // 1. Migrate investors sorted A-Z by full name (strictly masking PANs/Demats; never persisting raw PAN)
  const sortedAccts = [...db.accounts].sort((a, b) =>
    String(a?.name || "").localeCompare(String(b?.name || ""), "en", { sensitivity: "base", numeric: true })
  );
  const acctIdMap = new Map<string, { investorId: string; dematId: string; bankId: string }>();
  const usedInvestorIds = new Set<string>();
  const purePanHashByInvestor = new Map<string, string>();

  sortedAccts.forEach((raw, idx) => {
    if (!raw || typeof raw !== "object" || !raw.id || !String(raw.name || "").trim()) {
      warnings.push("Skipped malformed v1 account at index " + idx + ".");
      return;
    }
    const cleanId = allocateId("INV-V1-", raw.id, idx, usedInvestorIds);
    const suffix = cleanId.slice("INV-V1-".length);
    const dematId = "DM-V1-" + suffix;
    const bankId = "BK-V1-" + suffix;
    if (cleanId !== "INV-V1-" + (String(raw.id).replace(/[^A-Za-z0-9_-]/g, "") || String(idx + 1))) {
      warnings.push('v1 account id "' + raw.id + '" collided after sanitization; migrated as ' + cleanId + ".");
    }

    // Honest mask; on collisions the real mask is kept (never replaced by synthetic last-4 digits).
    const maskedPan = maskPanSafely(raw);
    // Blank / missing identifiers must never collide: each such account gets its own deterministic hash.
    const identifierMissing = normalizedV1Identifier(raw) === "";
    const pureHash = identifierMissing ? "v1-missing-pan-" + cleanId : computeMigratedPanHash(raw);
    if (identifierMissing) {
      warnings.push('v1 account "' + String(raw.name).trim() + '" has no PAN/identifier; assigned a distinct placeholder identity (' + cleanId + ').');
    }

    const investor: InvestorAccount = {
      id: cleanId,
      fullName: String(raw.name).trim(),
      entityType: inferEntityType(String(raw.name)),
      maskedPan,
      panHash: pureHash,
      demats: [
        {
          id: dematId,
          broker: String(raw.broker || "Primary Broker").trim() || "Primary Broker",
          maskedDemat: maskDematSafely(raw.demat),
          isPrimary: true,
        },
      ],
      banks: [
        {
          id: bankId,
          bankName: String(raw.bank || "Primary Bank").trim() || "Primary Bank",
          maskedAccount: raw.upi ? String(raw.upi).trim() : "XXXXXXXX",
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
    purePanHashByInvestor.set(cleanId, pureHash);
    // First occurrence wins for legacy references; later colliding accounts still migrate with their own IDs.
    if (!acctIdMap.has(raw.id)) acctIdMap.set(raw.id, { investorId: cleanId, dematId, bankId });
  });

  // Earliest v1 application date per IPO (used to infer a missing IPO open date).
  const earliestAppDateByIpo = new Map<string, string>();
  for (const a of db.apps) {
    if (!a || typeof a !== "object" || !isIsoDate(a.date)) continue;
    const prev = earliestAppDateByIpo.get(String(a.ipo));
    if (!prev || a.date < prev) earliestAppDateByIpo.set(String(a.ipo), a.date);
  }

  // 2. Migrate IPOs
  const ipoIdMap = new Map<string, string>();
  const usedIpoIds = new Set<string>();
  db.ipos.forEach((raw, idx) => {
    if (!raw || typeof raw !== "object" || !raw.id || !String(raw.name || "").trim()) {
      warnings.push("Skipped malformed v1 IPO at index " + idx + ".");
      return;
    }
    const upperBandPaisa = rupeesToPaisa(raw.hi);
    const lotSize = Math.floor(Number(raw.lot));
    if (upperBandPaisa <= 0 || !Number.isSafeInteger(lotSize) || lotSize <= 0) {
      warnings.push('Skipped v1 IPO "' + raw.name + '" because upper price band or lot size is missing/invalid.');
      return;
    }
    const lowerBandPaisa = Math.min(rupeesToPaisa(raw.lo) || upperBandPaisa, upperBandPaisa);
    const empDiscPaisa = rupeesToPaisa(raw.empDisc);
    const safeEmpDisc = empDiscPaisa < upperBandPaisa ? empDiscPaisa : 0;
    const finalPxRaw = rupeesToPaisa(raw.finalPx);
    const finalIssuePricePaisa =
      finalPxRaw > 0 && finalPxRaw > safeEmpDisc ? finalPxRaw : null;

    // Pre-July-2025 SME IPOs (and any v1 IPO) missing raw.open must not default to today, which would
    // apply the post-July-2025 SME rules and drop historical 1-lot applications.
    const earliestAppDate = earliestAppDateByIpo.get(String(raw.id));
    const openDate = isIsoDate(raw.open)
      ? raw.open
      : isIsoDate(raw.close)
        ? addDays(raw.close, -2)
        : earliestAppDate
          ? earliestAppDate
          : isIsoDate(raw.allotd)
            ? addDays(raw.allotd, -4)
            : isIsoDate(raw.listd)
              ? addDays(raw.listd, -6)
              : todayDate;
    if (!isIsoDate(raw.open)) {
      warnings.push('v1 IPO "' + String(raw.name).trim() + '" had no open date; inferred ' + openDate + ' from its other dates.');
    }
    const closeDate = isIsoDate(raw.close) ? raw.close : addDays(openDate, 2);
    const allotmentDate = isIsoDate(raw.allotd) ? raw.allotd : addDays(closeDate, 2);
    const unlockDate = addDays(allotmentDate, 1);
    const listingDate = isIsoDate(raw.listd) ? raw.listd : addDays(allotmentDate, 2);
    const board: BoardType = String(raw.type || "").toUpperCase() === "SME" ? "sme" : "mainboard";
    const v2IpoId = allocateId("IPO-V1-", raw.id, idx, usedIpoIds);
    const liveId = typeof raw.liveId === "string" && raw.liveId.trim() ? raw.liveId.trim() : String(raw.id);

    const ipo: IpoRecord = {
      id: v2IpoId,
      liveId,
      name: String(raw.name).trim(),
      board,
      status: closeDate < todayDate ? "closed" : "open",
      openDate,
      closeDate,
      allotmentDate,
      asbaUnlockDatetime: unlockDate + "T18:00:00+05:30",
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
    if (!ipoIdMap.has(raw.id)) ipoIdMap.set(raw.id, v2IpoId);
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
    const cat = mapV1Category(rawApp.cat, ipo.board, estimateV1AmountPaisa(rawApp, ipo));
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

  // 4. Migrate applications. Historical v1 records are preserved even when v2 duplicate or
  //    entity-eligibility inference would reject them: the check runs against a temporary
  //    isolated identity, then the pure panHash / inferred entity type are restored.
  let migratedApps = 0;
  let skippedApps = 0;
  const usedAppIds = new Set<string>();

  db.apps.forEach((rawApp, idx) => {
    if (!rawApp || typeof rawApp !== "object") {
      skippedApps += 1;
      warnings.push("Skipped malformed v1 application at index " + idx + ".");
      return;
    }
    const mappedAcct = acctIdMap.get(rawApp.acct);
    const mappedIpoId = ipoIdMap.get(rawApp.ipo);
    if (!mappedAcct || !mappedIpoId) {
      skippedApps += 1;
      warnings.push("Skipped v1 application " + (rawApp.id || idx) + ": references missing account or IPO.");
      return;
    }
    const ipo = engine.ipos.get(mappedIpoId)!;
    const investor = engine.investors.get(mappedAcct.investorId)!;
    const lots = Math.floor(Number(rawApp.lots));
    if (!Number.isSafeInteger(lots) || lots <= 0) {
      skippedApps += 1;
      warnings.push("Skipped v1 application " + (rawApp.id || idx) + ": invalid lots.");
      return;
    }
    const category = mapV1Category(rawApp.cat, ipo.board, estimateV1AmountPaisa(rawApp, ipo));
    const appDate = isIsoDate(rawApp.date) ? rawApp.date : ipo.openDate;
    const baseTs = appDate + "T10:00:00+05:30";
    const v2AppId = allocateId("APP-V1-", rawApp.id || idx, idx, usedAppIds);

    const originalEntity = investor.entityType;
    const pureHash = purePanHashByInvestor.get(investor.id)!;
    const attempt = () =>
      engine.createApplication({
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

    let created;
    try {
      created = attempt();
    } catch (firstErr) {
      // Preserve the historical record: isolate identity for the duplicate check and relax only
      // the inferred entity type (name-based inference can be wrong for historical records).
      investor.panHash = "v1-migration-isolated-" + v2AppId;
      investor.entityType = "individual";
      try {
        created = attempt();
        warnings.push(
          "Preserved v1 application " + (rawApp.id || idx) + " despite v2 inference rule: " +
            (firstErr instanceof Error ? firstErr.message : String(firstErr))
        );
      } catch (err) {
        investor.panHash = pureHash;
        investor.entityType = originalEntity;
        usedAppIds.delete(v2AppId);
        skippedApps += 1;
        warnings.push(
          "Skipped v1 application " + (rawApp.id || idx) + ": " + (err instanceof Error ? err.message : String(err))
        );
        return;
      }
      investor.panHash = pureHash;
      investor.entityType = originalEntity;
    }

    try {
      const appliedPaisa = created.snapshot.appliedAmountPaisa;
      const mandate = String(rawApp.mandate || "Pending").trim();
      const allot = String(rawApp.allot || "Awaiting").trim();

      if (mandate === "Rejected") {
        engine.appendCapitalEvent({
          idempotencyKey: "v1-mig-mf-" + v2AppId,
          applicationId: v2AppId,
          type: "MANDATE_FAILED",
          amountPaisa: 0,
          bankTransactionDate: appDate,
          serverReceivedAt: appDate + "T11:00:00+05:30",
          note: "Migrated from v1 (UPI mandate rejected)",
        });
      } else if (isClosedHistoricalV1App(ipo, allot, todayDate)) {
        // Closed historical IPOs are kept as application records only; they must not inflate live Planned.
      } else {
        // Honest migration state: v1 stored no bank transaction reference, so no BLOCK_CONFIRMED.
        // Pending, Accepted and any other mandate become planned exposure only (Rs 0 confirmed blocked).
        engine.appendCapitalEvent({
          idempotencyKey: "v1-mig-plan-" + v2AppId,
          applicationId: v2AppId,
          type: "PLAN_CONFIRMED",
          amountPaisa: appliedPaisa,
          bankTransactionDate: appDate,
          serverReceivedAt: appDate + "T11:00:00+05:30",
          note:
            "Migrated from v1 (mandate: " + mandate + "). No bank block reference exists in v1; " +
            "confirm the bank block manually if funds are still blocked. Historical v1 allotment/refund " +
            "status is recorded as an application outcome only.",
        });
      }

      if (mandate !== "Rejected" && (allot === "Allotted" || allot === "Not allotted")) {
        const sharesRaw = rawApp.shares;
        const sharesKnown =
          sharesRaw !== undefined && sharesRaw !== null && String(sharesRaw).trim() !== "" &&
          Number.isSafeInteger(Math.floor(Number(sharesRaw))) && Number(sharesRaw) >= 0;
        let record = true;
        let sharesAllotted = 0;
        let allotStatus: AllotmentStatus = "not_allotted";
        if (allot === "Not allotted") {
          sharesAllotted = 0;
          allotStatus = "not_allotted";
        } else if (!sharesKnown || Math.floor(Number(sharesRaw)) === 0) {
          // Never guess missing allotted shares as 1 lot: leave 0 / unconfirmed.
          record = false;
          warnings.push(
            "v1 application " + (rawApp.id || idx) + ' marked "Allotted" without an allotted share count; left unconfirmed (0 shares).'
          );
        } else {
          const s = Math.floor(Number(sharesRaw));
          if (s > created.snapshot.sharesApplied) {
            record = false;
            warnings.push(
              "v1 application " + (rawApp.id || idx) + " has allotted shares (" + s + ") above applied shares; left unconfirmed."
            );
          } else {
            sharesAllotted = s;
            allotStatus = s < created.snapshot.sharesApplied ? "partial" : "allotted";
          }
        }
        if (record) {
          engine.recordAllotmentCheck({
            applicationId: v2AppId,
            checkedAt: ipo.allotmentDate + "T20:00:00+05:30",
            bankDate: ipo.allotmentDate,
            status: allotStatus,
            allottedShares: sharesAllotted,
            provenance: "manual_confirmed",
            idempotencyKey: "v1-mig-allot-" + v2AppId,
            rawNote:
              "Migrated from v1 allotment status" +
              (rawApp.refund === "yes" ? " (v1 refund marked received; no bank release reference in v1)" : ""),
          });
        }
      }
      // Historical settlement is never converted into RELEASE_CONFIRMED without a real bank reference,
      // and with Rs 0 confirmed blocked it cannot inflate live Pending Confirmation amounts.

      migratedApps += 1;
    } catch (err) {
      warnings.push(
        "v1 application " + (rawApp.id || idx) + " migrated, but a follow-up event was not recorded: " +
          (err instanceof Error ? err.message : String(err))
      );
      migratedApps += 1;
    }
  });

  // Restore pure panHash on every application snapshot (in case an isolated identity was used).
  for (const app of engine.applications.values()) {
    const pure = purePanHashByInvestor.get(app.investorId);
    if (pure && app.snapshot.panHash !== pure) {
      const snap = { ...app.snapshot, panHash: pure, entityType: engine.investors.get(app.investorId)!.entityType };
      engine.applications.set(app.id, { ...app, snapshot: Object.freeze(snap) });
    }
  }
  for (const [invId, pure] of purePanHashByInvestor) {
    const inv = engine.investors.get(invId);
    if (inv) inv.panHash = pure;
  }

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
