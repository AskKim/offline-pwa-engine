/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Hashing and password-based encryption, so a backup file can be locked with a passphrase.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Pure Content-Agnostic Hashing & Encrypted Envelope Primitives
 * (`@engine/primitives/crypto.ts`).
 *
 * Zero DOM, zero Node built-ins, zero domain terminology.
 */

import { strFromU8, strToU8, zipSync } from 'fflate';
import {
  base64ToBytesPure,
  bytesToBase64Pure,
  bytesToUtf8String,
  utf8StringToBytes,
} from '../binaryEncoding';
import {
  MAX_JSON_BACKUP_BYTES,
  hasBinaryMagicHeader,
  safeUnzipArchive,
  sanitizeSingleLineText,
} from './sanitization';

/**
 * 64-bit-wide dual-32-bit checksum hex. Despite the historical name this is
 * NOT FNV-1a-64; stored checksums depend on this exact output, so renaming
 * or changing the algorithm is a versioned migration, not a silent fix.
 */
export function fnv1a64Hex(bytes: Uint8Array): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < bytes.length; i += 1) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= bytes[i] ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

export function fnv1a32Base36(input: string): string {
  let h1 = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h1 ^= input.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193);
  }
  return (h1 >>> 0).toString(36);
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

export interface Sha256Stream {
  update(chunk: Uint8Array): void;
  digestHex(): string;
}

const SHA256_INITIAL_STATE = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

/**
 * Incremental, dependency-free pure TypeScript SHA-256, so content that is too large to hold
 * in memory can be hashed chunk by chunk while it streams. `sha256HexPure` is this stream in
 * one call.
 */
export function createSha256Stream(): Sha256Stream {
  const state = new Uint32Array(SHA256_INITIAL_STATE);
  const block = new Uint8Array(64);
  const blockView = new DataView(block.buffer);
  const w = new Uint32Array(64);
  let blockLen = 0;
  let totalBytes = 0;
  let finalized = false;

  const compress = () => {
    for (let i = 0; i < 16; i += 1) {
      w[i] = blockView.getUint32(i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, hh] = state;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    state[0] = (state[0] + a) >>> 0;
    state[1] = (state[1] + b) >>> 0;
    state[2] = (state[2] + c) >>> 0;
    state[3] = (state[3] + d) >>> 0;
    state[4] = (state[4] + e) >>> 0;
    state[5] = (state[5] + f) >>> 0;
    state[6] = (state[6] + g) >>> 0;
    state[7] = (state[7] + hh) >>> 0;
  };

  return {
    update(chunk: Uint8Array): void {
      if (finalized) throw new Error('SHA-256 stream already finalized');
      if (!chunk || chunk.length === 0) return;
      totalBytes += chunk.length;
      let offset = 0;
      if (blockLen > 0) {
        const take = Math.min(64 - blockLen, chunk.length);
        block.set(chunk.subarray(0, take), blockLen);
        blockLen += take;
        offset = take;
        if (blockLen === 64) {
          compress();
          blockLen = 0;
        }
      }
      while (offset + 64 <= chunk.length) {
        block.set(chunk.subarray(offset, offset + 64));
        compress();
        offset += 64;
      }
      const remaining = chunk.length - offset;
      if (remaining > 0 && blockLen === 0) {
        block.set(chunk.subarray(offset));
        blockLen = remaining;
      }
    },
    digestHex(): string {
      finalized = true;
      const bitLenHi = Math.floor((totalBytes * 8) / 0x100000000);
      const bitLenLo = (totalBytes * 8) >>> 0;

      block[blockLen] = 0x80;
      blockLen += 1;
      if (blockLen > 56) {
        block.fill(0, blockLen);
        compress();
        blockLen = 0;
      }
      block.fill(0, blockLen, 56);
      blockView.setUint32(56, bitLenHi, false);
      blockView.setUint32(60, bitLenLo, false);
      compress();

      let hex = '';
      for (let i = 0; i < state.length; i += 1) {
        hex += state[i].toString(16).padStart(8, '0');
      }
      return hex;
    },
  };
}

/**
 * Synchronous, dependency-free pure TypeScript SHA-256 hex digest.
 */
export function sha256HexPure(input: Uint8Array | string): string {
  const stream = createSha256Stream();
  stream.update(typeof input === 'string' ? utf8StringToBytes(input) : input);
  return stream.digestHex();
}

/**
 * SHA-256 hex digest of UTF-8 text, encoded and folded into the digest one surrogate-safe
 * slice at a time. `sha256HexPure` would allocate a full byte copy of the text first; this
 * keeps the extra memory to one chunk when the text is already a large string.
 */
export function sha256HexTextStream(text: string, maxChunkChars = 64 * 1024): string {
  if (text.length === 0) return sha256HexPure('');
  const stream = createSha256Stream();
  const windowChars = Math.max(1024, Math.floor(maxChunkChars));
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(text.length, offset + windowChars);
    if (end < text.length) {
      const lastCode = text.charCodeAt(end - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) end += 1;
    }
    stream.update(utf8StringToBytes(text.slice(offset, end)));
    offset = end;
  }
  return stream.digestHex();
}


