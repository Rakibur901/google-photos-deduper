/**
 * Visual Similarity & Perceptual Fingerprinting Engine (v1.2 — Shift & Exposure Resilient)
 *
 * Computes a compact, high-accuracy visual signature (~1.1 KB per photo):
 *  - 64-bit dHash (difference hash on 9x8 luma grid)
 *  - 64-bit pHash (2D DCT perceptual hash on 32x32 luma grid, top-left 8x8 low-freq coeffs)
 *  - 16x16 RGB color grid (768 bytes)
 *  - 16x16 luminance grid (256 bytes) — also derives 64-bit aHash on demand!
 *  - Aspect ratio (width / height)
 *
 * Pairwise verification produces a calibrated 0..100% visual similarity score:
 *  - 3x3 micro-shift alignment (dx, dy in {-1, 0, +1} on 16x16 grid ≈ ±6% camera-shake tolerance)
 *  - Exposure-normalized RGB color fidelity (tolerates slight smartphone HDR/brightness shift,
 *    while strictly rejecting color swaps, B&W filters, and different scenes)
 *  - Multi-block Structural Similarity (SSIM) on luminance
 *  - Perceptual hash agreement (dHash + pHash + aHash)
 *  - Aspect ratio consistency gate
 */

const DCT_N = 32;
const DCT_K = 8;
const COS_TABLE = new Float64Array(DCT_K * DCT_N);
for (let k = 0; k < DCT_K; k++) {
  for (let n = 0; n < DCT_N; n++) {
    COS_TABLE[k * DCT_N + n] = Math.cos(((2 * n + 1) * k * Math.PI) / (2 * DCT_N));
  }
}

const POPCOUNT8 = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let x = i;
  let c = 0;
  while (x) {
    c += x & 1;
    x >>= 1;
  }
  POPCOUNT8[i] = c;
}

export function rgbaToLuma(rgba, width, height) {
  const len = width * height;
  const luma = new Uint8Array(len);
  for (let i = 0, p = 0; i < len; i++, p += 4) {
    luma[i] = Math.round(0.2126 * rgba[p] + 0.7152 * rgba[p + 1] + 0.0722 * rgba[p + 2]);
  }
  return luma;
}

export function downsampleRGBA(srcRgba, srcW, srcH, dstW, dstH) {
  const dst = new Uint8Array(dstW * dstH * 4);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;

  for (let y = 0; y < dstH; y++) {
    const y0 = y * scaleY;
    const y1 = Math.min(srcH, (y + 1) * scaleY);
    const iy0 = Math.floor(y0);
    const iy1 = Math.min(srcH - 1, Math.ceil(y1) - 1);

    for (let x = 0; x < dstW; x++) {
      const x0 = x * scaleX;
      const x1 = Math.min(srcW, (x + 1) * scaleX);
      const ix0 = Math.floor(x0);
      const ix1 = Math.min(srcW - 1, Math.ceil(x1) - 1);

      let r = 0, g = 0, b = 0, a = 0, weightSum = 0;

      for (let sy = iy0; sy <= iy1; sy++) {
        const wy = Math.min(sy + 1, y1) - Math.max(sy, y0);
        if (wy <= 0) continue;
        const rowOff = sy * srcW;
        for (let sx = ix0; sx <= ix1; sx++) {
          const wx = Math.min(sx + 1, x1) - Math.max(sx, x0);
          if (wx <= 0) continue;
          const w = wx * wy;
          const idx = (rowOff + sx) * 4;
          r += srcRgba[idx] * w;
          g += srcRgba[idx + 1] * w;
          b += srcRgba[idx + 2] * w;
          a += srcRgba[idx + 3] * w;
          weightSum += w;
        }
      }

      const dstIdx = (y * dstW + x) * 4;
      if (weightSum > 0) {
        dst[dstIdx] = Math.round(r / weightSum);
        dst[dstIdx + 1] = Math.round(g / weightSum);
        dst[dstIdx + 2] = Math.round(b / weightSum);
        dst[dstIdx + 3] = Math.round(a / weightSum);
      }
    }
  }
  return dst;
}

