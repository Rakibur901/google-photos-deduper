import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
} from '../src/lib/crypto.js';

import {
  isValidPhotoId,
  isTrustedGooglePhotosUrl,
  isTrustedGoogleThumbUrl,
  sanitizeCsvCell,
} from '../src/lib/url-utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// ─────────────────────────────────────────────────────────────
// 1. Web Crypto AES-256-GCM, HMAC-SHA-256 & PBKDF2 Vault Tests
// ─────────────────────────────────────────────────────────────

test('AES-256-GCM round-trips photo records with Uint8Array fields and uses unique IVs', async () => {
  const key = await generateAesKey(false);
  assert.equal(key.extractable, false, 'Auto AES key must be non-extractable');

  const payload = {
    id: 'AF1QipSecretPhoto123456',
    url: 'https://photos.google.com/photo/AF1QipSecretPhoto123456',
    rgb16: new Uint8Array([10, 20, 30, 255, 0, 128]),
    luma16: new Uint8Array([42, 99, 180]),
    takenAt: 1765000000000,
  };

  const aad = 'enc_photos:deadbeef';
  const env1 = await encryptRecord(key, aad, payload);
  const env2 = await encryptRecord(key, aad, payload);

  // Fresh random 96-bit IV every time => different ciphertext for same plaintext
  assert.equal(env1.iv.length, 12);
  assert.notDeepEqual(env1.iv, env2.iv);
  assert.notDeepEqual(env1.ct, env2.ct);

  // Plaintext photo ID must NOT appear inside ciphertext bytes
  const ctText = Buffer.from(env1.ct).toString('latin1');
  assert.equal(ctText.includes('AF1QipSecretPhoto123456'), false);

  const decrypted = await decryptRecord(key, aad, env1);
  assert.equal(decrypted.id, payload.id);
  assert.equal(decrypted.url, payload.url);
  assert.ok(decrypted.rgb16 instanceof Uint8Array);
  assert.deepEqual(Array.from(decrypted.rgb16), Array.from(payload.rgb16));
  assert.deepEqual(Array.from(decrypted.luma16), Array.from(payload.luma16));
});

test('AES-256-GCM rejects tampered ciphertext or mismatched AAD', async () => {
  const key = await generateAesKey(false);
  const env = await encryptRecord(key, 'enc_photos:keyA', { secret: 'private' });

  // Wrong AAD (record-swapping attack)
  await assert.rejects(() => decryptRecord(key, 'enc_photos:keyB', env));

  // Flip 1 bit in ciphertext
  const tampered = {
    ...env,
    ct: new Uint8Array(env.ct),
  };
  tampered.ct[0] ^= 0x01;
  await assert.rejects(() => decryptRecord(key, 'enc_photos:keyA', tampered));
});

test('PBKDF2-SHA256 (310k iterations) master key wrapping rejects wrong or short passphrases', async () => {
  assert.ok(PBKDF2_ITERATIONS >= 310_000);
  const master = randomBytes(32);

  await assert.rejects(() => wrapMasterSecretWithPassphrase(master, 'short'));

  const envelope = await wrapMasterSecretWithPassphrase(master, 'CorrectHorseBatteryStaple!99');
  assert.equal(envelope.kdf, 'PBKDF2-SHA256');
  assert.equal(envelope.iterations, 310_000);

  const unwrapped = await unwrapMasterSecretWithPassphrase(envelope, 'CorrectHorseBatteryStaple!99');
  assert.deepEqual(Array.from(unwrapped), Array.from(master));

  await assert.rejects(
    () => unwrapMasterSecretWithPassphrase(envelope, 'WrongPassphrase1234'),
    /Incorrect passphrase/
  );

  // Derived subkeys must be strictly non-extractable
  const { aesKey, hmacKey } = await deriveSubKeysFromMasterRaw(unwrapped);
  assert.equal(aesKey.extractable, false);
  assert.equal(hmacKey.extractable, false);
});

test('HMAC-SHA-256 key blinding hides raw Google Photos IDs', async () => {
  const hmacKey = await generateHmacKey(false);
  assert.equal(hmacKey.extractable, false);

  const rawId = 'AF1QipPrivateID_999999';
  const k1 = await blindKey(hmacKey, 'photo', rawId);
  const k2 = await blindKey(hmacKey, 'photo', rawId);
  const kMeta = await blindKey(hmacKey, 'meta', rawId);

  assert.equal(k1, k2);
  assert.notEqual(k1, kMeta);
  assert.match(k1, /^[0-9a-f]{64}$/);
  assert.equal(k1.includes(rawId), false);
});

// ─────────────────────────────────────────────────────────────
// 2. Security Allowlist & Injection Protection Tests
// ─────────────────────────────────────────────────────────────

