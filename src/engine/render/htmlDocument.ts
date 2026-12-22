/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: One page wrapper for every printable or exported document, so the doctype, head and body tags are written once instead of twenty-one times.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Content-Agnostic HTML Document Shell (`@engine/render/htmlDocument.ts`).
 *
 * Emits the exact byte sequence the print/export builders used to inline themselves:
 * `<!DOCTYPE html>`, `<html lang>`, `<head>` with charset + optional meta lines + title + style,
 * then `<body>` and `</body></html>`. Styles and body are inserted verbatim, so a caller keeps its
 * bespoke CSS and markup and only stops re-typing the wrapper. Every newline is structural: the
 * output matches the pre-extraction builders byte for byte.
 */

interface HtmlDocumentOptions {
  /** Text between `<title>` and `</title>`; the caller is responsible for escaping it. */
  title: string;
  /** CSS inserted verbatim between `<style>` and `</style>`. */
  styles: string;
  /** Markup inserted verbatim between `<body>` and `</body>`. */
  body: string;
  /** `<html lang>` value. Defaults to `en`. */
  language?: string;
  /** Charset spelling in the meta tag. Defaults to `UTF-8`. */
  charset?: 'UTF-8' | 'utf-8';
  /** Extra `<meta … />` lines, emitted in order directly after the charset line. */
  metaTags?: readonly string[];
}

export function renderHtmlDocument(options: HtmlDocumentOptions): string {
  const { title, styles, body, language = 'en', charset = 'UTF-8', metaTags = [] } = options;
  const headLines = [`<meta charset="${charset}" />`, ...metaTags];
  return [
    '<!DOCTYPE html>',
    `<html lang="${language}">`,
    '<head>',
    ...headLines,
    `<title>${title}</title>`,
    `<style>${styles}</style>`,
    '</head>',
    `<body>${body}</body>`,
    '</html>',
  ].join('\n');
}

export interface DefaultHtmlMetaTagOptions {
  /** Viewport initial-scale, or omit the viewport tag. */
  viewport?: '1.0' | '1';
  /** Page orientation meta tag. */
  orientation?: 'portrait' | 'landscape';
  /** Emit the accent-ink preservation meta tag when true. */
  preserveAccentInk?: boolean;
  /** Emit the light-only color-scheme meta tag. Defaults to true. */
  colorScheme?: boolean;
  /** Extra meta lines appended in order; entries are kept verbatim, including empty strings. */
  extra?: readonly string[];
}

/** Builds the default printable-document meta tags in the shared head order. */
export function defaultHtmlMetaTags(options: DefaultHtmlMetaTagOptions = {}): string[] {
  const {
    viewport,
    orientation,
    preserveAccentInk = false,
    colorScheme = true,
    extra = [],
  } = options;
  const tags: string[] = [];
  if (viewport) {
    tags.push(`<meta name="viewport" content="width=device-width, initial-scale=${viewport}" />`);
  }
  if (colorScheme) {
    tags.push('<meta name="color-scheme" content="light only" />');
  }
  if (orientation) {
    tags.push(`<meta name="workspace-page-orientation" content="${orientation}" />`);
  }
  if (preserveAccentInk) {
    tags.push('<meta name="workspace-preserve-accent-ink" content="true" />');
  }
  tags.push(...extra);
  return tags;
}
