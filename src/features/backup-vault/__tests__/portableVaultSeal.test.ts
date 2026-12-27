/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The labels on a backup file (which app, which schema, when, how new)
 * are sealed with the records, an old backup cannot quietly replace newer records, and an
 * old-format backup is flagged instead of silently trusted.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Audit #4 finding 2 / audit #5 F-3: the vault checksum used to cover only the bundle, so
 * appFormatTag/schemaVersion/createdAtIso could be relabelled and restorePortableVault
 * dropped the epoch/format downgrade guards. New vaults carry checksumVersion 2 over the
 * whole envelope; pre-fix vaults verify under the legacy checksum only with an explicit
 * legacyChecksum flag, and restoring one needs an explicit opt-in.
 */

import { describe, expect, it } from 'vitest';
import { sha256HexPure } from '@engine/primitives';
import { MemoryStorageAdapter } from '@engine/storage';
import {
  exportPortableVault,
  parseAndVerifyPortableVault,
  restorePortableVault,
  type PortableVaultEnvelope,
} from '@features/backup-vault';

async function buildVault(options: Parameters<typeof exportPortableVault>[1] = {}) {
  const storage = new MemoryStorageAdapter();
  await storage.initialize();
  await storage.setItem('alpha:one', JSON.stringify({ name: 'Maple' }));
  return exportPortableVault(storage, {
    appFormatTag: 'app-A',
    schemaVersion: 1,
    epoch: 10,
    formatVersion: 2,
    ...options,
  });
}

function tamperedJson(envelope: PortableVaultEnvelope, mutate: (draft: any) => void): string {
  const draft = JSON.parse(JSON.stringify(envelope));
  mutate(draft);
  return JSON.stringify(draft);
}

/** A vault exactly as the pre-fix exporter wrote it: checksum over the bundle alone. */
function legacyVaultJson(envelope: PortableVaultEnvelope): string {
  const draft = JSON.parse(JSON.stringify(envelope));
  delete draft.checksumVersion;
  draft.checksumSha256 = sha256HexPure(JSON.stringify(draft.bundle));
  return JSON.stringify(draft);
}

describe('portable vault seal covers the header (audit #4 finding 2)', () => {
  it('writes a version-2 checksum and verifies an honest vault unflagged', async () => {
    const vault = await buildVault();
    expect(vault.envelope.checksumVersion).toBe(2);
    const parsed = parseAndVerifyPortableVault(vault.jsonText, 'app-A');
    expect(parsed.legacyChecksum).toBe(false);
    expect(parsed.appFormatTag).toBe('app-A');
    expect(parsed.schemaVersion).toBe(1);
  });

  it.each([
    ['appFormatTag', (d: any) => { d.appFormatTag = 'app-B'; }],
    ['schemaVersion', (d: any) => { d.schemaVersion = 999; }],
    ['createdAtIso', (d: any) => { d.createdAtIso = '2999-01-01T00:00:00.000Z'; }],
    ['format', (d: any) => { d.format = 'engine-portable-vault-v1 '; }],
    ['bundle.epoch', (d: any) => { d.bundle.epoch = 999; }],
    ['bundle.formatVersion', (d: any) => { d.bundle.formatVersion = 999; }],
    ['bundle.exportedAtIso', (d: any) => { d.bundle.exportedAtIso = '1999-01-01T00:00:00.000Z'; }],
    ['bundle.driver', (d: any) => { d.bundle.driver = 'forged-driver'; }],
    ['bundle.entryCount', (d: any) => { d.bundle.entryCount = 42; }],
    ['bundle.entries', (d: any) => { d.bundle.entries[0].value = '{"name":"Forged"}'; }],
    ['checksumVersion removal', (d: any) => { delete d.checksumVersion; }],
    ['added field', (d: any) => { d.note = 'trust me'; }],
  ])('refuses a vault with tampered %s', async (_field, mutate) => {
    const vault = await buildVault();
    expect(() => parseAndVerifyPortableVault(tamperedJson(vault.envelope, mutate))).toThrow(
      /verification failed|unsupported|invalid|does not match|newer version/i
    );
  });

  it('refuses relabelling even when the expected tag is the forged one', async () => {
    const vault = await buildVault();
    const relabelled = tamperedJson(vault.envelope, (d) => {
      d.appFormatTag = 'app-B';
      d.schemaVersion = 999;
      d.createdAtIso = '2999-01-01T00:00:00.000Z';
    });
    expect(() => parseAndVerifyPortableVault(relabelled, 'app-B')).toThrow(/verification failed|newer version/i);
  });

  it('checks schemaVersion against caller expectations', async () => {
    const vault = await buildVault();
    expect(parseAndVerifyPortableVault(vault.jsonText, 'app-A', { maxSchemaVersion: 1 }).schemaVersion).toBe(1);
    expect(() => parseAndVerifyPortableVault(vault.jsonText, 'app-A', { maxSchemaVersion: 0 })).toThrow(
      /schema/i
    );
    expect(() =>
      parseAndVerifyPortableVault(vault.jsonText, 'app-A', { expectedSchemaVersion: 4 })
    ).toThrow(/schema/i);
  });

  it('refuses structurally invalid headers and bundles before trusting labels', async () => {
    const vault = await buildVault();
    const cases: Array<[string, RegExp]> = [
      [tamperedJson(vault.envelope, (d) => { d.schemaVersion = '3'; }), /does not name a backup version/i],
      [tamperedJson(vault.envelope, (d) => { d.createdAtIso = 'not-a-date'; }), /creation date is not a valid date/i],
      [tamperedJson(vault.envelope, (d) => { d.appFormatTag = ''; }), /missing app format tag/i],
      [tamperedJson(vault.envelope, (d) => { d.bundle = 'hello'; }), /bundle is not an object/i],
      [tamperedJson(vault.envelope, (d) => { d.bundle.epoch = '999'; }), /bundle epoch is not a finite number/i],
      [tamperedJson(vault.envelope, (d) => { d.checksumVersion = 99; }), /Unsupported portable vault checksum version/i],
    ];
    for (const [bad, expectedError] of cases) {
      expect(() => parseAndVerifyPortableVault(bad)).toThrow(expectedError);
    }
  });
});

