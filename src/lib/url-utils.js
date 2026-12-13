/**
 * Security-hardened utilities for validating & normalizing Google Photos URLs,
 * extracting photo IDs, rewriting lh3.googleusercontent.com thumbnail sizes
 * (preserving ?authuser=N for multi-account sessions), parsing aria-label metadata,
 * and sanitizing CSV exports.
 */

const PHOTO_ID_RE = /^[A-Za-z0-9_-]{8,160}$/;
const PHOTO_PATH_EXTRACT_RE = /(?:^|\/)photo\/([A-Za-z0-9_-]{8,160})/;
const CANONICAL_PHOTO_PATH_RE = /^(\/u\/\d+)?\/photo\/([A-Za-z0-9_-]{8,160})$/;
// Supports Google Photos FIFE CDN (*.usercontent.google.com) and legacy *.googleusercontent.com
const TRUSTED_THUMB_HOST_RE = /^(?:[a-z0-9-]+\.)+(?:googleusercontent\.com|usercontent\.google\.com)$/i;

/**
 * Strictly validate a Google Photos media ID.
 */
export function isValidPhotoId(id) {
  return typeof id === 'string' && PHOTO_ID_RE.test(id);
}

/**
 * Strictly verify that a URL is a canonical HTTPS Google Photos photo URL
 * (prevents arbitrary URL navigation or open-redirect injection).
 */
export function isTrustedGooglePhotosUrl(url) {
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'photos.google.com' &&
      CANONICAL_PHOTO_PATH_RE.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

/**
 * Strictly verify that a thumbnail URL belongs exclusively to Google's
 * lhN.googleusercontent.com image host over HTTPS (prevents credential/cookie leakage).
 */
export function isTrustedGoogleThumbUrl(url) {
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      TRUSTED_THUMB_HOST_RE.test(parsed.hostname) &&
      parsed.pathname.length > 5
    );
  } catch {
    return false;
  }
}

/**
 * Extract canonical photo ID from a Google Photos link href.
 */
export function extractPhotoId(href) {
  if (!href || typeof href !== 'string') return null;
  const match = href.match(PHOTO_PATH_EXTRACT_RE);
  return match && isValidPhotoId(match[1]) ? match[1] : null;
}

/**
 * Build canonical direct photo URL preserving /u/N account index if present.
 */
export function buildCanonicalPhotoUrl(photoId, accountPrefix = '') {
  if (!isValidPhotoId(photoId)) return null;
  const prefix = accountPrefix && /^\/u\/\d+$/.test(accountPrefix) ? accountPrefix : '';
  return `https://photos.google.com${prefix}/photo/${photoId}`;
}

/**
 * Extract `/u/N` prefix from a Google Photos URL if the user is using a secondary account.
 */
export function extractAccountPrefix(url) {
  if (!url || typeof url !== 'string') return '';
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'photos.google.com') return '';
    const match = parsed.pathname.match(/^(\/u\/\d+)\//);
    return match ? match[1] : '';
  } catch {
    return '';
  }
}

/**
 * Strip Google Photos sizing parameters (=w...-h... or =s...) from a trusted lhN URL
 * while preserving safe `?authuser=N` query param for multi-account Google sessions.
 */
