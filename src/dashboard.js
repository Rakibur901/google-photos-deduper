import {
  ext,
  detectBrowserFamily,
  requestRequiredHostPermissions,
} from './lib/browser-api.js';
import {
  getAllPhotos,
  getPhotoStats,
  getVaultStatus,
  getMeta,
  setMeta,
  VaultLockedError,
} from './lib/db.js';
import { findDuplicateGroups } from './lib/clustering.js';
import {
  buildThumbUrl,
  isTrustedGooglePhotosUrl,
  isTrustedGoogleThumbUrl,
  sanitizeCsvCell,
} from './lib/url-utils.js';

// ─────────────────────────────────────────────────────────────
// State
// ─────────────────────────────────────────────────────────────

const PAGE_SIZE = 25;

let allPhotos = [];
let dbStats = { total: 0, active: 0, trashed: 0, videos: 0, enriched: 0 };
let currentGroups = [];
let dismissedMatchedGroups = [];
let dismissedEntries = []; // persisted in encrypted meta: [{ photoIds: string[], dismissedAt: number }]
let viewingDismissed = false;
let clusterStats = null;
let selectedToTrash = new Set();
let currentThreshold = 95.0;
let currentKeepRule = 'highest_res';
let currentPage = 1;
let bgState = null;
let vaultStatus = null;

let compareContext = null;

// In-memory Blob URL cache for authenticated FIFE/Google Photos previews (wiped on Vault Lock)
const previewUrlCache = new Map(); // key: `${id}:${variant}` -> objectUrl or dataUrl
const previewInFlight = new Map(); // key -> Promise<string|null>

function clearPreviewCache() {
  for (const url of previewUrlCache.values()) {
    if (typeof url === 'string' && url.startsWith('blob:')) {
      URL.revokeObjectURL(url);
    }
  }
  previewUrlCache.clear();
  previewInFlight.clear();
}

async function fetchAuthenticatedImageUrl(photo, variant = 'preview') {
  const key = `${photo.id}:${variant}`;
  if (previewUrlCache.has(key)) return previewUrlCache.get(key);
  if (previewInFlight.has(key)) return previewInFlight.get(key);

  const task = (async () => {
    const candidates = [
      buildThumbUrl(photo.thumbBaseUrl, `${variant}_gm`),
      buildThumbUrl(photo.thumbBaseUrl, variant),
      buildThumbUrl(photo.thumbBaseUrl, 'hash_gm'),
      photo.rawThumbUrl,
    ].filter((u, idx, arr) => u && isTrustedGoogleThumbUrl(u) && arr.indexOf(u) === idx);

    // 1. Try direct credentialed fetch from extension page (fast, creates Blob URL)
    for (const url of candidates) {
      try {
        const resp = await fetch(url, {
          credentials: 'include',
          referrerPolicy: 'no-referrer',
        });
        if (resp.ok) {
          const ct = (resp.headers.get('content-type') || '').toLowerCase();
          if (!ct || ct.startsWith('image/')) {
            const blob = await resp.blob();
            if (blob && blob.size > 100) {
              const objUrl = URL.createObjectURL(blob);
              previewUrlCache.set(key, objUrl);
              return objUrl;
            }
          }
        }
      } catch {
        // Try next candidate
      }
    }

    // 2. Fallback: ask background service worker (which already succeeded during scan!)
    try {
      const resp = await ext.runtime.sendMessage({
        type: 'FETCH_PREVIEW_DATA_URL',
        thumbBaseUrl: photo.thumbBaseUrl,
        rawThumbUrl: photo.rawThumbUrl || null,
        variant,
      });
      if (resp?.ok && typeof resp.dataUrl === 'string' && resp.dataUrl.startsWith('data:image/')) {
        previewUrlCache.set(key, resp.dataUrl);
        return resp.dataUrl;
      }
    } catch {
      // Ignore
    }

    return null;
  })();

  previewInFlight.set(key, task);
  try {
    return await task;
  } finally {
    previewInFlight.delete(key);
  }
}

function loadPhotoIntoImg(imgEl, photo, variant = 'preview') {
  const key = `${photo.id}:${variant}`;
  const cached = previewUrlCache.get(key);
  if (cached) {
    imgEl.src = cached;
    imgEl.classList.remove('img-loading', 'img-failed');
    return;
  }

  imgEl.removeAttribute('src');
  imgEl.classList.add('img-loading');
  imgEl.classList.remove('img-failed');
  imgEl.dataset.loadKey = key;

  fetchAuthenticatedImageUrl(photo, variant).then((url) => {
    // Guard against stale async completion after modal/page switched
    if (imgEl.dataset.loadKey !== key) return;
    imgEl.classList.remove('img-loading');
    if (url) {
      imgEl.src = url;
    } else {
      imgEl.classList.add('img-failed');
    }
  });
}

// ─────────────────────────────────────────────────────────────
// DOM Refs
// ─────────────────────────────────────────────────────────────

const mainApp = document.getElementById('mainApp');
const stickyFooter = document.getElementById('stickyFooter');
const vaultLockScreen = document.getElementById('vaultLockScreen');
const unlockForm = document.getElementById('unlockForm');
const unlockPassInput = document.getElementById('unlockPassInput');
const unlockError = document.getElementById('unlockError');
const btnLockShred = document.getElementById('btnLockShred');

const hostPermBanner = document.getElementById('hostPermBanner');
const btnDashGrantPerms = document.getElementById('btnDashGrantPerms');

const btnSecurity = document.getElementById('btnSecurity');
const secBtnLabel = document.getElementById('secBtnLabel');
const btnLockNow = document.getElementById('btnLockNow');

const kpiTotal = document.getElementById('kpiTotal');
const kpiElapsed = document.getElementById('kpiElapsed');
const kpiGroups = document.getElementById('kpiGroups');
const kpiDupCount = document.getElementById('kpiDupCount');
const kpiSelected = document.getElementById('kpiSelected');
const kpiSavings = document.getElementById('kpiSavings');
const kpiTrashed = document.getElementById('kpiTrashed');

const thresholdSlider = document.getElementById('thresholdSlider');
const thresholdDisplay = document.getElementById('thresholdDisplay');
const keepRuleSelect = document.getElementById('keepRuleSelect');
const presetPills = Array.from(document.querySelectorAll('.pill'));

