/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The engine's leftover dark arms — the OPFS stream fallbacks, the ZIP and
 * CSV readers' odd encodings, the device-tier branches, the cross-tab lock and commit bus, and the
 * two older-browser reasons.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * `src/engine/__tests__/engineBacklogResiduals.test.ts` (repo-wide sweep child, row C7)
 *
 * Every case drives the real module through its public API: the OPFS leaf through
 * `setOpfsRootResolverForTest` and fake handles, the cross-tab bus through a stubbed
 * `navigator.locks` / `BroadcastChannel` / `localStorage`, and the codecs through real bytes.
 * Nothing stubs a size or count check.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  abortPendingWebLocks,
  releaseOpenBroadcastChannels,
} from '../storage/browserProbes';
import {
  configureOpfsIdGenerator,
  getOpfsRoot,
  isOpfsSupported,
  openOpfsFileChunkWriter,
  probeOpfsRuntime,
  readOpfsFileBytes,
  readOpfsFileText,
  registerOpfsDiagnosticLogger,
  removeTempOpfsFile,
  resetOpfsProbesForTests,
  setOpfsRootResolverForTest,
  writeChunksToOpfsDir,
  writeTempOpfsFile,
  type OpfsDirectoryHandle,
  type OpfsFileHandle,
  type OpfsSyncAccessHandle,
} from '../storage/opfsStream';
import {
  createCrossTabCommitBus,
  withCrossTabLock,
  type CrossTabCommitEvent,
} from '../storage/crossTabSync';
import {
  decodeTextBytes,
  extractVirtualEntries,
  normalizeFlexibleDateIso,
  parseCurrencyToCents,
  parseDelimitedTable,
  parseFlexibleWeightToGrams,
} from '../codecs/archiveAndCsvUtils';
import {
  classifyGenericDeviceCapability,
  type DeviceHardwareSignals,
} from '../primitives/deviceCapabilityTiers';
import { assessGenericBrowserCompatibility } from '../primitives/deviceCapabilityProfile';

const MB = 1024 * 1024;

