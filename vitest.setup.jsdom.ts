// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * PART 1 — FOR HUMANS: This unmounts anything a jsdom test file rendered, so the next file in the
 * same shared worker starts from an empty page. Files are expected to call `cleanup()` themselves;
 * this catches the one that forgets, which is how the `ExportersSection` `<select>` used to end up
 * in front of `carrierTraitComboboxFlows.render.test.tsx`. It deliberately does NOT wipe
 * `document.body.innerHTML`: that would hide markup written outside React instead of reporting it.
 *
 * PART 2 — FOR AI / DEVELOPERS: Wired only into the jsdom projects in `vitest.config.ts`
 * (`setupFiles`), never into the `node` ones, which have no `document`. Vitest runs a file's own
 * `afterEach` hooks before this one (setup hooks are registered first), so a suite's cleanup is
 * never pre-empted. A leak probe over four full `verify:coverage` runs on 2026-12-08 (492 files)
 * found an empty `document.body` at every jsdom file start, so nothing is leaking today; this
 * stays as the guard that keeps that true.
 *
 * jsdom's `window.scrollTo` is a "not implemented" stub that allocates and prints a full error stack
 * on every call, so hundreds of them flood stderr across UI render suites. A no-op replacement keeps
 * the call site exercised without the noise; it changes no assertion and no other jsdom default.
 */
import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';

if (typeof window !== 'undefined') {
  window.scrollTo = () => {};
}

afterEach(() => {
  cleanup();
});