const btnRefresh = document.getElementById('btnRefresh');
const btnExportCsv = document.getElementById('btnExportCsv');
const btnClearDb = document.getElementById('btnClearDb');
const btnEnrichRes = document.getElementById('btnEnrichRes');
const enrichHint = document.getElementById('enrichHint');
const btnAutoSelect = document.getElementById('btnAutoSelect');
const btnClearSel = document.getElementById('btnClearSel');
const btnToggleDismissed = document.getElementById('btnToggleDismissed');
const btnGoPhotos = document.getElementById('btnGoPhotos');

const btnTestOne = document.getElementById('btnTestOne');
const btnBulkTrash = document.getElementById('btnBulkTrash');

const liveBanner = document.getElementById('liveBanner');
const liveDot = document.getElementById('liveDot');
const liveTitle = document.getElementById('liveTitle');
const liveSub = document.getElementById('liveSub');
const liveActions = document.getElementById('liveActions');
const liveProgressFill = document.getElementById('liveProgressFill');
const trashLogBox = document.getElementById('trashLogBox');

const groupsContainer = document.getElementById('groupsContainer');
const emptyState = document.getElementById('emptyState');
const emptyTitle = document.getElementById('emptyTitle');
const emptyDesc = document.getElementById('emptyDesc');

const paginationTop = document.getElementById('paginationTop');
const paginationBottom = document.getElementById('paginationBottom');
const pageSummary = document.getElementById('pageSummary');
const pageSummaryBottom = document.getElementById('pageSummaryBottom');
const pageIndicatorTop = document.getElementById('pageIndicatorTop');
const pageIndicatorBottom = document.getElementById('pageIndicatorBottom');
const btnPrevTop = document.getElementById('btnPrevTop');
const btnNextTop = document.getElementById('btnNextTop');
const btnPrevBottom = document.getElementById('btnPrevBottom');
const btnNextBottom = document.getElementById('btnNextBottom');

// Confirm Modal
const confirmModal = document.getElementById('confirmModal');
const confirmBody = document.getElementById('confirmBody');
const confirmAllDeletedWarn = document.getElementById('confirmAllDeletedWarn');
const allDeletedCount = document.getElementById('allDeletedCount');
const btnCancelConfirm = document.getElementById('btnCancelConfirm');
const btnProceedConfirm = document.getElementById('btnProceedConfirm');

// Compare Modal
const compareModal = document.getElementById('compareModal');
const compareTitle = document.getElementById('compareTitle');
const compareLeftMeta = document.getElementById('compareLeftMeta');
const compareLeftImg = document.getElementById('compareLeftImg');
const compareRightBadge = document.getElementById('compareRightBadge');
const compareRightMeta = document.getElementById('compareRightMeta');
const compareRightImg = document.getElementById('compareRightImg');
const compareSimText = document.getElementById('compareSimText');
const compareOpenLink = document.getElementById('compareOpenLink');
const compareToggleBtn = document.getElementById('compareToggleBtn');
const btnCloseCompare = document.getElementById('btnCloseCompare');

// Security Modal
const securityModal = document.getElementById('securityModal');
const btnCloseSecurity = document.getElementById('btnCloseSecurity');
const secBrowserInfo = document.getElementById('secBrowserInfo');
const secVaultMode = document.getElementById('secVaultMode');
const secEnablePassBox = document.getElementById('secEnablePassBox');
const secManagePassBox = document.getElementById('secManagePassBox');
const newPassInput = document.getElementById('newPassInput');
const newPassConfirm = document.getElementById('newPassConfirm');
const btnEnablePass = document.getElementById('btnEnablePass');
const btnModalLockNow = document.getElementById('btnModalLockNow');
const curPassInput = document.getElementById('curPassInput');
const changePassInput = document.getElementById('changePassInput');
const btnChangePass = document.getElementById('btnChangePass');
const btnDisablePass = document.getElementById('btnDisablePass');
const secFeedback = document.getElementById('secFeedback');
const btnCryptoShred = document.getElementById('btnCryptoShred');

// ─────────────────────────────────────────────────────────────
// Formatting Helpers
// ─────────────────────────────────────────────────────────────

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatPhotoMeta(p) {
  const parts = [];
  if (p.origWidth && p.origHeight) {
    parts.push(`${p.origWidth} × ${p.origHeight}`);
  } else if (p.thumbWidth && p.thumbHeight) {
    parts.push(`~${p.aspect ? p.aspect.toFixed(2) : '1.00'} ratio`);
  }
  if (p.origBytes) {
    parts.push(formatBytes(p.origBytes));
  }
  if (p.dateLabel) {
    parts.push(p.dateLabel);
  }
  return parts.join(' · ') || 'No metadata';
}

function showSecFeedback(msg, isError = false) {
  secFeedback.textContent = msg;
  secFeedback.className = `form-feedback ${isError ? 'err' : 'ok'}`;
  secFeedback.classList.remove('hidden');
}

// ─────────────────────────────────────────────────────────────
// Vault Lock / Security UI State
// ─────────────────────────────────────────────────────────────

function renderVaultUI(vault) {
  vaultStatus = vault;
  const locked = Boolean(vault?.locked);

  vaultLockScreen.classList.toggle('hidden', !locked);
  mainApp.classList.toggle('hidden', locked);
  stickyFooter.classList.toggle('hidden', locked);

  if (vault?.mode === 'passphrase') {
    secBtnLabel.textContent = locked ? 'Vault Locked' : 'Passphrase Vault Active';
    btnLockNow.classList.toggle('hidden', locked);
    secVaultMode.textContent = 'Passphrase-Protected Vault (PBKDF2-SHA256 310k + AES-256-GCM)';
    secEnablePassBox.classList.add('hidden');
    secManagePassBox.classList.remove('hidden');
  } else {
    secBtnLabel.textContent = 'AES-256-GCM Encrypted';
    btnLockNow.classList.add('hidden');
    secVaultMode.textContent = 'Automatic Device-Bound Key (Non-Extractable Web Crypto Key)';
    secEnablePassBox.classList.remove('hidden');
    secManagePassBox.classList.add('hidden');
  }

  const family = detectBrowserFamily();
  const labels = {
    chromium: 'Chromium (Chrome / Brave / Arc)',
    edge: 'Microsoft Edge',
    firefox: 'Mozilla Firefox',
    safari: 'Apple Safari',
    opera: 'Opera',
    vivaldi: 'Vivaldi',
  };
  secBrowserInfo.textContent = labels[family] || family;
}

