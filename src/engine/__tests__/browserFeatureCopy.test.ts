/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'vitest';
import {
  BROWSER_FEATURE_PROFILES,
  BROWSER_RUNTIME_SURFACES,
  assessGenericBrowserCompatibility,
  buildBrowserRuntimeReport,
  getGenericHeavyZipExportGate,
  type BrowserFeatureSignals,
  type BrowserRuntimeSignals,
} from '../primitives/deviceCapabilityProfile';

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const OLD_CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/80.0.0.0 Safari/537.36';

const fullFeatures = (overrides: Partial<BrowserFeatureSignals> = {}): BrowserFeatureSignals => ({
  userAgent: DESKTOP_UA,
  promiseSupported: true,
  indexedDbSupported: true,
  wasmSupported: true,
  moduleWorkerSupported: true,
  opfsSupported: true,
  directoryPickerSupported: true,
  persistStorageSupported: true,
  clipboardWriteSupported: true,
  webShareFilesSupported: true,
  webpEncodeSupported: true,
  createImageBitmapSupported: true,
  ...overrides,
});

const allGaps: BrowserFeatureSignals = fullFeatures({
  wasmSupported: false,
  moduleWorkerSupported: false,
  opfsSupported: false,
  directoryPickerSupported: false,
  persistStorageSupported: false,
  clipboardWriteSupported: false,
  webShareFilesSupported: false,
  webpEncodeSupported: false,
});

const structuredCopy = [
  {
    key: 'wasm',
    label: 'WebAssembly SQLite Engine',
    reason: 'WebAssembly is disabled or unsupported in this browser environment.',
    fallback: 'Running safely in IndexedDB JSON mode; use Timestamped Backup (.JSON).',
  },
  {
    key: 'worker',
    label: 'Background Archive Worker',
    reason: 'Background module Web Workers are unavailable or blocked here.',
    fallback: 'Processing archives asynchronously on the main browser tab thread.',
  },
  {
    key: 'opfs',
    label: 'OPFS On-Device Vault',
    reason: 'Origin Private File System storage is unsupported in this browser version.',
    fallback: 'Keeping rolling fallback Backup Copies in IndexedDB instead.',
  },
  {
    key: 'directoryPicker',
    label: 'Direct Local Folder Picker',
    reason: 'Direct folder access (showDirectoryPicker) is unsupported in this browser.',
    fallback: 'Use Share / Export Worker Delta and Timestamped Backup (.JSON) files instead.',
  },
  {
    key: 'persistStorage',
    label: 'Persistent Storage Lock',
    reason: 'Manual persistent storage locking is not exposed by this browser.',
    fallback: 'Storage eviction protection is managed automatically by your browser/OS.',
  },
  {
    key: 'clipboard',
    label: 'One-Tap Clipboard Access',
    reason: 'Programmatic clipboard access is blocked or unsupported in this context.',
    fallback: 'Download the text/Markdown report file or copy from the inline text box.',
  },
  {
    key: 'webShare',
    label: 'Native Share Sheet (Files)',
    reason: 'Native file sharing is unavailable on this browser.',
    fallback: 'Buttons automatically trigger a standard file download instead.',
  },
  {
    key: 'webp',
    label: 'WebP Photo Compression',
    reason: 'Canvas WebP encoding is unavailable on this browser version.',
    fallback: 'Automatically compressing photos to compatible JPEG format.',
  },
];

const runtimeLimitProse = [
  'WebAssembly is blocked, so the database runs in the slower IndexedDB JSON mode.',
  'OPFS unavailable, so rolling Backup Copies stay in IndexedDB.',
  'No direct folder picker, so a Backup Sync Folder cannot be connected here.',
  'No native file share sheet; exports download as files instead.',
  'Persistent-storage locking is not offered, so the browser may clear data under pressure.',
  'Background archive workers are disabled, so .ZIP exports run in the page tab.',
];

const surfaceLimits: Record<string, string[]> = {
  'chrome-desktop': [],
  'safari-macos': ['No direct folder picker, so no live Backup Sync Folder', 'Eviction risk without a Dock install'],
  'firefox-desktop': [
    'No install prompt and no standalone frame (except Windows taskbar pinning)',
    'No File System Access folder picker',
    'No Web Share on desktop',
  ],
  'chrome-android': [
    'No direct folder picker on Android',
    'Storage is lost if the installed app is removed or Chrome data is wiped',
  ],
  'samsung-internet-android': [
    'Samsung devices only',
    'No direct folder picker',
    'Clearing browser data removes the app’s storage',
  ],
  'other-chromium-android': ['Shortcut, not an installable Web App', 'No in-page install prompt'],
  'firefox-android': [
    'No in-page install prompt, so the app cannot offer its own Install button',
    'Uninstalling Firefox removes the Home Screen app',
    'No direct folder picker',
    'Firefox may clear site storage under pressure',
  ],
  'safari-ios': ['OPFS needs iOS 16.4 or later', 'No direct folder picker', 'Storage is tied to this device'],
  'ios-third-party': [
    'Cannot Add to Home Screen, so there is no installed app',
    'Storage is cleared with that browser’s data and the seven-day rule applies',
    'No direct folder picker',
  ],
  'android-webview': [
    'No install and no Home Screen icon',
    'The embedding app can clear this storage at any time',
    'File pickers and OPFS may be disabled by the host app',
  ],
  'in-app-browser': [
    'Cannot install the app',
    'Storage is wiped when the host app clears its cache',
    'File downloads and share sheets are often blocked',
  ],
  'android-apk': ['Android only', 'Installing from outside the store requires allowing unknown sources'],
  'native-shell': [],
  'unknown-browser': [
    'The browser and platform could not be read from its user agent',
    'Some features may be unavailable without warning',
  ],
};

