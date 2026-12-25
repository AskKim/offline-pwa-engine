/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The pure document-composition rules behind the print preview.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Print-stage presenters shared by every printable surface: CSS scoping into the caller's print-stage selector,
 * `@page`/orientation detection, executable-markup stripping, and the abort check (`isPrintPreviewAbortError`)
 * for a cancelled download, share or PDF export. User-facing failure wording stays in the consuming
 * app's print preview modal (`formatPrintPreviewFileError`). None of this touches the DOM or the
 * domain model, so it lives with the document-export feature instead of inside that modal.
 */

const MIN_PREVIEW_ZOOM = 0.2;
const MAX_PREVIEW_ZOOM = 2.5;

export function clampPreviewZoom(value: number): number {
  return Math.min(MAX_PREVIEW_ZOOM, Math.max(MIN_PREVIEW_ZOOM, value));
}

export function scopePrintSelectorList(selectorText: string, stageSelector: string): string {
  return selectorText
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((sel) => {
      if (/^(html|body)$/i.test(sel)) return stageSelector;
      if (/^(html|body)\s+/i.test(sel)) {
        return `${stageSelector} ${sel.replace(/^(html|body)\s+/i, '')}`;
      }
      return `${stageSelector} ${sel}`;
    })
    .join(', ');
}

export function extractScopedPrintCssFromRules(
  rules: ArrayLike<CSSRule>,
  pageRules: string[],
  scopedRules: string[],
  stageSelector: string
): void {
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (!rule) continue;
    const trimmed =
      typeof rule.cssText === 'string' ? rule.cssText.replace(/^\s+/, '') : '';
    if (rule.type === 6 || trimmed.startsWith('@page')) {
      pageRules.push(rule.cssText);
    } else if (rule.type === 1) {
      const styleRule = rule as CSSStyleRule;
      const scoped = scopePrintSelectorList(styleRule.selectorText, stageSelector);
      if (scoped) {
        scopedRules.push(`${scoped} { ${styleRule.style.cssText} }`);
      }
    } else if (rule.type === 4) {
      const mediaRule = rule as CSSMediaRule;
      const mediaText = (mediaRule.media?.mediaText || '').trim().toLowerCase();
      if (mediaText === 'screen' || /\bonly\s+screen\b/.test(mediaText)) {
        continue;
      }
      const childScoped: string[] = [];
      if (mediaRule.cssRules) {
        extractScopedPrintCssFromRules(mediaRule.cssRules, pageRules, childScoped, stageSelector);
      }
      if (childScoped.length > 0) {
        if (!mediaText || mediaText === 'print' || mediaText === 'all') {
          scopedRules.push(...childScoped);
        } else {
          const cleanMedia = mediaRule.media.mediaText.replace(/\bscreen\b/gi, 'print');
          scopedRules.push(`@media ${cleanMedia} {\n${childScoped.join('\n')}\n}`);
        }
      }
    }
  }
}