// ─────────────────────────────────────────────────────────────
// Clustering & Selection Engine
// ─────────────────────────────────────────────────────────────

function applyDefaultSelectionFromGroups() {
  selectedToTrash.clear();
  if (currentKeepRule === 'manual') return;

  for (const group of currentGroups) {
    for (const p of group.photos) {
      if (!p.recommendedKeep) {
        selectedToTrash.add(p.id);
      }
    }
  }
}

function buildDismissedPairSet() {
  const pairSet = new Set();
  for (const entry of dismissedEntries) {
    const ids = Array.isArray(entry?.photoIds) ? entry.photoIds : [];
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const a = ids[i];
        const b = ids[j];
        pairSet.add(a < b ? `${a}|${b}` : `${b}|${a}`);
      }
    }
  }
  return pairSet;
}

function isGroupDismissed(group, dismissedPairSet) {
  if (dismissedPairSet.size === 0 || group.photos.length < 2) return false;
  for (let i = 0; i < group.photos.length; i++) {
    for (let j = i + 1; j < group.photos.length; j++) {
      const a = group.photos[i].id;
      const b = group.photos[j].id;
      const key = a < b ? `${a}|${b}` : `${b}|${a}`;
      if (!dismissedPairSet.has(key)) return false;
    }
  }
  return true;
}

async function dismissGroup(group) {
  const photoIds = group.photos.map((p) => p.id);
  for (const id of photoIds) {
    selectedToTrash.delete(id);
  }
  dismissedEntries.push({ photoIds, dismissedAt: Date.now() });
  await setMeta('dismissedGroups', dismissedEntries);
  runClustering(false, true);
}

async function restoreDismissedGroup(group) {
  const groupIdSet = new Set(group.photos.map((p) => p.id));
  // Remove any saved dismissed entry that shares >= 2 photos with this group
  dismissedEntries = dismissedEntries.filter((entry) => {
    const ids = Array.isArray(entry?.photoIds) ? entry.photoIds : [];
    let overlap = 0;
    for (const id of ids) {
      if (groupIdSet.has(id)) overlap++;
    }
    return overlap < 2;
  });
  await setMeta('dismissedGroups', dismissedEntries);
  if (dismissedEntries.length === 0) viewingDismissed = false;
  runClustering(false, true);
}

function runClustering(resetSelection = true, preservePage = false) {
  const result = findDuplicateGroups(allPhotos, {
    threshold: currentThreshold,
    keepRule: currentKeepRule,
    includeVideos: false,
    excludeTrashed: true,
  });

  const dismissedPairSet = buildDismissedPairSet();
  const active = [];
  const dismissed = [];

  for (const g of result.groups) {
    if (isGroupDismissed(g, dismissedPairSet)) {
      dismissed.push(g);
    } else {
      active.push(g);
    }
  }

  currentGroups = active;
  dismissedMatchedGroups = dismissed;
  if (dismissedMatchedGroups.length === 0) {
    viewingDismissed = false;
  }

  clusterStats = {
    ...result.stats,
    groupCount: active.length,
    duplicatePhotoCount: active.reduce((acc, g) => acc + (g.count - 1), 0),
  };
  if (!preservePage) {
    currentPage = 1;
  }

  if (resetSelection) {
    applyDefaultSelectionFromGroups();
  } else {
    const activeIds = new Set();
    for (const g of currentGroups) {
      for (const p of g.photos) activeIds.add(p.id);
    }
    for (const id of Array.from(selectedToTrash)) {
      if (!activeIds.has(id)) selectedToTrash.delete(id);
    }
  }

  renderKPIs();
  renderGroupsPage();
  updateFooterButtons();
}

async function loadDataAndCluster(resetSelection = true) {
  const vault = await getVaultStatus();
  renderVaultUI(vault);
  if (vault.locked) {
    allPhotos = [];
    currentGroups = [];
    dismissedMatchedGroups = [];
    selectedToTrash.clear();
    return;
  }

  try {
    allPhotos = await getAllPhotos();
    dbStats = await getPhotoStats();
    const savedDismissed = await getMeta('dismissedGroups', []);
    dismissedEntries = Array.isArray(savedDismissed) ? savedDismissed : [];
    runClustering(resetSelection);
  } catch (err) {
    if (err instanceof VaultLockedError) {
      renderVaultUI(await getVaultStatus());
    }
  }
}

// ─────────────────────────────────────────────────────────────
// XSS-Free DOM Rendering
// ─────────────────────────────────────────────────────────────

function renderKPIs() {
  kpiTotal.textContent = (dbStats.active || 0).toLocaleString();
  kpiTrashed.textContent = (dbStats.trashed || 0).toLocaleString();
  kpiGroups.textContent = currentGroups.length.toLocaleString();

  if (clusterStats) {
    kpiElapsed.textContent = `Clustered in ${clusterStats.elapsedMs} ms`;
    const nearHint =
      clusterStats.nearMatchPairs > 0 && currentThreshold > 90
        ? ` (+${clusterStats.nearMatchPairs.toLocaleString()} near pairs just below ${currentThreshold.toFixed(0)}%)`
        : '';
    kpiDupCount.textContent = `${clusterStats.duplicatePhotoCount.toLocaleString()} extra duplicate copies${nearHint}`;
  }

  kpiSelected.textContent = selectedToTrash.size.toLocaleString();

  let knownBytes = 0;
  let knownCount = 0;
  const photoMap = new Map(allPhotos.map((p) => [p.id, p]));
  for (const id of selectedToTrash) {
    const p = photoMap.get(id);
    if (p && p.origBytes) {
      knownBytes += p.origBytes;
      knownCount++;
    }
  }

  if (knownCount > 0) {
    kpiSavings.textContent = `Est. storage freed: ${formatBytes(knownBytes)}${
      knownCount < selectedToTrash.size ? ` (from ${knownCount} checked)` : ''
    }`;
  } else {
    kpiSavings.textContent = 'Click any photo card to toggle KEEP / TRASH';
  }

  const dupPhotoIds = getDuplicatePhotoIds();
  const unenriched = dupPhotoIds.filter((id) => {
    const p = photoMap.get(id);
    return p && (!p.origWidth || !p.origHeight);
  });
  btnEnrichRes.disabled = unenriched.length === 0 || Boolean(bgState?.enrich?.running);
  enrichHint.textContent =
    dupPhotoIds.length === 0
      ? 'No duplicate groups to inspect yet.'
      : unenriched.length === 0
      ? `All ${dupPhotoIds.length.toLocaleString()} duplicate photos have exact original resolution.`
      : `${unenriched.length.toLocaleString()} matched photo(s) can be checked for exact original resolution & MB.`;

  // Dismissed groups toggle button
  const dismissedCount = dismissedMatchedGroups.length;
  btnToggleDismissed.classList.toggle('hidden', dismissedCount === 0 && !viewingDismissed);
  btnToggleDismissed.classList.toggle('btn-toggle-active', viewingDismissed);
  btnToggleDismissed.textContent = viewingDismissed
    ? `← Back to Active (${currentGroups.length})`
    : `Dismissed (${dismissedCount})`;
}

