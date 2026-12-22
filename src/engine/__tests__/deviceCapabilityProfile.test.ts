/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'vitest';
import {
  BROWSER_RUNTIME_SURFACES,
  assessGenericBrowserCompatibility,
  buildBrowserRuntimeReport,
  classifyGenericDeviceCapability,
  detectBrowserIdentity,
  getBrowserPlatformOptions,
  evaluateGenericWorkloadForTier,
  formatHardwareSignalSummary,
  getGenericTierStoragePolicy,
  inferDeviceFormFactor,
  parseAndroidMajorVersion,
  parseBrowserEngineMajors,
  parseIosMajorVersion,
  resolveBrowserRuntimeSurfaceId,
  type BrowserFeatureSignals,
  type BrowserRuntimeSignals,
  type DeviceHardwareSignals,
} from '../primitives/deviceCapabilityProfile';

const MB = 1024 * 1024;

const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.4 Mobile/15E148 Safari/604.1';
const IPAD_UA =
  'Mozilla/5.0 (iPad; CPU OS 15_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.7 Mobile/15E148 Safari/604.1';
const ANDROID_PHONE_UA =
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0 Mobile Safari/537.36';
const ANDROID_TABLET_UA =
  'Mozilla/5.0 (Linux; Android 12; SM-X700) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0 Safari/537.36';
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0 Safari/537.36';

const signals = (overrides: Partial<DeviceHardwareSignals> = {}): DeviceHardwareSignals => ({
  deviceMemoryGb: null,
  hardwareConcurrency: null,
  jsHeapLimitBytes: null,
  usedHeapBytes: null,
  userAgent: DESKTOP_UA,
  maxTouchPoints: 0,
  coarsePointer: false,
  screenWidthPx: 1920,
  screenHeightPx: 1080,
  devicePixelRatio: 1,
  ...overrides,
});

describe('Engine deviceCapabilityProfile form factor', () => {
  it('reads the user agent before falling back to pointer and screen heuristics', () => {
    expect(inferDeviceFormFactor(signals({ userAgent: IPAD_UA }))).toBe('tablet');
    expect(inferDeviceFormFactor(signals({ userAgent: IPHONE_UA }))).toBe('phone');
    expect(inferDeviceFormFactor(signals({ userAgent: ANDROID_PHONE_UA }))).toBe('phone');
    expect(inferDeviceFormFactor(signals({ userAgent: ANDROID_TABLET_UA }))).toBe('tablet');
    expect(inferDeviceFormFactor(signals())).toBe('desktop');
  });

  it('treats a touch Macintosh as a tablet and a coarse pointer as a phone', () => {
    expect(
      inferDeviceFormFactor(
        signals({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 5 })
      )
    ).toBe('tablet');
    expect(
      inferDeviceFormFactor(
        signals({
          userAgent: 'UnknownBrowser',
          coarsePointer: true,
          screenWidthPx: 412,
          screenHeightPx: 915,
        })
      )
    ).toBe('phone');
    expect(
      inferDeviceFormFactor(
        signals({ userAgent: 'UnknownBrowser', maxTouchPoints: 2, screenWidthPx: 390, screenHeightPx: 844 })
      )
    ).toBe('phone');
    // A wide screen outranks a coarse pointer: an unknown UA on a large touch display is a tablet.
    expect(inferDeviceFormFactor(signals({ userAgent: 'UnknownBrowser', coarsePointer: true }))).toBe(
      'tablet'
    );
  });

  it('sizes an Android device by its short screen edge when the UA says nothing else', () => {
    expect(
      inferDeviceFormFactor(
        signals({ userAgent: 'Mozilla/5.0 (Linux; Android 13)', screenWidthPx: 412, screenHeightPx: 915 })
      )
    ).toBe('phone');
    expect(
      inferDeviceFormFactor(
        signals({ userAgent: 'Mozilla/5.0 (Linux; Android 13)', screenWidthPx: 800, screenHeightPx: 1280 })
      )
    ).toBe('tablet');
  });
});

describe('Engine deviceCapabilityProfile user-agent versions', () => {
  it('parses the iOS major version only from Apple mobile user agents', () => {
    expect(parseIosMajorVersion(IPHONE_UA)).toBe(16);
    expect(parseIosMajorVersion(IPAD_UA)).toBe(15);
    expect(parseIosMajorVersion(DESKTOP_UA)).toBeNull();
    expect(parseIosMajorVersion(ANDROID_PHONE_UA)).toBeNull();
  });

  it('parses the Android major version and returns null when absent', () => {
    expect(parseAndroidMajorVersion(ANDROID_PHONE_UA)).toBe(13);
    expect(parseAndroidMajorVersion(ANDROID_TABLET_UA)).toBe(12);
    expect(parseAndroidMajorVersion(IPHONE_UA)).toBeNull();
  });
});

describe('Engine deviceCapabilityProfile hardware summary', () => {
  it('lists the measured signals it has and skips the ones it does not', () => {
    expect(
      formatHardwareSignalSummary(
        signals({ deviceMemoryGb: 8, hardwareConcurrency: 12, jsHeapLimitBytes: 4096 * MB }),
        'desktop'
      )
    ).toBe('Desktop/Laptop · ~8 GB browser RAM · 12 CPU threads · 4096 MB JS heap limit');
    expect(formatHardwareSignalSummary(signals({ jsHeapLimitBytes: 0 }), 'tablet')).toBe('Tablet');
    expect(formatHardwareSignalSummary(signals(), 'phone')).toBe('Phone');
  });
});

