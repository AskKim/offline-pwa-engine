/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Picks readable text and background colours automatically, and checks them against accessibility contrast rules.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Pure Content-Agnostic WCAG Theme Color Math & CSS Variable Resolver
 * (`@engine/primitives/themeColor.ts`).
 *
 * Zero DOM, zero Node built-ins, zero domain terminology.
 */

import { sanitizeCssHexColor } from './sanitization';

interface SemanticThemePalette {
  lightPrimary?: string;
  lightAccent?: string;
  lightSecondary?: string;
  lightCanvas?: string;
  lightSurface?: string;
  darkPrimary?: string;
  darkAccent?: string;
  darkSecondary?: string;
  darkCanvas?: string;
  darkSurface?: string;
}

interface SemanticThemeDefaults {
  lightPrimary: string;
  lightAccent: string;
  lightSecondary: string;
  lightCanvas: string;
  lightSurface: string;
  darkPrimary: string;
  darkAccent: string;
  darkSecondary: string;
  darkCanvas: string;
  darkSurface: string;
}

const DEFAULT_SEMANTIC_THEME_PALETTE: SemanticThemeDefaults = {
  lightPrimary: '#2D5E3F',
  lightAccent: '#8C3F20',
  lightSecondary: '#366685',
  lightCanvas: '#F2E9DA',
  lightSurface: '#FAF5EB',
  darkPrimary: '#8DD6A3',
  darkAccent: '#783519',
  darkSecondary: '#88C0E6',
  darkCanvas: '#0F1611',
  darkSurface: '#172219',
};

export interface SemanticCssVariableTokenNames {
  canvas: string;
  surface: string;
  subtle: string;
  border: string;
  /** WCAG 1.4.11 boundary token for interactive controls (>= 3:1); dividers keep `border`. */
  controlBorder: string;
  ink: string;
  muted: string;
  primary: string;
  onPrimary: string;
  primaryTint: string;
  accentFill: string;
  accentOnFill: string;
  accentButton: string;
  accentText: string;
  accentTint: string;
  placeholder: string;
  secondary: string;
  secondaryTint: string;
  danger: string;
  onDanger: string;
}

export function buildPrefixedTokenNames(prefix = '--app'): SemanticCssVariableTokenNames {
  const cleanPrefix = prefix.startsWith('--') ? prefix.replace(/-+$/, '') : `--${prefix.replace(/-+$/, '')}`;
  return {
    canvas: `${cleanPrefix}-canvas`,
    surface: `${cleanPrefix}-surface`,
    subtle: `${cleanPrefix}-subtle`,
    border: `${cleanPrefix}-border`,
    controlBorder: `${cleanPrefix}-control-border`,
    ink: `${cleanPrefix}-ink`,
    muted: `${cleanPrefix}-muted`,
    primary: `${cleanPrefix}-primary`,
    onPrimary: `${cleanPrefix}-on-primary`,
    primaryTint: `${cleanPrefix}-primary-tint`,
    accentFill: `${cleanPrefix}-accent-fill`,
    accentOnFill: `${cleanPrefix}-accent-on-fill`,
    accentButton: `${cleanPrefix}-accent-button`,
    accentText: `${cleanPrefix}-accent-text`,
    accentTint: `${cleanPrefix}-accent-tint`,
    placeholder: `${cleanPrefix}-placeholder`,
    secondary: `${cleanPrefix}-secondary`,
    secondaryTint: `${cleanPrefix}-secondary-tint`,
    danger: `${cleanPrefix}-danger`,
    onDanger: `${cleanPrefix}-on-danger`,
  };
}

