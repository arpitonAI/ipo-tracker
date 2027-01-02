// Blank-row fixes: normalise investor Demat / bank rows so blank rows added by mistake
// (e.g. tapping "Add Demat account") are never saved, counted, displayed, or used as defaults.
import type { ApplicationRecord, BankAccount, DematAccount, InvestorAccount } from "./types";
import { normalizePan, PAN_REGEX, sha256HexSync } from "./hash";
import { checkBankAccount, checkDematId, normaliseBankAccountInput, normaliseDematInput } from "./idFormats";

export const DEFAULT_BROKER_LABEL = "Primary Broker";
export const DEFAULT_BANK_LABEL = "Primary Bank";
export const BLANK_DEMAT_MASK = "DP-XXXXXXXX";
export const BLANK_BANK_MASK = "XXXXXXXX";

const clean = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** A saved masked Demat is "empty" when it carries no visible characters (DP-XXXXXXXX / XXXX / blank). */
export function isBlankDematMask(masked: unknown): boolean {
  const v = clean(masked).toUpperCase().replace(/^DP-?/, "");
  return v.length === 0 || /^X+$/.test(v);
}

export function isBlankBankMask(masked: unknown): boolean {
  const v = clean(masked).toUpperCase();
  return v.length === 0 || /^X+$/.test(v);
}

function isDefaultLabel(v: unknown, label: string): boolean {
  const s = clean(v);
  return s.length === 0 || s.toLowerCase() === label.toLowerCase();
}

/** Saved Demat row with no DP/client ID and no real broker name. */
export function isBlankSavedDemat(d: Pick<DematAccount, "broker" | "maskedDemat">): boolean {
  return isBlankDematMask(d.maskedDemat) && isDefaultLabel(d.broker, DEFAULT_BROKER_LABEL);
}

/** Saved bank row with no account number and no real bank name. */
export function isBlankSavedBank(b: Pick<BankAccount, "bankName" | "maskedAccount">): boolean {
  return isBlankBankMask(b.maskedAccount) && isDefaultLabel(b.bankName, DEFAULT_BANK_LABEL);
}

/** Demat rows that represent a real account (falls back to all rows if every row is blank). */
export function meaningfulDemats(inv: Pick<InvestorAccount, "demats">): DematAccount[] {
  const real = inv.demats.filter((d) => !isBlankSavedDemat(d));
  return real.length > 0 ? real : inv.demats.slice(0, 1);
}

export function meaningfulBanks(inv: Pick<InvestorAccount, "banks">): BankAccount[] {
  const real = inv.banks.filter((b) => !isBlankSavedBank(b));
  return real.length > 0 ? real : inv.banks.slice(0, 1);
}

export function dematCountForDisplay(inv: Pick<InvestorAccount, "demats">): number {
  return inv.demats.filter((d) => !isBlankSavedDemat(d)).length;
}

// ---------------------------------------------------------------------------
// Investor form rows
// ---------------------------------------------------------------------------

export type DematFormRow = { id: string; broker: string; demat: string; maskedDemat: string };
export type BankFormRow = { id: string; bankName: string; account: string; maskedAccount: string };

/** Form Demat row is blank when nothing was typed and nothing real is saved on it. */
export function isBlankDematFormRow(d: DematFormRow): boolean {
  if (clean(d.demat)) return false;
  if (!isDefaultLabel(d.broker, DEFAULT_BROKER_LABEL)) return false;
  return isBlankDematMask(d.maskedDemat);
}

export function isBlankBankFormRow(b: BankFormRow): boolean {
  if (clean(b.account)) return false;
  if (!isDefaultLabel(b.bankName, DEFAULT_BANK_LABEL)) return false;
  return isBlankBankMask(b.maskedAccount);
}

const normId = (v: string): string => v.replace(/[^A-Za-z0-9]/g, "").toUpperCase();

export type NormaliseResult<T> = { ok: true; rows: T[] } | { ok: false; error: string };

/**
 * Normalises Demat form rows for saving:
 * - drops blank rows (unless every row is blank: then keeps exactly one placeholder row so the
 *   investor keeps a valid default Demat; it is displayed as "0 Demat");
 * - rejects the same Demat / client ID typed twice;
 * - rejects a typed Demat / BO ID that is not a valid NSDL (IN + 14 digits) or CDSL (16 digits) ID,
 *   and a typed bank account number that is not 9-18 digits (item 16; never silently blanked);
 * - provisional isPrimary on the first kept row; saveInvestorForm() then calls
 *   finaliseInvestorAccounts() so isPrimary matches defaultDematId.
 *
 * Duplicate note: saved Demat / bank IDs keep only their last 4 characters, so duplicates can only be
 * detected between full IDs typed in the same form submission (see docs in blank-rows-pass2 audit).
 */
