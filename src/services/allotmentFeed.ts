// Preserves full compatibility with:
// 1. Existing RSA-OAEP-2048 + AES-256-GCM encrypted data/results.enc.json (private key in IndexedDB "ipoTrackerKeys")
// 2. Existing stateless Cloudflare Worker (https://ipo-allotment-checker.arpitonai.workers.dev) authenticated with Firebase ID token.
// Enforces AbortController timeouts, PAN redaction in error logs, and strict runtime schema validation.
// Never logs or persists plaintext PANs.

export const ALLOTMENT_WORKER_URL = "https://ipo-allotment-checker.arpitonai.workers.dev";
export const DEFAULT_WORKER_TIMEOUT_MS = 25_000;
import type { IpoRecord, SupportedRegistrar } from "../engine/types";
export type { SupportedRegistrar };

export interface EncryptedAllotmentResultsFile {
  v: number;
  alg?: string;
  updated?: string;
  iv: string;
  wrappedKey: string;
  ciphertext: string;
}

export interface DecryptedAllotmentEntry {
  account: string;
  ipo: string;
  symbol?: string;
  status: "Allotted" | "Not allotted" | "Awaiting";
  shares?: number;
  checkedAt?: string;
}

export type WorkerRoute = "/api/ipos" | "/api/check";

/** Request body for POST /api/ipos (live Worker contract, identical to the v1 checker.js client). */
export interface WorkerIposRequest {
  registrar: SupportedRegistrar;
  ipoName: string;
  symbol?: string;
  refresh?: boolean;
}

/** One lookup item for POST /api/check. PAN is passed ephemerally in memory only; never logged or stored. */
export interface WorkerCheckRequestItem {
  acctId: string;
  appId?: string;
  pan: string;
  appliedShares: number;
}

/** Request body for POST /api/check (live Worker contract). */
export interface WorkerCheckRequest {
  registrar: SupportedRegistrar;
  companyId?: string;
  companyName?: string;
  ipoName?: string;
  symbol?: string;
  items: WorkerCheckRequestItem[];
}

export type WorkerResultStatus = "allotted" | "not_allotted" | "not_found" | "error" | "rate_limited";

export interface WorkerAllotmentRecord {
  appliedShares: number;
  allottedShares: number;
}

export interface WorkerCheckItem {
  acctId: string;
  appId?: string;
  status: WorkerResultStatus;
  /** Allotted shares as reported by the Worker (field name "shares" in the live contract). */
  allottedShares: number;
  appliedShares: number;
  /** Full per-application registrar records returned by the Worker (preserved for multi-bid matching). */
  records?: WorkerAllotmentRecord[];
  error?: string;
}

export interface WorkerCompany {
  id: string;
  name: string;
}

export interface WorkerIposResponse {
  registrar: string;
  matchedCompany: WorkerCompany | null;
  availableCompanies: WorkerCompany[];
}

export interface WorkerCheckResponse {
  registrar: string;
  matchedCompany: WorkerCompany | null;
  availableCompanies: WorkerCompany[];
  results: WorkerCheckItem[];
}

export interface WorkerCallOptions {
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}

export class WorkerHttpError extends Error {
  public readonly status: number;
  public readonly retryAfterMs?: number;
  public readonly permanent: boolean;
  constructor(message: string, status: number, retryAfterMs?: number) {
    super(message);
    this.name = "WorkerHttpError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.permanent = status === 400 || status === 401 || status === 403 || status === 404;
  }
}

const RSA_PARAMS = { name: "RSA-OAEP", hash: "SHA-256" } as const;
const ALLOWED_DECRYPTED_STATUSES = new Set(["Allotted", "Not allotted", "Awaiting"]);
const ALLOWED_WORKER_STATUSES = new Set(["allotted", "not_allotted", "not_found", "error", "rate_limited"]);
const PAN_PATTERN = /[A-Z]{5}[0-9]{4}[A-Z]/gi;

export function redactPanFromText(text: string): string {
  return String(text || "").replace(PAN_PATTERN, "[REDACTED-PAN]");
}

function fromBase64(b64: string, label: string): Uint8Array {
  if (typeof b64 !== "string" || b64.trim() === "") {
    throw new Error(`Invalid encrypted allotment results: ${label} must be a non-empty base64 string.`);
  }
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    throw new Error(`Invalid encrypted allotment results: ${label} is not valid base64.`);
  }
}