describe('Engine deviceCapabilityProfile tier classification', () => {
  it('gives a desktop with headroom the top tier and no low-memory handling', () => {
    const result = classifyGenericDeviceCapability(
      signals({ deviceMemoryGb: 16, hardwareConcurrency: 8, jsHeapLimitBytes: 4096 * MB })
    );
    expect(result.tier).toBe(5);
    expect(result.formFactor).toBe('desktop');
    expect(result.confidence).toBe('measured');
    expect(result.shouldApplyLowMemoryHandling).toBe(false);
    expect(result.definition.slug).toBe('desktop-powerhouse');
    expect(result.definition.maxRecommendedRecords).toBeNull();
  });

  it('drops a desktop to the lowest tier on measured RAM or heap starvation', () => {
    expect(classifyGenericDeviceCapability(signals({ deviceMemoryGb: 1, hardwareConcurrency: 8 })).tier).toBe(1);
    expect(
      classifyGenericDeviceCapability(signals({ deviceMemoryGb: 2, hardwareConcurrency: 8 })).tier
    ).toBe(2);
    expect(
      classifyGenericDeviceCapability(signals({ jsHeapLimitBytes: 100 * MB, hardwareConcurrency: 8 })).tier
    ).toBe(1);
  });

  it('scales phones by RAM and then by the iOS version when RAM is unknown', () => {
    const phoneWithRam = classifyGenericDeviceCapability(
      signals({ userAgent: IPHONE_UA, deviceMemoryGb: 2 })
    );
    expect(phoneWithRam.tier).toBe(2);
    expect(phoneWithRam.formFactor).toBe('phone');
    expect(phoneWithRam.shouldApplyLowMemoryHandling).toBe(true);

    const oldIphone = classifyGenericDeviceCapability(
      signals({ userAgent: IPHONE_UA.replace('OS 16_4', 'OS 12_1') })
    );
    expect(oldIphone.tier).toBe(2);
    expect(oldIphone.confidence).toBe('estimated');
  });

  it('caps a tablet tier at the heap it can actually use', () => {
    expect(classifyGenericDeviceCapability(signals({ userAgent: IPAD_UA, deviceMemoryGb: 8 })).tier).toBe(4);
    expect(
      classifyGenericDeviceCapability(signals({ userAgent: IPAD_UA, jsHeapLimitBytes: 100 * MB })).tier
    ).toBe(1);
  });

  it('returns the storage policy that belongs to the tier it chose', () => {
    const tierOne = classifyGenericDeviceCapability(signals({ deviceMemoryGb: 1, hardwareConcurrency: 2 }));
    expect(getGenericTierStoragePolicy(tierOne.tier)).toBe(tierOne.definition && getGenericTierStoragePolicy(1));
    expect(getGenericTierStoragePolicy(1).dehydrateMirrorPhotos).toBe(true);
    expect(getGenericTierStoragePolicy(1).maxSafeImportBytesHint).toBe(8 * MB);
  });
});

describe('Engine deviceCapabilityProfile workload evaluation', () => {
  const assessment = (maxRecommendedRecords: number | null) => ({
    definition: { maxRecommendedRecords, shortLabel: 'Tier 2 · Survival' },
  });

  it('reports ok with no guidance when the tier has no ceiling', () => {
    expect(evaluateGenericWorkloadForTier(50000, assessment(null))).toEqual({
      totalRecords: 50000,
      maxRecommendedRecords: null,
      utilizationPercent: null,
      status: 'ok',
      guidance: null,
    });
  });

  it('warns as the registry approaches the ceiling and blocks past it', () => {
    const approaching = evaluateGenericWorkloadForTier(2500, assessment(3000));
    expect(approaching.status).toBe('approaching_limit');
    expect(approaching.utilizationPercent).toBe(83);
    expect(approaching.guidance).toContain('Compact photo optimization is recommended.');

    const over = evaluateGenericWorkloadForTier(3500, assessment(3000));
    expect(over.status).toBe('over_limit');
    expect(over.guidance).toContain('exceeds this Tier 2 · Survival device');
  });

  it('honours caller guidance and clamps odd counts', () => {
    expect(
      evaluateGenericWorkloadForTier(4000, assessment(10), { overLimitAdvice: 'Export a backup first.' })
        .guidance
    ).toBe('Export a backup first.');
    expect(evaluateGenericWorkloadForTier(-12, assessment(3000)).totalRecords).toBe(0);
    expect(evaluateGenericWorkloadForTier(Number.NaN, assessment(3000)).status).toBe('ok');
    expect(evaluateGenericWorkloadForTier(100000, assessment(10)).utilizationPercent).toBe(999);
  });
});

const FIREFOX_ANDROID_UA =
  'Mozilla/5.0 (Android 14; Mobile; rv:128.0) Gecko/128.0 Firefox/128.0';