export function normaliseDematFormRows(rows: DematFormRow[]): NormaliseResult<DematAccount> {
  const nonBlank = rows.filter((d) => !isBlankDematFormRow(d));
  const kept = nonBlank.length > 0 ? nonBlank : rows.slice(0, 1);
  const seen = new Map<string, number>();
  for (let i = 0; i < kept.length; i++) {
    const typed = normId(normaliseDematInput(kept[i]!.demat));
    if (!typed) continue;
    const prev = seen.get(typed);
    if (prev !== undefined) {
      return { ok: false, error: `Demat accounts ${prev + 1} and ${i + 1} have the same Demat / client ID. Remove the duplicate.` };
    }
    seen.set(typed, i);
  }
  for (let i = 0; i < kept.length; i++) {
    const typed = clean(kept[i]!.demat);
    if (typed) {
      const check = checkDematId(typed);
      if (check.kind === "invalid") return { ok: false, error: `Demat account ${i + 1}: ${check.error}` };
    }
  }
  const out = kept.map((d, i) => {
    const typed = clean(d.demat);
    const full = normaliseDematInput(typed);
    return {
      id: d.id,
      broker: clean(d.broker) || DEFAULT_BROKER_LABEL,
      maskedDemat: typed ? "DP-XXXX" + full.slice(-4) : clean(d.maskedDemat) || BLANK_DEMAT_MASK,
      isPrimary: i === 0,
    };
  });
  if (out.length === 0) {
    return { ok: false, error: "Add at least one Demat account." };
  }
  return { ok: true, rows: out };
}

export function normaliseBankFormRows(rows: BankFormRow[]): NormaliseResult<BankAccount> {
  const nonBlank = rows.filter((b) => !isBlankBankFormRow(b));
  const kept = nonBlank.length > 0 ? nonBlank : rows.slice(0, 1);
  const seen = new Map<string, number>();
  for (let i = 0; i < kept.length; i++) {
    const typed = normaliseBankAccountInput(kept[i]!.account);
    if (!typed) continue;
    const prev = seen.get(typed);
    if (prev !== undefined) {
      return { ok: false, error: `Bank accounts ${prev + 1} and ${i + 1} have the same account number. Remove the duplicate.` };
    }
    seen.set(typed, i);
  }
  for (let i = 0; i < kept.length; i++) {
    const typed = clean(kept[i]!.account);
    if (typed) {
      const check = checkBankAccount(typed);
      if (check.kind === "invalid") return { ok: false, error: `Bank account ${i + 1}: ${check.error}` };
    }
  }
  const out = kept.map((b) => {
    const typed = clean(b.account);
    const alnum = normaliseBankAccountInput(typed);
    return {
      id: b.id,
      bankName: clean(b.bankName) || DEFAULT_BANK_LABEL,
      maskedAccount: typed ? "XXXX" + alnum.slice(-4) : clean(b.maskedAccount) || BLANK_BANK_MASK,
      asbaSupported: true,
      upiSupported: true,
    };
  });
  if (out.length === 0) {
    return { ok: false, error: "Add at least one bank account." };
  }
  return { ok: true, rows: out };
}

// ---------------------------------------------------------------------------
// Repair of already-saved data (runs on every restore: local cache, cloud pull, backup, migration)
// ---------------------------------------------------------------------------

/**
 * Drops saved blank Demat / bank rows from investors. Never drops:
 * - a row with real data,
 * - a row referenced by any application (dematId / bankId),
 * - the last remaining row of an investor.
 * Repoints defaultDematId / defaultBankId when the default row was dropped.
 * Returns the number of rows removed. Mutates the given investor objects.
 */