afterEach(() => {
  setOpfsRootResolverForTest(null);
  resetOpfsProbesForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/* ───────────────────────────── OPFS stream fallbacks ───────────────────────────── */

interface FakeFile {
  parts: BlobPart[];
  closes: number;
  aborts: number;
}

const makeFakeRoot = () => {
  const files = new Map<string, FakeFile>();
  const dirs = new Map<string, OpfsDirectoryHandle>();

  const fileHandle = (name: string): OpfsFileHandle => {
    const record = files.get(name) ?? { parts: [], closes: 0, aborts: 0 };
    files.set(name, record);
    return {
      kind: 'file',
      name,
      getFile: async () => new Blob(record.parts),
      // Spec semantics: staged swap, close() commits, abort() discards.
      createWritable: async () => {
        const staged: BlobPart[] = [];
        return {
          write: async (chunk) => {
            staged.push(chunk as BlobPart);
          },
          flush: async () => undefined,
          close: async () => {
            record.closes += 1;
            record.parts = staged;
          },
          abort: async () => {
            record.aborts += 1;
            staged.length = 0;
          },
        };
      },
    };
  };

  const dir = (name: string): OpfsDirectoryHandle => {
    const handle: OpfsDirectoryHandle = {
      kind: 'directory',
      name,
      getDirectoryHandle: async (child, options) => {
        const existing = dirs.get(child);
        if (existing) return existing;
        if (!options?.create) throw new Error('NotFoundError');
        const created = dir(child);
        dirs.set(child, created);
        return created;
      },
      getFileHandle: async (file, options) => {
        if (!files.has(file) && !options?.create) throw new Error('NotFoundError');
        return fileHandle(file);
      },
      removeEntry: async (entry) => {
        if (files.delete(entry)) return;
        if (dirs.delete(entry)) return;
        throw new Error('NotFoundError');
      },
    };
    return handle;
  };

  const root = dir('root');
  return { root, files, dirs };
};

const installRoot = () => {
  const fs = makeFakeRoot();
  setOpfsRootResolverForTest(async () => fs.root);
  return fs;
};

type BlobReaderOverrides = { text?: () => Promise<unknown>; arrayBuffer?: () => Promise<unknown> };

const fakeFile = (overrides: BlobReaderOverrides) =>
  ({
    getFile: async () => overrides,
  }) as unknown as OpfsFileHandle;

const fakeDirWithFile = (handle: OpfsFileHandle): OpfsDirectoryHandle =>
  ({
    kind: 'directory',
    getFileHandle: async () => handle,
    getDirectoryHandle: async () => {
      throw new Error('NotFoundError');
    },
    removeEntry: async () => undefined,
  }) as unknown as OpfsDirectoryHandle;

class StubFileReader {
  static mode: 'text' | 'binary' | 'wrong-result' | 'error' | 'abort' = 'text';
  result: string | ArrayBuffer | null = null;
  error: unknown = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;

  readAsText(): void {
    if (StubFileReader.mode === 'error') {
      this.error = new Error('reader failed');
      this.onerror?.();
      return;
    }
    if (StubFileReader.mode === 'abort') {
      this.onabort?.();
      return;
    }
    this.result = 'reader text';
    this.onload?.();
  }

  readAsArrayBuffer(): void {
    if (StubFileReader.mode === 'wrong-result') {
      this.result = 'not a buffer';
      this.onload?.();
      return;
    }
    this.result = new Uint8Array([7, 8, 9]).buffer;
    this.onload?.();
  }
}

describe('Engine opfsStream blob reader fallbacks', () => {
  it('reads text through FileReader when the blob accessor rejects', async () => {
    StubFileReader.mode = 'text';
    vi.stubGlobal('FileReader', StubFileReader);
    const dir = fakeDirWithFile(fakeFile({ text: () => Promise.reject(new Error('no text')) }));

    await expect(readOpfsFileText(dir, 'notes.txt')).resolves.toBe('reader text');
  });

  it('reports a FileReader error and an abort as a null read', async () => {
    vi.stubGlobal('FileReader', StubFileReader);
    const dir = fakeDirWithFile(fakeFile({ text: () => Promise.reject(new Error('no text')) }));

    StubFileReader.mode = 'error';
    await expect(readOpfsFileText(dir, 'notes.txt')).resolves.toBeNull();

    StubFileReader.mode = 'abort';
    await expect(readOpfsFileText(dir, 'notes.txt')).resolves.toBeNull();
  });

  it('reads bytes through FileReader and refuses a non-buffer result', async () => {
    vi.stubGlobal('FileReader', StubFileReader);
    const dir = fakeDirWithFile(fakeFile({ arrayBuffer: () => Promise.reject(new Error('no bytes')) }));

    StubFileReader.mode = 'binary';
    await expect(readOpfsFileBytes(dir, 'photo.bin')).resolves.toEqual(new Uint8Array([7, 8, 9]));

    StubFileReader.mode = 'wrong-result';
    await expect(readOpfsFileBytes(dir, 'photo.bin')).resolves.toBeNull();
  });

  it('falls back to Response when FileReader is missing', async () => {
    vi.stubGlobal('FileReader', undefined);
    const blob = new Blob(['abc']);
    Object.defineProperty(blob, 'text', { value: () => Promise.reject(new Error('no text')) });
    const dir = fakeDirWithFile({
      getFile: async () => blob,
    } as unknown as OpfsFileHandle);

    await expect(readOpfsFileText(dir, 'notes.txt')).resolves.toBe('abc');
  });

  it('decodes bytes by hand when neither FileReader, Response nor TextDecoder exist', async () => {
    vi.stubGlobal('FileReader', undefined);
    vi.stubGlobal('Response', undefined);
    vi.stubGlobal('TextDecoder', undefined);
    const dir = fakeDirWithFile(
      fakeFile({
        text: () => Promise.reject(new Error('no text')),
        arrayBuffer: async () => new Uint8Array([65, 66]).buffer,
      })
    );

    await expect(readOpfsFileText(dir, 'notes.txt')).resolves.toBe('AB');
  });

  it('reads bytes through Response when FileReader is missing', async () => {
    vi.stubGlobal('FileReader', undefined);
    const blob = new Blob([new Uint8Array([4, 5])]);
    Object.defineProperty(blob, 'arrayBuffer', {
      value: () => Promise.reject(new Error('no bytes')),
    });
    const dir = fakeDirWithFile({
      getFile: async () => blob,
    } as unknown as OpfsFileHandle);

    await expect(readOpfsFileBytes(dir, 'photo.bin')).resolves.toEqual(new Uint8Array([4, 5]));
  });

  it('decodes bytes with TextDecoder when no reader exists', async () => {
    vi.stubGlobal('FileReader', undefined);
    vi.stubGlobal('Response', undefined);
    const dir = fakeDirWithFile(
      fakeFile({
        text: () => Promise.reject(new Error('no text')),
        arrayBuffer: async () => new Uint8Array([67, 68]).buffer,
      })
    );

    await expect(readOpfsFileText(dir, 'notes.txt')).resolves.toBe('CD');
  });

  it('refuses a binary read when no reader exists at all', async () => {
    vi.stubGlobal('FileReader', undefined);
    vi.stubGlobal('Response', undefined);
    const dir = fakeDirWithFile(fakeFile({ arrayBuffer: () => Promise.reject(new Error('no bytes')) }));

    await expect(readOpfsFileBytes(dir, 'photo.bin')).resolves.toBeNull();
  });

  it('builds a temp file name from the clock when crypto has no randomUUID', async () => {
    installRoot();
    vi.stubGlobal('crypto', {
      getRandomValues: (bytes: Uint8Array) => {
        bytes.fill(0xab);
        return bytes;
      },
    });

    const written = await writeTempOpfsFile('export', 'a,b');

    // The clock token and the hex token are both base-36/hex, and the name keeps eight characters.
    expect(written?.fileName).toMatch(/^export-[a-z0-9]+-[a-z0-9]{8}\.tmp$/);
  });

  it('uses the configured id generator and survives one that throws', async () => {
    installRoot();
    configureOpfsIdGenerator(() => 'fixed-token');
    const first = await writeTempOpfsFile('export', 'a,b');
    expect(first?.fileName).toContain('fixed-to');

    configureOpfsIdGenerator(() => {
      throw new Error('generator failed');
    });
    const second = await writeTempOpfsFile('export', 'a,b');
    expect(second?.fileName).toMatch(/^export-/);
  });
});

describe('Engine opfsStream capability probes without a test resolver', () => {
  it('reports unsupported when navigator.storage is absent', async () => {
    setOpfsRootResolverForTest(null);
    vi.stubGlobal('navigator', {});

    expect(isOpfsSupported()).toBe(false);
    await expect(probeOpfsRuntime()).resolves.toEqual({
      supported: false,
      reason: 'navigator.storage.getDirectory is unavailable',
    });
    await expect(getOpfsRoot()).resolves.toBeNull();
  });

  it('reports unsupported when the storage getter throws', async () => {
    setOpfsRootResolverForTest(null);
    vi.stubGlobal('navigator', {
      storage: {
        get getDirectory(): () => Promise<unknown> {
          throw new Error('blocked storage');
        },
      },
    });

    expect(isOpfsSupported()).toBe(false);
    await expect(getOpfsRoot()).resolves.toBeNull();
  });

  it('reports a null root and then remembers the blocked manager', async () => {
    setOpfsRootResolverForTest(null);
    const storage = { getDirectory: async () => null };
    vi.stubGlobal('navigator', { storage });

    await expect(probeOpfsRuntime()).resolves.toEqual({
      supported: false,
      reason: 'OPFS root directory returned null',
    });
    // The same manager is now blocked, so the root read answers null without asking again.
    await expect(getOpfsRoot()).resolves.toBeNull();
  });

  it('reports a throwing getDirectory as a reason and logs the root failure', async () => {
    setOpfsRootResolverForTest(null);
    const events: string[] = [];
    registerOpfsDiagnosticLogger((event) => events.push(event.message));
    const storage = {
      getDirectory: async () => {
        throw new Error('policy denied');
      },
    };
    vi.stubGlobal('navigator', { storage });

    await expect(getOpfsRoot()).resolves.toBeNull();
    expect(events.join(' ')).toContain('Could not open Origin Private File System root');

    // A fresh manager takes the probe path, which answers the same reason.
    vi.stubGlobal('navigator', {
      storage: {
        getDirectory: async () => {
          throw new Error('policy denied');
        },
      },
    });
    await expect(probeOpfsRuntime()).resolves.toEqual({
      supported: false,
      reason: 'policy denied',
    });
  });

  it('answers a real root and a missing getDirectory', async () => {
    setOpfsRootResolverForTest(null);
    const root = makeFakeRoot().root;
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => root } });
    await expect(probeOpfsRuntime()).resolves.toEqual({ supported: true });
    await expect(getOpfsRoot()).resolves.toBe(root);

    vi.stubGlobal('navigator', { storage: {} });
    await expect(getOpfsRoot()).resolves.toBeNull();
  });

  it('logs a rejecting test resolver and answers null', async () => {
    const events: string[] = [];
    registerOpfsDiagnosticLogger((event) => events.push(event.message));
    setOpfsRootResolverForTest(async () => {
      throw new Error('resolver failed');
    });

    await expect(getOpfsRoot()).resolves.toBeNull();
    expect(events.join(' ')).toContain('OPFS root resolver rejected');
  });
});

