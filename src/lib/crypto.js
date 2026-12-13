/**
 * Web Crypto Encryption Engine (AES-256-GCM + PBKDF2-SHA-256 + HMAC-SHA-256)
 *
 * Security design:
 *  - Uses native Web Crypto API (`crypto.subtle`) — works in Chrome, Firefox, Edge, Safari, and Node.js 20+.
 *  - Every IndexedDB record is encrypted with AES-256-GCM using a fresh 96-bit CSPRNG IV
 *    and Authenticated Additional Data (AAD) bound to store + record key.
 *  - IndexedDB primary keys are HMAC-SHA-256 blinded so raw Google Photos IDs are never stored in plaintext.
 *  - Binary TypedArrays (Uint8Array such as rgb16/luma16) are cleanly preserved across JSON/base64 serialization.
 *  - Supports two modes:
 *      1. Device-bound Auto Mode (default): Non-extractable AES-256-GCM & HMAC-SHA-256 CryptoKeys
 *         stored in IndexedDB's keystore (raw key bytes cannot be exported by JavaScript).
 *      2. Passphrase-Protected Vault Mode (optional): Master DEK is wrapped with a PBKDF2-SHA-256
 *         (310,000 iterations, random 16-byte salt) Key Encryption Key. When locked, the DEK is wiped
 *         from volatile memory/session storage so offline disk copies are completely unreadable.
 */

const SUBTLE = globalThis.crypto.subtle;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export const PBKDF2_ITERATIONS = 310_000; // OWASP recommendation for PBKDF2-HMAC-SHA256
export const CIPHER_VERSION = 1;

// ─────────────────────────────────────────────────────────────
// Base64 & TypedArray Serialization Helpers
// ─────────────────────────────────────────────────────────────

