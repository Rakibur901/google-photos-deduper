/**
 * Cross-Browser Background Worker (Chrome, Edge, Brave, Opera, Vivaldi, Firefox, Safari)
 *
 * Security & Privacy Hardening:
 *  - Strict sender authentication: rejects external extensions and isolates privileged commands
 *    (bulk trash, vault lock/unlock, crypto-shred, DB clear) to trusted extension pages ONLY.
 *  - Strict HTTPS allowlists: credentials are NEVER sent to any host outside lhN.googleusercontent.com;
 *    bulk-trash tabs NEVER navigate outside canonical https://photos.google.com(/u/N)?/photo/<id>.
 *  - Full AES-256-GCM encryption at rest via db.js + optional PBKDF2-SHA256 Passphrase Vault.
 *  - Zero private photo IDs/URLs written to console logs.
 */

import { ext, getTabSafe, hasRequiredHostPermissions } from './lib/browser-api.js';
import {
  getAllPhotoIds,
  getPhoto,
  getPhotoStats,
  putPhotosBatch,
  updatePhotoFields,
  clearAllPhotos,
  getMeta,
  setMeta,
  getVaultStatus,
  enablePassphraseLock,
  unlockVault,
  lockVault,
  changePassphrase,
  disablePassphraseLock,
  cryptoShredAllData,
  VaultLockedError,
} from './lib/db.js';
import { computeSignatureFromBlob } from './lib/similarity.js';
import {
  buildThumbUrl,
  parseAriaLabel,
  isValidPhotoId,
  isTrustedGooglePhotosUrl,
  isTrustedGoogleThumbUrl,
  stripThumbParams,
  extractAccountPrefix,
} from './lib/url-utils.js';

// ─────────────────────────────────────────────────────────────
// Runtime State
// ─────────────────────────────────────────────────────────────

const scanState = {
  running: false,
  paused: false,
  tabId: null,
  skipVideos: true,
  discoveredCount: 0,
  skippedExisting: 0,
  queuedCount: 0,
  hashedCount: 0,
  errorCount: 0,
  scrollerDone: false,
  startedAt: null,
  statusText: 'Idle',
};

const enrichState = {
  running: false,
  cancelled: false,
  total: 0,
  completed: 0,
  failed: 0,
};

const trashState = {
  running: false,
  paused: false,
  stopped: false,
  testSingle: false,
  gridTabId: null,
  workerTabIds: [],
  total: 0,
  completed: 0,
  failed: 0,
  currentId: null,
  statusText: 'Idle',
  log: [],
};

let lastScannedTabId = null;

let knownIds = new Set();
let hashQueue = [];
let pendingBatchWrite = [];
let activeHashWorkers = 0;
let scanSequenceCounter = 0;
const HASH_CONCURRENCY = 8;
const IDB_FLUSH_SIZE = 20;

// ─────────────────────────────────────────────────────────────
// Sender Security Guards
// ─────────────────────────────────────────────────────────────

function isOwnExtension(sender) {
  return Boolean(sender && sender.id && sender.id === ext.runtime.id);
}

function isTrustedExtensionPage(sender) {
  if (!isOwnExtension(sender)) return false;
  const originPrefix = ext.runtime.getURL('');
  const senderUrl = sender.url || '';
  if (!senderUrl.startsWith(originPrefix)) return false;
  // Reject if somehow embedded in an untrusted web tab
  if (sender.tab && sender.tab.url && !sender.tab.url.startsWith(originPrefix)) {
    return false;
  }
  return true;
}

function isTrustedGooglePhotosContent(sender) {
  if (!isOwnExtension(sender) || !sender.tab || !sender.tab.url) return false;
  try {
    const u = new URL(sender.tab.url);
    return u.protocol === 'https:' && u.hostname === 'photos.google.com';
  } catch {
    return false;
  }
}

const EXTENSION_PAGE_ONLY_COMMANDS = new Set([
  'GET_STATE',
  'START_SCAN',
  'START_ENRICH',
  'STOP_ENRICH',
  'START_BULK_TRASH',
  'CLEAR_DB',
  'CRYPTO_SHRED',
  'MARK_PHOTO_ACTIVE',
  'FETCH_PREVIEW_DATA_URL',
  'VAULT_ENABLE_PASSPHRASE',
  'VAULT_UNLOCK',
  'VAULT_LOCK',
  'VAULT_CHANGE_PASSPHRASE',
  'VAULT_DISABLE_PASSPHRASE',
]);

// ─────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getPublicState() {
  return {
    scan: { ...scanState, queueLength: hashQueue.length },
    enrich: { ...enrichState },
    trash: {
      ...trashState,
      log: trashState.log.slice(-50),
    },
  };
}

let broadcastTimer = null;
function scheduleBroadcast() {
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    broadcastStateNow();
  }, 180);
}