describe('Engine opfsStream chunk writers', () => {
  const syncHandleFile = (writes: number[]) =>
    ({
      kind: 'file',
      name: 'stream.bin',
      getFile: async () => new Blob([]),
      createSyncAccessHandle: async (): Promise<OpfsSyncAccessHandle> => ({
        write: (buffer) => {
          const length = ArrayBuffer.isView(buffer) ? buffer.byteLength : buffer.byteLength;
          writes.push(length);
          return length;
        },
        flush: async () => undefined,
        getSize: () => writes.reduce((total, size) => total + size, 0),
        truncate: () => undefined,
        close: async () => undefined,
      }),
    }) as unknown as OpfsFileHandle;

  it('skips an empty text chunk and writes a byte chunk through the sync handle', async () => {
    const writes: number[] = [];
    const dir = fakeDirWithFile(syncHandleFile(writes));

    await writeChunksToOpfsDir(dir, 'stream.bin', () => [new Uint8Array([97, 98, 99])]);

    expect(writes).toEqual([3]);
  });

  it('writes an empty string as no bytes and closes the chunk writer once', async () => {
    const writes: number[] = [];
    const dir = fakeDirWithFile(syncHandleFile(writes));
    const writer = await openOpfsFileChunkWriter(dir, 'stream.bin');

    await writer.write('');
    await writer.write('abc');
    const closed = await writer.close();
    const closedAgain = await writer.close();
    await writer.abort();

    expect(writes).toEqual([3]);
    expect(closed.byteSize).toBe(3);
    expect(closedAgain.byteSize).toBeNull();
  });

  it('encodes a text chunk by hand when TextEncoder is missing', async () => {
    const writes: number[] = [];
    const dir = fakeDirWithFile(syncHandleFile(writes));
    vi.stubGlobal('TextEncoder', undefined);

    await writeChunksToOpfsDir(dir, 'stream.bin', () => ['abc']);

    expect(writes).toEqual([3]);
  });

  it('does nothing when the temp namespace is missing', async () => {
    const fs = makeFakeRoot();
    setOpfsRootResolverForTest(async () => fs.root);

    await expect(removeTempOpfsFile('gone.tmp')).resolves.toBeUndefined();
  });
});

/* ───────────────────────────── archive and CSV codecs ───────────────────────────── */

