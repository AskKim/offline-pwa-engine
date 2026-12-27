/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Audit #4 finding 2 / audit #5 F-6: the encrypted envelope's header (format, payload kind,
 * file name, date, cipher, kdf, iterations, salt, iv) was not authenticated, so a file
 * could be relabelled and its ciphertext transplanted. New envelopes bind the header as
 * AES-GCM additional data (aadVersion 1); pre-fix envelopes decrypt only on explicit
 * opt-in, never silently.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  decryptTextWithPassphraseGeneric,
  encryptTextWithPassphraseGeneric,
  hasAuthenticatedGenericEnvelopeHeader,
  isGenericEncryptedEnvelope,
  type GenericEncryptedEnvelope,
} from '../primitives/crypto';

const PASSPHRASE = 'correct horse battery';

async function buildEnvelope(): Promise<GenericEncryptedEnvelope> {
  return encryptTextWithPassphraseGeneric('records-payload', PASSPHRASE, {
    format: 'app-backup-v1',
    payloadKind: 'workspace-snapshot',
    originalFileName: 'backup.json',
    iterations: 10_000,
    createdAtIso: '2026-12-24T00:00:00.000Z',
  });
}

describe('encrypted envelope header authentication (AAD)', () => {
  it('writes aadVersion 1 and round-trips', async () => {
    const envelope = await buildEnvelope();
    expect(envelope.aadVersion).toBe(1);
    expect(hasAuthenticatedGenericEnvelopeHeader(envelope)).toBe(true);
    await expect(decryptTextWithPassphraseGeneric(envelope, PASSPHRASE)).resolves.toBe(
      'records-payload'
    );
  });

  it.each<[string, Partial<GenericEncryptedEnvelope>, RegExp]>([
    ['format', { format: 'other-app-v1' }, /incorrect passphrase or corrupted/i],
    ['payloadKind', { payloadKind: 'something-else' }, /incorrect passphrase or corrupted/i],
    ['originalFileName', { originalFileName: 'innocent.json' }, /incorrect passphrase or corrupted/i],
    ['originalFileName removed', { originalFileName: undefined }, /incorrect passphrase or corrupted/i],
    ['createdAtIso', { createdAtIso: '2999-01-01T00:00:00.000Z' }, /incorrect passphrase or corrupted/i],
    ['cipher', { cipher: 'AES-128-GCM' }, /header is damaged or incomplete/i],
    ['kdf', { kdf: 'PBKDF2-SHA1' }, /header is damaged or incomplete/i],
    ['iterations', { iterations: 10_001 }, /incorrect passphrase or corrupted/i],
    ['aadVersion changed', { aadVersion: 2 }, /header is damaged or incomplete/i],
  ])('refuses an envelope with tampered %s', async (_field, patch, expectedError) => {
    const envelope = await buildEnvelope();
    const tampered = { ...envelope, ...patch } as GenericEncryptedEnvelope;
    await expect(decryptTextWithPassphraseGeneric(tampered, PASSPHRASE)).rejects.toThrow(
      expectedError
    );
  });

  it('refuses ciphertext transplanted under another header sharing the passphrase', async () => {
    const first = await buildEnvelope();
    const second = await encryptTextWithPassphraseGeneric('other-payload', PASSPHRASE, {
      format: 'app-backup-v1',
      payloadKind: 'workspace-snapshot',
      originalFileName: 'backup.json',
      iterations: 10_000,
      createdAtIso: '2026-12-24T00:00:00.000Z',
    });
    const transplanted = { ...second, ciphertextBase64: first.ciphertextBase64 };
    await expect(decryptTextWithPassphraseGeneric(transplanted, PASSPHRASE)).rejects.toThrow(
      /incorrect passphrase or corrupted/i
    );
  });

  it('type-checks payloadKind and createdAtIso in the shape guard', async () => {
    const envelope = await buildEnvelope();
    expect(isGenericEncryptedEnvelope(envelope)).toBe(true);
    expect(isGenericEncryptedEnvelope({ ...envelope, payloadKind: 42 })).toBe(false);
    expect(isGenericEncryptedEnvelope({ ...envelope, payloadKind: '' })).toBe(false);
    expect(isGenericEncryptedEnvelope({ ...envelope, createdAtIso: 42 })).toBe(false);
    expect(isGenericEncryptedEnvelope({ ...envelope, createdAtIso: 'not-a-date' })).toBe(false);
    expect(isGenericEncryptedEnvelope({ ...envelope, originalFileName: 42 })).toBe(false);
  });

  it('rejects non-finite iteration counts at encrypt time with a readable message', async () => {
    await expect(
      encryptTextWithPassphraseGeneric('x', PASSPHRASE, {
        payloadKind: 'backup',
        iterations: Number.NaN,
      })
    ).rejects.toThrow(/iterations/i);
    await expect(
      encryptTextWithPassphraseGeneric('x', PASSPHRASE, {
        payloadKind: 'backup',
        iterations: Number.POSITIVE_INFINITY,
      })
    ).rejects.toThrow(/iterations/i);
  });
});