export function repairBlankInvestorRows(
  investors: InvestorAccount[],
  applications: ReadonlyArray<Pick<ApplicationRecord, "investorId" | "dematId" | "bankId">>
): number {
  let removed = 0;
  for (const inv of investors) {
    const usedDemats = new Set(applications.filter((a) => a.investorId === inv.id).map((a) => a.dematId));
    const usedBanks = new Set(applications.filter((a) => a.investorId === inv.id).map((a) => a.bankId));
    if (Array.isArray(inv.demats) && inv.demats.length > 1) {
      const kept = inv.demats.filter((d) => !isBlankSavedDemat(d) || usedDemats.has(d.id));
      const next = kept.length > 0 ? kept : [inv.demats[0]!];
      if (next.length < inv.demats.length) {
        removed += inv.demats.length - next.length;
        inv.demats = next;
      }
    }
    if (Array.isArray(inv.banks) && inv.banks.length > 1) {
      const kept = inv.banks.filter((b) => !isBlankSavedBank(b) || usedBanks.has(b.id));
      const next = kept.length > 0 ? kept : [inv.banks[0]!];
      if (next.length < inv.banks.length) {
        removed += inv.banks.length - next.length;
        inv.banks = next;
      }
    }
    finaliseInvestorAccounts(inv, { usedDemats, usedBanks });
  }
  return removed;
}

/**
 * Default / primary consistency (Pass 2, ChatGPT item A + item 8).
 * Invariant after this runs:
 * - defaultDematId / defaultBankId always point at an existing row of the investor;
 * - a default that points at a blank placeholder moves to the first real row when one exists
 *   (unless an application still uses that placeholder);
 * - isPrimary is true on exactly the default Demat row.
 * Idempotent. Returns true when anything changed.
 */
export function finaliseInvestorAccounts(
  inv: Pick<InvestorAccount, "demats" | "banks" | "defaultDematId" | "defaultBankId">,
  used: { usedDemats?: Set<string>; usedBanks?: Set<string> } = {}
): boolean {
  let changed = false;
  if (Array.isArray(inv.demats) && inv.demats.length > 0) {
    const def = inv.demats.find((d) => d.id === inv.defaultDematId);
    let target = def;
    if (!def) {
      target = inv.demats.find((d) => !isBlankSavedDemat(d)) ?? inv.demats[0];
    } else if (isBlankSavedDemat(def) && !used.usedDemats?.has(def.id)) {
      target = inv.demats.find((d) => !isBlankSavedDemat(d)) ?? def;
    }
    if (target && target.id !== inv.defaultDematId) {
      inv.defaultDematId = target.id;
      changed = true;
    }
    for (const d of inv.demats) {
      const want = d.id === inv.defaultDematId;
      if (d.isPrimary !== want) {
        d.isPrimary = want;
        changed = true;
      }
    }
  }
  if (Array.isArray(inv.banks) && inv.banks.length > 0) {
    const def = inv.banks.find((b) => b.id === inv.defaultBankId);
    let target = def;
    if (!def) {
      target = inv.banks.find((b) => !isBlankSavedBank(b)) ?? inv.banks[0];
    } else if (isBlankSavedBank(def) && !used.usedBanks?.has(def.id)) {
      target = inv.banks.find((b) => !isBlankSavedBank(b)) ?? def;
    }
    if (target && target.id !== inv.defaultBankId) {
      inv.defaultBankId = target.id;
      changed = true;
    }
  }
  return changed;
}

/** Real (non-placeholder) rows only; empty array when the investor has none. */
export function realDemats(inv: Pick<InvestorAccount, "demats">): DematAccount[] {
  return (inv.demats ?? []).filter((d) => !isBlankSavedDemat(d));
}
export function realBanks(inv: Pick<InvestorAccount, "banks">): BankAccount[] {
  return (inv.banks ?? []).filter((b) => !isBlankSavedBank(b));
}

/**
 * Display order: the default account first (when it is a real row), then the other real rows.
 * Placeholder rows are never returned.
 */
export function displayDemats(inv: Pick<InvestorAccount, "demats" | "defaultDematId">): DematAccount[] {
  const real = realDemats(inv);
  const def = real.find((d) => d.id === inv.defaultDematId);
  return def ? [def, ...real.filter((d) => d !== def)] : real;
}
export function displayBanks(inv: Pick<InvestorAccount, "banks" | "defaultBankId">): BankAccount[] {
  const real = realBanks(inv);
  const def = real.find((b) => b.id === inv.defaultBankId);
  return def ? [def, ...real.filter((b) => b !== def)] : real;
}