describe('Engine archiveAndCsvUtils junk paths and encodings', () => {
  it('drops folder entries, __MACOSX entries and dot files', () => {
    const entries = extractVirtualEntries([
      { fileName: 'folder/', bytes: new Uint8Array([0x61]) },
      { fileName: '__MACOSX/notes.csv', bytes: new Uint8Array([0x61]) },
      { fileName: '.DS_Store', bytes: new Uint8Array([0x61]) },
      { fileName: '._resource', bytes: new Uint8Array([0x61]) },
      { fileName: 'kept.csv', bytes: new Uint8Array([0x61]) },
    ]);

    expect(entries.map((entry) => entry.baseName)).toEqual(['kept.csv']);
  });

  it('decodes UTF-16BE with a BOM and without one', () => {
    expect(decodeTextBytes(new Uint8Array([0xfe, 0xff, 0x00, 0x41]))).toBe('A');
    expect(decodeTextBytes(new Uint8Array([0x00, 0x41, 0x00, 0x42, 0x00, 0x43]))).toBe('ABC');
  });

  it('decodes UTF-16LE without a BOM', () => {
    expect(decodeTextBytes(new Uint8Array([0x41, 0x00, 0x42, 0x00, 0x43, 0x00]))).toBe('ABC');
  });

  it('falls back to Windows-1252 for bytes that are not valid UTF-8', () => {
    expect(decodeTextBytes(new Uint8Array([0x80]))).toBe('€');
  });

  it('flags each binary magic header as media', () => {
    const magic = [
      new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]),
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d]),
      new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14]),
      new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1]),
      new Uint8Array([0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00]),
    ];

    for (const bytes of magic) {
      const [entry] = extractVirtualEntries([{ fileName: 'payload.bin', bytes }]);
      expect(entry.isMediaOrBinary).toBe(true);
    }
  });

  it('treats a UTF-16 file as text and control bytes as media', () => {
    const [utf16] = extractVirtualEntries([
      { fileName: 'utf16.bin', bytes: new Uint8Array([0xff, 0xfe, 0x41, 0x00]) },
    ]);
    expect(utf16.isMediaOrBinary).toBe(false);

    const [control] = extractVirtualEntries([
      { fileName: 'control.bin', bytes: new Uint8Array([0x01, 0x02, 0x03, 0x04]) },
    ]);
    expect(control.isMediaOrBinary).toBe(true);

    const [nul] = extractVirtualEntries([
      { fileName: 'nul.bin', bytes: new Uint8Array([0x41, 0x00, 0x42, 0x00]) },
    ]);
    expect(nul.isMediaOrBinary).toBe(true);

    const [unbommed] = extractVirtualEntries([
      { fileName: 'utf16-nobom.bin', bytes: new Uint8Array([0x00, 0x41, 0x00, 0x42, 0x00, 0x43]) },
    ]);
    expect(unbommed.isMediaOrBinary).toBe(false);
    expect(unbommed.textContent).toBe('ABC');
  });
});

describe('Engine archiveAndCsvUtils table parsing', () => {
  it('skips a single-cell title and reads the header row after it', () => {
    const table = parseDelimitedTable('Quarterly Export - 2025\nName,Tags\nAda,founder');

    expect(table.headers).toEqual(['Name', 'Tags']);
    expect(table.rows).toEqual([{ Name: 'Ada', Tags: 'founder' }]);
  });

  it('stops holding a title after three single-cell rows and uses the last one as the header', () => {
    const table = parseDelimitedTable('Title\none\ntwo\nthree');

    expect(table.headers).toEqual(['two']);
    expect(table.rows).toEqual([{ two: 'three' }]);
  });

  it('returns a lone title as headers with no rows', () => {
    expect(parseDelimitedTable('Only a title')).toEqual({
      headers: ['Only a title'],
      rows: [],
      warnings: [],
      blankRowCount: 0,
      truncations: [],
      truncatedCellCount: 0,
      truncatedHeaderCount: 0,
      refusedOverflowRowCount: 0,
      droppedOverflowCellCount: 0,
    });
  });

  it('returns nothing for blank text and for a row with no cells', () => {
    expect(parseDelimitedTable('   ')).toEqual({
      headers: [],
      rows: [],
      warnings: [],
      blankRowCount: 0,
      truncations: [],
      truncatedCellCount: 0,
      truncatedHeaderCount: 0,
      refusedOverflowRowCount: 0,
      droppedOverflowCellCount: 0,
    });
    expect(parseDelimitedTable(',,')).toEqual({
      headers: [],
      rows: [],
      warnings: [],
      blankRowCount: 0,
      truncations: [],
      truncatedCellCount: 0,
      truncatedHeaderCount: 0,
      refusedOverflowRowCount: 0,
      droppedOverflowCellCount: 0,
    });
  });
});

describe('Engine archiveAndCsvUtils cell normalizers', () => {
  it('reads a two-digit year and the dot and slash day-first forms', () => {
    expect(normalizeFlexibleDateIso('1/2/99')).toBe('1999-01-02');
    expect(normalizeFlexibleDateIso('13.02.2025')).toBe('2025-02-13');
    expect(normalizeFlexibleDateIso('02.13.2025')).toBe('2025-02-13');
    expect(normalizeFlexibleDateIso('13/02/2025')).toBe('2025-02-13');
  });

  it('answers zero for a weight with no number and converts ounces', () => {
    expect(parseFlexibleWeightToGrams('no digits here')).toBe(0);
    expect(parseFlexibleWeightToGrams('8 oz')).toBe(227);
  });

  it('refuses an exponent and a symbol-only money cell, and reads grouped dots', () => {
    expect(parseCurrencyToCents('1e5')).toBe(0);
    expect(parseCurrencyToCents('$')).toBe(0);
    expect(parseCurrencyToCents('1.234.567')).toBe(123456700);
  });
});

/* ───────────────────────────── device capability tiers ───────────────────────────── */

const signals = (overrides: Partial<DeviceHardwareSignals> = {}): DeviceHardwareSignals => ({
  deviceMemoryGb: null,
  hardwareConcurrency: null,
  jsHeapLimitBytes: null,
  usedHeapBytes: null,
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/119.0 Safari/537.36',
  maxTouchPoints: 0,
  coarsePointer: false,
  screenWidthPx: 1920,
  screenHeightPx: 1080,
  devicePixelRatio: 1,
  ...overrides,
});

const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_4 like Mac OS X) AppleWebKit/605.1.15 Version/16.4 Mobile/15E148 Safari/604.1';
const IPAD_UA =
  'Mozilla/5.0 (iPad; CPU OS 15_7 like Mac OS X) AppleWebKit/605.1.15 Version/15.7 Mobile/15E148 Safari/604.1';
const ANDROID_PHONE_UA =
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 Chrome/119.0 Mobile Safari/537.36';
const ANDROID_TABLET_UA =
  'Mozilla/5.0 (Linux; Android 12; SM-X700) AppleWebKit/537.36 Chrome/119.0 Safari/537.36';
const UNKNOWN_PHONE_UA = 'UnknownBrowser';

