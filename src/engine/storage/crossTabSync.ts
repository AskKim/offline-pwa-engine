/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: Stops two open tabs from writing over each other, and tells them when one of them has saved.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Content-Agnostic Cross-Tab Mutex & Commit Event Bus
 * (`@engine/storage/crossTabSync.ts`).
 *
 * Provides FIFO in-tab queueing + `navigator.locks` mutual exclusion with bounded timeout
 * and restricted-browser fallback, plus a parameterized `BroadcastChannel` + `localStorage`
 * commit notification bus with self-tab filtering and epoch deduplication.
 */

import {
  getSafeBroadcastChannelCtor,
  getSafeLocalStorage,
  getSafeWebLocks,
  registerPendingWebLockAbort,
  trackBroadcastChannel,
} from './browserProbes';
import { randomHexToken } from '../primitives/randomToken';

const DEFAULT_WEB_LOCK_TIMEOUT_MS = 5000;
const inTabLockQueues = new Map<string, Promise<void>>();

export function generateTabId(prefix = 'tab'): string {
  const c = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  const uuid = c && typeof c.randomUUID === 'function' ? c.randomUUID() : randomHexToken(10);
  return `${prefix}-${uuid}`;
}

export function withCrossTabLock<T>(
  lockName: string,
  task: () => Promise<T>,
  options?: { timeoutMs?: number }
): Promise<T> {
  const prev = inTabLockQueues.get(lockName) ?? Promise.resolve();
  const lockTimeoutMs = Math.max(10, options?.timeoutMs ?? DEFAULT_WEB_LOCK_TIMEOUT_MS);

  const executeWithWebLock = async (): Promise<T> => {
    const locks = getSafeWebLocks();
    if (!locks) {
      return task();
    }

    let callbackEntered = false;
    let timedOutFallback = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;

    const cleanupTimers = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (graceTimer !== null) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
    };

    const runWithRequest = async (useSignal: boolean): Promise<T> => {
      return new Promise<T>((resolve, reject) => {
        let settled = false;
        const finishResolve = (val: T) => {
          if (settled) return;
          settled = true;
          cleanupTimers();
          untrackPending();
          resolve(val);
        };
        const finishReject = (err: unknown) => {
          if (settled) return;
          settled = true;
          cleanupTimers();
          untrackPending();
          reject(err);
        };

        const triggerFallback = () => {
          if (settled || callbackEntered) return;
          timedOutFallback = true;
          if (controller && !controller.signal.aborted) {
            try {
              controller.abort();
            } catch {
              // Ignore abort failure
            }
          }
          task().then(finishResolve, finishReject);
        };

        const untrackPending = registerPendingWebLockAbort(() => {
          if (callbackEntered || settled) return;
          if (controller && !controller.signal.aborted) {
            try {
              controller.abort();
            } catch {
              // Ignore abort failure
            }
          }
          graceTimer = setTimeout(triggerFallback, 25);
        });

        timer = setTimeout(triggerFallback, lockTimeoutMs);

        const reqOpts: { mode?: 'exclusive' | 'shared'; signal?: AbortSignal } =
          useSignal && controller
            ? { mode: 'exclusive', signal: controller.signal }
            : { mode: 'exclusive' };

        try {
          const reqPromise = locks.request(lockName, reqOpts, async () => {
            if (timedOutFallback || settled) {
              return undefined as unknown as T;
            }
            callbackEntered = true;
            cleanupTimers();
            untrackPending();
            return await task();
          });

          Promise.resolve(reqPromise).then(
            (val) => {
              if (!timedOutFallback) {
                finishResolve(val);
              }
            },
            (err) => {
              if (timedOutFallback || settled) return;
              if (callbackEntered) {
                finishReject(err);
                return;
              }
              if (useSignal && controller && err instanceof TypeError) {
                cleanupTimers();
                untrackPending();
                runWithRequest(false).then(finishResolve, finishReject);
                return;
              }
              timedOutFallback = true;
              task().then(finishResolve, finishReject);
            }
          );
        } catch (syncErr) {
          // Rejects when callback ran or timed out; else falls through to local fallback.
          if (callbackEntered || timedOutFallback) {
            finishReject(syncErr);
            return;
          }
          if (useSignal && controller && syncErr instanceof TypeError) {
            cleanupTimers();
            untrackPending();
            runWithRequest(false).then(finishResolve, finishReject);
            return;
          }
          timedOutFallback = true;
          task().then(finishResolve, finishReject);
        }
      });
    };

    return runWithRequest(Boolean(controller));
  };

  const run = prev.catch(() => undefined).then(executeWithWebLock);
  const settled = run.then(
    () => undefined,
    () => undefined
  );
  inTabLockQueues.set(lockName, settled);
  return run.finally(() => {
    if (inTabLockQueues.get(lockName) === settled) {
      inTabLockQueues.delete(lockName);
    }
  });
}

export type WriterLeaseRole = 'writer' | 'follower';

/** One quiet line a follower tab shows instead of an error when a save is attempted. */
export const FOLLOWER_SAVING_LINE = 'Another tab is saving. This tab is read-only for now.';

