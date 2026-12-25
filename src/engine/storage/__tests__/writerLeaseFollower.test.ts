/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * S2 acceptance: a lifetime writer lease holds one writer per origin, a loser returns null at once
 * and becomes a read-only follower, closing the leader promotes the waiting tab, and a follower
 * save rejects loudly (with the one quiet "Another tab is saving" line as the warning) instead of
 * resolving while dropping the data. Without Web Locks the current tab is the writer on the
 * single-tab path; a present-but-refusing Web Locks API fails closed as a follower.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { acquireWriterLease, FOLLOWER_SAVING_LINE } from '../crossTabSync';
import { FollowerReadOnlyError } from '../storageAdapter.interface';
import { MemoryStorageAdapter } from '../browserStorageAdapters';
import { clearStorageWarning, getStorageWarning } from '../storageWatch';
import {
  createResilientStorageAdapter,
  FollowerStorageAdapter,
} from '../resilientStorageAdapter';

const mocks = vi.hoisted(() => ({
  loader: vi.fn(),
}));

vi.mock('../sqliteOpfsVfsLoader', () => ({
  createSqliteOpfsVfsAdapterOnProbe: mocks.loader,
}));

interface QueueEntry {
  opts: { ifAvailable?: boolean; signal?: AbortSignal };
  callback: (lock: { name?: string } | null) => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  settled: boolean;
}

class FakeLockManager {
  private readonly held = new Set<string>();
  private readonly queues = new Map<string, QueueEntry[]>();
  public nullResults = 0;
  public requests: Array<{ name: string; mode?: string; ifAvailable?: boolean }> = [];

  public request<T>(
    name: string,
    opts: { mode?: string; ifAvailable?: boolean; signal?: AbortSignal },
    callback: (lock: { name?: string } | null) => Promise<T>
  ): Promise<T> {
    this.requests.push({ name, mode: opts.mode, ifAvailable: opts.ifAvailable });
    if (opts.ifAvailable && this.held.has(name)) {
      this.nullResults += 1;
      return Promise.resolve(callback(null)) as Promise<T>;
    }
    return new Promise<T>((resolve, reject) => {
      const entry: QueueEntry = {
        opts,
        callback: callback as (lock: { name?: string } | null) => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
        settled: false,
      };
      const queue = this.queues.get(name) ?? [];
      queue.push(entry);
      this.queues.set(name, queue);
      opts.signal?.addEventListener('abort', () => {
        if (entry.settled) return;
        entry.settled = true;
        const current = this.queues.get(name) ?? [];
        const index = current.indexOf(entry);
        if (index >= 0) current.splice(index, 1);
        reject(new DOMException('Lock request aborted', 'AbortError'));
        this.drain(name);
      });
      this.drain(name);
    });
  }