/** Upper bound on the iteration count a file may ask for: the count travels inside the envelope, so
 * an unclamped value is a denial-of-service switch (a crafted file pins the device for minutes
 * before the passphrase is judged wrong). Far above every count the app writes, so nothing real hits it. */
export const MAX_GENERIC_PBKDF2_ITERATIONS = 2_000_000;
/** Lower bound a real envelope carries; below it the header is damaged, not merely old. */
export const MIN_GENERIC_PBKDF2_ITERATIONS = 10_000;

export interface GenericEncryptedEnvelope {
  format: string;
  /**
   * 1 when the header fields below were bound into the AES-GCM tag as additional data, so
   * relabelling `format`/`payloadKind`/`originalFileName`/`createdAtIso` (or transplanting the
   * ciphertext under another header) fails decryption. Absent on envelopes written before the
   * header was authenticated; those decrypt only on explicit opt-in
   * (`allowLegacyEnvelopeWithoutAad`), never silently.
   */
  aadVersion?: 1;
  cipher: 'AES-256-GCM';
  kdf: 'PBKDF2-SHA256';
  iterations: number;
  saltBase64: string;
  ivBase64: string;
  payloadKind: string;
  originalFileName?: string;
  createdAtIso: string;
  ciphertextBase64: string;
}

export function isGenericEncryptedEnvelope(
  value: unknown,
  expectedFormat?: string
): value is GenericEncryptedEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (expectedFormat && obj.format !== expectedFormat) return false;
  return (
    typeof obj.format === 'string' &&
    obj.format.length > 0 &&
    obj.cipher === 'AES-256-GCM' &&
    obj.kdf === 'PBKDF2-SHA256' &&
    typeof obj.iterations === 'number' &&
    Number.isFinite(obj.iterations) &&
    Number.isInteger(obj.iterations) &&
    // Shape only: the bounds are judged while decrypting, so a file outside them gets the precise
    // message instead of being misread as "not a backup at all".
    obj.iterations > 0 &&
    typeof obj.saltBase64 === 'string' &&
    obj.saltBase64.length > 0 &&
    typeof obj.ivBase64 === 'string' &&
    obj.ivBase64.length > 0 &&
    typeof obj.ciphertextBase64 === 'string' &&
    obj.ciphertextBase64.length > 0 &&
    typeof obj.payloadKind === 'string' &&
    obj.payloadKind.length > 0 &&
    typeof obj.createdAtIso === 'string' &&
    !Number.isNaN(Date.parse(obj.createdAtIso)) &&
    (obj.originalFileName === undefined || typeof obj.originalFileName === 'string') &&
    (obj.aadVersion === undefined || obj.aadVersion === 1)
  );
}

/** True when the envelope header is authenticated by the AES-GCM tag (see `aadVersion`). */
export function hasAuthenticatedGenericEnvelopeHeader(
  envelope: GenericEncryptedEnvelope
): boolean {
  return envelope?.aadVersion === 1 && isGenericEncryptedEnvelope(envelope);
}

/**
 * The exact header bytes bound as AES-GCM additional data. A JSON tuple in a fixed order, so
 * key order in the file cannot change what was authenticated, and every label a keeper is
 * shown — format, payload kind, original file name, creation date — is inside the tag.
 */
function genericEnvelopeHeaderAad(header: {
  format: string;
  cipher: string;
  kdf: string;
  iterations: number;
  saltBase64: string;
  ivBase64: string;
  payloadKind: string;
  originalFileName?: string;
  createdAtIso: string;
}): Uint8Array {
  return utf8StringToBytes(
    JSON.stringify([
      'generic-encrypted-envelope-aad-v1',
      header.format,
      header.cipher,
      header.kdf,
      header.iterations,
      header.saltBase64,
      header.ivBase64,
      header.payloadKind,
      header.originalFileName ?? null,
      header.createdAtIso,
      1,
    ])
  );
}