function findMatchingBrace(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function extractScopedPrintCssFromRawCss(
  rawCss: string,
  stageSelector: string
): {
  pageRules: string[];
  scopedRules: string[];
} {
  const pageRules: string[] = [];
  const remainingParts: string[] = [];
  let cursor = 0;
  const atRuleRe = /@(page|media)\b([^\{]*)\{/gi;

  while (cursor < rawCss.length) {
    atRuleRe.lastIndex = cursor;
    const match = atRuleRe.exec(rawCss);
    if (!match) {
      remainingParts.push(rawCss.slice(cursor));
      break;
    }
    if (match.index > cursor) {
      remainingParts.push(rawCss.slice(cursor, match.index));
    }
    const openBrace = match.index + match[0].length - 1;
    const closeBrace = findMatchingBrace(rawCss, openBrace);
    if (closeBrace < 0) {
      remainingParts.push(rawCss.slice(match.index));
      break;
    }
    const kind = match[1].toLowerCase();
    const prelude = match[2].trim();
    const inner = rawCss.slice(openBrace + 1, closeBrace);
    if (kind === 'page') {
      pageRules.push(rawCss.slice(match.index, closeBrace + 1));
    } else if (kind === 'media') {
      const lowerPrelude = prelude.toLowerCase();
      if (lowerPrelude !== 'screen' && !/\bonly\s+screen\b/.test(lowerPrelude)) {
        const nested = extractScopedPrintCssFromRawCss(inner, stageSelector);
        pageRules.push(...nested.pageRules);
        remainingParts.push(nested.scopedRules.join('\n'));
      }
    }
    cursor = closeBrace + 1;
  }

  const rewritten = remainingParts
    .join('\n')
    .replace(/(^|[\s,}])(html|body)(?=[\s,{])/gi, `$1${stageSelector}`)
    .trim();

  return {
    pageRules,
    scopedRules: rewritten ? [rewritten] : [],
  };
}

export function detectDocumentPrintOrientation(
  pageRules: readonly string[],
  htmlContent: string
): 'landscape' | 'portrait' {
  const combined = `${pageRules.join('\n')}\n${htmlContent}`;
  return /@page[^}]*\blandscape\b/i.test(combined) ? 'landscape' : 'portrait';
}

const PRINT_STAGE_FORBIDDEN_PAIRED_TAGS_RE =
  /<\s*(script|iframe|object|applet|noscript|animate|set|annotation-xml)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi;
const PRINT_STAGE_FORBIDDEN_SINGLE_TAGS_RE =
  /<\s*\/?\s*(script|iframe|object|embed|applet|base|meta|link|animate|set|annotation-xml)\b[^>]*>/gi;

/** How many strip passes a body may take before the sanitiser stops looping. */
const PRINT_STAGE_MAX_SANITIZE_PASSES = 8;

/**
 * Named character references that can spell part of a URL scheme or its punctuation. The browser
 * decodes the full HTML entity table in attribute values before navigating, so the scheme check
 * must decode first too: `&#106;avascript:` and `javascript&colon;` are `javascript:` to the
 * parser. Only scheme-relevant names are needed — no named reference decodes to an ASCII letter,
 * so letters can only arrive numerically.
 */
const PRINT_STAGE_NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  Tab: '\t',
  NewLine: '\n',
  colon: ':',
  sol: '/',
  bsol: '\\',
  comma: ',',
  period: '.',
  semi: ';',
  lpar: '(',
  rpar: ')',
  equals: '=',
  quest: '?',
  commat: '@',
  grave: '`',
  vert: '|',
  excl: '!',
  num: '#',
  dollar: '$',
  percnt: '%',
  ast: '*',
  plus: '+',
  minus: '-',
  lowbar: '_',
  lcub: '{',
  rcub: '}',
  lsqb: '[',
  rsqb: ']',
  hat: '^',
  tilde: '~',
};

/**
 * Decodes HTML character references exactly once, the way the parser does in an attribute value.
 * Once is the point: `&amp;#106;avascript:` decodes to the harmless literal `&#106;avascript:`,
 * and decoding twice would invent a scheme the browser never sees.
 */
function decodePrintStageEntities(value: string): string {
  return value.replace(
    /&(#(?:[xX][0-9a-fA-F]+|[0-9]+)|[A-Za-z][A-Za-z0-9]+);?/g,
    (whole, body: string) => {
      if (body.charAt(0) === '#') {
        const isHex = body.charAt(1) === 'x' || body.charAt(1) === 'X';
        const codePoint = parseInt(body.slice(isHex ? 2 : 1), isHex ? 16 : 10);
        if (
          !Number.isFinite(codePoint) ||
          codePoint <= 0 ||
          codePoint > 0x10ffff ||
          (codePoint >= 0xd800 && codePoint <= 0xdfff)
        ) {
          return '\ufffd';
        }
        return String.fromCodePoint(codePoint);
      }
      // A named reference without its semicolon is only a reference for a handful of legacy
      // names, and only when what follows cannot extend the name; requiring the semicolon for
      // the rest matches the parser (`&colonfoo` is text, not a colon).
      if (!whole.endsWith(';') && !/^(amp|lt|gt|quot|nbsp)$/i.test(body)) return whole;
      const named =
        PRINT_STAGE_NAMED_ENTITIES[body] ?? PRINT_STAGE_NAMED_ENTITIES[body.toLowerCase()];
      return named ?? whole;
    }
  );
}

/**
 * True when a URL attribute value can run script or carry a document, whatever its spelling.
 *
 * The value is entity-decoded first (the parser decodes attribute values before navigating, so
 * `&#106;avascript:` must not walk past a check written for `javascript:`), then read after
 * removing the characters an HTML parser ignores inside a scheme (`\u0000`–`\u0020`), because
 * `jav&#x09;ascript:` and `java\nscript:` are the same URL to the parser and to this check.
 * A raster `data:` URL stays legal on `src`/`srcset`/`poster`/`background` — that is how a logo
 * or a photo renders — and is refused on every navigation attribute, where a `data:` payload
 * becomes a same-origin document.
 */
export function isUnsafePrintStageUrlAttribute(attributeName: string, rawValue: string): boolean {
  const name = attributeName.trim().toLowerCase();
  // eslint-disable-next-line no-control-regex -- the control range is the point: the parser drops it.
  const value = decodePrintStageEntities(rawValue)
    .replace(/[\u0000-\u0020\u00a0\ufeff]+/g, '')
    .toLowerCase();
  if (!value) return false;
  if (value.startsWith('javascript:') || value.startsWith('vbscript:')) return true;
  if (!value.startsWith('data:')) return false;
  if (name === 'src' || name === 'srcset' || name === 'poster' || name === 'background') {
    return !value.startsWith('data:image/');
  }
  return true;
}

/** Reads one CSS identifier at `start`, decoding escapes (`\69mport` is `import` to CSS). */
function readPrintCssIdent(
  css: string,
  start: number
): { value: string; end: number } | null {
  let i = start;
  let value = '';
  while (i < css.length) {
    const ch = css.charAt(i);
    if (ch === '\\') {
      const hex = /^[0-9a-fA-F]{1,6}/.exec(css.slice(i + 1, i + 8));
      if (hex) {
        const codePoint = parseInt(hex[0], 16);
        value +=
          codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : '\ufffd';
        i += 1 + hex[0].length;
        // One whitespace character after a hex escape belongs to the escape, not the identifier.
        if (i < css.length && /[ \t\n\r\f]/.test(css.charAt(i))) i += 1;
      } else if (i + 1 < css.length) {
        value += css.charAt(i + 1);
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (/[A-Za-z0-9_-]/.test(ch) || ch.charCodeAt(0) >= 0x80) {
      value += ch;
      i += 1;
      continue;
    }
    break;
  }
  return value ? { value: value.toLowerCase(), end: i } : null;
}

/** Index just past the CSS string or comment starting at `start`, or -1 when neither starts there. */
function skipPrintCssStringOrComment(css: string, start: number): number {
  const ch = css.charAt(start);
  if (ch === '"' || ch === "'") {
    let i = start + 1;
    while (i < css.length) {
      if (css.charAt(i) === '\\') i += 2;
      else if (css.charAt(i) === ch) return i + 1;
      else i += 1;
    }
    return css.length;
  }
  if (ch === '/' && css.charAt(start + 1) === '*') {
    const close = css.indexOf('*/', start + 2);
    return close < 0 ? css.length : close + 2;
  }
  return -1;
}

/** Index just past the parenthesised block whose `(` is at `openIdx`, respecting strings. */
function skipPrintCssParens(css: string, openIdx: number): number {
  let depth = 0;
  let i = openIdx;
  while (i < css.length) {
    const skipped = skipPrintCssStringOrComment(css, i);
    if (skipped > i) {
      i = skipped;
      continue;
    }
    const ch = css.charAt(i);
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return css.length;
}

function isUnsafePrintCssUrlTarget(rawTarget: string): boolean {
  const target = rawTarget
    .trim()
    .replace(/^['"]|['"]$/g, '')
    // eslint-disable-next-line no-control-regex -- controls are dropped by the URL parser.
    .replace(/[\u0000-\u0020]+/g, '')
    .toLowerCase();
  if (target.startsWith('javascript:') || target.startsWith('vbscript:')) return true;
  return target.startsWith('data:') && !target.startsWith('data:image/');
}

/**
 * Strips the parts of a stylesheet that reach outside the print stage or run script: `@import`
 * rules (an external stylesheet fetched and applied on the app origin, however the identifier is
 * escaped), `url(javascript:…)`/`url(data:text/html…)` targets, legacy `expression(…)`, and any
 * `</style>` breakout. Ordinary rules, `@page`, `@media print`, and `data:image/` or relative
 * `url(…)` references are kept.
 */
export function sanitizePrintStageCss(rawCss: string): string {
  if (!rawCss) return '';
  const css = rawCss.replace(/<\/\s*style\b[^>]*>?/gi, '');
  let out = '';
  let i = 0;
  while (i < css.length) {
    const skipped = skipPrintCssStringOrComment(css, i);
    if (skipped > i) {
      out += css.slice(i, skipped);
      i = skipped;
      continue;
    }
    const ch = css.charAt(i);
    if (ch === '@') {
      const ident = readPrintCssIdent(css, i + 1);
      if (ident && ident.value === 'import') {
        // Drop the whole rule: up to its terminating `;` (outside strings/parens), a block
        // opener, a block closer, or the end of the sheet.
        let j = ident.end;
        let depth = 0;
        while (j < css.length) {
          const innerSkipped = skipPrintCssStringOrComment(css, j);
          if (innerSkipped > j) {
            j = innerSkipped;
            continue;
          }
          const inner = css.charAt(j);
          if (inner === '(') depth += 1;
          else if (inner === ')') depth = Math.max(0, depth - 1);
          else if (depth === 0 && inner === ';') {
            j += 1;
            break;
          } else if (depth === 0 && (inner === '{' || inner === '}')) {
            break;
          }
          j += 1;
        }
        i = j;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (/[A-Za-z_\\-]/.test(ch)) {
      const ident = readPrintCssIdent(css, i);
      if (ident && (ident.value === 'url' || ident.value === 'expression')) {
        let j = ident.end;
        while (j < css.length && /[ \t\n\r\f]/.test(css.charAt(j))) j += 1;
        if (css.charAt(j) === '(') {
          const blockEnd = skipPrintCssParens(css, j);
          if (ident.value === 'expression') {
            out += 'none';
          } else if (isUnsafePrintCssUrlTarget(css.slice(j + 1, Math.max(j + 1, blockEnd - 1)))) {
            out += 'url("data:,")';
          } else {
            out += css.slice(i, blockEnd);
          }
          i = blockEnd;
          continue;
        }
      }
      if (ident) {
        out += css.slice(i, ident.end);
        i = ident.end;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** True when a `style="…"` attribute carries an import, a script URL, or a legacy script hook. */
function isUnsafePrintStageStyleAttribute(rawValue: string): boolean {
  const decoded = decodePrintStageEntities(rawValue);
  if (/(^|;)\s*(-moz-binding|behavior)\s*:/i.test(decoded)) return true;
  return sanitizePrintStageCss(decoded) !== decoded;
}

const PRINT_STAGE_URL_ATTRIBUTES = new Set([
  'href',
  'action',
  'formaction',
  'xlink:href',
  'src',
  'poster',
  'background',
  'cite',
  'data',
  'dynsrc',
  'lowsrc',
]);

/** Candidate URLs in a `srcset`, collected the way the parser collects them (data: URLs keep
 *  their commas; descriptors end at the next comma). */
function printStageSrcsetUrls(rawValue: string): string[] {
  const decoded = decodePrintStageEntities(rawValue);
  const urls: string[] = [];
  let i = 0;
  while (i < decoded.length) {
    while (i < decoded.length && /[\s,]/.test(decoded.charAt(i))) i += 1;
    if (i >= decoded.length) break;
    const start = i;
    while (i < decoded.length && !/\s/.test(decoded.charAt(i))) i += 1;
    let url = decoded.slice(start, i);
    // A trailing comma on the URL itself is the candidate separator, not part of the URL,
    // unless the URL is a data: URL whose payload may end in one.
    if (url.endsWith(',') && !/^data:/i.test(url)) url = url.slice(0, -1);
    if (url) urls.push(url);
    while (i < decoded.length && decoded.charAt(i) !== ',') i += 1;
  }
  return urls;
}

function isUnsafePrintStageAttribute(name: string, rawValue: string | null): boolean {
  const lower = name.toLowerCase();
  if (/^on[a-z0-9_-]+$/.test(lower)) return true;
  if (lower === 'ping') return true;
  if (rawValue === null) return false;
  if (lower === 'style') return isUnsafePrintStageStyleAttribute(rawValue);
  if (lower === 'srcset') {
    return printStageSrcsetUrls(rawValue).some((url) =>
      isUnsafePrintStageUrlAttribute('src', url)
    );
  }
  if (PRINT_STAGE_URL_ATTRIBUTES.has(lower)) {
    return isUnsafePrintStageUrlAttribute(lower, rawValue);
  }
  return false;
}

/**
 * Rebuilds one tag keeping only safe attributes. Attribute values are judged after entity
 * decoding (see `isUnsafePrintStageUrlAttribute`) but kept byte-for-byte when safe, so a
 * legitimate `href="?a=1&amp;b=2"` prints exactly as written. Text outside tags is never
 * touched, so prose mentioning `href="javascript:…"` survives.
 */
function sanitizePrintStageTag(tagText: string): string {
  const nameMatch = /^<\s*(\/?)\s*([A-Za-z][A-Za-z0-9:-]*)/.exec(tagText);
  if (!nameMatch) return tagText;
  const closing = nameMatch[1] === '/';
  const tagName = nameMatch[2];
  if (closing) return `</${tagName}>`;
  const rest = tagText.slice(nameMatch[0].length, -1);
  const selfClosing = /\/\s*$/.test(rest);
  let out = `<${tagName}`;
  const attrRe =
    /(\s+)([^\s"'`=<>\\/]+)(\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`<>]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(rest)) !== null) {
    const [, leading, attrName, assignment, doubleQuoted, singleQuoted, unquoted] = match;
    const rawValue =
      assignment === undefined ? null : (doubleQuoted ?? singleQuoted ?? unquoted ?? '');
    if (isUnsafePrintStageAttribute(attrName, rawValue)) continue;
    out += leading + attrName + (assignment ?? '');
  }
  out += selfClosing ? ' />' : '>';
  return out;
}

/**
 * One strip pass: forbidden elements first, then a quote-aware tag scan that drops unsafe
 * attributes and sanitises `<style>` contents. The scan knows a `<` in prose or inside a
 * quoted attribute value is not a tag, which the previous attribute regexes did not.
 */
function stripPrintStageMarkup(html: string): string {
  const withoutForbidden = html
    .replace(PRINT_STAGE_FORBIDDEN_PAIRED_TAGS_RE, '')
    .replace(PRINT_STAGE_FORBIDDEN_SINGLE_TAGS_RE, '');
  let out = '';
  let i = 0;
  while (i < withoutForbidden.length) {
    const lt = withoutForbidden.indexOf('<', i);
    if (lt < 0) {
      out += withoutForbidden.slice(i);
      break;
    }
    const after = withoutForbidden.charAt(lt + 1);
    const afterSlash = withoutForbidden.charAt(lt + 2);
    const looksLikeTag =
      /[A-Za-z]/.test(after) || (after === '/' && /[A-Za-z]/.test(afterSlash));
    if (!looksLikeTag) {
      out += withoutForbidden.slice(i, lt + 1);
      i = lt + 1;
      continue;
    }
    // Find the tag's closing `>` without being fooled by one inside a quoted value.
    let j = lt + 1;
    let quote = '';
    while (j < withoutForbidden.length) {
      const ch = withoutForbidden.charAt(j);
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      j += 1;
    }
    if (j >= withoutForbidden.length) {
      // An unterminated tag is text the parser would also swallow; keep it verbatim.
      out += withoutForbidden.slice(i);
      break;
    }
    out += withoutForbidden.slice(i, lt);
    const tagText = withoutForbidden.slice(lt, j + 1);
    out += sanitizePrintStageTag(tagText);
    i = j + 1;
    const styleOpen = /^<\s*(style)\b/i.exec(tagText);
    if (styleOpen && !/\/\s*>$/.test(tagText)) {
      const closeRe = /<\/\s*style\s*>/gi;
      closeRe.lastIndex = i;
      const close = closeRe.exec(withoutForbidden);
      const cssEnd = close ? close.index : withoutForbidden.length;
      out += sanitizePrintStageCss(withoutForbidden.slice(i, cssEnd));
      if (close) {
        out += '</style>';
        i = close.index + close[0].length;
      } else {
        i = withoutForbidden.length;
      }
    }
  }
  return out;
}

/**
 * Strips executable markup (`<script>`, `<iframe>`, `<object>`, `<embed>`, `<base>`, `<meta>`,
 * `<link>`, inline `on*` handlers, `javascript:`/`vbscript:`/`data:` URLs however they are
 * entity-encoded, and `@import`/script-URL CSS) before mounting printable document bodies into
 * the caller's print stage on the main app origin. Legitimate print markup — headings, tables,
 * https/relative/fragment links, raster `data:image/` photos, ordinary `<style>` rules — is kept.
 *
 * Stripping runs to a fixed point rather than once: removing a nested block can splice a new tag out
 * of its two halves (`<scr<script>alert(1)</script>ipt>` leaves `<script>` behind), so a single pass
 * is not a sanitiser. Each pass only removes text, so the loop terminates as soon as nothing matches.
 *
 * A body still changing when the cap is reached is refused (`''`) rather than returned: the last
 * stripped value of a body built to keep mutating can itself still carry a forbidden tag, and an
 * empty stage is a document that was not printed — the one answer that is never markup.
 */
export function sanitizePrintStageHtml(rawBodyHtml: string): string {
  if (!rawBodyHtml) return '';
  let cleaned = rawBodyHtml;
  for (let pass = 0; pass < PRINT_STAGE_MAX_SANITIZE_PASSES; pass += 1) {
    const next = stripPrintStageMarkup(cleaned);
    if (next === cleaned) return next;
    cleaned = next;
  }
  return '';
}

export function isPrintPreviewAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { name?: unknown }).name === 'AbortError';
}