function updateFooterButtons() {
  const count = selectedToTrash.size;
  const busy = Boolean(bgState?.trash?.running);
  btnTestOne.disabled = count === 0 || busy;
  btnBulkTrash.disabled = count === 0 || busy;
  btnBulkTrash.textContent =
    count === 0 ? 'Move 0 Selected to Trash' : `Move ${count.toLocaleString()} Selected to Trash`;
}

function getDuplicatePhotoIds() {
  const ids = [];
  for (const g of currentGroups) {
    for (const p of g.photos) ids.push(p.id);
  }
  return ids;
}

function countAllTrashGroups() {
  let count = 0;
  for (const g of currentGroups) {
    if (g.photos.every((p) => selectedToTrash.has(p.id))) count++;
  }
  return count;
}

function buildPhotoCardElement(group, referencePhoto, p) {
  const isTrash = selectedToTrash.has(p.id);
  const pEl = document.createElement('div');
  pEl.className = `photo-card ${isTrash ? 'state-trash' : 'state-keep'}`;

  // Thumbnail wrap
  const thumbWrap = document.createElement('div');
  thumbWrap.className = 'photo-thumb-wrap';

  const img = document.createElement('img');
  img.alt = 'Loading preview...';
  img.referrerPolicy = 'no-referrer';
  loadPhotoIntoImg(img, p, 'preview');
  thumbWrap.appendChild(img);

  const badge = document.createElement('span');
  badge.className = `photo-state-badge ${isTrash ? 'badge-trash' : 'badge-keep'}`;
  badge.textContent = isTrash ? 'TRASH' : 'KEEP';
  thumbWrap.appendChild(badge);

  const simTag = document.createElement('span');
  simTag.className = 'photo-sim-tag';
  simTag.textContent = `${p.similarityToKeep.toFixed(1)}%`;
  thumbWrap.appendChild(simTag);

  pEl.appendChild(thumbWrap);

  // Meta section
  const meta = document.createElement('div');
  meta.className = 'photo-meta';

  const metaLine = document.createElement('div');
  metaLine.className = 'photo-meta-line';

  const resStrong = document.createElement('strong');
  resStrong.textContent =
    p.origWidth && p.origHeight
      ? `${p.origWidth} × ${p.origHeight}`
      : p.thumbWidth && p.thumbHeight
      ? `Aspect ${(p.aspect || 1).toFixed(2)}`
      : 'Scanned';
  metaLine.appendChild(resStrong);

  const sizeSpan = document.createElement('span');
  sizeSpan.textContent = p.origBytes ? formatBytes(p.origBytes) : '';
  metaLine.appendChild(sizeSpan);
  meta.appendChild(metaLine);

  const dateDiv = document.createElement('div');
  dateDiv.className = 'photo-date';
  dateDiv.title = p.ariaLabel || p.dateLabel || '';
  dateDiv.textContent = p.dateLabel || p.id.slice(0, 18);
  meta.appendChild(dateDiv);

  const tools = document.createElement('div');
  tools.className = 'photo-card-tools';

  const zoomBtn = document.createElement('button');
  zoomBtn.type = 'button';
  zoomBtn.className = 'micro-btn';
  zoomBtn.textContent = 'Compare';
  zoomBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openCompareModal(group, referencePhoto.id === p.id ? group.photos[1] || p : referencePhoto, p);
  });
  tools.appendChild(zoomBtn);

  const openLink = document.createElement('a');
  openLink.className = 'micro-btn';
  if (isTrustedGooglePhotosUrl(p.url)) {
    openLink.href = p.url;
  }
  openLink.target = '_blank';
  openLink.rel = 'noopener noreferrer';
  openLink.textContent = 'Open ↗';
  tools.appendChild(openLink);

  meta.appendChild(tools);
  pEl.appendChild(meta);

  pEl.addEventListener('click', (e) => {
    if (viewingDismissed || e.target.closest('.photo-card-tools')) return;
    if (selectedToTrash.has(p.id)) selectedToTrash.delete(p.id);
    else selectedToTrash.add(p.id);
    renderKPIs();
    renderGroupsPage();
    updateFooterButtons();
  });

  return pEl;
}

