/**
 * Google Photos Content Script (runs on https://photos.google.com/*)
 *
 * 1. Virtualized-grid scanner:
 *    Smoothly scrolls the active Google Photos library/album/search view,
 *    extracts photo IDs, canonical URLs, thumbnail base URLs, and aria-labels
 *    using resilient semantic selectors (no brittle obfuscated class names).
 *
 * 2. Single-photo Trash executor:
 *    When instructed by the background bulk-trash orchestrator, verifies the exact
 *    expected photo ID in the URL, invokes Google Photos' standard "Move to trash"
 *    UI action, confirms the dialog, and verifies completion.
 *
 * 3. Floating In-Page HUD:
 *    Displays live scan progress with Pause / Resume / Stop / Open Dashboard buttons.
 */

(() => {
  if (window.__GP_DEDUPER_INITIALIZED__) return;
  window.__GP_DEDUPER_INITIALIZED__ = true;

  // Cross-browser WebExtension API (Chrome, Edge, Brave, Opera, Vivaldi, Firefox, Safari)
  const api = typeof globalThis.browser !== 'undefined' && globalThis.browser?.runtime
    ? globalThis.browser
    : globalThis.chrome;

  const PHOTO_ID_RE = /(?:^|\/)photo\/([A-Za-z0-9_-]{8,160})/;
  // Matches Google Photos FIFE CDN (*.usercontent.google.com) & legacy *.googleusercontent.com
  const THUMB_URL_RE = /https:\/\/(?:[a-z0-9-]+\.)+(?:googleusercontent\.com|usercontent\.google\.com)\/[^\s"')]+/i;
  const TRUSTED_THUMB_HOST_RE = /^(?:[a-z0-9-]+\.)+(?:googleusercontent\.com|usercontent\.google\.com)$/i;
  const PHOTO_LINK_SELECTOR = 'a[href*="/photo/"], a[href^="photo/"]';

  let scanning = false;
  let paused = false;
  let skipVideos = true;
  let seenInThisPass = new Set();
  let hudEl = null;

  let batchTrashing = false;
  let batchPaused = false;
  let batchStopped = false;

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function extractPhotoId(href) {
    if (!href) return null;
    const m = href.match(PHOTO_ID_RE);
    return m ? m[1] : null;
  }

  function extractAccountPrefix() {
    const m = window.location.pathname.match(/^(\/u\/\d+)\//);
    return m ? m[1] : '';
  }

  function stripThumbParams(url) {
    if (!url) return null;
    const cleaned = url.trim().replace(/^url\(["']?/, '').replace(/["']?\)$/, '');
    const match = cleaned.match(THUMB_URL_RE);
    if (!match) return null;
    try {
      const parsed = new URL(match[0]);
      if (parsed.protocol !== 'https:' || !TRUSTED_THUMB_HOST_RE.test(parsed.hostname)) {
        return null;
      }
      const authuser = parsed.searchParams.get('authuser');
      const lastSlash = parsed.pathname.lastIndexOf('/');
      const eqIdx = parsed.pathname.indexOf('=', lastSlash);
      const cleanPath = eqIdx !== -1 ? parsed.pathname.slice(0, eqIdx) : parsed.pathname;
      let out = `${parsed.origin}${cleanPath}`;
      if (authuser !== null && /^\d+$/.test(authuser)) {
        out += `?authuser=${authuser}`;
      }
      return out;
    } catch {
      return null;
    }
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  // ─────────────────────────────────────────────────────────────
  // Floating HUD on photos.google.com
  // ─────────────────────────────────────────────────────────────

  function ensureHud() {
    if (hudEl && hudEl.isConnected) return hudEl;
    hudEl = document.createElement('div');
    hudEl.id = 'gp-deduper-hud';
    hudEl.innerHTML = `
      <div class="gp-hud-header">
        <span class="gp-hud-dot"></span>
        <span class="gp-hud-title">Google Photos Deduper</span>
        <button class="gp-hud-close" title="Hide panel">&times;</button>
      </div>
      <div class="gp-hud-status">Ready</div>
      <div class="gp-hud-stats"></div>
      <div class="gp-hud-actions">
        <button class="gp-hud-btn gp-hud-pause">Pause</button>
        <button class="gp-hud-btn gp-hud-stop">Stop</button>
        <button class="gp-hud-btn gp-hud-primary gp-hud-dash">Dashboard</button>
      </div>
    `;

    hudEl.querySelector('.gp-hud-close').addEventListener('click', () => {
      hudEl.style.display = 'none';
    });

    hudEl.querySelector('.gp-hud-pause').addEventListener('click', () => {
      if (batchTrashing) {
        Promise.resolve(api.runtime.sendMessage({ type: batchPaused ? 'RESUME_TRASH' : 'PAUSE_TRASH' })).catch(() => {});
      } else {
        Promise.resolve(api.runtime.sendMessage({ type: paused ? 'RESUME_SCAN' : 'PAUSE_SCAN' })).catch(() => {});
      }
    });

    hudEl.querySelector('.gp-hud-stop').addEventListener('click', () => {
      if (batchTrashing) {
        Promise.resolve(api.runtime.sendMessage({ type: 'STOP_TRASH' })).catch(() => {});
      } else {
        Promise.resolve(api.runtime.sendMessage({ type: 'STOP_SCAN' })).catch(() => {});
      }
    });

    hudEl.querySelector('.gp-hud-dash').addEventListener('click', () => {
      Promise.resolve(api.runtime.sendMessage({ type: 'OPEN_DASHBOARD' })).catch(() => {});
    });

    document.body.appendChild(hudEl);
    return hudEl;
  }

  function updateHudFromState(state) {
    if (!state) return;
    const s = state.scan;
    const t = state.trash;
    const activeTrash = Boolean(t && t.running);
    const activeScan = Boolean(s && s.running);

    if (!activeScan && !activeTrash && !hudEl) return;

    const el = ensureHud();
    el.style.display = 'block';

    const dot = el.querySelector('.gp-hud-dot');
    const statusEl = el.querySelector('.gp-hud-status');
    const statsEl = el.querySelector('.gp-hud-stats');
    const pauseBtn = el.querySelector('.gp-hud-pause');
    const stopBtn = el.querySelector('.gp-hud-stop');

    if (activeTrash) {
      dot.className = `gp-hud-dot ${t.paused ? 'paused' : 'active'}`;
      statusEl.textContent = t.statusText || 'Batch moving duplicates to Trash...';
      statsEl.textContent = `Trashed: ${t.completed.toLocaleString()} / ${t.total.toLocaleString()}${
        t.failed ? ` · Failed: ${t.failed}` : ''
      }`;
      pauseBtn.textContent = t.paused ? 'Resume' : 'Pause';
      pauseBtn.style.display = '';
      stopBtn.style.display = '';
      return;
    }

    if (s) {
      dot.className = `gp-hud-dot ${s.running ? (s.paused ? 'paused' : 'active') : 'done'}`;
      statusEl.textContent = s.statusText || 'Idle';
      statsEl.textContent = `New: ${s.discoveredCount.toLocaleString()} · Hashed: ${s.hashedCount.toLocaleString()}${
        s.skippedExisting ? ` · Cached: ${s.skippedExisting.toLocaleString()}` : ''
      }${s.errorCount ? ` · Failed: ${s.errorCount.toLocaleString()}` : ''}`;

      pauseBtn.textContent = s.paused ? 'Resume' : 'Pause';
      pauseBtn.style.display = s.running ? '' : 'none';
      stopBtn.style.display = s.running ? '' : 'none';
    }
  }

  // ─────────────────────────────────────────────────────────────
  // DOM Photo Tile Extraction & Auto-Scroller
  // ─────────────────────────────────────────────────────────────

  /**
   * Find thumbnail URL associated with a Google Photos tile anchor.
   * Checks <img>, Google Wiz `data-latest-bg`, inline background-image, and computed background-image.
   */
  function findThumbnailForAnchor(anchor) {
    // Identify tightest tile container (walk up to 5 levels while container holds exactly 1 photo link)
    let container = anchor;
    let cur = anchor.parentElement;
    for (let depth = 0; depth < 5 && cur && cur !== document.body; depth++) {
      const links = cur.querySelectorAll(PHOTO_LINK_SELECTOR);
      if (links.length === 1) {
        container = cur;
        cur = cur.parentElement;
      } else {
        break;
      }
    }

    // 1. Check <img> elements (src, currentSrc, data-src)
    const imgs = container.querySelectorAll('img');
    for (const img of imgs) {
      const src = img.currentSrc || img.src || img.getAttribute('data-src') || '';
      if (THUMB_URL_RE.test(src)) {
        const m = src.match(THUMB_URL_RE);
        if (m) return m[0];
      }
    }

    // 2. Check Google Photos Wiz `data-latest-bg` attribute (often populated before CSS paint!)
    const latestBgNodes = [container, ...container.querySelectorAll('[data-latest-bg]')];
    for (const el of latestBgNodes) {
      const lbg = el.getAttribute && el.getAttribute('data-latest-bg');
      if (lbg && THUMB_URL_RE.test(lbg)) {
        const m = lbg.match(THUMB_URL_RE);
        if (m) return m[0];
      }
    }

    // 3. Check inline style background-image on container and descendants
    const styledNodes = [container, ...container.querySelectorAll('[style*="background"], div')];
    for (let i = 0; i < Math.min(styledNodes.length, 24); i++) {
      const el = styledNodes[i];
      const inlineBg = el.style && el.style.backgroundImage;
      if (inlineBg && THUMB_URL_RE.test(inlineBg)) {
        const m = inlineBg.match(THUMB_URL_RE);
        if (m) return m[0];
      }
    }

    // 4. Fallback: computed background-image on descendants
    const bgTargets = [anchor, container, ...container.querySelectorAll('div')];
    for (let i = 0; i < Math.min(bgTargets.length, 20); i++) {
      const bg = window.getComputedStyle(bgTargets[i]).backgroundImage;
      if (bg && bg !== 'none' && THUMB_URL_RE.test(bg)) {
        const m = bg.match(THUMB_URL_RE);
        if (m) return m[0];
      }
    }

    return null;
  }

  /**
   * Detect if a tile represents a video (aria-label OR visible duration badge inside tile).
   */
  function detectIsVideo(anchor, ariaLabel) {
    if (ariaLabel && /^(video|vidéo|vídeo|видео)\b/i.test(ariaLabel.trim())) {
      return true;
    }
    const parent = anchor.parentElement;
    if (parent) {
      const text = (parent.textContent || '').trim();
      if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(text)) {
        return true;
      }
    }
    return false;
  }

  function extractVisiblePhotos() {
    const anchors = document.querySelectorAll(PHOTO_LINK_SELECTOR);
    const accountPrefix = extractAccountPrefix();
    const discovered = [];
    let unpaintedVisibleCount = 0;
    const vh = window.innerHeight || 900;

    for (const a of anchors) {
      const href = a.getAttribute('href') || a.href;
      const id = extractPhotoId(href);
      if (!id || seenInThisPass.has(id)) continue;

      const rawThumbUrl = findThumbnailForAnchor(a);
      if (!rawThumbUrl) {
        const rect = a.getBoundingClientRect();
        if (rect.bottom > 0 && rect.top < vh && rect.width > 0) {
          unpaintedVisibleCount++;
        }
        continue;
      }

      const thumbBaseUrl = stripThumbParams(rawThumbUrl);
      if (!thumbBaseUrl) continue;

      const ariaLabel =
        a.getAttribute('aria-label') ||
        a.closest('[aria-label]')?.getAttribute('aria-label') ||
        '';
      const isVideo = detectIsVideo(a, ariaLabel);

      seenInThisPass.add(id);

      if (skipVideos && isVideo) continue;

      discovered.push({
        id,
        url: `https://photos.google.com${accountPrefix}/photo/${id}`,
        thumbBaseUrl,
        rawThumbUrl,
        ariaLabel,
        isVideo,
      });
    }

    return { discovered, unpaintedVisibleCount };
  }

  /**
   * Dynamically find the scrollable grid container on photos.google.com.
   */
  function findScrollContainer() {
    const firstPhoto = document.querySelector(PHOTO_LINK_SELECTOR);
    if (firstPhoto) {
      let el = firstPhoto.parentElement;
      while (el && el !== document.body && el !== document.documentElement) {
        const style = window.getComputedStyle(el);
        const overflowY = style.overflowY;
        if (
          (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
          el.scrollHeight > el.clientHeight + 100
        ) {
          return el;
        }
        el = el.parentElement;
      }
    }
    return document.scrollingElement || document.documentElement;
  }

  async function runAutoScroller(startFromTop = true) {
    const scroller = findScrollContainer();
    const isDocScroller =
      scroller === document.documentElement || scroller === document.body || scroller === document.scrollingElement;

    const getScrollTop = () => (isDocScroller ? window.scrollY : scroller.scrollTop);
    const getScrollHeight = () => (isDocScroller ? document.documentElement.scrollHeight : scroller.scrollHeight);
    const getClientHeight = () => (isDocScroller ? window.innerHeight : scroller.clientHeight);
    const setScrollTop = (y) => {
      if (isDocScroller) window.scrollTo({ top: y, behavior: 'instant' });
      else scroller.scrollTop = y;
    };

    if (startFromTop && getScrollTop() > 50) {
      setScrollTop(0);
      await sleep(500);
    }

    let stagnantSteps = 0;
    const MAX_STAGNANT_STEPS = 10;

    const harvestAndSend = () => {
      const { discovered, unpaintedVisibleCount } = extractVisiblePhotos();
      if (discovered.length > 0) {
        Promise.resolve(api.runtime.sendMessage({ type: 'DISCOVERED_PHOTOS', items: discovered })).catch(() => {});
      }
      return { found: discovered.length, unpainted: unpaintedVisibleCount };
    };

    // Wait for visible lazy-loaded tiles to paint before advancing scroll
    const harvestViewportThoroughly = async () => {
      let totalFound = 0;
      const waitDeadline = Date.now() + 1400;
      for (let attempt = 0; attempt < 8 && scanning; attempt++) {
        const { found, unpainted } = harvestAndSend();
        totalFound += found;
        if (unpainted === 0 && attempt >= 1) break;
        if (Date.now() >= waitDeadline) break;
        await sleep(170);
      }
      return totalFound;
    };

    await harvestViewportThoroughly();

    while (scanning) {
      while (paused && scanning) {
        await sleep(250);
      }
      if (!scanning) break;

      const prevTop = getScrollTop();
      const prevHeight = getScrollHeight();
      // 45% viewport step guarantees every photo row is scanned in 2+ overlapping frames!
      const step = Math.max(280, Math.round(getClientHeight() * 0.45));

      setScrollTop(prevTop + step);
      await sleep(320);

      if (!scanning) break;

      const found = await harvestViewportThoroughly();

      // Periodic heartbeat to keep MV3 service worker / event page awake on large libraries
      Promise.resolve(api.runtime.sendMessage({ type: 'HEARTBEAT' })).catch(() => {});

      const newTop = getScrollTop();
      const newHeight = getScrollHeight();
      const atBottom = newTop + getClientHeight() >= newHeight - 24;

      if (found === 0 && Math.abs(newTop - prevTop) < 8 && newHeight === prevHeight && atBottom) {
        stagnantSteps++;
        if (stagnantSteps === 4) {
          setScrollTop(Math.max(0, newTop - 320));
          await sleep(350);
          setScrollTop(newHeight);
          await sleep(650);
          const nudged = await harvestViewportThoroughly();
          if (nudged > 0) stagnantSteps = 0;
        }
        if (stagnantSteps >= MAX_STAGNANT_STEPS) {
          break;
        }
        await sleep(350);
      } else {
        stagnantSteps = 0;
      }
    }

    if (scanning) {
      scanning = false;
      Promise.resolve(api.runtime.sendMessage({ type: 'SCAN_SCROLLER_DONE' })).catch(() => {});
    }
  }

  // ─────────────────────────────────────────────────────────────
  // Single-Photo Trash Executor (Standard Google Photos UI)
  // ─────────────────────────────────────────────────────────────

  const TRASH_ACTION_LABEL_RE =
    /\b(move to trash|move to bin|delete)\b|supprimer|eliminar|löschen|elimina|excluir|удалить|삭제|削除|删除|ট্র্যাশে সরান|মুছুন/i;
  const TRASH_LABEL_RE =
    /\b(move to trash|move to bin|delete|trash|bin)\b|supprimer|eliminar|löschen|elimina|excluir|удалить|삭제|削除|删除|ট্র্যাশ|মুছুন/i;
  const EXCLUDE_TRASH_LABEL_RE =
    /remove from album|delete permanently|empty trash|restore|undo|archive|^trash$|^bin$/i;

  const CONFIRM_BTN_RE =
    /^(move to trash|move to bin|got it|delete|trash|bin|ok|confirm|supprimer|eliminar|löschen|elimina|excluir|удалить|삭제|削除|删除)$/i;
  const CANCEL_BTN_RE =
    /^(cancel|close|keep|back|learn more|dismiss|annuler|cancelar|abbrechen|annulla|отмена|취소|キャンセル|取消)$/i;

  // Known Material Design trash-can SVG path fragments used by Google Photos
  const TRASH_SVG_FRAGMENTS = [
    'M15 4V3H9v1H4v2h1v13',
    'M6 19c0 1.1',
    'M16 9v10H8V9h8',
    'M7 21q-.825',
    'M7 21c-.55',
    'M15 4V3H9v1H4v2',
  ];

  function isInTopActionBar(btn) {
    if (btn.closest('[role="dialog"], [role="alertdialog"], nav, [role="navigation"]')) {
      return false;
    }
    const rect = btn.getBoundingClientRect();
    // Action bar (both photo viewer and multi-select grid bar) is always in the top strip,
    // strictly outside the left navigation sidebar.
    return rect.top >= -4 && rect.top < 140 && rect.left > 140;
  }

  function findTrashToolbarButton() {
    // Reverse order prefers the top-most active SPA overlay layer over stale background layers
    const buttons = Array.from(document.querySelectorAll('button, [role="button"]'))
      .filter((b) => isElementVisible(b) && isInTopActionBar(b))
      .reverse();

    // Strategy 1: Strict action-label match ("Move to trash", "Move to bin", "Delete") in top bar
    for (const btn of buttons) {
      const label = [
        btn.getAttribute('aria-label') || '',
        btn.getAttribute('data-tooltip') || '',
        btn.getAttribute('title') || '',
      ].join(' ').trim();

      if (label && TRASH_ACTION_LABEL_RE.test(label) && !EXCLUDE_TRASH_LABEL_RE.test(label)) {
        return btn;
      }
    }

    // Strategy 2: Language-independent Material Trash SVG icon in the top action bar
    for (const btn of buttons) {
      const paths = btn.querySelectorAll('svg path');
      for (const path of paths) {
        const d = path.getAttribute('d') || '';
        if (TRASH_SVG_FRAGMENTS.some((frag) => d.includes(frag))) {
          return btn;
        }
      }
    }

    return null;
  }

  function findOpenTrashDialog() {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).filter(
      isElementVisible
    );
    if (dialogs.length === 0) return null;
    // Return top-most (last in DOM) visible dialog
    return dialogs[dialogs.length - 1];
  }

  function findConfirmButtonInDialog(dialog) {
    const buttons = Array.from(dialog.querySelectorAll('button, [role="button"]')).filter(
      (b) => isElementVisible(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true'
    );
    if (buttons.length === 0) return null;

    // 1. Exact label match
    for (const btn of buttons) {
      const txt = (btn.textContent || btn.getAttribute('aria-label') || '').trim();
      if (txt && CONFIRM_BTN_RE.test(txt) && !CANCEL_BTN_RE.test(txt)) {
        return btn;
      }
    }

    // 2. Partial label match ("Move to trash", "Move to bin", etc.)
    for (const btn of buttons) {
      const txt = (btn.textContent || btn.getAttribute('aria-label') || '').trim();
      if (txt && TRASH_LABEL_RE.test(txt) && !CANCEL_BTN_RE.test(txt) && !EXCLUDE_TRASH_LABEL_RE.test(txt)) {
        return btn;
      }
    }

    // 3. Language-independent fallback: in Google's 2-button confirm dialog (Cancel | Confirm),
    //    the confirm action is the rightmost/last non-cancel button.
    const nonCancel = buttons.filter((b) => {
      const txt = (b.textContent || '').trim();
      return txt.length > 0 && !CANCEL_BTN_RE.test(txt);
    });
    if (buttons.length >= 2 && nonCancel.length >= 1) {
      return nonCancel[nonCancel.length - 1];
    }

    return null;
  }

  function dispatchHashShortcut() {
    const target = document.activeElement || document.body;
    const init = {
      key: '#',
      code: 'Digit3',
      keyCode: 51,
      which: 51,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    };
    target.dispatchEvent(new KeyboardEvent('keydown', init));
    target.dispatchEvent(new KeyboardEvent('keypress', init));
    target.dispatchEvent(new KeyboardEvent('keyup', init));
  }

  function hasTrashToast() {
    const regions = document.querySelectorAll('[role="status"], [aria-live="polite"], [aria-live="assertive"]');
    for (const r of regions) {
      const txt = (r.textContent || '').trim();
      if (/moved to trash|moved to bin|item moved to|trashed/i.test(txt)) {
        return true;
      }
    }
    return false;
  }

  async function trashCurrentPhoto(expectedId) {
    // Wait up to 8s for expected photo URL and toolbar to be ready
    const deadline = Date.now() + 8000;
    let trashBtn = null;

    while (Date.now() < deadline) {
      const currentId = extractPhotoId(window.location.href);
      if (!currentId) {
        const bodyTxt = (document.body.innerText || '').slice(0, 800);
        if (/404|not found|can't find|doesn't exist|deleted/i.test(bodyTxt)) {
          return { ok: false, alreadyGone: true, reason: 'Photo already deleted or not found' };
        }
        await sleep(250);
        continue;
      }
      if (currentId !== expectedId) {
        // Wait briefly for SPA route transition before aborting
        await sleep(250);
        continue;
      }

      trashBtn = findTrashToolbarButton();
      if (trashBtn) break;
      await sleep(250);
    }

    // Verify exact photo ID right before acting!
    const verifiedId = extractPhotoId(window.location.href);
    if (verifiedId !== expectedId) {
      return {
        ok: false,
        reason: `Safety abort: expected photo ${expectedId}, currently on ${verifiedId || window.location.pathname}`,
      };
    }

    // Trigger Trash button (or `#` keyboard shortcut fallback)
    if (trashBtn) {
      trashBtn.click();
    } else {
      dispatchHashShortcut();
    }

    // Wait up to 4.5s for confirmation dialog OR immediate trash transition
    const dialogDeadline = Date.now() + 4500;
    let confirmed = false;

    while (Date.now() < dialogDeadline) {
      // Some Google Photos settings trash immediately without dialog
      if (extractPhotoId(window.location.href) !== expectedId || hasTrashToast()) {
        return { ok: true, detail: 'Moved to Trash' };
      }

      const dialog = findOpenTrashDialog();
      if (dialog) {
        await sleep(150);
        const confirmBtn = findConfirmButtonInDialog(dialog);
        if (confirmBtn) {
          confirmBtn.click();
          confirmed = true;
          break;
        }
      }
      await sleep(180);
    }

    if (!confirmed) {
      // Retry once with keyboard shortcut if button click didn't open dialog
      dispatchHashShortcut();
      await sleep(700);
      const dialog = findOpenTrashDialog();
      if (dialog) {
        const confirmBtn = findConfirmButtonInDialog(dialog);
        if (confirmBtn) {
          confirmBtn.click();
          confirmed = true;
        }
      }
    }

    if (!confirmed && extractPhotoId(window.location.href) === expectedId && !hasTrashToast()) {
      return { ok: false, reason: 'Could not find Trash confirmation dialog' };
    }

    // Wait up to 6s for Google Photos to confirm trash (URL changes away from expectedId or toast appears)
    const confirmDeadline = Date.now() + 6000;
    while (Date.now() < confirmDeadline) {
      if (extractPhotoId(window.location.href) !== expectedId || hasTrashToast()) {
        return { ok: true, detail: 'Moved to Trash' };
      }
      await sleep(200);
    }

    // If dialog closed cleanly after clicking confirm, treat as succeeded
    if (!findOpenTrashDialog()) {
      return { ok: true, detail: 'Trash confirmed' };
    }

    return { ok: false, reason: 'Timed out waiting for Trash confirmation' };
  }

  // ─────────────────────────────────────────────────────────────
  // Fast In-Grid Batch Multi-Select Trash (Up to 100 Photos in 1 Click!)
  // ─────────────────────────────────────────────────────────────

  const DATE_GROUP_CHECKBOX_RE = /\b(select all|all photos|all items)\b/i;

  /**
   * Find the selection checkbox strictly belonging to a single photo tile.
   * Walks up only while the container holds exactly 1 photo link so it NEVER
   * clicks a date-group "Select all photos from <Date>" checkbox.
   */
  function findTileCheckboxForAnchor(anchor) {
    let container = anchor;
    let cur = anchor.parentElement;
    for (let depth = 0; depth < 5 && cur && cur !== document.body; depth++) {
      const links = cur.querySelectorAll(PHOTO_LINK_SELECTOR);
      if (links.length === 1) {
        container = cur;
        cur = cur.parentElement;
      } else {
        break;
      }
    }

    const checkboxes = container.querySelectorAll('[role="checkbox"]');
    for (const cb of checkboxes) {
      const label = (cb.getAttribute('aria-label') || '').trim();
      if (DATE_GROUP_CHECKBOX_RE.test(label)) continue;
      return { container, checkbox: cb };
    }
    return null;
  }

  /**
   * Read the selection count from Google Photos' top multi-select bar (e.g., "43 selected").
   * Returns integer count or null if no selection bar is visible.
   */
  function readTopSelectionBarCount() {
    const candidates = document.querySelectorAll('span, div, h1, h2');
    for (const el of candidates) {
      if (el.children.length > 0) continue;
      const txt = (el.textContent || '').trim();
      const m = txt.match(/^(\d[\d,]*)\s+selected\b/i);
      if (m && isElementVisible(el)) {
        const rect = el.getBoundingClientRect();
        if (rect.top < 140) {
          return parseInt(m[1].replace(/,/g, ''), 10);
        }
      }
    }
    return null;
  }

  /**
   * Clear any active selection on Google Photos before starting a batch.
   */
  async function clearGridSelection() {
    const clearBtn = Array.from(document.querySelectorAll('button, [role="button"]')).find((b) => {
      if (!isElementVisible(b)) return false;
      const lbl = (b.getAttribute('aria-label') || b.getAttribute('title') || '').trim();
      return /clear selection|deselect|close selection/i.test(lbl);
    });
    if (clearBtn) {
      clearBtn.click();
      await sleep(250);
    } else if (readTopSelectionBarCount() !== null) {
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true })
      );
      await sleep(250);
    }
  }

  /**
   * Click the top multi-select Trash button ONCE and confirm the batch dialog.
   */
  async function commitSelectedBatchToTrash(expectedCount) {
    // Safety verification: never trash if Google Photos shows MORE items selected than we checked!
    const reportedCount = readTopSelectionBarCount();
    if (reportedCount !== null && reportedCount > expectedCount) {
      await clearGridSelection();
      return {
        ok: false,
        reason: `Safety abort: Google Photos showed ${reportedCount} selected, expected ${expectedCount}. Selection cleared.`,
      };
    }

    const trashBtn = findTrashToolbarButton();
    if (trashBtn) {
      trashBtn.click();
    } else {
      dispatchHashShortcut();
    }

    // Wait up to 4.5s for confirmation dialog ("Move N items to trash?")
    const dialogDeadline = Date.now() + 4500;
    let confirmed = false;

    while (Date.now() < dialogDeadline) {
      if (readTopSelectionBarCount() === null && hasTrashToast()) {
        return { ok: true, detail: `Moved ${expectedCount} photos to Trash in 1 batch` };
      }

      const dialog = findOpenTrashDialog();
      if (dialog) {
        await sleep(160);
        const confirmBtn = findConfirmButtonInDialog(dialog);
        if (confirmBtn) {
          confirmBtn.click();
          confirmed = true;
          break;
        }
      }
      await sleep(150);
    }

    if (!confirmed) {
      dispatchHashShortcut();
      await sleep(600);
      const dialog = findOpenTrashDialog();
      if (dialog) {
        const confirmBtn = findConfirmButtonInDialog(dialog);
        if (confirmBtn) {
          confirmBtn.click();
          confirmed = true;
        }
      }
    }

    if (!confirmed) {
      await clearGridSelection();
      return { ok: false, reason: 'Could not open batch Trash confirmation dialog' };
    }

    // Wait for batch deletion to finish (scales up to 90s for 1,000-photo batches!)
    const waitMs = Math.max(15000, Math.min(90000, 12000 + expectedCount * 45));
    const doneDeadline = Date.now() + waitMs;
    let ticks = 0;
    while (Date.now() < doneDeadline) {
      const stillOpen = findOpenTrashDialog();
      const selCount = readTopSelectionBarCount();
      if (!stillOpen && (selCount === null || selCount === 0 || hasTrashToast())) {
        await sleep(400);
        return { ok: true, detail: `Moved ${expectedCount} photos to Trash in 1 batch` };
      }
      if (++ticks % 15 === 0) {
        Promise.resolve(api.runtime.sendMessage({ type: 'HEARTBEAT' })).catch(() => {});
      }
      await sleep(250);
    }

    return { ok: false, reason: 'Timed out waiting for batch Trash completion' };
  }

  /**
   * Scroll the Google Photos grid, check matching target photo checkboxes, and
   * trash them in fast batches of up to `batchSize` (default 100) at once!
   */
  async function runGridBatchTrash(targetIdsArray, batchSize = 1000) {
    if (batchTrashing) {
      return { ok: false, reason: 'Batch trash is already running on this tab.' };
    }

    batchTrashing = true;
    batchPaused = false;
    batchStopped = false;
    ensureHud();

    const remainingIds = new Set(targetIdsArray);
    const trashedIds = [];
    const currentBatchIds = new Set();

    try {
      await clearGridSelection();

      const scroller = findScrollContainer();
      const isDocScroller =
        scroller === document.documentElement || scroller === document.body || scroller === document.scrollingElement;

      const getScrollTop = () => (isDocScroller ? window.scrollY : scroller.scrollTop);
      const getScrollHeight = () => (isDocScroller ? document.documentElement.scrollHeight : scroller.scrollHeight);
      const getClientHeight = () => (isDocScroller ? window.innerHeight : scroller.clientHeight);
      const setScrollTop = (y) => {
        if (isDocScroller) window.scrollTo({ top: y, behavior: 'instant' });
        else scroller.scrollTop = y;
      };

      // Start from top of grid so we find duplicates cleanly in one pass
      if (getScrollTop() > 50) {
        setScrollTop(0);
        await sleep(450);
      }

      const selectVisibleTargets = async () => {
        const anchors = document.querySelectorAll(PHOTO_LINK_SELECTOR);
        let newlySelected = 0;

        for (const a of anchors) {
          if (batchStopped || currentBatchIds.size >= batchSize || remainingIds.size === 0) break;

          const href = a.getAttribute('href') || a.href;
          const id = extractPhotoId(href);
          if (!id || !remainingIds.has(id) || currentBatchIds.has(id)) continue;

          const found = findTileCheckboxForAnchor(a);
          if (!found || !found.checkbox) continue;

          const { container, checkbox } = found;

          // Hover container to ensure checkbox is active/interactive in Google Photos UI
          container.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
          if (checkbox.getAttribute('aria-checked') !== 'true') {
            checkbox.click();
            await sleep(25);
          }

          if (checkbox.getAttribute('aria-checked') === 'true') {
            currentBatchIds.add(id);
            remainingIds.delete(id);
            newlySelected++;
          }
        }

        if (newlySelected > 0) {
          Promise.resolve(
            api.runtime.sendMessage({
              type: 'BATCH_TRASH_PROGRESS',
              selectedInBatch: currentBatchIds.size,
              remainingCount: remainingIds.size,
            })
          ).catch(() => {});
        }
        return newlySelected;
      };

      const flushBatch = async () => {
        if (currentBatchIds.size === 0) return true;
        const batchArray = Array.from(currentBatchIds);

        Promise.resolve(
          api.runtime.sendMessage({
            type: 'BATCH_TRASH_PROGRESS',
            selectedInBatch: batchArray.length,
            remainingCount: remainingIds.size,
            committing: true,
          })
        ).catch(() => {});

        const res = await commitSelectedBatchToTrash(batchArray.length);
        if (res.ok) {
          for (const id of batchArray) trashedIds.push(id);
          currentBatchIds.clear();
          Promise.resolve(
            api.runtime.sendMessage({
              type: 'BATCH_TRASH_COMMITTED',
              trashedIds: batchArray,
            })
          ).catch(() => {});
          // Wait briefly for Google Photos grid reflow after batch removal
          await sleep(600);
          return true;
        } else {
          // Put them back in remainingIds so parallel fallback can handle them
          for (const id of batchArray) remainingIds.add(id);
          currentBatchIds.clear();
          await clearGridSelection();
          return false;
        }
      };

      let stagnantSteps = 0;
      const MAX_STAGNANT = 8;

      while (!batchStopped && (remainingIds.size > 0 || currentBatchIds.size > 0)) {
        while (batchPaused && !batchStopped) {
          await sleep(250);
        }
        if (batchStopped) break;

        await selectVisibleTargets();

        // Flush batch immediately when batch is full OR all target IDs have been selected!
        if (currentBatchIds.size >= batchSize || (remainingIds.size === 0 && currentBatchIds.size > 0)) {
          const ok = await flushBatch();
          if (!ok) break; // Fall back to parallel runner on batch error
          if (remainingIds.size === 0) break;
          continue;
        }

        if (remainingIds.size === 0) break;

        const prevTop = getScrollTop();
        const prevHeight = getScrollHeight();
        const step = Math.max(300, Math.round(getClientHeight() * 0.5));
        setScrollTop(prevTop + step);
        await sleep(300);

        const picked = await selectVisibleTargets();
        Promise.resolve(api.runtime.sendMessage({ type: 'HEARTBEAT' })).catch(() => {});

        const newTop = getScrollTop();
        const newHeight = getScrollHeight();
        const atBottom = newTop + getClientHeight() >= newHeight - 24;

        if (picked === 0 && Math.abs(newTop - prevTop) < 8 && newHeight === prevHeight && atBottom) {
          stagnantSteps++;
          if (stagnantSteps >= MAX_STAGNANT) {
            break;
          }
          await sleep(250);
        } else {
          stagnantSteps = 0;
        }
      }

      // Flush any final partial batch collected before hitting bottom or stop
      if (!batchStopped && currentBatchIds.size > 0) {
        await flushBatch();
      } else if (currentBatchIds.size > 0) {
        await clearGridSelection();
        for (const id of currentBatchIds) remainingIds.add(id);
        currentBatchIds.clear();
      }

      return {
        ok: true,
        trashedIds,
        remainingIds: Array.from(remainingIds),
        stopped: batchStopped,
      };
    } catch (err) {
      await clearGridSelection();
      return {
        ok: false,
        trashedIds,
        remainingIds: Array.from(remainingIds),
        reason: err?.message || String(err),
      };
    } finally {
      batchTrashing = false;
      batchPaused = false;
      batchStopped = false;
    }
  }

  // ─────────────────────────────────────────────────────────────
  // Message Listener
  // ─────────────────────────────────────────────────────────────

  api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.type) return false;
    if (sender && sender.id && sender.id !== api.runtime.id) return false;

    switch (msg.type) {
      case 'PING':
        sendResponse({ ok: true });
        return false;

      case 'STATE_UPDATE':
        updateHudFromState(msg.state);
        return false;

      case 'CONTENT_START_SCAN':
        if (scanning) {
          sendResponse({ ok: true });
          return false;
        }
        scanning = true;
        paused = false;
        skipVideos = msg.options?.skipVideos !== false;
        seenInThisPass = new Set();
        ensureHud();
        runAutoScroller(msg.options?.startFromTop !== false);
        sendResponse({ ok: true });
        return false;

      case 'CONTENT_PAUSE_SCAN':
        paused = true;
        sendResponse({ ok: true });
        return false;

      case 'CONTENT_RESUME_SCAN':
        paused = false;
        sendResponse({ ok: true });
        return false;

      case 'CONTENT_STOP_SCAN':
        scanning = false;
        paused = false;
        sendResponse({ ok: true });
        return false;

      case 'CONTENT_TRASH_CURRENT_PHOTO':
        trashCurrentPhoto(msg.expectedId)
          .then((res) => sendResponse(res))
          .catch((err) => sendResponse({ ok: false, reason: err?.message || String(err) }));
        return true;

      case 'CONTENT_BATCH_TRASH_GRID':
        runGridBatchTrash(msg.targetIds || [], msg.batchSize || 1000)
          .then((res) => sendResponse(res))
          .catch((err) => sendResponse({ ok: false, reason: err?.message || String(err) }));
        return true;

      case 'CONTENT_PAUSE_TRASH':
        batchPaused = true;
        sendResponse({ ok: true });
        return false;

      case 'CONTENT_RESUME_TRASH':
        batchPaused = false;
        sendResponse({ ok: true });
        return false;

      case 'CONTENT_STOP_TRASH':
        batchStopped = true;
        batchPaused = false;
        sendResponse({ ok: true });
        return false;

      default:
        return false;
    }
  });
})();
