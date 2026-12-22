/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Proves a hand-crafted backup file cannot exhaust the app's memory before
 * the vault is verified, and that an honest vault still restores.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * The archive path goes through `safeUnzipArchive` with a vault-sized entry budget, and the plain
 * JSON path is size-checked before `JSON.parse`. Each refusal below is asserted on the guard's own
 * message, so the test fails if the check is removed and the payload is inflated or parsed instead.
 */

import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { MAX_JSON_BACKUP_BYTES } from '@engine/primitives';
import { MemoryStorageAdapter } from '@engine/storage';
import {
  createBackupVaultFeatureModule,
  exportPortableVault,
  parseAndVerifyPortableVault,
  restorePortableVault,
} from '@features/backup-vault';

/** Offset of the 32-bit uncompressed-size field inside each ZIP record kind. */
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const LOCAL_HEADER_ORIGINAL_SIZE_OFFSET = 22;
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
const CENTRAL_HEADER_ORIGINAL_SIZE_OFFSET = 24;

async function buildVault() {
  const storage = new MemoryStorageAdapter();
  await storage.initialize();
  await storage.setItem('alpha:one', JSON.stringify({ name: 'Maple' }));
  return exportPortableVault(storage, { compressZip: true });
}

/** Rewrites every declared uncompressed size so the archive *claims* to expand past a cap. */
function declareUncompressedSize(zipBytes: Uint8Array, declaredSize: number): Uint8Array {
  const patched = new Uint8Array(zipBytes);
  const view = new DataView(patched.buffer, patched.byteOffset, patched.byteLength);
  for (let offset = 0; offset + 4 <= patched.byteLength; offset++) {
    const signature = view.getUint32(offset, true);
    if (signature === LOCAL_HEADER_SIGNATURE) {
      view.setUint32(offset + LOCAL_HEADER_ORIGINAL_SIZE_OFFSET, declaredSize, true);
    } else if (signature === CENTRAL_HEADER_SIGNATURE) {
      view.setUint32(offset + CENTRAL_HEADER_ORIGINAL_SIZE_OFFSET, declaredSize, true);
    }
  }
  return patched;
}

describe('portable vault archive bounds', () => {
  it('refuses an archive that declares more entries than the vault format allows', async () => {
    const vault = await buildVault();
    const entries: Record<string, Uint8Array> = {
      'vault-backup.json': strToU8(vault.jsonText),
    };
    for (let i = 0; i < 8; i += 1) {
      entries[`filler-${i}.bin`] = strToU8('x');
    }
    const archive = zipSync(entries);

    expect(() => parseAndVerifyPortableVault(archive)).toThrow(/more than 8 entries/i);
  });

  it('refuses an entry whose declared size is past the per-file limit before inflating it', async () => {
    // fflate rejects a declared size over 1032x the compressed data as corrupt before the filter
    // runs, so the hostile entry carries stored bytes large enough for the per-file check to fire.
    const storedFiller = new Uint8Array(2 * 1024 * 1024);
    const hostile = declareUncompressedSize(
      zipSync({ 'filler.bin': [storedFiller, { level: 0 }] }),
      2 * 1024 * 1024 * 1024
    );

    expect(() => parseAndVerifyPortableVault(hostile)).toThrow(/per-file limit/i);
  });

  it('refuses an oversized plain JSON payload before parsing it', () => {
    const oversized = new Uint8Array(MAX_JSON_BACKUP_BYTES + 1);

    expect(() => parseAndVerifyPortableVault(oversized)).toThrow(
      /is over the .* limit for a portable vault JSON payload/i
    );
  });

  it('still restores an honest compressed vault', async () => {
    const vault = await buildVault();
    const target = new MemoryStorageAdapter();
    await target.initialize();

    const restored = await restorePortableVault(target, vault.bytes);

    expect(restored.restoredCount).toBe(1);
    expect(await target.getItem('alpha:one')).toContain('Maple');
  });

  it('still accepts the same vault as plain JSON', async () => {
    const vault = await buildVault();

    const envelope = parseAndVerifyPortableVault(vault.jsonText);

    expect(envelope.checksumSha256).toBe(vault.envelope.checksumSha256);
  });

  it('still rejects a tampered checksum', async () => {
    const vault = await buildVault();
    const tampered = vault.jsonText.replace(vault.envelope.checksumSha256, 'f'.repeat(64));

    expect(() => parseAndVerifyPortableVault(tampered)).toThrow(/SHA-256 verification failed/i);
  });
});