export function detectWorkerRegistrar(registrarName: string): SupportedRegistrar | "" {
  const s = String(registrarName || "");
  if (/mufg|link\s*intime/i.test(s)) return "mufg";
  if (/kfin|karvy/i.test(s)) return "kfintech";
  if (/bigshare/i.test(s)) return "bigshare";
  return "";
}

function openKeyDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("ipoTrackerKeys", 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains("k")) {
        req.result.createObjectStore("k");
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function loadDeviceResultsPrivateKey(): Promise<CryptoKey | null> {
  if (typeof indexedDB === "undefined") return null;
  try {
    const db = await openKeyDb();
    return await new Promise((resolve) => {
      const req = db.transaction("k").objectStore("k").get("priv");
      req.onsuccess = () => resolve((req.result as CryptoKey) ?? null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export function validateDecryptedAllotmentEntries(raw: unknown): DecryptedAllotmentEntry[] {
  let list: unknown;
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw && typeof raw === "object" && !Array.isArray(raw) && Array.isArray((raw as { results?: unknown }).results)) {
    list = (raw as { results: unknown[] }).results;
  } else {
    throw new Error("Decrypted allotment results must be an array or an object with a results array.");
  }

  const validated: DecryptedAllotmentEntry[] = [];
  const seenKeyStatus = new Map<string, { status: string; shares: number }>();

  for (let i = 0; i < (list as unknown[]).length; i++) {
    const item = (list as unknown[])[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`Decrypted allotment entry #${i} must be an object.`);
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.account !== "string" || obj.account.trim() === "") {
      throw new Error(`Decrypted allotment entry #${i} has missing or invalid account identifier.`);
    }
    if (typeof obj.ipo !== "string" || obj.ipo.trim() === "") {
      throw new Error(`Decrypted allotment entry #${i} has missing or invalid IPO identifier.`);
    }
    if (typeof obj.status !== "string" || !ALLOWED_DECRYPTED_STATUSES.has(obj.status)) {
      throw new Error(`Decrypted allotment entry #${i} has invalid status "${String(obj.status)}".`);
    }
    let shares: number | undefined;
    if (obj.shares !== undefined && obj.shares !== null) {
      if (typeof obj.shares !== "number" || !Number.isSafeInteger(obj.shares) || obj.shares < 0) {
        throw new Error(`Decrypted allotment entry #${i} has invalid shares count.`);
      }
      shares = obj.shares;
    }
    if (obj.status === "Not allotted" && shares !== undefined && shares > 0) {
      throw new Error(`Decrypted allotment entry #${i} has status "Not allotted" with positive shares (${shares}).`);
    }

    const dedupKey = `${obj.account.trim()}::${obj.ipo.trim()}`;
    const prev = seenKeyStatus.get(dedupKey);
    const normShares = shares ?? 0;
    if (prev) {
      if (prev.status !== obj.status || prev.shares !== normShares) {
        throw new Error(
          `Decrypted allotment results contain contradictory duplicate entries for account "${obj.account.trim()}" and IPO "${obj.ipo.trim()}".`
        );
      }
      // Exact duplicate: skip cleanly
      continue;
    }
    seenKeyStatus.set(dedupKey, { status: obj.status, shares: normShares });

    validated.push({
      account: obj.account.trim(),
      ipo: obj.ipo.trim(),
      symbol: typeof obj.symbol === "string" ? obj.symbol.trim() : undefined,
      status: obj.status as DecryptedAllotmentEntry["status"],
      shares,
      checkedAt: typeof obj.checkedAt === "string" ? obj.checkedAt : undefined,
    });
  }

  return validated;
}

export async function decryptPublishedResults(
  enc: EncryptedAllotmentResultsFile,
  privateKey: CryptoKey
): Promise<{ updated?: string; results: DecryptedAllotmentEntry[] }> {
  if (!enc || typeof enc !== "object" || Array.isArray(enc)) {
    throw new Error("Encrypted allotment results envelope must be an object.");
  }
  if (typeof enc.v !== "number" || !Number.isSafeInteger(enc.v) || enc.v < 1) {
    throw new Error(`Invalid encrypted allotment results version: ${String(enc.v)}.`);
  }

  const wrappedBytes = fromBase64(enc.wrappedKey, "wrappedKey");
  const ivBytes = fromBase64(enc.iv, "iv");
  const ctBytes = fromBase64(enc.ciphertext, "ciphertext");

  if (ivBytes.length !== 12) {
    throw new Error(`Invalid AES-GCM IV length: expected 12 bytes, got ${ivBytes.length}.`);
  }
  if (wrappedBytes.length === 0) {
    throw new Error("Invalid encrypted allotment results: wrappedKey is empty.");
  }
  if (ctBytes.length < 16) {
    throw new Error("Invalid encrypted allotment results: ciphertext is shorter than AES-GCM tag.");
  }

  const rawAesKey = await crypto.subtle.decrypt(
    RSA_PARAMS,
    privateKey,
    wrappedBytes.buffer.slice(wrappedBytes.byteOffset, wrappedBytes.byteOffset + wrappedBytes.byteLength) as ArrayBuffer
  );
  const aesKey = await crypto.subtle.importKey("raw", rawAesKey, "AES-GCM", false, ["decrypt"]);
  const plaintext = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: ivBytes.buffer.slice(ivBytes.byteOffset, ivBytes.byteOffset + ivBytes.byteLength) as ArrayBuffer,
    },
    aesKey,
    ctBytes.buffer.slice(ctBytes.byteOffset, ctBytes.byteOffset + ctBytes.byteLength) as ArrayBuffer
  );
  const parsed: unknown = JSON.parse(new TextDecoder().decode(plaintext));
  const results = validateDecryptedAllotmentEntries(parsed);
  return { updated: enc.updated, results };
}

export async function fetchEncryptedResultsFile(
  baseUrl = "/ipo-tracker/"
): Promise<EncryptedAllotmentResultsFile> {
  const cleanBase = baseUrl.endsWith("/") ? baseUrl : baseUrl + "/";
  const resp = await fetch(`${cleanBase}data/results.enc.json?t=${Date.now()}`, { cache: "no-store" });
  if (!resp.ok) {
    throw new Error(`Encrypted results fetch failed (HTTP ${resp.status})`);
  }
  return (await resp.json()) as EncryptedAllotmentResultsFile;
}

function parseCompany(raw: unknown): WorkerCompany | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.id === undefined || obj.id === null || typeof obj.name !== "string") return null;
  return { id: String(obj.id), name: obj.name.trim() };
}

