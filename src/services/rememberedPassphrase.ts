// One-time remembered vault passphrase on a trusted device.
// Encrypts the vault passphrase using a WebCrypto non-extractable AES-GCM-256 wrapping key
// stored in IndexedDB under a unique versioned keyId, and saves ONLY the ciphertext + random IV +
// keyId in localStorage (never plaintext).
// AES-GCM additionalData (AAD) binds envelope version, purpose, and keyId.
// Key replacement is strictly staged/atomic:
//   1. If an existing envelope is present, read its key first; if IDB read fails, ABORT replacement.
//   2. Generate & store a new key under a brand-new keyId (never overwriting the old key in place).
//   3. Commit the new localStorage envelope pointing to the new keyId.
//   4. Only AFTER localStorage commit succeeds, delete the previous keyId.
//   5. If localStorage throws (e.g. QuotaExceededError), delete ONLY the newly staged orphan keyId,
//      leaving the prior working (envelope, keyId) pair 100% intact.
// Manual Lock, Forget on this device, and Google Sign-Out delete both the ciphertext and all
// IndexedDB wrapping keys.

export const REMEMBERED_PASSPHRASE_STORAGE = "ipoTracker.v2.rememberedPassphrase";
export const REMEMBER_PREF_STORAGE = "ipoTracker.v2.rememberPassphrasePref";
export const AUTO_LOCK_PREF_STORAGE = "ipoTracker.v2.idleAutoLockPref";
export const REMEMBERED_PASSPHRASE_AAD = "ipo-tracker:remembered-passphrase:v2";

const IDB_NAME = "ipoTrackerVaultKeyStore";
const IDB_STORE = "keys";
const LEGACY_IDB_KEY_ID = "device-wrap-key";

const AES_GCM_IV_BYTES = 12;
const AES_GCM_MIN_CT_BYTES = 16; // 128-bit authentication tag
const AES_GCM_MAX_CT_BYTES = 4096;
const MAX_ENVELOPE_CHARS = 8192;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const KEY_ID_RE = /^k_[A-Za-z0-9_-]{8,64}$/;

export interface KeyStoreAdapter {
  getKey: (keyId: string) => Promise<CryptoKey | null>;
  setKey: (keyId: string, key: CryptoKey) => Promise<void>;
  deleteKey: (keyId: string) => Promise<void>;
  clearAllKeys?: () => Promise<void>;
  listKeyIds?: () => Promise<string[]>;
}

export interface RememberedStoreOptions {
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  keyStore?: KeyStoreAdapter;
  generateKeyId?: () => string;
}

export interface WrappedPassphraseEnvelope {
  v: 2;
  keyId: string;
  iv: string;
  ct: string;
}

function buildAadBytes(keyId: string): Uint8Array<ArrayBuffer> {
  const encoded = new TextEncoder().encode(`${REMEMBERED_PASSPHRASE_AAD}:${keyId}`);
  const buf = new ArrayBuffer(encoded.byteLength);
  const out = new Uint8Array(buf);
  out.set(encoded);
  return out;
}

function defaultGenerateKeyId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `k_${crypto.randomUUID().replace(/-/g, "")}`;
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return `k_${hex}`;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin);
}

function strictBase64ToBytes(b64: string): Uint8Array<ArrayBuffer> | null {
  if (!b64 || b64.length % 4 !== 0 || !STRICT_BASE64_RE.test(b64)) {
    return null;
  }
  try {
    const bin = atob(b64);
    const buf = new ArrayBuffer(bin.length);
    const out = new Uint8Array(buf);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function parseEnvelope(raw: string | null): WrappedPassphraseEnvelope | null {
  if (!raw || raw.length > MAX_ENVELOPE_CHARS) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<WrappedPassphraseEnvelope>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.v !== 2 ||
      typeof parsed.keyId !== "string" ||
      !KEY_ID_RE.test(parsed.keyId) ||
      typeof parsed.iv !== "string" ||
      typeof parsed.ct !== "string"
    ) {
      return null;
    }
    return parsed as WrappedPassphraseEnvelope;
  } catch {
    return null;
  }
}

function getStorage(
  override?: Pick<Storage, "getItem" | "setItem" | "removeItem">
): Pick<Storage, "getItem" | "setItem" | "removeItem"> | null {
  if (override) return override;
  if (typeof localStorage !== "undefined") return localStorage;
  return null;
}

function openKeyDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
  });
}