export interface WriterLeaseOptions {
  /** Shared lock name, scoped by the caller so unrelated stores never contend. */
  lockName: string;
  /** Called once when a follower tab is promoted after the leader's tab closes. */
  onPromoted?: () => void | Promise<void>;
}

export interface WriterLease {
  readonly lockName: string;
  readonly webLocksAvailable: boolean;
  role(): WriterLeaseRole;
  isWriter(): boolean;
  isFollower(): boolean;
  subscribe(listener: (role: WriterLeaseRole) => void): () => void;
  /** Releases a held lock (a tab unload also releases it). */
  release(): void;
}

/**
 * Acquires the lifetime writer lease for one storage origin.
 *
 * `navigator.locks.request(..., { ifAvailable: true })` decides the role at once: the winner holds
 * the lock until unload and opens the pool; a loser returns `null` immediately and becomes a
 * follower, with a queued request that promotes it when the leader tab closes. Without Web Locks
 * the current tab is the writer and behaviour is the same single-tab path as before.
 */
export async function acquireWriterLease(options: WriterLeaseOptions): Promise<WriterLease> {
  const lockName = options.lockName;
  const listeners = new Set<(role: WriterLeaseRole) => void>();
  let role: WriterLeaseRole = 'writer';
  let webLocksAvailable = false;
  let released = false;
  let releaseHold: (() => void) | null = null;
  let promotionController: AbortController | null = null;

  const setRole = (next: WriterLeaseRole): void => {
    if (role === next) return;
    role = next;
    for (const listener of Array.from(listeners)) {
      try {
        listener(next);
      } catch {
        // A listener failure never changes the lease role.
      }
    }
  };

  const lease: WriterLease = {
    lockName,
    get webLocksAvailable() {
      return webLocksAvailable;
    },
    role: () => role,
    isWriter: () => role === 'writer',
    isFollower: () => role === 'follower',
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    release: () => {
      if (released) return;
      released = true;
      try {
        promotionController?.abort();
      } catch {
        // Ignore abort failure.
      }
      const finish = releaseHold;
      releaseHold = null;
      finish?.();
    },
  };

  const locks = getSafeWebLocks();
  if (!locks) {
    // No Web Locks: today's single-tab path, current tab is the writer.
    return lease;
  }
  webLocksAvailable = true;

  const hold = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  let outcome: 'writer' | 'follower' | null = null;
  let settleOutcome: ((value: 'writer' | 'follower') => void) | null = null;
  const outcomePromise = new Promise<'writer' | 'follower'>((resolve) => {
    settleOutcome = resolve;
  });
  const decide = (value: 'writer' | 'follower'): void => {
    if (outcome !== null) return;
    outcome = value;
    settleOutcome?.(value);
  };

  try {
    const request = locks.request(
      lockName,
      { mode: 'exclusive', ifAvailable: true },
      async (lock) => {
        if (!lock) {
          decide('follower');
          return null;
        }
        setRole('writer');
        decide('writer');
        await hold;
        return undefined;
      }
    );
    Promise.resolve(request).catch(() => {
      if (outcome === null) {
        // A restricted browser that rejects the request behaves like an absent API.
        webLocksAvailable = false;
        setRole('writer');
        decide('writer');
      }
    });
  } catch {
    // A synchronous refusal from a restricted locks API behaves like an absent API.
    webLocksAvailable = false;
    setRole('writer');
    decide('writer');
  }

  const first = await outcomePromise;
  if (first === 'writer') {
    return lease;
  }

  // Follower: return immediately, then wait in the lock queue for the leader to close.
  setRole('follower');
  try {
    promotionController = typeof AbortController === 'function' ? new AbortController() : null;
  } catch {
    // Without AbortController the queued promotion request has no cancel signal.
    promotionController = null;
  }
  const promotionHold = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  try {
    const promotionOptions: { mode: 'exclusive'; signal?: AbortSignal } = { mode: 'exclusive' };
    if (promotionController) promotionOptions.signal = promotionController.signal;
    const promotion = locks.request(lockName, promotionOptions, async (lock) => {
      if (released || !lock) return undefined;
      setRole('writer');
      try {
        await options.onPromoted?.();
      } catch {
        // Promotion is still a writer role even if the pool opener fails.
      }
      await promotionHold;
      return undefined;
    });
    Promise.resolve(promotion).catch(() => {
      // Aborted release or restricted browser: stay follower.
    });
  } catch {
    // A synchronous refusal leaves the tab a follower.
  }
  return lease;
}

export interface CrossTabCommitEvent {
  epoch: number;
  writerTabId: string;
  committedAtIso: string;
  reason?: string;
}

export interface CrossTabCommitBusOptions {
  channelName: string;
  storageKey: string;
  defaultTabId?: string;
  getNowIso?: () => string;
  registerVisibilityReconnect?: (onVisible: () => void) => () => void;
}

