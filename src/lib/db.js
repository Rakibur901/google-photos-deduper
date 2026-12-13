/**
 * Encrypted IndexedDB Storage Layer (AES-256-GCM + HMAC-SHA-256 Blinded Keys)
 *
 * Every single photo record and metadata entry is encrypted with AES-256-GCM (fresh 96-bit IV + AAD)
 * before being written to IndexedDB, and all primary keys are HMAC-SHA-256 blinded so raw Google
 * Photos IDs never appear in plaintext on disk.
 *
 * Supports:
 *  - Mode 'auto' (default): Zero-friction encryption using non-extractable Web Crypto CryptoKeys.
 *  - Mode 'passphrase': Master secret wrapped via PBKDF2-HMAC-SHA256 (310,000 iterations),
 *    kept only in volatile session storage while unlocked and wiped on lock or browser exit.
 *  - Crypto-shredding: Destroys all encryption keys & ciphertexts cleanly.
 */

import {
  PBKDF2_ITERATIONS,
  generateAesKey,
  generateHmacKey,
  deriveSubKeysFromMasterRaw,
  wrapMasterSecretWithPassphrase,
  unwrapMasterSecretWithPassphrase,
  blindKey,
  encryptRecord,
  decryptRecord,
  randomBytes,
  bytesToBase64,
  base64ToBytes,
} from './crypto.js';
import { sessionGet, sessionSet, sessionRemove } from './browser-api.js';

const DB_NAME = 'GooglePhotosDeduperDB';
const DB_VERSION = 2;
const STORE_PHOTOS = 'enc_photos';
const STORE_META = 'enc_meta';
const STORE_KEYS = 'keystore';
const SESSION_MASTER_KEY = 'gp_deduper_vault_master_b64';

export class VaultLockedError extends Error {
  constructor(message = 'Encrypted vault is locked. Please enter your Vault Passphrase to unlock.') {
    super(message);
    this.name = 'VaultLockedError';
    this.code = 'VAULT_LOCKED';
  }
}