export function wrapGenericEncryptedZip(options: {
  envelope: GenericEncryptedEnvelope;
  payloadEntryName?: string;
  readmeTitle?: string;
  restoreHint?: string;
  originalFileNameLabel?: string;
}): Uint8Array {
  const payloadEntry = options.payloadEntryName || 'ENCRYPTED-PAYLOAD.json';
  const title = options.readmeTitle || 'Passphrase-Encrypted Archive';
  const restoreHint =
    options.restoreHint || 'Restore via application backup import with your passphrase.';
  const fileNameLabel = options.originalFileNameLabel ?? options.envelope.originalFileName;

  const readme = [
    title,
    `Created: ${options.envelope.createdAtIso}`,
    `Cipher: ${options.envelope.cipher} (${options.envelope.kdf}, ${options.envelope.iterations.toLocaleString('en-US')} iterations)`,
    fileNameLabel ? `Original File: ${fileNameLabel}` : '',
    '',
    restoreHint,
  ]
    .filter(Boolean)
    .join('\n');

  return zipSync({
    [payloadEntry]: [strToU8(JSON.stringify(options.envelope, null, 2)), { level: 6 }],
    'README-ENCRYPTED.txt': [strToU8(readme), { level: 6 }],
  });
}

export function tryParseGenericEncryptedEnvelopeJson(
  text: string,
  expectedFormat?: string
): GenericEncryptedEnvelope | null {
  if (!text) return null;
  if (expectedFormat && !text.includes(expectedFormat)) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isGenericEncryptedEnvelope(parsed, expectedFormat) ? parsed : null;
  } catch {
    // Absence is the answer: invalid JSON is not an encrypted envelope.
    return null;
  }
}

export function tryExtractGenericEncryptedEnvelopeFromZip(
  bytes: Uint8Array,
  options?: {
    fileName?: string;
    expectedFormat?: string;
    payloadEntryName?: string;
    maxPayloadBytes?: number;
    /** Called with one keeper sentence each time a file cannot be read as a locked envelope. */
    onReject?: (sentence: string) => void;
  }
): GenericEncryptedEnvelope | null {
  const fileNameLabel =
    sanitizeSingleLineText(options?.fileName || 'selected file', 180) || 'selected file';
  const reject = (sentence: string): null => {
    options?.onReject?.(sentence);
    return null;
  };
  if (!bytes || bytes.byteLength === 0) {
    return reject(`File "${fileNameLabel}" is empty (0 bytes). Pick another file.`);
  }
  if (!hasBinaryMagicHeader(bytes)) {
    return reject(
      `File "${fileNameLabel}" is not a locked backup from this app. Pick the locked backup file you saved.`
    );
  }
  const payloadEntryName = options?.payloadEntryName || 'ENCRYPTED-PAYLOAD.json';
  const maxPayloadBytes = options?.maxPayloadBytes ?? MAX_JSON_BACKUP_BYTES;
  try {
    const unzipped = safeUnzipArchive(bytes, {
      archiveName: options?.fileName || 'encrypted.zip',
      maxEntries: 16,
      entryFilter: (p) => p.replace(/\\/g, '/').toLowerCase() === payloadEntryName.toLowerCase(),
    });
    const entryBytes = unzipped[payloadEntryName] || Object.values(unzipped)[0];
    if (!entryBytes) {
      return reject(
        `File "${fileNameLabel}" is locked but holds no backup data. Pick another file.`
      );
    }
    if (entryBytes.byteLength > maxPayloadBytes) {
      return reject(
        `File "${fileNameLabel}" holds more data than this app can open in one go. Pick another file.`
      );
    }
    const parsed = tryParseGenericEncryptedEnvelopeJson(
      strFromU8(entryBytes),
      options?.expectedFormat
    );
    if (!parsed) {
      return reject(
        `File "${fileNameLabel}" is locked but its backup header could not be read. Pick another file.`
      );
    }
    return parsed;
  } catch (err) {
    // The detailed ZIP message is the useful one, so pass it on before returning null.
    const detail = err instanceof Error ? sanitizeSingleLineText(err.message, 300) : '';
    return reject(
      detail || `File "${fileNameLabel}" could not be opened. Pick another file.`
    );
  }
}

const DEFAULT_GENERIC_PBKDF2_ITERATIONS = 100_000;

export function supportsPassphraseCryptoGeneric(): boolean {
  return (
    typeof globalThis !== 'undefined' &&
    Boolean(globalThis.crypto?.subtle) &&
    typeof globalThis.crypto?.getRandomValues === 'function'
  );
}

