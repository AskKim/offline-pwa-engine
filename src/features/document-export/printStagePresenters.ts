/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The pure document-composition rules behind the print preview.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Print-stage presenters shared by every printable surface: CSS scoping into the caller's print-stage selector,
 * `@page`/orientation detection, executable-markup stripping, and the abort check (`isPrintPreviewAbortError`)
 * for a cancelled download, share or PDF export. User-facing failure wording stays in
 * `src/components/PrintPreviewModal.tsx` (`formatPrintPreviewFileError`). None of this touches the DOM or the
 * domain model, so it lives with the document-export feature instead of inside `PrintPreviewModal`.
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
  /<\s*(script|iframe|object|applet|noscript)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi;
const PRINT_STAGE_FORBIDDEN_SINGLE_TAGS_RE =
  /<\s*\/?\s*(script|iframe|object|embed|applet|base|meta)\b[^>]*>/gi;
const PRINT_STAGE_INLINE_HANDLER_RE =
  /\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const PRINT_STAGE_DANGEROUS_NAVIGATION_ATTR_RE =
  /\s+(?:href|action|formaction|xlink:href)\s*=\s*(?:"\s*(?:javascript|vbscript|data)\s*:[^"]*"|'\s*(?:javascript|vbscript|data)\s*:[^']*'|(?:javascript|vbscript)\s*:[^\s>]+)/gi;
const PRINT_STAGE_DANGEROUS_SRC_ATTR_RE =
  /\s+(?:src|srcset)\s*=\s*(?:"\s*(?:javascript|vbscript)\s*:[^"]*"|'\s*(?:javascript|vbscript)\s*:[^']*'|(?:javascript|vbscript)\s*:[^\s>]+)/gi;

/** How many strip passes a body may take before the sanitiser stops looping. */
const PRINT_STAGE_MAX_SANITIZE_PASSES = 8;

/**
 * True when a URL attribute value can run script or carry a document, whatever its spelling.
 *
 * The scheme is read after removing the characters an HTML parser ignores inside it (`\u0000`–`\u0020`),
 * because `jav&#x09;ascript:` and `java\nscript:` are the same URL to the parser and to this check.
 * A raster `data:` URL stays legal on `src`/`srcset` — that is how a logo or a photo renders — and is
 * refused on every navigation attribute, where a `data:` payload becomes a same-origin document.
 */
export function isUnsafePrintStageUrlAttribute(attributeName: string, rawValue: string): boolean {
  const name = attributeName.trim().toLowerCase();
  // eslint-disable-next-line no-control-regex -- the control range is the point: the parser drops it.
  const value = rawValue.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
  if (!value) return false;
  if (value.startsWith('javascript:') || value.startsWith('vbscript:')) return true;
  if (!value.startsWith('data:')) return false;
  if (name === 'src' || name === 'srcset') return !value.startsWith('data:image/');
  return true;
}

function stripPrintStageMarkup(html: string): string {
  return html
    .replace(PRINT_STAGE_FORBIDDEN_PAIRED_TAGS_RE, '')
    .replace(PRINT_STAGE_FORBIDDEN_SINGLE_TAGS_RE, '')
    .replace(PRINT_STAGE_INLINE_HANDLER_RE, '')
    .replace(PRINT_STAGE_DANGEROUS_NAVIGATION_ATTR_RE, '')
    .replace(PRINT_STAGE_DANGEROUS_SRC_ATTR_RE, '');
}

/**
 * Strips executable markup (`<script>`, `<iframe>`, `<object>`, `<embed>`, `<base>`, `<meta>`,
 * inline `on*` handlers, and `javascript:`/`vbscript:`/`data:` URLs) before mounting printable
 * document bodies into the caller's print stage on the main app origin.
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
