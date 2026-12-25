import { describe, expect, it } from 'vitest';
import {
  detectDocumentPrintOrientation,
  extractScopedPrintCssFromRawCss,
  isUnsafePrintStageUrlAttribute,
  sanitizePrintStageCss,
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
    // Twelve nested `<scr` layers around a script tag: the tag scanner dismantles them to an
    // unknown `<scr>` element and text, which is a converged, script-free fixed point. What must
    // never come back is a value still carrying a script tag; a body that cannot converge inside
    // the eight-pass cap is refused as an empty stage instead.
    const layered = `<div>${'<scr'.repeat(12)}<script>${'ipt>'.repeat(12)}</div>`;
    const dismantled = sanitizePrintStageHtml(layered);
    expect(dismantled).not.toMatch(/<script/i);
    expect(dismantled).not.toContain('alert');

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

describe('print-stage sanitiser entity and external-resource bypasses (audit #4 finding 1)', () => {
  it('strips entity-encoded javascript:/vbscript:/data: navigation URLs', () => {
    const attacks = [
      '<a href="&#106;avascript:alert(1)">x</a>',
      '<a href="jav&#x09;ascript:alert(1)">x</a>',
      '<a href="&#x6A;avascript&colon;alert(1)">x</a>',
      '<a href="java&NewLine;script:alert(1)">x</a>',
      '<a href=" &#14; javascript:alert(1)">x</a>',
      '<form><button formaction="&#106;avascript:alert(1)">go</button></form>',
      '<form action="vbscript:msgbox(1)"><input type="submit"></form>',
      '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">x</a>',
      '<svg><a xlink:href="&#106;avascript:alert(1)"><text>x</text></a></svg>',
      "<a href='&#106;avascript:alert(1)'>x</a>",
      '<a href=&#106;avascript:alert(1)>x</a>',
      '<img src="&#106;avascript:alert(1)" alt="x">',
      '<img src="data:text/html,<b>x</b>" alt="x">',
      '<video poster="javascript:alert(1)"></video>',
    ];
    for (const attack of attacks) {
      const cleaned = sanitizePrintStageHtml(attack);
      expect(cleaned, attack).not.toMatch(/javascript|vbscript|data:text\/html/i);
      expect(cleaned, attack).not.toMatch(/&#0*106;|&#x6a;/i);
    }
  });

  it('decodes entities in the URL helper itself, once', () => {
    expect(isUnsafePrintStageUrlAttribute('href', '&#106;avascript:alert(1)')).toBe(true);
    expect(isUnsafePrintStageUrlAttribute('href', 'jav&#x09;ascript:alert(1)')).toBe(true);
    expect(isUnsafePrintStageUrlAttribute('href', 'javascript&colon;alert(1)')).toBe(true);
    // Double-encoded text decodes once in the browser to a harmless relative URL.
    expect(isUnsafePrintStageUrlAttribute('href', '&amp;#106;avascript:alert(1)')).toBe(false);
    expect(isUnsafePrintStageUrlAttribute('href', 'https://example.org/?a=1&amp;b=2')).toBe(false);
  });

  it('strips @import and external stylesheet links, keeps legitimate print markup', () => {
    const dirty = [
      '<link rel="stylesheet" href="https://evil.example/y.css">',
      '<link rel="preload" as="style" href="//evil.example/z.css">',
      '<style>@import "https://evil.example/x.css"; .card { color: #111; }</style>',
      '<style>@import url(https://evil.example/x.css) print; .card { margin: 0; }</style>',
      '<style>@\\69mport "https://evil.example/escaped.css"; .card { padding: 0; }</style>',
      '<p style="color: red; background: url(javascript:alert(1))">Note</p>',
      '<h1>Record</h1>',
      '<a href="https://example.org/care?a=1&amp;b=2">Care notes</a>',
      '<a href="#details">Details</a>',
      '<img src="data:image/png;base64,iVBORw0KGgo=" alt="Photo">',
      '<img srcset="data:image/png;base64,iVBORw0KGgo= 1x, https://example.org/p@2x.png 2x" alt="Photo">',
      '<table><tr><td>9#5</td></tr></table>',
    ].join('\n');
    const cleaned = sanitizePrintStageHtml(dirty);
    expect(cleaned).not.toMatch(/<link/i);
    expect(cleaned).not.toMatch(/@import|evil\.example/i);
    expect(cleaned).not.toMatch(/javascript:/i);
    expect(cleaned).toContain('.card { color: #111; }');
    expect(cleaned).toContain('.card { margin: 0; }');
    expect(cleaned).toContain('<h1>Record</h1>');
    expect(cleaned).toContain('href="https://example.org/care?a=1&amp;b=2"');
    expect(cleaned).toContain('href="#details"');
    expect(cleaned).toContain('data:image/png;base64,iVBORw0KGgo=');
    expect(cleaned).toContain('<td>9#5</td>');
  });

  it('keeps attribute-like text in prose and drops ping trackers', () => {
    const cleaned = sanitizePrintStageHtml(
      '<p>Write href="javascript:example" in the notes.</p><a href="https://example.org" ping="https://tracker.example/p">x</a>'
    );
    expect(cleaned).toContain('href="javascript:example" in the notes');
    expect(cleaned).not.toContain('ping=');
    expect(cleaned).not.toContain('tracker.example');
  });
});

describe('print-stage sanitiser keeps legitimate unquoted attributes and seals CSS breakout', () => {
  it('keeps an unquoted href with a query string intact', () => {
    expect(sanitizePrintStageHtml('<a href=?page=2&sort=asc>next</a>')).toBe(
      '<a href=?page=2&sort=asc>next</a>'
    );
  });

  it('removes a style breakout from CSS even without a closing bracket', () => {
    expect(sanitizePrintStageCss('.a { color: red } </style')).not.toMatch(/<\/style/i);
    expect(sanitizePrintStageCss('.a { color: red } </style><p>x</p>')).toContain('.a { color: red }');
  });
});