function getSubtleCryptoGeneric(): SubtleCrypto {
  if (!supportsPassphraseCryptoGeneric()) {
    throw new Error(
      'Passphrase encryption (Web Crypto AES-GCM) is unavailable in this browser context.'
    );
  }
  return globalThis.crypto.subtle;
}

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function deriveAesGcmKeyGeneric(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
  usage: 'encrypt' | 'decrypt',
  minPassphraseLength = 8
): Promise<CryptoKey> {
  if (!passphrase || passphrase.length < minPassphraseLength) {
    throw new Error(`Enter a passphrase of at least ${minPassphraseLength} characters.`);
  }
  // Encrypt-only: a whitespace-only passphrase is no passphrase. Decrypt stays
  // permissive so a backup written before this guard still opens (Helium 2.4).
  if (usage === 'encrypt' && passphrase.trim().length < minPassphraseLength) {
    throw new Error(
      `Enter a passphrase of at least ${minPassphraseLength} characters that are not just spaces.`
    );
  }
  const subtle = getSubtleCryptoGeneric();
  const baseKey = await subtle.importKey(
    'raw',
    toExactArrayBuffer(utf8StringToBytes(passphrase)),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );
  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: toExactArrayBuffer(salt),
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage]
  );
}

export interface GenericPassphraseEncryptOptions {
  format?: string;
  payloadKind: string;
  originalFileName?: string;
  iterations?: number;
  defaultIterations?: number;
  createdAtIso?: string;
  minPassphraseLength?: number;
}

export interface GenericPassphraseDecryptOptions {
  minPassphraseLength?: number;
  missingPassphraseMessage?: string;
  corruptedHeaderMessage?: string;
  invalidPassphraseMessage?: string;
  /**
   * Accept an envelope written before headers were authenticated (`aadVersion` absent). Its
   * labels were never vouched for, so this is an explicit caller decision after warning the
   * keeper — the default refuses, which also stops a stripped `aadVersion` from silently
   * downgrading a new envelope.
   */
  allowLegacyEnvelopeWithoutAad?: boolean;
  /** Called when a legacy envelope is accepted under `allowLegacyEnvelopeWithoutAad`. */
  onUnauthenticatedHeader?: () => void;
}

export async function encryptBytesWithPassphraseGeneric(
  bytes: Uint8Array,
  passphrase: string,
  options: GenericPassphraseEncryptOptions
): Promise<GenericEncryptedEnvelope> {
  const subtle = getSubtleCryptoGeneric();
  if (!options.payloadKind) {
    throw new Error('Encrypted envelope needs a payload kind label.');
  }
  if (options.createdAtIso !== undefined && Number.isNaN(Date.parse(options.createdAtIso))) {
    throw new Error('Encrypted envelope creation date is not a valid date.');
  }
  const requestedIterations = options.iterations ?? options.defaultIterations;
  if (
    requestedIterations !== undefined &&
    (!Number.isFinite(requestedIterations) || !Number.isInteger(requestedIterations))
  ) {
    throw new Error('Key-derivation iterations must be a finite whole number.');
  }
  const baseIterations = options.defaultIterations ?? DEFAULT_GENERIC_PBKDF2_ITERATIONS;
  const iterations = Math.min(
    MAX_GENERIC_PBKDF2_ITERATIONS,
    Math.max(MIN_GENERIC_PBKDF2_ITERATIONS, options.iterations ?? baseIterations)
  );
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesGcmKeyGeneric(
    passphrase,
    salt,
    iterations,
    'encrypt',
    options.minPassphraseLength
  );

  const header = {
    format: options.format || 'generic-encrypted-envelope-v1',
    cipher: 'AES-256-GCM' as const,
    kdf: 'PBKDF2-SHA256' as const,
    iterations,
    saltBase64: bytesToBase64Pure(salt),
    ivBase64: bytesToBase64Pure(iv),
    payloadKind: options.payloadKind,
    originalFileName: options.originalFileName,
    createdAtIso: options.createdAtIso || new Date().toISOString(),
  };
  const cipherBuffer = await subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: toExactArrayBuffer(iv),
      additionalData: toExactArrayBuffer(genericEnvelopeHeaderAad(header)),
    },
    key,
    toExactArrayBuffer(bytes)
  );

  return {
    ...header,
    aadVersion: 1 as const,
    ciphertextBase64: bytesToBase64Pure(new Uint8Array(cipherBuffer)),
  };
}

