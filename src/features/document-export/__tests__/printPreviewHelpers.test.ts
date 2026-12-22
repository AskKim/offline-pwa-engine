import { describe, expect, it } from 'vitest';
import {
  detectDocumentPrintOrientation,
  extractScopedPrintCssFromRawCss,
  isUnsafePrintStageUrlAttribute,
  sanitizePrintStageHtml,
  scopePrintSelectorList,
} from '@features/document-export';

describe('PrintPreviewModal pure CSS scoping, orientation & native share helpers', () => {

  it('scopes html and body selectors cleanly to #print-stage', () => {
    expect(scopePrintSelectorList('html, body, .card, body .header', '#print-stage')).toBe(
      '#print-stage, #print-stage, #print-stage .card, #print-stage .header'
    );
  });

  it('extracts @page and @media print rules while dropping @media screen rules', () => {
    const css = `
      @page { size: letter landscape; margin: 0.35in; }
      body { font-family: Georgia, serif; }
      @media print {
        .page-break { break-after: page; page-break-after: always; }
        html { background: #fff; }
      }
      @media screen {
        .toolbar-only { display: block; }
      }
    `;
    const extracted = extractScopedPrintCssFromRawCss(css, '#print-stage');
    expect(extracted.pageRules).toEqual(['@page { size: letter landscape; margin: 0.35in; }']);
    const joined = extracted.scopedRules.join('\n');
    expect(joined).toContain('.page-break { break-after: page; page-break-after: always; }');
    expect(joined).toContain('#print-stage { font-family: Georgia, serif; }');
    expect(joined).not.toContain('.toolbar-only');
  });

  it('detects landscape vs portrait orientation from @page rules and document markup', () => {
    expect(
      detectDocumentPrintOrientation(
        ['@page { size: letter landscape; margin: 0.3in; }'],
        '<html><body></body></html>'
      )
    ).toBe('landscape');
    expect(
      detectDocumentPrintOrientation(
        ['@page { size: letter portrait; margin: 0.5in; }'],
        '<html><body></body></html>'
      )
    ).toBe('portrait');
  });

  it('sanitizes executable tags, inline event handlers, and dangerous URLs from #print-stage HTML while keeping raster photos', () => {
    const dirty = `
      <div class="print-card" onclick="alert(1)">
        <h1>Record #42</h1>
        <img src="data:image/png;base64,iVBORw0KGgo=" onerror="fetch('https://evil.example')" alt="Record" />
        <a href="javascript:alert(2)">Bad Link</a>
        <a href="data:text/html,<script>alert(3)</script>">Bad Data Link</a>
        <script>window.__xss = true;</script>
        <iframe src="https://evil.example"></iframe>
        <object data="x.swf"></object>
        <embed src="x.swf" />
      </div>
    `;
    const cleaned = sanitizePrintStageHtml(dirty);
    expect(cleaned).toContain('<h1>Record #42</h1>');
    expect(cleaned).toContain('data:image/png;base64,iVBORw0KGgo=');
    expect(cleaned).not.toMatch(/<script/i);
    expect(cleaned).not.toMatch(/<iframe/i);
    expect(cleaned).not.toMatch(/<object/i);
    expect(cleaned).not.toMatch(/<embed/i);
    expect(cleaned).not.toMatch(/\bonclick\s*=/i);
    expect(cleaned).not.toMatch(/\bonerror\s*=/i);
    expect(cleaned).not.toMatch(/javascript:/i);
    expect(cleaned).not.toMatch(/data:text\/html/i);
  });

  it('strips to a fixed point, so a tag spliced out of a nested block cannot survive', () => {
    const dismantled = sanitizePrintStageHtml('<div><scr<script>alert(1)</script>ipt>ok</div>');
    expect(dismantled).not.toMatch(/<script/i);
    expect(dismantled).toContain('<div>');

    // The inner tag has no pair, so only the per-pass tag strip can remove what is left of it.
    const halved = sanitizePrintStageHtml('<p><scr<script>ipt>caption</p>');
    expect(halved).not.toMatch(/<script/i);
    expect(halved).toContain('caption');
  });

  it('reads a whitespace end tag as the end tag the HTML parser sees', () => {
    const cleaned = sanitizePrintStageHtml(
      '<div><script>window.__xss = true;</script ><p>Keep this page</p></div>'
    );
    expect(cleaned).not.toMatch(/<script/i);
    expect(cleaned).not.toContain('__xss');
    expect(cleaned).toContain('<p>Keep this page</p>');
  });

  it('refuses a body built to outlast the strip instead of returning one still carrying markup', () => {
    // Every nested `<scr` layer costs one pass, so twelve layers cannot converge inside the
    // eight-pass cap. The old answer was "the last stripped value", which still carries markup when
    // the input is built that way; the new answer is an empty stage, which is never markup.
    const layered = `<div>${'<scr'.repeat(12)}<script>${'ipt>'.repeat(12)}</div>`;
    expect(sanitizePrintStageHtml(layered)).toBe('');

    // A body that converges well inside the cap still prints: the refusal is the cap, not nesting.
    const converges = sanitizePrintStageHtml(`<div>${'<scr'.repeat(3)}<script>${'ipt>'.repeat(3)}ok</div>`);
    expect(converges).toContain('ok');
    expect(converges).not.toMatch(/<script/i);
  });

  it('refuses data: wherever it navigates and keeps a raster data URL on src', () => {
    expect(isUnsafePrintStageUrlAttribute('href', 'data:text/html,<script>alert(1)</script>')).toBe(
      true
    );
    expect(isUnsafePrintStageUrlAttribute('xlink:href', 'DATA:image/svg+xml;base64,PHN2Zz4=')).toBe(
      true
    );
    expect(isUnsafePrintStageUrlAttribute('formaction', 'data:,go')).toBe(true);
    expect(isUnsafePrintStageUrlAttribute('src', 'data:text/html,<b>x</b>')).toBe(true);
    expect(isUnsafePrintStageUrlAttribute('src', 'data:image/png;base64,iVBORw0KGgo=')).toBe(false);
    expect(isUnsafePrintStageUrlAttribute('href', 'https://example.org/care')).toBe(false);
    // The HTML parser ignores the control characters inside a scheme, so this check must too.
    expect(isUnsafePrintStageUrlAttribute('href', ' java\tscript:alert(1)')).toBe(true);
    expect(isUnsafePrintStageUrlAttribute('href', 'java\nscript:alert(1)')).toBe(true);
  });

  it('drops a data: navigation in the string pass as well as the DOM pass', () => {
    const cleaned = sanitizePrintStageHtml('<a href="data:text/html,<b>go</b>">Open</a>');
    expect(cleaned).not.toMatch(/data:/i);
    expect(cleaned).toContain('Open');
  });
});
