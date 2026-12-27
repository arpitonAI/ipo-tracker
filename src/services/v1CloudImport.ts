// Phase 5 Pass 3: read-only import of legacy v1 Firestore cloud data.
//
// Verified against main (9b072c4): cloud.js stores v1 data as
//   users/{uid}                      (doc: email, created, vault = sync-passcode vault metadata)
//   users/{uid}/accounts/{id}        (non-sensitive fields + sensEnc = AES-256-GCM({pan, panFull, demat}))
//   users/{uid}/ipos/{id}
//   users/{uid}/applications/{id}    (v1 key "apps" maps to collection "applications")
//   users/{uid}/prefs/{id}
//   users/{uid}/settings/keys, users/{uid}/settings/results
// cloud-core.js encrypts sensEnc with PBKDF2-SHA256 (310,000 iterations) + AES-256-GCM using the v1 sync passcode.
//
// This module NEVER writes to or deletes legacy documents. The v2 firestore.rules keep them owner-read-only.

import { collection, doc, getDoc, getDocs } from "firebase/firestore";
import { getFirebaseClients } from "./firebaseSync";
import type { V1Account, V1Database } from "../engine/migrate";

export const V1_FIRESTORE_COLLECTIONS = {
  accounts: "accounts",
  ipos: "ipos",
  apps: "applications",
  prefs: "prefs",
} as const;

export const V1_CLOUD_BACKUP_PRESERVE_KEY = "ipoTracker.v1.cloudPreMigrationBackup";

interface V1VaultMeta {
  v?: number;
  kdf?: string;
  iter?: number;
  salt: string;
  verifier: { iv: string; ct: string };
}

interface SensEnc {
  iv: string;
  ct: string;
}

function ub64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function deriveV1Key(pass: string, salt: string, iter: number): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(pass), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: ub64(salt) as BufferSource, iterations: iter },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"]
  );
}

async function aesDecV1(key: CryptoKey, o: SensEnc): Promise<string> {
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: ub64(o.iv) as BufferSource }, key, ub64(o.ct) as BufferSource);
  return new TextDecoder().decode(plain);
}

/** Opens the v1 sync-passcode vault; returns null when the passcode is wrong. */
export async function openV1Vault(passcode: string, vault: V1VaultMeta): Promise<CryptoKey | null> {
  try {
    const iter = typeof vault.iter === "number" && vault.iter >= 100000 && vault.iter <= 1000000 ? vault.iter : 310000;
    const key = await deriveV1Key(passcode, vault.salt, iter);
    return (await aesDecV1(key, vault.verifier)) === "ipo-tracker-vault-ok" ? key : null;
  } catch {
    return null;
  }
}

export interface V1CloudReadResult {
  db: V1Database;
  rawJson: string;
  encryptedAccounts: number;
  lockedAccounts: number;
  hasVault: boolean;
}

/**
 * Reads legacy v1 Firestore collections (read-only) and rebuilds the v1 { accounts, ipos, apps, prefs } shape.
 * Encrypted account identifiers are decrypted in memory only when the correct v1 passcode is supplied;
 * otherwise those accounts are imported with locked/blank identifiers (migration assigns distinct placeholders).
 */
export async function readV1CloudDatabase(uid: string, v1Passcode?: string): Promise<V1CloudReadResult> {
  const { db } = getFirebaseClients();
  const userRef = doc(db, "users", uid);
  const userSnap = await getDoc(userRef);
  const vault = (userSnap.exists() ? (userSnap.data() as { vault?: V1VaultMeta }).vault : undefined) ?? null;
  let key: CryptoKey | null = null;
  if (vault && v1Passcode) {
    key = await openV1Vault(v1Passcode, vault);
    if (!key) throw new Error("Wrong v1 sync passcode. Legacy cloud accounts stay locked; nothing was changed.");
  }

  const readCol = async (name: string) => {
    const snap = await getDocs(collection(userRef, name));
    return snap.docs.map((d) => ({ ...(d.data() as Record<string, unknown>), id: d.id }));
  };
  const [accountsRaw, ipos, apps, prefs] = await Promise.all([
    readCol(V1_FIRESTORE_COLLECTIONS.accounts),
    readCol(V1_FIRESTORE_COLLECTIONS.ipos),
    readCol(V1_FIRESTORE_COLLECTIONS.apps),
    readCol(V1_FIRESTORE_COLLECTIONS.prefs),
  ]);

  let encryptedAccounts = 0;
  let lockedAccounts = 0;
  const accounts: V1Account[] = [];
  for (const raw of accountsRaw) {
    const a: Record<string, unknown> = { ...raw };
    const sens = a.sensEnc as SensEnc | undefined;
    delete a.sensEnc;
    if (sens && typeof sens === "object") {
      encryptedAccounts++;
      if (key) {
        try {
          const dec = JSON.parse(await aesDecV1(key, sens)) as { pan?: string; panFull?: string; demat?: string };
          a.pan = dec.pan || "";
          a.panFull = dec.panFull || "";
          a.demat = dec.demat || "";
        } catch {
          lockedAccounts++;
        }
      } else {
        lockedAccounts++;
      }
    }
    accounts.push(a as unknown as V1Account);
  }

  const v1: V1Database = {
    accounts,
    ipos: ipos as unknown as V1Database["ipos"],
    apps: apps as unknown as V1Database["apps"],
    prefs: prefs as unknown as V1Database["prefs"],
  };
  return {
    db: v1,
    rawJson: JSON.stringify(v1),
    encryptedAccounts,
    lockedAccounts,
    hasVault: Boolean(vault),
  };
}