function parseCompanyList(raw: unknown): WorkerCompany[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(parseCompany).filter((c): c is WorkerCompany => c !== null);
}

function nonNegInt(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return 0;
  const n = typeof v === "number" ? v : Number(String(v).replace(/,/g, ""));
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

/**
 * Validates the live Worker responses:
 * - /api/ipos  -> { registrar, matchedCompany, availableCompanies: [{ id, name }] }
 * - /api/check -> { registrar, matchedCompany, availableCompanies, results: [{ acctId, appId?, status, shares, appliedShares, error? }] }
 */
export function validateWorkerResponse(path: WorkerRoute | "/ipos" | "/check", data: unknown): WorkerIposResponse | WorkerCheckResponse {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`Worker ${path} returned invalid non-object payload.`);
  }
  const route: WorkerRoute = path === "/ipos" || path === "/api/ipos" ? "/api/ipos" : "/api/check";
  const obj = data as Record<string, unknown>;
  const base = {
    registrar: typeof obj.registrar === "string" ? obj.registrar : "",
    matchedCompany: parseCompany(obj.matchedCompany),
    availableCompanies: parseCompanyList(obj.availableCompanies),
  };
  if (route === "/api/ipos") {
    if (!Array.isArray(obj.availableCompanies)) {
      throw new Error("Worker /api/ipos response must contain an availableCompanies array.");
    }
    return base;
  }
  if (!Array.isArray(obj.results)) {
    throw new Error("Worker /api/check response must contain a results array.");
  }
  const results: WorkerCheckItem[] = obj.results.map((entry, idx) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`Worker /api/check result #${idx} must be an object.`);
    }
    const r = entry as Record<string, unknown>;
    if (typeof r.status !== "string" || !ALLOWED_WORKER_STATUSES.has(r.status)) {
      throw new Error(`Worker /api/check result #${idx} has invalid status "${String(r.status)}".`);
    }
    const shares = nonNegInt(r.shares);
    const applied = nonNegInt(r.appliedShares);
    if (shares === null || applied === null) {
      throw new Error(`Worker /api/check result #${idx} has an invalid share count.`);
    }
    let records: WorkerAllotmentRecord[] | undefined;
    if (Array.isArray(r.records)) {
      records = [];
      for (let j = 0; j < r.records.length; j++) {
        const rec = r.records[j];
        if (!rec || typeof rec !== "object" || Array.isArray(rec)) {
          throw new Error(`Worker /api/check result #${idx} record #${j} must be an object.`);
        }
        const recObj = rec as Record<string, unknown>;
        const recApplied = nonNegInt(recObj.appliedShares);
        const recAllotted = nonNegInt(recObj.allottedShares);
        if (recApplied === null || recAllotted === null) {
          throw new Error(`Worker /api/check result #${idx} record #${j} has an invalid share count.`);
        }
        records.push({ appliedShares: recApplied, allottedShares: recAllotted });
      }
    }
    return {
      acctId: r.acctId === undefined || r.acctId === null ? "" : String(r.acctId),
      appId: r.appId === undefined || r.appId === null ? undefined : String(r.appId),
      status: r.status as WorkerResultStatus,
      allottedShares: shares,
      appliedShares: applied,
      ...(records ? { records } : {}),
      error: typeof r.error === "string" ? redactPanFromText(r.error) : undefined,
    };
  });
  return { ...base, results };
}