function renderGroupsPage() {
  const displayGroups = viewingDismissed ? dismissedMatchedGroups : currentGroups;
  const totalGroups = displayGroups.length;
  const totalPages = Math.max(1, Math.ceil(totalGroups / PAGE_SIZE));
  if (currentPage > totalPages) currentPage = totalPages;

  if (totalGroups === 0) {
    paginationTop.classList.add('hidden');
    paginationBottom.classList.add('hidden');
    groupsContainer.replaceChildren(emptyState);
    emptyState.classList.remove('hidden');

    if (viewingDismissed) {
      emptyTitle.textContent = 'No dismissed groups';
      emptyDesc.textContent = 'Groups you dismiss with "Keep & Dismiss" appear here so you can restore them anytime.';
    } else if (dbStats.active === 0) {
      emptyTitle.textContent = 'No photos scanned yet';
      emptyDesc.textContent =
        'Open photos.google.com, click the Google Photos Deduper extension icon in your browser toolbar, and click Scan Current Google Photos Tab.';
    } else {
      emptyTitle.textContent = `No duplicates found at ${currentThreshold.toFixed(1)}% threshold`;
      emptyDesc.textContent = `Scanned ${dbStats.active.toLocaleString()} active photos. Try lowering the threshold slightly (e.g., 95% or 92%) or scan more of your Google Photos library.`;
    }
    return;
  }

  emptyState.classList.add('hidden');

  const startIdx = (currentPage - 1) * PAGE_SIZE;
  const endIdx = Math.min(totalGroups, startIdx + PAGE_SIZE);
  const slice = displayGroups.slice(startIdx, endIdx);

  const summaryText = viewingDismissed
    ? `Showing dismissed groups ${startIdx + 1}–${endIdx} of ${totalGroups.toLocaleString()} (safely kept in Google Photos)`
    : `Showing groups ${startIdx + 1}–${endIdx} of ${totalGroups.toLocaleString()} (${currentThreshold.toFixed(1)}%+ visual match)`;
  pageSummary.textContent = summaryText;
  pageSummaryBottom.textContent = summaryText;
  pageIndicatorTop.textContent = `Page ${currentPage} / ${totalPages}`;
  pageIndicatorBottom.textContent = `Page ${currentPage} / ${totalPages}`;

  const showPager = totalPages > 1;
  paginationTop.classList.toggle('hidden', !showPager);
  paginationBottom.classList.toggle('hidden', !showPager);
  btnPrevTop.disabled = currentPage <= 1;
  btnPrevBottom.disabled = currentPage <= 1;
  btnNextTop.disabled = currentPage >= totalPages;
  btnNextBottom.disabled = currentPage >= totalPages;

  const frag = document.createDocumentFragment();

  for (const group of slice) {
    const allTrash = !viewingDismissed && group.photos.every((p) => selectedToTrash.has(p.id));
    const card = document.createElement('article');
    card.className = `group-card${allTrash ? ' warn-all-trash' : ''}`;

    const header = document.createElement('div');
    header.className = 'group-header';

    const badges = document.createElement('div');
    badges.className = 'group-badges';

    const simPill = document.createElement('span');
    const simClass =
      group.maxSimilarity >= 99.0 ? 'sim-exact' : group.maxSimilarity >= 97.0 ? 'sim-high' : 'sim-med';
    simPill.className = `sim-pill ${simClass}`;
    simPill.textContent = `${group.maxSimilarity.toFixed(1)}% match`;
    badges.appendChild(simPill);

    const countPill = document.createElement('span');
    countPill.className = 'count-pill';
    countPill.textContent = `${group.count} photos`;
    badges.appendChild(countPill);

    if (viewingDismissed) {
      const keptPill = document.createElement('span');
      keptPill.className = 'sim-pill sim-exact';
      keptPill.textContent = 'Kept in Google Photos';
      badges.appendChild(keptPill);
    } else if (allTrash) {
      const warnPill = document.createElement('span');
      warnPill.className = 'warn-pill';
      warnPill.textContent = '⚠️ All copies marked for Trash';
      badges.appendChild(warnPill);
    }

    const actions = document.createElement('div');
    actions.className = 'group-actions';

    if (viewingDismissed) {
      const btnRestore = document.createElement('button');
      btnRestore.className = 'btn btn-primary btn-sm';
      btnRestore.textContent = 'Restore to Review';
      btnRestore.addEventListener('click', () => restoreDismissedGroup(group));
      actions.append(btnRestore);
    } else {
      const btnKeepBest = document.createElement('button');
      btnKeepBest.className = 'btn btn-secondary btn-sm';
      btnKeepBest.textContent = 'Keep Best Only';
      btnKeepBest.addEventListener('click', () => {
        for (const p of group.photos) {
          if (p.recommendedKeep) selectedToTrash.delete(p.id);
          else selectedToTrash.add(p.id);
        }
        renderKPIs();
        renderGroupsPage();
        updateFooterButtons();
      });

      const btnKeepAll = document.createElement('button');
      btnKeepAll.className = 'btn btn-secondary btn-sm';
      btnKeepAll.textContent = 'Keep All';
      btnKeepAll.addEventListener('click', () => {
        for (const p of group.photos) selectedToTrash.delete(p.id);
        renderKPIs();
        renderGroupsPage();
        updateFooterButtons();
      });

      const btnDismiss = document.createElement('button');
      btnDismiss.className = 'btn btn-success-ghost btn-sm';
      btnDismiss.textContent = 'Keep & Dismiss';
      btnDismiss.title = 'Keep all photos safely in Google Photos and hide this group from the duplicate list';
      btnDismiss.addEventListener('click', () => dismissGroup(group));

      const btnDeleteAll = document.createElement('button');
      btnDeleteAll.className = 'btn btn-danger-ghost btn-sm';
      btnDeleteAll.textContent = 'Delete All';
      btnDeleteAll.title = 'Mark all photos in this group to move to Trash';
      btnDeleteAll.addEventListener('click', () => {
        for (const p of group.photos) selectedToTrash.add(p.id);
        renderKPIs();
        renderGroupsPage();
        updateFooterButtons();
      });

      actions.append(btnKeepBest, btnKeepAll, btnDismiss, btnDeleteAll);
    }

    header.append(badges, actions);
    card.appendChild(header);

    const grid = document.createElement('div');
    grid.className = 'photos-grid';
    const referencePhoto = group.photos.find((p) => !selectedToTrash.has(p.id)) || group.photos[0];

    for (const p of group.photos) {
      grid.appendChild(buildPhotoCardElement(group, referencePhoto, p));
    }

    card.appendChild(grid);
    frag.appendChild(card);
  }

  groupsContainer.replaceChildren(frag);
}

// ─────────────────────────────────────────────────────────────
// Live Background Banner
// ─────────────────────────────────────────────────────────────

