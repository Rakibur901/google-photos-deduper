import {
  ext,
  requestRequiredHostPermissions,
} from './lib/browser-api.js';

const elActive = document.getElementById('statActive');
const elActiveLabel = document.getElementById('statActiveLabel');
const elTrashed = document.getElementById('statTrashed');
const elDot = document.getElementById('statusDot');
const elStatusText = document.getElementById('statusText');
const elStatusSub = document.getElementById('statusSub');
const elEncPill = document.getElementById('encPill');
const permBanner = document.getElementById('permBanner');
const btnGrantPerms = document.getElementById('btnGrantPerms');
const chkSkipVideos = document.getElementById('chkSkipVideos');
const chkStartFromTop = document.getElementById('chkStartFromTop');
const btnStartScan = document.getElementById('btnStartScan');
const btnOpenPhotos = document.getElementById('btnOpenPhotos');
const btnUnlockDash = document.getElementById('btnUnlockDash');
const scanControls = document.getElementById('scanControls');
const btnPauseScan = document.getElementById('btnPauseScan');
const btnStopScan = document.getElementById('btnStopScan');
const btnOpenDashboard = document.getElementById('btnOpenDashboard');

let activeTab = null;
let currentState = null;

async function getActiveTab() {
  const tabs = await ext.tabs.query({ active: true, currentWindow: true });
  return tabs[0] || null;
}

function isGooglePhotosUrl(url) {
  if (typeof url !== 'string') return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === 'photos.google.com';
  } catch {
    return false;
  }
}

function render(state, dbStats, lastScanAt, vault, hostPermissions) {
  currentState = state;
  const locked = Boolean(vault?.locked);

  // Host permission banner (mainly for Firefox MV3 / Safari MV3)
  permBanner.classList.toggle('hidden', hostPermissions !== false);

  // Encryption badge
  if (locked) {
    elEncPill.textContent = 'LOCKED';
    elEncPill.className = 'enc-pill locked';
  } else if (vault?.mode === 'passphrase') {
    elEncPill.textContent = 'VAULT OK';
    elEncPill.className = 'enc-pill';
  } else {
    elEncPill.textContent = 'AES-256';
    elEncPill.className = 'enc-pill';
  }

  if (dbStats) {
    if (locked) {
      elActive.textContent = (dbStats.total || 0).toLocaleString();
      elActiveLabel.textContent = 'Encrypted Records';
      elTrashed.textContent = '—';
    } else {
      elActive.textContent = (dbStats.active || 0).toLocaleString();
      elActiveLabel.textContent = 'Scanned Photos';
      elTrashed.textContent = (dbStats.trashed || 0).toLocaleString();
    }
  }

  const scan = state?.scan;
  const trash = state?.trash;
  const onPhotos = isGooglePhotosUrl(activeTab?.url);

  if (locked) {
    elDot.className = 'status-dot paused';
    elStatusText.textContent = 'Encrypted Vault is Locked';
    elStatusSub.textContent = 'Enter your Vault Passphrase in the Dashboard to scan or review.';
  } else if (trash?.running) {
    elDot.className = `status-dot ${trash.paused ? 'paused' : 'running'}`;
    elStatusText.textContent = trash.statusText || 'Moving duplicates to Trash...';
    elStatusSub.textContent = `${trash.completed} / ${trash.total} moved to Trash${
      trash.failed ? ` (${trash.failed} failed)` : ''
    }`;
  } else if (scan?.running) {
    elDot.className = `status-dot ${scan.paused ? 'paused' : 'running'}`;
    elStatusText.textContent = scan.statusText || 'Scanning library...';
    elStatusSub.textContent = `New: ${scan.discoveredCount.toLocaleString()} · Hashed: ${scan.hashedCount.toLocaleString()}${
      scan.skippedExisting ? ` · Cached: ${scan.skippedExisting.toLocaleString()}` : ''
    }${scan.errorCount ? ` · Failed: ${scan.errorCount.toLocaleString()}` : ''}`;
  } else {
    elDot.className = 'status-dot';
    elStatusText.textContent = scan?.statusText && scan.statusText !== 'Idle' ? scan.statusText : 'Ready';
    if (lastScanAt) {
      elStatusSub.textContent = `Last scan: ${new Date(lastScanAt).toLocaleString()}`;
    } else {
      elStatusSub.textContent = onPhotos
        ? 'Click Scan to index & encrypt photos on this page.'
        : 'Open photos.google.com to begin scanning.';
    }
  }

  if (locked) {
    btnStartScan.classList.add('hidden');
    btnOpenPhotos.classList.add('hidden');
    scanControls.classList.add('hidden');
    btnUnlockDash.classList.remove('hidden');
  } else if (scan?.running) {
    btnUnlockDash.classList.add('hidden');
    btnStartScan.classList.add('hidden');
    btnOpenPhotos.classList.add('hidden');
    scanControls.classList.remove('hidden');
    btnPauseScan.textContent = scan.paused ? 'Resume' : 'Pause';
  } else {
    btnUnlockDash.classList.add('hidden');
    scanControls.classList.add('hidden');
    if (onPhotos) {
      btnStartScan.classList.remove('hidden');
      btnOpenPhotos.classList.add('hidden');
      btnStartScan.textContent =
        (dbStats?.active || 0) > 0 ? 'Scan / Update Google Photos Tab' : 'Scan Current Google Photos Tab';
    } else {
      btnStartScan.classList.add('hidden');
      btnOpenPhotos.classList.remove('hidden');
    }
  }
}

