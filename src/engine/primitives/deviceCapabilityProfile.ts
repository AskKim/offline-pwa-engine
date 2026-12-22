/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Works out what this device can really do - storage, offline mode, sharing files - and how much data it will keep.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Pure Content-Agnostic Device Capability Tiers, Storage Retention Policies & Browser Compatibility Engine
 * (`@engine/primitives/deviceCapabilityProfile.ts`).
 *
 * Zero DOM, zero Node built-ins, zero domain terminology.
 */

import type { DeviceCapabilityTierNumber } from './deviceCapabilityTiers';
import {
  BROWSER_FEATURE_RUNTIME_PROFILES,
  parseBrowserMajorVersion,
} from './browserRuntimeSurfaces';

/**
 * The browser engines whose major version the compatibility assessment compares.
 */
export type BrowserWarningEngine = 'ios' | 'safari' | 'chrome' | 'firefox' | 'android';

/**
 * The browser-engine floor versions the compatibility assessment compares against, exported so the
 * numbers have one name the app and `scripts/verify-browser-floor.ts` both import instead of the
 * gate reading comparison text.
 */
export const BROWSER_WARNING_FLOORS: Readonly<Record<BrowserWarningEngine, number>> = {
  ios: 15,
  safari: 15,
  chrome: 95,
  firefox: 102,
  android: 10,
};

export type OptionalBrowserFeatureKey =
  | 'wasm'
  | 'worker'
  | 'opfs'
  | 'directoryPicker'
  | 'persistStorage'
  | 'clipboard'
  | 'webShare'
  | 'webp';

export interface BrowserFeatureSignals {
  userAgent: string;
  /** Touch points, needed to read an iPadOS 13+ "Macintosh" user agent correctly. */
  maxTouchPoints?: number;
  /** True when the page runs as an installed app (display-mode standalone or a native shell). */
  displayModeStandalone?: boolean;
  /** True when the page runs inside a native container (Android/iOS/desktop shell). */
  nativeShell?: boolean;
  /** `navigator.userAgentData.brands`, when the browser exposes client hints. */
  brandHints?: ReadonlyArray<{ brand: string; version: string }> | null;
  /** `navigator.userAgentData.platform`, when the browser exposes client hints. */
  brandPlatform?: string | null;
  /** Brave exposes `navigator.brave` while reporting a plain Chrome user agent. */
  braveHint?: boolean;
  promiseSupported: boolean;
  indexedDbSupported: boolean;
  wasmSupported: boolean;
  moduleWorkerSupported: boolean;
  opfsSupported: boolean;
  directoryPickerSupported: boolean;
  persistStorageSupported: boolean;
  clipboardWriteSupported: boolean;
  webShareFilesSupported: boolean;
  webpEncodeSupported: boolean;
  createImageBitmapSupported: boolean;
  workerRuntimeDisabled?: boolean;
}

export interface UnavailableBrowserFeature {
  key: OptionalBrowserFeatureKey;
  label: string;
  reason: string;
  fallback: string;
}

type BrowserFeatureSignalFlag =
  | 'wasmSupported'
  | 'moduleWorkerSupported'
  | 'opfsSupported'
  | 'directoryPickerSupported'
  | 'persistStorageSupported'
  | 'clipboardWriteSupported'
  | 'webShareFilesSupported'
  | 'webpEncodeSupported';

interface BrowserFeatureProfile extends UnavailableBrowserFeature {
  l?: string;
  s?: BrowserFeatureSignalFlag;
}

/**
 * One table for the feature-gap cards and the runtime report's prose limit list. The structured
 * entries are the keeper copy; `l` is the shorter sentence the runtime report uses.
 */