test('URL & ID validators reject spoofing, HTTP, javascript:, and traversal attempts', () => {
  assert.equal(isValidPhotoId('AF1QipN1234567890_abc-XYZ'), true);
  assert.equal(isValidPhotoId('../etc/passwd'), false);
  assert.equal(isValidPhotoId('short'), false);

  assert.equal(isTrustedGooglePhotosUrl('https://photos.google.com/photo/AF1QipN1234567890'), true);
  assert.equal(isTrustedGooglePhotosUrl('https://photos.google.com/u/1/photo/AF1QipN1234567890'), true);
  assert.equal(isTrustedGooglePhotosUrl('http://photos.google.com/photo/AF1QipN1234567890'), false);
  assert.equal(isTrustedGooglePhotosUrl('https://photos.google.com.evil.com/photo/AF1QipN1234567890'), false);
  assert.equal(isTrustedGooglePhotosUrl('javascript:alert(1)'), false);
  assert.equal(isTrustedGooglePhotosUrl('https://photos.google.com/settings'), false);

  assert.equal(isTrustedGoogleThumbUrl('https://lh3.googleusercontent.com/pw/AP1GczM12345=w160-h160-no'), true);
  assert.equal(isTrustedGoogleThumbUrl('https://photos.fife.usercontent.google.com/pw/AP1GczM12345=w280-h210-s-no-gm?authuser=0'), true);
  assert.equal(isTrustedGoogleThumbUrl('http://photos.fife.usercontent.google.com/pw/AP1GczM12345'), false);
  assert.equal(isTrustedGoogleThumbUrl('https://photos.fife.usercontent.google.com.attacker.tld/pw/12345'), false);
  assert.equal(isTrustedGoogleThumbUrl('http://lh3.googleusercontent.com/pw/AP1GczM12345'), false);
  assert.equal(isTrustedGoogleThumbUrl('https://lh3.googleusercontent.com.attacker.tld/pw/12345'), false);
  assert.equal(isTrustedGoogleThumbUrl('https://evil.example.com/img.jpg'), false);
});

test('sanitizeCsvCell neutralizes spreadsheet formula injection', () => {
  assert.equal(sanitizeCsvCell('=CMD|"/C calc"!A0'), '"\'=CMD|""/C calc""!A0"');
  assert.equal(sanitizeCsvCell('+1+2'), '"\'+1+2"');
  assert.equal(sanitizeCsvCell('-2+3'), '"\'-2+3"');
  assert.equal(sanitizeCsvCell('@SUM(A1:A2)'), '"\'@SUM(A1:A2)"');
  assert.equal(sanitizeCsvCell('Dec 12, 2025'), '"Dec 12, 2025"');
});

// ─────────────────────────────────────────────────────────────
// 3. Static Security & Zero-XSS Audit
// ─────────────────────────────────────────────────────────────

test('static security audit: zero eval, zero inline styles/scripts in HTML, zero dynamic innerHTML in UI', () => {
  const htmlFiles = ['src/popup.html', 'src/dashboard.html'];
  for (const rel of htmlFiles) {
    const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(/\son[a-z]+\s*=/i.test(html), false, `${rel} must not contain inline event handlers`);
    assert.equal(/\sstyle\s*=/i.test(html), false, `${rel} must not contain inline style attributes`);
    assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, `${rel} must not contain inline <script>`);
  }

  const jsFiles = [
    'src/background.js',
    'src/dashboard.js',
    'src/popup.js',
    'src/content.js',
    'src/lib/crypto.js',
    'src/lib/db.js',
    'src/lib/browser-api.js',
    'src/lib/url-utils.js',
    'src/lib/similarity.js',
    'src/lib/clustering.js',
  ];
  for (const rel of jsFiles) {
    const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(/\beval\s*\(/.test(code), false, `${rel} must not use eval()`);
    assert.equal(/\bnew\s+Function\s*\(/.test(code), false, `${rel} must not use new Function()`);
    assert.equal(/document\.write\s*\(/.test(code), false, `${rel} must not use document.write()`);
  }

  // Dashboard and Popup must have ZERO innerHTML assignments
  for (const rel of ['src/dashboard.js', 'src/popup.js']) {
    const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(/\.innerHTML\s*=/.test(code), false, `${rel} must not assign .innerHTML`);
  }
});

// ─────────────────────────────────────────────────────────────
// 4. Cross-Browser Distribution Verification
// ─────────────────────────────────────────────────────────────

test('cross-browser builds (chromium, firefox, safari) are valid MV3 with strict CSP', () => {
  const targets = ['chromium', 'firefox', 'safari'];
  for (const target of targets) {
    const dir = path.join(ROOT, 'dist', target);
    const manifestPath = path.join(dir, 'manifest.json');
    assert.ok(fs.existsSync(manifestPath), `Missing dist/${target}/manifest.json`);

    const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(m.manifest_version, 3);
    assert.ok(m.content_security_policy?.extension_pages.includes("script-src 'self'"));
    assert.ok(m.content_security_policy?.extension_pages.includes("object-src 'none'"));
    assert.ok(fs.existsSync(path.join(dir, 'src/background.js')));
    assert.ok(fs.existsSync(path.join(dir, 'src/lib/crypto.js')));
    assert.ok(fs.existsSync(path.join(dir, 'src/lib/browser-api.js')));
    assert.ok(fs.existsSync(path.join(dir, 'icons/icon128.png')));

    if (target === 'chromium') {
      assert.equal(m.background.service_worker, 'src/background.js');
      assert.equal(m.background.scripts, undefined);
    } else if (target === 'firefox') {
      assert.deepEqual(m.background.scripts, ['src/background.js']);
      assert.equal(m.background.service_worker, undefined);
      assert.ok(m.browser_specific_settings?.gecko?.id);
      assert.deepEqual(m.browser_specific_settings?.gecko?.data_collection_permissions?.required, ['none']);
    } else if (target === 'safari') {
      assert.equal(m.background.service_worker, 'src/background.js');
      assert.equal(m.background.persistent, false);
      assert.equal(m.permissions.includes('unlimitedStorage'), false);
      assert.ok(m.browser_specific_settings?.['safari-web-extension']?.strict_min_version);
    }
  }
});
