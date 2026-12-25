/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Pins the three OPFS write paths: clean close commits, failure aborts, quota purge and retry.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Fake-handle tests for the shared OPFS close guard and quota-retry helpers in `opfsStream.ts`.
 * The write paths stay the same: whole-file write, chunk-streamed write, and streamed temp export.
 */
import nodeFs from 'node:fs';
import nodePath from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  configureOpfsIdGenerator,
  readOpfsFileText,
  registerOpfsDiagnosticLogger,
  resetOpfsProbesForTests,
  setOpfsRootResolverForTest,
  writeChunksToOpfsDir,
  writeFileToOpfsDir,
  writeTempOpfsFileStreamed,
  type OpfsDirectoryHandle,
  type OpfsFileHandle,
} from '../opfsStream';

interface FakeRecord {
  parts: BlobPart[];
}

const quotaError = (): Error => {
  const error = new Error('quota full');
  error.name = 'QuotaExceededError';
  return error;
};

const makeFakeOpfs = () => {
  const writeFailures: unknown[] = [];
  const closeFailures: unknown[] = [];
  const closesByName = new Map<string, number>();
  const abortsByName = new Map<string, number>();
  const dirFiles = new Map<string, Map<string, FakeRecord>>();
  let tmpListCalls = 0;

  const makeDir = (name: string): OpfsDirectoryHandle => {
    const files = new Map<string, FakeRecord>();
    dirFiles.set(name, files);
    const subdirs = new Map<string, OpfsDirectoryHandle>();

    const fileHandle = (fileName: string): OpfsFileHandle => {
      const record = files.get(fileName) ?? { parts: [] };
      files.set(fileName, record);
      return {
        kind: 'file',
        name: fileName,
        getFile: async () => new Blob(record.parts),
        // Spec semantics: staged swap, close() commits, abort() discards.
        createWritable: async () => {
          const staged: BlobPart[] = [];
          return {
            write: async (chunk) => {
              if (writeFailures.length > 0) throw writeFailures.shift();
              staged.push(chunk as BlobPart);
            },
            flush: async () => undefined,
            close: async () => {
              closesByName.set(fileName, (closesByName.get(fileName) ?? 0) + 1);
              if (closeFailures.length > 0) throw closeFailures.shift();
              record.parts = staged;
            },
            abort: async () => {
              abortsByName.set(fileName, (abortsByName.get(fileName) ?? 0) + 1);
              staged.length = 0;
            },
          };
        },
      };
    };

    return {
      kind: 'directory',
      name,
      getDirectoryHandle: async (child, options) => {
        const existing = subdirs.get(child);
        if (existing) return existing;
        if (!options?.create) throw new Error('NotFoundError');
        const created = makeDir(child);
        subdirs.set(child, created);
        return created;
      },
      getFileHandle: async (file, options) => {
        if (!files.has(file) && !options?.create) throw new Error('NotFoundError');
        return fileHandle(file);
      },
      removeEntry: async (entry) => {
        if (files.delete(entry)) return;
        if (subdirs.delete(entry)) return;
        throw new Error('NotFoundError');
      },
      entries: () =>
        (async function* iterate() {
          if (name === 'tmp') tmpListCalls += 1;
          for (const [entryName, record] of [...files.entries()]) {
            yield [
              entryName,
              {
                kind: 'file',
                name: entryName,
                getFile: async () => new Blob(record.parts),
              } as OpfsFileHandle,
            ] as [string, OpfsFileHandle];
          }
        })(),
    };
  };

  const root = makeDir('root');
  const seedTmp = async (count = 2): Promise<void> => {
    await root.getDirectoryHandle('tmp', { create: true });
    const tmpFiles = dirFiles.get('tmp');
    if (!tmpFiles) throw new Error('tmp directory missing');
    for (let index = 0; index < count; index += 1) {
      tmpFiles.set(`stale-${index}.tmp`, { parts: [new Uint8Array([index + 1])] });
    }
  };
  const totalCloses = (): number => [...closesByName.values()].reduce((total, n) => total + n, 0);
  const totalAborts = (): number => [...abortsByName.values()].reduce((total, n) => total + n, 0);

  return {
    root,
    writeFailures,
    closeFailures,
    seedTmp,
    totalCloses,
    totalAborts,
    tmpListCalls: () => tmpListCalls,
  };
};

type FakeOpfs = ReturnType<typeof makeFakeOpfs>;

const install = (fake: FakeOpfs): void => {
  setOpfsRootResolverForTest(async () => fake.root);
};