function broadcastStateNow() {
  const payload = { type: 'STATE_UPDATE', state: getPublicState() };
  Promise.resolve(ext.runtime.sendMessage(payload)).catch(() => {});
  if (scanState.tabId) {
    Promise.resolve(ext.tabs.sendMessage(scanState.tabId, payload)).catch(() => {});
  }
  if (trashState.gridTabId && trashState.gridTabId !== scanState.tabId) {
    Promise.resolve(ext.tabs.sendMessage(trashState.gridTabId, payload)).catch(() => {});
  }
}

async function ensureContentScriptInjected(tabId) {
  try {
    await ext.tabs.sendMessage(tabId, { type: 'PING' });
    return true;
  } catch {
    try {
      await ext.scripting.insertCSS({ target: { tabId }, files: ['src/content.css'] });
      await ext.scripting.executeScript({ target: { tabId }, files: ['src/content.js'] });
      await sleep(250);
      return true;
    } catch {
      return false;
    }
  }
}

// ─────────────────────────────────────────────────────────────
// Hardened Thumbnail Fetch & Perceptual Hashing Pipeline
// ─────────────────────────────────────────────────────────────

async function fetchImageBlobWithRetry(...candidateUrls) {
  // Enforce strict Google thumbnail host allowlist BEFORE ever sending cookies
  const urls = [];
  for (const u of candidateUrls) {
    if (u && isTrustedGoogleThumbUrl(u) && !urls.includes(u)) {
      urls.push(u);
    }
  }
  if (urls.length === 0) {
    throw new Error('Blocked untrusted thumbnail URL');
  }

  let lastErr = null;
  for (const url of urls) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const resp = await fetch(url, {
          credentials: 'include',
          referrerPolicy: 'no-referrer',
        });
        if (resp.ok) {
          const contentType = (resp.headers.get('content-type') || '').toLowerCase();
          if (contentType && !contentType.startsWith('image/')) {
            lastErr = new Error('Unexpected non-image response');
            break;
          }
          const blob = await resp.blob();
          if (blob && blob.size > 100) return blob;
        }
        if (resp.status === 429 || resp.status >= 500) {
          await sleep(400 * (attempt + 1));
          continue;
        }
        lastErr = new Error(`HTTP ${resp.status}`);
        break;
      } catch (err) {
        lastErr = err;
        await sleep(300 * (attempt + 1));
      }
    }
  }
  throw lastErr || new Error('Failed to fetch image blob');
}

async function flushPendingBatch(force = false) {
  if (pendingBatchWrite.length === 0) return;
  if (!force && pendingBatchWrite.length < IDB_FLUSH_SIZE) return;
  const toWrite = pendingBatchWrite.splice(0, pendingBatchWrite.length);
  try {
    await putPhotosBatch(toWrite);
  } catch (err) {
    if (err instanceof VaultLockedError) {
      scanState.paused = true;
      scanState.statusText = 'Vault locked — scan paused';
      broadcastStateNow();
    }
  }
}

async function runHashWorker() {
  activeHashWorkers++;
  try {
    while (hashQueue.length > 0) {
      while (scanState.paused && scanState.running) {
        await sleep(250);
      }
      if (!scanState.running && !scanState.scrollerDone && hashQueue.length === 0) break;

      const item = hashQueue.shift();
      if (!item) break;

      try {
        const hashUrl = buildThumbUrl(item.thumbBaseUrl, 'hash');
        const hashGmUrl = buildThumbUrl(item.thumbBaseUrl, 'hash_gm');
        const blob = await fetchImageBlobWithRetry(hashUrl, hashGmUrl, item.rawThumbUrl);
        const sig = await computeSignatureFromBlob(blob);
        const parsed = parseAriaLabel(item.ariaLabel);

        const record = {
          id: item.id,
          url: item.url,
          thumbBaseUrl: item.thumbBaseUrl,
          rawThumbUrl: isTrustedGoogleThumbUrl(item.rawThumbUrl) ? item.rawThumbUrl : null,
          ariaLabel: item.ariaLabel || '',
          isVideo: item.isVideo || parsed.isVideo,
          mediaType: parsed.mediaType,
          dateLabel: parsed.dateLabel || '',
          takenAt: parsed.takenAt,
          thumbWidth: sig.thumbWidth,
          thumbHeight: sig.thumbHeight,
          origWidth: null,
          origHeight: null,
          origBytes: null,
          aspect: sig.aspect,
          dhash: sig.dhash,
          phash: sig.phash,
          ahash: sig.ahash,
          rgb16: sig.rgb16,
          luma16: sig.luma16,
          scannedAt: Date.now(),
          scanIndex: item.scanIndex,
          status: 'active',
        };

        pendingBatchWrite.push(record);
        scanState.hashedCount++;
        await flushPendingBatch(false);
      } catch {
        scanState.errorCount++;
      }

      scheduleBroadcast();
    }
  } finally {
    activeHashWorkers--;
    if (activeHashWorkers === 0) {
      await flushPendingBatch(true);
      if (scanState.scrollerDone && hashQueue.length === 0 && scanState.running) {
        await finalizeScan('Scan complete (encrypted)');
      }
    }
  }
}