describe('legacy vault compatibility is explicit, never silent', () => {
  it('accepts a pre-fix vault for preview only with the legacy flag set', async () => {
    const vault = await buildVault();
    const parsed = parseAndVerifyPortableVault(legacyVaultJson(vault.envelope), 'app-A');
    expect(parsed.legacyChecksum).toBe(true);
  });

  it('refuses a legacy vault at parse when the caller disallows it', async () => {
    const vault = await buildVault();
    expect(() =>
      parseAndVerifyPortableVault(legacyVaultJson(vault.envelope), 'app-A', {
        allowLegacyChecksum: false,
      })
    ).toThrow(/legacy|older/i);
  });

  it('does not restore a legacy vault without explicit opt-in, and does with it', async () => {
    const vault = await buildVault();
    const legacy = legacyVaultJson(vault.envelope);
    const target = new MemoryStorageAdapter();
    await target.initialize();
    await expect(restorePortableVault(target, legacy)).rejects.toThrow(/legacy|older/i);
    expect(await target.getItem('alpha:one')).toBeNull();

    const restored = await restorePortableVault(target, legacy, { allowLegacyChecksum: true });
    expect(restored.restoredCount).toBe(1);
    expect(restored.envelope.legacyChecksum).toBe(true);
    expect(await target.getItem('alpha:one')).toContain('Maple');
  });
});

describe('restorePortableVault epoch/format guards', () => {
  it('refuses an older-epoch vault over newer data and leaves data untouched', async () => {
    const vault = await buildVault({ epoch: 1, formatVersion: 2 });
    const target = new MemoryStorageAdapter();
    await target.initialize();
    await target.setItem('alpha:one', JSON.stringify({ name: 'Current' }));
    await expect(
      restorePortableVault(target, vault.jsonText, {
        clearExisting: true,
        currentEpoch: 50,
        currentFormatVersion: 2,
      })
    ).rejects.toThrow(/older|downgrade/i);
    expect(await target.getItem('alpha:one')).toContain('Current');
  });

  it('refuses a vault from an older format version', async () => {
    const vault = await buildVault({ epoch: 99, formatVersion: 1 });
    const target = new MemoryStorageAdapter();
    await target.initialize();
    await expect(
      restorePortableVault(target, vault.jsonText, { currentEpoch: 1, currentFormatVersion: 2 })
    ).rejects.toThrow(/downward|format/i);
  });

  it('fails closed when the caller supplies an epoch the vault cannot prove', async () => {
    const vault = await buildVault({ epoch: undefined });
    const target = new MemoryStorageAdapter();
    await target.initialize();
    await expect(
      restorePortableVault(target, vault.jsonText, { currentEpoch: 5 })
    ).rejects.toThrow(/epoch/i);
    await expect(
      restorePortableVault(target, vault.jsonText, { currentEpoch: Number.NaN })
    ).rejects.toThrow(/epoch/i);
  });

  it('restores a newer vault with guards supplied, and an older one only on explicit downgrade', async () => {
    const newer = await buildVault({ epoch: 60, formatVersion: 2 });
    const target = new MemoryStorageAdapter();
    await target.initialize();
    const restored = await restorePortableVault(target, newer.jsonText, {
      clearExisting: true,
      currentEpoch: 50,
      currentFormatVersion: 2,
    });
    expect(restored.restoredCount).toBe(1);

    const older = await buildVault({ epoch: 1, formatVersion: 1 });
    const explicit = await restorePortableVault(target, older.jsonText, {
      clearExisting: true,
      currentEpoch: 50,
      currentFormatVersion: 2,
      allowDowngrade: true,
    });
    expect(explicit.restoredCount).toBe(1);
  });
});
