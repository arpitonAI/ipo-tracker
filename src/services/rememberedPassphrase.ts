// One-time remembered vault passphrase on a trusted device.
// Encrypts the vault passphrase using a WebCrypto non-extractable AES-GCM-256 wrapping key
// stored in IndexedDB, and saves ONLY the ciphertext + random IV in localStorage (never plaintext).
// Manual Lock, Forget on this device, and Google Sign-Out delete both the ciphertext and the
// IndexedDB wrapping key.

export const REMEMBERED_PASSPHRASE_STORAGE = "ipoTracker.v2.rememberedPassphrase";
export const REMEMBER_PREF_STORAGE = "ipoTracker.v2.rememberPassphrasePref";

const IDB_NAME = "ipoTrackerVaultKeyStore";
const IDB_STORE = "keys";
const IDB_KEY_ID = "device-wrap-key";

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

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const buf = new ArrayBuffer(bin.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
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

export function hasRememberedPassphraseRecord(storage?: Pick<Storage, "getItem">): boolean {
  const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (!store) return false;
  try {
    const raw = store.getItem(REMEMBERED_PASSPHRASE_STORAGE);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as Partial<WrappedPassphraseEnvelope>;
    return parsed.v === 1 && typeof parsed.iv === "string" && typeof parsed.ct === "string";
  } catch {
    return false;
  }
}

/**
 * Wraps and persists the vault passphrase using a non-extractable AES-GCM-256 CryptoKey.
 * Returns true if persisted securely, false if WebCrypto or IndexedDB is unavailable.
 * Never falls back to plaintext storage.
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
  try {
    const wrapKey = await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(passphrase);
    const ctBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, wrapKey, encoded);
    await keyStore.setKey(wrapKey);
    const envelope: WrappedPassphraseEnvelope = {
      v: 1,
      iv: bytesToBase64(iv),
      ct: bytesToBase64(new Uint8Array(ctBuf)),
    };
    store.setItem(REMEMBERED_PASSPHRASE_STORAGE, JSON.stringify(envelope));
    return true;
  } catch {
    return false;
  }
}

/** Loads and decrypts the remembered vault passphrase on this device, or returns null if none/invalid. */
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
    if (!raw) return null;
    const envelope = JSON.parse(raw) as Partial<WrappedPassphraseEnvelope>;
    if (envelope.v !== 1 || typeof envelope.iv !== "string" || typeof envelope.ct !== "string") {
      return null;
    }
    const wrapKey = await keyStore.getKey();
    if (!wrapKey) return null;
    const iv = base64ToBytes(envelope.iv);
    const ct = base64ToBytes(envelope.ct);
    const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, wrapKey, ct);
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
 * 5-minute idle auto-lock is disabled while "Remember on this device" is active so the user is
 * never nagged during normal phone use. Manual Lock, Forget, and Sign-Out always lock immediately.
 */
export function shouldRunIdleAutoLock(params: {
  autoLockEnabled: boolean;
  locked: boolean;
  rememberedActive: boolean;
}): boolean {
  return params.autoLockEnabled && !params.locked && !params.rememberedActive;
}