export function bitsToHex64(bits) {
  let hex = '';
  for (let i = 0; i < 64; i += 4) {
    const nibble =
      ((bits[i] ? 1 : 0) << 3) |
      ((bits[i + 1] ? 1 : 0) << 2) |
      ((bits[i + 2] ? 1 : 0) << 1) |
      (bits[i + 3] ? 1 : 0);
    hex += nibble.toString(16);
  }
  return hex;
}

export function hex64ToBands4(hex) {
  return [
    parseInt(hex.slice(0, 4), 16) & 0xffff,
    parseInt(hex.slice(4, 8), 16) & 0xffff,
    parseInt(hex.slice(8, 12), 16) & 0xffff,
    parseInt(hex.slice(12, 16), 16) & 0xffff,
  ];
}

export function hammingDistanceHex64(hexA, hexB) {
  if (!hexA || !hexB || hexA.length !== 16 || hexB.length !== 16) return 64;
  let dist = 0;
  for (let i = 0; i < 16; i += 2) {
    const a = parseInt(hexA.slice(i, i + 2), 16);
    const b = parseInt(hexB.slice(i, i + 2), 16);
    dist += POPCOUNT8[a ^ b];
  }
  return dist;
}

/**
 * Derive a shift- & exposure-tolerant 64-bit aHash directly from the 16x16 luma grid.
 */
export function computeAHashFromLuma16(luma16) {
  const vals = new Float64Array(64);
  let total = 0;
  let k = 0;
  for (let y = 0; y < 8; y++) {
    const r0 = (y * 2) * 16;
    const r1 = (y * 2 + 1) * 16;
    for (let x = 0; x < 8; x++) {
      const c = x * 2;
      const avg = (luma16[r0 + c] + luma16[r0 + c + 1] + luma16[r1 + c] + luma16[r1 + c + 1]) * 0.25;
      vals[k++] = avg;
      total += avg;
    }
  }
  const mean = total / 64;
  const bits = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    bits[i] = vals[i] >= mean ? 1 : 0;
  }
  return bitsToHex64(bits);
}

export function computeDHashFromRGBA(rgba, width, height) {
  const small = downsampleRGBA(rgba, width, height, 9, 8);
  const luma = rgbaToLuma(small, 9, 8);
  const bits = new Uint8Array(64);
  let k = 0;
  for (let y = 0; y < 8; y++) {
    const row = y * 9;
    for (let x = 0; x < 8; x++) {
      bits[k++] = luma[row + x] < luma[row + x + 1] ? 1 : 0;
    }
  }
  return bitsToHex64(bits);
}

export function computePHashFromRGBA(rgba, width, height) {
  const small = downsampleRGBA(rgba, width, height, 32, 32);
  const luma = rgbaToLuma(small, 32, 32);

  const rowDct = new Float64Array(DCT_N * DCT_K);
  for (let y = 0; y < DCT_N; y++) {
    const rowOff = y * DCT_N;
    for (let u = 0; u < DCT_K; u++) {
      let sum = 0;
      const cosOff = u * DCT_N;
      for (let x = 0; x < DCT_N; x++) {
        sum += luma[rowOff + x] * COS_TABLE[cosOff + x];
      }
      rowDct[y * DCT_K + u] = sum;
    }
  }

  const coeffs = new Float64Array(64);
  for (let v = 0; v < DCT_K; v++) {
    const cosOff = v * DCT_N;
    for (let u = 0; u < DCT_K; u++) {
      let sum = 0;
      for (let y = 0; y < DCT_N; y++) {
        sum += rowDct[y * DCT_K + u] * COS_TABLE[cosOff + y];
      }
      coeffs[v * DCT_K + u] = sum;
    }
  }

  const ac = Array.from(coeffs.slice(1)).sort((a, b) => a - b);
  const median = ac[31];

  const bits = new Uint8Array(64);
  bits[0] = 0;
  for (let i = 1; i < 64; i++) {
    bits[i] = coeffs[i] > median ? 1 : 0;
  }
  return bitsToHex64(bits);
}

