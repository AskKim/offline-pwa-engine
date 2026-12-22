import { describe, expect, it } from 'vitest';
import { renderHtmlDocument } from '../htmlDocument';

describe('renderHtmlDocument', () => {
  it('emits the default document byte for byte', () => {
    expect(
      renderHtmlDocument({
        title: 'Report — 2026',
        styles: '\n  body { color: #111111; }\n',
        body: '\n  <p>hi</p>\n',
      })
    ).toBe(
      '<!DOCTYPE html>\n' +
        '<html lang="en">\n' +
        '<head>\n' +
        '<meta charset="UTF-8" />\n' +
        '<title>Report — 2026</title>\n' +
        '<style>\n  body { color: #111111; }\n</style>\n' +
        '</head>\n' +
        '<body>\n  <p>hi</p>\n</body>\n' +
        '</html>'
    );
  });

  it('keeps meta order, charset spelling, language and a blank conditional meta line', () => {
    expect(
      renderHtmlDocument({
        title: 'T',
        styles: '',
        body: '',
        language: 'en-US',
        charset: 'utf-8',
        metaTags: ['<meta name="viewport" content="width=device-width, initial-scale=1.0" />', ''],
      })
    ).toBe(
      '<!DOCTYPE html>\n' +
        '<html lang="en-US">\n' +
        '<head>\n' +
        '<meta charset="utf-8" />\n' +
        '<meta name="viewport" content="width=device-width, initial-scale=1.0" />\n' +
        '\n' +
        '<title>T</title>\n' +
        '<style></style>\n' +
        '</head>\n' +
        '<body></body>\n' +
        '</html>'
    );
  });

  it('inserts caller markup and CSS verbatim, quoting included', () => {
    const styles = '\n  .x::after { content: "->"; }\n  @media print { body { margin: 0; } }\n';
    const body = '\n  <div class="a b">A &amp; B</div>\n';
    const html = renderHtmlDocument({ title: 'X &amp; Y', styles, body });
    expect(html).toContain(`<style>${styles}</style>`);
    expect(html).toContain(`<body>${body}</body>`);
    expect(html).toContain('<title>X &amp; Y</title>');
    expect(html.startsWith('<!DOCTYPE html>\n<html lang="en">\n<head>\n')).toBe(true);
    expect(html.endsWith('</body>\n</html>')).toBe(true);
  });
});