export function createIndexedDbKeyStore(): KeyStoreAdapter {
  return {
    async getKey(keyId: string): Promise<CryptoKey | null> {
      const db = await openKeyDb();
      try {
        return await new Promise<CryptoKey | null>((resolve, reject) => {
          const tx = db.transaction(IDB_STORE, "readonly");
          const req = tx.objectStore(IDB_STORE).get(keyId);
          req.onsuccess = () => resolve((req.result as CryptoKey | undefined) ?? null);
          req.onerror = () => reject(req.error ?? new Error("IndexedDB get failed"));
        });
      } finally {
        db.close();
      }
    },
    async setKey(keyId: string, key: CryptoKey): Promise<void> {
      const db = await openKeyDb();
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(IDB_STORE, "readwrite");
          tx.objectStore(IDB_STORE).put(key, keyId);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error("IndexedDB put failed"));
        });
      } finally {
        db.close();
      }
    },
    async deleteKey(keyId: string): Promise<void> {
      const db = await openKeyDb();
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(IDB_STORE, "readwrite");
          tx.objectStore(IDB_STORE).delete(keyId);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error("IndexedDB delete failed"));
        });
      } finally {
        db.close();
      }
    },
    async clearAllKeys(): Promise<void> {
      const db = await openKeyDb();
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(IDB_STORE, "readwrite");
          tx.objectStore(IDB_STORE).clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error("IndexedDB clear failed"));
        });
      } finally {
        db.close();
      }
    },
    async listKeyIds(): Promise<string[]> {
      const db = await openKeyDb();
      try {
        return await new Promise<string[]>((resolve, reject) => {
          const tx = db.transaction(IDB_STORE, "readonly");
          const req = tx.objectStore(IDB_STORE).getAllKeys();
          req.onsuccess = () => resolve((req.result as IDBValidKey[]).map(String));
          req.onerror = () => reject(req.error ?? new Error("IndexedDB getAllKeys failed"));
        });
      } finally {
        db.close();
      }
    },
  };
}

/** Deterministic in-memory key store adapter for unit tests (uses real WebCrypto non-extractable keys). */
export function createInMemoryKeyStore(): KeyStoreAdapter {
  const map = new Map<string, CryptoKey>();
  return {
    async getKey(keyId: string) {
      return map.get(keyId) ?? null;
    },
    async setKey(keyId: string, key: CryptoKey) {
      map.set(keyId, key);
    },
    async deleteKey(keyId: string) {
      map.delete(keyId);
    },
    async clearAllKeys() {
      map.clear();
    },
    async listKeyIds() {
      return [...map.keys()];
    },
  };
}

function getKeyStore(override?: KeyStoreAdapter): KeyStoreAdapter | null {
  if (override) return override;
  if (typeof indexedDB !== "undefined") return createIndexedDbKeyStore();
  return null;
}

export function isRememberOnDeviceEnabled(storage?: Pick<Storage, "getItem">): boolean {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!store) return true;
  try {
    const raw = store.getItem(REMEMBER_PREF_STORAGE);
    return raw !== "0";
  } catch {
    return true;
  }
}

export function setRememberOnDeviceEnabled(
  enabled: boolean,
  storage?: Pick<Storage, "setItem">
): void {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!store) return;
  try {
    store.setItem(REMEMBER_PREF_STORAGE, enabled ? "1" : "0");
  } catch {
    /* ignore storage write errors */
  }
}

/**
 * Explicit user preference for 5-minute idle auto-lock.
 * Defaults to OFF when "Remember on this device" is ON (so the phone doesn't nag),
 * and ON when "Remember on this device" is OFF. Once the user explicitly toggles it,
 * their choice is always honored directly.
 */
export function isIdleAutoLockEnabled(storage?: Pick<Storage, "getItem">): boolean {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!store) return false;
  try {
    const raw = store.getItem(AUTO_LOCK_PREF_STORAGE);
    if (raw === "1") return true;
    if (raw === "0") return false;
    return !isRememberOnDeviceEnabled(store);
  } catch {
    return false;
  }
}

export function setIdleAutoLockEnabled(
  enabled: boolean,
  storage?: Pick<Storage, "setItem">
): void {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!store) return;
  try {
    store.setItem(AUTO_LOCK_PREF_STORAGE, enabled ? "1" : "0");
  } catch {
    /* ignore storage write errors */
  }
}

export function hasRememberedPassphraseRecord(storage?: Pick<Storage, "getItem">): boolean {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!store) return false;
  try {
    return parseEnvelope(store.getItem(REMEMBERED_PASSPHRASE_STORAGE)) !== null;
  } catch {
    return false;
  }
}

/**
 * Atomically wraps and persists the vault passphrase using a brand-new versioned keyId
 * and a non-extractable AES-GCM-256 CryptoKey bound with explicit keyId-scoped AAD.
 *
 * Failure-safety guarantees:
 * - If an existing envelope references a previousKeyId and reading that key from IndexedDB
 *   throws, replacement is ABORTED immediately (never assumes no old key exists).
 * - The new key is staged under a distinct keyId BEFORE writing localStorage; the old key
 *   is never overwritten in place.
 * - If localStorage.setItem throws (e.g. QuotaExceededError), ONLY the newly staged orphan
 *   keyId is deleted; the previous working envelope + previousKeyId remain 100% intact.
 * - Only AFTER localStorage.setItem succeeds is previousKeyId retired.
 * - Never falls back to plaintext storage.
 */