export async function callAllotmentWorker(
  path: WorkerRoute | "/ipos" | "/check",
  payload: WorkerIposRequest | WorkerCheckRequest | Record<string, unknown>,
  firebaseIdToken: string,
  options?: WorkerCallOptions
): Promise<WorkerIposResponse | WorkerCheckResponse> {
  if (!firebaseIdToken) {
    throw new Error("Sign in with Google before calling the private allotment checker Worker.");
  }
  // Always use the live Worker routes (/api/ipos, /api/check); legacy short paths are normalized.
  const route: WorkerRoute = path === "/ipos" || path === "/api/ipos" ? "/api/ipos" : "/api/check";
  const timeoutMs = options?.timeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
  const fetchFn = options?.fetchFn ?? fetch;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const extSignal = options?.signal;
  const onExtAbort = () => controller.abort();
  if (extSignal) {
    if (extSignal.aborted) {
      clearTimeout(timer);
      const e = new Error("Allotment check cancelled.");
      e.name = "AbortError";
      throw e;
    }
    extSignal.addEventListener("abort", onExtAbort, { once: true });
  }

  try {
    const resp = await fetchFn(ALLOTMENT_WORKER_URL + route, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${firebaseIdToken}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const rawMsg = (data as { error?: string })?.error || `Worker HTTP ${resp.status}`;
      let retryAfterMs: number | undefined;
      const raHeader = resp.headers?.get?.("Retry-After") ?? (data as { retryAfter?: unknown })?.retryAfter;
      if (raHeader !== undefined && raHeader !== null && String(raHeader).trim() !== "") {
        const secs = Number(raHeader);
        if (Number.isFinite(secs) && secs >= 0) {
          retryAfterMs = Math.round(secs * 1000);
        } else {
          const dt = Date.parse(String(raHeader));
          if (Number.isFinite(dt)) retryAfterMs = Math.max(0, dt - Date.now());
        }
      }
      throw new WorkerHttpError(redactPanFromText(rawMsg), resp.status, retryAfterMs);
    }
    return validateWorkerResponse(route, data);
  } catch (err: unknown) {
    if (err instanceof WorkerHttpError) throw err;
    if (err instanceof Error && err.name === "AbortError") {
      if (extSignal?.aborted && !timedOut) {
        const e = new Error("Allotment check cancelled.");
        e.name = "AbortError";
        throw e;
      }
      throw new Error(`Allotment Worker request timed out after ${timeoutMs}ms.`);
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(redactPanFromText(msg));
  } finally {
    clearTimeout(timer);
    if (extSignal) extSignal.removeEventListener("abort", onExtAbort);
  }
}

// ---- Phase 5 Pass 4: safe mapping of Worker results and published-results IPO matching ----

export interface MappedWorkerAllotment {
  status: "allotted" | "partial" | "not_allotted" | "verification_required" | "error_unavailable";
  allottedShares: number;
  provenance: "registrar_verified" | "worker_error";
  note: string;
}

/**
 * Maps a Worker result to a ledger allotment status.
 * - allotted -> allotted / partial (registrar_verified)
 * - not_allotted -> not_allotted (registrar_verified; the registrar explicitly reported zero shares)
 * - not_found -> verification_required (worker_error). NEVER not_allotted: a missing record is not
 *   proof of non-allotment and must not release blocked capital.
 * - rate_limited / error / anything unknown -> error_unavailable (worker_error).
 */
export function mapWorkerAllotmentResult(
  workerStatus: string,
  allottedShares: number,
  sharesApplied: number
): MappedWorkerAllotment {
  const shares = Number.isSafeInteger(allottedShares) && allottedShares > 0 ? allottedShares : 0;
  if (workerStatus === "allotted" && shares > 0) {
    if (shares > sharesApplied) {
      return {
        status: "verification_required",
        allottedShares: 0,
        provenance: "worker_error",
        note: "Live registrar check: allotted shares exceed applied shares; manual verification required",
      };
    }
    const partial = shares < sharesApplied;
    return {
      status: partial ? "partial" : "allotted",
      allottedShares: partial ? shares : sharesApplied,
      provenance: "registrar_verified",
      note: "Live registrar check",
    };
  }
  if (workerStatus === "not_allotted") {
    return { status: "not_allotted", allottedShares: 0, provenance: "registrar_verified", note: "Live registrar check" };
  }
  if (workerStatus === "not_found" || workerStatus === "allotted") {
    return {
      status: "verification_required",
      allottedShares: 0,
      provenance: "worker_error",
      note: "Live registrar check: no registrar record found; manual verification required",
    };
  }
  return {
    status: "error_unavailable",
    allottedShares: 0,
    provenance: "worker_error",
    note: `Live registrar check unavailable (${workerStatus === "rate_limited" ? "rate limited" : "registrar error"})`,
  };
}

function normalizeIpoToken(value: string | undefined | null): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/\b(limited|ltd|ipo|the)\b/g, " ")
    .replace(/[^a-z0-9]+/g, "");
}