const FIREFOX_IOS_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/128.0 Mobile/15E148 Safari/605.1.15';
const FIREFOX_DESKTOP_UA =
  'Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0';
const CHROME_ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const SAFARI_IPAD_DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';
const ANDROID_WEBVIEW_UA =
  'Mozilla/5.0 (Linux; Android 13; SM-G991B; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36';

describe('Engine deviceCapabilityProfile browser engine majors', () => {
  it('pins all five parsed majors for the browser families and platforms', () => {
    const cases: Array<{
      name: string;
      ua: string;
      expected: {
        chromeMajor: number | null;
        firefoxMajor: number | null;
        safariMajor: number | null;
        iosMajor: number | null;
        androidMajor: number | null;
      };
    }> = [
      {
        name: 'Chrome on Android',
        ua: CHROME_ANDROID_UA,
        expected: { chromeMajor: 126, firefoxMajor: null, safariMajor: null, iosMajor: null, androidMajor: 14 },
      },
      {
        name: 'Edge on Windows',
        ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0',
        expected: { chromeMajor: 126, firefoxMajor: null, safariMajor: null, iosMajor: null, androidMajor: null },
      },
      {
        name: 'Opera',
        ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 OPR/112.0.0.0',
        expected: { chromeMajor: 126, firefoxMajor: null, safariMajor: null, iosMajor: null, androidMajor: null },
      },
      {
        name: 'Samsung Internet',
        ua: 'Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/23.0 Chrome/115.0.0.0 Mobile Safari/537.36',
        expected: { chromeMajor: 115, firefoxMajor: null, safariMajor: null, iosMajor: null, androidMajor: 13 },
      },
      {
        name: 'Firefox desktop',
        ua: FIREFOX_DESKTOP_UA,
        expected: { chromeMajor: null, firefoxMajor: 128, safariMajor: null, iosMajor: null, androidMajor: null },
      },
      {
        name: 'Firefox iOS',
        ua: FIREFOX_IOS_UA,
        expected: { chromeMajor: null, firefoxMajor: null, safariMajor: null, iosMajor: 17, androidMajor: null },
      },
      {
        name: 'Safari on macOS',
        ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
        expected: { chromeMajor: null, firefoxMajor: null, safariMajor: 17, iosMajor: null, androidMajor: null },
      },
      {
        name: 'Chrome on iOS',
        ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0.6478.54 Mobile/15E148 Safari/604.1',
        expected: { chromeMajor: 126, firefoxMajor: null, safariMajor: null, iosMajor: 17, androidMajor: null },
      },
      {
        name: 'iPadOS 13+ desktop-style',
        ua: SAFARI_IPAD_DESKTOP_UA,
        expected: { chromeMajor: null, firefoxMajor: null, safariMajor: 17, iosMajor: null, androidMajor: null },
      },
      {
        name: 'Android WebView',
        ua: ANDROID_WEBVIEW_UA,
        expected: { chromeMajor: 120, firefoxMajor: null, safariMajor: null, iosMajor: null, androidMajor: 13 },
      },
    ];
    for (const entry of cases) {
      expect(parseBrowserEngineMajors(entry.ua), entry.name).toEqual(entry.expected);
    }
  });

  it('pins the same five numbers through the compatibility reasons', () => {
    const compatible = (userAgent: string): BrowserFeatureSignals => ({
      userAgent,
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
    });
    const cases: Array<{ name: string; ua: string; reasons: string[] }> = [
      {
        name: 'Chrome on Android',
        ua: 'Mozilla/5.0 (Linux; Android 9; Pixel 3) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/94.0.0.0 Mobile Safari/537.36',
        reasons: ['Older Chromium-based browser (v94)', 'Older Android WebView/OS (Android 9)'],
      },
      {
        name: 'Edge on Windows',
        ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/94.0.0.0 Safari/537.36 Edg/94.0.0.0',
        reasons: ['Older Chromium-based browser (v94)'],
      },
      {
        name: 'Opera',
        ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/94.0.0.0 Safari/537.36 OPR/112.0.0.0',
        reasons: ['Older Chromium-based browser (v94)'],
      },
      {
        name: 'Samsung Internet',
        ua: 'Mozilla/5.0 (Linux; Android 9; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/15.0 Chrome/94.0.0.0 Mobile Safari/537.36',
        reasons: ['Older Chromium-based browser (v94)', 'Older Android WebView/OS (Android 9)'],
      },
      {
        name: 'Firefox desktop',
        ua: 'Mozilla/5.0 (X11; Linux x86_64; rv:101.0) Gecko/20100101 Firefox/101.0',
        reasons: ['Older Firefox version (v101)'],
      },
      {
        name: 'Firefox iOS',
        ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 14_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/128.0 Mobile/15E148 Safari/604.1',
        reasons: ['Older iOS version (iOS 14) with tighter WebKit limits'],
      },
      {
        name: 'Safari on macOS',
        ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/14.1 Safari/605.1.15',
        reasons: ['Older Safari engine (Safari 14)'],
      },
      {
        name: 'Chrome on iOS',
        ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 14_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/94.0.6478.54 Mobile/15E148 Safari/604.1',
        reasons: [
          'Older iOS version (iOS 14) with tighter WebKit limits',
          'Older Chromium-based browser (v94)',
        ],
      },
      {
        name: 'iPadOS 13+ desktop-style',
        ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1 Safari/605.1.15',
        reasons: ['Older Safari engine (Safari 13)'],
      },
      {
        name: 'Android WebView',
        ua: 'Mozilla/5.0 (Linux; Android 9; SM-G991B; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/94.0.0.0 Mobile Safari/537.36',
        reasons: ['Older Chromium-based browser (v94)', 'Older Android WebView/OS (Android 9)'],
      },
    ];
    for (const entry of cases) {
      expect(
        assessGenericBrowserCompatibility(compatible(entry.ua), 3).outdatedReasons,
        entry.name
      ).toEqual(entry.reasons);
    }
  });
});

