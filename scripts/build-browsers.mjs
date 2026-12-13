/**
 * Zero-dependency Cross-Browser Build Script
 *
 * Generates clean, store-compliant MV3 packages for every major browser:
 *  - dist/chromium  (Chrome, Microsoft Edge, Brave, Opera, Vivaldi, Arc)
 *  - dist/firefox   (Mozilla Firefox Desktop & Android 115+)
 *  - dist/safari    (Apple Safari 16.4+ Web Extension via Xcode converter)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');

const baseManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));

function copyRecursive(src, dst) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dst, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

function buildTarget(targetName, transformManifest) {
  const outDir = path.join(DIST, targetName);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  copyRecursive(path.join(ROOT, 'src'), path.join(outDir, 'src'));
  copyRecursive(path.join(ROOT, 'icons'), path.join(outDir, 'icons'));

  const manifest = transformManifest(structuredClone(baseManifest));
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log(`Built dist/${targetName} (MV${manifest.manifest_version})`);
}

// 1. Chromium (Chrome, Edge, Brave, Opera, Vivaldi, Arc)
buildTarget('chromium', (m) => {
  delete m.browser_specific_settings;
  m.background = {
    service_worker: 'src/background.js',
    type: 'module',
  };
  return m;
});

// 2. Firefox (Gecko MV3: event-page scripts + gecko ID + zero data collection declaration)
buildTarget('firefox', (m) => {
  m.background = {
    scripts: ['src/background.js'],
    type: 'module',
  };
  m.browser_specific_settings = {
    gecko: {
      id: 'google-photos-deduper@local.extension',
      strict_min_version: '115.0',
      data_collection_permissions: {
        required: ['none'],
      },
    },
    gecko_android: {
      strict_min_version: '120.0',
    },
  };
  return m;
});

// 3. Safari (WebKit MV3: strips Chromium-only unlimitedStorage, adds safari-web-extension metadata)
buildTarget('safari', (m) => {
  m.permissions = m.permissions.filter((p) => p !== 'unlimitedStorage');
  m.background = {
    service_worker: 'src/background.js',
    type: 'module',
    persistent: false,
  };
  m.browser_specific_settings = {
    'safari-web-extension': {
      strict_min_version: '16.4',
    },
  };
  return m;
});