function kickHashWorkers() {
  while (activeHashWorkers < HASH_CONCURRENCY && hashQueue.length > 0) {
    runHashWorker();
  }
}

async function startScan(tabId, options = {}) {
  if (scanState.running) {
    return { ok: false, error: 'A scan is already in progress.' };
  }

  const vault = await getVaultStatus();
  if (vault.locked) {
    return { ok: false, error: 'Vault is locked. Unlock it in the Dashboard first.' };
  }

  const hasPerms = await hasRequiredHostPermissions();
  if (!hasPerms) {
    return {
      ok: false,
      error: 'Host permissions for photos.google.com & googleusercontent.com are not granted yet. Click "Grant Access" first.',
    };
  }

  const tab = await getTabSafe(tabId);
  if (!tab || !tab.url || !tab.url.startsWith('https://photos.google.com/')) {
    return { ok: false, error: 'Target tab is not on https://photos.google.com/.' };
  }

  const injected = await ensureContentScriptInjected(tabId);
  if (!injected) {
    return { ok: false, error: 'Could not attach to Google Photos tab. Please refresh photos.google.com and try again.' };
  }

  knownIds = await getAllPhotoIds();
  scanSequenceCounter = knownIds.size;
  hashQueue = [];
  pendingBatchWrite = [];

  scanState.running = true;
  scanState.paused = false;
  scanState.tabId = tabId;
  lastScannedTabId = tabId;
  scanState.skipVideos = options.skipVideos !== false;
  scanState.discoveredCount = 0;
  scanState.skippedExisting = 0;
  scanState.queuedCount = 0;
  scanState.hashedCount = 0;
  scanState.errorCount = 0;
  scanState.scrollerDone = false;
  scanState.startedAt = Date.now();
  scanState.statusText = 'Scrolling, fingerprinting & encrypting...';

  broadcastStateNow();

  try {
    await ext.tabs.sendMessage(tabId, {
      type: 'CONTENT_START_SCAN',
      options: {
        skipVideos: scanState.skipVideos,
        startFromTop: options.startFromTop !== false,
      },
    });
    return { ok: true };
  } catch (err) {
    scanState.running = false;
    scanState.statusText = 'Failed to start scan';
    broadcastStateNow();
    return { ok: false, error: err?.message || 'Failed to message content script' };
  }
}

async function finalizeScan(statusText) {
  await flushPendingBatch(true);
  scanState.running = false;
  scanState.paused = false;
  scanState.statusText = statusText;
  try {
    await setMeta('lastScanAt', Date.now());
  } catch {
    // ignore if vault was locked during shutdown
  }
  broadcastStateNow();
}

async function stopScan() {
  const tabId = scanState.tabId;
  scanState.scrollerDone = true;
  scanState.paused = false;
  hashQueue = [];
  if (tabId) {
    Promise.resolve(ext.tabs.sendMessage(tabId, { type: 'CONTENT_STOP_SCAN' })).catch(() => {});
  }
  await finalizeScan('Scan stopped (encrypted progress saved)');
  return { ok: true };
}

function setScanPaused(paused) {
  if (!scanState.running) return { ok: false };
  scanState.paused = paused;
  scanState.statusText = paused ? 'Scan paused' : 'Scrolling, fingerprinting & encrypting...';
  if (scanState.tabId) {
    Promise.resolve(
      ext.tabs.sendMessage(scanState.tabId, {
        type: paused ? 'CONTENT_PAUSE_SCAN' : 'CONTENT_RESUME_SCAN',
      })
    ).catch(() => {});
  }
  if (!paused) kickHashWorkers();
  broadcastStateNow();
  return { ok: true };
}

function handleDiscoveredPhotos(items) {
  if (!scanState.running || !Array.isArray(items)) return;

  for (const item of items) {
    if (!item || !isValidPhotoId(item.id)) continue;
    if (!isTrustedGooglePhotosUrl(item.url)) continue;

    const cleanBase = stripThumbParams(item.thumbBaseUrl || item.rawThumbUrl);
    if (!cleanBase) continue;
    if (scanState.skipVideos && item.isVideo) continue;

    if (knownIds.has(item.id)) {
      scanState.skippedExisting++;
      continue;
    }

    knownIds.add(item.id);
    scanState.discoveredCount++;
    scanState.queuedCount++;
    hashQueue.push({
      id: item.id,
      url: item.url,
      thumbBaseUrl: cleanBase,
      rawThumbUrl: isTrustedGoogleThumbUrl(item.rawThumbUrl) ? item.rawThumbUrl : cleanBase,
      ariaLabel: typeof item.ariaLabel === 'string' ? item.ariaLabel.slice(0, 300) : '',
      isVideo: Boolean(item.isVideo),
      scanIndex: scanSequenceCounter++,
    });
  }

  kickHashWorkers();
  scheduleBroadcast();
}

