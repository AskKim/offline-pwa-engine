// @vitest-environment node
/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Reads back what another calendar wrote — folded lines, escaped commas, all-day
 * dates and date-times — and ignores everything that is not a titled event.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Guards for `parseIcsEvents`. Each case is a real calendar-export shape the importer meets.
 */
import { describe, expect, it } from 'vitest';
import { parseIcsEntries, parseIcsEvents } from '../icsReader';

const wrap = (body: string) =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//EN', body, 'END:VCALENDAR'].join('\r\n');

describe('parseIcsEvents', () => {
  it('reads a titled all-day event with its UID and date', () => {
    const events = parseIcsEvents(
      wrap(
        [
          'BEGIN:VEVENT',
          'UID:event-1',
          'SUMMARY:RAB - paired AB x CD',
          'DTSTART;VALUE=DATE:20261203',
          'END:VEVENT',
        ].join('\r\n')
      )
    );
    expect(events).toEqual([
      { uid: 'event-1', summary: 'RAB - paired AB x CD', startIso: '2026-12-03', allDay: true },
    ]);
  });

  it('joins a folded summary and unescapes its commas', () => {
    const events = parseIcsEvents(
      wrap(
        [
          'BEGIN:VEVENT',
          'SUMMARY:RAB - paired Daisy\\, the',
          '  mate x CD',
          'DTSTART:20261203T090000Z',
          'END:VEVENT',
        ].join('\n')
      )
    );
    expect(events).toHaveLength(1);
    expect(events[0].summary).toBe('RAB - paired Daisy, the mate x CD');
    expect(events[0].startIso).toBe('2026-12-03T09:00:00Z');
    expect(events[0].allDay).toBe(false);
  });

  it('keeps a local date-time as the wall clock it states', () => {
    const events = parseIcsEvents(
      wrap(['BEGIN:VEVENT', 'SUMMARY:Schedule check', 'DTSTART:20261203T090000', 'END:VEVENT'].join('\n'))
    );
    expect(events[0].startIso).toBe('2026-12-03T09:00:00');
  });

  it('skips untitled events and non-event components', () => {
    const events = parseIcsEvents(
      wrap(
        [
          'BEGIN:VTODO',
          'SUMMARY:Not an event',
          'END:VTODO',
          'BEGIN:VEVENT',
          'DTSTART;VALUE=DATE:20261204',
          'END:VEVENT',
          'BEGIN:VEVENT',
          'SUMMARY:RAB - bred A x B',
          'DTSTART;VALUE=DATE:20261205',
          'END:VEVENT',
        ].join('\n')
      )
    );
    expect(events.map((event) => event.summary)).toEqual(['RAB - bred A x B']);
  });

  it('reports no start rather than inventing one', () => {
    const events = parseIcsEvents(
      wrap(['BEGIN:VEVENT', 'SUMMARY:RAB - bred A x B', 'END:VEVENT'].join('\n'))
    );
    expect(events[0].startIso).toBe('');
    expect(events[0].allDay).toBe(false);
  });

  it('recovers an event with no END:VEVENT before the next event or the end of the file', () => {
    const events = parseIcsEvents(
      wrap(
        [
          'BEGIN:VEVENT',
          'UID:unclosed-then-next',
          'SUMMARY:Bred - Firestorm x Tansy',
          'DTSTART;VALUE=DATE:20261224',
          'BEGIN:VEVENT',
          'UID:next',
          'SUMMARY:Bred - Firestorm x Ember Cross',
          'DTSTART;VALUE=DATE:20261225',
          'END:VEVENT',
        ].join('\n')
      )
    );
    expect(events.map((event) => event.uid)).toEqual(['unclosed-then-next', 'next']);

    const atEof = parseIcsEvents(
      [
        'BEGIN:VCALENDAR',
        'BEGIN:VEVENT',
        'UID:unclosed-at-eof',
        'SUMMARY:Bred - Firestorm x Tansy',
        'DTSTART;VALUE=DATE:20261224',
        'END:VCALENDAR',
      ].join('\r\n')
    );
    expect(atEof).toEqual([
      {
        uid: 'unclosed-at-eof',
        summary: 'Bred - Firestorm x Tansy',
        startIso: '2026-12-24',
        allDay: true,
      },
    ]);
  });

  it('keeps an event with no summary as an untitled entry so the review can count it', () => {
    const entries = parseIcsEntries(
      wrap(
        ['BEGIN:VEVENT', 'UID:cal-no-summary', 'DTSTART;VALUE=DATE:20261223', 'END:VEVENT'].join('\n')
      )
    );
    expect(entries).toEqual([
      { kind: 'untitled', uid: 'cal-no-summary', startIso: '2026-12-23', allDay: true },
    ]);
  });

  it('returns nothing for empty or non-calendar text', () => {
    expect(parseIcsEvents('')).toEqual([]);
    expect(parseIcsEvents('just some notes')).toEqual([]);
  });
});