export async function saveRememberedPassphrase(
  passphrase: string,
  opts?: RememberedStoreOptions
): Promise<boolean> {
  if (!passphrase) return false;
  const store = getStorage(opts?.storage);
  const keyStore = getKeyStore(opts?.keyStore);
  if (!store || !keyStore || typeof crypto === "undefined" || !crypto.subtle) {
    return false;
  }

  // Step 1: Inspect existing envelope & verify IDB read health before touching anything
  let previousKeyId: string | null = null;
  try {
    const existingRaw = store.getItem(REMEMBERED_PASSPHRASE_STORAGE);
    const existingEnv = parseEnvelope(existingRaw);
    if (existingEnv) {
      previousKeyId = existingEnv.keyId;
      // Verify we can cleanly read the existing key; if IDB throws, ABORT replacement!
      await keyStore.getKey(previousKeyId);
    }
  } catch {
    return false;
  }

  const genId = opts?.generateKeyId ?? defaultGenerateKeyId;
  let newKeyId = genId();
  if (!KEY_ID_RE.test(newKeyId) || newKeyId === previousKeyId) {
    newKeyId = defaultGenerateKeyId();
  }

  let staged = false;
  let committed = false;
  try {
    const wrapKey = await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
    const iv = crypto.getRandomValues(new Uint8Array(AES_GCM_IV_BYTES));
    const encoded = new TextEncoder().encode(passphrase);
    const ctBuf = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: buildAadBytes(newKeyId) },
      wrapKey,
      encoded
    );
    const envelope: WrappedPassphraseEnvelope = {
      v: 2,
      keyId: newKeyId,
      iv: bytesToBase64(iv),
      ct: bytesToBase64(new Uint8Array(ctBuf)),
    };
    const serialized = JSON.stringify(envelope);

    // Step 2: Stage new key under its distinct keyId (old key untouched)
    await keyStore.setKey(newKeyId, wrapKey);
    staged = true;

    // Step 3: Commit new envelope to localStorage
    store.setItem(REMEMBERED_PASSPHRASE_STORAGE, serialized);
    committed = true;
  } catch {
    // Rollback: remove ONLY the newly staged orphan key; previous working pair is untouched
    if (staged && !committed) {
      try {
        await keyStore.deleteKey(newKeyId);
      } catch {
        /* even if orphan cleanup fails, previous envelope + previousKeyId remain intact */
      }
    }
    return false;
  }

  // Step 4: Retire previous key only AFTER localStorage commit succeeded
  if (previousKeyId && previousKeyId !== newKeyId) {
    try {
      await keyStore.deleteKey(previousKeyId);
    } catch {
      /* new pair is already committed and decryptable; failed retirement is non-fatal */
    }
  }
  // Also opportunistically clean up any legacy Pass 1/2 static key if present
  try {
    await keyStore.deleteKey(LEGACY_IDB_KEY_ID);
  } catch {
    /* ignore */
  }
  return true;
}

/**
 * Loads and decrypts the remembered vault passphrase on this device, or returns null if
 * none/invalid. Strictly validates envelope version, keyId format, base64 encoding,
 * IV === 12 bytes, ciphertext in [16, 4096] bytes, and keyId-bound AES-GCM AAD.
 */
export async function loadRememberedPassphrase(
  opts?: RememberedStoreOptions
): Promise<string | null> {
  const store = getStorage(opts?.storage);
  const keyStore = getKeyStore(opts?.keyStore);
  if (!store || !keyStore || typeof crypto === "undefined" || !crypto.subtle) {
    return null;
  }
  try {
    const envelope = parseEnvelope(store.getItem(REMEMBERED_PASSPHRASE_STORAGE));
    if (!envelope) return null;

    const iv = strictBase64ToBytes(envelope.iv);
    const ct = strictBase64ToBytes(envelope.ct);
    if (!iv || iv.length !== AES_GCM_IV_BYTES) return null;
    if (!ct || ct.length < AES_GCM_MIN_CT_BYTES || ct.length > AES_GCM_MAX_CT_BYTES) return null;

    const wrapKey = await keyStore.getKey(envelope.keyId);
    if (!wrapKey) return null;

    const plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: buildAadBytes(envelope.keyId) },
      wrapKey,
      ct
    );
    const passphrase = new TextDecoder().decode(plainBuf);
    return passphrase || null;
  } catch {
    return null;
  }
}