function renderLiveBanner(state) {
  bgState = state;
  const scan = state?.scan;
  const enrich = state?.enrich;
  const trash = state?.trash;

  const hasTrashFinishedMsg = !trash?.running && trash?.log?.length > 0;

  if (trash?.running || hasTrashFinishedMsg) {
    liveBanner.classList.remove('hidden');
    liveDot.className = `live-dot ${trash.running ? (trash.paused ? 'paused' : '') : 'done'}`;
    liveTitle.textContent = trash.statusText || 'Moving duplicates to Trash...';
    const done = trash.completed + trash.failed;
    const pct = trash.total > 0 ? Math.round((done / trash.total) * 100) : 0;
    liveSub.textContent = `${trash.completed} moved to Trash · ${trash.failed} failed · ${done} / ${trash.total} processed`;
    liveProgressFill.style.width = `${pct}%`;

    liveActions.replaceChildren();
    if (trash.running) {
      const pauseBtn = document.createElement('button');
      pauseBtn.className = 'btn btn-secondary btn-sm';
      pauseBtn.textContent = trash.paused ? 'Resume' : 'Pause';
      pauseBtn.onclick = () =>
        ext.runtime.sendMessage({ type: trash.paused ? 'RESUME_TRASH' : 'PAUSE_TRASH' });

      const stopBtn = document.createElement('button');
      stopBtn.className = 'btn btn-danger-ghost btn-sm';
      stopBtn.textContent = 'Stop';
      stopBtn.onclick = () => ext.runtime.sendMessage({ type: 'STOP_TRASH' });

      liveActions.append(pauseBtn, stopBtn);
    } else {
      const refreshBtn = document.createElement('button');
      refreshBtn.className = 'btn btn-primary btn-sm';
      refreshBtn.textContent = 'Refresh Groups';
      refreshBtn.onclick = () => {
        liveBanner.classList.add('hidden');
        loadDataAndCluster(false);
      };
      liveActions.append(refreshBtn);
    }

    if (trash.log && trash.log.length > 0) {
      trashLogBox.classList.remove('hidden');
      const frag = document.createDocumentFragment();
      for (const entry of trash.log.slice().reverse()) {
        const line = document.createElement('div');
        line.className =
          entry.status === 'trashed' ? 'log-ok' : entry.status === 'skipped' ? 'log-skip' : 'log-fail';
        const time = new Date(entry.at).toLocaleTimeString();
        line.textContent = `[${time}] ${String(entry.id || '').slice(0, 14)}… — ${entry.reason || ''}`;
        frag.appendChild(line);
      }
      trashLogBox.replaceChildren(frag);
    }
    updateFooterButtons();
    return;
  }

  trashLogBox.classList.add('hidden');

  if (enrich?.running) {
    liveBanner.classList.remove('hidden');
    liveDot.className = 'live-dot';
    liveTitle.textContent = 'Checking exact original resolutions & file sizes...';
    const pct = enrich.total > 0 ? Math.round((enrich.completed / enrich.total) * 100) : 0;
    liveSub.textContent = `${enrich.completed} / ${enrich.total} duplicate photos checked (${pct}%)`;
    liveProgressFill.style.width = `${pct}%`;

    liveActions.replaceChildren();
    const stopBtn = document.createElement('button');
    stopBtn.className = 'btn btn-secondary btn-sm';
    stopBtn.textContent = 'Cancel';
    stopBtn.onclick = () => ext.runtime.sendMessage({ type: 'STOP_ENRICH' });
    liveActions.append(stopBtn);
    return;
  }

  if (scan?.running) {
    liveBanner.classList.remove('hidden');
    liveDot.className = `live-dot ${scan.paused ? 'paused' : ''}`;
    liveTitle.textContent = scan.statusText || 'Scanning Google Photos...';
    const pct =
      scan.queuedCount > 0 ? Math.min(99, Math.round((scan.hashedCount / scan.queuedCount) * 100)) : 15;
    liveSub.textContent = `New found: ${scan.discoveredCount.toLocaleString()} · Encrypted: ${scan.hashedCount.toLocaleString()} · Cached skipped: ${scan.skippedExisting.toLocaleString()}${
      scan.errorCount ? ` · Failed fetches: ${scan.errorCount.toLocaleString()}` : ''
    }`;
    liveProgressFill.style.width = `${pct}%`;

    liveActions.replaceChildren();
    const pauseBtn = document.createElement('button');
    pauseBtn.className = 'btn btn-secondary btn-sm';
    pauseBtn.textContent = scan.paused ? 'Resume' : 'Pause';
    pauseBtn.onclick = () =>
      ext.runtime.sendMessage({ type: scan.paused ? 'RESUME_SCAN' : 'PAUSE_SCAN' });

    const stopBtn = document.createElement('button');
    stopBtn.className = 'btn btn-danger-ghost btn-sm';
    stopBtn.textContent = 'Stop Scan';
    stopBtn.onclick = () => ext.runtime.sendMessage({ type: 'STOP_SCAN' });

    liveActions.append(pauseBtn, stopBtn);
    return;
  }

  liveBanner.classList.add('hidden');
  updateFooterButtons();
}

// ─────────────────────────────────────────────────────────────
// Compare Modal
// ─────────────────────────────────────────────────────────────

function openCompareModal(group, leftPhoto, rightPhoto) {
  compareContext = { group, leftPhoto, rightPhoto };
  compareTitle.textContent = `Side-by-Side Comparison (${group.maxSimilarity.toFixed(1)}% group)`;

  loadPhotoIntoImg(compareLeftImg, leftPhoto, 'zoom');
  compareLeftMeta.textContent = formatPhotoMeta(leftPhoto);

  loadPhotoIntoImg(compareRightImg, rightPhoto, 'zoom');
  compareRightMeta.textContent = formatPhotoMeta(rightPhoto);

  const isTrash = selectedToTrash.has(rightPhoto.id);
  compareRightBadge.className = isTrash ? 'badge-trash' : 'badge-keep';
  compareRightBadge.textContent = isTrash ? 'MARKED FOR TRASH' : 'MARKED TO KEEP';

  compareSimText.textContent = `Visual similarity to kept copy: ${rightPhoto.similarityToKeep.toFixed(1)}%`;
  compareOpenLink.href = isTrustedGooglePhotosUrl(rightPhoto.url) ? rightPhoto.url : '#';
  compareToggleBtn.textContent = isTrash ? 'Switch to KEEP' : 'Switch to TRASH';

  compareModal.classList.remove('hidden');
}

btnCloseCompare.addEventListener('click', () => compareModal.classList.add('hidden'));
compareModal.addEventListener('click', (e) => {
  if (e.target === compareModal) compareModal.classList.add('hidden');
});