describe('Engine deviceCapabilityTiers desktop and tablet branches', () => {
  it('drops a desktop to tier 3 on four GB and two threads, and to tier 2 on a small heap', () => {
    expect(
      classifyGenericDeviceCapability(signals({ deviceMemoryGb: 4, hardwareConcurrency: 2 })).tier
    ).toBe(3);
    expect(classifyGenericDeviceCapability(signals({ jsHeapLimitBytes: 200 * MB })).tier).toBe(2);
  });

  it('scales a tablet by its Android version when RAM is unknown', () => {
    const tablet = (android: string) =>
      classifyGenericDeviceCapability(signals({ userAgent: android })).tier;

    expect(tablet('Mozilla/5.0 (Linux; Android 6; SM-T280)')).toBe(1);
    expect(tablet('Mozilla/5.0 (Linux; Android 9; SM-T290)')).toBe(2);
    expect(tablet('Mozilla/5.0 (Linux; Android 12; SM-X700)')).toBe(3);
    expect(tablet('Mozilla/5.0 (Linux; Android 13; SM-X910)')).toBe(4);
  });

  it('scales a tablet by its thread count when the user agent says nothing', () => {
    const tablet = (cores: number) =>
      classifyGenericDeviceCapability(
        signals({ userAgent: 'Mozilla/5.0 (Linux; Android) Tablet', hardwareConcurrency: cores })
      ).tier;

    expect(tablet(2)).toBe(1);
    expect(tablet(4)).toBe(2);
    expect(tablet(6)).toBe(3);
    expect(tablet(8)).toBe(4);
  });

  it('falls back to tier 3 for a tablet with no signal at all', () => {
    expect(
      classifyGenericDeviceCapability(signals({ userAgent: 'Mozilla/5.0 (Linux; Android) Tablet' }))
        .tier
    ).toBe(3);
  });

  it('scales a tablet by its measured RAM', () => {
    const tablet = (ram: number) =>
      classifyGenericDeviceCapability(signals({ userAgent: IPAD_UA, deviceMemoryGb: ram })).tier;

    expect(tablet(1)).toBe(1);
    expect(tablet(2)).toBe(2);
    expect(tablet(4)).toBe(3);
    expect(tablet(8)).toBe(4);
  });

  it('caps a tablet tier by its heap', () => {
    expect(
      classifyGenericDeviceCapability(signals({ userAgent: IPAD_UA, jsHeapLimitBytes: 200 * MB }))
        .tier
    ).toBe(2);
    expect(
      classifyGenericDeviceCapability(signals({ userAgent: IPAD_UA, jsHeapLimitBytes: 500 * MB }))
        .tier
    ).toBe(3);
    expect(
      classifyGenericDeviceCapability(
        signals({ userAgent: IPAD_UA, deviceMemoryGb: 8, jsHeapLimitBytes: 500 * MB })
      ).tier
    ).toBe(3);
  });

  it('scales an iPad by its iOS version and thread count', () => {
    const ipad = (ua: string, cores: number | null = null) =>
      classifyGenericDeviceCapability(
        signals({ userAgent: ua, hardwareConcurrency: cores })
      ).tier;

    expect(ipad('Mozilla/5.0 (iPad; CPU OS 10_3 like Mac OS X)')).toBe(1);
    expect(ipad('Mozilla/5.0 (iPad; CPU OS 13_2 like Mac OS X)')).toBe(2);
    expect(ipad('Mozilla/5.0 (iPad; CPU OS 15_7 like Mac OS X)')).toBe(3);
    expect(ipad('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)')).toBe(4);
    expect(ipad(IPAD_UA, 1)).toBe(1);
  });
});