/** Human label for a Demat row: broker, plus masked ID only when it carries real characters. */
export function dematDisplayLabel(d: Pick<DematAccount, "broker" | "maskedDemat">, revealIds: boolean): string {
  const broker = clean(d.broker) || DEFAULT_BROKER_LABEL;
  if (isBlankDematMask(d.maskedDemat)) return broker; // broker-only Demat: never show DP-XXXXXXXX
  return `${broker} ${revealIds ? d.maskedDemat : "DP-••••"}`;
}

/** Bank name for display; the default label is replaced by a neutral "Bank". */
export function bankDisplayName(b: Pick<BankAccount, "bankName">): string {
  return isDefaultLabel(b.bankName, DEFAULT_BANK_LABEL) ? "Bank" : clean(b.bankName);
}

/** Masked account for display, or null when the saved mask has no real characters. */
export function bankDisplayMask(b: Pick<BankAccount, "maskedAccount">, revealIds: boolean): string | null {
  if (isBlankBankMask(b.maskedAccount)) return null;
  return revealIds ? clean(b.maskedAccount) : "••••";
}

/**
 * Bank name shown for an application snapshot. A snapshot taken against a blank placeholder bank
 * (default label "Primary Bank" and no account digits) is shown as "No bank saved", and a real
 * account saved without a bank name is shown as "Bank" - never the placeholder label.
 */
export function snapshotBankDisplay(bankName: unknown, maskedAccount: unknown): string {
  if (isBlankBankMask(maskedAccount) && isDefaultLabel(bankName, DEFAULT_BANK_LABEL)) return "No bank saved";
  return bankDisplayName({ bankName: clean(bankName) });
}

/** Investor search across name and every real bank / Demat row (names and masked IDs). */
export function investorMatchesSearch(
  inv: Pick<InvestorAccount, "fullName" | "banks" | "demats">,
  query: string
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (inv.fullName.toLowerCase().includes(q)) return true;
  if (realBanks(inv).some((b) => clean(b.bankName).toLowerCase().includes(q) || (!isBlankBankMask(b.maskedAccount) && clean(b.maskedAccount).toLowerCase().includes(q)))) return true;
  if (realDemats(inv).some((d) => clean(d.broker).toLowerCase().includes(q) || (!isBlankDematMask(d.maskedDemat) && clean(d.maskedDemat).toLowerCase().includes(q)))) return true;
  return false;
}

/** Demat / bank ids of an investor that are referenced by applications (cannot be removed in the form). */
export function referencedAccountIds(
  investorId: string,
  applications: Iterable<Pick<ApplicationRecord, "investorId" | "dematId" | "bankId">>
): { demats: Set<string>; banks: Set<string> } {
  const demats = new Set<string>();
  const banks = new Set<string>();
  for (const a of applications) {
    if (a.investorId !== investorId) continue;
    demats.add(a.dematId);
    banks.add(a.bankId);
  }
  return { demats, banks };
}

// ---------------------------------------------------------------------------
// Duplicate PAN (Pass 2): one validator for every PAN entry path
// ---------------------------------------------------------------------------

/**
 * Finds another investor that already owns `rawPan`, checking every representation:
 * - current hash  "pan-"    + sha256(PAN)
 * - legacy v1 hash "v1-pan-" + sha256(PAN) (migrated investors)
 * - the decrypted PAN held in the vault (panVault)
 * The investor being edited (excludeInvestorId) is never reported as its own duplicate.
 * Returns null for an empty / malformed PAN (format errors are reported by the save flow).
 */
export function findDuplicateInvestorPan(
  rawPan: string,
  investors: Iterable<Pick<InvestorAccount, "id" | "fullName" | "panHash">>,
  panVault: ReadonlyMap<string, string>,
  excludeInvestorId?: string | null
): Pick<InvestorAccount, "id" | "fullName"> | null {
  const pan = normalizePan(rawPan);
  if (!PAN_REGEX.test(pan)) return null;
  const digest = sha256HexSync(pan);
  const hashes = new Set(["pan-" + digest, "v1-pan-" + digest]);
  for (const o of investors) {
    if (excludeInvestorId && o.id === excludeInvestorId) continue;
    if (hashes.has(o.panHash)) return { id: o.id, fullName: o.fullName };
    const saved = panVault.get(o.id);
    if (saved && normalizePan(saved) === pan) return { id: o.id, fullName: o.fullName };
  }
  return null;
}

export function duplicatePanMessage(ownerName: string): string {
  return `This PAN is already saved for ${ownerName}. Each investor / entity should have its own PAN.`;
}