export function computeSignatureFromRGBA(rgba, width, height) {
  const dhash = computeDHashFromRGBA(rgba, width, height);
  const phash = computePHashFromRGBA(rgba, width, height);

  const grid16 = downsampleRGBA(rgba, width, height, 16, 16);
  const rgb16 = new Uint8Array(16 * 16 * 3);
  const luma16 = new Uint8Array(16 * 16);

  for (let i = 0, p4 = 0, p3 = 0; i < 256; i++, p4 += 4, p3 += 3) {
    const r = grid16[p4];
    const g = grid16[p4 + 1];
    const b = grid16[p4 + 2];
    rgb16[p3] = r;
    rgb16[p3 + 1] = g;
    rgb16[p3 + 2] = b;
    luma16[i] = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
  }

  const ahash = computeAHashFromLuma16(luma16);
  const aspect = height > 0 ? width / height : 1;

  return {
    dhash,
    phash,
    ahash,
    rgb16,
    luma16,
    aspect,
  };
}

/**
 * Compute shifted SSIM + exposure-resilient RGB color similarity for offset (dx, dy) in {-1, 0, +1}.
 * Uses a scalar brightness compensation clamped to ±22 so slight smartphone auto-exposure/HDR
 * shifts stay ~97–99% while true color swaps and different scenes stay low.
 */
function computeShiftedMetrics(lumaA, lumaB, rgbA, rgbB, dx, dy) {
  const xStart = dx < 0 ? -dx : 0;
  const xEnd = dx > 0 ? 16 - dx : 16;
  const yStart = dy < 0 ? -dy : 0;
  const yEnd = dy > 0 ? 16 - dy : 16;
  const w = xEnd - xStart;
  const h = yEnd - yStart;
  const count = w * h;

  // 1. Global luminance means + brightness offset
  let sumLA = 0;
  let sumLB = 0;
  for (let y = yStart; y < yEnd; y++) {
    const rowA = y * 16;
    const rowB = (y + dy) * 16 + dx;
    for (let x = xStart; x < xEnd; x++) {
      sumLA += lumaA[rowA + x];
      sumLB += lumaB[rowB + x];
    }
  }
  const meanLA = sumLA / count;
  const meanLB = sumLB / count;
  // Scalar exposure compensation clamped to [-22, +22]
  const rawDelta = meanLA - meanLB;
  const deltaL = rawDelta > 22 ? 22 : rawDelta < -22 ? -22 : rawDelta;

  // 2. Exposure-normalized RGB similarity (L1 + RMSE)
  let absDiffSum = 0;
  let sqDiffSum = 0;
  for (let y = yStart; y < yEnd; y++) {
    const rowA = y * 16;
    const rowB = (y + dy) * 16 + dx;
    for (let x = xStart; x < xEnd; x++) {
      const pA = (rowA + x) * 3;
      const pB = (rowB + x) * 3;

      const dr = (rgbA[pA] - deltaL) - rgbB[pB];
      const dg = (rgbA[pA + 1] - deltaL) - rgbB[pB + 1];
      const db = (rgbA[pA + 2] - deltaL) - rgbB[pB + 2];

      absDiffSum += (dr < 0 ? -dr : dr) + (dg < 0 ? -dg : dg) + (db < 0 ? -db : db);
      sqDiffSum += dr * dr + dg * dg + db * db;
    }
  }

  const chCount = count * 3;
  const mae = absDiffSum / (chCount * 255);
  const rmse = Math.sqrt(sqDiffSum / chCount) / 255;
  // Tiny penalty only for extreme brightness shifts beyond ±22
  const excessBright = Math.max(0, Math.abs(rawDelta) - 22) / 255;
  const colorSim = Math.max(0, Math.min(1, 1 - (0.55 * mae + 0.45 * rmse) - 0.35 * excessBright));

  // 3. Multi-block SSIM (3x3 spatial tiles over overlap region + global SSIM)
  const C1 = (0.01 * 255) ** 2;
  const C2 = (0.03 * 255) ** 2;

  const evalBoxSSIM = (bx0, bx1, by0, by1) => {
    const n = (bx1 - bx0) * (by1 - by0);
    if (n <= 0) return 1;
    let mA = 0;
    let mB = 0;
    for (let y = by0; y < by1; y++) {
      const rA = y * 16;
      const rB = (y + dy) * 16 + dx;
      for (let x = bx0; x < bx1; x++) {
        mA += lumaA[rA + x];
        mB += lumaB[rB + x];
      }
    }
    mA /= n;
    mB /= n;

    let vA = 0;
    let vB = 0;
    let cov = 0;
    for (let y = by0; y < by1; y++) {
      const rA = y * 16;
      const rB = (y + dy) * 16 + dx;
      for (let x = bx0; x < bx1; x++) {
        const da = lumaA[rA + x] - mA;
        const db = lumaB[rB + x] - mB;
        vA += da * da;
        vB += db * db;
        cov += da * db;
      }
    }
    vA /= n;
    vB /= n;
    cov /= n;

    const num = (2 * mA * mB + C1) * (2 * cov + C2);
    const den = (mA * mA + mB * mB + C1) * (vA + vB + C2);
    const s = den > 0 ? num / den : 1;
    return s < 0 ? 0 : s > 1 ? 1 : s;
  };

  let blockSum = 0;
  const grid = 3;
  for (let gy = 0; gy < grid; gy++) {
    const by0 = yStart + Math.floor((gy * h) / grid);
    const by1 = yStart + Math.floor(((gy + 1) * h) / grid);
    for (let gx = 0; gx < grid; gx++) {
      const bx0 = xStart + Math.floor((gx * w) / grid);
      const bx1 = xStart + Math.floor(((gx + 1) * w) / grid);
      blockSum += evalBoxSSIM(bx0, bx1, by0, by1);
    }
  }
  const blockSSIM = blockSum / (grid * grid);
  const globalSSIM = evalBoxSSIM(xStart, xEnd, yStart, yEnd);
  const ssim = 0.65 * blockSSIM + 0.35 * globalSSIM;

  return { ssim, colorSim };
}