/** Permanently wipes the remembered passphrase ciphertext AND all IndexedDB wrapping keys on this device. */
export async function clearRememberedPassphrase(opts?: RememberedStoreOptions): Promise<void> {
  const store = getStorage(opts?.storage);
  const keyStore = getKeyStore(opts?.keyStore);
  let activeKeyId: string | null = null;
  try {
    activeKeyId = parseEnvelope(store?.getItem(REMEMBERED_PASSPHRASE_STORAGE) ?? null)?.keyId ?? null;
  } catch {
    activeKeyId = null;
  }
  try {
    store?.removeItem(REMEMBERED_PASSPHRASE_STORAGE);
  } catch {
    /* ignore */
  }
  try {
    if (keyStore?.clearAllKeys) {
      await keyStore.clearAllKeys();
    } else if (keyStore) {
      if (activeKeyId) await keyStore.deleteKey(activeKeyId);
      await keyStore.deleteKey(LEGACY_IDB_KEY_ID);
    }
  } catch {
    /* ignore */
  }
}

/**
 * Explicit idle auto-lock guard: honors the user's explicit autoLockEnabled preference directly
 * without hidden side-effect overrides. Manual Lock, Forget, and Sign-Out always lock immediately.
 */
export function shouldRunIdleAutoLock(params: {
  autoLockEnabled: boolean;
  locked: boolean;
  rememberedActive?: boolean;
}): boolean {
  return params.autoLockEnabled && !params.locked;
}

export interface RememberedPassphraseControllerOptions extends RememberedStoreOptions {
  minPassphraseLength: number;
  initialEnabled?: boolean;
  onPreferenceChange?: (enabled: boolean) => void;
  onHasRecordChange?: (hasRecord: boolean) => void;
}

export interface RememberedPassphraseController {
  isEnabled: () => boolean;
  setPreference: (enabled: boolean, currentPassphrase: string) => Promise<boolean>;
  persistIfEnabled: (passphrase: string) => Promise<boolean>;
  forget: () => Promise<void>;
  flush: () => Promise<void>;
}

/**
 * Serializes all Remember ON/OFF toggles, passphrase persistence writes, and forget/wipe calls
 * behind a single FIFO async queue with a monotonic generation counter so rapid preference
 * toggles can never let a stale clear overwrite a newer save or vice-versa.
 */
export function createRememberedPassphraseController(
  opts: RememberedPassphraseControllerOptions
): RememberedPassphraseController {
  let enabled =
    opts.initialEnabled !== undefined ? opts.initialEnabled : isRememberOnDeviceEnabled(opts.storage);
  let generation = 0;
  let queue: Promise<void> = Promise.resolve();

  const enqueue = <T,>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  return {
    isEnabled: () => enabled,

    setPreference(next: boolean, currentPassphrase: string): Promise<boolean> {
      enabled = next;
      const myGen = ++generation;
      setRememberOnDeviceEnabled(next, opts.storage);
      opts.onPreferenceChange?.(next);
      if (!next) {
        opts.onHasRecordChange?.(false);
      }
      return enqueue(async () => {
        if (myGen !== generation) {
          return false;
        }
        if (!next) {
          await clearRememberedPassphrase(opts);
          if (myGen === generation) {
            opts.onHasRecordChange?.(false);
          }
          return false;
        }
        if (currentPassphrase.length < opts.minPassphraseLength) {
          return false;
        }
        const saved = await saveRememberedPassphrase(currentPassphrase, opts);
        if (myGen !== generation || !enabled) {
          if (!enabled) {
            await clearRememberedPassphrase(opts);
            opts.onHasRecordChange?.(false);
          }
          return false;
        }
        opts.onHasRecordChange?.(saved);
        return saved;
      });
    },

    persistIfEnabled(passphrase: string): Promise<boolean> {
      const myGen = generation;
      return enqueue(async () => {
        if (!enabled || myGen !== generation) {
          if (!enabled) {
            await clearRememberedPassphrase(opts);
            opts.onHasRecordChange?.(false);
          }
          return false;
        }
        if (passphrase.length < opts.minPassphraseLength) {
          return false;
        }
        const saved = await saveRememberedPassphrase(passphrase, opts);
        if (!enabled || myGen !== generation) {
          if (!enabled) {
            await clearRememberedPassphrase(opts);
            opts.onHasRecordChange?.(false);
          }
          return false;
        }
        opts.onHasRecordChange?.(saved);
        return saved;
      });
    },

    forget(): Promise<void> {
      const myGen = ++generation;
      opts.onHasRecordChange?.(false);
      return enqueue(async () => {
        await clearRememberedPassphrase(opts);
        if (myGen === generation) {
          opts.onHasRecordChange?.(false);
        }
      });
    },

    flush(): Promise<void> {
      return queue;
    },
  };
}