  private drain(name: string): void {
    if (this.held.has(name)) return;
    const queue = this.queues.get(name);
    if (!queue || queue.length === 0) return;
    const entry = queue.shift()!;
    if (entry.settled) return;
    entry.settled = true;
    this.held.add(name);
    if (entry.opts.ifAvailable) {
      // An available lock with ifAvailable still grants immediately.
    }
    Promise.resolve()
      .then(() => entry.callback({ name }))
      .then(
        (value) => entry.resolve(value),
        (error) => entry.reject(error)
      )
      .finally(() => {
        this.held.delete(name);
        this.drain(name);
      });
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const bridge = {
  detectCapabilities: async () => ({
    supportsOpfs: true,
    supportsIndexedDb: false,
    supportsWebSqlite: false,
    requiresIosStorageBridge: false,
    hasNativeBridge: false,
  }),
  logDiagnostic: vi.fn(),
  invokeStorageBridge: undefined,
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  mocks.loader.mockReset();
  clearStorageWarning();
});

describe('writer lease (S2)', () => {
  it('proves exactly one writer and promotes the waiting tab when the leader closes', async () => {
    const locks = new FakeLockManager();
    vi.stubGlobal('navigator', { locks });

    const first = await acquireWriterLease({ lockName: 'lease-two-context' });
    // The lease is an exclusive, ifAvailable probe — never a shared lock two tabs could hold.
    expect(locks.requests[0]).toEqual({
      name: 'lease-two-context',
      mode: 'exclusive',
      ifAvailable: true,
    });
    expect(first.isWriter()).toBe(true);
    expect(first.webLocksAvailable).toBe(true);

    const promoted = vi.fn();
    const second = await acquireWriterLease({
      lockName: 'lease-two-context',
      onPromoted: promoted,
    });
    expect(second.isFollower()).toBe(true);
    expect(second.isWriter()).toBe(false);
    expect(locks.nullResults).toBe(1);
    expect(promoted).not.toHaveBeenCalled();

    const roles: string[] = [];
    second.subscribe((role) => roles.push(role));

    first.release();
    await flush();
    expect(second.isWriter()).toBe(true);
    expect(second.isFollower()).toBe(false);
    expect(promoted).toHaveBeenCalledTimes(1);
    expect(roles).toEqual(['writer']);

    second.release();
    await flush();
  });

  it('absent Web Locks is the single-tab writer path; a refusing API fails closed as follower', async () => {
    vi.stubGlobal('navigator', {});
    const noLocks = await acquireWriterLease({ lockName: 'lease-no-locks' });
    expect(noLocks.isWriter()).toBe(true);
    expect(noLocks.webLocksAvailable).toBe(false);
    expect(noLocks.role()).toBe('writer');
    noLocks.release();

    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('navigator', {
      locks: {
        request: vi.fn(() => Promise.reject(new DOMException('Blocked', 'SecurityError'))),
      },
    });
    const rejected = await acquireWriterLease({ lockName: 'lease-rejected' });
    // Fail closed: another tab may hold the lease, so this tab must not become a second writer.
    expect(rejected.isWriter()).toBe(false);
    expect(rejected.isFollower()).toBe(true);
    expect(rejected.webLocksAvailable).toBe(true);
    rejected.release();
  });

  it('keeps a released follower out of the queue so a closed leader does not promote it', async () => {
    const locks = new FakeLockManager();
    vi.stubGlobal('navigator', { locks });

    const leader = await acquireWriterLease({ lockName: 'lease-abort' });
    const follower = await acquireWriterLease({ lockName: 'lease-abort' });
    expect(follower.isFollower()).toBe(true);

    follower.release();
    leader.release();
    await flush();
    expect(follower.isFollower()).toBe(true);
  });

  it('never opens the pool for a follower and refuses its saves loudly', async () => {
    const locks = new FakeLockManager();
    vi.stubGlobal('navigator', { locks });
    const pool = new MemoryStorageAdapter();
    await pool.initialize();
    mocks.loader.mockImplementation(async () => pool);

    const writer = await createResilientStorageAdapter({
      namespace: 's2-two-tabs',
      bridge: bridge as never,
    });
    expect(mocks.loader).toHaveBeenCalledTimes(1);
    expect(writer.name).not.toContain('follower');

    const follower = await createResilientStorageAdapter({
      namespace: 's2-two-tabs',
      bridge: bridge as never,
    });
    expect(mocks.loader).toHaveBeenCalledTimes(1);
    expect(follower).toBeInstanceOf(FollowerStorageAdapter);
    const followerAware = follower as FollowerStorageAdapter;
    expect(followerAware.isFollower()).toBe(true);
    expect(followerAware.getFollowerNotice()).toBe(FOLLOWER_SAVING_LINE);
    expect(followerAware.name).toContain('follower');

    expect(getStorageWarning()?.kind).toBe('follower');
    expect(getStorageWarning()?.message).toContain('Another tab is saving');
    await expect(follower.setItem('k', 'v')).rejects.toBeInstanceOf(FollowerReadOnlyError);
    await expect(follower.removeItem('k')).rejects.toBeInstanceOf(FollowerReadOnlyError);
    await expect(follower.clear()).rejects.toBeInstanceOf(FollowerReadOnlyError);
    expect(getStorageWarning()?.kind).toBe('follower');
    expect(await follower.getItem('k')).toBeNull();
  });

  it('opens the pool when a promoted follower waits for the leader to close', async () => {
    const locks = new FakeLockManager();
    vi.stubGlobal('navigator', { locks });

    const leader = await acquireWriterLease({ lockName: 'lease-promote' });
    const follower = await acquireWriterLease({ lockName: 'lease-promote' });
    const base = new MemoryStorageAdapter();
    await base.initialize();
    const openedPool = new MemoryStorageAdapter();
    await openedPool.initialize();
    const openPool = vi.fn(async () => openedPool);
    const wrapper = new FollowerStorageAdapter(base, follower, openPool);
    follower.subscribe((role) => {
      if (role === 'writer') void wrapper.promote();
    });

    expect(await wrapper.isSupported()).toBe(true);
    await wrapper.initialize();
    await expect(wrapper.setItem('blocked', 'no')).rejects.toBeInstanceOf(FollowerReadOnlyError);
    expect(await base.hasItem('blocked')).toBe(false);
    wrapper.noteFollowerSave();
    expect(getStorageWarning()?.message).toBe(FOLLOWER_SAVING_LINE);
    expect(wrapper.getFollowerNotice()).toBe(FOLLOWER_SAVING_LINE);
    await expect(wrapper.batch([{ type: 'put', key: 'x', value: '1' }])).rejects.toBeInstanceOf(
      FollowerReadOnlyError
    );
    const tx = await wrapper.beginTransaction();
    await tx.put('t', 'v');
    await expect(tx.commit()).rejects.toBeInstanceOf(FollowerReadOnlyError);
    expect(await wrapper.getQuotaInfo()).toEqual({ bytesUsed: 0 });
    expect(await wrapper.keys()).toEqual([]);
    expect(wrapper.capabilities.driver).toBe('memory');
    await wrapper.flush();
    await wrapper.close();

    leader.release();
    await flush();
    expect(follower.isWriter()).toBe(true);
    expect(openPool).toHaveBeenCalledTimes(1);
    expect(wrapper.getFollowerNotice()).toBeNull();
    await wrapper.setItem('allowed', 'yes');
    expect(await openedPool.getItem('allowed')).toBe('yes');
    follower.release();
  });
});