const browserSignals = (
  overrides: Partial<BrowserRuntimeSignals> = {}
): BrowserRuntimeSignals => ({
  userAgent: DESKTOP_UA,
  maxTouchPoints: 0,
  displayModeStandalone: false,
  nativeShell: false,
  brandHints: null,
  brandPlatform: null,
  braveHint: false,
  opfsSupported: true,
  directoryPickerSupported: true,
  webShareFilesSupported: false,
  persistStorageSupported: true,
  wasmSupported: true,
  moduleWorkerSupported: true,
  webpEncodeSupported: true,
  workerRuntimeDisabled: false,
  ...overrides,
});

describe('Engine deviceCapabilityProfile browser identity', () => {
  it('treats one brand on three platforms as three different runtimes', () => {
    const android = detectBrowserIdentity(
      browserSignals({ userAgent: FIREFOX_ANDROID_UA, maxTouchPoints: 5 })
    );
    expect(android.brand).toBe('firefox');
    expect(android.platform).toBe('android');
    expect(android.engine).toBe('gecko');
    expect(android.engineVersionMajor).toBe(128);
    expect(android.surfaceId).toBe('firefox-android');

    const iphone = detectBrowserIdentity(
      browserSignals({ userAgent: FIREFOX_IOS_UA, maxTouchPoints: 5 })
    );
    expect(iphone.brand).toBe('firefox');
    expect(iphone.platform).toBe('ios');
    expect(iphone.engine).toBe('webkit');
    expect(iphone.surfaceId).toBe('ios-third-party');

    const desktop = detectBrowserIdentity(browserSignals({ userAgent: FIREFOX_DESKTOP_UA }));
    expect(desktop.platform).toBe('linux');
    expect(desktop.surfaceId).toBe('firefox-desktop');
    expect(desktop.isMobile).toBe(false);
  });

  it('reads an iPadOS desktop user agent as an iPad, not a Mac', () => {
    const ipad = detectBrowserIdentity(
      browserSignals({ userAgent: SAFARI_IPAD_DESKTOP_UA, maxTouchPoints: 5 })
    );
    expect(ipad.platform).toBe('ipados');
    expect(ipad.surfaceId).toBe('safari-ios');

    const mac = detectBrowserIdentity(
      browserSignals({ userAgent: SAFARI_IPAD_DESKTOP_UA, maxTouchPoints: 0 })
    );
    expect(mac.platform).toBe('macos');
    expect(mac.surfaceId).toBe('safari-macos');
  });

  it('names the browser on iOS and keeps the system version separate from the brand', () => {
    // Chrome on iOS runs WebKit and its own version token is not the system version: both numbers
    // matter, because the install path follows the system while the brand names the app.
    const chromeIos = detectBrowserIdentity(
      browserSignals({
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0.6478.54 Mobile/15E148 Safari/604.1',
        maxTouchPoints: 5,
      })
    );
    expect(chromeIos.brand).toBe('chrome');
    expect(chromeIos.brandLabel).toBe('Chrome');
    expect(chromeIos.brandVersionMajor).toBe(126);
    expect(chromeIos.engine).toBe('webkit');
    expect(chromeIos.engineVersionMajor).toBe(17);
    expect(chromeIos.surfaceId).toBe('ios-third-party');
    expect(chromeIos.signalSummary).toContain('Chrome 126');
    expect(chromeIos.signalSummary).toContain('WebKit 17');
  });

  it('reads a version from the iPadOS desktop user agent', () => {
    const ipad = detectBrowserIdentity(
      browserSignals({ userAgent: SAFARI_IPAD_DESKTOP_UA, maxTouchPoints: 5 })
    );
    expect(ipad.platform).toBe('ipados');
    expect(ipad.brandVersionMajor).toBe(17);
    expect(ipad.engineVersionMajor).toBe(17);
    expect(ipad.signalSummary).toContain('Safari 17');
  });

  it('does not slip a third-party iOS app into the Safari or plain-browser slot', () => {
    // DuckDuckGo sends a full Safari user agent plus its own token; the Google app is a WebView.
    const duckDuckGo = detectBrowserIdentity(
      browserSignals({
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1 DuckDuckGo/7',
        maxTouchPoints: 5,
      })
    );
    expect(duckDuckGo.platform).toBe('ios');
    expect(duckDuckGo.brand).toBe('ios-other');
    expect(duckDuckGo.surfaceId).toBe('ios-third-party');

    const googleApp = detectBrowserIdentity(
      browserSignals({
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) GSA/320.0.0 Mobile/15E148 Safari/604.1',
        maxTouchPoints: 5,
      })
    );
    expect(googleApp.brand).toBe('in-app-browser');
    expect(googleApp.isEmbedded).toBe(true);
  });

  it('prefers client hints and the Brave probe when the user agent says merely Chrome', () => {
    const brave = detectBrowserIdentity(
      browserSignals({ braveHint: true, brandHints: [{ brand: 'Brave', version: '126' }] })
    );
    expect(brave.brand).toBe('brave');
    expect(brave.brandVersionMajor).toBe(126);
    expect(brave.surfaceId).toBe('chrome-desktop');

    const edge = detectBrowserIdentity(
      browserSignals({ brandHints: [{ brand: 'Microsoft Edge', version: '126' }] })
    );
    expect(edge.brand).toBe('edge');
    expect(edge.brandLabel).toBe('Edge');
  });

  it('separates Android WebView and in-app browsers from a real browser', () => {
    const webview = detectBrowserIdentity(
      browserSignals({ userAgent: ANDROID_WEBVIEW_UA, maxTouchPoints: 5 })
    );
    expect(webview.brand).toBe('android-webview');
    expect(webview.isEmbedded).toBe(true);
    expect(webview.surfaceId).toBe('android-webview');

    const inApp = detectBrowserIdentity(
      browserSignals({
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 320.0.0.0',
        maxTouchPoints: 5,
      })
    );
    expect(inApp.brand).toBe('in-app-browser');
    expect(inApp.platform).toBe('ios');
    expect(inApp.surfaceId).toBe('in-app-browser');
  });
});