describe('Engine deviceCapabilityTiers phone branches', () => {
  it('scales a phone by its iOS version and screen when RAM is unknown', () => {
    const phone = (ua: string, overrides: Partial<DeviceHardwareSignals> = {}) =>
      classifyGenericDeviceCapability(
        signals({ userAgent: ua, coarsePointer: true, screenWidthPx: 390, screenHeightPx: 844, ...overrides })
      ).tier;

    expect(phone('Mozilla/5.0 (iPhone; CPU iPhone OS 10_3 like Mac OS X)')).toBe(1);
    expect(phone('Mozilla/5.0 (iPhone; CPU iPhone OS 13_2 like Mac OS X)')).toBe(2);
    expect(phone('Mozilla/5.0 (iPhone; CPU iPhone OS 14_0 like Mac OS X)')).toBe(3);
    expect(phone('Mozilla/5.0 (iPhone; CPU iPhone OS 16_4 like Mac OS X)')).toBe(4);
    expect(phone(IPHONE_UA, { screenWidthPx: 375, screenHeightPx: 667, devicePixelRatio: 2 })).toBe(3);
    expect(phone(IPHONE_UA, { hardwareConcurrency: 2 })).toBe(2);
    expect(phone(IPHONE_UA, { hardwareConcurrency: 4 })).toBe(3);
    expect(phone(IPHONE_UA, { hardwareConcurrency: 8 })).toBe(4);
  });

  it('scales a phone by its Android version and thread count', () => {
    const phone = (ua: string, cores: number | null = null) =>
      classifyGenericDeviceCapability(
        signals({ userAgent: ua, coarsePointer: true, hardwareConcurrency: cores })
      ).tier;

    expect(phone('Mozilla/5.0 (Linux; Android 6; Moto G) Mobile')).toBe(1);
    expect(phone('Mozilla/5.0 (Linux; Android 9; Moto G) Mobile')).toBe(2);
    expect(phone('Mozilla/5.0 (Linux; Android 11; Moto G) Mobile')).toBe(3);
    expect(phone('Mozilla/5.0 (Linux; Android 13; Moto G) Mobile')).toBe(4);
    expect(phone(ANDROID_PHONE_UA, 2)).toBe(1);
    expect(phone(ANDROID_PHONE_UA, 4)).toBe(2);
    expect(phone(ANDROID_PHONE_UA, 6)).toBe(3);
    expect(phone(ANDROID_PHONE_UA, 8)).toBe(4);
  });

  it('falls back to tier 3 for a phone with no signal and caps it by the heap', () => {
    expect(
      classifyGenericDeviceCapability(
        signals({ userAgent: UNKNOWN_PHONE_UA, coarsePointer: true, screenWidthPx: 390, screenHeightPx: 844 })
      ).tier
    ).toBe(3);
    expect(
      classifyGenericDeviceCapability(
        signals({
          userAgent: UNKNOWN_PHONE_UA,
          coarsePointer: true,
          screenWidthPx: 390,
          screenHeightPx: 844,
          jsHeapLimitBytes: 100 * MB,
        })
      ).tier
    ).toBe(1);
    expect(
      classifyGenericDeviceCapability(
        signals({
          userAgent: UNKNOWN_PHONE_UA,
          coarsePointer: true,
          screenWidthPx: 390,
          screenHeightPx: 844,
          jsHeapLimitBytes: 500 * MB,
        })
      ).tier
    ).toBe(3);
  });

  it('scales a phone by its measured RAM and caps it by a mid-size heap', () => {
    const phone = (ram: number) =>
      classifyGenericDeviceCapability(
        signals({ userAgent: IPHONE_UA, coarsePointer: true, deviceMemoryGb: ram })
      ).tier;

    expect(phone(1)).toBe(1);
    expect(phone(2)).toBe(2);
    expect(phone(4)).toBe(3);
    expect(phone(8)).toBe(4);
    expect(
      classifyGenericDeviceCapability(
        signals({
          userAgent: IPHONE_UA,
          coarsePointer: true,
          deviceMemoryGb: 8,
          jsHeapLimitBytes: 200 * MB,
        })
      ).tier
    ).toBe(2);
  });

  it('scales a phone by its thread count when the user agent says nothing', () => {
    const phone = (cores: number) =>
      classifyGenericDeviceCapability(
        signals({
          userAgent: UNKNOWN_PHONE_UA,
          coarsePointer: true,
          screenWidthPx: 390,
          screenHeightPx: 844,
          hardwareConcurrency: cores,
        })
      ).tier;

    expect(phone(2)).toBe(1);
    expect(phone(4)).toBe(2);
    expect(phone(6)).toBe(3);
    expect(phone(8)).toBe(4);
  });

  it('caps a high-tier phone by a mid-size heap', () => {
    expect(
      classifyGenericDeviceCapability(
        signals({
          userAgent: IPHONE_UA,
          coarsePointer: true,
          deviceMemoryGb: 8,
          jsHeapLimitBytes: 500 * MB,
        })
      ).tier
    ).toBe(3);
  });

  it('uses a tablet user agent with a phone-sized screen as a phone', () => {
    expect(
      classifyGenericDeviceCapability(
        signals({ userAgent: ANDROID_TABLET_UA, screenWidthPx: 412, screenHeightPx: 915 })
      ).formFactor
    ).toBe('phone');
  });
});

/* ───────────────────────────── cross-tab lock and commit bus ───────────────────────────── */

type LockRequest = (
  name: string,
  options: { mode?: string; signal?: AbortSignal },
  callback: () => Promise<unknown>
) => Promise<unknown>;

const stubLocks = (request: LockRequest) => {
  vi.stubGlobal('navigator', { locks: { request } });
};

describe('Engine crossTabSync lock paths', () => {
  it('runs the task when the browser has no Web Locks', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('navigator', {});
    await expect(withCrossTabLock('no-locks', async () => 'plain')).resolves.toBe('plain');
  });

  it('runs the task inside the lock callback', async () => {
    const seen: Array<{ mode?: string }> = [];
    stubLocks(async (_name, options, callback) => {
      seen.push(options);
      return callback();
    });
    await expect(withCrossTabLock('inside', async () => 'locked')).resolves.toBe('locked');
    expect(seen[0]?.mode).toBe('exclusive');
  });

  it('retries without a signal when the signal request rejects with a TypeError', async () => {
    stubLocks(async (_name, options, callback) => {
      if (options.signal) throw new TypeError('signal unsupported');
      return callback();
    });

    await expect(withCrossTabLock('signal-retry', async () => 'retried')).resolves.toBe('retried');
  });

  it('retries without a signal when the request throws synchronously', async () => {
    stubLocks(((_name, options, callback) => {
      if (options.signal) throw new TypeError('sync signal failure');
      return callback();
    }) as LockRequest);

    await expect(withCrossTabLock('sync-retry', async () => 'sync-retried')).resolves.toBe('sync-retried');
  });

  it('fails closed when the lock request throws before the callback', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubLocks((() => {
      throw new Error('sync lock failure');
    }) as LockRequest);
    const task = vi.fn(async () => 'sync-fallback');

    await expect(withCrossTabLock('sync-denied', task)).rejects.toMatchObject({
      name: 'CrossTabLockError',
      reason: 'request-failed',
    });
    expect(task).not.toHaveBeenCalled();
  });

  it('fails closed when the lock request rejects before the callback', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubLocks(async () => {
      throw new Error('lock denied');
    });
    const task = vi.fn(async () => 'fallback');

    await expect(withCrossTabLock('denied', task)).rejects.toMatchObject({
      name: 'CrossTabLockError',
      reason: 'request-failed',
    });
    expect(task).not.toHaveBeenCalled();
  });

  it('rejects when the task itself rejects inside the lock', async () => {
    stubLocks(async (_name, _options, callback) => callback());

    await expect(
      withCrossTabLock('task-fails', async () => {
        throw new Error('task failed');
      })
    ).rejects.toThrow('task failed');
  });

  it('fails closed when the lock never answers before the timeout', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubLocks(() => new Promise(() => undefined));
    const task = vi.fn(async () => 'timed-out');

    const pending = withCrossTabLock('timeout-lock', task, { timeoutMs: 50 });
    const assertion = expect(pending).rejects.toMatchObject({
      name: 'CrossTabLockError',
      reason: 'timeout',
    });
    await vi.advanceTimersByTimeAsync(60);

    await assertion;
    expect(task).not.toHaveBeenCalled();
  });

  it('fails closed after a pending-lock abort (tab hidden)', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubLocks(() => new Promise(() => undefined));
    const task = vi.fn(async () => 'aborted');

    const pending = withCrossTabLock('abort-lock', task, { timeoutMs: 10_000 });
    const assertion = expect(pending).rejects.toMatchObject({
      name: 'CrossTabLockError',
      reason: 'aborted',
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(abortPendingWebLocks()).toBe(1);
    await vi.advanceTimersByTimeAsync(40);

    await assertion;
    expect(task).not.toHaveBeenCalled();
  });

  it('queues two tasks on one lock name in order', async () => {
    stubLocks(async (_name, _options, callback) => callback());
    const order: string[] = [];

    const first = withCrossTabLock('fifo', async () => {
      order.push('first');
    });
    const second = withCrossTabLock('fifo', async () => {
      order.push('second');
    });
    await Promise.all([first, second]);

    expect(order).toEqual(['first', 'second']);
  });
});