/**
 * True only when a published results entry belongs to the selected IPO.
 * Compares entry.ipo / entry.symbol against the IPO id, liveId, symbol and name (normalized).
 * Entries without any IPO identifier never match.
 */
export function publishedEntryMatchesIpo(
  entry: { ipo?: string; symbol?: string },
  ipo: { id: string; name: string; liveId?: string; symbol?: string }
): boolean {
  const targets = new Set(
    [ipo.id, ipo.name, ipo.liveId, ipo.symbol].map((v) => normalizeIpoToken(v)).filter((v) => v.length > 0)
  );
  const candidates = [entry.ipo, entry.symbol].map((v) => normalizeIpoToken(v)).filter((v) => v.length > 0);
  if (candidates.length === 0) return false;
  return candidates.some((c) => targets.has(c));
}

/**
 * Stable identity fingerprint for an IPO record used to validate remembered registrar overrides.
 * Changes to liveId, name, openDate, or registrar automatically invalidate a stale override (ChatGPT Q3).
 */
export function computeIpoIdentity(
  ipo: Pick<IpoRecord, "id" | "liveId" | "name" | "openDate" | "registrar">
): string {
  const key = ipo.liveId ? `live:${ipo.liveId.trim()}` : `name:${normalizeIpoToken(ipo.name)}|open:${ipo.openDate}`;
  const reg = detectWorkerRegistrar(ipo.registrar) || ipo.registrar.trim().toLowerCase();
  return `${key}|reg:${reg}`;
}

/**
 * Returns true only if the remembered registrarOverride still matches the IPO's current identity
 * and registrar (ChatGPT Q3 + Gemini Q3).
 */
export function isRegistrarOverrideValid(ipo: IpoRecord): boolean {
  const ov = ipo.registrarOverride;
  if (!ov || !ov.companyId || !ov.registrar || !ov.ipoIdentity) return false;
  if (ov.ipoIdentity !== computeIpoIdentity(ipo)) return false;
  const detected = detectWorkerRegistrar(ipo.registrar);
  if (detected && detected !== ov.registrar) return false;
  return true;
}
