// One-time remembered vault passphrase on a trusted device.
// Encrypts the vault passphrase using a WebCrypto non-extractable AES-GCM-256 wrapping key
// stored in IndexedDB, and saves ONLY the ciphertext + random IV in localStorage (never plaintext).
// AES-GCM additionalData (AAD) binds envelope version and purpose.
// Manual Lock, Forget on this device, and Google Sign-Out delete both the ciphertext and the
// IndexedDB wrapping key.

export const REMEMBERED_PASSPHRASE_STORAGE = "ipoTracker.v2.rememberedPassphrase";
export const REMEMBER_PREF_STORAGE = "ipoTracker.v2.rememberPassphrasePref";
export const AUTO_LOCK_PREF_STORAGE = "ipoTracker.v2.idleAutoLockPref";
export const REMEMBERED_PASSPHRASE_AAD = "ipo-tracker:remembered-passphrase:v1";

const IDB_NAME = "ipoTrackerVaultKeyStore";
const IDB_STORE = "keys";
const IDB_KEY_ID = "device-wrap-key";

const AES_GCM_IV_BYTES = 12;
const AES_GCM_MIN_CT_BYTES = 16; // 128-bit authentication tag
const AES_GCM_MAX_CT_BYTES = 4096;
const MAX_ENVELOPE_CHARS = 8192;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const AAD_BYTES = new TextEncoder().encode(REMEMBERED_PASSPHRASE_AAD);

export interface KeyStoreAdapter {
  getKey: () => Promise<CryptoKey | null>;
  setKey: (key: CryptoKey) => Promise<void>;
  deleteKey: () => Promise<void>;
}

export interface RememberedStoreOptions {
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  keyStore?: KeyStoreAdapter;
}

interface WrappedPassphraseEnvelope {
  v: 1;
  iv: string;
  ct: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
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
    async getKey(): Promise<CryptoKey | null> {
      const db = await openKeyDb();
      try {
        return await new Promise<CryptoKey | null>((resolve, reject) => {
          const tx = db.transaction(IDB_STORE, "readonly");
          const req = tx.objectStore(IDB_STORE).get(IDB_KEY_ID);
          req.onsuccess = () => resolve((req.result as CryptoKey | undefined) ?? null);
          req.onerror = () => reject(req.error ?? new Error("IndexedDB get failed"));
        });
      } finally {
        db.close();
      }
    },
    async setKey(key: CryptoKey): Promise<void> {
      const db = await openKeyDb();
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(IDB_STORE, "readwrite");
          tx.objectStore(IDB_STORE).put(key, IDB_KEY_ID);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error("IndexedDB put failed"));
        });
      } finally {
        db.close();
      }
    },
    async deleteKey(): Promise<void> {
      const db = await openKeyDb();
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(IDB_STORE, "readwrite");
          tx.objectStore(IDB_STORE).delete(IDB_KEY_ID);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error("IndexedDB delete failed"));
        });
      } finally {
        db.close();
      }
    },
  };
}

/** Deterministic in-memory key store adapter for unit tests (uses real WebCrypto non-extractable keys). */
export function createInMemoryKeyStore(): KeyStoreAdapter {
  let held: CryptoKey | null = null;
  return {
    async getKey() {
      return held;
    },
    async setKey(key: CryptoKey) {
      held = key;
    },
    async deleteKey() {
      held = null;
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
    const raw = store.getItem(REMEMBERED_PASSPHRASE_STORAGE);
    if (!raw || raw.length > MAX_ENVELOPE_CHARS) return false;
    const parsed = JSON.parse(raw) as Partial<WrappedPassphraseEnvelope>;
    return parsed.v === 1 && typeof parsed.iv === "string" && typeof parsed.ct === "string";
  } catch {
    return false;
  }
}

/**
 * Wraps and persists the vault passphrase using a non-extractable AES-GCM-256 CryptoKey
 * bound with explicit AAD. Safe against storage write failures: if localStorage throws
 * (e.g. QuotaExceededError), the previous wrapping key is restored (or any newly created
 * orphan key is deleted) so an existing working envelope is never corrupted and no orphan
 * key remains. Never falls back to plaintext storage.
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
  let previousKey: CryptoKey | null = null;
  try {
    previousKey = await keyStore.getKey();
  } catch {
    previousKey = null;
  }

  let keyWritten = false;
  try {
    const wrapKey = await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
    const iv = crypto.getRandomValues(new Uint8Array(AES_GCM_IV_BYTES));
    const encoded = new TextEncoder().encode(passphrase);
    const ctBuf = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: AAD_BYTES },
      wrapKey,
      encoded
    );
    const envelope: WrappedPassphraseEnvelope = {
      v: 1,
      iv: bytesToBase64(iv),
      ct: bytesToBase64(new Uint8Array(ctBuf)),
    };
    const serialized = JSON.stringify(envelope);

    await keyStore.setKey(wrapKey);
    keyWritten = true;
    store.setItem(REMEMBERED_PASSPHRASE_STORAGE, serialized);
    return true;
  } catch {
    if (keyWritten) {
      try {
        if (previousKey) {
          await keyStore.setKey(previousKey);
        } else {
          await keyStore.deleteKey();
        }
      } catch {
        /* best-effort rollback */
      }
    }
    return false;
  }
}

/**
 * Loads and decrypts the remembered vault passphrase on this device, or returns null if
 * none/invalid. Strictly validates envelope version, base64 encoding, IV === 12 bytes,
 * ciphertext >= 16 bytes, and AES-GCM AAD before returning plaintext.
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
    const raw = store.getItem(REMEMBERED_PASSPHRASE_STORAGE);
    if (!raw || raw.length > MAX_ENVELOPE_CHARS) return null;
    const envelope = JSON.parse(raw) as Partial<WrappedPassphraseEnvelope>;
    if (
      !envelope ||
      typeof envelope !== "object" ||
      envelope.v !== 1 ||
      typeof envelope.iv !== "string" ||
      typeof envelope.ct !== "string"
    ) {
      return null;
    }
    const iv = strictBase64ToBytes(envelope.iv);
    const ct = strictBase64ToBytes(envelope.ct);
    if (!iv || iv.length !== AES_GCM_IV_BYTES) return null;
    if (!ct || ct.length < AES_GCM_MIN_CT_BYTES || ct.length > AES_GCM_MAX_CT_BYTES) return null;

    const wrapKey = await keyStore.getKey();
    if (!wrapKey) return null;

    const plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: AAD_BYTES },
      wrapKey,
      ct
    );
    const passphrase = new TextDecoder().decode(plainBuf);
    return passphrase || null;
  } catch {
    return null;
  }
}

/** Permanently wipes the remembered passphrase ciphertext AND the IndexedDB wrapping key on this device. */
export async function clearRememberedPassphrase(opts?: RememberedStoreOptions): Promise<void> {
  const store = getStorage(opts?.storage);
  const keyStore = getKeyStore(opts?.keyStore);
  try {
    store?.removeItem(REMEMBERED_PASSPHRASE_STORAGE);
  } catch {
    /* ignore */
  }
  try {
    await keyStore?.deleteKey();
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