describe('legacy encrypted envelopes (no AAD) are explicit, never silent', () => {
  /** Re-encrypts the same payload the pre-fix way by stripping the marker is not possible:
   *  a legacy envelope is one whose ciphertext was produced without additional data.
   *  Build it with Web Crypto directly, mirroring the old code path. */
  async function buildLegacyEnvelope(): Promise<GenericEncryptedEnvelope> {
    const subtle = globalThis.crypto.subtle;
    const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const baseKey = await subtle.importKey(
      'raw',
      new TextEncoder().encode(PASSPHRASE),
      { name: 'PBKDF2' },
      false,
      ['deriveKey']
    );
    const key = await subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: 10_000, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt']
    );
    const ciphertext = await subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      new TextEncoder().encode('legacy-payload')
    );
    const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
    return {
      format: 'app-backup-v1',
      cipher: 'AES-256-GCM',
      kdf: 'PBKDF2-SHA256',
      iterations: 10_000,
      saltBase64: b64(salt),
      ivBase64: b64(iv),
      payloadKind: 'workspace-snapshot',
      originalFileName: 'backup.json',
      createdAtIso: '2026-01-01T00:00:00.000Z',
      ciphertextBase64: b64(new Uint8Array(ciphertext)),
    };
  }

  it('refuses a legacy envelope by default and flags it as unauthenticated-header', async () => {
    const legacy = await buildLegacyEnvelope();
    expect(hasAuthenticatedGenericEnvelopeHeader(legacy)).toBe(false);
    await expect(decryptTextWithPassphraseGeneric(legacy, PASSPHRASE)).rejects.toThrow(
      /older|unauthenticated|not authenticated/i
    );
  });

  it('decrypts a legacy envelope only on explicit opt-in, with a warning callback', async () => {
    const legacy = await buildLegacyEnvelope();
    const onUnauthenticatedHeader = vi.fn();
    await expect(
      decryptTextWithPassphraseGeneric(legacy, PASSPHRASE, {
        allowLegacyEnvelopeWithoutAad: true,
        onUnauthenticatedHeader,
      })
    ).resolves.toBe('legacy-payload');
    expect(onUnauthenticatedHeader).toHaveBeenCalledTimes(1);
  });

  it('stripping aadVersion from a new envelope does not silently downgrade it', async () => {
    const envelope = await buildEnvelope();
    const { aadVersion: _dropped, ...stripped } = envelope;
    await expect(
      decryptTextWithPassphraseGeneric(stripped as GenericEncryptedEnvelope, PASSPHRASE)
    ).rejects.toThrow(/older|unauthenticated|not authenticated/i);
    // Even with the legacy opt-in the ciphertext was bound to the header, so it still fails.
    await expect(
      decryptTextWithPassphraseGeneric(stripped as GenericEncryptedEnvelope, PASSPHRASE, {
        allowLegacyEnvelopeWithoutAad: true,
      })
    ).rejects.toThrow(/incorrect passphrase or corrupted/i);
  });
});