export interface CrossTabCommitBus {
  readonly tabId: string;
  publish(params: { epoch: number; writerTabId?: string; reason?: string }): CrossTabCommitEvent;
  subscribe(
    onRemoteCommit: (event: CrossTabCommitEvent) => void,
    options?: { selfTabId?: string }
  ): () => void;
  resetForTests(): void;
}

export function createCrossTabCommitBus(options: CrossTabCommitBusOptions): CrossTabCommitBus {
  const tabId = options.defaultTabId || generateTabId('tab');
  let sharedChannel: BroadcastChannel | null = null;
  let untrackSharedChannel: (() => void) | null = null;

  const getSharedChannel = (): BroadcastChannel | null => {
    const Ctor = getSafeBroadcastChannelCtor();
    if (!Ctor) return null;
    if (!sharedChannel) {
      try {
        const ch = new Ctor(options.channelName);
        sharedChannel = ch;
        untrackSharedChannel = trackBroadcastChannel(ch, () => {
          if (sharedChannel === ch) {
            sharedChannel = null;
            untrackSharedChannel = null;
          }
        });
      } catch {
        // Capability probe: BroadcastChannel unavailable or blocked.
        return null;
      }
    }
    return sharedChannel;
  };

  const publish = (params: {
    epoch: number;
    writerTabId?: string;
    reason?: string;
  }): CrossTabCommitEvent => {
    const payload: CrossTabCommitEvent = {
      epoch: params.epoch,
      writerTabId: params.writerTabId || tabId,
      committedAtIso: options.getNowIso ? options.getNowIso() : new Date().toISOString(),
      reason: params.reason,
    };
    const ls = getSafeLocalStorage();
    if (ls) {
      try {
        ls.setItem(options.storageKey, JSON.stringify(payload));
      } catch {
        // Non-fatal
      }
    }
    const ch = getSharedChannel();
    if (ch) {
      try {
        ch.postMessage(payload);
      } catch {
        // Best-effort cleanup: untrack closed BroadcastChannel.
        untrackSharedChannel?.();
        untrackSharedChannel = null;
        sharedChannel = null;
      }
    }
    return payload;
  };

  const subscribe = (
    onRemoteCommit: (event: CrossTabCommitEvent) => void,
    subOptions?: { selfTabId?: string }
  ): (() => void) => {
    const selfId = subOptions?.selfTabId || tabId;
    let lastDeliveredEpoch = 0;
    let disposed = false;

    const handleCandidate = (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return;
      const candidate = raw as Partial<CrossTabCommitEvent>;
      const epoch = Number(candidate.epoch);
      const writerTabId = typeof candidate.writerTabId === 'string' ? candidate.writerTabId : '';
      if (!Number.isFinite(epoch) || epoch <= 0 || !writerTabId || writerTabId === selfId) {
        return;
      }
      if (epoch <= lastDeliveredEpoch) return;
      lastDeliveredEpoch = epoch;
      onRemoteCommit({
        epoch,
        writerTabId,
        committedAtIso: String(candidate.committedAtIso || ''),
        reason: typeof candidate.reason === 'string' ? candidate.reason : undefined,
      });
    };

    let bc: BroadcastChannel | null = null;
    let untrackBc: (() => void) | null = null;
    const onBcMessage = (ev: MessageEvent) => {
      handleCandidate(ev.data);
    };

    const openBcChannel = () => {
      if (disposed || bc) return;
      const Ctor = getSafeBroadcastChannelCtor();
      if (!Ctor) return;
      try {
        const channel = new Ctor(options.channelName);
        channel.addEventListener('message', onBcMessage);
        bc = channel;
        untrackBc = trackBroadcastChannel(channel, () => {
          try {
            channel.removeEventListener('message', onBcMessage);
          } catch {
            // Ignore
          }
          if (bc === channel) {
            bc = null;
            untrackBc = null;
          }
        });
      } catch {
        // Capability probe: BroadcastChannel unavailable in this environment.
        bc = null;
      }
    };

    openBcChannel();

    const unregisterVisibility = options.registerVisibilityReconnect
      ? options.registerVisibilityReconnect(() => {
          openBcChannel();
        })
      : () => {};

    const onStorage = (ev: StorageEvent) => {
      if (ev.key !== options.storageKey || !ev.newValue) return;
      try {
        handleCandidate(JSON.parse(ev.newValue));
      } catch {
        // Ignore malformed storage payload
      }
    };
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('storage', onStorage);
    }

    return () => {
      disposed = true;
      unregisterVisibility();
      untrackBc?.();
      untrackBc = null;
      if (bc) {
        try {
          bc.removeEventListener('message', onBcMessage);
          bc.close();
        } catch {
          // Ignore
        }
        bc = null;
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('storage', onStorage);
      }
    };
  };

  const resetForTests = () => {
    untrackSharedChannel?.();
    untrackSharedChannel = null;
    if (sharedChannel) {
      try {
        sharedChannel.close();
      } catch {
        // Ignore
      }
      sharedChannel = null;
    }
  };

  return {
    tabId,
    publish,
    subscribe,
    resetForTests,
  };
}