/** Rejects an over-limit count before Web Crypto derives anything, so a crafted file fails fast. */
function assertIterationCountWithinLimit(
  iterations: number,
  options?: GenericPassphraseDecryptOptions
): number {
  if (!Number.isFinite(iterations) || iterations <= 0) {
    throw new Error(
      options?.corruptedHeaderMessage || 'Encrypted payload header is damaged or incomplete.'
    );
  }
  if (iterations < MIN_GENERIC_PBKDF2_ITERATIONS) {
    throw new Error(
      options?.corruptedHeaderMessage ||
        `Encrypted file asks for only ${Math.round(iterations).toLocaleString('en-US')} key-derivation rounds, below the ${MIN_GENERIC_PBKDF2_ITERATIONS.toLocaleString('en-US')} minimum this app accepts — the header is damaged or the file was not written by this app.`
    );
  }
  if (iterations > MAX_GENERIC_PBKDF2_ITERATIONS) {
    throw new Error(
      options?.corruptedHeaderMessage ||
        `Encrypted file asks for ${Math.round(iterations).toLocaleString('en-US')} key-derivation rounds; this app refuses anything above ${MAX_GENERIC_PBKDF2_ITERATIONS.toLocaleString('en-US')}.`
    );
  }
  return iterations;
}

export async function decryptBytesWithPassphraseGeneric(
  envelope: GenericEncryptedEnvelope,
  passphrase: string,
  options?: GenericPassphraseDecryptOptions
): Promise<Uint8Array> {
  if (!passphrase) {
    throw new Error(
      options?.missingPassphraseMessage || 'Passphrase required to unlock encrypted file.'
    );
  }
  const subtle = getSubtleCryptoGeneric();
  if (!isGenericEncryptedEnvelope(envelope)) {
    throw new Error(
      options?.corruptedHeaderMessage || 'Encrypted payload header is damaged or incomplete.'
    );
  }
  const iterations = assertIterationCountWithinLimit(envelope.iterations, options);
  const legacyWithoutAad = envelope.aadVersion === undefined;
  if (legacyWithoutAad && !options?.allowLegacyEnvelopeWithoutAad) {
    throw new Error(
      'This encrypted file was written by an older version whose labels (format, kind, file ' +
        'name, date) were not authenticated, so they cannot be trusted as shown. Refusing to ' +
        'open it without explicit confirmation.'
    );
  }
  // Header limits are checked on the encoded text before the (potentially
  // huge) ciphertext is decoded into memory (Helium 2.2): salt 8..64 bytes,
  // IV exactly 12 bytes, both strict base64.
  const damaged = () =>
    new Error(
      options?.corruptedHeaderMessage || 'Encrypted payload header is damaged or incomplete.'
    );
  const strictB64 = /^[A-Za-z0-9+/]+={0,2}$/;
  if (
    envelope.saltBase64.length < 12 ||
    envelope.saltBase64.length > 88 ||
    envelope.ivBase64.length !== 16 ||
    !strictB64.test(envelope.saltBase64) ||
    !strictB64.test(envelope.ivBase64)
  ) {
    throw damaged();
  }
  const salt = base64ToBytesPure(envelope.saltBase64);
  const iv = base64ToBytesPure(envelope.ivBase64);
  if (salt.byteLength < 8 || salt.byteLength > 64 || iv.byteLength !== 12) {
    throw damaged();
  }
  const ciphertext = base64ToBytesPure(envelope.ciphertextBase64);
  if (ciphertext.byteLength === 0) {
    throw damaged();
  }

  const key = await deriveAesGcmKeyGeneric(
    passphrase,
    salt,
    iterations,
    'decrypt',
    options?.minPassphraseLength
  );

  try {
    const plainBuffer = await subtle.decrypt(
      legacyWithoutAad
        ? { name: 'AES-GCM', iv: toExactArrayBuffer(iv) }
        : {
            name: 'AES-GCM',
            iv: toExactArrayBuffer(iv),
            additionalData: toExactArrayBuffer(genericEnvelopeHeaderAad(envelope)),
          },
      key,
      toExactArrayBuffer(ciphertext)
    );
    if (legacyWithoutAad) options?.onUnauthenticatedHeader?.();
    return new Uint8Array(plainBuffer);
  } catch {
    throw new Error(
      options?.invalidPassphraseMessage ||
        'Incorrect passphrase or corrupted encrypted archive. Verify the passphrase and try again.'
    );
  }
}

export async function encryptTextWithPassphraseGeneric(
  text: string,
  passphrase: string,
  options: GenericPassphraseEncryptOptions
): Promise<GenericEncryptedEnvelope> {
  return encryptBytesWithPassphraseGeneric(utf8StringToBytes(text), passphrase, options);
}

export async function decryptTextWithPassphraseGeneric(
  envelope: GenericEncryptedEnvelope,
  passphrase: string,
  options?: GenericPassphraseDecryptOptions
): Promise<string> {
  const plainBytes = await decryptBytesWithPassphraseGeneric(envelope, passphrase, options);
  return bytesToUtf8String(plainBytes);
}
