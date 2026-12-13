/**
 * Cross-Browser WebExtension API Abstraction
 *
 * Works seamlessly across:
 *  - Chromium (Chrome, Edge, Brave, Opera, Vivaldi, Arc) via `chrome.*`
 *  - Mozilla Firefox (Desktop & Android) via `browser.*`
 *  - Apple Safari Web Extensions via `browser.*`
 */

const rawApi =
  typeof globalThis.browser !== 'undefined' && globalThis.browser?.runtime
    ? globalThis.browser
    : typeof globalThis.chrome !== 'undefined' && globalThis.chrome?.runtime
    ? globalThis.chrome
    : null;

export const ext = rawApi;

export const REQUIRED_ORIGINS = [
  'https://photos.google.com/*',
  'https://*.googleusercontent.com/*',
  'https://*.usercontent.google.com/*',
];

/**
 * Detect browser engine family for UI hints and compatibility branches.
 */
export function detectBrowserFamily() {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  if (/Firefox\//i.test(ua)) return 'firefox';
  if (/Edg\//i.test(ua)) return 'edge';
  if (/OPR\//i.test(ua)) return 'opera';
  if (/Vivaldi\//i.test(ua)) return 'vivaldi';
  if (/Safari\//i.test(ua) && !/Chrome|Chromium|Edg|OPR/i.test(ua)) return 'safari';
  return 'chromium';
}

/**
 * Check if host permissions for Google Photos & thumbnail hosts are granted.
 * Important on Firefox MV3 & Safari MV3 where host permissions may require explicit user approval.
 */
export async function hasRequiredHostPermissions() {
  if (!ext?.permissions?.contains) return true;
  try {
    return await ext.permissions.contains({ origins: REQUIRED_ORIGINS });
  } catch {
    return true;
  }
}

/**
 * Request required host permissions (must be called from a user gesture like a button click).
 */
export async function requestRequiredHostPermissions() {
  if (!ext?.permissions?.request) return true;
  try {
    return await ext.permissions.request({ origins: REQUIRED_ORIGINS });
  } catch {
    return false;
  }
}

/**
 * Promise-safe wrapper for tabs.get across Chrome/Firefox/Safari.
 */
export async function getTabSafe(tabId) {
  if (!ext?.tabs?.get) return null;
  try {
    return await ext.tabs.get(tabId);
  } catch {
    return null;
  }
}

/**
 * Cross-browser session storage helper (falls back to in-memory map if browser.storage.session
 * is unavailable on older Safari/Firefox builds).
 */
const volatileFallback = new Map();

export async function sessionGet(key) {
  if (ext?.storage?.session?.get) {
    try {
      const res = await ext.storage.session.get(key);
      return res ? res[key] : undefined;
    } catch {
      // fall through
    }
  }
  return volatileFallback.get(key);
}

export async function sessionSet(key, value) {
  if (ext?.storage?.session?.set) {
    try {
      await ext.storage.session.set({ [key]: value });
      return;
    } catch {
      // fall through
    }
  }
  volatileFallback.set(key, value);
}

export async function sessionRemove(key) {
  if (ext?.storage?.session?.remove) {
    try {
      await ext.storage.session.remove(key);
      return;
    } catch {
      // fall through
    }
  }
  volatileFallback.delete(key);
}

/**
 * Cross-browser storage.local helpers.
 */
export async function localGet(key) {
  if (ext?.storage?.local?.get) {
    const res = await ext.storage.local.get(key);
    return res ? res[key] : undefined;
  }
  return undefined;
}

export async function localSet(key, value) {
  if (ext?.storage?.local?.set) {
    await ext.storage.local.set({ [key]: value });
  }
}

export async function localRemove(key) {
  if (ext?.storage?.local?.remove) {
    await ext.storage.local.remove(key);
  }
}