// ─────────────────────────────────────────────────────────────
// Duplicate Resolution & File-Size Enricher
// ─────────────────────────────────────────────────────────────

async function startResolutionEnrich(photoIds) {
  if (enrichState.running) {
    return { ok: false, error: 'Resolution check is already running.' };
  }
  const vault = await getVaultStatus();
  if (vault.locked) {
    return { ok: false, error: 'Unlock vault first.' };
  }
  if (!Array.isArray(photoIds) || photoIds.length === 0) {
    return { ok: false, error: 'No photos to enrich.' };
  }

  const validIds = photoIds.filter((id) => isValidPhotoId(id));
  if (validIds.length === 0) {
    return { ok: false, error: 'No valid photo IDs provided.' };
  }

  enrichState.running = true;
  enrichState.cancelled = false;
  enrichState.total = validIds.length;
  enrichState.completed = 0;
  enrichState.failed = 0;
  broadcastStateNow();

  const queue = [...validIds];
  const CONCURRENCY = 4;

  const worker = async () => {
    while (queue.length > 0 && !enrichState.cancelled) {
      const id = queue.shift();
      try {
        const photo = await getPhoto(id);
        if (!photo || !photo.thumbBaseUrl) {
          enrichState.completed++;
          continue;
        }
        if (photo.origWidth && photo.origHeight && photo.origBytes) {
          enrichState.completed++;
          scheduleBroadcast();
          continue;
        }

        const fullGmUrl = buildThumbUrl(photo.thumbBaseUrl, 'full_gm');
        const fullUrl = buildThumbUrl(photo.thumbBaseUrl, 'full');
        const blob = await fetchImageBlobWithRetry(fullGmUrl, fullUrl);
        const bitmap = await createImageBitmap(blob);
        const origWidth = bitmap.width;
        const origHeight = bitmap.height;
        bitmap.close();

        await updatePhotoFields(id, {
          origWidth,
          origHeight,
          origBytes: blob.size,
        });
        enrichState.completed++;
      } catch {
        enrichState.failed++;
        enrichState.completed++;
      }
      scheduleBroadcast();
    }
  };

  Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, () => worker())).then(() => {
    enrichState.running = false;
    broadcastStateNow();
  });

  return { ok: true };
}

// ─────────────────────────────────────────────────────────────
// Automated Bulk-Trash Runner (Strict URL & ID Verification)
// ─────────────────────────────────────────────────────────────

function waitForTabComplete(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      ext.tabs.onUpdated.removeListener(onUpdated);
      ext.tabs.onRemoved.removeListener(onRemoved);
      clearTimeout(timer);
      resolve(ok);
    };

    const onUpdated = (updatedTabId, info) => {
      if (updatedTabId === tabId && info.status === 'complete') {
        finish(true);
      }
    };

    const onRemoved = (removedTabId) => {
      if (removedTabId === tabId) {
        finish(false);
      }
    };

    ext.tabs.onUpdated.addListener(onUpdated);
    ext.tabs.onRemoved.addListener(onRemoved);
    const timer = setTimeout(() => finish(true), timeoutMs);

    getTabSafe(tabId).then((tab) => {
      if (!tab) finish(false);
      else if (tab.status === 'complete') finish(true);
    });
  });
}

async function sendTrashCommandWithRetry(tabId, expectedId) {
  await ensureContentScriptInjected(tabId);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await ext.tabs.sendMessage(tabId, {
        type: 'CONTENT_TRASH_CURRENT_PHOTO',
        expectedId,
      });
      if (resp) return resp;
    } catch (err) {
      if (attempt === 2) {
        return { ok: false, reason: err?.message || 'Content script did not respond' };
      }
      await sleep(500);
    }
  }
  return { ok: false, reason: 'No response from Google Photos tab' };
}