compareToggleBtn.addEventListener('click', () => {
  if (!compareContext) return;
  const { group, leftPhoto, rightPhoto } = compareContext;
  if (selectedToTrash.has(rightPhoto.id)) selectedToTrash.delete(rightPhoto.id);
  else selectedToTrash.add(rightPhoto.id);
  openCompareModal(group, leftPhoto, rightPhoto);
  renderKPIs();
  renderGroupsPage();
  updateFooterButtons();
});

// ─────────────────────────────────────────────────────────────
// Security & Passphrase Vault Event Wiring
// ─────────────────────────────────────────────────────────────

btnSecurity.addEventListener('click', async () => {
  secFeedback.classList.add('hidden');
  renderVaultUI(await getVaultStatus());
  securityModal.classList.remove('hidden');
});

btnCloseSecurity.addEventListener('click', () => securityModal.classList.add('hidden'));
securityModal.addEventListener('click', (e) => {
  if (e.target === securityModal) securityModal.classList.add('hidden');
});

btnEnablePass.addEventListener('click', async () => {
  const p1 = newPassInput.value;
  const p2 = newPassConfirm.value;
  if (!p1 || p1.length < 8) {
    showSecFeedback('Passphrase must be at least 8 characters long.', true);
    return;
  }
  if (p1 !== p2) {
    showSecFeedback('Passphrases do not match.', true);
    return;
  }
  btnEnablePass.disabled = true;
  showSecFeedback('Deriving PBKDF2 key & re-encrypting database...', false);
  const resp = await ext.runtime.sendMessage({ type: 'VAULT_ENABLE_PASSPHRASE', passphrase: p1 });
  btnEnablePass.disabled = false;
  newPassInput.value = '';
  newPassConfirm.value = '';

  if (resp?.ok) {
    renderVaultUI(resp.vault);
    showSecFeedback('Passphrase Vault enabled! All records re-encrypted with AES-256-GCM.', false);
  } else {
    showSecFeedback(resp?.error || 'Failed to enable passphrase lock.', true);
  }
});

async function triggerLockNow() {
  clearPreviewCache();
  const resp = await ext.runtime.sendMessage({ type: 'VAULT_LOCK' });
  securityModal.classList.add('hidden');
  if (resp?.ok) {
    allPhotos = [];
    currentGroups = [];
    selectedToTrash.clear();
    renderVaultUI(resp.vault);
  }
}

btnLockNow.addEventListener('click', triggerLockNow);
btnModalLockNow.addEventListener('click', triggerLockNow);

btnChangePass.addEventListener('click', async () => {
  const cur = curPassInput.value;
  const next = changePassInput.value;
  if (!cur || !next || next.length < 8) {
    showSecFeedback('Enter current passphrase and a new passphrase (min 8 chars).', true);
    return;
  }
  const resp = await ext.runtime.sendMessage({
    type: 'VAULT_CHANGE_PASSPHRASE',
    currentPassphrase: cur,
    newPassphrase: next,
  });
  curPassInput.value = '';
  changePassInput.value = '';
  if (resp?.ok) {
    showSecFeedback('Vault passphrase updated successfully.', false);
  } else {
    showSecFeedback(resp?.error || 'Could not change passphrase.', true);
  }
});

btnDisablePass.addEventListener('click', async () => {
  const cur = curPassInput.value;
  if (!cur) {
    showSecFeedback('Enter your current passphrase to switch back to automatic key.', true);
    return;
  }
  const resp = await ext.runtime.sendMessage({
    type: 'VAULT_DISABLE_PASSPHRASE',
    currentPassphrase: cur,
  });
  curPassInput.value = '';
  changePassInput.value = '';
  if (resp?.ok) {
    renderVaultUI(resp.vault);
    showSecFeedback('Switched back to automatic non-extractable device key (still AES-256-GCM encrypted).', false);
  } else {
    showSecFeedback(resp?.error || 'Incorrect passphrase.', true);
  }
});

async function handleCryptoShred() {
  if (
    !confirm(
      'CRYPTO-SHRED VAULT?\n\nThis permanently destroys all local encryption keys and scanned fingerprints in this extension. (Your photos in Google Photos are NOT deleted.)'
    )
  ) {
    return;
  }
  const resp = await ext.runtime.sendMessage({ type: 'CRYPTO_SHRED' });
  if (!resp?.ok) {
    alert(resp?.error || 'Could not crypto-shred vault.');
    return;
  }
  securityModal.classList.add('hidden');
  selectedToTrash.clear();
  await loadDataAndCluster(true);
}

btnCryptoShred.addEventListener('click', handleCryptoShred);
btnLockShred.addEventListener('click', handleCryptoShred);

unlockForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  unlockError.classList.add('hidden');
  const pass = unlockPassInput.value;
  const resp = await ext.runtime.sendMessage({ type: 'VAULT_UNLOCK', passphrase: pass });
  unlockPassInput.value = '';
  if (resp?.ok) {
    renderVaultUI(resp.vault);
    await loadDataAndCluster(true);
  } else {
    unlockError.textContent = resp?.error || 'Incorrect passphrase.';
    unlockError.classList.remove('hidden');
  }
});

btnDashGrantPerms.addEventListener('click', async () => {
  const granted = await requestRequiredHostPermissions();
  hostPermBanner.classList.toggle('hidden', granted);
});

// ─────────────────────────────────────────────────────────────
// Dashboard Control Event Wiring
// ─────────────────────────────────────────────────────────────

let sliderTimer = null;
function setThreshold(val) {
  currentThreshold = Math.max(85, Math.min(100, parseFloat(val) || 95));
  thresholdSlider.value = String(currentThreshold);
  thresholdDisplay.textContent = `${currentThreshold.toFixed(1)}%`;
  for (const pill of presetPills) {
    pill.classList.toggle('active', parseFloat(pill.dataset.threshold) === currentThreshold);
  }
  clearTimeout(sliderTimer);
  sliderTimer = setTimeout(() => runClustering(true), 80);
}

thresholdSlider.addEventListener('input', (e) => setThreshold(e.target.value));
for (const pill of presetPills) {
  pill.addEventListener('click', () => setThreshold(pill.dataset.threshold));
}