/**
 * Legacy-exported unshifted SSIM helper.
 */
export function computeBlockSSIM16(lumaA, lumaB) {
  return computeShiftedMetrics(lumaA, lumaB, new Uint8Array(768), new Uint8Array(768), 0, 0).ssim;
}

/**
 * Legacy-exported unshifted RGB similarity helper.
 */
export function computeColorSimilarity16(rgbA, rgbB) {
  const len = rgbA.length;
  let absDiffSum = 0;
  let sqDiffSum = 0;
  for (let i = 0; i < len; i++) {
    const d = rgbA[i] - rgbB[i];
    absDiffSum += d < 0 ? -d : d;
    sqDiffSum += d * d;
  }
  const mae = absDiffSum / (len * 255);
  const rmse = Math.sqrt(sqDiffSum / len) / 255;
  return Math.max(0, Math.min(1, 1 - (0.55 * mae + 0.45 * rmse)));
}

const NEIGHBOR_SHIFTS = [
  [-1, 0], [1, 0], [0, -1], [0, 1],
  [-1, -1], [1, -1], [-1, 1], [1, 1],
];

/**
 * Compute calibrated visual similarity percentage (0.0 to 100.0) between two signatures.
 * Automatically aligns slight ±6% camera-shake/crop shifts for unstacked burst photos
 * while strictly rejecting color swaps, aspect mismatches, and distinct scenes.
 */
