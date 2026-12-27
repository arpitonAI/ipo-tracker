// Real WebCrypto encrypted backup: PBKDF2-SHA256 (random 16-byte salt) -> AES-256-GCM (random 12-byte IV).
// Pass 3: bounded PBKDF2 iterations, envelope metadata authenticated via AES-GCM additionalData,
// and a comprehensive pure snapshot validator (validateBackupSnapshot) run before any state is replaced.
// Production & offline encrypted backup module (zero circular imports).

import type { EngineStateSnapshot } from "./types";
import { SNAPSHOT_SCHEMA, validateBackupSnapshot, type ValidatedBackupSnapshot } from "./backup-validator";
export { SNAPSHOT_SCHEMA, validateBackupSnapshot, type ValidatedBackupSnapshot };

export const BACKUP_FORMAT = "ipo-tracker-encrypted-backup-v2";
export const BACKUP_VERSION = 2;
export const PBKDF2_ITERATIONS = 210_000;
export const MIN_PBKDF2_ITERATIONS = 100_000;
export const MAX_PBKDF2_ITERATIONS = 600_000;
export const MIN_PASSPHRASE_LENGTH = 8;

export interface EncryptedBackupEnvelope {
  format: typeof BACKUP_FORMAT;
  version: number;
  cipher: "AES-256-GCM";
  kdf: "PBKDF2-SHA256";
  iterations: number;
  salt: string; // base64, 16 bytes
  iv: string; // base64, 12 bytes
  ciphertext: string; // base64 (includes GCM auth tag)
  fictionalDataOnly?: boolean;
  exportedAt: string;
}

function toB64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function fromB64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Canonical JSON of the envelope metadata that is authenticated as AES-GCM additionalData.
 * Fixed key order; any tampering with format, version, cipher, kdf, iterations, salt or iv
 * changes the AAD and makes decryption fail authentication.
 */
export function backupAdditionalData(meta: {
  format: string;
  version: number;
  cipher: string;
  kdf: string;
  iterations: number;
  salt: string;
  iv: string;
}): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      format: meta.format,
      version: meta.version,
      cipher: meta.cipher,
      kdf: meta.kdf,
      iterations: meta.iterations,
      salt: meta.salt,
      iv: meta.iv,
    })
  );
}

/** Throws unless iterations is an integer within [MIN_PBKDF2_ITERATIONS, MAX_PBKDF2_ITERATIONS]. */
export function assertBoundedIterations(iterations: unknown): asserts iterations is number {
  if (
    typeof iterations !== "number" ||
    !Number.isInteger(iterations) ||
    iterations < MIN_PBKDF2_ITERATIONS ||
    iterations > MAX_PBKDF2_ITERATIONS
  ) {
    throw new Error(
      `Backup rejected: PBKDF2 iterations must be an integer between ${MIN_PBKDF2_ITERATIONS.toLocaleString("en-US")} and ${MAX_PBKDF2_ITERATIONS.toLocaleString("en-US")} (got ${String(iterations)}).`
    );
  }
}

async function deriveKey(passphrase: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function encryptBackup(
  snapshot: EngineStateSnapshot,
  passphrase: string,
  exportedAt: string
): Promise<EncryptedBackupEnvelope> {
  if (!passphrase || passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`Backup passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`);
  }
  // Never export a snapshot that could not be restored.
  validateBackupSnapshot(snapshot);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt, PBKDF2_ITERATIONS);
  const plain = new TextEncoder().encode(JSON.stringify(snapshot));
  const saltB64 = toB64(salt);
  const ivB64 = toB64(iv);
  const ct = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: iv as BufferSource,
      additionalData: backupAdditionalData({
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        cipher: "AES-256-GCM",
        kdf: "PBKDF2-SHA256",
        iterations: PBKDF2_ITERATIONS,
        salt: saltB64,
        iv: ivB64,
      }) as BufferSource,
    },
    key,
    plain
  );
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    cipher: "AES-256-GCM",
    kdf: "PBKDF2-SHA256",
    iterations: PBKDF2_ITERATIONS,
    salt: saltB64,
    iv: ivB64,
    ciphertext: toB64(new Uint8Array(ct)),
    fictionalDataOnly: true,
    exportedAt,
  };
}

/**
 * Decrypts and fully validates an encrypted backup. Returns a validated, cloned snapshot
 * (submitted application snapshots re-frozen). Throws on any envelope, KDF, authentication
 * or schema problem; callers must only replace live state with the returned value.
 */
export async function decryptBackup(rawJson: string, passphrase: string): Promise<EngineStateSnapshot> {
  let env: Partial<EncryptedBackupEnvelope>;
  try {
    env = JSON.parse(rawJson);
  } catch {
    throw new Error("Could not parse backup JSON. Please upload or paste a valid encrypted .json backup file.");
  }
  if (
    !env ||
    typeof env !== "object" ||
    env.format !== BACKUP_FORMAT ||
    env.cipher !== "AES-256-GCM" ||
    env.kdf !== "PBKDF2-SHA256" ||
    typeof env.salt !== "string" ||
    typeof env.iv !== "string" ||
    typeof env.ciphertext !== "string"
  ) {
    throw new Error(`Invalid backup file: expected an ${BACKUP_FORMAT} encrypted envelope.`);
  }
  if (!passphrase) throw new Error("Enter the backup passphrase to decrypt this file.");
  // Pass 3: bound the iteration count BEFORE any key derivation so a crafted backup cannot freeze the browser.
  assertBoundedIterations(env.iterations);
  const iterations = env.iterations;
  // Legacy Pass 2 envelopes (no "version" field) authenticated only BACKUP_FORMAT as AAD.
  const legacy = env.version === undefined;
  if (!legacy && env.version !== BACKUP_VERSION) {
    throw new Error(`Unsupported backup version ${String(env.version)}.`);
  }
  let salt: Uint8Array;
  let iv: Uint8Array;
  let ct: Uint8Array;
  try {
    salt = fromB64(env.salt);
    iv = fromB64(env.iv);
    ct = fromB64(env.ciphertext);
  } catch {
    throw new Error("Backup file is corrupted (invalid base64 encoding).");
  }
  if (salt.length !== 16 || iv.length !== 12) {
    throw new Error("Backup file is corrupted (invalid salt or IV length).");
  }
  const key = await deriveKey(passphrase, salt, iterations);
  const aad = legacy
    ? new TextEncoder().encode(BACKUP_FORMAT)
    : backupAdditionalData({
        format: env.format,
        version: env.version as number,
        cipher: env.cipher,
        kdf: env.kdf,
        iterations,
        salt: env.salt,
        iv: env.iv,
      });
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource, additionalData: aad as BufferSource },
      key,
      ct as BufferSource
    );
  } catch {
    throw new Error(
      "Wrong passphrase or corrupted/tampered backup: decryption failed (AES-GCM authentication)."
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(plain));
  } catch {
    throw new Error("Decrypted backup payload is not valid JSON.");
  }
  return validateBackupSnapshot(parsed);
}

// ---------------------------------------------------------------------------
// Pure snapshot validation (Pass 3 Blocker 2)