keepRuleSelect.addEventListener('change', (e) => {
  currentKeepRule = e.target.value;
  runClustering(true);
});

btnAutoSelect.addEventListener('click', () => {
  applyDefaultSelectionFromGroups();
  renderKPIs();
  renderGroupsPage();
  updateFooterButtons();
});

btnClearSel.addEventListener('click', () => {
  selectedToTrash.clear();
  renderKPIs();
  renderGroupsPage();
  updateFooterButtons();
});

btnToggleDismissed.addEventListener('click', () => {
  viewingDismissed = !viewingDismissed;
  currentPage = 1;
  renderKPIs();
  renderGroupsPage();
});

btnRefresh.addEventListener('click', () => loadDataAndCluster(true));

btnGoPhotos.addEventListener('click', () => {
  ext.tabs.create({ url: 'https://photos.google.com/' });
});

btnEnrichRes.addEventListener('click', async () => {
  const ids = getDuplicatePhotoIds();
  if (ids.length === 0) return;
  await ext.runtime.sendMessage({ type: 'START_ENRICH', photoIds: ids });
});

btnClearDb.addEventListener('click', async () => {
  if (!confirm('Clear all locally encrypted photo fingerprints? (Does NOT delete any Google Photos.)')) {
    return;
  }
  const resp = await ext.runtime.sendMessage({ type: 'CLEAR_DB' });
  if (!resp?.ok) {
    alert(resp?.error || 'Could not clear index.');
    return;
  }
  selectedToTrash.clear();
  await loadDataAndCluster(true);
});

btnExportCsv.addEventListener('click', () => {
  if (currentGroups.length === 0) {
    alert('No duplicate groups to export.');
    return;
  }
  if (!confirm('Exported CSV files are unencrypted plaintext containing your Google Photos URLs and dates. Continue?')) {
    return;
  }
  const rows = [
    ['group_index', 'similarity_pct', 'action', 'photo_id', 'resolution', 'bytes', 'date', 'url'],
  ];
  currentGroups.forEach((g, idx) => {
    for (const p of g.photos) {
      rows.push([
        idx + 1,
        p.similarityToKeep.toFixed(1),
        selectedToTrash.has(p.id) ? 'TRASH' : 'KEEP',
        p.id,
        p.origWidth && p.origHeight ? `${p.origWidth}x${p.origHeight}` : '',
        p.origBytes || '',
        p.dateLabel || '',
        p.url,
      ]);
    }
  });
  const csv = rows.map((r) => r.map(sanitizeCsvCell).join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `google-photos-duplicates-${currentThreshold}pct.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});

function goPage(delta) {
  currentPage += delta;
  renderGroupsPage();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
btnPrevTop.addEventListener('click', () => goPage(-1));
btnNextTop.addEventListener('click', () => goPage(1));
btnPrevBottom.addEventListener('click', () => goPage(-1));
btnNextBottom.addEventListener('click', () => goPage(1));

function buildSelectedQueue() {
  const photoMap = new Map(allPhotos.map((p) => [p.id, p]));
  const queue = [];
  for (const id of selectedToTrash) {
    const p = photoMap.get(id);
    if (p && p.status !== 'trashed' && isTrustedGooglePhotosUrl(p.url)) {
      queue.push({ id: p.id, url: p.url });
    }
  }
  return queue;
}

btnTestOne.addEventListener('click', async () => {
  const queue = buildSelectedQueue();
  if (queue.length === 0) return;
  const resp = await ext.runtime.sendMessage({
    type: 'START_BULK_TRASH',
    items: queue.slice(0, 1),
    testSingle: true,
  });
  if (!resp?.ok) alert(resp?.error || 'Could not start test.');
});

btnBulkTrash.addEventListener('click', () => {
  const queue = buildSelectedQueue();
  if (queue.length === 0) return;

  confirmBody.replaceChildren(
    document.createTextNode('You are about to move '),
    Object.assign(document.createElement('strong'), {
      textContent: `${queue.length.toLocaleString()} duplicate photo${queue.length === 1 ? '' : 's'}`,
    }),
    document.createTextNode(' to your Google Photos Trash.')
  );

  const warnCount = countAllTrashGroups();
  allDeletedCount.textContent = String(warnCount);
  confirmAllDeletedWarn.classList.toggle('hidden', warnCount === 0);

  confirmModal.classList.remove('hidden');
});

btnCancelConfirm.addEventListener('click', () => confirmModal.classList.add('hidden'));
confirmModal.addEventListener('click', (e) => {
  if (e.target === confirmModal) confirmModal.classList.add('hidden');
});

btnProceedConfirm.addEventListener('click', async () => {
  confirmModal.classList.add('hidden');
  const queue = buildSelectedQueue();
  if (queue.length === 0) return;
  const resp = await ext.runtime.sendMessage({
    type: 'START_BULK_TRASH',
    items: queue,
    testSingle: false,
  });
  if (!resp?.ok) alert(resp?.error || 'Could not start bulk trash.');
});

// Listen for background state updates
let wasEnrichRunning = false;
let wasScanRunning = false;
let wasTrashRunning = false;

ext.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'STATE_UPDATE' && msg.state) {
    const s = msg.state;
    renderLiveBanner(s);

    if ((wasEnrichRunning && !s.enrich?.running) || (wasScanRunning && !s.scan?.running)) {
      loadDataAndCluster(true);
    } else if (wasTrashRunning && !s.trash?.running) {
      loadDataAndCluster(false);
    }

    wasEnrichRunning = Boolean(s.enrich?.running);
    wasScanRunning = Boolean(s.scan?.running);
    wasTrashRunning = Boolean(s.trash?.running);
  }
});

window.addEventListener('beforeunload', clearPreviewCache);

// Initial Boot
(async function init() {
  const resp = await ext.runtime.sendMessage({ type: 'GET_STATE' });
  if (resp?.ok) {
    hostPermBanner.classList.toggle('hidden', resp.hostPermissions !== false);
    if (resp.vault) renderVaultUI(resp.vault);
    renderLiveBanner(resp.state);
    wasEnrichRunning = Boolean(resp.state?.enrich?.running);
    wasScanRunning = Boolean(resp.state?.scan?.running);
    wasTrashRunning = Boolean(resp.state?.trash?.running);
  }
  await loadDataAndCluster(true);
})();