export function computeVisualSimilarity(sigA, sigB) {
  const aspA = sigA.aspect || 1;
  const aspB = sigB.aspect || 1;
  const aspRatio = Math.min(aspA, aspB) / Math.max(aspA, aspB);

  // Portrait vs landscape or heavily cropped mismatch
  if (aspRatio < 0.72) {
    return Math.round(aspRatio * 75 * 10) / 10;
  }

  // Smooth aspect factor: up to 3% crop diff => 1.0; 6% diff => ~0.985
  const aspectFactor = aspRatio >= 0.97 ? 1.0 : Math.pow(aspRatio / 0.97, 0.75);

  // Hash similarities (use best 2 of 3: dHash, pHash, aHash so one noisy hash doesn't tank score)
  const dDist = hammingDistanceHex64(sigA.dhash, sigB.dhash);
  const pDist = hammingDistanceHex64(sigA.phash, sigB.phash);
  const aHashA = sigA.ahash || computeAHashFromLuma16(sigA.luma16);
  const aHashB = sigB.ahash || computeAHashFromLuma16(sigB.luma16);
  const aDist = hammingDistanceHex64(aHashA, aHashB);

  const hashSims = [1 - dDist / 64, 1 - pDist / 64, 1 - aDist / 64].sort((a, b) => b - a);
  const hashSim = 0.55 * hashSims[0] + 0.45 * hashSims[1];

  // Unshifted check first (fast path)
  const base = computeShiftedMetrics(sigA.luma16, sigB.luma16, sigA.rgb16, sigB.rgb16, 0, 0);

  if (dDist === 0 && pDist === 0 && base.ssim > 0.9995 && base.colorSim > 0.9995 && aspRatio > 0.995) {
    return 100.0;
  }

  let bestCombined = 0.50 * base.ssim + 0.40 * base.colorSim + 0.10 * hashSim;

  // If borderline/candidate range (74%..99.2%), test 8 neighboring ±1px micro-shifts (±6% camera shake)
  if (bestCombined >= 0.74 && bestCombined < 0.992 && base.ssim >= 0.48 && base.colorSim >= 0.76) {
    for (let s = 0; s < NEIGHBOR_SHIFTS.length; s++) {
      const [dx, dy] = NEIGHBOR_SHIFTS[s];
      const m = computeShiftedMetrics(sigA.luma16, sigB.luma16, sigA.rgb16, sigB.rgb16, dx, dy);
      // Slight 0.6% shift discount so exact unshifted matches always rank strictly above shifted shots
      const shiftedScore = (0.52 * m.ssim + 0.42 * m.colorSim + 0.06 * hashSim) * 0.994;
      if (shiftedScore > bestCombined) {
        bestCombined = shiftedScore;
      }
    }
  }

  const raw = aspectFactor * bestCombined * 100;
  return Math.round(Math.max(0, Math.min(100, raw)) * 10) / 10;
}

/**
 * Cross-browser helper: decode an ImageBitmap or Blob into RGBA pixels
 * using OffscreenCanvas (Chrome/Edge/Firefox 105+/Safari 16.4+) with
 * graceful HTMLCanvasElement fallback for Firefox/Safari event pages.
 */
export async function computeSignatureFromBlob(blob) {
  const bitmap = await createImageBitmap(blob);
  try {
    const origW = bitmap.width;
    const origH = bitmap.height;
    const maxDim = 64;
    const scale = Math.min(1, maxDim / Math.max(origW, origH));
    const drawW = Math.max(9, Math.round(origW * scale));
    const drawH = Math.max(9, Math.round(origH * scale));

    let canvas;
    if (typeof OffscreenCanvas !== 'undefined') {
      canvas = new OffscreenCanvas(drawW, drawH);
    } else if (typeof document !== 'undefined') {
      canvas = document.createElement('canvas');
      canvas.width = drawW;
      canvas.height = drawH;
    } else {
      throw new Error('No Canvas implementation available in this browser context.');
    }

    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0, drawW, drawH);
    const imageData = ctx.getImageData(0, 0, drawW, drawH);

    const sig = computeSignatureFromRGBA(imageData.data, drawW, drawH);
    sig.aspect = origH > 0 ? origW / origH : 1;
    sig.thumbWidth = origW;
    sig.thumbHeight = origH;
    return sig;
  } finally {
    bitmap.close();
  }
}