export function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < arr.length; i += chunk) {
    binary += String.fromCharCode(...arr.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(b64) {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function bytesToHex(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let hex = '';
  for (let i = 0; i < arr.length; i++) {
    hex += arr[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function randomBytes(length) {
  const buf = new Uint8Array(length);
  globalThis.crypto.getRandomValues(buf);
  return buf;
}

/**
 * Serialize arbitrary JS object containing Uint8Array fields safely for encryption.
 */
export function serializePayload(obj) {
  const json = JSON.stringify(obj, (_key, value) => {
    if (value instanceof Uint8Array) {
      return { __u8__: bytesToBase64(value) };
    }
    return value;
  });
  return TEXT_ENCODER.encode(json);
}

/**
 * Restore JS object with original Uint8Array fields intact.
 */
export function deserializePayload(bytes) {
  const json = TEXT_DECODER.decode(bytes);
  return JSON.parse(json, (_key, value) => {
    if (value && typeof value === 'object' && typeof value.__u8__ === 'string' && Object.keys(value).length === 1) {
      return base64ToBytes(value.__u8__);
    }
    return value;
  });
}

// ─────────────────────────────────────────────────────────────
// Key Generation & Derivation
// ─────────────────────────────────────────────────────────────

/**
 * Generate a fresh 256-bit AES-GCM Data Encryption Key.
 * `extractable` defaults to false for device-bound mode; set true only during passphrase wrapping.
 */
export async function generateAesKey(extractable = false) {
  return SUBTLE.generateKey(
    { name: 'AES-GCM', length: 256 },
    extractable,
    ['encrypt', 'decrypt']
  );
}

/**
 * Generate a fresh 256-bit HMAC-SHA-256 key for blinding IndexedDB primary keys.
 */
export async function generateHmacKey(extractable = false) {
  return SUBTLE.generateKey(
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    extractable,
    ['sign']
  );
}

/**
 * Import raw 32-byte key material into AES-256-GCM + HMAC-SHA-256 CryptoKeys (derived via HKDF-like SHA-256 domain separation).
 * Both resulting keys are marked non-extractable (`extractable: false`).
 */
export async function deriveSubKeysFromMasterRaw(masterRawBytes) {
  const encDomain = new Uint8Array(masterRawBytes.length + 4);
  encDomain.set(masterRawBytes, 0);
  encDomain.set(TEXT_ENCODER.encode('ENC1'), masterRawBytes.length);

  const macDomain = new Uint8Array(masterRawBytes.length + 4);
  macDomain.set(masterRawBytes, 0);
  macDomain.set(TEXT_ENCODER.encode('MAC1'), masterRawBytes.length);

  const [encHash, macHash] = await Promise.all([
    SUBTLE.digest('SHA-256', encDomain),
    SUBTLE.digest('SHA-256', macDomain),
  ]);

  const [aesKey, hmacKey] = await Promise.all([
    SUBTLE.importKey('raw', encHash, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
    SUBTLE.importKey('raw', macHash, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
  ]);

  return { aesKey, hmacKey };
}

/**
 * Derive a 256-bit Key Encryption Key (KEK) from a user passphrase via PBKDF2-HMAC-SHA256.
 */
export async function deriveKeyFromPassphrase(passphrase, saltBytes, iterations = PBKDF2_ITERATIONS) {
  if (typeof passphrase !== 'string' || passphrase.length < 8) {
    throw new Error('Passphrase must be at least 8 characters long.');
  }
  const baseKey = await SUBTLE.importKey(
    'raw',
    TEXT_ENCODER.encode(passphrase),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );

  return SUBTLE.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Wrap a 32-byte master secret using a user passphrase (returns storable envelope).
 */
export async function wrapMasterSecretWithPassphrase(masterRawBytes, passphrase) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const kek = await deriveKeyFromPassphrase(passphrase, salt, PBKDF2_ITERATIONS);
  const aad = TEXT_ENCODER.encode('GP_DEDUPER_VAULT_WRAP_V1');

  const wrapped = await SUBTLE.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    kek,
    masterRawBytes
  );

  return {
    v: CIPHER_VERSION,
    kdf: 'PBKDF2-SHA256',
    iterations: PBKDF2_ITERATIONS,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    wrapped: bytesToBase64(new Uint8Array(wrapped)),
  };
}

/**
 * Unwrap the 32-byte master secret using the user's passphrase.
 * Throws if the passphrase is wrong (AES-GCM authentication fails).
 */
export async function unwrapMasterSecretWithPassphrase(envelope, passphrase) {
  const salt = base64ToBytes(envelope.salt);
  const iv = base64ToBytes(envelope.iv);
  const wrapped = base64ToBytes(envelope.wrapped);
  const iterations = envelope.iterations || PBKDF2_ITERATIONS;

  const kek = await deriveKeyFromPassphrase(passphrase, salt, iterations);
  const aad = TEXT_ENCODER.encode('GP_DEDUPER_VAULT_WRAP_V1');

  try {
    const raw = await SUBTLE.decrypt(
      { name: 'AES-GCM', iv, additionalData: aad },
      kek,
      wrapped
    );
    return new Uint8Array(raw);
  } catch {
    throw new Error('Incorrect passphrase (authentication failed).');
  }
}

// ─────────────────────────────────────────────────────────────
// Record Encryption / Decryption & Key Blinding
// ─────────────────────────────────────────────────────────────

/**
 * Compute an HMAC-SHA-256 blinded record key (64 hex chars) so raw Google Photos IDs
 * never appear in IndexedDB key indexes.
 */
export async function blindKey(hmacKey, namespace, rawKey) {
  const data = TEXT_ENCODER.encode(`${namespace}:${String(rawKey)}`);
  const sig = await SUBTLE.sign('HMAC', hmacKey, data);
  return bytesToHex(new Uint8Array(sig));
}

/**
 * Encrypt a JS record object using AES-256-GCM with fresh 96-bit IV and store-bound AAD.
 */
export async function encryptRecord(aesKey, aadString, payloadObj) {
  const iv = randomBytes(12);
  const plaintext = serializePayload(payloadObj);
  const aad = TEXT_ENCODER.encode(aadString);

  const ciphertext = await SUBTLE.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    aesKey,
    plaintext
  );

  return {
    v: CIPHER_VERSION,
    iv: new Uint8Array(iv),
    ct: new Uint8Array(ciphertext),
  };
}

/**
 * Decrypt and authenticate an AES-256-GCM record envelope.
 */
export async function decryptRecord(aesKey, aadString, envelope) {
  if (!envelope || !envelope.iv || !envelope.ct) {
    throw new Error('Malformed encrypted record envelope');
  }
  const aad = TEXT_ENCODER.encode(aadString);
  const plaintext = await SUBTLE.decrypt(
    { name: 'AES-GCM', iv: envelope.iv, additionalData: aad },
    aesKey,
    envelope.ct
  );
  return deserializePayload(new Uint8Array(plaintext));
}