const copyFields = ({ key, label, reason, fallback }: (typeof structuredCopy)[number]) => ({
  key,
  label,
  reason,
  fallback,
});

describe('browser feature-gap and heavy-ZIP copy dedup', () => {
  it('keeps the structural feature table and derived prose list exactly equal to the current output', () => {
    expect(BROWSER_FEATURE_PROFILES.map(copyFields)).toEqual(structuredCopy);
    expect(assessGenericBrowserCompatibility(allGaps, 3).unavailableFeatures).toEqual(structuredCopy);

    const report = buildBrowserRuntimeReport({
      ...(fullFeatures({
        wasmSupported: false,
        opfsSupported: false,
        directoryPickerSupported: false,
        webShareFilesSupported: false,
        persistStorageSupported: false,
      }) as unknown as BrowserRuntimeSignals),
      workerRuntimeDisabled: true,
    });
    expect(report.limitsNow).toEqual(runtimeLimitProse);
  });

  it('keeps every per-surface limit exactly as written', () => {
    expect(
      Object.fromEntries(
        Object.entries(BROWSER_RUNTIME_SURFACES).map(([id, surface]) => [id, surface.limits])
      )
    ).toEqual(surfaceLimits);
  });

  it('keeps the heavy-ZIP gate text exact for every confirmation path', () => {
    const modern = assessGenericBrowserCompatibility(fullFeatures(), 3);
    expect(getGenericHeavyZipExportGate({ tier: 3 }, modern, { datasetLabel: 'herd' })).toEqual({
      requiresConfirmation: false,
      title: '',
      body: '',
      advice: '',
    });

    const tierOne = assessGenericBrowserCompatibility(fullFeatures(), 1);
    expect(getGenericHeavyZipExportGate({ tier: 1 }, tierOne, { datasetLabel: 'herd' })).toEqual({
      requiresConfirmation: true,
      title: 'Memory Caution for Older or Lower-Memory Device',
      body: 'This Tier 1 device has very limited memory (≤1 GB RAM), so building a compressed .ZIP archive with photos may exhaust tab memory.',
      advice:
        'You can still try creating the .ZIP archive below. If it fails or reloads the page, please use Timestamped Backup (.JSON) instead — it safely backs up your herd using much less memory because of your older device or browser.',
    });

    const both = assessGenericBrowserCompatibility(
      fullFeatures({ userAgent: OLD_CHROME_UA }),
      1
    );
    expect(getGenericHeavyZipExportGate({ tier: 1 }, both, { datasetLabel: 'herd' }).body).toBe(
      'You appear to be on a lower-memory (Tier 1) device with an older browser version, so building a compressed .ZIP photo archive may run out of memory and close the tab.'
    );

    const older = assessGenericBrowserCompatibility(
      fullFeatures({ userAgent: OLD_CHROME_UA }),
      3
    );
    expect(getGenericHeavyZipExportGate({ tier: 3 }, older, { datasetLabel: 'herd' }).body).toBe(
      'You appear to be using an older browser version, where building large compressed .ZIP photo archives is more likely to run out of memory.'
    );

    const noWorker = assessGenericBrowserCompatibility(
      fullFeatures({ moduleWorkerSupported: false }),
      3
    );
    expect(getGenericHeavyZipExportGate({ tier: 3 }, noWorker, { datasetLabel: 'herd' }).body).toBe(
      'Background archive Workers are unavailable in this browser, so .ZIP compression runs inside the main page tab and may struggle on large photo sets.'
    );

    expect(getGenericHeavyZipExportGate({ tier: 1 }, modern, { datasetLabel: 'herd' })).toEqual({
      requiresConfirmation: true,
      title: 'Memory Caution for Older or Lower-Memory Device',
      body: 'Your device or browser may have limited memory for building large compressed .ZIP files.',
      advice:
        'You can still try creating the .ZIP archive below. If it fails or reloads the page, please use Timestamped Backup (.JSON) instead — it safely backs up your herd using much less memory because of your older device or browser.',
    });
  });
});
