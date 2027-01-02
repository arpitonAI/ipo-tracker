// Pass 2 item 16: PAN / Demat (BO ID) / bank account format checks at the moment of entry.
// Saved Demat and bank IDs keep only their last 4 characters, so these checks apply to freshly typed
// or pasted input only; already-saved masked values are never re-validated.

import { normalizePan, PAN_REGEX } from "./hash";
import type { InvestorEntityType } from "./types";

// ---------------------------------------------------------------------------
// PAN
// ---------------------------------------------------------------------------

/** PAN input: uppercase and drop all spaces (including pasted inner spaces). */
export function cleanPanInput(raw: string): string {
  return normalizePan(raw).replace(/\s+/g, "");
}

export const PAN_HOLDER_TYPES: Record<string, string> = {
  P: "individual",
  H: "HUF",
  F: "firm / partnership / LLP",
  T: "trust",
  C: "company",
  A: "association of persons (AOP)",
  B: "body of individuals (BOI)",
  L: "local authority",
  J: "artificial juridical person",
  G: "government",
};

/** Holder-type letters that are acceptable for each Entity type in the app. */
const ENTITY_PAN_LETTERS: Record<InvestorEntityType, string[]> = {
  individual: ["P"],
  huf: ["H"],
  partnership: ["F"],
  trust: ["T"],
  corporate: ["C"],
};

const ENTITY_LABELS: Record<InvestorEntityType, string> = {
  individual: "Individual",
  huf: "HUF",
  partnership: "Partnership",
  trust: "Trust",
  corporate: "Corporate",
};

export type PanCheck =
  | { kind: "empty" }
  | { kind: "invalid"; error: string }
  | { kind: "valid"; pan: string; holderType: string; mismatchWarning: string | null };

export function checkPan(raw: string, entityType?: InvestorEntityType): PanCheck {
  const pan = cleanPanInput(raw);
  if (!pan) return { kind: "empty" };
  if (!PAN_REGEX.test(pan)) {
    let why = "";
    if (pan.length !== 10) why = ` It has ${pan.length} character${pan.length === 1 ? "" : "s"}.`;
    return {
      kind: "invalid",
      error: `PAN must be exactly 10 characters: 5 letters, 4 digits, 1 letter (e.g. ABCPE1234F).${why}`,
    };
  }
  const letter = pan[3]!;
  // Pass 3 F: the 4th character must be one of the recognised PAN holder codes. An unrecognised
  // code is a hard format error, never a confirmable mismatch warning.
  if (!Object.prototype.hasOwnProperty.call(PAN_HOLDER_TYPES, letter)) {
    return {
      kind: "invalid",
      error: `PAN 4th character "${letter}" is not a recognised holder type (P, H, F, T, C, A, B, L, J or G). Check the PAN.`,
    };
  }
  // The 4-digit serial runs from 0001 to 9999; 0000 is never issued.
  if (pan.slice(5, 9) === "0000") {
    return { kind: "invalid", error: "PAN serial number cannot be 0000 (it runs from 0001 to 9999). Check the PAN." };
  }
  const holderType = PAN_HOLDER_TYPES[letter]!;
  let mismatchWarning: string | null = null;
  if (entityType && !(ENTITY_PAN_LETTERS[entityType] ?? []).includes(letter)) {
    mismatchWarning = `The 4th letter of this PAN is "${letter}" (${holderType}), but Entity type is ${ENTITY_LABELS[entityType]}. Check the PAN and Entity type, or confirm to save anyway.`;
  }
  return { kind: "valid", pan, holderType, mismatchWarning };
}

// ---------------------------------------------------------------------------
// Demat / BO ID
// ---------------------------------------------------------------------------

export type Depository = "NSDL" | "CDSL";

/** Removes spaces and dashes from a pasted Demat / BO ID and uppercases it. */
export function normaliseDematInput(raw: string): string {
  return String(raw ?? "").replace(/[\s\-\u2010-\u2015]/g, "").toUpperCase();
}