export function stripThumbParams(url) {
  if (!url || typeof url !== 'string') return null;
  const cleaned = url.trim().replace(/^url\(["']?/, '').replace(/["']?\)$/, '');
  if (!isTrustedGoogleThumbUrl(cleaned)) return null;

  try {
    const parsed = new URL(cleaned);
    const authuser = parsed.searchParams.get('authuser');
    const lastSlash = parsed.pathname.lastIndexOf('/');
    const eqIndex = parsed.pathname.indexOf('=', lastSlash);
    const cleanPath = eqIndex !== -1 ? parsed.pathname.slice(0, eqIndex) : parsed.pathname;

    let result = `${parsed.origin}${cleanPath}`;
    if (authuser !== null && /^\d+$/.test(authuser)) {
      result += `?authuser=${authuser}`;
    }
    return isTrustedGoogleThumbUrl(result) ? result : null;
  } catch {
    return null;
  }
}

/**
 * Build a validated, aspect-ratio-preserving lhN URL (preserving ?authuser=N if present).
 * Variants:
 *  - 'hash'    : =w256-h256-no (uncropped, aspect-preserving, fast)
 *  - 'hash_gm' : =w256-h256-s-no-gm (Google Photos modern media flag fallback)
 *  - 'preview' : =w480-h480-no
 *  - 'zoom'    : =w1400-h1400-no
 *  - 'full'    : =w0-h0
 */
export function buildThumbUrl(baseUrl, variant = 'hash') {
  if (!baseUrl) return null;
  const base = stripThumbParams(baseUrl);
  if (!base) return null;

  const qIdx = base.indexOf('?');
  const pathPart = qIdx !== -1 ? base.slice(0, qIdx) : base;
  const queryPart = qIdx !== -1 ? base.slice(qIdx) : '';

  let suffix;
  switch (variant) {
    case 'hash':
      suffix = '=w256-h256-no';
      break;
    case 'hash_gm':
      suffix = '=w256-h256-s-no-gm';
      break;
    case 'preview':
      suffix = '=w480-h480-no';
      break;
    case 'preview_gm':
      suffix = '=w480-h480-s-no-gm';
      break;
    case 'zoom':
      suffix = '=w1400-h1400-no';
      break;
    case 'zoom_gm':
      suffix = '=w1400-h1400-s-no-gm';
      break;
    case 'full':
      suffix = '=w0-h0';
      break;
    case 'full_gm':
      suffix = '=w0-h0-s-no-gm';
      break;
    default:
      suffix = '=w256-h256-no';
  }
  return `${pathPart}${suffix}${queryPart}`;
}

/**
 * Neutralize spreadsheet CSV formula injection (=, +, -, @, tab, CR) and quote safely.
 */
export function sanitizeCsvCell(value) {
  let str = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

/**
 * Parse Google Photos tile aria-label into structured metadata.
 */
export function parseAriaLabel(label) {
  const result = {
    raw: label || '',
    isVideo: false,
    mediaType: 'photo',
    dateLabel: '',
    takenAt: null,
  };

  if (!label || typeof label !== 'string') return result;

  const trimmed = label.trim();
  const lower = trimmed.toLowerCase();

  if (
    /^video\b/i.test(trimmed) ||
    /\bvideo\s*[-–—]/i.test(trimmed) ||
    /^(vidéo|vídeo|видео)\b/i.test(trimmed)
  ) {
    result.isVideo = true;
    result.mediaType = 'video';
  } else if (/^(animation|gif|motion photo)\b/i.test(trimmed)) {
    result.mediaType = 'animation';
  }

  const parts = trimmed.split(/\s+[-–—]\s+/);
  for (let i = parts.length - 1; i >= 0; i--) {
    const candidate = parts[i].trim();
    const normalized = candidate.replace(/[\u202f\u00a0]/g, ' ');
    const parsed = Date.parse(normalized);
    if (!Number.isNaN(parsed) && parsed > 946684800000 && parsed < 4102444800000) {
      result.takenAt = parsed;
      result.dateLabel = normalized;
      break;
    }
  }

  if (result.takenAt === null) {
    const dateMatch = trimmed
      .replace(/[\u202f\u00a0]/g, ' ')
      .match(/([A-Z][a-z]{2,8}\s+\d{1,2},\s+\d{4}(?:,\s*\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM))?)/i);
    if (dateMatch) {
      const parsed = Date.parse(dateMatch[1]);
      if (!Number.isNaN(parsed)) {
        result.takenAt = parsed;
        result.dateLabel = dateMatch[1];
      }
    }
  }

  if (!result.isVideo && /\b\d{1,2}:\d{2}\b/.test(lower) && !/\b(?:am|pm)\b/i.test(lower) && result.takenAt === null) {
    result.isVideo = true;
    result.mediaType = 'video';
  }

  return result;
}