async function findGooglePhotosGridTab(accountPrefix = '') {
  const normalizedPrefix = accountPrefix && /^\/u\/\d+$/.test(accountPrefix) ? accountPrefix : '';

  const isValidLibraryGridUrl = (url) => {
    if (typeof url !== 'string') return false;
    try {
      const u = new URL(url);
      if (u.protocol !== 'https:' || u.hostname !== 'photos.google.com') return false;
      const p = u.pathname;
      // Ensure same Google account (/u/N) when a secondary account is used
      const tabPrefix = extractAccountPrefix(url);
      if (normalizedPrefix && tabPrefix !== normalizedPrefix) return false;
      if (!normalizedPrefix && tabPrefix && tabPrefix !== '/u/0') return false;

      // Strictly exclude non-library pages (Trash, Bin, Settings, Single Photo Viewer, Locked Folder, etc.)
      if (/\/(photo|trash|bin|settings|lockedfolder|quotamanagement|sharing|updates|partner|explore)\b/i.test(p)) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  };

  // 1. Prefer the exact Google Photos library tab the user scanned
  if (lastScannedTabId) {
    const t = await getTabSafe(lastScannedTabId);
    if (t && isValidLibraryGridUrl(t.url)) {
      return { tab: t, created: false };
    }
  }

  // 2. Otherwise reuse any open photos.google.com main library/album/search tab for the SAME account
  const tabs = await ext.tabs.query({ url: 'https://photos.google.com/*' });
  const gridTab = tabs.find((t) => isValidLibraryGridUrl(t.url));
  if (gridTab) {
    return { tab: gridTab, created: false };
  }

  // 3. Otherwise open the user's exact Google Photos library (preserving /u/N account!)
  const libraryUrl = `https://photos.google.com${normalizedPrefix}/`;
  const created = await ext.tabs.create({ url: libraryUrl, active: true });
  await waitForTabComplete(created.id, 18000);
  await sleep(1400);
  return { tab: created, created: true };
}

/**
 * Reliable 2-tab parallel fallback runner for single-test mode OR any leftover items
 * not found on the current Google Photos grid view (e.g. from another album).
 * Uses concurrency=2 with one automatic retry to avoid browser throttling & rate limits.
 */
async function runParallelTabFallback(items, testSingle = false) {
  const concurrency = testSingle ? 1 : Math.min(2, items.length);
  const queue = [...items];
  const openedTabs = [];

  const worker = async () => {
    let tabId = null;
    try {
      while (queue.length > 0 && !trashState.stopped) {
        while (trashState.paused && !trashState.stopped) {
          await sleep(250);
        }
        if (trashState.stopped) break;

        const item = queue.shift();
        if (!item) break;

        trashState.currentId = item.id;
        trashState.statusText = testSingle
          ? 'Testing on 1 photo (watch the new tab)...'
          : `Parallel cleanup (${concurrency} tabs): ${trashState.completed} / ${trashState.total} trashed...`;
        broadcastStateNow();

        let result = { ok: false, reason: 'Failed to load tab' };

        for (let attempt = 0; attempt < 2 && !trashState.stopped; attempt++) {
          if (!tabId) {
            const tab = await ext.tabs.create({
              url: item.url,
              active: Boolean(testSingle),
            });
            tabId = tab.id;
            openedTabs.push(tabId);
            trashState.workerTabIds = [...openedTabs];
          } else {
            const existing = await getTabSafe(tabId);
            if (!existing) {
              const tab = await ext.tabs.create({ url: item.url, active: Boolean(testSingle) });
              tabId = tab.id;
              openedTabs.push(tabId);
              trashState.workerTabIds = [...openedTabs];
            } else {
              await ext.tabs.update(tabId, { url: item.url });
            }
          }

          const loaded = await waitForTabComplete(tabId, 16000);
          if (!loaded || trashState.stopped) break;

          await sleep(attempt === 0 ? 550 : 900);
          if (trashState.stopped) break;

          result = await sendTrashCommandWithRetry(tabId, item.id);
          if (result.ok || result.alreadyGone) break;
          // Retry once on transient dialog/timing errors
          await sleep(500);
        }

        if (trashState.stopped) break;

        if (result.ok) {
          await updatePhotoFields(item.id, { status: 'trashed', trashedAt: Date.now() });
          trashState.completed++;
          trashState.log.push({
            id: item.id,
            status: 'trashed',
            reason: result.detail || 'Moved to Trash',
            at: Date.now(),
          });
        } else if (result.alreadyGone) {
          await updatePhotoFields(item.id, { status: 'trashed', trashedAt: Date.now() });
          trashState.completed++;
          trashState.log.push({
            id: item.id,
            status: 'skipped',
            reason: 'Already deleted or unavailable',
            at: Date.now(),
          });
        } else {
          trashState.failed++;
          trashState.log.push({
            id: item.id,
            status: 'failed',
            reason: result.reason || 'Could not trash photo',
            at: Date.now(),
          });
        }

        broadcastStateNow();
        if (queue.length > 0 && !trashState.stopped) {
          await sleep(350);
        }
      }
    } finally {
      if (tabId && !testSingle) {
        Promise.resolve(ext.tabs.remove(tabId)).catch(() => {});
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
}

async function runBulkTrashOrchestrator(items, testSingle = false) {
  let createdGridTab = false;
  let gridTabId = null;

  try {
    if (testSingle || items.length === 1) {
      await runParallelTabFallback(items, testSingle);
      return;
    }

    // Preserve exact Google account prefix (/u/2, etc.) from the selected photo URLs!
    const accountPrefix = extractAccountPrefix(items[0].url);

    // Phase 1: Fast In-Grid Batch Multi-Select (up to 100 photos in 1 click!)
    trashState.statusText = `Fast Batch Mode: opening Google Photos${accountPrefix} library to select up to ${items.length} duplicates...`;
    broadcastStateNow();

    const found = await findGooglePhotosGridTab(accountPrefix);
    gridTabId = found.tab.id;
    createdGridTab = found.created;
    trashState.gridTabId = gridTabId;
    broadcastStateNow();

    const injected = await ensureContentScriptInjected(gridTabId);
    let remainingItems = items;

    if (injected && !trashState.stopped) {
      try {
        const batchResult = await ext.tabs.sendMessage(gridTabId, {
          type: 'CONTENT_BATCH_TRASH_GRID',
          targetIds: items.map((x) => x.id),
          batchSize: 1000,
        });

        const trashedSet = new Set(batchResult?.trashedIds || []);
        // Ensure every batch-trashed item is persisted (in case final commit message raced)
        if (trashedSet.size > 0) {
          await Promise.all(
            Array.from(trashedSet).map((id) =>
              updatePhotoFields(id, { status: 'trashed', trashedAt: Date.now() })
            )
          );
        }

        remainingItems = items.filter((it) => !trashedSet.has(it.id));
        if (batchResult?.stopped) {
          trashState.stopped = true;
        }
      } catch {
        // Fall through to 4-tab parallel fallback for remaining items
      }
    }

    if (createdGridTab && gridTabId) {
      Promise.resolve(ext.tabs.remove(gridTabId)).catch(() => {});
      createdGridTab = false;
    }
    trashState.gridTabId = null;

    // Phase 2: Reliable 2-tab parallel fallback ONLY for leftovers not on that grid view
    if (!trashState.stopped && remainingItems.length > 0) {
      trashState.statusText = `Finishing ${remainingItems.length} remaining photo(s) with 2 parallel tabs...`;
      broadcastStateNow();
      await runParallelTabFallback(remainingItems, false);
    }
  } catch (err) {
    trashState.statusText = `Error: ${err?.message || 'Unexpected error'}`;
  } finally {
    if (createdGridTab && gridTabId) {
      Promise.resolve(ext.tabs.remove(gridTabId)).catch(() => {});
    }

    const wasStopped = trashState.stopped;
    const completed = trashState.completed;
    const failed = trashState.failed;

    trashState.running = false;
    trashState.paused = false;
    trashState.currentId = null;
    trashState.gridTabId = null;
    trashState.workerTabIds = [];
    trashState.statusText = wasStopped
      ? `Stopped (${completed} moved to Trash, ${failed} failed)`
      : `Done! ${completed} moved to Trash${failed ? `, ${failed} failed` : ''}`;

    try {
      await setMeta('lastTrashLog', trashState.log.slice(-200));
    } catch {
      // ignore if vault locked
    }
    broadcastStateNow();
  }
}

async function startBulkTrash(items, testSingle = false) {
  if (trashState.running) {
    return { ok: false, error: 'Bulk trash is already running.' };
  }
  const vault = await getVaultStatus();
  if (vault.locked) {
    return { ok: false, error: 'Unlock vault before running bulk trash.' };
  }
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, error: 'No photos selected to trash.' };
  }

  // Strictly validate EVERY single queued photo ID and canonical Google Photos URL
  const validated = [];
  for (const item of items) {
    if (!item || !isValidPhotoId(item.id) || !isTrustedGooglePhotosUrl(item.url)) {
      return { ok: false, error: 'Blocked invalid or untrusted photo URL in trash queue.' };
    }
    validated.push({ id: item.id, url: item.url });
  }

  const queue = testSingle ? validated.slice(0, 1) : validated;

  trashState.running = true;
  trashState.paused = false;
  trashState.stopped = false;
  trashState.testSingle = Boolean(testSingle);
  trashState.gridTabId = null;
  trashState.workerTabIds = [];
  trashState.total = queue.length;
  trashState.completed = 0;
  trashState.failed = 0;
  trashState.currentId = null;
  trashState.statusText = testSingle
    ? 'Testing on 1 photo (watch the new tab)...'
    : `Starting fast batch Trash for ${queue.length} photos...`;
  trashState.log = [];

  broadcastStateNow();
  runBulkTrashOrchestrator(queue, testSingle);
  return { ok: true };
}

// Handle scanned tab being closed mid-scan so state never gets stuck
ext.tabs.onRemoved.addListener((closedTabId) => {
  if (scanState.running && scanState.tabId === closedTabId) {
    scanState.scrollerDone = true;
    scanState.tabId = null;
    if (hashQueue.length === 0 && activeHashWorkers === 0) {
      finalizeScan('Google Photos tab closed (encrypted progress saved)');
    } else {
      scanState.statusText = 'Tab closed — finishing queued fingerprints...';
      broadcastStateNow();
    }
  }
});

// ─────────────────────────────────────────────────────────────
// Hardened Message Router
// ─────────────────────────────────────────────────────────────

ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;

  // Reject any message from outside this exact extension
  if (!isOwnExtension(sender)) {
    return false;
  }

  const fromExtPage = isTrustedExtensionPage(sender);
  const fromPhotosTab = isTrustedGooglePhotosContent(sender);

  // Enforce strict privilege separation
  if (EXTENSION_PAGE_ONLY_COMMANDS.has(msg.type) && !fromExtPage) {
    sendResponse({ ok: false, error: 'Unauthorized sender for privileged command.' });
    return false;
  }

  if (!fromExtPage && !fromPhotosTab) {
    sendResponse({ ok: false, error: 'Unauthorized message origin.' });
    return false;
  }

  (async () => {
    try {
      switch (msg.type) {
        case 'GET_STATE': {
          const [vault, dbStats, lastScanAt, hostPermissions] = await Promise.all([
            getVaultStatus(),
            getPhotoStats(),
            getMeta('lastScanAt', null),
            hasRequiredHostPermissions(),
          ]);
          sendResponse({
            ok: true,
            state: getPublicState(),
            dbStats,
            lastScanAt,
            vault,
            hostPermissions,
          });
          break;
        }

        case 'START_SCAN': {
          sendResponse(await startScan(msg.tabId, msg.options || {}));
          break;
        }

        case 'PAUSE_SCAN': {
          sendResponse(setScanPaused(true));
          break;
        }

        case 'RESUME_SCAN': {
          sendResponse(setScanPaused(false));
          break;
        }

        case 'STOP_SCAN': {
          sendResponse(await stopScan());
          break;
        }

        case 'DISCOVERED_PHOTOS': {
          // Only accept scan discoveries from the exact tab being scanned
          if (!fromPhotosTab || sender.tab?.id !== scanState.tabId) {
            sendResponse({ ok: false, error: 'Tab mismatch' });
            break;
          }
          handleDiscoveredPhotos(msg.items);
          sendResponse({ ok: true });
          break;
        }

        case 'SCAN_SCROLLER_DONE': {
          if (!fromPhotosTab || sender.tab?.id !== scanState.tabId) {
            sendResponse({ ok: false, error: 'Tab mismatch' });
            break;
          }
          scanState.scrollerDone = true;
          scanState.statusText =
            hashQueue.length > 0 || activeHashWorkers > 0
              ? `Finishing encrypted fingerprints (${hashQueue.length} remaining)...`
              : 'Scan complete (encrypted)';
          if (hashQueue.length === 0 && activeHashWorkers === 0) {
            await finalizeScan('Scan complete (encrypted)');
          } else {
            broadcastStateNow();
          }
          sendResponse({ ok: true });
          break;
        }

        case 'START_ENRICH': {
          sendResponse(await startResolutionEnrich(msg.photoIds));
          break;
        }

        case 'STOP_ENRICH': {
          enrichState.cancelled = true;
          sendResponse({ ok: true });
          break;
        }

        case 'START_BULK_TRASH': {
          sendResponse(await startBulkTrash(msg.items, Boolean(msg.testSingle)));
          break;
        }

        case 'PAUSE_TRASH': {
          if (!fromExtPage && sender.tab?.id !== trashState.gridTabId) {
            sendResponse({ ok: false, error: 'Unauthorized' });
            break;
          }
          trashState.paused = true;
          trashState.statusText = 'Bulk trash paused';
          if (trashState.gridTabId) {
            Promise.resolve(ext.tabs.sendMessage(trashState.gridTabId, { type: 'CONTENT_PAUSE_TRASH' })).catch(() => {});
          }
          broadcastStateNow();
          sendResponse({ ok: true });
          break;
        }

        case 'RESUME_TRASH': {
          if (!fromExtPage && sender.tab?.id !== trashState.gridTabId) {
            sendResponse({ ok: false, error: 'Unauthorized' });
            break;
          }
          trashState.paused = false;
          trashState.statusText = 'Resuming bulk trash...';
          if (trashState.gridTabId) {
            Promise.resolve(ext.tabs.sendMessage(trashState.gridTabId, { type: 'CONTENT_RESUME_TRASH' })).catch(() => {});
          }
          broadcastStateNow();
          sendResponse({ ok: true });
          break;
        }

        case 'STOP_TRASH': {
          if (!fromExtPage && sender.tab?.id !== trashState.gridTabId) {
            sendResponse({ ok: false, error: 'Unauthorized' });
            break;
          }
          trashState.stopped = true;
          trashState.paused = false;
          trashState.statusText = 'Stopping bulk trash...';
          if (trashState.gridTabId) {
            Promise.resolve(ext.tabs.sendMessage(trashState.gridTabId, { type: 'CONTENT_STOP_TRASH' })).catch(() => {});
          }
          broadcastStateNow();
          sendResponse({ ok: true });
          break;
        }

        case 'BATCH_TRASH_PROGRESS': {
          if (!fromPhotosTab || sender.tab?.id !== trashState.gridTabId) {
            sendResponse({ ok: false, error: 'Tab mismatch' });
            break;
          }
          const sel = Number(msg.selectedInBatch) || 0;
          trashState.statusText = msg.committing
            ? `Moving batch of ${sel} photos to Trash at once...`
            : `Fast Batch Mode: selected ${sel} photo(s) in current batch...`;
          broadcastStateNow();
          sendResponse({ ok: true });
          break;
        }

        case 'BATCH_TRASH_COMMITTED': {
          if (!fromPhotosTab || sender.tab?.id !== trashState.gridTabId) {
            sendResponse({ ok: false, error: 'Tab mismatch' });
            break;
          }
          const ids = Array.isArray(msg.trashedIds) ? msg.trashedIds.filter((id) => isValidPhotoId(id)) : [];
          if (ids.length > 0) {
            await Promise.all(
              ids.map((id) => updatePhotoFields(id, { status: 'trashed', trashedAt: Date.now() }))
            );
            trashState.completed += ids.length;
            trashState.log.push({
              id: `BATCH (${ids.length})`,
              status: 'trashed',
              reason: `Moved ${ids.length} photos to Trash in 1 batch!`,
              at: Date.now(),
            });
            broadcastStateNow();
          }
          sendResponse({ ok: true });
          break;
        }

        case 'CLEAR_DB': {
          if (scanState.running || trashState.running) {
            sendResponse({ ok: false, error: 'Stop active scan/trash before clearing data.' });
            break;
          }
          await clearAllPhotos();
          knownIds = new Set();
          try {
            await setMeta('lastScanAt', null);
          } catch {
            // ignore if locked
          }
          broadcastStateNow();
          sendResponse({ ok: true });
          break;
        }

        case 'CRYPTO_SHRED': {
          if (scanState.running || trashState.running || enrichState.running) {
            sendResponse({ ok: false, error: 'Stop all active jobs before crypto-shredding.' });
            break;
          }
          await cryptoShredAllData();
          knownIds = new Set();
          trashState.log = [];
          broadcastStateNow();
          sendResponse({ ok: true, vault: await getVaultStatus() });
          break;
        }

        case 'VAULT_ENABLE_PASSPHRASE': {
          if (scanState.running || trashState.running || enrichState.running) {
            sendResponse({ ok: false, error: 'Stop active jobs before changing encryption mode.' });
            break;
          }
          const vault = await enablePassphraseLock(msg.passphrase);
          broadcastStateNow();
          sendResponse({ ok: true, vault });
          break;
        }

        case 'VAULT_UNLOCK': {
          const vault = await unlockVault(msg.passphrase);
          broadcastStateNow();
          sendResponse({ ok: true, vault });
          break;
        }

        case 'VAULT_LOCK': {
          if (scanState.running) await stopScan();
          if (trashState.running) trashState.stopped = true;
          const vault = await lockVault();
          knownIds = new Set();
          broadcastStateNow();
          sendResponse({ ok: true, vault });
          break;
        }

        case 'VAULT_CHANGE_PASSPHRASE': {
          const vault = await changePassphrase(msg.currentPassphrase, msg.newPassphrase);
          broadcastStateNow();
          sendResponse({ ok: true, vault });
          break;
        }

        case 'VAULT_DISABLE_PASSPHRASE': {
          if (scanState.running || trashState.running || enrichState.running) {
            sendResponse({ ok: false, error: 'Stop active jobs before changing encryption mode.' });
            break;
          }
          const vault = await disablePassphraseLock(msg.currentPassphrase);
          broadcastStateNow();
          sendResponse({ ok: true, vault });
          break;
        }

        case 'OPEN_DASHBOARD': {
          const url = ext.runtime.getURL('src/dashboard.html');
          const tabs = await ext.tabs.query({ url });
          if (tabs.length > 0) {
            await ext.tabs.update(tabs[0].id, { active: true });
            if (ext.windows?.update) {
              await ext.windows.update(tabs[0].windowId, { focused: true }).catch(() => {});
            }
          } else {
            await ext.tabs.create({ url });
          }
          sendResponse({ ok: true });
          break;
        }

        case 'MARK_PHOTO_ACTIVE': {
          if (!isValidPhotoId(msg.id)) {
            sendResponse({ ok: false, error: 'Invalid photo ID' });
            break;
          }
          await updatePhotoFields(msg.id, { status: 'active' });
          sendResponse({ ok: true });
          break;
        }

        case 'FETCH_PREVIEW_DATA_URL': {
          const base = msg.thumbBaseUrl;
          const variant = msg.variant === 'zoom' ? 'zoom' : 'preview';
          const gmUrl = buildThumbUrl(base, `${variant}_gm`);
          const stdUrl = buildThumbUrl(base, variant);
          const hashGmUrl = buildThumbUrl(base, 'hash_gm');
          const blob = await fetchImageBlobWithRetry(gmUrl, stdUrl, hashGmUrl, msg.rawThumbUrl);
          const bytes = new Uint8Array(await blob.arrayBuffer());
          let binary = '';
          const chunk = 0x8000;
          for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
          }
          const mime = blob.type && blob.type.startsWith('image/') ? blob.type : 'image/jpeg';
          sendResponse({ ok: true, dataUrl: `data:${mime};base64,${btoa(binary)}` });
          break;
        }

        case 'HEARTBEAT': {
          sendResponse({ ok: true });
          break;
        }

        default:
          sendResponse({ ok: false, error: 'Unknown command' });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || 'Operation failed', code: err?.code });
    }
  })();

  return true;
});