async function refreshState() {
  activeTab = await getActiveTab();
  const resp = await ext.runtime.sendMessage({ type: 'GET_STATE' });
  if (resp?.ok) {
    render(resp.state, resp.dbStats, resp.lastScanAt, resp.vault, resp.hostPermissions);
  }
}

btnGrantPerms.addEventListener('click', async () => {
  await requestRequiredHostPermissions();
  await refreshState();
});

btnStartScan.addEventListener('click', async () => {
  activeTab = await getActiveTab();
  if (!activeTab || !isGooglePhotosUrl(activeTab.url)) {
    elStatusText.textContent = 'Please switch to a photos.google.com tab.';
    return;
  }
  btnStartScan.disabled = true;
  const resp = await ext.runtime.sendMessage({
    type: 'START_SCAN',
    tabId: activeTab.id,
    options: {
      skipVideos: chkSkipVideos.checked,
      startFromTop: chkStartFromTop ? chkStartFromTop.checked : true,
    },
  });
  btnStartScan.disabled = false;
  if (!resp?.ok) {
    elStatusText.textContent = 'Could not start scan';
    elStatusSub.textContent = resp?.error || 'Refresh photos.google.com and try again.';
  } else {
    await refreshState();
  }
});

btnOpenPhotos.addEventListener('click', async () => {
  await ext.tabs.create({ url: 'https://photos.google.com/' });
  window.close();
});

btnUnlockDash.addEventListener('click', async () => {
  await ext.runtime.sendMessage({ type: 'OPEN_DASHBOARD' });
  window.close();
});

btnPauseScan.addEventListener('click', async () => {
  const paused = currentState?.scan?.paused;
  await ext.runtime.sendMessage({ type: paused ? 'RESUME_SCAN' : 'PAUSE_SCAN' });
  await refreshState();
});

btnStopScan.addEventListener('click', async () => {
  await ext.runtime.sendMessage({ type: 'STOP_SCAN' });
  await refreshState();
});

btnOpenDashboard.addEventListener('click', async () => {
  await ext.runtime.sendMessage({ type: 'OPEN_DASHBOARD' });
  window.close();
});

ext.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'STATE_UPDATE') {
    refreshState();
  }
});

refreshState();