describe('Engine deviceCapabilityProfile browser guidance', () => {
  it('tells Firefox-on-Android users what to do and what Chrome would give them', () => {
    const report = buildBrowserRuntimeReport(
      browserSignals({
        userAgent: FIREFOX_ANDROID_UA,
        maxTouchPoints: 5,
        directoryPickerSupported: false,
        persistStorageSupported: false,
      })
    );
    expect(report.status).toBe('workable');
    expect(report.statusLabel).toBe('Works with limits');
    expect(report.install?.title).toContain('Firefox menu');
    expect(report.recommendedSurface?.id).toBe('chrome-android');
    expect(report.limitsNow.join(' ')).toContain('No direct folder picker');
    expect(report.alternatives.map((option) => option.id)).toContain('android-apk');
  });

  it('sends third-party iOS browsers to Safari for installation', () => {
    const report = buildBrowserRuntimeReport(
      browserSignals({ userAgent: FIREFOX_IOS_UA, maxTouchPoints: 5 })
    );
    expect(report.status).toBe('workable');
    expect(report.install?.title).toContain('Safari');
    expect(report.recommendedSurface?.id).toBe('safari-ios');
    expect(report.platformNote).toContain('WebKit');
  });

  it('marks embedded browsers as act-now and points at a real browser', () => {
    const webview = buildBrowserRuntimeReport(
      browserSignals({ userAgent: ANDROID_WEBVIEW_UA, maxTouchPoints: 5 })
    );
    expect(webview.status).toBe('act-now');
    expect(webview.recommendedSurface?.id).toBe('chrome-android');
    expect(webview.limitsNow.join(' ')).toContain('No install');
  });

  it('stops offering an install once the app is running installed', () => {
    const installed = buildBrowserRuntimeReport(
      browserSignals({
        userAgent: CHROME_ANDROID_UA,
        maxTouchPoints: 5,
        displayModeStandalone: true,
      })
    );
    expect(installed.identity.isInstalled).toBe(true);
    expect(installed.install).toBeNull();
    expect(installed.nextActions[0].label).toBe('Already installed');

    const nativeShell = buildBrowserRuntimeReport(
      browserSignals({ nativeShell: true, userAgent: CHROME_ANDROID_UA, maxTouchPoints: 5 })
    );
    expect(nativeShell.surface.id).toBe('native-shell');
    expect(nativeShell.status).toBe('ready');
  });

  it('reports live feature gaps as limits instead of hiding them in a version check', () => {
    const report = buildBrowserRuntimeReport(
      browserSignals({
        userAgent: CHROME_ANDROID_UA,
        maxTouchPoints: 5,
        wasmSupported: false,
        opfsSupported: false,
        webShareFilesSupported: false,
        workerRuntimeDisabled: true,
      })
    );
    expect(report.worksNow[0]).toContain('IndexedDB JSON storage');
    expect(report.limitsNow).toContain(
      'WebAssembly is blocked, so the database runs in the slower IndexedDB JSON mode.'
    );
    expect(report.limitsNow.join(' ')).toContain('Background archive workers are disabled');
  });

  it('keeps the per-platform option list complete and ordered by fitness', () => {
    expect(getBrowserPlatformOptions('ios').map((option) => option.id)).toEqual([
      'safari-ios',
      'ios-third-party',
      'in-app-browser',
    ]);
    const android = getBrowserPlatformOptions('android');
    expect(android[0].id).toBe('chrome-android');
    expect(android[0].support).toBe('best');
    expect(android.some((option) => option.id === 'firefox-android')).toBe(true);

    const unknown = buildBrowserRuntimeReport(
      browserSignals({ userAgent: 'SomethingElse/1.0' })
    );
    expect(unknown.identity.surfaceId).toBe('unknown-browser');
    expect(unknown.status).toBe('workable');
    expect(unknown.limitsNow.join(' ')).toContain('could not be read');
  });
});

