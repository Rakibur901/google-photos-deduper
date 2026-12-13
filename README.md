# Google Photos Visual Deduper (Cross-Browser · AES-256-GCM Encrypted)

A cross-browser, privacy-first **Manifest V3 WebExtension** that runs locally inside your logged-in `photos.google.com` session across **Chrome, Edge, Brave, Opera, Vivaldi, Firefox, and Safari**. It identifies **95–100% visually matching photos** using a custom perceptual computer-vision & scalable hashing engine, groups burst/near-duplicate shots, lets you **Keep & Dismiss** groups or batch-move selected duplicates to **Google Photos Trash** automatically—with zero external servers.

---

## Computer Vision & Scalable Clustering Architecture

### 1. Perceptual Image Fingerprinting (`src/lib/similarity.js`)
Each photo is distilled into a compact **~1.1 KB visual signature**:
- **64-bit dHash** (difference hash on a `9×8` luminance grid)
- **64-bit pHash** (2D Discrete Cosine Transform on a `32×32` luminance grid using top-left `8×8` low-frequency coefficients)
- **64-bit aHash** (derived on demand from the `16×16` luminance grid)
- **16×16 RGB & Luminance grids** + aspect ratio

Pairwise verification outputs a calibrated **0–100% visual similarity score** combining:
- **3×3 micro-shift alignment** (`dx, dy ∈ {-1, 0, +1}`, ~±6% handheld camera-shake tolerance)
- **Exposure-normalized RGB color fidelity** (tolerates subtle HDR/brightness variation while rejecting color swaps, grayscale filters, and different scenes)
- **Multi-block Structural Similarity (SSIM)** on luminance
- **Triple-hash agreement (`dHash + pHash + aHash`)** and aspect-ratio consistency gating

### 2. Scalable Duplicate Clustering (`src/lib/clustering.js`)
Scales cleanly to **15,000+ photos in ~100–300 ms** in the browser:
- **Stage 1A — Chronological & Scan-Order Sliding Windows (`±30` neighbors):** Guarantees 100% recall on consecutive handheld takes and unstacked burst shots.
- **Stage 1B — 4-Band Multi-Index Hashing (MIH):** Indexes `dHash`, `pHash`, and `aHash` independently to catch exact and near-exact duplicates uploaded months or years apart.
- **Stage 2 — Centroid-Guarded Union-Find Clustering:** Prevents transitive chaining while merging genuine duplicate clusters.
- **Stage 3 — Smart Keep-Rules & Dismissal:** Automatically selects the highest-resolution copy (oldest if tied), with per-group **Keep & Dismiss** persistence that preserves pagination state.

---

## Zero-Trust Local Security & Privacy (`src/lib/crypto.js`, `src/lib/db.js`)

- **AES-256-GCM Encryption at Rest:** Every stored fingerprint, URL, timestamp, resolution, dismissal record, and trash log in IndexedDB is encrypted with **AES-256-GCM** using fresh 96-bit CSPRNG IVs and store-bound Authenticated Additional Data (AAD).
- **HMAC-SHA-256 Blinded Keys:** IndexedDB primary keys are HMAC-SHA-256 digests—zero plaintext Google Photos IDs are written to disk.
- **Non-Extractable Keys & Optional Passphrase Vault:** Device-bound keys are generated with `extractable: false`, with an optional **PBKDF2-HMAC-SHA256 (310,000 iterations)** master passphrase vault and one-click **Crypto-Shredding**.
- **Strict Privilege Separation & Zero-XSS CSP:** Enforces `default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none';`, pure DOM rendering (`textContent`), strict HTTPS allowlists (`photos.google.com` & `*.googleusercontent.com`), and zero analytics or third-party servers.

---

## Cross-Browser Build & Installation

Build the store-compliant packages for Chromium, Firefox, and Safari:

```bash
node scripts/build-browsers.mjs
```

### 1. Chrome, Edge, Brave, Opera, Vivaldi, Arc
1. Open `chrome://extensions/` (or `edge://extensions/`, `brave://extensions/`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select `dist/chromium`.

### 2. Mozilla Firefox (Desktop 115+ & Android 120+)
1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and select `dist/firefox/manifest.json`.
3. Open the extension popup and grant Google Photos host access if prompted.

### 3. Apple Safari (macOS / iOS, Safari 16.4+)
```bash
xcrun safari-web-extension-converter dist/safari \
  --project-location ./safari-xcode-project \
  --app-name "Google Photos Deduper"
```

---

## Running Tests

```bash
node scripts/build-browsers.mjs
node --test tests/engine.test.mjs tests/security-crossbrowser.test.mjs
```

---

## License

MIT © [Rakibur Rahman](https://rakibur901.github.io)
