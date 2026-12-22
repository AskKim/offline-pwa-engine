/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Locks RFC 5545 line folding so long event text is split at 75 octets without
 * cutting a UTF-8 sequence.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Guards the folded-line shape and UTF-8-safe splitting of `buildGenericIcsCalendar`.
 */
import { describe, expect, it } from 'vitest';
import { utf8StringToBytes } from '@engine/binaryEncoding';
import { buildGenericIcsCalendar } from '@features/ics-calendar';

const unfold = (icsText: string) => icsText.replace(/\r\n[ ]/g, '');

/**
 * RFC 5545 §3.1 caps a content line at 75 octets and continues it with CRLF plus one space. Without
 * folding, every event with a description longer than a short sentence was emitted as one oversized
 * line that strict importers truncate or drop; a naive byte split would also cut a UTF-8 sequence.
 */
describe('ics calendar output is RFC 5545 shaped', () => {
  const build = (description: string, options: { dtStampIso?: string } = {}) =>
    buildGenericIcsCalendar(
      [
        {
          id: 'evt-1',
          title: 'Vet visit',
          dateIso: '2026-12-05',
          description,
        },
      ],
      options
    );

  it('folds every content line to 75 octets and unfolds to the original text', () => {
    const description = 'x'.repeat(300);
    const { icsText } = build(description);
    const lines = icsText.split('\r\n').filter((line) => line.length > 0);
    for (const line of lines) {
      expect(utf8StringToBytes(line).length).toBeLessThanOrEqual(75);
    }
    expect(unfold(icsText)).toContain(`DESCRIPTION:${description}`);
  });

  it('folds multi-byte text without splitting a code point', () => {
    const description = 'Naïve ünïcode '.repeat(20) + '🏇🐇';
    const { icsText, bytes } = build(description);
    for (const line of icsText.split('\r\n')) {
      expect(utf8StringToBytes(line).length).toBeLessThanOrEqual(75);
      expect(line.includes('\uFFFD')).toBe(false);
    }
    // The bytes still decode cleanly as UTF-8 and carry the whole description back.
    expect(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).toContain(
      'Naïve ünïcode'
    );
    expect(unfold(icsText)).toContain('🏇🐇');
  });

  it('normalises an offset DTSTAMP to UTC instead of appending a second zone', () => {
    const { icsText } = build('short', { dtStampIso: '2026-12-01T10:00:00+02:00' });
    const stamp = icsText.split('\r\n').find((line) => line.startsWith('DTSTAMP:')) ?? '';
    expect(stamp).toBe('DTSTAMP:20261201T080000Z');
  });

  it('keeps a zone-less pass-through stamp free of offset characters', () => {
    const { icsText } = build('short', { dtStampIso: '2026-12-01T10:00:00' });
    const stamp = icsText.split('\r\n').find((line) => line.startsWith('DTSTAMP:')) ?? '';
    expect(stamp).toBe('DTSTAMP:20261201T100000Z');
  });
});