describe('Engine deviceCapabilityProfile runtime surface arms', () => {
  it('reads every client-hint platform and its touch-point split', () => {
    const platformFor = (brandPlatform: string, maxTouchPoints = 0) =>
      detectBrowserIdentity(browserSignals({ brandPlatform, maxTouchPoints })).platform;
    expect(platformFor('Android')).toBe('android');
    expect(platformFor('iPadOS')).toBe('ipados');
    expect(platformFor('iOS', 1)).toBe('ios');
    expect(platformFor('iOS', 5)).toBe('ipados');
    expect(platformFor('ChromeOS')).toBe('chromeos');
    expect(platformFor('Windows')).toBe('windows');
    expect(platformFor('macOS', 0)).toBe('macos');
    expect(platformFor('macOS', 5)).toBe('ipados');
    expect(platformFor('Linux')).toBe('linux');
  });

  it('reads iPad and ChromeOS user agents and an empty user agent', () => {
    const ipad = detectBrowserIdentity(
      browserSignals({ userAgent: IPAD_UA, maxTouchPoints: 5 })
    );
    expect(ipad.platform).toBe('ipados');
    expect(ipad.brand).toBe('safari');
    expect(ipad.surfaceId).toBe('safari-ios');

    const chromeos = detectBrowserIdentity(
      browserSignals({
        userAgent:
          'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0 Safari/537.36',
      })
    );
    expect(chromeos.platform).toBe('chromeos');
    expect(chromeos.surfaceId).toBe('chrome-desktop');

    const empty = detectBrowserIdentity({ userAgent: '' });
    expect(empty.platform).toBe('unknown');
    expect(empty.brand).toBe('unknown');
    expect(empty.engine).toBe('unknown');
    expect(empty.confidence).toBe('estimated');
    expect(empty.surfaceId).toBe('unknown-browser');
  });

  it('names Samsung Internet, Edge, Opera and hinted brands from their tokens', () => {
    const samsung = detectBrowserIdentity(
      browserSignals({
        userAgent:
          'Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/23.0 Chrome/115.0 Mobile Safari/537.36',
        maxTouchPoints: 5,
      })
    );
    expect(samsung.brand).toBe('samsung-internet');
    expect(samsung.brandVersionMajor).toBe(23);
    expect(samsung.surfaceId).toBe('samsung-internet-android');

    const edge = detectBrowserIdentity(
      browserSignals({
        userAgent:
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 Edg/126.0',
      })
    );
    expect(edge.brand).toBe('edge');
    expect(edge.brandVersionMajor).toBe(126);
    expect(edge.surfaceId).toBe('chrome-desktop');

    const opera = detectBrowserIdentity(
      browserSignals({
        userAgent:
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 OPR/112.0',
      })
    );
    expect(opera.brand).toBe('opera');
    expect(opera.brandVersionMajor).toBe(112);

    const hintedBrave = detectBrowserIdentity(
      browserSignals({ brandHints: [{ brand: 'Brave', version: '126' }] })
    );
    expect(hintedBrave.brand).toBe('brave');
    expect(hintedBrave.brandVersionMajor).toBe(126);

    const hintedOpera = detectBrowserIdentity(
      browserSignals({ brandHints: [{ brand: 'Opera', version: '112' }] })
    );
    expect(hintedOpera.brand).toBe('opera');

    const hintedSamsung = detectBrowserIdentity(
      browserSignals({ brandHints: [{ brand: 'Samsung Internet', version: '23' }] })
    );
    expect(hintedSamsung.brand).toBe('samsung-internet');
    expect(hintedSamsung.brandVersionMajor).toBe(23);

    const hintedSamsungUnreadable = detectBrowserIdentity(
      browserSignals({ brandHints: [{ brand: 'Samsung Internet', version: 'beta' }] })
    );
    expect(hintedSamsungUnreadable.brand).toBe('samsung-internet');
    expect(hintedSamsungUnreadable.brandVersionMajor).toBeNull();
  });

  it('reads CriOS outside iOS and an iOS browser with no Safari shell', () => {
    const crios = detectBrowserIdentity(
      browserSignals({
        userAgent:
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) CriOS/126.0 Safari/537.36',
      })
    );
    expect(crios.brand).toBe('chrome');
    expect(crios.platform).toBe('windows');
    expect(crios.brandVersionMajor).toBe(126);

    const bareIos = detectBrowserIdentity(
      browserSignals({
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
        maxTouchPoints: 5,
      })
    );
    expect(bareIos.brand).toBe('ios-other');
    expect(bareIos.surfaceId).toBe('ios-third-party');
  });

  it('falls back to the engine named in the user agent when the brand is unknown', () => {
    const webkit = detectBrowserIdentity(
      browserSignals({
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
      })
    );
    expect(webkit.brand).toBe('unknown');
    expect(webkit.engine).toBe('webkit');
    expect(webkit.engineVersionMajor).toBeNull();

    const gecko = detectBrowserIdentity(
      browserSignals({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101' })
    );
    expect(gecko.brand).toBe('unknown');
    expect(gecko.engine).toBe('gecko');
    expect(gecko.engineVersionMajor).toBeNull();

    const chromium = detectBrowserIdentity(
      browserSignals({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chromium' })
    );
    expect(chromium.brand).toBe('unknown');
    expect(chromium.engine).toBe('chromium');
    expect(chromium.engineVersionMajor).toBeNull();

    const ipadNoVersion = detectBrowserIdentity(
      browserSignals({
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
        maxTouchPoints: 5,
      })
    );
    expect(ipadNoVersion.platform).toBe('ipados');
    expect(ipadNoVersion.brand).toBe('ios-other');
    expect(ipadNoVersion.engineVersionMajor).toBeNull();
  });

  it('reads a version from client hints when the user agent has no brand token', () => {
    const hintedEdge = detectBrowserIdentity(
      browserSignals({
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        brandHints: [{ brand: 'Microsoft Edge', version: '126' }],
      })
    );
    expect(hintedEdge.brand).toBe('edge');
    expect(hintedEdge.engine).toBe('chromium');
    expect(hintedEdge.engineVersionMajor).toBeNull();
    expect(hintedEdge.brandVersionMajor).toBe(126);

    const fxiosOutsideIos = detectBrowserIdentity(
      browserSignals({ userAgent: 'Mozilla/5.0 (Windows NT 10.0) FxiOS/128.0' })
    );
    expect(fxiosOutsideIos.brand).toBe('firefox');
    expect(fxiosOutsideIos.engine).toBe('gecko');
    expect(fxiosOutsideIos.engineVersionMajor).toBeNull();
    expect(fxiosOutsideIos.brandVersionMajor).toBe(128);
  });

  it('resolves every runtime surface id, including the installed Android APK', () => {
    expect(
      resolveBrowserRuntimeSurfaceId({ brand: 'native-shell', platform: 'android', isInstalled: true })
    ).toBe('native-shell');
    expect(
      resolveBrowserRuntimeSurfaceId({ brand: 'in-app-browser', platform: 'ios', isInstalled: false })
    ).toBe('in-app-browser');
    expect(
      resolveBrowserRuntimeSurfaceId({ brand: 'android-webview', platform: 'android', isInstalled: false })
    ).toBe('android-webview');
    expect(
      resolveBrowserRuntimeSurfaceId({ brand: 'safari', platform: 'ios', isInstalled: false })
    ).toBe('safari-ios');
    expect(
      resolveBrowserRuntimeSurfaceId({ brand: 'chrome', platform: 'ios', isInstalled: false })
    ).toBe('ios-third-party');
    expect(
      resolveBrowserRuntimeSurfaceId({ brand: 'samsung-internet', platform: 'android', isInstalled: false })
    ).toBe('samsung-internet-android');
    expect(
      resolveBrowserRuntimeSurfaceId({ brand: 'firefox', platform: 'android', isInstalled: false })
    ).toBe('firefox-android');
    expect(
      resolveBrowserRuntimeSurfaceId({ brand: 'chrome', platform: 'android', isInstalled: false })
    ).toBe('chrome-android');
    for (const brand of ['edge', 'opera', 'brave', 'ios-other'] as const) {
      expect(
        resolveBrowserRuntimeSurfaceId({ brand, platform: 'android', isInstalled: false })
      ).toBe('other-chromium-android');
    }
    expect(
      resolveBrowserRuntimeSurfaceId({ brand: 'unknown', platform: 'android', isInstalled: true })
    ).toBe('android-apk');
    expect(
      resolveBrowserRuntimeSurfaceId({ brand: 'unknown', platform: 'android', isInstalled: false })
    ).toBe('other-chromium-android');
    expect(
      resolveBrowserRuntimeSurfaceId({ brand: 'firefox', platform: 'linux', isInstalled: false })
    ).toBe('firefox-desktop');
    expect(
      resolveBrowserRuntimeSurfaceId({ brand: 'safari', platform: 'macos', isInstalled: false })
    ).toBe('safari-macos');
    for (const platform of ['windows', 'macos', 'linux', 'chromeos'] as const) {
      expect(
        resolveBrowserRuntimeSurfaceId({ brand: 'chrome', platform, isInstalled: false })
      ).toBe('chrome-desktop');
    }
    expect(
      resolveBrowserRuntimeSurfaceId({ brand: 'unknown', platform: 'unknown', isInstalled: false })
    ).toBe('unknown-browser');
  });

  it('reports a complete capability object for every runtime surface', () => {
    const supportLabels = {
      best: 'Best available',
      good: 'Works well',
      limited: 'Works with limits',
      'not-recommended': 'Not recommended',
    } as const;
    const engines = ['chromium', 'gecko', 'webkit', 'unknown', 'native'];
    const installKinds = [
      'in-page-prompt',
      'browser-menu',
      'ios-share-sheet',
      'macos-add-to-dock',
      'native-app',
      'already-installed',
      'cannot-install',
    ];
    const durability = ['strong', 'moderate', 'fragile'];
    const entries = Object.entries(BROWSER_RUNTIME_SURFACES);
    expect(entries).toHaveLength(14);
    for (const [id, profile] of entries) {
      expect(profile.id).toBe(id);
      expect(profile.label.length).toBeGreaterThan(0);
      expect(engines).toContain(profile.engine);
      expect(profile.supportLabel).toBe(supportLabels[profile.support]);
      expect(installKinds).toContain(profile.installKind);
      expect(profile.installTitle.length).toBeGreaterThan(0);
      expect(Array.isArray(profile.installSteps)).toBe(true);
      expect(profile.nextActions.length).toBeGreaterThan(0);
      expect(durability).toContain(profile.storageDurability);
      expect(profile.storageNote.length).toBeGreaterThan(0);
      expect(profile.runsAppAs.length).toBeGreaterThan(0);
      if (id === 'native-shell') {
        expect(profile.installSteps).toEqual([]);
      } else {
        expect(profile.installSteps.length).toBeGreaterThan(0);
      }
      if (id === 'unknown-browser') {
        expect(profile.strengths).toEqual([]);
      } else {
        expect(profile.strengths.length).toBeGreaterThan(0);
      }
    }
  });

  it('reports the matching surface, status and recommendation for every surface', () => {
    const cases: Array<[string, BrowserRuntimeSignals]> = [
      ['chrome-desktop', browserSignals()],
      ['chrome-android', browserSignals({ userAgent: CHROME_ANDROID_UA, maxTouchPoints: 5 })],
      [
        'other-chromium-android',
        browserSignals({
          userAgent:
            'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0 Mobile Safari/537.36 EdgA/119.0',
          maxTouchPoints: 5,
        }),
      ],
      [
        'samsung-internet-android',
        browserSignals({
          userAgent:
            'Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/23.0 Chrome/115.0 Mobile Safari/537.36',
          maxTouchPoints: 5,
        }),
      ],
      ['firefox-desktop', browserSignals({ userAgent: FIREFOX_DESKTOP_UA })],
      ['firefox-android', browserSignals({ userAgent: FIREFOX_ANDROID_UA, maxTouchPoints: 5 })],
      [
        'safari-macos',
        browserSignals({ userAgent: SAFARI_IPAD_DESKTOP_UA, maxTouchPoints: 0 }),
      ],
      ['safari-ios', browserSignals({ userAgent: IPHONE_UA, maxTouchPoints: 5 })],
      ['ios-third-party', browserSignals({ userAgent: FIREFOX_IOS_UA, maxTouchPoints: 5 })],
      ['android-webview', browserSignals({ userAgent: ANDROID_WEBVIEW_UA, maxTouchPoints: 5 })],
      [
        'in-app-browser',
        browserSignals({
          userAgent:
            'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 320.0.0.0',
          maxTouchPoints: 5,
        }),
      ],
      [
        'android-apk',
        browserSignals({
          userAgent: 'Mozilla/5.0 (Linux; Android 13)',
          maxTouchPoints: 5,
          displayModeStandalone: true,
        }),
      ],
      [
        'native-shell',
        browserSignals({ nativeShell: true, userAgent: CHROME_ANDROID_UA, maxTouchPoints: 5 }),
      ],
      ['unknown-browser', browserSignals({ userAgent: 'SomethingElse/1.0' })],
    ];
    const statusFor = (support: string) =>
      support === 'best' || support === 'good'
        ? 'ready'
        : support === 'limited'
          ? 'workable'
          : 'act-now';
    for (const [expectedId, input] of cases) {
      const report = buildBrowserRuntimeReport(input);
      expect(report.surface.id).toBe(expectedId);
      expect(report.surface).toBe(BROWSER_RUNTIME_SURFACES[expectedId as keyof typeof BROWSER_RUNTIME_SURFACES]);
      expect(report.status).toBe(statusFor(report.surface.support));
      expect(report.statusLabel).toBe(report.surface.supportLabel);
      expect(report.headline).toContain(report.identity.brandLabel);
      expect(report.headline).toContain(report.identity.platformLabel);
      expect(report.alternatives).toEqual(getBrowserPlatformOptions(report.identity.platform));
      expect(report.platformNote).toBe(
        report.identity.platform === 'unknown' ? null : report.platformNote
      );
      if (report.surface.support === 'best') {
        expect(report.recommendedSurface).toBeNull();
        expect(report.recommendationNote).toBeNull();
      } else {
        expect(report.recommendedSurface?.support).toBe('best');
        expect(report.recommendationNote).toBe(report.recommendedSurface?.runsAppAs);
      }
      if (report.identity.isInstalled || report.surface.installSteps.length === 0) {
        expect(report.install).toBeNull();
      } else {
        expect(report.install?.title).toBe(report.surface.installTitle);
        expect(report.install?.steps).toBe(report.surface.installSteps);
      }
      if (report.identity.isInstalled) {
        expect(report.nextActions[0].label).toBe('Already installed');
      }
    }
  });

  it('omits the file-share limit when the browser supports file sharing', () => {
    const report = buildBrowserRuntimeReport(
      browserSignals({ webShareFilesSupported: true })
    );
    expect(report.limitsNow.join(' ')).not.toContain('No native file share sheet');
  });
});