export const BROWSER_FEATURE_PROFILES: readonly BrowserFeatureProfile[] = [
  {
    key: 'wasm',
    label: 'WebAssembly SQLite Engine',
    reason: 'WebAssembly is disabled or unsupported in this browser environment.',
    fallback: 'Running safely in IndexedDB JSON mode; use Timestamped Backup (.JSON).',
    l: 'WebAssembly is blocked, so the database runs in the slower IndexedDB JSON mode.',
  },
  {
    key: 'worker',
    label: 'Background Archive Worker',
    reason: 'Background module Web Workers are unavailable or blocked here.',
    fallback: 'Processing archives asynchronously on the main browser tab thread.',
    l: 'Background archive workers are disabled, so .ZIP exports run in the page tab.',
    s: 'moduleWorkerSupported',
  },
  {
    key: 'opfs',
    label: 'OPFS On-Device Vault',
    reason: 'Origin Private File System storage is unsupported in this browser version.',
    fallback: 'Keeping rolling fallback Backup Copies in IndexedDB instead.',
    l: 'OPFS unavailable, so rolling Backup Copies stay in IndexedDB.',
  },
  {
    key: 'directoryPicker',
    label: 'Direct Local Folder Picker',
    reason: 'Direct folder access (showDirectoryPicker) is unsupported in this browser.',
    fallback: 'Use Share / Export Worker Delta and Timestamped Backup (.JSON) files instead.',
    l: 'No direct folder picker, so a Backup Sync Folder cannot be connected here.',
  },
  {
    key: 'persistStorage',
    label: 'Persistent Storage Lock',
    reason: 'Manual persistent storage locking is not exposed by this browser.',
    fallback: 'Storage eviction protection is managed automatically by your browser/OS.',
    l:
      'Persistent-storage locking is not offered, so the browser may clear data under pressure.',
  },
  {
    key: 'clipboard',
    label: 'One-Tap Clipboard Access',
    reason: 'Programmatic clipboard access is blocked or unsupported in this context.',
    fallback: 'Download the text/Markdown report file or copy from the inline text box.',
    s: 'clipboardWriteSupported',
  },
  {
    key: 'webShare',
    label: 'Native Share Sheet (Files)',
    reason: 'Native file sharing is unavailable on this browser.',
    fallback: 'Buttons automatically trigger a standard file download instead.',
    l: 'No native file share sheet; exports download as files instead.',
    s: 'webShareFilesSupported',
  },
  {
    key: 'webp',
    label: 'WebP Photo Compression',
    reason: 'Canvas WebP encoding is unavailable on this browser version.',
    fallback: 'Automatically compressing photos to compatible JPEG format.',
    s: 'webpEncodeSupported',
  },
];

BROWSER_FEATURE_RUNTIME_PROFILES.push(...BROWSER_FEATURE_PROFILES);

export interface BrowserCompatibilityAssessment {
  isOutdatedBrowser: boolean;
  /** Version evidence only (browser/OS majors); capability gaps live in `unavailableFeatures`. */
  outdatedReasons: string[];
  wasmFallbackActive: boolean;
  shouldConfirmHeavyZipExport: boolean;
  heavyZipCautionReason: string | null;
  signals: BrowserFeatureSignals;
  unavailableFeatures: UnavailableBrowserFeature[];
}

export interface HeavyZipExportGate {
  requiresConfirmation: boolean;
  title: string;
  body: string;
  advice: string;
}

export function parseBrowserEngineMajors(ua: string): {
  chromeMajor: number | null;
  firefoxMajor: number | null;
  safariMajor: number | null;
  iosMajor: number | null;
  androidMajor: number | null;
} {
  return {
    chromeMajor: parseBrowserMajorVersion(ua, 'chromium'),
    firefoxMajor: parseBrowserMajorVersion(ua, 'gecko'),
    safariMajor: parseBrowserMajorVersion(ua, 'webkit'),
    iosMajor: parseBrowserMajorVersion(ua, 'ios'),
    androidMajor: parseBrowserMajorVersion(ua, 'android'),
  };
}

