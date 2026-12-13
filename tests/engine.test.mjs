import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  extractPhotoId,
  buildCanonicalPhotoUrl,
  extractAccountPrefix,
  stripThumbParams,
  buildThumbUrl,
  parseAriaLabel,
} from '../src/lib/url-utils.js';

import {
  computeSignatureFromRGBA,
  computeVisualSimilarity,
  hammingDistanceHex64,
} from '../src/lib/similarity.js';

import { findDuplicateGroups, chooseKeepPhoto } from '../src/lib/clustering.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// Helper: synthesize deterministic rich RGBA image (gradients + waves + shapes)
function makeSyntheticImage(w, h, seed = 1, options = {}) {
  const {
    noiseAmp = 0,
    brightnessShift = 0,
    swapRedGreen = false,
    cropRightPct = 0,
  } = options;

  const rgba = new Uint8Array(w * h * 4);
  let rng = seed * 2654435761 >>> 0;
  const nextRand = () => {
    rng = (1664525 * rng + 1013904223) >>> 0;
    return (rng / 4294967296) * 2 - 1; // -1..1
  };

  const effW = Math.max(1, Math.round(w * (1 - cropRightPct)));
  for (let y = 0; y < h; y++) {
    const ny = y / h;
    for (let x = 0; x < w; x++) {
      const nx = (x / w) * (effW / w);
      const wave1 = Math.sin(nx * Math.PI * (2 + (seed % 5)) + seed * 1.7);
      const wave2 = Math.cos(ny * Math.PI * (2 + ((seed * 3) % 5)) + seed * 0.9);
      const radial = Math.sin(Math.hypot(nx - 0.4, ny - 0.6) * (6 + (seed % 4)));

      let r = 128 + 55 * wave1 + 35 * radial + 20 * nx;
      let g = 120 + 50 * wave2 - 25 * wave1 + 30 * ny;
      let b = 135 - 45 * radial + 40 * wave2;

      if (swapRedGreen) {
        const tmp = r;
        r = g;
        g = tmp;
      }

      if (brightnessShift !== 0) {
        r += brightnessShift;
        g += brightnessShift;
        b += brightnessShift;
      }

      if (noiseAmp > 0) {
        r += nextRand() * noiseAmp;
        g += nextRand() * noiseAmp;
        b += nextRand() * noiseAmp;
      }

      const idx = (y * w + x) * 4;
      rgba[idx] = Math.max(0, Math.min(255, Math.round(r)));
      rgba[idx + 1] = Math.max(0, Math.min(255, Math.round(g)));
      rgba[idx + 2] = Math.max(0, Math.min(255, Math.round(b)));
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

// ─────────────────────────────────────────────────────────────
// 1. URL & Aria-Label Utilities
// ─────────────────────────────────────────────────────────────

test('extractPhotoId and canonical URL handling', () => {
  assert.equal(
    extractPhotoId('https://photos.google.com/photo/AF1QipN1234567890_abcd'),
    'AF1QipN1234567890_abcd'
  );
  assert.equal(
    extractPhotoId('/u/2/album/AF1QipALBUM1234/photo/AF1QipPHOTO987654321'),
    'AF1QipPHOTO987654321'
  );
  assert.equal(extractPhotoId('/albums'), null);

  assert.equal(extractAccountPrefix('https://photos.google.com/u/1/photos'), '/u/1');
  assert.equal(extractAccountPrefix('https://photos.google.com/'), '');
  assert.equal(
    buildCanonicalPhotoUrl('AF1QipXYZ123456', '/u/1'),
    'https://photos.google.com/u/1/photo/AF1QipXYZ123456'
  );
});

test('stripThumbParams and buildThumbUrl normalize lh3 URLs and preserve ?authuser=N', () => {
  const raw = 'url("https://lh3.googleusercontent.com/pw/AP1GczM12345abcde=w240-h180-p-k-no")';
  const base = stripThumbParams(raw);
  assert.equal(base, 'https://lh3.googleusercontent.com/pw/AP1GczM12345abcde');
  assert.equal(buildThumbUrl(base, 'hash'), `${base}=w256-h256-no`);
  assert.equal(buildThumbUrl(base, 'hash_gm'), `${base}=w256-h256-s-no-gm`);
  assert.equal(buildThumbUrl(base, 'full'), `${base}=w0-h0`);

  const multiAcct = 'https://lh3.googleusercontent.com/pw/AP1GczM12345abcde=w300-h200-s-no-gm?authuser=2';
  const baseMulti = stripThumbParams(multiAcct);
  assert.equal(baseMulti, 'https://lh3.googleusercontent.com/pw/AP1GczM12345abcde?authuser=2');
  assert.equal(
    buildThumbUrl(baseMulti, 'hash'),
    'https://lh3.googleusercontent.com/pw/AP1GczM12345abcde=w256-h256-no?authuser=2'
  );
});

test('parseAriaLabel extracts video flag and timestamp accurately', () => {
  const photo = parseAriaLabel('Photo - Portrait - Dec 12, 2025, 4:32:10\u202fPM');
  assert.equal(photo.isVideo, false);
  assert.equal(photo.mediaType, 'photo');
  assert.ok(photo.takenAt > 0);
  assert.equal(new Date(photo.takenAt).getFullYear(), 2025);

  const video = parseAriaLabel('Video - Landscape - May 3, 2024, 10:15 AM');
  assert.equal(video.isVideo, true);
  assert.equal(video.mediaType, 'video');
  assert.ok(video.takenAt > 0);
});

// ─────────────────────────────────────────────────────────────
// 2. Visual Similarity Calibration (95% – 100%)
// ─────────────────────────────────────────────────────────────

test('identical images score exactly 100.0%', () => {
  const img = makeSyntheticImage(64, 48, 42);
  const sigA = computeSignatureFromRGBA(img, 64, 48);
  const sigB = computeSignatureFromRGBA(img, 64, 48);
  assert.equal(hammingDistanceHex64(sigA.dhash, sigB.dhash), 0);
  assert.equal(hammingDistanceHex64(sigA.phash, sigB.phash), 0);
  assert.equal(computeVisualSimilarity(sigA, sigB), 100.0);
});

test('recompressed / resized copy of same photo scores 95–100%', () => {
  const orig = makeSyntheticImage(64, 48, 17);
  const compressedResized = makeSyntheticImage(48, 36, 17, { noiseAmp: 6 });
  const sigA = computeSignatureFromRGBA(orig, 64, 48);
  const sigB = computeSignatureFromRGBA(compressedResized, 48, 36);
  const sim = computeVisualSimilarity(sigA, sigB);
  assert.ok(sim >= 95.0 && sim <= 100.0, `Expected 95–100%, got ${sim}%`);
});

test('color-swapped image is rejected below 95%', () => {
  const orig = makeSyntheticImage(64, 48, 17);
  const swapped = makeSyntheticImage(64, 48, 17, { swapRedGreen: true });
  const sigA = computeSignatureFromRGBA(orig, 64, 48);
  const sigB = computeSignatureFromRGBA(swapped, 64, 48);
  const sim = computeVisualSimilarity(sigA, sigB);
  assert.ok(sim < 95.0, `Color-swapped image should score < 95%, got ${sim}%`);
});

test('portrait vs landscape aspect mismatch is rejected well below 95%', () => {
  const land = makeSyntheticImage(64, 40, 17);
  const port = makeSyntheticImage(40, 64, 17);
  const sigA = computeSignatureFromRGBA(land, 64, 40);
  const sigB = computeSignatureFromRGBA(port, 40, 64);
  const sim = computeVisualSimilarity(sigA, sigB);
  assert.ok(sim < 70.0, `Portrait vs landscape should score < 70%, got ${sim}%`);
});

test('distinct scenes score well below 85%', () => {
  const imgA = makeSyntheticImage(64, 48, 3);
  const imgB = makeSyntheticImage(64, 48, 99);
  const sigA = computeSignatureFromRGBA(imgA, 64, 48);
  const sigB = computeSignatureFromRGBA(imgB, 64, 48);
  const sim = computeVisualSimilarity(sigA, sigB);
  assert.ok(sim < 85.0, `Distinct images should score < 85%, got ${sim}%`);
});

test('unstacked handheld burst shots (4% camera shift + HDR exposure change) score >= 95% and cluster in large libraries', () => {
  function makeBurstScene(w, h, shiftX = 0, shiftY = 0, bright = 0) {
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const u = x / w + shiftX;
        const v = y / h + shiftY;
        let r = v < 0.45 ? 120 + 80 * v : 90;
        let g = v < 0.45 ? 170 + 50 * v : 130;
        let b = v < 0.45 ? 240 : 75;
        if (u > 0.15 && u < 0.42 && v > 0.25 && v < 0.80) { r = 55; g = 58; b = 68; }
        if (u > 0.55 && u < 0.68 && v > 0.38 && v < 0.85) { r = 210; g = 60; b = 55; }
        const i = (y * w + x) * 4;
        rgba[i] = Math.max(0, Math.min(255, Math.round(r + bright)));
        rgba[i + 1] = Math.max(0, Math.min(255, Math.round(g + bright)));
        rgba[i + 2] = Math.max(0, Math.min(255, Math.round(b + bright)));
        rgba[i + 3] = 255;
      }
    }
    return rgba;
  }

  const sig1 = computeSignatureFromRGBA(makeBurstScene(160, 120, 0, 0, 0), 160, 120);
  const sig2 = computeSignatureFromRGBA(makeBurstScene(160, 120, 0.04, 0.02, 12), 160, 120);
  const sim = computeVisualSimilarity(sig1, sig2);
  assert.ok(sim >= 95.0, `Expected 4% shifted burst shot to score >= 95%, got ${sim}%`);

  // Verify chronological window catches it even in a >500 photo library
  const items = [];
  for (let i = 0; i < 600; i++) {
    const rgb16 = new Uint8Array(768);
    const luma16 = new Uint8Array(256);
    for (let k = 0; k < 256; k++) {
      const v = (i * 37 + k * 19) & 0xff;
      rgb16[k * 3] = v;
      rgb16[k * 3 + 1] = (v * 3 + i) & 0xff;
      rgb16[k * 3 + 2] = (v * 7 + k) & 0xff;
      luma16[k] = v;
    }
    items.push({
      id: `filler_${i}`,
      url: `https://photos.google.com/photo/filler_${i}`,
      dhash: i.toString(16).padStart(16, '0'),
      phash: (i * 17).toString(16).padStart(16, '0'),
      rgb16,
      luma16,
      aspect: 1.333,
      isVideo: false,
      status: 'active',
      takenAt: 1700000000000 + i * 60000,
      scanIndex: i,
    });
  }
  items.push(
    {
      id: 'burst_shot_A',
      url: 'https://photos.google.com/photo/burst_shot_A',
      ...sig1,
      isVideo: false,
      status: 'active',
      takenAt: 1750000001000,
      scanIndex: 601,
    },
    {
      id: 'burst_shot_B',
      url: 'https://photos.google.com/photo/burst_shot_B',
      ...sig2,
      isVideo: false,
      status: 'active',
      takenAt: 1750000002000,
      scanIndex: 602,
    }
  );

  const clustered = findDuplicateGroups(items, { threshold: 95, keepRule: 'highest_res' });
  const burstGroup = clustered.groups.find((g) => g.photos.some((p) => p.id === 'burst_shot_A'));
  assert.ok(burstGroup, 'Burst shot group must be detected at 95% threshold');
  assert.equal(burstGroup.count, 2);
});

// ─────────────────────────────────────────────────────────────
// 3. Keep-Rule Engine
// ─────────────────────────────────────────────────────────────

test('chooseKeepPhoto respects highest_res -> bytes -> oldest tie-breakers', () => {
  const photos = [
    { id: 'low_res_old', origWidth: 1200, origHeight: 900, origBytes: 400_000, takenAt: 1000 },
    { id: 'hi_res_small_bytes', origWidth: 4000, origHeight: 3000, origBytes: 2_000_000, takenAt: 1500 },
    { id: 'hi_res_large_new', origWidth: 4000, origHeight: 3000, origBytes: 3_500_000, takenAt: 3000 },
    { id: 'hi_res_large_old', origWidth: 4000, origHeight: 3000, origBytes: 3_500_000, takenAt: 2000 },
  ];

  assert.equal(chooseKeepPhoto(photos, 'highest_res'), 'hi_res_large_old');
  assert.equal(chooseKeepPhoto(photos, 'oldest'), 'low_res_old');
  assert.equal(chooseKeepPhoto(photos, 'newest'), 'hi_res_large_new');
  assert.equal(chooseKeepPhoto(photos, 'manual'), null);
});

// ─────────────────────────────────────────────────────────────
// 4. Scalable MIH Clustering Benchmark (3,000 Photos)
// ─────────────────────────────────────────────────────────────

test('MIH clustering finds injected 95–100% duplicate clusters accurately and quickly across 3,000 photos', () => {
  const library = [];
  let rng = 123456789;
  const randHexByte = () => {
    rng = (1664525 * rng + 1013904223) >>> 0;
    return ((rng >>> 24) & 0xff).toString(16).padStart(2, '0');
  };
  const randomHex64 = () => {
    let h = '';
    for (let i = 0; i < 8; i++) h += randHexByte();
    return h;
  };

  // Generate 2,970 distinct random background photos
  for (let i = 0; i < 2970; i++) {
    const rgb16 = new Uint8Array(768);
    const luma16 = new Uint8Array(256);
    for (let k = 0; k < 256; k++) {
      rng = (1664525 * rng + 1013904223) >>> 0;
      const v = (rng >>> 24) & 0xff;
      rgb16[k * 3] = v;
      rgb16[k * 3 + 1] = (v * 7 + i) & 0xff;
      rgb16[k * 3 + 2] = (v * 13 + k) & 0xff;
      luma16[k] = v;
    }
    library.push({
      id: `bg_${i}`,
      url: `https://photos.google.com/photo/bg_${i}`,
      dhash: randomHex64(),
      phash: randomHex64(),
      rgb16,
      luma16,
      aspect: 1.333,
      isVideo: false,
      status: 'active',
      takenAt: 1700000000000 + i * 1000,
      scanIndex: i,
    });
  }

  // Inject 10 real duplicate groups (3 copies each = 30 photos: 1 original + 1 exact + 1 noisy 96-99%)
  for (let g = 0; g < 10; g++) {
    const seed = 500 + g * 19;
    const baseImg = makeSyntheticImage(64, 48, seed);
    const exactSig = computeSignatureFromRGBA(baseImg, 64, 48);
    const noisyImg = makeSyntheticImage(48, 36, seed, { noiseAmp: 5 });
    const noisySig = computeSignatureFromRGBA(noisyImg, 48, 36);

    library.push(
      {
        id: `dup_${g}_hi`,
        url: `https://photos.google.com/photo/dup_${g}_hi`,
        ...exactSig,
        origWidth: 4032,
        origHeight: 3024,
        origBytes: 3_200_000,
        isVideo: false,
        status: 'active',
        takenAt: 1710000000000 + g * 10000,
        scanIndex: 3000 + g * 3,
      },
      {
        id: `dup_${g}_exact_low`,
        url: `https://photos.google.com/photo/dup_${g}_exact_low`,
        ...exactSig,
        origWidth: 1600,
        origHeight: 1200,
        origBytes: 600_000,
        isVideo: false,
        status: 'active',
        takenAt: 1710000005000 + g * 10000,
        scanIndex: 3000 + g * 3 + 1,
      },
      {
        id: `dup_${g}_noisy`,
        url: `https://photos.google.com/photo/dup_${g}_noisy`,
        ...noisySig,
        origWidth: 1280,
        origHeight: 960,
        origBytes: 420_000,
        isVideo: false,
        status: 'active',
        takenAt: 1710000009000 + g * 10000,
        scanIndex: 3000 + g * 3 + 2,
      }
    );
  }

  const res = findDuplicateGroups(library, { threshold: 95, keepRule: 'highest_res' });
  assert.equal(res.groups.length, 10, `Expected 10 duplicate groups, found ${res.groups.length}`);
  assert.equal(res.stats.duplicatePhotoCount, 20);
  assert.ok(res.stats.elapsedMs < 2500, `Expected fast clustering (<2500ms), took ${res.stats.elapsedMs}ms`);

  for (const grp of res.groups) {
    assert.equal(grp.count, 3);
    assert.ok(grp.keepId.endsWith('_hi'), `Expected highest-res photo kept, got ${grp.keepId}`);
  }
});

// ─────────────────────────────────────────────────────────────
// 5. Chrome Extension Manifest & Asset Integrity
// ─────────────────────────────────────────────────────────────

test('manifest.json is valid MV3 and all referenced files exist', () => {
  const manifestPath = path.join(ROOT, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  assert.ok(fs.existsSync(path.join(ROOT, manifest.background.service_worker)));
  assert.ok(fs.existsSync(path.join(ROOT, manifest.action.default_popup)));

  for (const iconPath of Object.values(manifest.icons)) {
    const full = path.join(ROOT, iconPath);
    assert.ok(fs.existsSync(full), `Missing icon: ${iconPath}`);
    const bytes = fs.readFileSync(full);
    assert.deepEqual(bytes.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]), `${iconPath} must be valid PNG`);
  }

  for (const cs of manifest.content_scripts) {
    for (const jsFile of cs.js || []) {
      assert.ok(fs.existsSync(path.join(ROOT, jsFile)), `Missing content script: ${jsFile}`);
    }
    for (const cssFile of cs.css || []) {
      assert.ok(fs.existsSync(path.join(ROOT, cssFile)), `Missing content css: ${cssFile}`);
    }
  }
});
