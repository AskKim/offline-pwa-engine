/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: One place that makes the short random-looking tokens this app puts on
 * sessions, tabs and queued sync operations. It asks the device's secure random generator first, so
 * two tabs, two devices or two reloads do not collide.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Random Token (`@engine/primitives/randomToken`).
 *
 * `randomHexToken` is the only token generator below the domain layer. It prefers
 * `crypto.getRandomValues`; where that API is absent it falls back to a random part plus the clock
 * and a per-process counter, so a token is never produced by a generator whose next value is
 * predictable from its previous one. These tokens are identifiers, not keys — nothing secret is
 * derived from them — and the fallback keeps the function total: it never throws, which matters
 * because one caller is the crash logger.
 */

let fallbackSequence = 0;

function fallbackRandomPart(): string {
  let part = '';
  for (let i = 0; i < 2; i += 1) {
    part += Math.floor(Math.random() * 0x100000000)
      .toString(36)
      .padStart(7, '0');
  }
  return part;
}

/**
 * A lowercase hex token of `byteLength` bytes (4–32, default 8) from the platform CSPRNG.
 *
 * With no CSPRNG available the token is `<base36 random><base36 clock><base36 sequence>`: the
 * random part separates tabs and page reloads that start in the same millisecond, and the clock
 * plus sequence keeps repeated calls inside one process distinct.
 */
export function randomHexToken(byteLength = 8): string {
  const size = Math.max(4, Math.min(32, Math.floor(byteLength)));
  const cryptoApi = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
    const bytes = new Uint8Array(size);
    cryptoApi.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  fallbackSequence += 1;
  return `${fallbackRandomPart()}${Date.now().toString(36)}${fallbackSequence.toString(36)}`;
}