export function assessGenericBrowserCompatibility(
  signals: BrowserFeatureSignals,
  deviceTier: DeviceCapabilityTierNumber
): BrowserCompatibilityAssessment {
  const ua = signals.userAgent || '';
  const { chromeMajor, firefoxMajor, safariMajor, iosMajor, androidMajor } =
    parseBrowserEngineMajors(ua);

  const outdatedReasons: string[] = [];

  if (iosMajor !== null && iosMajor < BROWSER_WARNING_FLOORS.ios) {
    outdatedReasons.push(`Older iOS version (iOS ${iosMajor}) with tighter WebKit limits`);
  }
  if (safariMajor !== null && safariMajor < BROWSER_WARNING_FLOORS.safari) {
    outdatedReasons.push(`Older Safari engine (Safari ${safariMajor})`);
  }
  if (chromeMajor !== null && chromeMajor < BROWSER_WARNING_FLOORS.chrome) {
    outdatedReasons.push(`Older Chromium-based browser (v${chromeMajor})`);
  }
  if (firefoxMajor !== null && firefoxMajor < BROWSER_WARNING_FLOORS.firefox) {
    outdatedReasons.push(`Older Firefox version (v${firefoxMajor})`);
  }
  if (androidMajor !== null && androidMajor < BROWSER_WARNING_FLOORS.android) {
    outdatedReasons.push(`Older Android WebView/OS (Android ${androidMajor})`);
  }
  // A feature gap is not age. iOS Safari cannot encode WebP from a canvas on any version (the
  // type is silently ignored and PNG comes back), and a missing `createImageBitmap` says the same
  // about the engine, not the calendar — so both stay in `unavailableFeatures`, where the capability
  // card names the fallback, and never raise "Older Browser Compatibility Mode" on a current phone.
  const isOutdatedBrowser = outdatedReasons.length > 0;
  const wasmFallbackActive = !signals.wasmSupported;
  const workerFallbackActive =
    !signals.moduleWorkerSupported || !!signals.workerRuntimeDisabled;

  const unavailableFeatures: UnavailableBrowserFeature[] = BROWSER_FEATURE_PROFILES.filter(
    (profile) =>
      !signals[
        profile.s ?? (`${profile.key}Supported` as BrowserFeatureSignalFlag)
      ] || (profile.key === 'worker' && workerFallbackActive)
  ).map(({ key, label, reason, fallback }) => ({ key, label, reason, fallback }));

  const shouldConfirmHeavyZipExport =
    deviceTier === 1 || isOutdatedBrowser || workerFallbackActive;

  let heavyZipCautionReason: string | null = null;
  if (shouldConfirmHeavyZipExport) {
    if (deviceTier === 1 && isOutdatedBrowser) {
      heavyZipCautionReason =
        'You appear to be on a lower-memory (Tier 1) device with an older browser version, so building a compressed .ZIP photo archive may run out of memory and close the tab.';
    } else if (deviceTier === 1) {
      heavyZipCautionReason =
        'This Tier 1 device has very limited memory (≤1 GB RAM), so building a compressed .ZIP archive with photos may exhaust tab memory.';
    } else if (isOutdatedBrowser) {
      heavyZipCautionReason =
        'You appear to be using an older browser version, where building large compressed .ZIP photo archives is more likely to run out of memory.';
    } else {
      heavyZipCautionReason =
        'Background archive Workers are unavailable in this browser, so .ZIP compression runs inside the main page tab and may struggle on large photo sets.';
    }
  }

  return {
    isOutdatedBrowser,
    outdatedReasons,
    wasmFallbackActive,
    shouldConfirmHeavyZipExport,
    heavyZipCautionReason,
    signals,
    unavailableFeatures,
  };
}

export function getGenericHeavyZipExportGate(
  assessment: { tier: DeviceCapabilityTierNumber },
  browserCompat: BrowserCompatibilityAssessment,
  options?: {
    datasetLabel?: string;
    jsonBackupLabel?: string;
  }
): HeavyZipExportGate {
  const requiresConfirmation =
    assessment.tier === 1 || browserCompat.shouldConfirmHeavyZipExport;

  if (!requiresConfirmation) {
    return {
      requiresConfirmation: false,
      title: '',
      body: '',
      advice: '',
    };
  }

  const datasetLabel = options?.datasetLabel || 'records';
  const jsonBackupLabel = options?.jsonBackupLabel || 'Timestamped Backup (.JSON)';

  return {
    requiresConfirmation: true,
    title: 'Memory Caution for Older or Lower-Memory Device',
    body:
      browserCompat.heavyZipCautionReason ||
      'Your device or browser may have limited memory for building large compressed .ZIP files.',
    advice: `You can still try creating the .ZIP archive below. If it fails or reloads the page, please use ${jsonBackupLabel} instead — it safely backs up your ${datasetLabel} using much less memory because of your older device or browser.`,
  };
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Browser identity, per-platform runtime surfaces and constructive guidance.
 *
 * Why this exists: "Firefox" is not one runtime. Firefox on Android installs from its own menu and
 * never fires an in-page install prompt; Firefox on iPhone is Apple's WebKit and cannot add a web
 * app to the Home Screen; Firefox on a computer has no manifest install at all and no folder
 * picker. A single `isOutdatedBrowser` flag cannot tell a user any of that, so identity is parsed
 * first (brand × platform × engine) and the guidance is resolved from the resulting surface.
 * ──────────────────────────────────────────────────────────────────────────── */


export * from './deviceCapabilityTiers';
export * from './browserRuntimeSurfaces';
