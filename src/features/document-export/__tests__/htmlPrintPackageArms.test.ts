/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Row M6 F5 of workorder-coverage-repo-sweep-3: branch arms of the printable HTML
 * document packager. The module under test is never mocked; stand-ins sit at the
 * IPlatformBridge edge only.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  buildPrintableHtmlDocument,
  createDocumentExportFeatureModule,
  dispatchHtmlDownloadPackage,
  dispatchPrintPackage,
  type PrintableHtmlPackage,
} from '../htmlPrintPackage';
import type {
  IPlatformBridge,
  PlatformCapabilities,
  PlatformExportOptions,
  PlatformPrintOptions,
} from '@engine/bridge';

function utf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function capabilities(): PlatformCapabilities {
  return {
    shell: 'web-browser',
    hasNativeBridge: false,
    hasPersistentStorage: false,
    requiresIosStorageBridge: false,
    supportsOpfs: false,
    supportsIndexedDb: true,
    supportsWebSqlite: true,
    supportsWebWorkers: true,
    canPrintDirect: false,
    canShareBinary: false,
    canAccessFileSystem: false,
    hasHardwareBackNavigation: false,
    hasNfc: false,
  };
}

function makeBridge(overrides: Partial<IPlatformBridge> = {}): IPlatformBridge {
  const caps = capabilities();
  return {
    shellType: 'web-browser',
    detectCapabilities: vi.fn(async () => caps),
    getCapabilities: vi.fn(() => caps),
    exportBinary: vi.fn(async () => ({ ok: true, handledBy: 'web-download' as const })),
    printDocument: vi.fn(async () => true),
    registerBackHandler: vi.fn(() => () => {}),
    logDiagnostic: vi.fn(),
    ...overrides,
  };
}

