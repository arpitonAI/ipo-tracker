// Blank-row fixes: normalise investor Demat / bank rows so blank rows added by mistake
// (e.g. tapping "Add Demat account") are never saved, counted, displayed, or used as defaults.
import type { ApplicationRecord, BankAccount, DematAccount, InvestorAccount } from "./types";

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
 * - keeps isPrimary on the first kept row.
 */
export function normaliseDematFormRows(rows: DematFormRow[]): NormaliseResult<DematAccount> {
  const nonBlank = rows.filter((d) => !isBlankDematFormRow(d));
  const kept = nonBlank.length > 0 ? nonBlank : rows.slice(0, 1);
  const seen = new Map<string, number>();
  for (let i = 0; i < kept.length; i++) {
    const typed = normId(kept[i]!.demat);
    if (!typed) continue;
    const prev = seen.get(typed);
    if (prev !== undefined) {
      return { ok: false, error: `Demat accounts ${prev + 1} and ${i + 1} have the same Demat / client ID. Remove the duplicate.` };
    }
    seen.set(typed, i);
  }
  const out = kept.map((d, i) => {
    const typed = clean(d.demat);
    const alnum = typed.replace(/[^A-Za-z0-9]/g, "");
    return {
      id: d.id,
      broker: clean(d.broker) || DEFAULT_BROKER_LABEL,
      maskedDemat: typed ? (alnum.length >= 4 ? "DP-XXXX" + alnum.slice(-4) : BLANK_DEMAT_MASK) : clean(d.maskedDemat) || BLANK_DEMAT_MASK,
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
    const typed = normId(kept[i]!.account);
    if (!typed) continue;
    const prev = seen.get(typed);
    if (prev !== undefined) {
      return { ok: false, error: `Bank accounts ${prev + 1} and ${i + 1} have the same account number. Remove the duplicate.` };
    }
    seen.set(typed, i);
  }
  const out = kept.map((b) => {
    const typed = clean(b.account);
    const alnum = typed.replace(/[^A-Za-z0-9]/g, "");
    return {
      id: b.id,
      bankName: clean(b.bankName) || DEFAULT_BANK_LABEL,
      maskedAccount: typed ? (alnum.length >= 4 ? "XXXX" + alnum.slice(-4) : BLANK_BANK_MASK) : clean(b.maskedAccount) || BLANK_BANK_MASK,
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
        inv.demats = next.map((d, i) => ({ ...d, isPrimary: i === 0 }));
        if (!next.some((d) => d.id === inv.defaultDematId)) inv.defaultDematId = next[0]!.id;
      }
    }
    if (Array.isArray(inv.banks) && inv.banks.length > 1) {
      const kept = inv.banks.filter((b) => !isBlankSavedBank(b) || usedBanks.has(b.id));
      const next = kept.length > 0 ? kept : [inv.banks[0]!];
      if (next.length < inv.banks.length) {
        removed += inv.banks.length - next.length;
        inv.banks = next;
        if (!next.some((b) => b.id === inv.defaultBankId)) inv.defaultBankId = next[0]!.id;
      }
    }
    // Default points at a blank row while a real row exists: move default to the first real row.
    const defD = inv.demats.find((d) => d.id === inv.defaultDematId);
    if (defD && isBlankSavedDemat(defD) && !usedDemats.has(defD.id)) {
      const real = inv.demats.find((d) => !isBlankSavedDemat(d));
      if (real) inv.defaultDematId = real.id;
    }
    const defB = inv.banks.find((b) => b.id === inv.defaultBankId);
    if (defB && isBlankSavedBank(defB) && !usedBanks.has(defB.id)) {
      const real = inv.banks.find((b) => !isBlankSavedBank(b));
      if (real) inv.defaultBankId = real.id;
    }
  }
  return removed;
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
