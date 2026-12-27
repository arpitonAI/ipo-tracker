// Preserves full compatibility with:
// 1. Existing RSA-OAEP-2048 + AES-256-GCM encrypted data/results.enc.json (private key in IndexedDB "ipoTrackerKeys")
// 2. Existing stateless Cloudflare Worker (https://ipo-allotment-checker.arpitonai.workers.dev) authenticated with Firebase ID token.
// Never logs or persists plaintext PANs.

export const ALLOTMENT_WORKER_URL = "https://ipo-allotment-checker.arpitonai.workers.dev";
export type SupportedRegistrar = "mufg" | "kfintech" | "bigshare";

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

export interface WorkerCheckRequest {
  registrar: SupportedRegistrar;
  ipoName: string;
  ipoCode?: string;
  pans: string[]; // Passed ephemerally in-memory only when user triggers live check; never logged or stored
}

export interface WorkerCheckItem {
  panMasked?: string;
  status: "allotted" | "not_allotted" | "not_found" | "error";
  allottedShares: number;
  message?: string;
}

const RSA_PARAMS = { name: "RSA-OAEP", hash: "SHA-256" } as const;

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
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

export async function decryptPublishedResults(
  enc: EncryptedAllotmentResultsFile,
  privateKey: CryptoKey
): Promise<{ updated?: string; results: DecryptedAllotmentEntry[] }> {
  const wrappedBytes = fromBase64(enc.wrappedKey);
  const ivBytes = fromBase64(enc.iv);
  const ctBytes = fromBase64(enc.ciphertext);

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
  const parsed = JSON.parse(new TextDecoder().decode(plaintext)) as
    | DecryptedAllotmentEntry[]
    | { results?: DecryptedAllotmentEntry[] };
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.results) ? parsed.results : [];
  return { updated: enc.updated, results: list };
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

export async function callAllotmentWorker(
  path: "/ipos" | "/check",
  payload: Record<string, unknown>,
  firebaseIdToken: string
): Promise<unknown> {
  if (!firebaseIdToken) {
    throw new Error("Sign in with Google before calling the private allotment checker Worker.");
  }
  const resp = await fetch(ALLOTMENT_WORKER_URL + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${firebaseIdToken}`,
    },
    body: JSON.stringify(payload),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const msg = (data as { error?: string })?.error || `Worker HTTP ${resp.status}`;
    throw new Error(msg);
  }
  return data;
}