export const DEMAT_FORMAT_HINT = "NSDL: IN + 14 digits (e.g. IN30012312345678) · CDSL: 16 digits (e.g. 1201230012345678)";

export const ACCOUNT_NUMBER_REQUIRED = "Enter the account number";

/** A typed entry with no English letter or digit (e.g. "----", "@@@@"). Whitespace alone stays blank. */
export function isSymbolOnlyAccountInput(raw: string): boolean {
  const v = String(raw ?? "").trim();
  return v.length > 0 && !/[A-Za-z0-9]/.test(v);
}

export type DematCheck =
  | { kind: "empty" }
  | { kind: "invalid"; error: string }
  | { kind: "valid"; id: string; depository: Depository };

export function checkDematId(raw: string): DematCheck {
  if (isSymbolOnlyAccountInput(raw)) return { kind: "invalid", error: ACCOUNT_NUMBER_REQUIRED };
  const id = normaliseDematInput(raw);
  if (!id) return { kind: "empty" };
  if (/^IN[0-9]{14}$/.test(id)) return { kind: "valid", id, depository: "NSDL" };
  if (/^[0-9]{16}$/.test(id)) return { kind: "valid", id, depository: "CDSL" };
  let why = "";
  if (id.startsWith("IN")) why = ` An NSDL ID is "IN" followed by 14 digits (${id.length - 2} found after "IN").`;
  else if (/^[0-9]+$/.test(id)) why = ` A CDSL ID has exactly 16 digits (${id.length} entered).`;
  return { kind: "invalid", error: `Demat / BO ID format not recognised.${why} ${DEMAT_FORMAT_HINT}` };
}

// ---------------------------------------------------------------------------
// Bank account number
// ---------------------------------------------------------------------------

export function normaliseBankAccountInput(raw: string): string {
  return String(raw ?? "").replace(/[\s\-\u2010-\u2015]/g, "");
}

/**
 * Pass 3 G (decision recorded in the pass 3 audit):
 * - 9-18 digits: accepted silently.
 * - an entry containing no letters or digits (e.g. "----", "@@@@") is invalid and blocks saving.
 * - a newly typed UPI-style value (contains "@") is invalid and blocks saving.
 * - any other non-empty entry (alphanumeric, shorter, longer, UPI-style): NOT blocked. It returns a
 *   confirmable warning; the user confirms once ("Save anyway") with the same pattern as the PAN
 *   mismatch warning. No separate UPI field is added.
 * - Already-saved values are never re-checked: the input is blank unless a replacement is typed.
 */
export const UPI_NOT_SUPPORTED = "UPI IDs are not supported in this field. Enter a bank account number instead.";

export const BANK_FORMAT_WARNING =
  "This doesn't look like a typical Indian bank account number (9–18 digits). Save anyway?";

export type BankAccountCheck =
  | { kind: "empty" }
  | { kind: "invalid"; error: string }
  | { kind: "warning"; account: string; warning: string }
  | { kind: "valid"; account: string };

export function checkBankAccount(raw: string): BankAccountCheck {
  if (isSymbolOnlyAccountInput(raw)) return { kind: "invalid", error: ACCOUNT_NUMBER_REQUIRED };
  // Newly typed UPI IDs are not supported. Saved legacy UPI values are not re-checked while the input stays blank.
  if (String(raw ?? "").includes("@")) return { kind: "invalid", error: UPI_NOT_SUPPORTED };
  const account = normaliseBankAccountInput(raw);
  if (!account) return { kind: "empty" };
  if (/^[0-9]{9,18}$/.test(account)) return { kind: "valid", account };
  return { kind: "warning", account, warning: BANK_FORMAT_WARNING };
}

/** IFSC is validated only if the app has an IFSC field (it currently does not). */
export const IFSC_REGEX = /^[A-Z]{4}0[A-Z0-9]{6}$/;