function hexToRgbTuple(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const num = parseInt(clean, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function rgbTupleToHex(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return (
    '#' +
    [clamp(r), clamp(g), clamp(b)]
      .map((v) => v.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase()
  );
}

/**
 * Linearly mixes two `#RRGGBB` colors (`weight` 0 = `hexA`, 1 = `hexB`).
 */
export function mixHexColor(hexA: string, hexB: string, weight: number): string {
  const [r1, g1, b1] = hexToRgbTuple(hexA);
  const [r2, g2, b2] = hexToRgbTuple(hexB);
  const w = Math.max(0, Math.min(1, weight));
  return rgbTupleToHex(r1 + (r2 - r1) * w, g1 + (g2 - g1) * w, b1 + (b2 - b1) * w);
}

/**
 * Computes WCAG relative luminance (0 = black, 1 = white) to pick readable foreground ink.
 */
export function computeRelativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgbTuple(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const WHITE_INK = '#FFFFFF';
const READABLE_TEXT_MIN = 4.5;

/** WCAG contrast ratio between two opaque hex colours, lighter over darker. */
function contrastRatioBetween(a: string, b: string): number {
  const [lighter, darker] = [computeRelativeLuminance(a), computeRelativeLuminance(b)].sort(
    (x, y) => y - x
  );
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Smallest step from the accent text colour toward the darker accent fill that keeps white button
 * labels and icons at 4.5:1. When the accent text already carries white, the button keeps its hue.
 */
function readableAccentButton(accentText: string, accentFill: string): string {
  if (contrastRatioBetween(WHITE_INK, accentText) >= READABLE_TEXT_MIN) return accentText;
  let low = 0;
  let high = 1;
  for (let i = 0; i < 24; i += 1) {
    const mid = (low + high) / 2;
    if (contrastRatioBetween(WHITE_INK, mixHexColor(accentText, accentFill, mid)) >= READABLE_TEXT_MIN) {
      high = mid;
    } else {
      low = mid;
    }
  }
  return mixHexColor(accentText, accentFill, high);
}

/**
 * Smallest ink mix over the surface that keeps placeholder text readable on both the card and page
 * backgrounds, so the placeholder colour cannot fall below 4.5:1 on either field surface.
 */
function readablePlaceholder(surface: string, ink: string, canvas: string): string {
  const passes = (color: string): boolean =>
    contrastRatioBetween(color, surface) >= READABLE_TEXT_MIN &&
    contrastRatioBetween(color, canvas) >= READABLE_TEXT_MIN;
  let low = 0;
  let high = 1;
  for (let i = 0; i < 24; i += 1) {
    const mid = (low + high) / 2;
    if (passes(mixHexColor(surface, ink, mid))) {
      high = mid;
    } else {
      low = mid;
    }
  }
  return mixHexColor(surface, ink, high);
}

/**
 * Picks dark or light ink with crisp WCAG contrast over any background hex color.
 */
export function pickReadableContrastInk(
  bgHex: string,
  darkInk = '#0D2616',
  lightInk = '#FFF8F0'
): string {
  // Pick by measured contrast, not a luminance threshold: the old 0.34 cut
  // chose ~2.6:1 ink on mid-tone backgrounds. If neither offered ink reaches
  // 4.5:1, pure black/white always does (one of them is >= ~4.58:1 on any
  // background), so readable beats on-brand.
  const darkRatio = contrastRatioBetween(darkInk, bgHex);
  const lightRatio = contrastRatioBetween(lightInk, bgHex);
  const best = darkRatio >= lightRatio ? darkInk : lightInk;
  if (Math.max(darkRatio, lightRatio) >= READABLE_TEXT_MIN) return best;
  return contrastRatioBetween('#000000', bgHex) >= contrastRatioBetween('#FFFFFF', bgHex)
    ? '#000000'
    : '#FFFFFF';
}

/**
 * Sanitizes an unknown color object down to an allowlist of validated `#RRGGBB` hex entries.
 */
export function sanitizeHexColorRecord<TKey extends string>(
  raw: unknown,
  allowedKeys: readonly TKey[]
): Partial<Record<TKey, string>> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const clean: Partial<Record<TKey, string>> = {};
  let hasAny = false;
  for (const key of allowedKeys) {
    if (!Object.prototype.hasOwnProperty.call(src, key)) continue;
    const cleanHex = sanitizeCssHexColor(src[key]);
    if (cleanHex) {
      clean[key] = cleanHex;
      hasAny = true;
    }
  }
  return hasAny ? clean : undefined;
}

/**
 * Resolves a complete semantic CSS variable map for Light or Dark mode using any
 * caller-provided token names or prefix.
 */
export function resolveSemanticThemeCssVariables(
  themeMode: 'light' | 'dark',
  palette?: SemanticThemePalette,
  options?: {
    defaults?: SemanticThemeDefaults;
    cssVarPrefix?: string;
    tokenNames?: SemanticCssVariableTokenNames;
  }
): Record<string, string> {
  const defaults = options?.defaults ?? DEFAULT_SEMANTIC_THEME_PALETTE;
  const tokens = options?.tokenNames ?? buildPrefixedTokenNames(options?.cssVarPrefix ?? '--app');

  const merged: SemanticThemeDefaults = {
    lightPrimary: sanitizeCssHexColor(palette?.lightPrimary) ?? defaults.lightPrimary.toUpperCase(),
    lightAccent: sanitizeCssHexColor(palette?.lightAccent) ?? defaults.lightAccent.toUpperCase(),
    lightSecondary:
      sanitizeCssHexColor(palette?.lightSecondary) ?? defaults.lightSecondary.toUpperCase(),
    lightCanvas: sanitizeCssHexColor(palette?.lightCanvas) ?? defaults.lightCanvas.toUpperCase(),
    lightSurface: sanitizeCssHexColor(palette?.lightSurface) ?? defaults.lightSurface.toUpperCase(),
    darkPrimary: sanitizeCssHexColor(palette?.darkPrimary) ?? defaults.darkPrimary.toUpperCase(),
    darkAccent: sanitizeCssHexColor(palette?.darkAccent) ?? defaults.darkAccent.toUpperCase(),
    darkSecondary: sanitizeCssHexColor(palette?.darkSecondary) ?? defaults.darkSecondary.toUpperCase(),
    darkCanvas: sanitizeCssHexColor(palette?.darkCanvas) ?? defaults.darkCanvas.toUpperCase(),
    darkSurface: sanitizeCssHexColor(palette?.darkSurface) ?? defaults.darkSurface.toUpperCase(),
  };

  if (themeMode === 'dark') {
    const canvas = merged.darkCanvas;
    const surface = merged.darkSurface;
    const isLightCustomCanvas = computeRelativeLuminance(canvas) > 0.45;
    const ink = isLightCustomCanvas ? '#231E18' : '#EFECE4';
    // `weight` is the share of `surface`: 0.30 keeps muted text at >= 4.5:1 on every tinted panel
    // (canvas, surface, subtle, sage/terracotta/slate tints) instead of the 3.8:1 the old 0.38 gave.
    const muted = mixHexColor(ink, surface, 0.3);
    const subtle = mixHexColor(surface, ink, 0.08);
    const border = mixHexColor(surface, ink, 0.16);
    // 0.45 lands the control boundary at 3.16:1 on canvas and 3.90:1 on surface.
    const controlBorder = mixHexColor(surface, ink, 0.45);
    const primary = merged.darkPrimary;
    const accentFill = merged.darkAccent;
    const accentText =
      computeRelativeLuminance(accentFill) < 0.22
        ? mixHexColor(accentFill, '#FFB899', 0.59)
        : accentFill;
    const accentButton = readableAccentButton(accentText, accentFill);
    const placeholder = readablePlaceholder(surface, ink, canvas);

    return {
      [tokens.canvas]: canvas,
      [tokens.surface]: surface,
      [tokens.subtle]: subtle,
      [tokens.border]: border,
      [tokens.controlBorder]: controlBorder,
      [tokens.ink]: ink,
      [tokens.muted]: muted,
      [tokens.primary]: primary,
      [tokens.onPrimary]: pickReadableContrastInk(primary),
      [tokens.primaryTint]: mixHexColor(surface, primary, 0.2),
      [tokens.accentFill]: accentFill,
      [tokens.accentOnFill]: pickReadableContrastInk(accentFill),
      [tokens.accentButton]: accentButton,
      [tokens.accentText]: accentText,
      [tokens.accentTint]: mixHexColor(surface, accentFill, 0.35),
      [tokens.placeholder]: placeholder,
      [tokens.secondary]: merged.darkSecondary,
      [tokens.secondaryTint]: mixHexColor(surface, merged.darkSecondary, 0.22),
      [tokens.danger]: '#F28B82',
      [tokens.onDanger]: pickReadableContrastInk('#F28B82'),
    };
  }

  const canvas = merged.lightCanvas;
  const surface = merged.lightSurface;
  const isDarkCustomCanvas = computeRelativeLuminance(canvas) < 0.25;
  const ink = isDarkCustomCanvas ? '#EFECE4' : '#241E18';
  // Same rule as dark: 0.30 of the surface keeps muted text at >= 4.5:1 on canvas, surface, subtle
  // and every tinted panel, where the old 0.42 measured 3.14–4.02:1.
  const muted = mixHexColor(ink, surface, 0.3);
  const subtle = mixHexColor(canvas, ink, 0.07);
  const border = mixHexColor(canvas, ink, 0.18);
  // 0.55 lands the control boundary at 3.12:1 on canvas and 3.95:1 on surface.
  const controlBorder = mixHexColor(canvas, ink, 0.55);
  const primary = merged.lightPrimary;
  const accentFill = merged.lightAccent;
  const accentText =
    computeRelativeLuminance(accentFill) > 0.45
      ? mixHexColor(accentFill, '#5C220E', 0.45)
      : accentFill;
  const accentButton = readableAccentButton(accentText, accentFill);
  const placeholder = readablePlaceholder(surface, ink, canvas);

  return {
    [tokens.canvas]: canvas,
    [tokens.surface]: surface,
    [tokens.subtle]: subtle,
    [tokens.border]: border,
    [tokens.controlBorder]: controlBorder,
    [tokens.ink]: ink,
    [tokens.muted]: muted,
    [tokens.primary]: primary,
    [tokens.onPrimary]: pickReadableContrastInk(primary),
    [tokens.primaryTint]: mixHexColor(surface, primary, 0.16),
    [tokens.accentFill]: accentFill,
    [tokens.accentOnFill]: pickReadableContrastInk(accentFill),
    [tokens.accentButton]: accentButton,
    [tokens.accentText]: accentText,
    [tokens.accentTint]: mixHexColor(surface, accentFill, 0.16),
    [tokens.placeholder]: placeholder,
    [tokens.secondary]: merged.lightSecondary,
    [tokens.secondaryTint]: mixHexColor(surface, merged.lightSecondary, 0.15),
    [tokens.danger]: '#B5382B',
    [tokens.onDanger]: pickReadableContrastInk('#B5382B'),
  };
}
