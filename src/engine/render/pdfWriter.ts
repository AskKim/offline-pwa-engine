/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The small PDF writer and its text and byte helpers: safe ASCII narrowing, width and wrapping, object/xref output, and the JPEG guard.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Content-Agnostic PDF 1.4 Writer (`@engine/render/pdfWriter.ts`).
 *
 * Holds the stateless protocol side of PDF output: the document object/xref writer, WinAnsi text
 * narrowing, literal escaping, width estimate and word wrap, ASCII and uint8 encoders, the
 * fixed-2-decimal point formatter, and the JPEG guard used before embedding an image. Zero domain
 * terms, zero DOM globals, zero React or app imports.
 *
 * The text helpers target WinAnsiEncoding: the base-14 Helvetica prints é, ñ, ü, the em dash, curly
 * quotes and · as themselves, so a registered name keeps its accents and the punctuation stays true.
 * Only what WinAnsi does not hold (Greek, Cyrillic, CJK) is dropped, and Latin Extended-A letters
 * WinAnsi lacks (Ł, Đ, Ā) fold to the letter they read as.
 */

export interface PdfObject {
  id: number;
  bytes: Uint8Array;
}

/** Writes the PDF 1.4 header, every object, the byte-offset xref table and the trailer. */
export function assemblePdfDocument(objects: PdfObject[]): Uint8Array {
  const pdfChunks: Uint8Array[] = [encodeAsciiBytes('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n')];
  let byteOffset = pdfChunks[0].byteLength;
  const xrefOffsets: number[] = [0];

  for (const obj of objects) {
    xrefOffsets.push(byteOffset);
    const objHead = encodeAsciiBytes(`${obj.id} 0 obj\n`);
    const objTail = encodeAsciiBytes('\nendobj\n');
    pdfChunks.push(objHead, obj.bytes, objTail);
    byteOffset += objHead.byteLength + obj.bytes.byteLength + objTail.byteLength;
  }

  const xrefStartOffset = byteOffset;
  const xrefLines: string[] = [
    `xref\n0 ${objects.length + 1}\n`,
    '0000000000 65535 f \n',
  ];
  for (let i = 1; i <= objects.length; i++) {
    xrefLines.push(`${String(xrefOffsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  xrefLines.push(
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStartOffset}\n%%EOF\n`
  );
  pdfChunks.push(encodeAsciiBytes(xrefLines.join('')));

  return concatUint8Arrays(pdfChunks);
}

export interface PdfRasterImage {
  /** Raw JPEG bytes (`FF D8 ... FF D9`) for native PDF `/DCTDecode` embedding. */
  bytes: Uint8Array;
  width: number;
  height: number;
}

export const PT_LETTER_SHORT = 612; // 8.5 in * 72 pt/in
export const PT_LETTER_LONG = 792; // 11.0 in * 72 pt/in

/**
 * WinAnsi code points for the characters Latin-1 (0xC0–0xFF) does not hold: the CP1252 punctuation
 * block 0x80–0x9F. These print as themselves; without them an em dash became a hyphen and a curly
 * apostrophe became a straight one on the printed page.
 */
const WIN_ANSI_SPECIALS: Record<string, number> = {
  '€': 0x80, '‚': 0x82, 'ƒ': 0x83, '„': 0x84, '…': 0x85, '†': 0x86, '‡': 0x87,
  'ˆ': 0x88, '‰': 0x89, 'Š': 0x8a, '‹': 0x8b, 'Œ': 0x8c, 'Ž': 0x8e,
  '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97,
  '˜': 0x98, '™': 0x99, 'š': 0x9a, '›': 0x9b, 'œ': 0x9c, 'ž': 0x9e, 'Ÿ': 0x9f,
};

/**
 * Latin letters WinAnsiEncoding cannot print, folded to the letter they read as. These are the
 * Latin Extended-A letters (Ł, Đ, Ā …) a name may carry.
 */
const PDF_ASCII_FOLDS: Record<string, string> = {
  'À': 'A', 'Á': 'A', 'Â': 'A', 'Ã': 'A', 'Ä': 'A', 'Å': 'A', 'Æ': 'AE', 'Ç': 'C',
  'È': 'E', 'É': 'E', 'Ê': 'E', 'Ë': 'E', 'Ì': 'I', 'Í': 'I', 'Î': 'I', 'Ï': 'I',
  'Ð': 'D', 'Ñ': 'N', 'Ò': 'O', 'Ó': 'O', 'Ô': 'O', 'Õ': 'O', 'Ö': 'O', 'Ø': 'O',
  'Œ': 'OE', 'Ù': 'U', 'Ú': 'U', 'Û': 'U', 'Ü': 'U', 'Ý': 'Y', 'Þ': 'Th', 'ß': 'ss',
  'à': 'a', 'á': 'a', 'â': 'a', 'ã': 'a', 'ä': 'a', 'å': 'a', 'æ': 'ae', 'ç': 'c',
  'è': 'e', 'é': 'e', 'ê': 'e', 'ë': 'e', 'ì': 'i', 'í': 'i', 'î': 'i', 'ï': 'i',
  'ð': 'd', 'ñ': 'n', 'ò': 'o', 'ó': 'o', 'ô': 'o', 'õ': 'o', 'ö': 'o', 'ø': 'o',
  'œ': 'oe', 'ù': 'u', 'ú': 'u', 'û': 'u', 'ü': 'u', 'ý': 'y', 'þ': 'th', 'ÿ': 'y',
  'Ā': 'A', 'ā': 'a', 'Ă': 'A', 'ă': 'a', 'Ą': 'A', 'ą': 'a', 'Ć': 'C', 'ć': 'c',
  'Č': 'C', 'č': 'c', 'Ď': 'D', 'ď': 'd', 'Đ': 'D', 'đ': 'd', 'Ē': 'E', 'ē': 'e',
  'Ė': 'E', 'ė': 'e', 'Ę': 'E', 'ę': 'e', 'Ě': 'E', 'ě': 'e', 'Ğ': 'G', 'ğ': 'g',
  'Ģ': 'G', 'ģ': 'g', 'Ī': 'I', 'ī': 'i', 'Į': 'I', 'į': 'i', 'İ': 'I', 'ı': 'i',
  'Ł': 'L', 'ł': 'l', 'Ń': 'N', 'ń': 'n', 'Ņ': 'N', 'ņ': 'n', 'Ň': 'N', 'ň': 'n',
  'Ō': 'O', 'ō': 'o', 'Ő': 'O', 'ő': 'o', 'Ŕ': 'R', 'ŕ': 'r', 'Ř': 'R', 'ř': 'r',
  'Ś': 'S', 'ś': 's', 'Ş': 'S', 'ş': 's', 'Š': 'S', 'š': 's', 'Ţ': 'T', 'ţ': 't',
  'Ť': 'T', 'ť': 't', 'Ū': 'U', 'ū': 'u', 'Ů': 'U', 'ů': 'u', 'Ű': 'U', 'ű': 'u',
  'Ų': 'U', 'ų': 'u', 'Ÿ': 'Y', 'Ź': 'Z', 'ź': 'z', 'Ż': 'Z', 'ż': 'z', 'Ž': 'Z', 'ž': 'z',
};

/**
 * How the base-14 font treats one character: printed as itself, printed with its mark lost (Latin
 * Extended-A folds to a plain letter), or not printable at all (Greek, Cyrillic, CJK, emoji).
 */
export type PdfCharClass = 'printable' | 'folded' | 'unsupported';

export function classifyPdfChar(ch: string): PdfCharClass {
  const code = ch.codePointAt(0) ?? 0x20;
  if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0xa0) return 'printable';
  // ASCII, Latin-1 letters (À–ÿ) and Latin-1 punctuation (¡–¿) print as they are.
  if (code >= 0x21 && code <= 0x7e) return 'printable';
  if (code >= 0xa1 && code <= 0xff) return 'printable';
  if (WIN_ANSI_SPECIALS[ch] !== undefined) return 'printable';
  if (PDF_ASCII_FOLDS[ch] !== undefined) return 'folded';
  return 'unsupported';
}