describe('portable vault envelope checks', () => {
  it('exports a vault as plain JSON when ZIP compression is not asked for', async () => {
    const storage = new MemoryStorageAdapter();
    await storage.initialize();
    await storage.setItem('alpha:one', JSON.stringify({ name: 'Maple' }));

    const vault = await exportPortableVault(storage);

    expect(vault.compressed).toBe(false);
    expect(vault.envelope.appFormatTag).toBe('engine-app-vault');
    expect(vault.envelope.schemaVersion).toBe(1);
    expect(new TextDecoder().decode(vault.bytes)).toBe(vault.jsonText);
  });

  it('refuses a compressed archive that does not hold the vault entry', async () => {
    const archive = zipSync({ 'other.bin': strToU8('x') });

    expect(() => parseAndVerifyPortableVault(archive)).toThrow(
      /Missing vault-backup.json inside compressed vault archive/i
    );
  });

  it('accepts a pre-parsed envelope object and restores it', async () => {
    const vault = await buildVault();
    const target = new MemoryStorageAdapter();
    await target.initialize();

    const restored = await restorePortableVault(target, vault.envelope);

    expect(restored.restoredCount).toBe(1);
    expect(await target.getItem('alpha:one')).toContain('Maple');
  });

  it('refuses envelopes that are not an object', () => {
    expect(() => parseAndVerifyPortableVault('null')).toThrow(/Invalid portable vault envelope/i);
    expect(() => parseAndVerifyPortableVault('[]')).toThrow(/Invalid portable vault envelope/i);
    expect(() => parseAndVerifyPortableVault('"text"')).toThrow(/Invalid portable vault envelope/i);
  });

  it('refuses a newer vault format and an envelope with no bundle', async () => {
    const vault = await buildVault();
    const newer = JSON.stringify({ ...vault.envelope, format: 'engine-portable-vault-v2' });
    const noBundle = JSON.stringify({ format: vault.envelope.format });

    expect(() => parseAndVerifyPortableVault(newer)).toThrow(/Unsupported portable vault format/i);
    expect(() => parseAndVerifyPortableVault(noBundle)).toThrow(/Unsupported portable vault format/i);
  });

  it('matches the expected app format tag as a string or a list and refuses a mismatch', async () => {
    const vault = await buildVault();
    const { appFormatTag: _drop, ...withoutTag } = vault.envelope;

    expect(parseAndVerifyPortableVault(vault.jsonText, 'engine-app-vault').checksumSha256).toBe(
      vault.envelope.checksumSha256
    );
    expect(
      parseAndVerifyPortableVault(vault.jsonText, ['other-app', 'engine-app-vault']).checksumSha256
    ).toBe(vault.envelope.checksumSha256);
    expect(() => parseAndVerifyPortableVault(vault.jsonText, 'other-app')).toThrow(
      /expected other-app/i
    );
    expect(() =>
      parseAndVerifyPortableVault(JSON.stringify(withoutTag), 'engine-app-vault')
    ).toThrow(/expected engine-app-vault/i);
  });
});

describe('portable vault feature module', () => {
  it('starts not ready, records config on initialize, and resets on dispose', async () => {
    const module = createBackupVaultFeatureModule();

    expect(module.metadata.id).toBe('backup-vault');
    expect(module.getStateSnapshot?.()).toEqual({ ready: false, appFormatTag: undefined });

    await module.initialize({ config: { appFormatTag: 'keeper-app' } });
    expect(module.getStateSnapshot?.()).toEqual({ ready: true, appFormatTag: 'keeper-app' });

    await module.dispose?.();
    expect(module.getStateSnapshot?.()).toEqual({ ready: false, appFormatTag: 'keeper-app' });

    await module.initialize({});
    expect(module.getStateSnapshot?.()).toEqual({ ready: true, appFormatTag: undefined });
  });
});
