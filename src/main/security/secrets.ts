// ============================================
// SECRETS — OS-backed encryption at rest via Electron safeStorage
// ============================================
// Encrypts all sensitive credentials (provider API keys, search API keys, Local HTTP API
// Bearer token, MCP apiKey / oauthClientSecret / custom connector env values, OAuth tokens
// and client secrets) using Electron safeStorage (Windows DPAPI / macOS Keychain / Linux
// libsecret). Fails closed if safeStorage is unavailable — never silently writes plaintext.

const ENCRYPTED_PREFIX = 'uvi-enc:v1:';

export interface SecretCipher {
  isAvailable(): boolean;
  encrypt(plaintext: string): string;
  decrypt(ciphertext: string): string;
}

interface ElectronSafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

let testCipher: SecretCipher | null = null;

/** Inject a deterministic or mock cipher for Node unit tests (pass null to restore). */
export function setSecretCipherForTesting(cipher: SecretCipher | null): void {
  testCipher = cipher;
}

function getElectronSafeStorage(): ElectronSafeStorageLike | null {
  try {
    // Lazy require so pure Node unit tests can import this module without Electron.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as { safeStorage?: ElectronSafeStorageLike };
    return electron?.safeStorage ?? null;
  } catch {
    return null;
  }
}

function resolveCipher(): SecretCipher {
  if (testCipher) return testCipher;
  const ss = getElectronSafeStorage();
  if (!ss) {
    return {
      isAvailable: () => false,
      encrypt: () => {
        throw new Error(
          'OS credential encryption (safeStorage) is unavailable — refusing to store secrets in plaintext.',
        );
      },
      decrypt: () => {
        throw new Error('OS credential encryption (safeStorage) is unavailable.');
      },
    };
  }
  return {
    isAvailable: () => ss.isEncryptionAvailable(),
    encrypt: (plaintext: string) => ss.encryptString(plaintext).toString('base64'),
    decrypt: (ciphertext: string) => ss.decryptString(Buffer.from(ciphertext, 'base64')),
  };
}

export function isSecretEncryptionAvailable(): boolean {
  return resolveCipher().isAvailable();
}

export function isEncryptedSecret(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(ENCRYPTED_PREFIX);
}

/**
 * Encrypt a secret string for disk persistence.
 * - Empty strings pass through unchanged.
 * - Already-encrypted strings pass through idempotently.
 * - Throws (fails closed) if OS credential encryption is unavailable.
 */
export function encryptSecret(value: string): string {
  if (!value) return value;
  if (isEncryptedSecret(value)) return value;
  const cipher = resolveCipher();
  if (!cipher.isAvailable()) {
    throw new Error(
      'OS credential encryption (safeStorage) is unavailable — refusing to store secrets in plaintext.',
    );
  }
  return ENCRYPTED_PREFIX + cipher.encrypt(value);
}

/**
 * Decrypt a secret string loaded from disk.
 * - Encrypted values (`uvi-enc:v1:...`) are decrypted via safeStorage.
 * - Legacy unencrypted values are returned as-is so callers can migrate them on next write.
 */
export function decryptSecret(value: string): string {
  if (!value) return value;
  if (!isEncryptedSecret(value)) return value;
  const cipher = resolveCipher();
  if (!cipher.isAvailable()) {
    throw new Error('OS credential encryption (safeStorage) is unavailable to decrypt stored secrets.');
  }
  return cipher.decrypt(value.slice(ENCRYPTED_PREFIX.length));
}

export function encryptOptionalSecret(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return value;
  return encryptSecret(value);
}

export function decryptOptionalSecret(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return value;
  return decryptSecret(value);
}

/** Encrypt every value in a key-value env record (used for custom & preset MCP connectors). */
export function encryptSecretRecord(
  record: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!record) return record;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    out[k] = v ? encryptSecret(v) : v;
  }
  return out;
}

/** Decrypt every value in a key-value env record. */
export function decryptSecretRecord(
  record: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!record) return record;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    out[k] = v ? decryptSecret(v) : v;
  }
  return out;
}

/** Encrypt an arbitrary JSON-serializable object as a single opaque encrypted string. */
export function encryptSecretJson<T>(value: T | undefined): string | undefined {
  if (value === undefined) return undefined;
  return encryptSecret(JSON.stringify(value));
}

/** Decrypt an encrypted JSON blob (or pass through a legacy unencrypted object). */
export function decryptSecretJson<T>(value: T | string | undefined): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') {
    const raw = isEncryptedSecret(value) ? decryptSecret(value) : value;
    return JSON.parse(raw) as T;
  }
  return value;
}
