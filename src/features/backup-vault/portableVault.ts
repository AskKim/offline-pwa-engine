/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Packs the whole database into one encrypted file you can keep, move to another device, or restore later.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Content-Agnostic Portable Backup Vault Feature (`@features/backup-vault/portableVault.ts`).
 *
 * Wraps `@engine/storage` portable bundles with SHA-256 checksum envelopes and optional
 * ZIP archive framing. Zero domain terms and zero cross-feature imports.
 */

import { strFromU8, strToU8, zipSync } from 'fflate';
import { utf8StringToBytes } from '@engine/binaryEncoding';
import {
  MAX_JSON_BACKUP_BYTES,
  safeUnzipArchive,
  sha256HexPure,
  validateUploadFileSize,
} from '@engine/primitives';
import {
  exportPortableStorageBundle,
  type IStorageAdapter,
  type PortableStorageBundle,
  restorePortableStorageBundle,
} from '@engine/storage';
import { createFeatureModule } from '../featureModule.interface';
import type { IFeatureModule } from '../featureModule.interface';

const PORTABLE_VAULT_FORMAT = 'engine-portable-vault-v1' as const;

/**
 * The highest envelope `schemaVersion` this build can read. A file above this number was written by
 * a newer app, so restoring it would drop data this build does not understand. Bump this only when a
 * new version is read by this code, never when a write-side change lands.
 */
export const PORTABLE_VAULT_SUPPORTED_SCHEMA_VERSION = 1;

/** The only archive entry this vault format reads or writes. */
const PORTABLE_VAULT_ENTRY = 'vault-backup.json';
const PORTABLE_VAULT_ARCHIVE_NAME = 'vault-backup.zip';
/**
 * A well-formed archive holds exactly one entry; the slack exists so export framing can grow
 * without a code change, not so an archive of thousands of entries is inflated. The limit counts
 * every entry the archive declares, including ones the entry filter goes on to discard.
 */
const PORTABLE_VAULT_MAX_ENTRIES = 8;

function assertPortableVaultJsonWithinLimit(byteSize: number): void {
  const sizeCheck = validateUploadFileSize(
    PORTABLE_VAULT_ENTRY,
    byteSize,
    MAX_JSON_BACKUP_BYTES,
    'a portable vault JSON payload'
  );
  if (!sizeCheck.ok) throw new Error(sizeCheck.error);
}

export interface PortableVaultEnvelope {
  readonly format: typeof PORTABLE_VAULT_FORMAT;
  readonly appFormatTag: string;
  readonly schemaVersion: number;
  readonly createdAtIso: string;
  readonly checksumSha256: string;
  readonly bundle: PortableStorageBundle;
}

export interface VaultExportOptions {
  readonly appFormatTag?: string;
  readonly schemaVersion?: number;
  readonly keyPrefix?: string;
  readonly compressZip?: boolean;
}

export interface VaultExportResult {
  readonly envelope: PortableVaultEnvelope;
  readonly jsonText: string;
  readonly bytes: Uint8Array;
  readonly compressed: boolean;
}

/**
 * Exports all key-value entries from an IStorageAdapter into a SHA-256 verified vault envelope.
 *
 * @param adapter The underlying storage adapter to dump
 * @param options Configuration options (prefix filter, format tag, optional ZIP compression)
 * @returns Serialized vault envelope, JSON string, and byte array
 */
export async function exportPortableVault(
  adapter: IStorageAdapter,
  options: VaultExportOptions = {}
): Promise<VaultExportResult> {
  const bundle = await exportPortableStorageBundle(adapter, options.keyPrefix);
  const bundleCanonical = JSON.stringify(bundle);
  const checksumSha256 = sha256HexPure(bundleCanonical);

  const envelope: PortableVaultEnvelope = {
    format: PORTABLE_VAULT_FORMAT,
    appFormatTag: options.appFormatTag || 'engine-app-vault',
    schemaVersion: options.schemaVersion ?? 1,
    createdAtIso: new Date().toISOString(),
    checksumSha256,
    bundle,
  };

  const jsonText = JSON.stringify(envelope, null, 2);
  if (options.compressZip) {
    const bytes = zipSync({
      [PORTABLE_VAULT_ENTRY]: [strToU8(jsonText), { level: 6 }],
    });
    return { envelope, jsonText, bytes, compressed: true };
  }

  return {
    envelope,
    jsonText,
    bytes: utf8StringToBytes(jsonText),
    compressed: false,
  };
}

/**
 * Parses and cryptographically verifies a portable vault envelope from bytes, JSON string, or object.
 *
 * @param input Raw bytes (JSON or ZIP), JSON string, or pre-parsed envelope
 * @param expectedAppFormatTag Optional application format tag to validate
 * @returns Verified PortableVaultEnvelope
 * @throws Error if signature mismatch, missing file, or format invalid
 */
