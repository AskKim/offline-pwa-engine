/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The front door for on-device reminders.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Reminders Feature Barrel (`@features/reminders`). Pure scheduling only: this feature decides what
 * is due and when. Delivery belongs to whatever channel consumes the schedule — `@app/ports/reminders`
 * with `@storage/reminderScheduler` on the web, the native reminder bridge on the phone, a test harness
 * in a suite — never to this barrel. That split is what IMP-170 records.
 */

export * from './reminderSchedule';