describe('buildPrintableHtmlDocument branch arms', () => {
  it('builds a minimal document when title is blank, subtitle and footer are absent and no custom CSS is given', () => {
    const pkg = buildPrintableHtmlDocument({ title: '', bodyHtml: '<p>Body</p>' });

    expect(pkg.title).toBe('Printable Document');
    expect(pkg.orientation).toBe('portrait');
    expect(pkg.htmlContent).toContain('<title>Printable Document</title>');
    expect(pkg.htmlContent).toContain('<h1 class="doc-title">Printable Document</h1>');
    expect(pkg.htmlContent).toContain('@page { size: letter portrait; margin: 0.45in; }');
    expect(pkg.htmlContent).not.toContain('<p class="doc-subtitle"');
    expect(pkg.htmlContent).not.toContain('<footer class="doc-footer"');
    expect(pkg.htmlContent).not.toContain('<link');
    expect(pkg.htmlContent).not.toContain('stylesheet');
    expect(pkg.htmlContent).toContain('<main class="doc-body"><p>Body</p></main>');
    expect(pkg.htmlContent.endsWith('</html>')).toBe(true);
    expect(pkg.byteLength).toBe(new TextEncoder().encode(pkg.htmlContent).byteLength);
  });

  it('keeps a whitespace-only title empty after single-line sanitising instead of falling back', () => {
    const pkg = buildPrintableHtmlDocument({ title: '   ', bodyHtml: '<p>x</p>' });

    expect(pkg.title).toBe('');
    expect(pkg.htmlContent).toContain('<title></title>');
    expect(pkg.htmlContent).toContain('<h1 class="doc-title"></h1>');
  });

  it('escapes a script tag in the title, subtitle and footer', () => {
    const pkg = buildPrintableHtmlDocument({
      title: 'Report <script>alert(1)</script>',
      subtitle: 'Sub <script>x</script>',
      footerText: 'Foot <script>y</script>',
      bodyHtml: '<p>ok</p>',
    });

    expect(pkg.htmlContent).not.toContain('<script>');
    expect(pkg.htmlContent).toContain('Report &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(pkg.htmlContent).toContain('Sub &lt;script&gt;x&lt;/script&gt;');
    expect(pkg.htmlContent).toContain('Foot &lt;script&gt;y&lt;/script&gt;');
  });

  it('sanitises bodyHtml and customCss instead of inserting them verbatim', () => {
    const pkg = buildPrintableHtmlDocument({
      title: 'Body',
      bodyHtml:
        '<p>keep</p><script>alert(1)</script><a href="&#106;avascript:alert(2)">x</a>' +
        '<link rel="stylesheet" href="https://evil.example/y.css">',
      customCss: '@import "https://evil.example/x.css"; .doc-body { color: #111; }',
    });

    expect(pkg.htmlContent).toContain('<main class="doc-body"><p>keep</p><a>x</a></main>');
    expect(pkg.htmlContent).not.toMatch(/<script|javascript:|<link|@import|evil\.example/i);
    expect(pkg.htmlContent).toContain('.doc-body { color: #111; }');
  });

  it('renders subtitle, footer, landscape orientation and custom CSS when all are supplied', () => {
    const pkg = buildPrintableHtmlDocument({
      title: 'Group Report',
      subtitle: 'Spring 2026',
      footerText: 'Page one',
      orientation: 'landscape',
      customCss: '.doc-body { color: #111; }',
      bodyHtml: '<section>All good</section>',
    });

    expect(pkg.title).toBe('Group Report');
    expect(pkg.orientation).toBe('landscape');
    expect(pkg.htmlContent).toContain('@page { size: letter landscape; margin: 0.45in; }');
    expect(pkg.htmlContent).toContain('<p class="doc-subtitle">Spring 2026</p>');
    expect(pkg.htmlContent).toContain('<footer class="doc-footer">Page one</footer>');
    expect(pkg.htmlContent).toContain('.doc-body { color: #111; }');
    expect(pkg.htmlContent).toContain('<main class="doc-body"><section>All good</section></main>');
  });

  it('drops a whitespace-only subtitle and footer while keeping the supplied values truthy', () => {
    const pkg = buildPrintableHtmlDocument({
      title: 'Blank chrome',
      subtitle: '   ',
      footerText: ' \t ',
      orientation: 'portrait',
      bodyHtml: '<p>only body</p>',
    });

    expect(pkg.htmlContent).not.toContain('<p class="doc-subtitle"');
    expect(pkg.htmlContent).not.toContain('<footer class="doc-footer"');
    expect(pkg.htmlContent).toContain('@page { size: letter portrait; margin: 0.45in; }');
  });
});

describe('dispatch functions and feature module', () => {
  it('forwards a package to printDocument and returns its answer', async () => {
    const printDocument = vi.fn(async (_options: PlatformPrintOptions) => true);
    const bridge = makeBridge({ printDocument });
    const pkg = buildPrintableHtmlDocument({
      title: 'Print me',
      orientation: 'landscape',
      bodyHtml: '<p>print body</p>',
    });

    const accepted = await dispatchPrintPackage(bridge, pkg);

    expect(accepted).toBe(true);
    expect(printDocument).toHaveBeenCalledTimes(1);
    expect(printDocument).toHaveBeenCalledWith({
      title: 'Print me',
      orientation: 'landscape',
      htmlContent: pkg.htmlContent,
    });
  });

  it('returns false when the bridge refuses the print request', async () => {
    const bridge = makeBridge({ printDocument: vi.fn(async () => false) });
    const pkg: PrintableHtmlPackage = buildPrintableHtmlDocument({
      title: 'Refused',
      bodyHtml: '<p>body</p>',
    });

    await expect(dispatchPrintPackage(bridge, pkg)).resolves.toBe(false);
  });

  it('exports with the default save mode and UTF-8 HTML bytes', async () => {
    const exportBinary = vi.fn(async (_options: PlatformExportOptions) => ({
      ok: true,
      handledBy: 'web-download' as const,
    }));
    const bridge = makeBridge({ exportBinary });
    const pkg = buildPrintableHtmlDocument({ title: 'Save me', bodyHtml: '<p>hé</p>' });

    const result = await dispatchHtmlDownloadPackage(bridge, pkg, 'save-me.html');

    expect(result).toEqual({ ok: true, handledBy: 'web-download' });
    expect(exportBinary).toHaveBeenCalledTimes(1);
    const sent = exportBinary.mock.calls[0][0];
    expect(sent.filename).toBe('save-me.html');
    expect(sent.mimeType).toBe('text/html;charset=utf-8');
    expect(sent.mode).toBe('save');
    expect(utf8(sent.bytes as Uint8Array)).toBe(pkg.htmlContent);
  });

  it('exports with share mode when asked', async () => {
    const exportBinary = vi.fn(async (_options: PlatformExportOptions) => ({
      ok: true,
      handledBy: 'web-share' as const,
    }));
    const bridge = makeBridge({ exportBinary });
    const pkg = buildPrintableHtmlDocument({ title: 'Share me', bodyHtml: '<p>x</p>' });

    const result = await dispatchHtmlDownloadPackage(bridge, pkg, 'share-me.html', 'share');

    expect(result).toEqual({ ok: true, handledBy: 'web-share' });
    expect(exportBinary).toHaveBeenCalledTimes(1);
    expect(exportBinary.mock.calls[0][0].mode).toBe('share');
  });

  it('initialises the feature module without config, with portrait config and with landscape config', async () => {
    const noConfig = createDocumentExportFeatureModule();
    expect(noConfig.getStateSnapshot?.()).toEqual({ ready: false, defaultOrientation: 'portrait' });
    await noConfig.initialize?.({});
    expect(noConfig.getStateSnapshot?.()).toEqual({ ready: true, defaultOrientation: 'portrait' });
    await noConfig.dispose?.();
    expect(noConfig.getStateSnapshot?.()).toEqual({ ready: false, defaultOrientation: 'portrait' });

    const portrait = createDocumentExportFeatureModule();
    await portrait.initialize?.({ config: { defaultOrientation: 'portrait' } });
    expect(portrait.getStateSnapshot?.()).toEqual({ ready: true, defaultOrientation: 'portrait' });

    const landscape = createDocumentExportFeatureModule();
    await landscape.initialize?.({ config: { defaultOrientation: 'landscape' } });
    expect(landscape.getStateSnapshot?.()).toEqual({ ready: true, defaultOrientation: 'landscape' });
    await landscape.dispose?.();
    expect(landscape.getStateSnapshot?.()).toEqual({ ready: false, defaultOrientation: 'landscape' });
  });
});