export function parseAndVerifyPortableVault(
  input: string | Uint8Array | PortableVaultEnvelope,
  expectedAppFormatTag?: string | readonly string[]
): PortableVaultEnvelope {
  let parsed: unknown;
  if (input instanceof Uint8Array) {
    const isZip = input.length >= 4 && input[0] === 0x50 && input[1] === 0x4b;
    if (isZip) {
      // Declared sizes and the entry count are checked by the filter before anything is inflated,
      // and only the vault entry is admitted, so a hostile archive cannot buy an allocation here.
      const files = safeUnzipArchive(input, {
        archiveName: PORTABLE_VAULT_ARCHIVE_NAME,
        maxEntries: PORTABLE_VAULT_MAX_ENTRIES,
        maxEntryBytes: MAX_JSON_BACKUP_BYTES,
        entryFilter: (entryPath) => entryPath === PORTABLE_VAULT_ENTRY,
      });
      const entry = files[PORTABLE_VAULT_ENTRY];
      if (!entry) {
        throw new Error('Missing vault-backup.json inside compressed vault archive');
      }
      parsed = JSON.parse(strFromU8(entry));
    } else {
      assertPortableVaultJsonWithinLimit(input.byteLength);
      parsed = JSON.parse(strFromU8(input));
    }
  } else if (typeof input === 'string') {
    // UTF-8 bytes are never fewer than UTF-16 code units, so the char count is a safe lower bound
    // that refuses an oversized payload without first allocating a copy of it.
    assertPortableVaultJsonWithinLimit(input.length);
    parsed = JSON.parse(input);
  } else {
    parsed = input;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid portable vault envelope');
  }
  const candidate = parsed as Partial<PortableVaultEnvelope>;
  if (candidate.format !== PORTABLE_VAULT_FORMAT || !candidate.bundle) {
    throw new Error('Unsupported portable vault format');
  }
  const vaultSchemaVersion = candidate.schemaVersion;
  if (typeof vaultSchemaVersion !== 'number' || !Number.isInteger(vaultSchemaVersion)) {
    throw new Error(
      'This backup file does not name a backup version, so this app cannot tell whether it can read it. Make a fresh Backup Copy in this app.'
    );
  }
  if (vaultSchemaVersion < 1) {
    throw new Error(
      `This backup names backup version ${vaultSchemaVersion}, which is not a version this app can read. Make a fresh Backup Copy in this app.`
    );
  }
  if (vaultSchemaVersion > PORTABLE_VAULT_SUPPORTED_SCHEMA_VERSION) {
    throw new Error(
      `This backup comes from a newer version of the app (backup version ${vaultSchemaVersion}; this app reads up to ${PORTABLE_VAULT_SUPPORTED_SCHEMA_VERSION}). Update the app, then restore this file. Nothing was changed in this app.`
    );
  }

  const expectedTags =
    typeof expectedAppFormatTag === 'string'
      ? [expectedAppFormatTag]
      : expectedAppFormatTag ?? [];
  if (expectedTags.length > 0 && !expectedTags.includes(candidate.appFormatTag ?? '')) {
    throw new Error(`Vault app format mismatch (expected ${expectedTags.join(' or ')})`);
  }

  const computedSha256 = sha256HexPure(JSON.stringify(candidate.bundle));
  if (candidate.checksumSha256 !== computedSha256) {
    throw new Error('Portable vault SHA-256 verification failed');
  }

  return candidate as PortableVaultEnvelope;
}

/**
 * Verifies a portable vault envelope and restores its contained key-value bundle into the storage adapter.
 *
 * @param adapter Destination storage adapter to populate
 * @param input Raw vault bytes, JSON string, or pre-parsed envelope
 * @param options Restoration options (format check, whether to clear existing storage before write)
 * @returns Number of restored keys and verified envelope
 */
export async function restorePortableVault(
  adapter: IStorageAdapter,
  input: string | Uint8Array | PortableVaultEnvelope,
  options: { expectedAppFormatTag?: string | readonly string[]; clearExisting?: boolean } = {}
): Promise<{ restoredCount: number; envelope: PortableVaultEnvelope }> {
  const envelope = parseAndVerifyPortableVault(input, options.expectedAppFormatTag);
  const res = await restorePortableStorageBundle(adapter, envelope.bundle, {
    clearExisting: options.clearExisting,
  });
  return {
    restoredCount: res.restoredCount,
    envelope,
  };
}

export function createBackupVaultFeatureModule(): IFeatureModule<
  { appFormatTag?: string },
  { ready: boolean; appFormatTag?: string }
> {
  return createFeatureModule<
    { appFormatTag?: string },
    { ready: boolean; appFormatTag?: string }
  >({
    metadata: {
      id: 'backup-vault',
      name: 'Portable Backup Vault',
      version: '1.0.0',
      description: 'Content-agnostic SHA-256 verified portable vault exporter and restorer.',
    },
    initialState: { appFormatTag: undefined },
    applyConfig: (state, config) => {
      state.appFormatTag = config?.appFormatTag;
    },
  });
}