/** The characters in one string that the built-in font cannot print as written, in reading order. */
export interface PdfTextLimits {
  unsupported: string[];
  folded: string[];
}

export function scanPdfTextLimits(raw: string): PdfTextLimits {
  const unsupported = new Set<string>();
  const folded = new Set<string>();
  for (const ch of raw || '') {
    const kind = classifyPdfChar(ch);
    if (kind === 'unsupported') unsupported.add(ch);
    else if (kind === 'folded') folded.add(ch);
  }
  return { unsupported: [...unsupported], folded: [...folded] };
}

/**
 * Narrows text to what WinAnsiEncoding prints: ASCII, Latin-1 letters and punctuation, the CP1252
 * punctuation block, and the Latin Extended-A letters that fold to a plain letter. A character the
 * font cannot print becomes `?`; a folded letter prints as the plain letter (`Ł` prints `L`), because
 * a `?` inside a word reads as damage — the warning, not the page, reports the lost mark.
 */
export function toWinAnsi(raw: string): string {
  let out = '';
  for (const ch of raw || '') {
    const kind = classifyPdfChar(ch);
    if (kind === 'printable') {
      const code = ch.codePointAt(0) ?? 0x20;
      out += code === 0x09 || code === 0x0a || code === 0x0d || code === 0xa0 ? ' ' : ch;
    } else if (kind === 'folded') {
      // The letter reads whole and the mark is gone; the warning, not the page, says the mark was lost.
      out += PDF_ASCII_FOLDS[ch];
    } else {
      out += '?';
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

/** The WinAnsi byte for one narrowed character; `?` for anything the narrowing let through by mistake. */
export function winAnsiByte(ch: string): number {
  const code = ch.codePointAt(0) ?? 0x3f;
  const special = WIN_ANSI_SPECIALS[ch];
  if (special !== undefined) return special;
  return code >= 0x20 && code <= 0xff ? code : 0x3f;
}

export function escapePdfLiteral(raw: string): string {
  let out = '';
  for (const ch of toWinAnsi(raw)) {
    const code = ch.charCodeAt(0);
    if (ch === '\\') out += '\\\\';
    else if (ch === '(') out += '\\(';
    else if (ch === ')') out += '\\)';
    // Bytes past ASCII are written as octal escapes so the content stream stays plain ASCII.
    else if (code < 0x20 || code > 0x7e) out += `\\${winAnsiByte(ch).toString(8).padStart(3, '0')}`;
    else out += ch;
  }
  return out;
}

export function estimateTextWidthPt(text: string, fontSize: number, isBold = false): number {
  const avgFactor = isBold ? 0.56 : 0.52;
  return text.length * fontSize * avgFactor;
}

export function wrapPdfLines(
  rawText: string,
  maxWidthPt: number,
  fontSize: number,
  maxLines: number,
  isBold = false
): string[] {
  const clean = toWinAnsi(rawText);
  if (!clean || maxLines <= 0 || maxWidthPt <= 8) return [];
  const maxCharsPerLine = Math.max(4, Math.floor(maxWidthPt / (fontSize * (isBold ? 0.56 : 0.52))));
  const words = clean.split(' ');
  const lines: string[] = [];
  let current = '';

  const pushTruncated = (text: string) => {
    if (text.length <= maxCharsPerLine) {
      lines.push(text);
    } else {
      lines.push(`${text.slice(0, Math.max(1, maxCharsPerLine - 3))}...`);
    }
  };

  for (const word of words) {
    if (!current) {
      if (word.length <= maxCharsPerLine) {
        current = word;
      } else {
        current = word.slice(0, maxCharsPerLine);
      }
      continue;
    }
    const candidate = `${current} ${word}`;
    if (candidate.length <= maxCharsPerLine) {
      current = candidate;
    } else {
      lines.push(current);
      if (lines.length >= maxLines) {
        const last = lines[lines.length - 1];
        if (last.length > maxCharsPerLine - 3) {
          lines[lines.length - 1] = `${last.slice(0, Math.max(1, maxCharsPerLine - 3))}...`;
        } else {
          lines[lines.length - 1] = `${last}...`;
        }
        return lines;
      }
      current = word.length <= maxCharsPerLine ? word : word.slice(0, maxCharsPerLine);
    }
  }

  if (current && lines.length < maxLines) {
    pushTruncated(current);
  }
  return lines.slice(0, maxLines);
}

export function encodeAsciiBytes(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    out[i] = str.charCodeAt(i) & 0xff;
  }
  return out;
}

export function concatUint8Arrays(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const result = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    result.set(c, offset);
    offset += c.byteLength;
  }
  return result;
}

export function fmtPt(n: number): string {
  return Number.isFinite(n) ? n.toFixed(2) : '0.00';
}

export function isValidJpegImage(img?: PdfRasterImage): img is PdfRasterImage {
  return Boolean(
    img &&
      img.bytes &&
      img.bytes.byteLength >= 4 &&
      img.width > 0 &&
      img.height > 0 &&
      img.bytes[0] === 0xff &&
      img.bytes[1] === 0xd8
  );
}
