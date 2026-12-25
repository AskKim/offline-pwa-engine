/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Packs the whole database into one checksummed file you can keep, move to
 * another device, or restore later. Checksummed is not encrypted: anyone who gets the file can
 * read it, the checksum only proves it was not changed. For a locked file, wrap it with the
 * passphrase envelope (`encryptBytesWithPassphraseGeneric`).
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Content-Agnostic Portable Backup Vault Feature (`@features/backup-vault/portableVault.ts`).
 *
 * Wraps `@engine/storage` portable bundles with SHA-256 checksum envelopes and optional
 * ZIP archive framing. Zero domain terms and zero cross-feature imports.
 *
 * Seal: new vaults carry `checksumVersion: 2`, a SHA-256 over the canonical form of the whole
 * envelope except the checksum itself — format, app tag, schema version, creation date, and the
 * bundle with its epoch/format version/driver/entry count/entries — so no label a keeper is
 * shown can be relabelled without breaking verification. Vaults written before the seal covered
 * the header verify under the legacy checksum (bundle alone) only as `legacyChecksum: true`:
 * parsing flags them for preview, and restoring one requires the explicit
 * `allowLegacyChecksum` opt-in. A relabelled legacy vault is therefore never silently accepted;
 * the caller must surface the flag and let the keeper decide.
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
  PORTABLE_STORAGE_BUNDLE_FORMAT,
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
/** Checksum scheme written by this version: the seal covers the header, not just the bundle. */
const PORTABLE_VAULT_CHECKSUM_VERSION = 2 as const;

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
  /**
   * 2 when `checksumSha256` seals the whole envelope header and bundle. Absent on vaults
   * written before the seal covered the header; those parse with `legacyChecksum: true`.
   */
  readonly checksumVersion?: typeof PORTABLE_VAULT_CHECKSUM_VERSION;
  readonly checksumSha256: string;
  readonly bundle: PortableStorageBundle;
  /**
   * Parse-result only (never written by export): true when the vault verified under the legacy
   * bundle-only checksum, so its tag/schema/date labels are unverified and must be shown to the
   * keeper as such before any restore.
   */
  readonly legacyChecksum?: boolean;
}

export interface VaultExportOptions {
  readonly appFormatTag?: string;
  readonly schemaVersion?: number;
  readonly keyPrefix?: string;
  readonly compressZip?: boolean;
  /** Write epoch of the source pool, sealed into the vault for the restore downgrade guard. */
  readonly epoch?: number;
  /** Format version of the source pool, sealed into the vault for the restore guard. */
  readonly formatVersion?: number;
  readonly createdAtIso?: string;
}

export interface VaultExportResult {
  readonly envelope: PortableVaultEnvelope;
  readonly jsonText: string;
  readonly bytes: Uint8Array;
  readonly compressed: boolean;
}

export interface PortableVaultParseOptions {
  /** Refuse a vault whose schemaVersion is newer than the caller understands. */
  readonly maxSchemaVersion?: number;
  /** Refuse a vault whose schemaVersion is not exactly this. */
  readonly expectedSchemaVersion?: number;
  /**
   * Set false to refuse pre-seal (legacy checksum) vaults at parse time. By default parsing
   * accepts them flagged `legacyChecksum: true` so the keeper can be shown what was found;
   * restoring always needs its own explicit opt-in.
   */
  readonly allowLegacyChecksum?: boolean;
}

export interface PortableVaultRestoreOptions extends PortableVaultParseOptions {
  readonly expectedAppFormatTag?: string | readonly string[];
  readonly clearExisting?: boolean;
  /**
   * Epoch of the pool being restored into. When supplied, a vault from an older epoch — or one
   * that cannot prove its epoch — is refused instead of silently overwriting newer records.
   */
  readonly currentEpoch?: number;
  /** Format version of the pool being restored into; an older-format vault is refused. */
  readonly currentFormatVersion?: number;
  /**
   * Restore a pre-seal vault whose header labels are unverified. Explicit opt-in only, after
   * the keeper has been told; the default refuses.
   */
  readonly allowLegacyChecksum?: boolean;
  /**
   * Keeper explicitly chose to roll back: bypass the epoch/format downgrade guards. Without
   * this, an old backup cannot silently replace newer records.
   */
  readonly allowDowngrade?: boolean;
}

/**
 * Canonical JSON for the seal: object keys sorted by code unit (locale-independent, so a vault
 * verifies the same everywhere), arrays in order, `undefined` object values dropped as JSON
 * would drop them. Key order in the file therefore cannot change what the checksum vouches for.
 */
function canonicalVaultJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalVaultJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalVaultJson(record[key])}`)
    .join(',')}}`;
}

/** SHA-256 over the whole envelope except the checksum field and the parse-only legacy flag. */
function computeVaultChecksum(envelope: Record<string, unknown>): string {
  const { checksumSha256: _checksum, legacyChecksum: _legacy, ...sealed } = envelope;
  return sha256HexPure(canonicalVaultJson(sealed));
}

function assertFiniteGuard(name: string, value: number | undefined): void {
  if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
    throw new Error(`Portable vault ${name} must be a finite number`);
  }
}