class StubBroadcastChannel {
  static instances: StubBroadcastChannel[] = [];
  static throwOnPost = false;
  listeners = new Set<(event: MessageEvent) => void>();
  closed = false;

  constructor(public name: string) {
    StubBroadcastChannel.instances.push(this);
  }

  addEventListener(type: string, listener: (event: MessageEvent) => void): void {
    if (type === 'message') this.listeners.add(listener);
  }

  removeEventListener(type: string, listener: (event: MessageEvent) => void): void {
    if (type === 'message') this.listeners.delete(listener);
  }

  postMessage(data: unknown): void {
    if (StubBroadcastChannel.throwOnPost) throw new Error('channel closed');
    for (const listener of this.listeners) listener({ data } as MessageEvent);
  }

  close(): void {
    this.closed = true;
  }

  emit(data: unknown): void {
    for (const listener of this.listeners) listener({ data } as MessageEvent);
  }
}

const makeLocalStorage = (options: { throwOnWrite?: boolean } = {}) => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (options.throwOnWrite) throw new Error('quota');
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => store.clear(),
    key: () => null,
    length: 0,
  };
  return { storage: storage as Storage, store };
};

describe('Engine crossTabSync commit bus', () => {
  it('publishes to storage and the channel, and ignores its own message', () => {
    StubBroadcastChannel.instances = [];
    vi.stubGlobal('BroadcastChannel', StubBroadcastChannel);
    const { storage, store } = makeLocalStorage();
    vi.stubGlobal('localStorage', storage);

    const bus = createCrossTabCommitBus({
      channelName: 'bus-a',
      storageKey: 'bus.a.epoch',
      defaultTabId: 'tab-a',
      getNowIso: () => '2026-12-11T00:00:00.000Z',
    });
    const seen: CrossTabCommitEvent[] = [];
    const unsubscribe = bus.subscribe((event) => seen.push(event));

    const payload = bus.publish({ epoch: 3, reason: 'save' });

    expect(payload).toEqual({
      epoch: 3,
      writerTabId: 'tab-a',
      committedAtIso: '2026-12-11T00:00:00.000Z',
      reason: 'save',
    });
    expect(JSON.parse(store.get('bus.a.epoch') ?? '{}')).toEqual(payload);
    expect(seen).toEqual([]);

    StubBroadcastChannel.instances[0].emit({ ...payload, writerTabId: 'tab-b' });
    StubBroadcastChannel.instances[0].emit({ ...payload, epoch: 2, writerTabId: 'tab-b' });
    StubBroadcastChannel.instances[0].emit({ epoch: 0, writerTabId: 'tab-b' });
    StubBroadcastChannel.instances[0].emit(null);

    expect(seen.map((event) => event.epoch)).toEqual([3]);
    unsubscribe();
    bus.resetForTests();
  });

  it('keeps publishing when storage and the channel both fail', () => {
    StubBroadcastChannel.instances = [];
    StubBroadcastChannel.throwOnPost = true;
    vi.stubGlobal('BroadcastChannel', StubBroadcastChannel);
    const { storage } = makeLocalStorage({ throwOnWrite: true });
    vi.stubGlobal('localStorage', storage);

    const bus = createCrossTabCommitBus({ channelName: 'bus-b', storageKey: 'bus.b.epoch' });
    const payload = bus.publish({ epoch: 1 });

    expect(payload.epoch).toBe(1);
    expect(payload.writerTabId).toBe(bus.tabId);
    StubBroadcastChannel.throwOnPost = false;
    bus.resetForTests();
  });

  it('publishes without a BroadcastChannel constructor', () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    const { storage, store } = makeLocalStorage();
    vi.stubGlobal('localStorage', storage);

    const bus = createCrossTabCommitBus({ channelName: 'bus-c', storageKey: 'bus.c.epoch' });
    bus.publish({ epoch: 9, writerTabId: 'tab-z' });

    expect(JSON.parse(store.get('bus.c.epoch') ?? '{}').epoch).toBe(9);
  });

  it('reads a storage event, ignores other keys and malformed payloads, and dedupes epochs', () => {
    const listeners = new Set<(event: StorageEvent) => void>();
    vi.stubGlobal('window', {
      addEventListener: (type: string, listener: (event: StorageEvent) => void) => {
        if (type === 'storage') listeners.add(listener);
      },
      removeEventListener: (type: string, listener: (event: StorageEvent) => void) => {
        if (type === 'storage') listeners.delete(listener);
      },
    });
    vi.stubGlobal('BroadcastChannel', undefined);
    const { storage } = makeLocalStorage();
    vi.stubGlobal('localStorage', storage);

    const bus = createCrossTabCommitBus({
      channelName: 'bus-d',
      storageKey: 'bus.d.epoch',
      defaultTabId: 'tab-d',
    });
    const seen: number[] = [];
    const unsubscribe = bus.subscribe((event) => seen.push(event.epoch), { selfTabId: 'tab-d' });
    const listener = Array.from(listeners)[0];

    listener({ key: 'other', newValue: '{"epoch":1,"writerTabId":"tab-e"}' } as StorageEvent);
    listener({ key: 'bus.d.epoch', newValue: 'not json' } as StorageEvent);
    listener({ key: 'bus.d.epoch', newValue: null } as StorageEvent);
    listener({ key: 'bus.d.epoch', newValue: '{"epoch":4,"writerTabId":"tab-e"}' } as StorageEvent);
    listener({ key: 'bus.d.epoch', newValue: '{"epoch":4,"writerTabId":"tab-e"}' } as StorageEvent);
    listener({ key: 'bus.d.epoch', newValue: '{"epoch":5,"writerTabId":"tab-d"}' } as StorageEvent);

    expect(seen).toEqual([4]);
    unsubscribe();
    expect(listeners.size).toBe(0);
  });

  it('reopens the channel when the page becomes visible again', () => {
    StubBroadcastChannel.instances = [];
    vi.stubGlobal('BroadcastChannel', StubBroadcastChannel);
    const { storage } = makeLocalStorage();
    vi.stubGlobal('localStorage', storage);
    let onVisible: (() => void) | null = null;

    const bus = createCrossTabCommitBus({
      channelName: 'bus-e',
      storageKey: 'bus.e.epoch',
      registerVisibilityReconnect: (callback) => {
        onVisible = callback;
        return () => {
          onVisible = null;
        };
      },
    });
    const readReconnect = (): (() => void) | null => onVisible;
    const unsubscribe = bus.subscribe(() => undefined);
    expect(StubBroadcastChannel.instances).toHaveLength(1);

    // A bfcache restore force-closes the tracked channel; the visibility hook reopens it.
    releaseOpenBroadcastChannels();
    readReconnect()?.();
    expect(StubBroadcastChannel.instances).toHaveLength(2);

    unsubscribe();
    expect(onVisible).toBeNull();
    bus.resetForTests();
  });

  it('drops the shared channel when a post fails and rebuilds it on the next publish', () => {
    StubBroadcastChannel.instances = [];
    vi.stubGlobal('BroadcastChannel', StubBroadcastChannel);
    const { storage } = makeLocalStorage();
    vi.stubGlobal('localStorage', storage);

    const bus = createCrossTabCommitBus({ channelName: 'bus-g', storageKey: 'bus.g.epoch' });
    bus.publish({ epoch: 1 });
    expect(StubBroadcastChannel.instances).toHaveLength(1);

    releaseOpenBroadcastChannels();
    bus.publish({ epoch: 2 });

    expect(StubBroadcastChannel.instances).toHaveLength(2);
    bus.resetForTests();
  });

  it('ignores a visibility callback after the subscription is disposed', () => {
    StubBroadcastChannel.instances = [];
    vi.stubGlobal('BroadcastChannel', StubBroadcastChannel);
    const { storage } = makeLocalStorage();
    vi.stubGlobal('localStorage', storage);
    let onVisible: (() => void) | null = null;

    const bus = createCrossTabCommitBus({
      channelName: 'bus-h',
      storageKey: 'bus.h.epoch',
      registerVisibilityReconnect: (callback) => {
        onVisible = callback;
        return () => undefined;
      },
    });
    const readReconnect = (): (() => void) | null => onVisible;
    const unsubscribe = bus.subscribe(() => undefined);
    unsubscribe();
    readReconnect()?.();

    expect(StubBroadcastChannel.instances).toHaveLength(1);
  });

  it('survives a constructor that throws', () => {
    class ThrowingChannel {
      constructor() {
        throw new Error('blocked');
      }
    }
    vi.stubGlobal('BroadcastChannel', ThrowingChannel);
    const { storage } = makeLocalStorage();
    vi.stubGlobal('localStorage', storage);

    const bus = createCrossTabCommitBus({ channelName: 'bus-f', storageKey: 'bus.f.epoch' });
    expect(() => bus.publish({ epoch: 2 })).not.toThrow();
    const unsubscribe = bus.subscribe(() => undefined);
    unsubscribe();
  });
});

/* ───────────────────────────── older-browser reasons ───────────────────────────── */

describe('Engine deviceCapabilityProfile older-browser reasons', () => {
  const baseSignals = {
    userAgent: '',
    promiseSupported: true,
    indexedDbSupported: true,
    wasmSupported: true,
    moduleWorkerSupported: true,
    opfsSupported: true,
    directoryPickerSupported: true,
    persistStorageSupported: true,
    clipboardWriteSupported: true,
    webShareFilesSupported: true,
    webpEncodeSupported: true,
    createImageBitmapSupported: true,
  };

  it('names an old Safari engine and an old Firefox version', () => {
    const safari = assessGenericBrowserCompatibility(
      {
        ...baseSignals,
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/14.1 Safari/605.1.15',
      },
      3
    );
    expect(safari.outdatedReasons).toContain('Older Safari engine (Safari 14)');

    const firefox = assessGenericBrowserCompatibility(
      { ...baseSignals, userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:101.0) Gecko/20100101 Firefox/101.0' },
      3
    );
    expect(firefox.outdatedReasons).toContain('Older Firefox version (v101)');
  });
});