let dbPromise = null;
let cachedKeys = null; // { mode, aesKey, hmacKey }

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      // Remove legacy unencrypted v1 stores if present so zero plaintext persists
      if (db.objectStoreNames.contains('photos')) {
        db.deleteObjectStore('photos');
      }
      if (db.objectStoreNames.contains('meta')) {
        db.deleteObjectStore('meta');
      }
      if (!db.objectStoreNames.contains(STORE_PHOTOS)) {
        db.createObjectStore(STORE_PHOTOS, { keyPath: 'k' });
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'k' });
      }
      if (!db.objectStoreNames.contains(STORE_KEYS)) {
        db.createObjectStore(STORE_KEYS, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

// Low-level IDB Promise helpers
async function idbGet(storeName, key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function idbGetAll(storeName) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function idbPut(storeName, value) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbPutBatch(storeName, values) {
  if (!values || values.length === 0) return;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    for (const v of values) store.put(v);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbDelete(storeName, key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbClear(storeName) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// ─────────────────────────────────────────────────────────────
// Keystore & Vault Lifecycle
// ─────────────────────────────────────────────────────────────

async function initializeAutoVault() {
  const [aesKey, hmacKey] = await Promise.all([
    generateAesKey(false), // non-extractable
    generateHmacKey(false), // non-extractable
  ]);
  await idbPut(STORE_KEYS, { id: 'device_keys', aesKey, hmacKey });
  await idbPut(STORE_KEYS, {
    id: 'vault_config',
    mode: 'auto',
    createdAt: Date.now(),
    algorithm: 'AES-256-GCM',
    keyBlinding: 'HMAC-SHA-256',
  });
  cachedKeys = { mode: 'auto', aesKey, hmacKey };
  return cachedKeys;
}

/**
 * Resolve active encryption keys. Throws VaultLockedError if Passphrase Vault is locked.
 */
async function requireActiveKeys() {
  const config = await idbGet(STORE_KEYS, 'vault_config');

  if (!config) {
    return initializeAutoVault();
  }

  if (config.mode === 'passphrase') {
    if (cachedKeys && cachedKeys.mode === 'passphrase') {
      // Double-check session wasn't locked from another tab/context
      const b64 = await sessionGet(SESSION_MASTER_KEY);
      if (b64) return cachedKeys;
      cachedKeys = null;
      throw new VaultLockedError();
    }
    const b64 = await sessionGet(SESSION_MASTER_KEY);
    if (!b64) {
      throw new VaultLockedError();
    }
    const masterRaw = base64ToBytes(b64);
    const { aesKey, hmacKey } = await deriveSubKeysFromMasterRaw(masterRaw);
    cachedKeys = { mode: 'passphrase', aesKey, hmacKey };
    return cachedKeys;
  }

  // Auto mode (non-extractable device-bound keys)
  if (cachedKeys && cachedKeys.mode === 'auto') {
    return cachedKeys;
  }
  const dev = await idbGet(STORE_KEYS, 'device_keys');
  if (!dev || !dev.aesKey || !dev.hmacKey) {
    return initializeAutoVault();
  }
  cachedKeys = { mode: 'auto', aesKey: dev.aesKey, hmacKey: dev.hmacKey };
  return cachedKeys;
}

export async function getVaultStatus() {
  const config = await idbGet(STORE_KEYS, 'vault_config');
  if (!config) {
    await initializeAutoVault();
    return {
      mode: 'auto',
      locked: false,
      algorithm: 'AES-256-GCM',
      keyBlinding: 'HMAC-SHA-256',
      kdf: 'PBKDF2-SHA256',
      iterations: PBKDF2_ITERATIONS,
      nonExtractable: true,
    };
  }

  let locked = false;
  if (config.mode === 'passphrase') {
    const b64 = await sessionGet(SESSION_MASTER_KEY);
    locked = !b64;
    if (locked) cachedKeys = null;
  }

  return {
    mode: config.mode,
    locked,
    algorithm: 'AES-256-GCM',
    keyBlinding: 'HMAC-SHA-256',
    kdf: 'PBKDF2-SHA256',
    iterations: config.wrappedEnvelope?.iterations || PBKDF2_ITERATIONS,
    nonExtractable: true,
  };
}

/**
 * Helper to decrypt all current records before rotating keys.
 */
async function dumpAllDecrypted(keys) {
  const [encPhotos, encMeta] = await Promise.all([
    idbGetAll(STORE_PHOTOS),
    idbGetAll(STORE_META),
  ]);

  const photos = [];
  for (const row of encPhotos) {
    try {
      const obj = await decryptRecord(keys.aesKey, `${STORE_PHOTOS}:${row.k}`, row);
      photos.push(obj);
    } catch {
      // Skip corrupted entries
    }
  }

  const metas = [];
  for (const row of encMeta) {
    try {
      const obj = await decryptRecord(keys.aesKey, `${STORE_META}:${row.k}`, row);
      metas.push(obj);
    } catch {
      // Skip corrupted entries
    }
  }

  return { photos, metas };
}

async function reencryptAllUnderKeys(photos, metas, newKeys) {
  const newEncPhotos = await Promise.all(
    photos.map(async (p) => {
      const k = await blindKey(newKeys.hmacKey, 'photo', p.id);
      const env = await encryptRecord(newKeys.aesKey, `${STORE_PHOTOS}:${k}`, p);
      return { k, ...env };
    })
  );

  const newEncMetas = await Promise.all(
    metas.map(async (m) => {
      const k = await blindKey(newKeys.hmacKey, 'meta', m.key);
      const env = await encryptRecord(newKeys.aesKey, `${STORE_META}:${k}`, m);
      return { k, ...env };
    })
  );

  await idbClear(STORE_PHOTOS);
  await idbClear(STORE_META);
  await idbPutBatch(STORE_PHOTOS, newEncPhotos);
  await idbPutBatch(STORE_META, newEncMetas);
}

/**
 * Enable Passphrase-Protected Vault Mode.
 * Re-encrypts all records under a fresh master secret wrapped by PBKDF2-SHA256 (310k iterations)
 * and deletes the auto-mode device key from disk.
 */
export async function enablePassphraseLock(passphrase) {
  const oldKeys = await requireActiveKeys();
  const { photos, metas } = await dumpAllDecrypted(oldKeys);

  const masterRaw = randomBytes(32);
  const wrappedEnvelope = await wrapMasterSecretWithPassphrase(masterRaw, passphrase);
  const { aesKey, hmacKey } = await deriveSubKeysFromMasterRaw(masterRaw);
  const newKeys = { mode: 'passphrase', aesKey, hmacKey };

  await reencryptAllUnderKeys(photos, metas, newKeys);
  await idbDelete(STORE_KEYS, 'device_keys');
  await idbPut(STORE_KEYS, {
    id: 'vault_config',
    mode: 'passphrase',
    createdAt: Date.now(),
    algorithm: 'AES-256-GCM',
    keyBlinding: 'HMAC-SHA-256',
    wrappedEnvelope,
  });

  await sessionSet(SESSION_MASTER_KEY, bytesToBase64(masterRaw));
  // Zero out local raw buffer
  masterRaw.fill(0);
  cachedKeys = newKeys;
  return getVaultStatus();
}

/**
 * Unlock a passphrase-protected vault for the current browser session.
 */
export async function unlockVault(passphrase) {
  const config = await idbGet(STORE_KEYS, 'vault_config');
  if (!config || config.mode !== 'passphrase' || !config.wrappedEnvelope) {
    return getVaultStatus();
  }

  const masterRaw = await unwrapMasterSecretWithPassphrase(config.wrappedEnvelope, passphrase);
  const { aesKey, hmacKey } = await deriveSubKeysFromMasterRaw(masterRaw);
  await sessionSet(SESSION_MASTER_KEY, bytesToBase64(masterRaw));
  masterRaw.fill(0);
  cachedKeys = { mode: 'passphrase', aesKey, hmacKey };
  return getVaultStatus();
}

/**
 * Lock the passphrase vault immediately (wipes in-memory & volatile session key).
 */
export async function lockVault() {
  cachedKeys = null;
  await sessionRemove(SESSION_MASTER_KEY);
  return getVaultStatus();
}

/**
 * Change vault passphrase (verifies current passphrase, re-wraps master secret with fresh salt/IV).
 */
export async function changePassphrase(currentPassphrase, newPassphrase) {
  const config = await idbGet(STORE_KEYS, 'vault_config');
  if (!config || config.mode !== 'passphrase' || !config.wrappedEnvelope) {
    throw new Error('Passphrase lock is not currently enabled.');
  }
  const masterRaw = await unwrapMasterSecretWithPassphrase(config.wrappedEnvelope, currentPassphrase);
  const newWrapped = await wrapMasterSecretWithPassphrase(masterRaw, newPassphrase);
  await idbPut(STORE_KEYS, {
    ...config,
    wrappedEnvelope: newWrapped,
    updatedAt: Date.now(),
  });
  masterRaw.fill(0);
  return getVaultStatus();
}

/**
 * Remove passphrase lock and return to automatic device-bound non-extractable encryption.
 */
export async function disablePassphraseLock(currentPassphrase) {
  const config = await idbGet(STORE_KEYS, 'vault_config');
  if (!config || config.mode !== 'passphrase' || !config.wrappedEnvelope) {
    return getVaultStatus();
  }

  // Verify passphrase first
  const masterRaw = await unwrapMasterSecretWithPassphrase(config.wrappedEnvelope, currentPassphrase);
  const oldKeys = await deriveSubKeysFromMasterRaw(masterRaw);
  masterRaw.fill(0);

  const { photos, metas } = await dumpAllDecrypted(oldKeys);

  const [aesKey, hmacKey] = await Promise.all([
    generateAesKey(false),
    generateHmacKey(false),
  ]);
  const newKeys = { mode: 'auto', aesKey, hmacKey };

  await reencryptAllUnderKeys(photos, metas, newKeys);
  await idbPut(STORE_KEYS, { id: 'device_keys', aesKey, hmacKey });
  await idbPut(STORE_KEYS, {
    id: 'vault_config',
    mode: 'auto',
    createdAt: Date.now(),
    algorithm: 'AES-256-GCM',
    keyBlinding: 'HMAC-SHA-256',
  });
  await sessionRemove(SESSION_MASTER_KEY);
  cachedKeys = newKeys;
  return getVaultStatus();
}

/**
 * Crypto-shred: permanently destroys all encryption keys, session secrets, and ciphertexts.
 */
export async function cryptoShredAllData() {
  cachedKeys = null;
  await sessionRemove(SESSION_MASTER_KEY);
  await Promise.all([
    idbClear(STORE_PHOTOS),
    idbClear(STORE_META),
    idbClear(STORE_KEYS),
  ]);
  // Re-initialize fresh auto keys so extension stays ready
  await initializeAutoVault();
}

// ─────────────────────────────────────────────────────────────
// Encrypted Photo CRUD API
// ─────────────────────────────────────────────────────────────

export async function putPhoto(photo) {
  const keys = await requireActiveKeys();
  const k = await blindKey(keys.hmacKey, 'photo', photo.id);
  const env = await encryptRecord(keys.aesKey, `${STORE_PHOTOS}:${k}`, photo);
  await idbPut(STORE_PHOTOS, { k, ...env });
}

export async function putPhotosBatch(photos) {
  if (!photos || photos.length === 0) return;
  const keys = await requireActiveKeys();
  // Encrypt all records in parallel BEFORE opening IDB transaction (prevents auto-commit issues)
  const encryptedRows = await Promise.all(
    photos.map(async (photo) => {
      const k = await blindKey(keys.hmacKey, 'photo', photo.id);
      const env = await encryptRecord(keys.aesKey, `${STORE_PHOTOS}:${k}`, photo);
      return { k, ...env };
    })
  );
  await idbPutBatch(STORE_PHOTOS, encryptedRows);
}

export async function getPhoto(id) {
  const keys = await requireActiveKeys();
  const k = await blindKey(keys.hmacKey, 'photo', id);
  const row = await idbGet(STORE_PHOTOS, k);
  if (!row) return null;
  return decryptRecord(keys.aesKey, `${STORE_PHOTOS}:${k}`, row);
}

export async function getAllPhotos() {
  const keys = await requireActiveKeys();
  const rows = await idbGetAll(STORE_PHOTOS);
  if (rows.length === 0) return [];

  // Decrypt in chunks of 100 for smooth responsiveness on 15,000+ photos
  const results = [];
  const CHUNK = 100;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const slice = rows.slice(i, i + CHUNK);
    const decrypted = await Promise.all(
      slice.map(async (row) => {
        try {
          return await decryptRecord(keys.aesKey, `${STORE_PHOTOS}:${row.k}`, row);
        } catch {
          return null;
        }
      })
    );
    for (const item of decrypted) {
      if (item) results.push(item);
    }
  }
  return results;
}

export async function getAllPhotoIds() {
  const photos = await getAllPhotos();
  return new Set(photos.map((p) => p.id));
}

export async function getPhotoStats() {
  const status = await getVaultStatus();
  if (status.locked) {
    const rows = await idbGetAll(STORE_PHOTOS);
    return {
      total: rows.length,
      active: 0,
      trashed: 0,
      videos: 0,
      enriched: 0,
      locked: true,
    };
  }

  const photos = await getAllPhotos();
  let total = photos.length;
  let active = 0;
  let trashed = 0;
  let videos = 0;
  let enriched = 0;
  for (const p of photos) {
    if (p.isVideo) videos++;
    if (p.status === 'trashed') trashed++;
    else active++;
    if (p.origWidth && p.origHeight) enriched++;
  }
  return { total, active, trashed, videos, enriched, locked: false };
}

export async function updatePhotoFields(id, fields) {
  const existing = await getPhoto(id);
  if (!existing) return;
  await putPhoto({ ...existing, ...fields });
}

export async function clearAllPhotos() {
  await idbClear(STORE_PHOTOS);
}

// ─────────────────────────────────────────────────────────────
// Encrypted Metadata API
// ─────────────────────────────────────────────────────────────

export async function getMeta(key, defaultValue = null) {
  const status = await getVaultStatus();
  if (status.locked) return defaultValue;
  const keys = await requireActiveKeys();
  const k = await blindKey(keys.hmacKey, 'meta', key);
  const row = await idbGet(STORE_META, k);
  if (!row) return defaultValue;
  try {
    const obj = await decryptRecord(keys.aesKey, `${STORE_META}:${k}`, row);
    return obj ? obj.value : defaultValue;
  } catch {
    return defaultValue;
  }
}

export async function setMeta(key, value) {
  const keys = await requireActiveKeys();
  const k = await blindKey(keys.hmacKey, 'meta', key);
  const env = await encryptRecord(keys.aesKey, `${STORE_META}:${k}`, { key, value });
  await idbPut(STORE_META, { k, ...env });
}