/**
 * Exports all key-value entries from an IStorageAdapter into a SHA-256 sealed vault envelope.
 * The seal covers the header labels and the bundle (including epoch/format version when
 * supplied), not just the entries. The result is checksummed, not encrypted.
 *
 * @param adapter The underlying storage adapter to dump
 * @param options Configuration options (prefix filter, format tag, epoch/format, optional ZIP)
 * @returns Serialized vault envelope, JSON string, and byte array
 */
export async function exportPortableVault(
  adapter: IStorageAdapter,
  options: VaultExportOptions = {}
): Promise<VaultExportResult> {
  assertFiniteGuard('epoch', options.epoch);
  assertFiniteGuard('formatVersion', options.formatVersion);
  if (options.schemaVersion !== undefined && !Number.isInteger(options.schemaVersion)) {
    throw new Error('Portable vault schemaVersion must be an integer');
  }
  if (options.createdAtIso !== undefined && Number.isNaN(Date.parse(options.createdAtIso))) {
    throw new Error('Portable vault createdAtIso is not a valid date');
  }
  const bundle = await exportPortableStorageBundle(adapter, options.keyPrefix, {
    epoch: options.epoch,
    formatVersion: options.formatVersion,
  });

  const unsealed = {
    format: PORTABLE_VAULT_FORMAT,
    appFormatTag: options.appFormatTag || 'engine-app-vault',
    schemaVersion: options.schemaVersion ?? 1,
    createdAtIso: options.createdAtIso || new Date().toISOString(),
    checksumVersion: PORTABLE_VAULT_CHECKSUM_VERSION,
    bundle,
  };
  const envelope: PortableVaultEnvelope = {
    ...unsealed,
    checksumSha256: computeVaultChecksum(unsealed),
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

function assertVaultHeaderShape(candidate: Partial<PortableVaultEnvelope>): void {
  if (typeof candidate.appFormatTag !== 'string' || candidate.appFormatTag.length === 0) {
    throw new Error('Invalid portable vault envelope: missing app format tag');
  }
  if (
    typeof candidate.schemaVersion !== 'number' ||
    !Number.isInteger(candidate.schemaVersion) ||
    candidate.schemaVersion < 1
  ) {
    throw new Error('Invalid portable vault envelope: schema version is not a positive integer');
  }
  if (
    typeof candidate.createdAtIso !== 'string' ||
    Number.isNaN(Date.parse(candidate.createdAtIso))
  ) {
    throw new Error('Invalid portable vault envelope: creation date is not a valid date');
  }
  if (
    typeof candidate.checksumSha256 !== 'string' ||
    !/^[0-9a-fA-F]{64}$/.test(candidate.checksumSha256)
  ) {
    throw new Error('Invalid portable vault envelope: checksum is missing or malformed');
  }
  if (
    candidate.checksumVersion !== undefined &&
    candidate.checksumVersion !== PORTABLE_VAULT_CHECKSUM_VERSION
  ) {
    throw new Error('Unsupported portable vault checksum version');
  }
  const bundle = candidate.bundle as Partial<PortableStorageBundle> | undefined;
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
    throw new Error('Invalid portable vault envelope: bundle is not an object');
  }
  if (bundle.format !== PORTABLE_STORAGE_BUNDLE_FORMAT || bundle.schemaVersion !== 1) {
    throw new Error('Invalid portable vault envelope: unsupported bundle format');
  }
  if (!Array.isArray(bundle.entries)) {
    throw new Error('Invalid portable vault envelope: bundle entries are missing');
  }
  if (typeof bundle.entryCount !== 'number' || bundle.entryCount !== bundle.entries.length) {
    throw new Error('Portable vault bundle entry count does not match its entries');
  }
  for (const field of ['epoch', 'formatVersion'] as const) {
    const value = bundle[field];
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
      throw new Error(`Invalid portable vault envelope: bundle ${field} is not a finite number`);
    }
  }
  for (const entry of bundle.entries) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      typeof entry.key !== 'string' ||
      typeof entry.value !== 'string' ||
      (entry.encoding !== 'utf8' && entry.encoding !== 'base64')
    ) {
      throw new Error('Invalid portable vault envelope: bundle holds an unreadable entry');
    }
  }
}

/**
 * Parses and verifies a portable vault envelope from bytes, JSON string, or object.
 *
 * A `checksumVersion: 2` vault verifies only if every header label and the whole bundle match
 * the seal. A pre-seal vault (no `checksumVersion`) verifies under the legacy bundle-only
 * checksum and is returned flagged `legacyChecksum: true` — its tag/schema/date are unverified
 * and must not be presented as vouched for; pass `allowLegacyChecksum: false` to refuse it here.
 *
 * @param input Raw bytes (JSON or ZIP), JSON string, or pre-parsed envelope
 * @param expectedAppFormatTag Optional application format tag to validate
 * @param options Schema expectations and legacy-checksum policy
 * @returns Verified PortableVaultEnvelope, with `legacyChecksum` always set
 * @throws Error if verification fails, the header is malformed, or the format is unsupported
 */