const WRITERS = [
  {
    name: 'writeFileToOpfsDir',
    async runClean(dir: OpfsDirectoryHandle): Promise<void> {
      await writeFileToOpfsDir(dir, 'clean-file.bin', 'payload');
      await expect(readOpfsFileText(dir, 'clean-file.bin')).resolves.toBe('payload');
    },
    async runFail(dir: OpfsDirectoryHandle): Promise<void> {
      await writeFileToOpfsDir(dir, 'fail-file.bin', 'payload');
    },
    async runQuota(dir: OpfsDirectoryHandle): Promise<string> {
      await writeFileToOpfsDir(dir, 'quota-file.bin', 'payload');
      await expect(readOpfsFileText(dir, 'quota-file.bin')).resolves.toBe('payload');
      return 'quota-file.bin';
    },
    quotaMessage: (fileName: string) =>
      `warn:memory:Corrective action: QuotaExceededError during OPFS write "${fileName}" — purged 2 /tmp file(s) and retrying once`,
  },
  {
    name: 'writeChunksToOpfsDir',
    async runClean(dir: OpfsDirectoryHandle): Promise<void> {
      await writeChunksToOpfsDir(dir, 'clean-stream.txt', () => ['first', 'second']);
      await expect(readOpfsFileText(dir, 'clean-stream.txt')).resolves.toBe('firstsecond');
    },
    async runFail(dir: OpfsDirectoryHandle): Promise<void> {
      await writeChunksToOpfsDir(dir, 'fail-stream.txt', () => ['first']);
    },
    async runQuota(dir: OpfsDirectoryHandle): Promise<string> {
      let runs = 0;
      await writeChunksToOpfsDir(dir, 'quota-stream.bin', () => {
        runs += 1;
        return ['first', 'second'];
      });
      expect(runs).toBe(2);
      await expect(readOpfsFileText(dir, 'quota-stream.bin')).resolves.toBe('firstsecond');
      return 'quota-stream.bin';
    },
    quotaMessage: (fileName: string) =>
      `warn:memory:Corrective action: QuotaExceededError during streamed OPFS write "${fileName}" — purged 2 /tmp file(s) and retrying once`,
  },
  {
    name: 'writeTempOpfsFileStreamed',
    async runClean(): Promise<void> {
      const result = await writeTempOpfsFileStreamed('clean', 'txt', async (write) => {
        await write('payload');
      });
      await expect(result?.blob.text()).resolves.toBe('payload');
    },
    async runFail(): Promise<void> {
      await writeTempOpfsFileStreamed('fail', 'txt', async (write) => {
        await write('payload');
      });
    },
    async runQuota(): Promise<string> {
      const result = await writeTempOpfsFileStreamed('quota', 'csv', async (write) => {
        await write('payload');
      });
      await expect(result?.blob.text()).resolves.toBe('payload');
      return result?.fileName ?? '';
    },
    quotaMessage: (fileName: string) =>
      `warn:memory:Corrective action: QuotaExceededError during streamed OPFS export "${fileName}" — purged 2 /tmp file(s) and retrying once`,
  },
] as const;

afterEach(() => {
  setOpfsRootResolverForTest(null);
  registerOpfsDiagnosticLogger(null);
  configureOpfsIdGenerator(null);
  resetOpfsProbesForTests();
});

describe('OPFS write helper contract', () => {
  it('keeps both shared helpers in opfsStream.ts', () => {
    const source = nodeFs.readFileSync(
      nodePath.join(process.cwd(), 'src/engine/storage/opfsStream.ts'),
      'utf8'
    );
    expect(source).toContain('async function runOpfsWriteWithQuotaRetry(');
    expect(source).toContain('async function runOpfsHandleBody(');
  });

  it('closes the handle once on each clean write path', async () => {
    for (const writer of WRITERS) {
      const fake = makeFakeOpfs();
      install(fake);
      const dir = await fake.root.getDirectoryHandle('files', { create: true });
      await writer.runClean(dir);
      expect(fake.totalCloses(), writer.name).toBe(1);
    }
  });

  it('aborts the handle and rethrows the primary error when a body fails', async () => {
    for (const writer of WRITERS) {
      const fake = makeFakeOpfs();
      install(fake);
      const events: string[] = [];
      registerOpfsDiagnosticLogger((event) => events.push(`${event.level}:${event.category}:${event.message}`));
      fake.writeFailures.push(new Error('primary write failed'));
      fake.closeFailures.push(new Error('close failed'));
      const dir = await fake.root.getDirectoryHandle('files', { create: true });

      await expect(writer.runFail(dir), writer.name).rejects.toThrow('primary write failed');
      // Abort, never close: a close would commit the partial swap over the last good file, and
      // the queued close failure is never even reached.
      expect(fake.totalCloses(), writer.name).toBe(0);
      expect(fake.totalAborts(), writer.name).toBe(1);
      expect(events.some((entry) => entry.includes('Corrective action')), writer.name).toBe(false);
    }
  });

  it('purges tmp, retries once and writes the exact quota log message', async () => {
    for (const writer of WRITERS) {
      const fake = makeFakeOpfs();
      install(fake);
      await fake.seedTmp(2);
      fake.writeFailures.push(quotaError());
      const events: string[] = [];
      registerOpfsDiagnosticLogger((event) => events.push(`${event.level}:${event.category}:${event.message}`));
      const dir = await fake.root.getDirectoryHandle('files', { create: true });

      const fileName = await writer.runQuota(dir);

      expect(fake.tmpListCalls(), writer.name).toBe(1);
      // First attempt aborted (discarded), retry closed (committed).
      expect(fake.totalAborts(), writer.name).toBe(1);
      expect(fake.totalCloses(), writer.name).toBe(1);
      expect(events, writer.name).toEqual([writer.quotaMessage(fileName)]);
    }
  });

  it('rethrows a second quota error without a second purge', async () => {
    for (const writer of WRITERS) {
      const fake = makeFakeOpfs();
      install(fake);
      await fake.seedTmp(2);
      fake.writeFailures.push(quotaError(), quotaError());
      const events: string[] = [];
      registerOpfsDiagnosticLogger((event) => events.push(`${event.level}:${event.category}:${event.message}`));
      const dir = await fake.root.getDirectoryHandle('files', { create: true });

      await expect(writer.runQuota(dir), writer.name).rejects.toThrow('quota full');

      expect(fake.tmpListCalls(), writer.name).toBe(1);
      expect(fake.totalAborts(), writer.name).toBe(2);
      expect(fake.totalCloses(), writer.name).toBe(0);
      expect(events.filter((entry) => entry.includes('Corrective action')), writer.name).toHaveLength(1);
    }
  });
});