export function parseAndVerifyPortableVault(
  input: string | Uint8Array | PortableVaultEnvelope,
  expectedAppFormatTag?: string | readonly string[],
  options: PortableVaultParseOptions = {}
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
  assertVaultHeaderShape(candidate);
  if (
    options.expectedSchemaVersion !== undefined &&
    candidate.schemaVersion !== options.expectedSchemaVersion
  ) {
    throw new Error(
      `Vault schema version mismatch (expected ${options.expectedSchemaVersion}, found ${candidate.schemaVersion})`
    );
  }
  if (
    options.maxSchemaVersion !== undefined &&
    (candidate.schemaVersion as number) > options.maxSchemaVersion
  ) {
    throw new Error(
      `Vault schema version ${candidate.schemaVersion} is newer than this app understands (${options.maxSchemaVersion})`
    );
  }

  const legacyChecksum = candidate.checksumVersion === undefined;
  if (legacyChecksum) {
    if (options.allowLegacyChecksum === false) {
      throw new Error(
        'This vault was written by an older version whose checksum does not cover its labels ' +
          '(app, schema, date), so they cannot be trusted as shown. Refusing it.'
      );
    }
    const legacySha256 = sha256HexPure(JSON.stringify(candidate.bundle));
    if ((candidate.checksumSha256 as string).toLowerCase() !== legacySha256) {
      throw new Error('Portable vault SHA-256 verification failed');
    }
  } else {
    const computedSha256 = computeVaultChecksum(candidate as Record<string, unknown>);
    if ((candidate.checksumSha256 as string).toLowerCase() !== computedSha256) {
      throw new Error('Portable vault SHA-256 verification failed');
    }
  }

  return { ...(candidate as PortableVaultEnvelope), legacyChecksum };
}

/**
 * Verifies a portable vault envelope and restores its contained key-value bundle into the
 * storage adapter.
 *
 * Guards, all fail-closed: a legacy-checksum vault restores only with `allowLegacyChecksum`;
 * when `currentEpoch`/`currentFormatVersion` are supplied, an older (or epoch-unprovable)
 * vault is refused unless the keeper explicitly chose `allowDowngrade`. The guards are also
 * forwarded to the bundle restore as a second check.
 *
 * @param adapter Destination storage adapter to populate
 * @param input Raw vault bytes, JSON string, or pre-parsed envelope
 * @param options Format/schema expectations, clear behaviour, epoch/format guards, opt-ins
 * @returns Number of restored keys and verified envelope (with `legacyChecksum` set)
 */
export async function restorePortableVault(
  adapter: IStorageAdapter,
  input: string | Uint8Array | PortableVaultEnvelope,
  options: PortableVaultRestoreOptions = {}
): Promise<{ restoredCount: number; envelope: PortableVaultEnvelope }> {
  assertFiniteGuard('currentEpoch', options.currentEpoch);
  assertFiniteGuard('currentFormatVersion', options.currentFormatVersion);
  const envelope = parseAndVerifyPortableVault(input, options.expectedAppFormatTag, {
    maxSchemaVersion: options.maxSchemaVersion,
    expectedSchemaVersion: options.expectedSchemaVersion,
    // Parse always flags; the restore opt-in below is the gate, so its message can name it.
    allowLegacyChecksum: true,
  });
  if (envelope.legacyChecksum && !options.allowLegacyChecksum) {
    throw new Error(
      'This vault was written by an older version whose checksum does not cover its labels ' +
        '(app, schema, date), so they cannot be trusted as shown. Refusing to restore it ' +
        'without explicit confirmation.'
    );
  }

  if (!options.allowDowngrade) {
    if (options.currentEpoch !== undefined) {
      const vaultEpoch = envelope.bundle.epoch;
      if (typeof vaultEpoch !== 'number' || !Number.isFinite(vaultEpoch)) {
        throw new Error(
          'Portable vault does not record an epoch, so it cannot prove it is not older than ' +
            'the current records; refusing to overwrite them without explicit confirmation'
        );
      }
      if (vaultEpoch < options.currentEpoch) {
        throw new Error(
          'Portable vault epoch is older than the current records; refusing downgrade ' +
            'without explicit confirmation'
        );
      }
    }
    if (options.currentFormatVersion !== undefined) {
      const vaultFormatVersion = envelope.bundle.formatVersion ?? 1;
      if (vaultFormatVersion < options.currentFormatVersion) {
        throw new Error(
          'Portable vault format version is older than the current pool; refusing to migrate ' +
            'a newer pool downward without explicit confirmation'
        );
      }
    }
  }

  const res = await restorePortableStorageBundle(adapter, envelope.bundle, {
    clearExisting: options.clearExisting,
    currentEpoch: options.allowDowngrade ? undefined : options.currentEpoch,
    currentFormatVersion: options.allowDowngrade ? undefined : options.currentFormatVersion,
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
      description:
        'Content-agnostic SHA-256 sealed (checksummed, not encrypted) portable vault exporter and restorer.',
    },
    initialState: { appFormatTag: undefined },
    applyConfig: (state, config) => {
      state.appFormatTag = config?.appFormatTag;
    },
  });
}
